import { ACCEPTANCE_RECORD_HEADER, type BoardV1 } from '../board-contract';
import type { SeatRouteV1 } from '../seats-dispatch/seat-routing';
import { DEFAULT_SEATS_CONFIG, isReviewSeat, SEAT_IDS, type SeatConfigV1, type SeatId } from '../seats-settings';
import { REVIEW_SEVERITY_BAR } from '../../review/finding-severity';
import { modelFamily } from '../../review/model-family';
import { receiptSkeleton, type SeatReviewHarness } from '../../review/review-publish';
import type { InstallProfile } from '../../skill-surface/plugin-manifest';
import {
  claimedRows,
  resolvedFail,
} from './review-acceptance-predicates';
import { checkAcceptanceChecklist, checkScopeGrowth, reviewGateSkip, type ReviewSkipReason } from './review-gate';
import { reviewInputRelativePath, type ReviewOpenThreadsStateV1 } from './review-input';
import {
  acceptanceRowSeat,
  carriedPassContext,
  gatekeeperReviewEvidence,
  reviewRule,
  round3DualFixCheckContext,
  round3FixCheckContext,
  REVIEW_START_HEADER,
  REVIEW_START_STATUS_HEADER,
} from './review-rules';
import {
  ACCEPTANCE_DISPOSITION_HEADER,
  claimStatusTarget,
  parseAcceptanceDisposition,
  parseAcceptanceRecord,
  parseClaimStatus,
  protocolComments,
  type AcceptanceRowV1,
  type BoardCommentPageV1,
  type BoardCommentV1,
} from '../source';

export { REVIEW_START_HEADER, REVIEW_START_STATUS_HEADER };
export const REVIEW_LAUNCH_BREAKER_LIMIT = 3;

/**
 * Review start (#2002): which open pull requests need a review seat now, and which seats. It is a pure projection
 * of the board and of the start markers on each pull request. It writes nothing.
 *
 * A start marker is one `repo-harness review start` comment with `Subject: <head sha>` and `Seat: gatekeeper|reviewer`. It covers
 * that head for that seat until a `repo-harness review start status` comment with `Status: released` names it. The marker is the
 * one record that a seat started for a head, so a second run, or a seat that ended without a record, never starts a second seat
 * of the same role. A released marker permits a retry without restarting the other seat. Three releases for one head and seat stop
 * retries for that seat. Review records are attributed by
 * `acceptanceRowSeat` (explicit `Seat:` on record or claim, or an unambiguous single start marker) and `planReview` reads the
 * configured `reviewer` seat (`ReviewInputV1.reviewer`). A High head starts the gatekeeper, and the reviewer too while the board
 * reports `second_review: pending` (unless a carried seatless Round-1 PASS already covers one seat's family). A Medium head prefers
 * the gatekeeper when the effective gatekeeper's family differs from the writer's, and selects the reviewer when the writer shares
 * the gatekeeper's family or the gatekeeper cannot launch. An unknown writer family starts no seat, because no seat is sure to
 * record `different-family`. A gatekeeper starts only when the effective gatekeeper (#2253) has a known model family, is not of
 * the writer's family where it gives the different-family row (a Medium head, or a High head that takes no reviewer row), and is not
 * of the reviewer family where the head takes a reviewer row. The reviewer starts only with a known family that differs from the
 * gatekeeper's on a High head and from the writer's on a Medium head.
 *
 * The two High seats of a head that no seat reviewed start in parallel on the same head (#3190 section 2.3). The reviewer alone starts
 * when the gatekeeper of the head is `pass` (`BoardPullRequestV1.gatekeeper_review`), and the gatekeeper alone after a gatekeeper FAIL.
 * In a fix round only the seat that returned FAIL starts: the PASS of the other seat carries to the fix head (#3187). The delta base
 * stays the newest earlier head that this seat finished reviewing (by `acceptanceRowSeat`, or legacy seatless family match against the
 * configured seats when two start markers existed), else the whole diff.
 */

export type ReviewSeat = 'gatekeeper' | 'reviewer';

export interface ReviewSeatStartV1 {
  readonly seat: ReviewSeat;
  readonly reviewer_family: string | null;
  /** The earlier head that this seat's own review finished; null gives the seat the whole diff. */
  readonly delta_from: string | null;
}

export type ReviewDecisionV1 =
  | {
    readonly pr: number; readonly action: 'start'; readonly head_ref: string; readonly head_sha: string;
    readonly base_ref?: string; readonly base_sha?: string;
    readonly tier: 'medium' | 'high'; readonly round: number; readonly seats: readonly ReviewSeatStartV1[];
    readonly writer_models: readonly string[]; readonly writer_family: string | null;
  }
  | { readonly pr: number; readonly action: 'skip'; readonly reason: ReviewSkipReason; readonly detail: string };

export interface ReviewInputV1 {
  readonly board: BoardV1;
  /** The comments of each open pull request of the board. */
  readonly comments: ReadonlyMap<number, BoardCommentPageV1>;
  /** `effectiveGatekeeper`: the seat that `seats argv gatekeeper` launches now, and its route line. */
  readonly gatekeeper: SeatRouteV1;
  /** Configured `reviewer` seat; defaults to `DEFAULT_SEATS_CONFIG.reviewer`. */
  readonly reviewer?: SeatConfigV1;
}

/** Why the effective gatekeeper cannot give this head its different-family review, or null when it can. */
function gatekeeperFamilyGap(gatekeeper: SeatRouteV1, writer: string | null, givesDifferentFamily: boolean, reviewer: string | null): string | null {
  const family = gatekeeperFamily(gatekeeper);
  if (gatekeeper.id === null) return 'no gatekeeper seat can launch';
  if (family === null) return `the model of seats.${gatekeeper.id}.model has no known family`;
  if (givesDifferentFamily && family === writer) return `the gatekeeper family ${family} is the writer family`;
  return reviewer !== null && family === reviewer ? `this head takes a reviewer row, so the gatekeeper family ${family} must differ from the reviewer family` : null;
}

/** A user-set model id is free text that a pasted secret can fill (#3250): a refusal names the seat, and the route line only when it holds no model. */
const routeWithoutModel = (gatekeeper: SeatRouteV1): string => (gatekeeper.id === null ? gatekeeper.line : `gatekeeper: ${gatekeeper.id}`);

const gatekeeperFamily = (gatekeeper: SeatRouteV1): string | null => gatekeeper.id === null || gatekeeper.seat.model === null ? null : modelFamily(gatekeeper.seat.model);

/** Why the configured reviewer cannot give this head an independent row, or null when it can. */
function reviewerFamilyGap(reviewer: string | null, writer: string | null, gatekeepers: readonly (string | null)[], tier: 'medium' | 'high', allowWriterFamily = false): string | null {
  // A user-set id is free text that a pasted secret can fill (#3250), so the skip names the field, not its value.
  if (reviewer === null) return 'the model of seats.reviewer.model has no known family, so its row cannot count as another family';
  if (!allowWriterFamily && tier === 'medium' && reviewer === writer) return `the reviewer family ${reviewer} is the writer family`;
  return (tier === 'high' || allowWriterFamily) && gatekeepers.includes(reviewer) ? `the reviewer family ${reviewer} is the gatekeeper family, so the two rows are not independent` : null;
}

/** Resolve the unique seat that recorded the earlier blocking FAIL on a confined fix head. */
function resolveSingleFailSeat(
  failRows: readonly AcceptanceRowV1[],
  carriedRows: readonly AcceptanceRowV1[],
  page: BoardCommentPageV1,
  reviewer: string | null,
  gkFamily: string | null,
): ReviewSeat | null {
  const failSeats = new Set<ReviewSeat>();
  for (const row of failRows) {
    const explicit = acceptanceRowSeat(row, page);
    if (explicit !== null) {
      failSeats.add(explicit);
      continue;
    }
    const family = row.model === null ? null : modelFamily(row.model);
    if (family !== null && reviewer !== null && gkFamily !== null && reviewer !== gkFamily) {
      if (family === reviewer) failSeats.add('reviewer');
      else if (family === gkFamily) failSeats.add('gatekeeper');
    }
  }
  if (failSeats.size === 1) return [...failSeats][0]!;
  if (failSeats.size > 1) return null;
  const passSeats = new Set(carriedRows.map(row => acceptanceRowSeat(row, page)).filter((seat): seat is ReviewSeat => seat !== null));
  if (passSeats.size === 1) return [...passSeats][0] === 'gatekeeper' ? 'reviewer' : 'gatekeeper';
  return null;
}

const field = (comment: BoardCommentV1, name: string): string | null => {
  const line = comment.body.replace(/\r\n/gu, '\n').split('\n').find(entry => entry.startsWith(`${name}: `));
  return line === undefined ? null : line.slice(name.length + 2).trim();
};

function releasedMarkerUrls(page: BoardCommentPageV1): ReadonlySet<string | null> {
  return new Set(protocolComments(page, REVIEW_START_STATUS_HEADER)
    .filter(comment => parseClaimStatus(comment)?.status.startsWith('released') === true)
    .map(claimStatusTarget));
}

/** The live markers of one seat: those that no `released` status names. */
function liveMarkers(page: BoardCommentPageV1, seat: ReviewSeat): BoardCommentV1[] {
  const released = releasedMarkerUrls(page);
  return protocolComments(page, REVIEW_START_HEADER).filter(comment => field(comment, 'Seat') === seat && !released.has(comment.url));
}

function releasedMarkersForHead(page: BoardCommentPageV1, head: string, seat: ReviewSeat): number {
  const released = releasedMarkerUrls(page);
  return protocolComments(page, REVIEW_START_HEADER).filter(comment =>
    released.has(comment.url) && field(comment, 'Subject') === head && field(comment, 'Seat') === seat).length;
}

/**
 * The newest earlier head that has an acceptance row belonging to this seat (`acceptanceRowSeat` first, else legacy
 * seatless row matched against distinct configured `reviewer` and `gkFamily`). Works with or without a live start
 * marker when `acceptanceRowSeat` establishes the seat; otherwise returns null so that seat reviews the whole diff.
 */
function deltaBase(page: BoardCommentPageV1, head: string, seat: ReviewSeat, reviewer: string | null, gkFamily: string | null): string | null {
  const own = (row: AcceptanceRowV1): boolean => {
    const resolved = acceptanceRowSeat(row, page);
    if (resolved !== null) return resolved === seat;
    if (reviewer === null || gkFamily === null || reviewer === gkFamily) return false;
    const family = row.model === null ? null : modelFamily(row.model);
    return family !== null && (seat === 'reviewer' ? family === reviewer : family === gkFamily);
  };
  let best: { readonly subject_sha: string; readonly created_at: string } | null = null;
  for (const record of protocolComments(page, ACCEPTANCE_RECORD_HEADER)) {
    const rows = parseAcceptanceRecord(record);
    if (rows === null) continue;
    for (const row of rows) {
      if (row.subject_sha === head || !own(row)) continue;
      if (best === null || record.created_at >= best.created_at) {
        best = { subject_sha: row.subject_sha, created_at: record.created_at };
      }
    }
  }
  return best === null ? null : best.subject_sha;
}

/**
 * The round of a head: the round of an acceptance row, claim, or live Round-3+ start marker that already names it,
 * else one past the newest round of any of them. Live Round-3+ start markers bind Round 3 to its first started SHA while released markers allow same-head retries.
 */
function roundOf(page: BoardCommentPageV1, head: string): number {
  const released = releasedMarkerUrls(page);
  const rows = [
    ...protocolComments(page, ACCEPTANCE_RECORD_HEADER).flatMap(record => parseAcceptanceRecord(record) ?? []).map(row => ({ round: row.round, subject: row.subject_sha })),
    ...protocolComments(page, 'repo-harness acceptance claim').map(claim => ({ round: Number(field(claim, 'Round')), subject: field(claim, 'Subject') })).filter(row => Number.isSafeInteger(row.round) && row.round > 0),
    ...protocolComments(page, REVIEW_START_HEADER)
      .filter(comment => !released.has(comment.url))
      .map(comment => ({ round: Number(field(comment, 'Round')), subject: field(comment, 'Subject') }))
      .filter(row => Number.isSafeInteger(row.round) && row.round >= 3 && row.subject !== null && row.subject !== ''),
  ];
  return rows.find(row => row.subject === head)?.round ?? Math.max(0, ...rows.map(row => row.round)) + 1;
}

export interface ReviewPacketBinding {
  readonly pr: number;
  readonly head_sha: string;
  readonly seat: SeatId;
  readonly tier: 'medium' | 'high';
  readonly round: number;
}

export const REVIEW_LAUNCH_LINE = '\nReview launch: ';
const REVIEW_LAUNCH_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

export function isJsonlReviewLaunch(prompt: string): boolean {
  const at = prompt.lastIndexOf(REVIEW_LAUNCH_LINE);
  return at !== -1 && REVIEW_LAUNCH_ID.test(prompt.slice(at + REVIEW_LAUNCH_LINE.length));
}

/** The packet header binds the review to its subject and round. */
const PACKET_HEAD = /Task: review PR #(?<pr>[1-9][0-9]*) at head (?<head>[0-9a-f]{40}|[0-9a-f]{64}) \(tier (?<tier>medium|high), round (?<round>[1-9][0-9]*)\), as the (?<seat>[a-z]+(?:-[a-z]+)*) of repo-harness-issue-flow\./u;

export function parseReviewPacket(text: string): ReviewPacketBinding | null {
  const fields = PACKET_HEAD.exec(text)?.groups;
  if (fields === undefined) return null;
  const { pr, head, tier, round } = fields;
  const seat = SEAT_IDS.find(id => id === fields.seat);
  if (seat === undefined || !isReviewSeat(seat) || (tier !== 'medium' && tier !== 'high') || !Number.isSafeInteger(Number(round))) return null;
  return { pr: Number(pr), head_sha: head!, seat, tier, round: Number(round) };
}

export function reviewPacketHeader(decision: Extract<ReviewDecisionV1, { action: 'start' }>, start: ReviewSeatStartV1): string {
  return `Task: review PR #${decision.pr} at head ${decision.head_sha} (tier ${decision.tier}, round ${decision.round}), as the ${start.seat} of repo-harness-issue-flow.`;
}

function reviewScope(tier: 'medium' | 'high', seat: ReviewSeat, deltaFrom: string | null): string {
  if (deltaFrom !== null) {
    return `This is a fix check. Confirm the fix of each earlier blocking finding at this head. An earlier finding stays open only when its own case still fails. Review the hunks that changed since ${deltaFrom}. A new finding blocks only when it is in those hunks and the fix introduced the defect: the trigger reaches the defect at this head and does not reach it at ${deltaFrom}. Every other new finding is at most a P2, also when the fix moved or rewrote the lines of a defect that ${deltaFrom} already had. The exceptions are a P0, and an I1 or I2 finding with a trigger.`;
  }
  if (tier === 'high' && seat === 'reviewer') {
    return 'You are the second review of a High head. Report only I1 and I2 defects, and defects on a configured I3 path. The gatekeeper reviews the rest.';
  }
  return 'Review the whole diff. Group findings by bug family: one finding lists every sibling case.';
}

function deltaOpenThreadsLines(
  pr: number,
  deltaFrom: string | null,
  openThreads?: ReviewOpenThreadsStateV1,
  profile: InstallProfile = 'local',
): readonly string[] {
  if (deltaFrom === null) return [];
  if (openThreads?.status === 'observed') {
    if (openThreads.threads.length === 0) {
      return ['Open review-publish threads eligible for confirmed_fixed: none (use []).'];
    }
    const header = profile === 'cloud'
      ? 'Open review-publish threads eligible for confirmed_fixed (copy the numeric root comment IDs below):'
      : 'Open review-publish threads eligible for confirmed_fixed (copy exact PRRT_... thread IDs below; never use PRRC_... comment IDs, finding names, or bot threads):';
    return [
      header,
      ...openThreads.threads.map(thread => `- ${thread.id} | ${thread.finding ?? '(no finding header)'} (round ${thread.round})${thread.url === null ? '' : ` | ${thread.url}`}`),
    ];
  }
  const reason = openThreads?.reason ?? 'thread list not queried';
  return [profile === 'cloud'
    ? `Open review-publish threads eligible for confirmed_fixed: unavailable (${reason}); inspect open review-publish threads on PR #${pr} before setting confirmed_fixed.`
    : `Open review-publish threads eligible for confirmed_fixed: unavailable (${reason}); inspect open PRRT_... review-publish threads on PR #${pr} before setting confirmed_fixed.`];
}

/** The task text and receipt format for a read-only review seat. */
export function reviewPacket(
  decision: Extract<ReviewDecisionV1, { action: 'start' }>,
  start: ReviewSeatStartV1,
  harness: SeatReviewHarness,
  openThreads?: ReviewOpenThreadsStateV1,
  profile: InstallProfile = 'local',
): string {
  const receipt = receiptSkeleton({ round: decision.round, subject_sha: decision.head_sha, risk_tier: decision.tier, harness }, profile);
  const inputPath = reviewInputRelativePath(decision.pr, decision.round);
  const baseLabel = decision.base_ref !== undefined || decision.base_sha !== undefined
    ? (decision.base_ref && decision.base_sha ? `${decision.base_ref} (${decision.base_sha})` : (decision.base_sha ?? decision.base_ref!))
    : null;
  const baseLine = baseLabel === null
    ? null
    : start.delta_from === null
      ? `PR base for the full diff: ${baseLabel}.${decision.base_sha ? ` Compare ${decision.base_sha}...${decision.head_sha} instead of assuming main.` : ''}`
      : `PR base: ${baseLabel}.`;
  return [
    reviewPacketHeader(decision, start),
    `The worktree is at that head. ${reviewScope(decision.tier, start.seat, start.delta_from)}`,
    ...(baseLine === null ? [] : [baseLine]),
    `Read ${inputPath} first (online fallback: gh pr view ${decision.pr} --comments). You are read-only.`,
    'Stay strictly inside this PR worktree for all file reads and searches (never recursively scan /tmp, /private/tmp, $HOME, ~/Library, or sibling worktrees). Run a command only when evidence is missing, stale, or failed, or to prove one specific suspected defect; never rerun passing CI checks or write large fuzz suites.',
    ...(decision.tier === 'high' ? [
      'For security or credential-redaction diffs, use clearly synthetic non-secret placeholders (such as "example_value" or "TEST_PLACEHOLDER") in probes and findings rather than realistic token prefixes or exploit payloads.',
    ] : []),
    `Writer models from the head branch claims: ${JSON.stringify(decision.writer_models)}. Writer model family: ${decision.writer_family ?? 'unknown'}.`,
    `Planned reviewer model family: ${start.reviewer_family ?? 'unknown'}. Set model_relation using the writer family above and the family of the model you actually used. When you ran as planned, use the planned reviewer family. Use same-family when both families are known and equal, different-family when both are known and differ, and unknown when either family is unknown.`,
    `Grade only the lines that the PR changes; a defect that ${decision.base_ref ?? 'main'} already has is a P3.`,
    REVIEW_SEVERITY_BAR,
    'In each P0 or P1 finding, "trigger" holds that command or input, or those steps in order, and "fix" names the smallest change that removes the trigger. Do not ask for a guard that the trigger does not need.',
    'Write at most five P3 notes, one line each.',
    ...deltaOpenThreadsLines(decision.pr, start.delta_from, openThreads, profile),
    'Do not publish. End your last reply with the line RECEIPT-JSON and then this receipt as one JSON object, with your values in place of each <...>. Include only your findings and write each line number as an integer.',
    receipt,
  ].join('\n');
}

function hasBlockingRound3Fail(page: BoardCommentPageV1, headSha: string): boolean {
  const dispositions = protocolComments(page, ACCEPTANCE_DISPOSITION_HEADER)
    .flatMap(comment => parseAcceptanceDisposition(comment) ?? []);
  const round3HeadItems: Array<{ readonly record: BoardCommentV1; readonly row: AcceptanceRowV1 }> = [];
  for (const record of protocolComments(page, ACCEPTANCE_RECORD_HEADER)) {
    const rows = parseAcceptanceRecord(record);
    if (rows === null) continue;
    for (const row of rows) {
      if (row.subject_sha === headSha && row.round === 3) {
        round3HeadItems.push({ record, row });
      }
    }
  }
  if (round3HeadItems.length === 0) return false;
  const claimed = new Set(claimedRows({ comments: page }, round3HeadItems.map(item => item.row)));
  return round3HeadItems.some(
    item => claimed.has(item.row) && item.row.verdict === 'FAIL' && !resolvedFail(item.record, item.row, dispositions),
  );
}

export function planReview(input: ReviewInputV1): readonly ReviewDecisionV1[] {
  const { board } = input;
  return board.pull_requests.map((pr): ReviewDecisionV1 => {
    const skip = (reason: ReviewSkipReason, detail: string): ReviewDecisionV1 => ({ pr: pr.number, action: 'skip', reason, detail });
    const gated = reviewGateSkip(board, pr);
    if (gated !== null) return skip(gated.reason, gated.detail);
    // Dual sign-off uses both seats only for an I1/I2, I3 or incomplete-evidence head; every other head takes one cross-family seat.
    const rule = reviewRule(pr, pr.tier, pr.dual_review, board.autopilot);
    if (rule === 'none' || rule === 'verified_low') return skip('accepted', 'a Low pull request takes no review seat');
    const tier = rule === 'dual' ? 'high' : 'medium';
    if (tier === 'medium' && pr.writer_family === null) return skip('writer_family_unknown', 'no writer claim of the head branch has a Model line with a known family, so no seat is sure to be the other family');
    const page = input.comments.get(pr.number);
    if (page === undefined) return skip('started', 'the comments of the pull request were not read');
    if (page.truncated) return skip('started', 'older comments were not read, so a start marker cannot be ruled out');
    const round = roundOf(page, pr.head_sha);
    if (round > 3) {
      return skip('review_round_cap', `pull request reached round ${round}; at most 3 review rounds are allowed on one PR`);
    }
    if (pr.is_draft && round >= 2) {
      return skip('draft', 'round 2 and later reviews require a ready pull request with green Required / CI');
    }
    if (round === 3 && (pr.review_fail !== null || hasBlockingRound3Fail(page, pr.head_sha))) {
      return skip('review_round_cap', `${pr.head_sha} already has a blocking round-3 FAIL; close/narrow and redispatch`);
    }
    const checklistSkip = checkAcceptanceChecklist(board, pr);
    if (checklistSkip !== null) return skip(checklistSkip.reason, checklistSkip.detail);
    const scopeSkip = checkScopeGrowth(board, pr, page);
    if (scopeSkip !== null) return skip(scopeSkip.reason, scopeSkip.detail);
    const reviewerSeat = input.reviewer ?? DEFAULT_SEATS_CONFIG.reviewer;
    const reviewer = reviewerSeat.model === null ? null : modelFamily(reviewerSeat.model);
    const gkFamily = gatekeeperFamily(input.gatekeeper);
    const relayOpen = pr.gatekeeper_review === 'pass';
    if (pr.review_fail !== null && pr.second_review === 'recorded' && relayOpen) {
      return skip('started', `${pr.head_sha} already has a recorded FAIL; fix or close before another round`);
    }
    const carryCtx = carriedPassContext({ head_sha: pr.head_sha, comments: page });
    const rawCarried = pr.carried_fix_confined !== true
      ? []
      : rule === 'medium'
        ? carryCtx.rows.filter(row => row.different_family)
        : carryCtx.rows;
    const r3Ctx = round === 3 ? round3FixCheckContext({ head_sha: pr.head_sha, comments: page }) : null;
    const r3DualCtx = round === 3 && tier === 'high' ? round3DualFixCheckContext({ head_sha: pr.head_sha, comments: page }) : null;
    const r3Seat = r3Ctx === null ? null : r3Ctx.fail_seat ?? resolveSingleFailSeat(r3Ctx.fail_rows, rawCarried, page, reviewer, gkFamily);
    const r3SingleConfined = round === 3
      && r3Ctx !== null
      && pr.round3_fix_confined === true
      && (tier !== 'high' || (carryCtx.target_round === 3 && pr.carried_fix_confined === true && rawCarried.length > 0))
      && r3Seat !== null;
    const r3DualUnconfined = round === 3 && tier === 'high' && !r3SingleConfined && r3DualCtx !== null && pr.round3_dual_eligible === true;
    if (round === 3 && !r3SingleConfined && !r3DualUnconfined) {
      return skip('review_round_cap', 'round 3 only runs as a confined single-seat fix check (non-I1/I2/I3 observed delta) or a dual-seat fix check on a dual head with an observed delta and zero PASS carry; close/narrow and redispatch');
    }
    const carried = r3DualUnconfined ? [] : rawCarried;
    const carriedFamilies = carried.map(row => (row.model === null ? null : modelFamily(row.model))).filter((family): family is string => family !== null);
    // When a High head carries an unattributed legacy carried PASS (`pr.gatekeeper_review === 'none'` and `pr.second_review === 'pending'`),
    // match its model family against the configured seats so only the seat that failed re-runs.
    const carriedReviewerOnly = carried.length > 0 && pr.second_review === 'pending' && !relayOpen && pr.gatekeeper_review === 'none'
      && reviewer !== null && reviewer !== gkFamily && carriedFamilies.includes(reviewer);
    const carriedGatekeeperOnly = carried.length > 0 && pr.second_review === 'pending' && !relayOpen && pr.gatekeeper_review === 'none'
      && gkFamily !== null && gkFamily !== reviewer && carriedFamilies.includes(gkFamily);
    const mediumUseReviewer = (gkFamily === null && input.gatekeeper.id === null && reviewer !== null && reviewer !== pr.writer_family)
      || (gkFamily !== null && pr.writer_family === gkFamily);
    // For a confined Medium fix head carrying a different-family PASS, route the fix check to the seat that raised the prior blocking FAIL.
    const mediumFailSeat = round === 3
      ? r3Seat
      : rule === 'medium' && pr.carried_fix_confined === true && carried.length > 0
        ? resolveSingleFailSeat(carryCtx.fail_rows, carried, page, reviewer, gkFamily)
        : null;
    const required: readonly ReviewSeat[] = round === 3 && r3SingleConfined
      ? [r3Seat!]
      : tier === 'medium' ? [mediumFailSeat ?? (mediumUseReviewer ? 'reviewer' : 'gatekeeper')]
      : pr.second_review !== 'pending' ? ['gatekeeper']
      : relayOpen || carriedGatekeeperOnly ? ['reviewer']
      : carriedReviewerOnly ? ['gatekeeper']
      : pr.gatekeeper_review === 'none' ? ['gatekeeper', 'reviewer']
      : ['gatekeeper'];
    const pending = required.filter(seat => !liveMarkers(page, seat).some(marker => field(marker, 'Subject') === pr.head_sha));
    if (pending.length === 0) {
      // A High head whose gatekeeper failed, or whose verdict is unknown, waits for the gatekeeper; the reviewer starts after a PASS.
      if (tier === 'high' && pr.second_review === 'pending' && !relayOpen && !carriedReviewerOnly && pr.gatekeeper_review !== 'none') {
        return skip('started', `the gatekeeper started for ${pr.head_sha} and recorded ${pr.gatekeeper_review}; the reviewer starts after a PASS`);
      }
      return skip('started', `a start marker of every required seat covers ${pr.head_sha}`);
    }
    const attempts = pending.map(seat => ({ seat, released: releasedMarkersForHead(page, pr.head_sha, seat) }));
    const seats = attempts.filter(({ released }) => released < REVIEW_LAUNCH_BREAKER_LIMIT)
      .map(({ seat }): ReviewSeatStartV1 => ({
        seat, reviewer_family: seat === 'gatekeeper' ? gkFamily : reviewer,
        delta_from: round === 3 && r3SingleConfined && r3Ctx !== null ? r3Ctx.source_sha : deltaBase(page, pr.head_sha, seat, reviewer, gkFamily),
      }));
    if (seats.length === 0) {
      const counts = attempts.map(({ seat, released }) => `${seat} (${released})`).join(', ');
      return skip('launch_circuit_broken', `${counts} reached the limit of ${REVIEW_LAUNCH_BREAKER_LIMIT} released review starts for ${pr.head_sha}. Inspect before retrying or push a new head.`);
    }
    // A High head that takes a reviewer row needs a gatekeeper of another family than the reviewer's, or the two rows are one family.
    const reviewerRow = tier === 'high' && pr.second_review !== 'not_required';
    const hasCarriedDifferentFamily = carried.some(row => row.different_family);
    // Where the reviewer takes part in a High head, or a valid carried different-family PASS covers Medium/R3, the active seat does not need to differ from the writer family.
    const givesDifferentFamily = tier === 'medium'
      ? !hasCarriedDifferentFamily
      : round === 3 && r3SingleConfined
        ? !hasCarriedDifferentFamily
        : pr.second_review === 'not_required';
    const gatekeeperGap = seats.some(entry => entry.seat === 'gatekeeper') ? gatekeeperFamilyGap(input.gatekeeper, pr.writer_family, givesDifferentFamily, reviewerRow ? reviewer : null) : null;
    if (gatekeeperGap !== null) return skip('review_family_unavailable', `${gatekeeperGap}; ${routeWithoutModel(input.gatekeeper)}`);
    if (seats.some(entry => entry.seat === 'reviewer')) {
      const carriedGkFamilies = carried
        .filter(row => acceptanceRowSeat(row, page) === 'gatekeeper' || (acceptanceRowSeat(row, page) === null && carriedGatekeeperOnly))
        .map(row => (row.model === null ? null : modelFamily(row.model)))
        .filter((family): family is string => family !== null);
      const families = tier === 'high' && relayOpen
        ? gatekeeperReviewEvidence({ comments: page, head_sha: pr.head_sha }, carried).passFamilies
        : carriedGkFamilies.length > 0 || (tier === 'medium' && mediumFailSeat !== null && hasCarriedDifferentFamily)
          ? (carriedGkFamilies.length > 0 ? carriedGkFamilies : carriedFamilies)
          : [gkFamily];
      if (families.length === 0) return skip('review_family_unavailable', 'the gatekeeper PASS has no recorded model family');
      const gap = reviewerFamilyGap(reviewer, pr.writer_family, families, tier, tier === 'medium' && hasCarriedDifferentFamily);
      if (gap !== null) return skip('review_family_unavailable', gap);
    }
    return {
      pr: pr.number, action: 'start', head_ref: pr.head_ref, head_sha: pr.head_sha,
      base_ref: pr.base_ref, base_sha: pr.base_sha, tier, round, seats,
      writer_models: pr.writer_models, writer_family: pr.writer_family,
    };
  });
}
