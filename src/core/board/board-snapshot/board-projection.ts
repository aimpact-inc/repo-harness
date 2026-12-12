import { isCiRepairIssueBody } from '../../ci/test-report';
import { isAutopilotEnabled, type AutopilotMergeGateV1 } from '../autopilot';
import { CREDENTIALS_LABEL } from '../seats-dispatch/dispatch';
import { parseSeatSubstitution } from '../seats-dispatch/seat-routing';
import { type SeatSubstitution } from '../board-contract';
import { prMergeNotes } from '../acceptance-gate/merge';
import { autopilotParkRequirement, autopilotParkRequirements, isAutopilotParkReleased, readMergeHold, type BoardMergeHoldParkV1 } from '../merge-hold';
import {
  REVIEW_START_HEADER,
  acceptance,
  carriedPassContext,
  clearedHazardPaths,
  confinedCarriedPasses,
  draftFastCheck,
  dualReview,
  effectiveTier,
  gatekeeperReview,
  isRound3DualFixCheckEligible,
  isRound3FixCheckConfined,
  requiredCheck,
  resolveCarriedPassesForRule,
  reviewFail,
  reviewRecords,
  reviewRule,
  round3DualFixCheckContext,
  round3FixCheckContext,
  secondReview,
  writerAttribution,
  type FixDeltaInputV1,
} from '../acceptance-gate/review-rules';
import { tierOf, type BoardTier } from '../tier';
import {
  issueClaim,
  newestProtocolComment,
  openQuestions,
  parseClaimStatus,
  protocolComments,
  writerCompletion,
  type BoardCommentPageV1,
  type BoardParentReadV1,
  type BoardPullRequestReadV1,
  type BoardSubIssueReadV1,
} from '../source';
import type {
  BoardClaimStatusV1,
  BoardDailyRunInputV1,
  BoardDailyRunV1,
  BoardInputV1,
  BoardItemV1,
  BoardPathOwnersV1,
  BoardPullRequestV1,
} from '../board-contract';

const CLAIM_STATUS_HEADER = 'repo-harness issue claim status';

function seatSubstitutions(page: BoardCommentPageV1, header: string): { readonly seat_substitutions?: readonly SeatSubstitution[] } {
  const changes = protocolComments(page, header).flatMap(comment => {
    const line = comment.body.split(/\r?\n/u).find(text => text.startsWith('Seat substitution: '));
    const change = line === undefined ? null : parseSeatSubstitution(line);
    return change === null ? [] : [change];
  });
  return changes.length === 0 ? {} : { seat_substitutions: Object.freeze(changes) };
}

function claimStatus(issue: BoardSubIssueReadV1): BoardClaimStatusV1 {
  const comment = newestProtocolComment(issue.comments, CLAIM_STATUS_HEADER);
  const status = comment === null ? null : parseClaimStatus(comment);
  if (status !== null) return { status_kind: 'observed', ...status };
  return issue.comments.truncated ? { status_kind: 'unknown' } : { status_kind: 'none' };
}

export function projectBoardCollections(
  input: BoardInputV1,
  linkedReads: readonly BoardPullRequestReadV1[],
  linksFor: (read: BoardPullRequestReadV1) => { readonly closes: number[]; readonly refs: number[] },
): {
  readonly autopilot: AutopilotMergeGateV1 | undefined;
  readonly pullRequests: BoardPullRequestV1[];
  readonly items: BoardItemV1[];
  readonly daily: BoardDailyRunV1;
} {
  const autopilot: AutopilotMergeGateV1 | undefined = input.autopilot != null && isAutopilotEnabled(input.autopilot)
    ? Object.freeze({ low_tier_skip: input.autopilot.low_tier_skip }) : undefined;
  const tiers = new Map(input.parent.sub_issues.map(issue => [issue.number, tierOf(issue.labels)] as const));
  const pullRequests = projectBoardPullRequests(linkedReads, linksFor, input, tiers, autopilot);
  const items = projectBoardItems(input.parent.sub_issues, tiers, pullRequests, input.hold_comments);
  const daily = projectBoardDailyRun(input.daily_run, input.parent.repair_candidates);
  return { autopilot, pullRequests, items, daily };
}

function projectBoardPullRequests(
  reads: readonly BoardPullRequestReadV1[],
  linksFor: (read: BoardPullRequestReadV1) => { readonly closes: number[]; readonly refs: number[] },
  input: BoardInputV1,
  tiers: ReadonlyMap<number, BoardTier | null>,
  autopilot: AutopilotMergeGateV1 | undefined,
): BoardPullRequestV1[] {
  const pullRequests = reads
    .map(read => projectBoardPullRequest(read, linksFor(read), input, tiers, autopilot))
    .sort((left, right) => left.number - right.number);
  assertBoardPathOwners(input.path_owners, pullRequests);
  return pullRequests;
}

function projectBoardItems(
  issues: readonly BoardSubIssueReadV1[],
  tiers: ReadonlyMap<number, BoardTier | null>,
  pullRequests: readonly BoardPullRequestV1[],
  holdComments: ReadonlyMap<number, BoardCommentPageV1> | undefined,
): BoardItemV1[] {
  return issues
    .map(issue => projectBoardItem(issue, tiers, pullRequests, holdComments))
    .sort((left, right) => left.number - right.number);
}

/** True when any linked issue on this board PR carries the `touches:credentials` label. */
export function linksTouchCredentials(
  links: { readonly closes: readonly number[]; readonly refs: readonly number[] },
  subIssues: readonly Pick<BoardSubIssueReadV1, 'number' | 'labels'>[],
): boolean {
  return subIssues.some(
    issue => (links.closes.includes(issue.number) || links.refs.includes(issue.number)) && issue.labels.includes(CREDENTIALS_LABEL),
  );
}

/** Required auto-pilot owner-park categories from complete file/rename evidence; `complete: false` blocks merge independent of category releases. */
export function prAutopilotParkRequirements(
  read: Pick<BoardPullRequestReadV1, 'files'>,
  links: { readonly closes: readonly number[]; readonly refs: readonly number[] },
  subIssues: readonly Pick<BoardSubIssueReadV1, 'number' | 'labels'>[],
  renameSources: readonly string[] | null | undefined,
): { readonly complete: boolean; readonly parks: readonly BoardMergeHoldParkV1[] } {
  if (read.files === null || renameSources == null) return { complete: false, parks: [] };
  return { complete: true, parks: autopilotParkRequirements([...read.files, ...renameSources], linksTouchCredentials(links, subIssues)) };
}

function projectBoardPullRequest(
  read: BoardPullRequestReadV1,
  links: { readonly closes: number[]; readonly refs: number[] },
  input: BoardInputV1,
  tiers: ReadonlyMap<number, BoardTier | null>,
  autopilot: AutopilotMergeGateV1 | undefined,
): BoardPullRequestV1 {
  const { closes, refs } = links;
  const required = input.required_contexts.get(read.base_ref);
  if (required === undefined) throw new Error(`board input has no required contexts for base ${read.base_ref} of PR #${read.number}`);
  const check = requiredCheck(read, required);
  const tier = effectiveTier(read, closes, refs, input.parent, tiers, input.review_evidence);
  const touchesCredentials = linksTouchCredentials(links, input.parent.sub_issues);
  const dual = dualReview(read, input.review_evidence, touchesCredentials);
  const rule = reviewRule(read, tier, dual, autopilot);
  const prEvidence = input.review_evidence.pull_requests.get(read.number);
  const cleared = [...clearedHazardPaths(read, input.review_evidence)];
  const fixDelta: FixDeltaInputV1 = prEvidence?.fix_delta_hops ?? prEvidence?.fix_delta_files;
  const carryOptions = { touches_credentials: touchesCredentials, i3_paths: input.review_evidence.i3_paths };
  const carryCtx = carriedPassContext(read);
  const carried = resolveCarriedPassesForRule(read, rule, fixDelta, carryOptions);
  const second = secondReview(read, rule, fixDelta, carryOptions);
  const carriedFixConfined = read.state === 'open'
    && carryCtx.hops.length > 0
    && (rule === 'medium' || rule === 'dual')
    ? confinedCarriedPasses(read, fixDelta, { ...carryOptions, differentFamilyOnly: rule === 'medium' }).length > 0
    : undefined;
  const r3Ctx = round3FixCheckContext(read);
  const round3FixConfined = read.state === 'open' && rule !== 'none' && r3Ctx !== null
    ? isRound3FixCheckConfined(read, fixDelta, carryOptions)
    : undefined;
  const r3DualCtx = rule === 'dual' ? round3DualFixCheckContext(read) : null;
  const round3DualEligible = read.state === 'open' && rule === 'dual' && r3DualCtx !== null
    ? isRound3DualFixCheckEligible(read, fixDelta)
    : undefined;
  const prComments = input.hold_comments?.get(read.number) ?? read.comments;
  const notes = autopilot === undefined || read.state !== 'open' ? null : prMergeNotes(read.body);
  const renameSources = prEvidence?.rename_sources;
  const parkCheck = notes === null ? null : prAutopilotParkRequirements(read, links, input.parent.sub_issues, renameSources);
  const requiredPark = parkCheck === null ? null
    : !parkCheck.complete
      ? autopilotParkRequirement(null, false)
      : parkCheck.parks.find(park => !isAutopilotParkReleased(prComments, park.category, read.head_sha)) ?? null;
  const readiness = read.state === 'open' ? input.readiness.find(entry => entry.readiness.pr_number === read.number) : undefined;
  if (read.state === 'open' && readiness === undefined) throw new Error(`board input has no merge readiness for open PR #${read.number}`);
  return Object.freeze({
    number: read.number,
    url: read.url,
    state: read.state,
    is_draft: read.is_draft,
    base_ref: read.base_ref,
    base_sha: read.base_sha,
    head_ref: read.head_ref,
    head_sha: read.head_sha,
    head_committed_at: read.head_committed_at,
    merged_at: read.merged_at,
    closes: Object.freeze(closes),
    refs: Object.freeze(refs),
    files: read.files,
    ...(read.state === 'open' ? {
      body: read.body,
      file_additions: read.files === null ? null : (read.file_additions ?? null),
      rename_sources: read.files === null || renameSources == null ? null : Object.freeze([...renameSources]),
    } : {}),
    cleared_hazard_paths: Object.freeze(cleared),
    required_check: check,
    ...(read.state === 'open' && read.is_draft ? { draft_fast_check: draftFastCheck(read) } : {}),
    // An off-board linked issue yields `tier === null` (`medium` rule) and withholds the Low skip; any on-board Low PR without unresolved FAIL or truncated comments accepts on green CI.
    acceptance: acceptance(read, check, [tier], rule, false, fixDelta, carryOptions),
    review_fail: reviewFail(read),
    review_records: reviewRecords(read),
    open_questions: openQuestions(read.comments),
    ...seatSubstitutions(read.comments, REVIEW_START_HEADER),
    merge_readiness: readiness?.readiness ?? null,
    merge_readiness_observed_at: readiness?.observed_at ?? null,
    tier,
    dual_review: dual,
    second_review: second,
    gatekeeper_review: gatekeeperReview(read, carried),
    ...(carriedFixConfined === undefined ? {} : { carried_fix_confined: carriedFixConfined }),
    ...(round3FixConfined === undefined ? {} : { round3_fix_confined: round3FixConfined }),
    ...(round3DualEligible === undefined ? {} : { round3_dual_eligible: round3DualEligible }),
    ...writerAttribution(read, closes, refs, input.parent),
    merge_hold: readMergeHold(prComments, false, read.head_sha),
    ...(notes === null ? {} : { autopilot_merge: Object.freeze({ required_park: requiredPark, rollback: notes.rollback }) }),
  });
}

function projectBoardItem(
  issue: BoardSubIssueReadV1,
  tiers: ReadonlyMap<number, BoardTier | null>,
  pullRequests: readonly BoardPullRequestV1[],
  holdComments: ReadonlyMap<number, BoardCommentPageV1> | undefined,
): BoardItemV1 {
  return Object.freeze({
    number: issue.number,
    title: issue.title,
    url: issue.url,
    state: issue.state,
    labels: issue.labels,
    tier: tiers.get(issue.number) ?? null,
    milestone: issue.milestone,
    blocked_by: issue.blocked_by,
    claim: issueClaim(issue.comments, issue.number),
    claim_status: claimStatus(issue),
    writer_completion: writerCompletion(issue.comments, issue.number),
    open_questions: openQuestions(issue.comments),
    ...seatSubstitutions(issue.comments, 'repo-harness issue claim'),
    pull_requests: Object.freeze(pullRequests.filter(pr => pr.closes.includes(issue.number) || pr.refs.includes(issue.number)).map(pr => pr.number)),
    merge_hold: readMergeHold(holdComments?.get(issue.number) ?? issue.comments, false),
  });
}

function assertBoardPathOwners(pathOwners: BoardPathOwnersV1, pullRequests: readonly BoardPullRequestV1[]): void {
  if (pathOwners.status !== 'observed') return;
  const owned = new Set(pathOwners.owners.map(owner => owner.path));
  const missing = pullRequests
    .filter(pr => pr.state === 'open')
    .flatMap(pr => [...(pr.files ?? []), ...(pr.rename_sources ?? [])])
    .find(path => !owned.has(path));
  if (missing !== undefined) throw new Error(`board input has no path owner for ${missing}`);
}

function projectBoardDailyRun(
  dailyRun: BoardDailyRunInputV1,
  repairCandidates: BoardParentReadV1['repair_candidates'],
): BoardDailyRunV1 {
  return dailyRun.status === 'unavailable' ? dailyRun : {
    ...dailyRun,
    open_repair_issues: Object.freeze(repairCandidates.filter(issue => isCiRepairIssueBody(issue.body)).map(issue => issue.number).sort((left, right) => left - right)),
  };
}
