import { ACCEPTANCE_RECORD_HEADER, type BoardPullRequestV1, type BoardV1 } from './board';
import { planRefusal, prHasCommentHold, requiredCheckDetail } from './merge';
import type { SeatRouteV1 } from './seat-routing';
import { DEFAULT_SEATS_CONFIG, isReviewSeat, SEAT_IDS, type SeatConfigV1, type SeatId } from './seats-settings';
import { isRecord } from '../evidence/is-record';
import { REVIEW_SEVERITY_BAR } from '../review/finding-severity';
import { modelFamily } from '../review/model-family';
import { acceptanceReviewRound, receiptSkeleton, type SeatReviewHarness } from '../review/review-publish';
import {
  acceptanceRowSeat,
  carriedPassContext,
  gatekeeperReviewEvidence,
  reviewRule,
  REVIEW_START_HEADER,
  REVIEW_START_STATUS_HEADER,
} from './review-rules';
import { claimStatusTarget, newestProtocolComment, parseAcceptanceRecord, parseClaimStatus, protocolComments, WRITE_ACCESS, type AcceptanceRowV1, type BoardCommentPageV1, type BoardCommentV1 } from './source';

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

export type ReviewSkipReason = 'not_open' | 'draft' | 'ci_not_green' | 'accepted' | 'acceptance_unknown' | 'started' | 'launch_circuit_broken' | 'writer_family_unknown' | 'review_family_unavailable' | 'plan_hold' | 'plan_unavailable' | 'merge_hold';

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

/** Resolve the unique seat that recorded the round-1 blocking FAIL on a confined Medium fix head. */
function resolveMediumFailSeat(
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
 * The newest earlier head that a live marker of this seat started and that has an acceptance row belonging to this seat
 * (`acceptanceRowSeat` first, else legacy seatless row on an earlier head with two start markers matched against distinct
 * configured `reviewer` and `gkFamily`). A start without such a row gives no base, so that seat reviews the whole diff.
 */
function deltaBase(page: BoardCommentPageV1, head: string, seat: ReviewSeat, reviewer: string | null, gkFamily: string | null): string | null {
  const own = (row: NonNullable<ReturnType<typeof parseAcceptanceRecord>>[number]): boolean => {
    const resolved = acceptanceRowSeat(row, page);
    if (resolved !== null) return resolved === seat;
    if (reviewer === null || gkFamily === null || reviewer === gkFamily) return false;
    const family = row.model === null ? null : modelFamily(row.model);
    return family !== null && (seat === 'reviewer' ? family === reviewer : family === gkFamily);
  };
  const recorded = new Set(protocolComments(page, ACCEPTANCE_RECORD_HEADER).flatMap(record => parseAcceptanceRecord(record) ?? []).filter(own).map(row => row.subject_sha));
  const earlier = liveMarkers(page, seat).filter(marker => field(marker, 'Subject') !== head && recorded.has(field(marker, 'Subject') ?? ''));
  const newest = earlier.length === 0 ? null : newestProtocolComment({ ...page, comments: earlier }, REVIEW_START_HEADER);
  return newest === null ? null : field(newest, 'Subject');
}

/**
 * The round of a head: the round of an acceptance row or claim that already names it (a High head has two reviews of one round),
 * else one past the newest round of any of them. A claim counts too, so a publish that stopped after its claim keeps its round.
 */
function roundOf(page: BoardCommentPageV1, head: string): number {
  const rows = [
    ...protocolComments(page, ACCEPTANCE_RECORD_HEADER).flatMap(record => parseAcceptanceRecord(record) ?? []).map(row => ({ round: row.round, subject: row.subject_sha })),
    ...protocolComments(page, 'repo-harness acceptance claim').map(claim => ({ round: Number(field(claim, 'Round')), subject: field(claim, 'Subject') })).filter(row => Number.isSafeInteger(row.round) && row.round > 0),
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

export interface ReviewOpenThreadV1 {
  readonly id: string;
  readonly round: number;
  readonly finding: string | null;
  readonly url: string | null;
}

export type ReviewOpenThreadsStateV1 =
  | { readonly status: 'observed'; readonly threads: readonly ReviewOpenThreadV1[] }
  | { readonly status: 'unavailable'; readonly reason: string };

const REVIEW_THREAD_ID = /^PRRT_[A-Za-z0-9_=-]+$/u;
const REVIEW_THREAD_FINDING = /^\*\*(P[0-2]\s+[^*\r\n]+)\*\*/u;

/**
 * Open earlier-round `review publish` threads eligible for `confirmed_fixed`:
 * unresolved `PRRT_...` threads whose first comment belongs to a write-access
 * acceptance review from a round strictly before `beforeRound`. Duplicate
 * finding headers remain separate entries under their distinct thread IDs.
 */
export function extractOpenReviewPublishThreads(rawThreads: readonly unknown[], beforeRound: number): ReviewOpenThreadV1[] {
  if (!Number.isSafeInteger(beforeRound) || beforeRound < 1) return [];
  const threads: ReviewOpenThreadV1[] = [];
  const seenIds = new Set<string>();
  for (const node of rawThreads) {
    if (!isRecord(node) || node.isResolved !== false) continue;
    const id = node.id;
    if (typeof id !== 'string' || id.length > 256 || !REVIEW_THREAD_ID.test(id) || seenIds.has(id)) continue;
    const comments = isRecord(node.comments) && Array.isArray(node.comments.nodes) ? node.comments.nodes : null;
    const first = comments !== null && comments.length > 0 && isRecord(comments[0]) ? comments[0] : null;
    if (first === null) continue;
    const review = isRecord(first.pullRequestReview) ? first.pullRequestReview : null;
    if (review === null) continue;
    const reviewBody = review.body;
    const association = review.authorAssociation;
    if (typeof reviewBody !== 'string' || typeof association !== 'string' || !WRITE_ACCESS.has(association)) continue;
    const round = acceptanceReviewRound(reviewBody);
    if (round === null || !Number.isSafeInteger(round) || round < 1 || round >= beforeRound) continue;
    const firstLine = typeof first.body === 'string'
      ? (first.body.split(/\r?\n/u).find(line => line.trim() !== '')?.trim() ?? '')
      : '';
    const findingMatch = REVIEW_THREAD_FINDING.exec(firstLine);
    const finding = findingMatch === null ? null : findingMatch[1]!.trim();
    const rawUrl = typeof first.url === 'string' ? first.url.trim() : '';
    const url = rawUrl !== '' && !/[\r\n]/u.test(rawUrl) ? rawUrl : null;
    seenIds.add(id);
    threads.push(Object.freeze({ id, round, finding, url }));
  }
  return threads.sort((left, right) => left.round - right.round || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

function deltaOpenThreadsLines(pr: number, deltaFrom: string | null, openThreads?: ReviewOpenThreadsStateV1): readonly string[] {
  if (deltaFrom === null) return [];
  if (openThreads?.status === 'observed') {
    if (openThreads.threads.length === 0) {
      return ['Open review-publish threads eligible for confirmed_fixed: none (use []).'];
    }
    return [
      'Open review-publish threads eligible for confirmed_fixed (copy exact PRRT_... thread IDs below; never use PRRC_... comment IDs, finding names, or bot threads):',
      ...openThreads.threads.map(thread => `- ${thread.id} | ${thread.finding ?? '(no finding header)'} (round ${thread.round})${thread.url === null ? '' : ` | ${thread.url}`}`),
    ];
  }
  const reason = openThreads?.reason ?? 'thread list not queried';
  return [`Open review-publish threads eligible for confirmed_fixed: unavailable (${reason}); inspect open PRRT_... review-publish threads on PR #${pr} before setting confirmed_fixed.`];
}

/** The task text and receipt format for a read-only review seat. */
export function reviewPacket(
  decision: Extract<ReviewDecisionV1, { action: 'start' }>,
  start: ReviewSeatStartV1,
  harness: SeatReviewHarness,
  openThreads?: ReviewOpenThreadsStateV1,
): string {
  const receipt = receiptSkeleton({ round: decision.round, subject_sha: decision.head_sha, risk_tier: decision.tier, harness });
  return [
    reviewPacketHeader(decision, start),
    `The worktree is at that head. ${reviewScope(decision.tier, start.seat, start.delta_from)}`,
    `Read the PR body, the issue and the recorded evidence first: gh pr view ${decision.pr} --comments. You are read-only.`,
    `Writer models from the head branch claims: ${JSON.stringify(decision.writer_models)}. Writer model family: ${decision.writer_family ?? 'unknown'}.`,
    `Planned reviewer model family: ${start.reviewer_family ?? 'unknown'}. Set model_relation using the writer family above and the family of the model you actually used. When you ran as planned, use the planned reviewer family. Use same-family when both families are known and equal, different-family when both are known and differ, and unknown when either family is unknown.`,
    'Grade only the lines that the PR changes; a defect that main already has is a P3.',
    REVIEW_SEVERITY_BAR,
    'In each P0 or P1 finding, "trigger" holds that command or input, or those steps in order, and "fix" names the smallest change that removes the trigger. Do not ask for a guard that the trigger does not need.',
    'Write at most five P3 notes, one line each.',
    ...deltaOpenThreadsLines(decision.pr, start.delta_from, openThreads),
    'Do not publish. End your last reply with the line RECEIPT-JSON and then this receipt as one JSON object, with your values in place of each <...>. Include only your findings and write each line number as an integer.',
    receipt,
  ].join('\n');
}

/** Pre-comment gate for review eligibility: shared by `runReview` (to avoid wasted comment reads) and `planReview`. */
export function reviewGateSkip(board: BoardV1, pr: BoardPullRequestV1): { readonly reason: ReviewSkipReason; readonly detail: string } | null {
  if (pr.state !== 'open') return { reason: 'not_open', detail: `the pull request is ${pr.state}` };
  const refused = planRefusal(board, pr);
  if (refused !== null) return refused;
  if (prHasCommentHold(board, pr)) return { reason: 'merge_hold', detail: 'the pull request or a linked issue has a merge hold' };
  if (pr.acceptance.status === 'accepted') return { reason: 'accepted', detail: `an acceptance covers ${pr.head_sha}` };
  if (pr.acceptance.status === 'unknown') return { reason: 'acceptance_unknown', detail: pr.acceptance.reason };
  if (pr.is_draft) {
    if (pr.base_ref !== board.default_branch) {
      return { reason: 'draft', detail: `the pull request is a stacked draft on ${pr.base_ref}` };
    }
    const fastCheck = pr.draft_fast_check;
    if (fastCheck === undefined || fastCheck.status === 'missing') {
      return { reason: 'draft', detail: 'the pull request is a draft without passing fast checks' };
    }
    if (fastCheck.status !== 'success') {
      return { reason: 'ci_not_green', detail: requiredCheckDetail(fastCheck) };
    }
  } else if (pr.required_check.status !== 'success') {
    return { reason: 'ci_not_green', detail: requiredCheckDetail(pr.required_check) };
  }
  return null;
}

export function planReview(input: ReviewInputV1): readonly ReviewDecisionV1[] {
  const { board } = input;
  return board.pull_requests.map((pr): ReviewDecisionV1 => {
    const skip = (reason: ReviewSkipReason, detail: string): ReviewDecisionV1 => ({ pr: pr.number, action: 'skip', reason, detail });
    const gated = reviewGateSkip(board, pr);
    if (gated !== null) return skip(gated.reason, gated.detail);
    // Dual sign-off uses both seats for High/unknown tiers (and Low without skip); Medium keeps its single cross-family seat.
    const rule = reviewRule(pr, pr.tier, board.autopilot);
    const tier = rule === 'dual' ? 'high' : pr.tier ?? 'high';
    if (tier === 'low') return skip('accepted', 'a Low pull request takes no review seat');
    if (tier === 'medium' && pr.writer_family === null) return skip('writer_family_unknown', 'no writer claim of the head branch has a Model line with a known family, so no seat is sure to be the other family');
    const page = input.comments.get(pr.number);
    if (page === undefined) return skip('started', 'the comments of the pull request were not read');
    if (page.truncated) return skip('started', 'older comments were not read, so a start marker cannot be ruled out');
    const round = roundOf(page, pr.head_sha);
    if (pr.is_draft && round >= 2) {
      return skip('draft', 'round 2 and later reviews require a ready pull request with green Required / CI');
    }
    const reviewerSeat = input.reviewer ?? DEFAULT_SEATS_CONFIG.reviewer;
    const reviewer = reviewerSeat.model === null ? null : modelFamily(reviewerSeat.model);
    const gkFamily = gatekeeperFamily(input.gatekeeper);
    // A High head that no seat reviewed starts both seats in parallel (#3190 section 2.3); after a gatekeeper PASS, also a carried one,
    // only the reviewer starts, and after a gatekeeper FAIL only the gatekeeper. A Medium head prefers gatekeeper when it can give a
    // different-family review (`gkFamily !== null && gkFamily !== pr.writer_family`), and falls back to `reviewer` when gatekeeper
    // shares the writer's family or has no launchable route while `reviewer` is a known other family.
    const relayOpen = pr.gatekeeper_review === 'pass';
    const carryCtx = carriedPassContext({ head_sha: pr.head_sha, comments: page });
    const carried = rule === 'high'
      ? carryCtx.rows
      : rule === 'medium' && pr.carried_fix_confined === true
        ? carryCtx.rows.filter(row => row.different_family)
        : [];
    const carriedFamilies = carried.map(row => (row.model === null ? null : modelFamily(row.model))).filter((family): family is string => family !== null);
    // When a High head carries an unattributed legacy Round-1 PASS (`pr.gatekeeper_review === 'none'` and `pr.second_review === 'pending'`),
    // match its model family against the configured seats so only the seat that failed re-runs.
    const carriedReviewerOnly = carried.length > 0 && pr.second_review === 'pending' && !relayOpen && pr.gatekeeper_review === 'none'
      && reviewer !== null && reviewer !== gkFamily && carriedFamilies.includes(reviewer);
    const carriedGatekeeperOnly = carried.length > 0 && pr.second_review === 'pending' && !relayOpen && pr.gatekeeper_review === 'none'
      && gkFamily !== null && gkFamily !== reviewer && carriedFamilies.includes(gkFamily);
    const mediumUseReviewer = (gkFamily === null && input.gatekeeper.id === null && reviewer !== null && reviewer !== pr.writer_family)
      || (gkFamily !== null && pr.writer_family === gkFamily);
    // For a confined Medium fix head carrying a different-family round-1 PASS, route the fix check to the seat that raised the round-1 blocking FAIL.
    const mediumFailSeat = rule === 'medium' && pr.carried_fix_confined === true && carried.length > 0
      ? resolveMediumFailSeat(carryCtx.fail_rows, carried, page, reviewer, gkFamily)
      : null;
    const required: readonly ReviewSeat[] = tier === 'medium' ? [mediumFailSeat ?? (mediumUseReviewer ? 'reviewer' : 'gatekeeper')]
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
        delta_from: deltaBase(page, pr.head_sha, seat, reviewer, gkFamily),
      }));
    if (seats.length === 0) {
      const counts = attempts.map(({ seat, released }) => `${seat} (${released})`).join(', ');
      return skip('launch_circuit_broken', `${counts} reached the limit of ${REVIEW_LAUNCH_BREAKER_LIMIT} released review starts for ${pr.head_sha}. Inspect before retrying or push a new head.`);
    }
    // A High head that takes a reviewer row needs a gatekeeper of another family than the reviewer's, or the two rows are one family.
    const reviewerRow = tier === 'high' && pr.second_review !== 'not_required';
    // Where the reviewer takes part in a High head, or a valid carried different-family PASS covers Medium, the active seat does not need to differ from the writer family.
    const givesDifferentFamily = (tier === 'medium' && mediumFailSeat === null) || (tier === 'high' && pr.second_review === 'not_required');
    const gatekeeperGap = seats.some(entry => entry.seat === 'gatekeeper') ? gatekeeperFamilyGap(input.gatekeeper, pr.writer_family, givesDifferentFamily, reviewerRow ? reviewer : null) : null;
    if (gatekeeperGap !== null) return skip('review_family_unavailable', `${gatekeeperGap}; ${routeWithoutModel(input.gatekeeper)}`);
    if (seats.some(entry => entry.seat === 'reviewer')) {
      const families = tier === 'high' && relayOpen
        ? gatekeeperReviewEvidence({ comments: page, head_sha: pr.head_sha }, rule === 'high').passFamilies
        : carriedGatekeeperOnly || (tier === 'medium' && mediumFailSeat !== null)
          ? carriedFamilies
          : [gkFamily];
      if (families.length === 0) return skip('review_family_unavailable', 'the gatekeeper PASS has no recorded model family');
      const gap = reviewerFamilyGap(reviewer, pr.writer_family, families, tier, mediumFailSeat !== null);
      if (gap !== null) return skip('review_family_unavailable', gap);
    }
    return {
      pr: pr.number, action: 'start', head_ref: pr.head_ref, head_sha: pr.head_sha, tier, round, seats,
      writer_models: pr.writer_models, writer_family: pr.writer_family,
    };
  });
}
