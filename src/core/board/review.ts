import type { Nodes, PhrasingContent, RootContent } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { ACCEPTANCE_RECORD_HEADER, type BoardPathOwnerV1, type BoardPullRequestV1, type BoardRequiredCheckV1, type BoardV1 } from './board';
import { capabilityModuleId, extractIssueScopePaths, MODULE_LABEL_PREFIX, walkPositiveIssueMarkdown } from './cluster';
import { DEFAULT_REVIEW_SCOPE_LINE_LIMIT, pathHighHits, pathHighTierHits } from './hazards';
import { planRefusal, prHasCommentHold, requiredCheckDetail } from './merge';
import type { SeatRouteV1 } from './seat-routing';
import { DEFAULT_SEATS_CONFIG, isReviewSeat, SEAT_IDS, type SeatConfigV1, type SeatId } from './seats-settings';
import { isDocumentationPath } from '../ci/documentation-path';
import { sumScopeProductAdditions } from '../ci/test-budget';
import { isRecord } from '../evidence/is-record';
import { sha256Hex } from '../evidence/sha256';
import { protectedPathMatches } from '../publication/required-check-coverage';
import { REVIEW_SEVERITY_BAR } from '../review/finding-severity';
import { modelFamily } from '../review/model-family';
import { acceptanceReviewRound, isReviewThreadId, receiptSkeleton, type SeatReviewHarness } from '../review/review-publish';
import type { InstallProfile } from '../skill-surface/plugin-manifest';
import { redactSecretAssignments, replaceSecrets } from '../security/secret-patterns';
import {
  claimedRows,
  resolvedFail,
} from './review-acceptance-predicates';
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
  isCloudOrigin,
  JOINT_DECISION_MARKER,
  parseAcceptanceDisposition,
  parseAcceptanceRecord,
  parseClaimStatus,
  parseRecordFindingEntries,
  protocolComments,
  WRITE_ACCESS,
  type AcceptanceRowV1,
  type BoardCommentPageV1,
  type BoardCommentV1,
} from './source';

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

export type ReviewSkipReason = 'not_open' | 'draft' | 'ci_not_green' | 'accepted' | 'acceptance_unknown' | 'acceptance_check_missing' | 'scope_growth' | 'started' | 'launch_circuit_broken' | 'writer_family_unknown' | 'review_family_unavailable' | 'plan_hold' | 'plan_unavailable' | 'merge_hold' | 'review_round_cap';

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

export interface ReviewOpenThreadV1 {
  readonly id: string;
  readonly round: number;
  readonly finding: string | null;
  readonly url: string | null;
}

export type ReviewOpenThreadsStateV1 =
  | { readonly status: 'observed'; readonly threads: readonly ReviewOpenThreadV1[] }
  | { readonly status: 'unavailable'; readonly reason: string };

const REVIEW_THREAD_FINDING = /^\*\*(P[0-2]\s+[^*\r\n]+)\*\*/u;

/**
 * Open earlier-round `review publish` threads eligible for `confirmed_fixed`:
 * unresolved threads (`PRRT_...` node IDs on `local`, REST root comment IDs on `cloud`)
 * whose first comment belongs to a write-access acceptance review from a round strictly
 * before `beforeRound`. Duplicate finding headers remain separate entries under their
 * distinct thread IDs.
 */
export interface ReviewPublishThreadSourceV1 {
  readonly id: string;
  readonly resolved: boolean;
  readonly body: string;
  readonly url: string;
  readonly review_body: string;
  readonly author_association: string;
}

export function extractOpenReviewPublishThreads(
  rawThreads: readonly ReviewPublishThreadSourceV1[],
  beforeRound: number,
  profile: InstallProfile = 'local',
): ReviewOpenThreadV1[] {
  if (!Number.isSafeInteger(beforeRound) || beforeRound < 1) return [];
  const threads: ReviewOpenThreadV1[] = [];
  const seenIds = new Set<string>();
  for (const node of rawThreads) {
    if (node.resolved || !isReviewThreadId(node.id, profile) || seenIds.has(node.id)) continue;
    const { id, review_body: reviewBody, author_association: association } = node;
    if (!WRITE_ACCESS.has(association)) continue;
    const round = acceptanceReviewRound(reviewBody);
    if (round === null || !Number.isSafeInteger(round) || round < 1 || round >= beforeRound) continue;
    const firstLine = node.body.split(/\r?\n/u).find(line => line.trim() !== '')?.trim() ?? '';
    const findingMatch = REVIEW_THREAD_FINDING.exec(firstLine);
    const finding = findingMatch === null ? null : findingMatch[1]!.trim();
    const rawUrl = node.url.trim();
    const url = rawUrl !== '' && !/[\r\n]/u.test(rawUrl) ? rawUrl : null;
    seenIds.add(id);
    threads.push(Object.freeze({ id, round, finding, url }));
  }
  return threads.sort((left, right) => left.round - right.round || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

export type ReviewTextReadV1 =
  | { readonly status: 'observed'; readonly text: string }
  | { readonly status: 'unavailable'; readonly reason: string };

export type ReviewIssueReadV1 =
  | { readonly status: 'observed'; readonly issue: number; readonly title: string | null; readonly body: string }
  | { readonly status: 'unavailable'; readonly issue: number; readonly reason: string };

export interface ReviewInputDocumentV1 {
  readonly pr: number;
  readonly round: number;
  readonly head_sha: string;
  readonly base_ref?: string;
  readonly base_sha?: string;
  readonly is_draft?: boolean;
  readonly closed_issues: readonly number[];
  readonly issue_reads: readonly ReviewIssueReadV1[];
  readonly pr_body: ReviewTextReadV1;
  readonly comments?: BoardCommentPageV1 | null;
  readonly open_threads?: ReviewOpenThreadsStateV1;
  readonly required_check?: BoardRequiredCheckV1;
  readonly draft_fast_check?: BoardRequiredCheckV1;
}

const ISSUE_REVIEW_SECTIONS = ['Goal', 'Do', 'Acceptance', 'Out of scope'] as const;
const REVIEW_INPUT_MARKER = /^<!-- repo-harness-review-input:v1 pr=(?<pr>[1-9][0-9]*) round=(?<round>[1-9][0-9]*) sha256=(?<sha>[0-9a-f]{64}) -->$/u;

export function reviewInputRelativePath(pr: number, round: number): string {
  return `.repo-harness/review-input/${pr}-${round}.md`;
}

/** Prefix review-input packets with an integrity-bound ownership marker so existing user/edited files are never overwritten. */
export function withReviewInputOwnershipMarker(pr: number, round: number, body: string): string {
  const normalizedBody = body.replace(/\r\n/gu, '\n');
  return `<!-- repo-harness-review-input:v1 pr=${pr} round=${round} sha256=${sha256Hex(normalizedBody)} -->\n${normalizedBody}`;
}

/** True only when `content` carries a matching `repo-harness-review-input:v1` header whose SHA-256 matches lines 2..end verbatim. */
export function isHarnessOwnedReviewInput(content: string, pr: number, round: number): boolean {
  const normalized = content.replace(/\r\n/gu, '\n');
  const newline = normalized.indexOf('\n');
  if (newline === -1) return false;
  const match = REVIEW_INPUT_MARKER.exec(normalized.slice(0, newline));
  if (match === null) return false;
  const body = normalized.slice(newline + 1);
  return Number(match.groups?.pr) === pr
    && Number(match.groups?.round) === round
    && match.groups?.sha === sha256Hex(body);
}

function headingPlainText(node: Nodes): string {
  if ('value' in node && typeof node.value === 'string') return node.value;
  if ('children' in node && Array.isArray(node.children)) return node.children.map(headingPlainText).join('');
  return '';
}

const ISSUE_REVIEW_SECTION_ALIASES: Readonly<Record<(typeof ISSUE_REVIEW_SECTIONS)[number], readonly string[]>> = {
  Goal: ['goal', '目标'],
  Do: ['do', '要做的'],
  Acceptance: ['acceptance', '验收'],
  'Out of scope': ['out of scope', '不做'],
};

function matchIssueReviewSection(title: string): (typeof ISSUE_REVIEW_SECTIONS)[number] | null {
  const parts = title
    .split('/')
    .map(part => part.trim().toLowerCase())
    .filter(part => part.length > 0);
  if (parts.length === 0) return null;
  const last = parts[parts.length - 1]!;
  const first = parts.length === 2 ? parts[0]! : null;
  return ISSUE_REVIEW_SECTIONS.find(section => {
    const aliases = ISSUE_REVIEW_SECTION_ALIASES[section];
    return aliases.includes(last) || (first !== null && aliases.includes(first));
  }) ?? null;
}

const ISSUE_SECTION_BLOCK_ONLY_EXTENSIONS = [
  { disable: { null: ['attention', 'labelStartLink', 'labelStartImage', 'labelEnd'] } },
];
const CANDIDATE_INLINE_HEADING_MARKERS = /[*_\[\]]/u;
const MAX_CANDIDATE_HEADING_CHARS = 160;
const MAX_CANDIDATE_HEADING_BYTES = 256;
const MAX_ISSUE_SECTION_CONTAINER_DEPTH = 2;
const MAX_ISSUE_SECTION_INDENT_COLS = 4;

function matchContainerMarker(
  normalized: string,
  pos: number,
  lineEnd: number,
): { readonly nextPos: number; readonly punctIdx: number; readonly isList: boolean } | null {
  let spaces = 0;
  while (spaces < 3 && pos + spaces < lineEnd && normalized[pos + spaces] === ' ') spaces++;
  const cur = pos + spaces;
  if (cur >= lineEnd) return null;
  const ch = normalized[cur]!;
  if (ch === '>') {
    const after = cur + 1;
    const nextPos = after < lineEnd && (normalized[after] === ' ' || normalized[after] === '\t') ? after + 1 : after;
    return { nextPos, punctIdx: cur, isList: false };
  }
  if (ch === '-' || ch === '+' || ch === '*') {
    const after = cur + 1;
    if (after >= lineEnd || normalized[after] === ' ' || normalized[after] === '\t') {
      const nextPos = after < lineEnd && (normalized[after] === ' ' || normalized[after] === '\t') ? after + 1 : after;
      return { nextPos, punctIdx: cur, isList: true };
    }
    return null;
  }
  if (ch >= '0' && ch <= '9') {
    let dEnd = cur;
    while (dEnd < lineEnd && dEnd - cur < 9 && normalized[dEnd]! >= '0' && normalized[dEnd]! <= '9') dEnd++;
    if (dEnd < lineEnd && (normalized[dEnd] === '.' || normalized[dEnd] === ')')) {
      const after = dEnd + 1;
      if (after >= lineEnd || normalized[after] === ' ' || normalized[after] === '\t') {
        const nextPos = after < lineEnd && (normalized[after] === ' ' || normalized[after] === '\t') ? after + 1 : after;
        return { nextPos, punctIdx: dEnd, isList: true };
      }
    }
  }
  return null;
}

function boundIssueSectionBlockNesting(normalized: string): string {
  const out: string[] = [];
  let changed = false;
  let inList = false;
  let lineStart = 0;
  while (lineStart <= normalized.length) {
    const nl = normalized.indexOf('\n', lineStart);
    const lineEnd = nl === -1 ? normalized.length : nl;
    let contentStart = lineStart;
    let indentCols = 0;
    while (contentStart < lineEnd && (normalized[contentStart] === ' ' || normalized[contentStart] === '\t')) {
      indentCols += normalized[contentStart] === '\t' ? 4 : 1;
      contentStart++;
    }
    const maskIndices: number[] = [];
    if (contentStart >= lineEnd) {
      inList = false;
    } else if (inList && indentCols >= 2) {
      let pos = contentStart;
      let keptQuote = false;
      while (pos < lineEnd) {
        const marker = matchContainerMarker(normalized, pos, lineEnd);
        if (marker === null) break;
        if (!marker.isList && !keptQuote) {
          keptQuote = true;
        } else {
          maskIndices.push(marker.punctIdx);
        }
        pos = marker.nextPos;
      }
    } else if (indentCols < MAX_ISSUE_SECTION_INDENT_COLS) {
      let markers = 0;
      let firstWasList = false;
      let pos = lineStart;
      while (pos < lineEnd) {
        const marker = matchContainerMarker(normalized, pos, lineEnd);
        if (marker === null) break;
        if (markers === 0) firstWasList = marker.isList;
        if (markers >= MAX_ISSUE_SECTION_CONTAINER_DEPTH) {
          maskIndices.push(marker.punctIdx);
        }
        markers++;
        pos = marker.nextPos;
      }
      if (indentCols < 2) {
        inList = firstWasList;
      }
    }
    if (maskIndices.length > 0) {
      if (!changed) {
        if (lineStart > 0) out.push(normalized.slice(0, lineStart));
        changed = true;
      }
      let prev = lineStart;
      for (const idx of maskIndices) {
        if (idx > prev) out.push(normalized.slice(prev, idx));
        out.push('x');
        prev = idx + 1;
      }
      if (prev < lineEnd) out.push(normalized.slice(prev, lineEnd));
    } else if (changed) {
      out.push(normalized.slice(lineStart, lineEnd));
    }
    if (nl === -1) break;
    if (changed) out.push('\n');
    lineStart = nl + 1;
  }
  return changed ? out.join('') : normalized;
}

function resolveCandidateHeadingTitle(normalized: string, node: Nodes, start: number, end: number): (typeof ISSUE_REVIEW_SECTIONS)[number] | null {
  const rawTitle = headingPlainText(node);
  const direct = matchIssueReviewSection(rawTitle);
  if (direct !== null) return direct;
  if (rawTitle.length > MAX_CANDIDATE_HEADING_CHARS || (end - start) > MAX_CANDIDATE_HEADING_BYTES || !CANDIDATE_INLINE_HEADING_MARKERS.test(rawTitle)) {
    return null;
  }
  const reparsed = fromMarkdown(normalized.slice(start, end)).children[0];
  return reparsed?.type === 'heading' ? matchIssueReviewSection(headingPlainText(reparsed)) : null;
}

/** Extract only Goal, Do, Acceptance, and Out of scope markdown sections from top-level AST headings (ATX, closing-hash, Setext). */
export function extractIssueReviewSections(body: string): Readonly<Record<(typeof ISSUE_REVIEW_SECTIONS)[number], string | null>> {
  const normalized = body.replace(/\r\n/gu, '\n');
  const parseInput = boundIssueSectionBlockNesting(normalized);
  // Disable document-wide inline emphasis/link matching and deep block container nesting so adversarial inputs stay linear, then re-parse only short candidate headings.
  const tree = fromMarkdown(parseInput, { extensions: ISSUE_SECTION_BLOCK_ONLY_EXTENSIONS });
  const headings = new Map<string, string>();
  let active: (typeof ISSUE_REVIEW_SECTIONS)[number] | null = null;
  let contentStart = 0;
  const flush = (endOffset: number) => {
    if (active !== null) {
      const text = normalized.slice(contentStart, endOffset).trim();
      if (text !== '') headings.set(active, text);
    }
    active = null;
  };
  for (const node of tree.children) {
    if (node.type !== 'heading' || node.depth > 2) continue;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    flush(start);
    active = resolveCandidateHeadingTitle(normalized, node, start, end);
    contentStart = end;
  }
  flush(normalized.length);
  return {
    Goal: headings.get('Goal') ?? null,
    Do: headings.get('Do') ?? null,
    Acceptance: headings.get('Acceptance') ?? null,
    'Out of scope': headings.get('Out of scope') ?? null,
  };
}

const NETRC_KEYWORDS = new Set(['machine', 'default', 'login', 'user', 'account', 'macdef', 'password']);
const NETRC_DEFAULT_FOLLOWERS = new Set(['login', 'user', 'password', 'account', 'machine', 'macdef']);
const NETRC_ARG_KEYWORDS = new Set(['machine', 'login', 'user', 'account', 'macdef']);
const NETRC_ENTRY_KEYWORDS = new Set(['machine', 'default', 'login', 'account', 'password']);
const NETRC_OUTER_PROSE_PUNCT = new Set(['(', ')', '[', ']', '{', '}', '"', "'", ',', ';', '<', '>']);

function isHorizWs(ch: string): boolean {
  return ch === ' ' || ch === '\t';
}

function isLineBreak(ch: string): boolean {
  return ch === '\n' || ch === '\r';
}

const NETRC_FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/u;
const NETRC_FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/u;
const NETRC_LIST_MARKER_RE = /^[ ]{0,3}(?:[-+*]|[0-9]{1,9}[.)])[ \t]+/u;
const NETRC_SINGLE_QUOTE_MARKER_RE = /^[ ]{0,3}>[ \t]?/u;
const NETRC_ATX_HEADING_RE = /^#{1,6}[ \t]/u;
const NETRC_THEMATIC_BREAK_RE = /^[ ]{0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$/u;
const NETRC_SETEXT_UNDERLINE_RE = /^[ ]{0,3}(?:=+|-+)[ \t]*$/u;
const NETRC_MARKDOWN_FENCE_LANGS = new Set(['', 'md', 'markdown', 'gfm', 'mdx', 'commonmark', 'mkd', 'mdown', 'mkdn', 'text', 'txt']);
const MAX_NETRC_MARKDOWN_FENCE_DEPTH = 8;

interface NetrcLineMeta {
  readonly start: number;
  readonly contentEnd: number;
  readonly eolEnd: number;
  readonly quotePrefixEnds: readonly number[];
  readonly maxQuoteDepth: number;
  readonly isBlankAtMaxDepth: boolean;
}

interface NetrcFenceMarker {
  readonly char: '`' | '~';
  readonly len: number;
  readonly info: string;
}

interface NetrcLexerState {
  inStanza: boolean;
  stanzaEndsAtEol: boolean;
  stanzaCrossedBlankLine: boolean;
  expectValue: 'none' | 'consume' | 'redact';
  pendingDefault: boolean;
  pendingEntryKeyword: boolean;
  atLineStart: boolean;
  afterColon: boolean;
  afterDelimiter: boolean;
  lineHasContent: boolean;
}

function createNetrcLexerState(): NetrcLexerState {
  return {
    inStanza: false,
    stanzaEndsAtEol: false,
    stanzaCrossedBlankLine: false,
    expectValue: 'none',
    pendingDefault: false,
    pendingEntryKeyword: false,
    atLineStart: true,
    afterColon: false,
    afterDelimiter: true,
    lineHasContent: false,
  };
}

function resetNetrcLexerState(state: NetrcLexerState): void {
  state.inStanza = false;
  state.stanzaEndsAtEol = false;
  state.stanzaCrossedBlankLine = false;
  state.expectValue = 'none';
  state.pendingDefault = false;
  state.pendingEntryKeyword = false;
}

function skipHorizWhitespace(text: string, start: number, limit = text.length): number {
  let j = start;
  while (j < limit && isHorizWs(text[j]!)) j++;
  return j;
}

function parseLineQuotePrefixEnds(text: string, start: number, contentEnd: number): readonly number[] {
  const ends = [0];
  let rel = 0;
  const maxRel = contentEnd - start;
  while (rel < maxRel) {
    let spaces = 0;
    while (spaces < 3 && rel + spaces < maxRel && text[start + rel + spaces] === ' ') {
      spaces++;
    }
    if (rel + spaces >= maxRel || text[start + rel + spaces] !== '>') break;
    rel += spaces + 1;
    if (rel < maxRel && isHorizWs(text[start + rel]!)) {
      rel++;
    }
    ends.push(rel);
  }
  return ends;
}

function splitNetrcLines(text: string): readonly NetrcLineMeta[] {
  const lines: NetrcLineMeta[] = [];
  let i = 0;
  while (i < text.length) {
    const start = i;
    while (i < text.length && !isLineBreak(text[i]!)) i++;
    const contentEnd = i;
    if (i < text.length) {
      i += text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1;
    }
    const quotePrefixEnds = parseLineQuotePrefixEnds(text, start, contentEnd);
    const maxQuoteDepth = quotePrefixEnds.length - 1;
    const contentStart = start + quotePrefixEnds[maxQuoteDepth]!;
    const isBlankAtMaxDepth = skipHorizWhitespace(text, contentStart, contentEnd) >= contentEnd;
    lines.push({ start, contentEnd, eolEnd: i, quotePrefixEnds, maxQuoteDepth, isBlankAtMaxDepth });
  }
  return lines;
}

function absLineStart(lines: readonly NetrcLineMeta[], lineIdx: number, depth: number): number {
  const line = lines[lineIdx]!;
  return line.start + line.quotePrefixEnds[depth]!;
}

function strippedLineText(text: string, lines: readonly NetrcLineMeta[], lineIdx: number, depth: number): string {
  return text.slice(absLineStart(lines, lineIdx, depth), lines[lineIdx]!.contentEnd);
}

function parseNetrcFenceOpen(line: string): NetrcFenceMarker | null {
  const match = NETRC_FENCE_OPEN_RE.exec(line);
  if (match === null) return null;
  const fence = match[1]!;
  const char = fence[0] as '`' | '~';
  const info = match[2] ?? '';
  if (char === '`' && info.includes('`')) return null;
  return { char, len: fence.length, info };
}

function parseNetrcFenceClose(line: string): { readonly char: '`' | '~'; readonly len: number } | null {
  const match = NETRC_FENCE_CLOSE_RE.exec(line);
  if (match === null) return null;
  const fence = match[1]!;
  return { char: fence[0] as '`' | '~', len: fence.length };
}

function buildSegTree(values: readonly number[], combine: (left: number, right: number) => number): Int32Array {
  const n = values.length;
  const tree = new Int32Array(Math.max(1, 4 * n));
  if (n === 0) return tree;
  const build = (node: number, l: number, r: number): void => {
    if (r - l === 1) {
      tree[node] = values[l]!;
      return;
    }
    const mid = (l + r) >> 1;
    build(node * 2, l, mid);
    build(node * 2 + 1, mid, r);
    tree[node] = combine(tree[node * 2]!, tree[node * 2 + 1]!);
  };
  build(1, 0, n);
  return tree;
}

function findFirstInSegTree(
  tree: Int32Array,
  leafCount: number,
  ql: number,
  qr: number,
  matchesSubtree: (nodeValue: number) => boolean,
): number {
  if (ql >= qr || ql >= leafCount || qr <= 0) return -1;
  const search = (node: number, l: number, r: number): number => {
    if (r <= ql || l >= qr || !matchesSubtree(tree[node]!)) return -1;
    if (r - l === 1) return l;
    const mid = (l + r) >> 1;
    const left = search(node * 2, l, mid);
    return left !== -1 ? left : search(node * 2 + 1, mid, r);
  };
  return search(1, 0, leafCount);
}

function escapedAdvance(text: string, j: number): number {
  if (j + 1 >= text.length) return 1;
  return text[j + 1] === '\r' && text[j + 2] === '\n' ? 3 : 2;
}

function scanQuotedNetrcToken(
  text: string,
  start: number,
): { readonly end: number; readonly token: string } {
  let j = start + 1;
  while (j < text.length && text[j] !== '"' && !isLineBreak(text[j]!)) {
    if (text[j] === '\\') {
      j += escapedAdvance(text, j);
      continue;
    }
    j++;
  }
  if (j < text.length && text[j] === '"') j++;
  return { end: j, token: text.slice(start, j) };
}

function scanNetrcWordToken(text: string, start: number): { readonly end: number; readonly token: string; readonly quoted: boolean } {
  const ch = text[start];
  if (ch === '"') {
    let j = start + 1;
    const chars: string[] = [];
    while (j < text.length && text[j] !== '"' && !isLineBreak(text[j]!)) {
      if (text[j] === '\\' && j + 1 < text.length && !isLineBreak(text[j + 1]!)) {
        chars.push(text[j + 1]!);
        j += 2;
        continue;
      }
      chars.push(text[j]!);
      j++;
    }
    if (j < text.length && text[j] === '"') j++;
    return { end: j, token: chars.join(''), quoted: true };
  }
  if (ch === ':') {
    return { end: start + 1, token: ':', quoted: false };
  }
  if (ch === '`') {
    let j = start;
    while (j < text.length && text[j] === '`') j++;
    return { end: j, token: text.slice(start, j), quoted: false };
  }
  let j = start;
  const chars: string[] = [];
  while (j < text.length && !isHorizWs(text[j]!) && !isLineBreak(text[j]!) && text[j] !== ':' && text[j] !== '`') {
    if (text[j] === '\\' && j + 1 < text.length && !isLineBreak(text[j + 1]!)) {
      chars.push(text[j + 1]!);
      j += 2;
      continue;
    }
    chars.push(text[j]!);
    j++;
  }
  return { end: j, token: chars.join(''), quoted: false };
}

function tryScanQuotedEntryKeyword(
  text: string,
  start: number,
): { readonly end: number; readonly token: string; readonly quoted: true } | null {
  if (text[start] !== '"') return null;
  let j = start + 1;
  const chars: string[] = [];
  while (j < text.length) {
    const ch = text[j]!;
    if (ch === '"') {
      const decoded = chars.join('');
      return NETRC_ENTRY_KEYWORDS.has(decoded)
        ? { end: j + 1, token: decoded, quoted: true }
        : null;
    }
    if (isLineBreak(ch) || ch === '`') return null;
    if (ch === '\\') {
      if (j + 1 >= text.length || isLineBreak(text[j + 1]!)) return null;
      chars.push(text[j + 1]!);
      j += 2;
    } else {
      chars.push(ch);
      j++;
    }
    if (chars.length > 8) return null;
  }
  return null;
}

function scanOuterProseWordToken(text: string, start: number): { readonly end: number; readonly token: string } {
  let j = start;
  const chars: string[] = [];
  while (j < text.length) {
    const ch = text[j]!;
    if (isHorizWs(ch) || isLineBreak(ch) || ch === ':' || ch === '`' || NETRC_OUTER_PROSE_PUNCT.has(ch)) break;
    if (ch === '\\') {
      const next = text[j + 1];
      if (
        next !== undefined
        && !isLineBreak(next)
        && !isHorizWs(next)
        && next !== '`'
        && next !== ':'
        && !NETRC_OUTER_PROSE_PUNCT.has(next)
      ) {
        chars.push(next);
        j += 2;
        continue;
      }
      chars.push('\\');
      j++;
      continue;
    }
    chars.push(ch);
    j++;
  }
  return { end: j, token: chars.join('') };
}

function isStandalonePasswordSuffixValid(
  text: string,
  valueEnd: number,
  allowStanzaFollowers = false,
  wasQuoted = false,
): boolean {
  const after = skipHorizWhitespace(text, valueEnd);
  if (after >= text.length || isLineBreak(text[after]!)) return true;
  if (!wasQuoted && after === valueEnd) return false;
  if (text[after] === '#') return true;
  const next = scanNetrcWordToken(text, after);
  if (
    next.token !== 'login'
    && (!allowStanzaFollowers || (next.token !== 'user' && next.token !== 'password'))
    && next.token !== 'account'
    && next.token !== 'machine'
    && next.token !== 'default'
    && next.token !== 'macdef'
  ) {
    return false;
  }
  const afterKw = skipHorizWhitespace(text, next.end);
  return next.quoted || afterKw >= text.length || isLineBreak(text[afterKw]!) || afterKw > next.end;
}

function recordSegRedaction(
  redactions: Array<readonly [number, number]>,
  offsets: readonly number[],
  segStart: number,
  segEnd: number,
): void {
  if (segEnd > segStart) {
    redactions.push([offsets[segStart]!, offsets[segEnd - 1]! + 1]);
  }
}

interface OuterBacktickRun {
  readonly line: number;
  readonly absStart: number;
}

function buildOuterBacktickRuns(text: string, lines: readonly NetrcLineMeta[]): ReadonlyMap<number, readonly OuterBacktickRun[]> {
  const byLen = new Map<number, OuterBacktickRun[]>();
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    let p = absLineStart(lines, lineIdx, line.maxQuoteDepth);
    while (p < line.contentEnd) {
      if (text[p] !== '`') {
        p++;
        continue;
      }
      const start = p;
      while (p < line.contentEnd && text[p] === '`') p++;
      const runLen = p - start;
      let bucket = byLen.get(runLen);
      if (bucket === undefined) {
        bucket = [];
        byLen.set(runLen, bucket);
      }
      bucket.push({ line: lineIdx, absStart: start });
    }
  }
  return byLen;
}

interface FenceDepthRunCache {
  readonly runStart: number;
  readonly runEnd: number;
  readonly backtickTree: Int32Array;
  readonly tildeTree: Int32Array;
}

interface OuterTokenSpan {
  readonly startAbs: number;
  readonly endLine: number;
  readonly endCol: number;
  readonly endDepth: number;
  readonly nextDepth: number;
  readonly quoted: boolean;
}

function extractLinesRangeWithDepth(
  text: string,
  lines: readonly NetrcLineMeta[],
  startLine: number,
  endLine: number,
  depth: number,
): { readonly seg: string; readonly offsets: readonly number[] } {
  const chunks: string[] = [];
  const offsets: number[] = [];
  for (let lineIdx = startLine; lineIdx < endLine; lineIdx++) {
    const line = lines[lineIdx]!;
    const abs = absLineStart(lines, lineIdx, depth);
    chunks.push(text.slice(abs, line.eolEnd));
    for (let p = abs; p < line.eolEnd; p++) offsets.push(p);
  }
  return { seg: chunks.join(''), offsets };
}

function extractInlineSpanWithDepth(
  text: string,
  lines: readonly NetrcLineMeta[],
  startLine: number,
  startCol: number,
  closeLine: number,
  closeAbs: number,
  startDepth: number,
  contDepth = startDepth,
): { readonly seg: string; readonly offsets: readonly number[]; readonly closeDepth: number; readonly closeCol: number } {
  const startAbs = absLineStart(lines, startLine, startDepth) + startCol;
  if (startLine === closeLine) {
    const offsets: number[] = [];
    for (let p = startAbs; p < closeAbs; p++) offsets.push(p);
    return {
      seg: text.slice(startAbs, closeAbs),
      offsets,
      closeDepth: startDepth,
      closeCol: closeAbs - absLineStart(lines, closeLine, startDepth),
    };
  }
  const chunks: string[] = [text.slice(startAbs, lines[startLine]!.eolEnd)];
  const offsets: number[] = [];
  for (let p = startAbs; p < lines[startLine]!.eolEnd; p++) offsets.push(p);
  let curDepth = contDepth;
  for (let lineIdx = startLine + 1; lineIdx < closeLine; lineIdx++) {
    curDepth = Math.min(curDepth, lines[lineIdx]!.maxQuoteDepth);
    const abs = absLineStart(lines, lineIdx, curDepth);
    chunks.push(text.slice(abs, lines[lineIdx]!.eolEnd));
    for (let p = abs; p < lines[lineIdx]!.eolEnd; p++) offsets.push(p);
  }
  curDepth = Math.min(curDepth, lines[closeLine]!.maxQuoteDepth);
  const finalAbsStart = absLineStart(lines, closeLine, curDepth);
  chunks.push(text.slice(finalAbsStart, closeAbs));
  for (let p = finalAbsStart; p < closeAbs; p++) offsets.push(p);
  return {
    seg: chunks.join(''),
    offsets,
    closeDepth: curDepth,
    closeCol: closeAbs - finalAbsStart,
  };
}

/** Unified single-pass line-aware `.netrc` scanner coordinating blockquote depth, continuation lines, paired fences, and inline code spans in sub-quadratic time. */
function scanNetrcOuter(
  text: string,
  redactions: Array<readonly [number, number]>,
  options: {
    readonly fenceDepth?: number;
    readonly allowBlankWrappedStandalone?: boolean;
    readonly parseMarkdownStructures?: boolean;
  } = {},
): void {
  const fenceDepth = options.fenceDepth ?? 0;
  const allowBlankWrappedStandalone = options.allowBlankWrappedStandalone ?? false;
  const parseMarkdownStructures = options.parseMarkdownStructures ?? true;
  const lines = splitNetrcLines(text);
  if (lines.length === 0) return;
  const lineCount = lines.length;
  const minDepthTree = parseMarkdownStructures
    ? buildSegTree(lines.map(line => line.maxQuoteDepth * 2), (a, b) => Math.min(a, b))
    : null;
  let nextBlankOrRise: Int32Array | null = null;
  if (parseMarkdownStructures) {
    nextBlankOrRise = new Int32Array(lineCount);
    nextBlankOrRise[lineCount - 1] = lineCount;
    for (let idx = lineCount - 2; idx >= 0; idx--) {
      const next = lines[idx + 1]!;
      nextBlankOrRise[idx] = (next.isBlankAtMaxDepth || next.maxQuoteDepth > lines[idx]!.maxQuoteDepth)
        ? idx + 1
        : nextBlankOrRise[idx + 1]!;
    }
  }
  const fenceCacheByDepth = parseMarkdownStructures ? new Map<number, FenceDepthRunCache>() : null;

  const findMatchingClosingFenceLine = (k: number, depth: number, open: NetrcFenceMarker): number => {
    if (minDepthTree === null || fenceCacheByDepth === null) return -1;
    let cache = fenceCacheByDepth.get(depth);
    if (cache === undefined || k < cache.runStart || k >= cache.runEnd) {
      const nextDrop = findFirstInSegTree(minDepthTree, lineCount, k + 1, lineCount, minWeight => minWeight < depth * 2);
      const runStart = k;
      const runEnd = nextDrop === -1 ? lineCount : nextDrop;
      const size = runEnd - runStart;
      const btVals = new Int32Array(size);
      const tildeVals = new Int32Array(size);
      for (let idx = 0; idx < size; idx++) {
        const lineIdx = runStart + idx;
        if (lines[lineIdx]!.maxQuoteDepth < depth) continue;
        const close = parseNetrcFenceClose(strippedLineText(text, lines, lineIdx, depth));
        if (close !== null) {
          if (close.char === '`') btVals[idx] = close.len;
          else tildeVals[idx] = close.len;
        }
      }
      cache = {
        runStart,
        runEnd,
        backtickTree: buildSegTree(Array.from(btVals), (a, b) => Math.max(a, b)),
        tildeTree: buildSegTree(Array.from(tildeVals), (a, b) => Math.max(a, b)),
      };
      fenceCacheByDepth.set(depth, cache);
    }
    const size = cache.runEnd - cache.runStart;
    const tree = open.char === '`' ? cache.backtickTree : cache.tildeTree;
    const relHit = findFirstInSegTree(tree, size, (k - cache.runStart) + 1, size, maxLen => maxLen >= open.len);
    return relHit === -1 ? -1 : cache.runStart + relHit;
  };

  const paragraphLimitLine = (lineIdx: number, depth: number): number => {
    if (nextBlankOrRise === null || lineIdx + 1 >= lineCount) return lineCount;
    const next = lines[lineIdx + 1]!;
    if (next.isBlankAtMaxDepth || next.maxQuoteDepth > depth) return lineIdx + 1;
    return nextBlankOrRise[lineIdx + 1]!;
  };

  const backtickRuns = parseMarkdownStructures ? buildOuterBacktickRuns(text, lines) : null;
  const backtickCursors = parseMarkdownStructures ? new Map<number, number>() : null;
  const findClosingBacktickRun = (lineIdx: number, openAbs: number, runLen: number, depth: number): OuterBacktickRun | null => {
    if (backtickRuns === null || backtickCursors === null) return null;
    const runs = backtickRuns.get(runLen);
    if (runs === undefined) return null;
    let c = backtickCursors.get(runLen) ?? 0;
    while (c < runs.length && runs[c]!.absStart < openAbs) c++;
    backtickCursors.set(runLen, c);
    if (c >= runs.length || runs[c]!.absStart !== openAbs || c + 1 >= runs.length) return null;
    const next = runs[c + 1]!;
    return next.line < paragraphLimitLine(lineIdx, depth) ? next : null;
  };

  const noCloseUntilLineByDepth = new Map<number, number>();
  const scanOuterDoubleQuotedValue = (
    startLine: number,
    startCol: number,
    startDepth: number,
    nextLineDepth: number,
  ): OuterTokenSpan => {
    const startAbs = absLineStart(lines, startLine, startDepth) + startCol;
    const memoKey = (depth: number, lazy: boolean): number => (lazy ? -1 - depth : depth);
    const memoUntil = noCloseUntilLineByDepth.get(memoKey(startDepth, false)) ?? -1;
    if (startLine >= memoUntil) {
      let m = startLine;
      let c = startCol + 1;
      let curDepth = startDepth;
      let inLazyContinuation = false;
      let prevBlank = false;
      const visitedSegments: Array<readonly [number, number]> = [];
      while (m < lineCount) {
        const lineMeta = lines[m]!;
        if (m > startLine) {
          const baseDepth = m === startLine + 1 ? nextLineDepth : curDepth;
          if (inLazyContinuation && lineMeta.isBlankAtMaxDepth && lineMeta.maxQuoteDepth <= baseDepth) break;
          if (lineMeta.maxQuoteDepth < baseDepth) {
            if (prevBlank || lineMeta.isBlankAtMaxDepth) break;
            visitedSegments.push([memoKey(curDepth, inLazyContinuation), m]);
            curDepth = lineMeta.maxQuoteDepth;
            inLazyContinuation = true;
            const memoM = noCloseUntilLineByDepth.get(memoKey(curDepth, true)) ?? -1;
            if (m < memoM) {
              curDepth = -1;
              break;
            }
          } else if (baseDepth !== curDepth) {
            visitedSegments.push([memoKey(curDepth, inLazyContinuation), m]);
            curDepth = baseDepth;
            const memoM = noCloseUntilLineByDepth.get(memoKey(curDepth, inLazyContinuation)) ?? -1;
            if (m < memoM) {
              curDepth = -1;
              break;
            }
          }
        }
        const lineStr = strippedLineText(text, lines, m, curDepth);
        while (c < lineStr.length) {
          if (lineStr[c] === '"') {
            return {
              startAbs,
              endLine: m,
              endCol: c + 1,
              endDepth: curDepth,
              nextDepth: m === startLine ? nextLineDepth : curDepth,
              quoted: true,
            };
          }
          if (lineStr[c] === '\\') {
            if (c + 1 < lineStr.length) {
              c += 2;
              continue;
            }
            break;
          }
          c++;
        }
        prevBlank = skipHorizWhitespace(lineStr, 0) >= lineStr.length;
        m++;
        c = 0;
      }
      if (curDepth !== -1) {
        visitedSegments.push([memoKey(curDepth, inLazyContinuation), m]);
      }
      for (const [key, segEnd] of visitedSegments) {
        const prev = noCloseUntilLineByDepth.get(key) ?? -1;
        if (segEnd > prev) noCloseUntilLineByDepth.set(key, segEnd);
      }
    }
    const lineStr = strippedLineText(text, lines, startLine, startDepth);
    let j = startCol + 1;
    while (j < lineStr.length && lineStr[j] !== '"') {
      if (lineStr[j] === '\\') {
        j += lineStr[j + 1] === undefined ? 1 : 2;
        continue;
      }
      j++;
    }
    if (j < lineStr.length && lineStr[j] === '"') j++;
    return {
      startAbs,
      endLine: startLine,
      endCol: j,
      endDepth: startDepth,
      nextDepth: nextLineDepth,
      quoted: true,
    };
  };

  const scanOuterValueToken = (
    startLine: number,
    startCol: number,
    startDepth: number,
    nextLineDepth: number,
    allowMultiline: boolean,
  ): OuterTokenSpan => {
    const startLineStr = strippedLineText(text, lines, startLine, startDepth);
    const ch = startLineStr[startCol];
    if (ch === '"') {
      if (allowMultiline) return scanOuterDoubleQuotedValue(startLine, startCol, startDepth, nextLineDepth);
      const q = scanQuotedNetrcToken(startLineStr, startCol);
      return {
        startAbs: absLineStart(lines, startLine, startDepth) + startCol,
        endLine: startLine,
        endCol: q.end,
        endDepth: startDepth,
        nextDepth: nextLineDepth,
        quoted: true,
      };
    }
    const startAbs = absLineStart(lines, startLine, startDepth) + startCol;
    let m = startLine;
    let c = startCol;
    let curDepth = startDepth;
    while (true) {
      const lineStr = strippedLineText(text, lines, m, curDepth);
      let continued = false;
      while (c < lineStr.length && !isHorizWs(lineStr[c]!)) {
        if (lineStr[c] === '\\') {
          if (c + 1 < lineStr.length) {
            c += 2;
            continue;
          }
          if (lines[m]!.eolEnd > lines[m]!.contentEnd && m + 1 < lineCount) {
            const nextDepth = m === startLine ? nextLineDepth : curDepth;
            const nextMeta = lines[m + 1]!;
            const canContinue = nextMeta.maxQuoteDepth >= nextDepth
              || (!nextMeta.isBlankAtMaxDepth && skipHorizWhitespace(lineStr, 0) < lineStr.length);
            if (canContinue) {
              curDepth = nextMeta.maxQuoteDepth < nextDepth ? nextMeta.maxQuoteDepth : nextDepth;
              m++;
              c = 0;
              continued = true;
              break;
            }
          }
          c++;
          continue;
        }
        c++;
      }
      if (!continued) {
        return {
          startAbs,
          endLine: m,
          endCol: c,
          endDepth: curDepth,
          nextDepth: m === startLine ? nextLineDepth : curDepth,
          quoted: false,
        };
      }
    }
  };

  const state = createNetrcLexerState();
  const resetAll = () => resetNetrcLexerState(state);
  let activeQuoteDepth = 0;
  let previousLineWasBlank = true;
  let k = 0;

  const tryConsumePairedFence = (lineIdx: number, depth: number, candidate: string): boolean => {
    const open = parseNetrcFenceOpen(candidate);
    if (open === null) return false;
    const closeLine = findMatchingClosingFenceLine(lineIdx, depth, open);
    if (closeLine === -1) return false;
    resetAll();
    const { seg, offsets } = extractLinesRangeWithDepth(text, lines, lineIdx + 1, closeLine, depth);
    if (seg.length > 0) {
      const lang = open.info.trim().split(/\s+/u)[0]?.toLowerCase() ?? '';
      const recurseAsMarkdown = NETRC_MARKDOWN_FENCE_LANGS.has(lang) && fenceDepth < MAX_NETRC_MARKDOWN_FENCE_DEPTH;
      const innerRedactions: Array<readonly [number, number]> = [];
      scanNetrcOuter(seg, innerRedactions, {
        fenceDepth: fenceDepth + 1,
        parseMarkdownStructures: recurseAsMarkdown,
        allowBlankWrappedStandalone: !recurseAsMarkdown || lang === '' || lang === 'text' || lang === 'txt',
      });
      for (const [innerStart, innerEnd] of innerRedactions) {
        recordSegRedaction(redactions, offsets, innerStart, innerEnd);
      }
    }
    state.atLineStart = true;
    state.afterColon = false;
    state.afterDelimiter = true;
    state.lineHasContent = false;
    previousLineWasBlank = true;
    k = closeLine + 1;
    return true;
  };

  while (k < lineCount) {
    const isContinuation = state.expectValue !== 'none' || state.pendingEntryKeyword;
    const hasActiveStanza = state.inStanza || state.pendingDefault || isContinuation;
    const meta = lines[k]!;
    if (meta.maxQuoteDepth < activeQuoteDepth) {
      if (hasActiveStanza && !previousLineWasBlank && !meta.isBlankAtMaxDepth) {
        activeQuoteDepth = meta.maxQuoteDepth;
      } else {
        resetAll();
        activeQuoteDepth = meta.maxQuoteDepth;
      }
    } else if (meta.maxQuoteDepth > activeQuoteDepth && !isContinuation) {
      resetAll();
      activeQuoteDepth = meta.maxQuoteDepth;
    }

    let lineQuoteDepth = activeQuoteDepth;
    let col = 0;
    let lineStr = strippedLineText(text, lines, k, lineQuoteDepth);
    let baseAbs = absLineStart(lines, k, lineQuoteDepth);

    if (parseMarkdownStructures && !isContinuation) {
      if (tryConsumePairedFence(k, activeQuoteDepth, lineStr)) continue;
      if (!hasActiveStanza || NETRC_LIST_MARKER_RE.test(lineStr)) {
        let matchedListMarker = false;
        while (true) {
          const listMatch = NETRC_LIST_MARKER_RE.exec(lineStr.slice(col));
          if (listMatch !== null) {
            col += listMatch[0].length;
            matchedListMarker = true;
            continue;
          }
          if (matchedListMarker) {
            const quoteMatch = NETRC_SINGLE_QUOTE_MARKER_RE.exec(lineStr.slice(col));
            if (quoteMatch !== null) {
              col += quoteMatch[0].length;
              activeQuoteDepth++;
              continue;
            }
          }
          break;
        }
        if (col > 0) {
          resetAll();
          state.atLineStart = true;
          state.afterDelimiter = true;
          if (tryConsumePairedFence(k, activeQuoteDepth, lineStr.slice(col))) continue;
        }
      }
    }

    const recordOuterSpan = (span: OuterTokenSpan) => {
      const endAbs = absLineStart(lines, span.endLine, span.endDepth) + span.endCol;
      if (endAbs > span.startAbs) {
        redactions.push([span.startAbs, endAbs]);
      }
    };

    const advanceToOuterSpanEnd = (span: OuterTokenSpan, startLineIdx: number) => {
      activeQuoteDepth = span.nextDepth;
      lineQuoteDepth = span.endDepth;
      const movedLines = span.endLine > startLineIdx;
      k = span.endLine;
      col = span.endCol;
      if (movedLines) {
        lineStr = strippedLineText(text, lines, k, lineQuoteDepth);
        baseAbs = absLineStart(lines, k, lineQuoteDepth);
      }
      if (movedLines && col === 0) {
        state.lineHasContent = false;
        state.atLineStart = true;
      } else {
        state.lineHasContent = true;
        state.atLineStart = false;
      }
      state.afterColon = false;
      state.afterDelimiter = span.quoted;
    };

    const handleStanzaPasswordKeyword = (keywordWasQuoted: boolean) => {
      if (!state.stanzaCrossedBlankLine) {
        state.inStanza = true;
        state.stanzaEndsAtEol = false;
        state.expectValue = 'redact';
        return;
      }
      const valueStartCol = skipHorizWhitespace(lineStr, col);
      if (valueStartCol >= lineStr.length) {
        state.inStanza = true;
        state.stanzaEndsAtEol = false;
        state.stanzaCrossedBlankLine = false;
        state.expectValue = 'redact';
        return;
      }
      if (keywordWasQuoted || valueStartCol > col) {
        const span = scanOuterValueToken(k, valueStartCol, lineQuoteDepth, activeQuoteDepth, true);
        const endLineStr = span.endLine === k ? lineStr : strippedLineText(text, lines, span.endLine, span.endDepth);
        if (isStandalonePasswordSuffixValid(endLineStr, span.endCol, true, span.quoted)) {
          recordOuterSpan(span);
          const startLineIdx = k;
          state.inStanza = true;
          state.stanzaEndsAtEol = false;
          state.stanzaCrossedBlankLine = false;
          state.expectValue = 'none';
          advanceToOuterSpanEnd(span, startLineIdx);
          return;
        }
      }
      resetAll();
    };

    while (col < lineStr.length) {
      const ch = lineStr[col]!;
      if (isHorizWs(ch)) {
        col = skipHorizWhitespace(lineStr, col);
        state.afterDelimiter = true;
        continue;
      }
      if (ch === '`' && !state.pendingEntryKeyword && state.expectValue === 'none') {
        resetAll();
        const openCol = col;
        const openAbs = baseAbs + openCol;
        while (col < lineStr.length && lineStr[col] === '`') col++;
        if (parseMarkdownStructures) {
          const runLen = col - openCol;
          const closeRun = findClosingBacktickRun(k, openAbs, runLen, activeQuoteDepth);
          if (closeRun !== null) {
            const { seg, offsets, closeDepth, closeCol } = extractInlineSpanWithDepth(
              text,
              lines,
              k,
              openCol + runLen,
              closeRun.line,
              closeRun.absStart,
              lineQuoteDepth,
              activeQuoteDepth,
            );
            if (seg.length > 0) {
              const innerRedactions: Array<readonly [number, number]> = [];
              scanNetrcOuter(seg, innerRedactions, {
                fenceDepth: fenceDepth + 1,
                parseMarkdownStructures: false,
                allowBlankWrappedStandalone: true,
              });
              for (const [innerStart, innerEnd] of innerRedactions) {
                recordSegRedaction(redactions, offsets, innerStart, innerEnd);
              }
            }
            if (closeRun.line > k) {
              activeQuoteDepth = closeDepth;
              lineQuoteDepth = closeDepth;
            }
            k = closeRun.line;
            col = closeCol + runLen;
            lineStr = strippedLineText(text, lines, k, lineQuoteDepth);
            baseAbs = absLineStart(lines, k, lineQuoteDepth);
          }
        }
        state.lineHasContent = true;
        state.atLineStart = false;
        state.afterDelimiter = true;
        state.afterColon = false;
        continue;
      }
      if (state.expectValue !== 'none' || state.pendingEntryKeyword) {
        if (state.expectValue !== 'none' && state.atLineStart && ch === '#') {
          const afterHashWs = skipHorizWhitespace(lineStr, col + 1);
          if (afterHashWs > col + 1 && afterHashWs < lineStr.length) {
            col = lineStr.length;
            state.lineHasContent = true;
            break;
          }
        }
        const startLineIdx = k;
        const span = scanOuterValueToken(k, col, lineQuoteDepth, activeQuoteDepth, state.expectValue !== 'none');
        const singleLineToken = span.endLine === startLineIdx ? lineStr.slice(col, span.endCol) : null;
        advanceToOuterSpanEnd(span, startLineIdx);
        if (state.expectValue === 'redact') {
          recordOuterSpan(span);
          state.expectValue = 'none';
        } else if (state.expectValue === 'consume') {
          state.expectValue = 'none';
        } else {
          state.pendingEntryKeyword = false;
          if (!span.quoted && singleLineToken !== null && NETRC_KEYWORDS.has(singleLineToken)) {
            resetAll();
          } else {
            state.inStanza = true;
          }
        }
        continue;
      }
      if (ch === '#' && state.afterDelimiter && (!parseMarkdownStructures || state.inStanza || state.pendingDefault)) {
        col = lineStr.length;
        state.lineHasContent = true;
        break;
      }
      let preScannedEntryKw: { readonly end: number; readonly token: string; readonly quoted: true } | null = null;
      if (!state.inStanza && !state.pendingDefault) {
        if (ch === ':') {
          col++;
          state.lineHasContent = true;
          state.atLineStart = false;
          state.afterColon = true;
          state.afterDelimiter = true;
          continue;
        }
        if (ch === '"') {
          preScannedEntryKw = tryScanQuotedEntryKeyword(lineStr, col);
        }
        if (preScannedEntryKw === null && NETRC_OUTER_PROSE_PUNCT.has(ch)) {
          col++;
          state.lineHasContent = true;
          state.atLineStart = false;
          state.afterColon = false;
          state.afterDelimiter = true;
          continue;
        }
      }
      const wasLineStart = state.atLineStart;
      const wasLineOrColon = state.atLineStart || state.afterColon;
      const wasBoundary = state.afterDelimiter;
      const tok = preScannedEntryKw !== null
        ? preScannedEntryKw
        : state.inStanza || state.pendingDefault
          ? scanNetrcWordToken(lineStr, col)
          : (() => {
            const word = scanOuterProseWordToken(lineStr, col);
            return { end: word.end, token: word.token, quoted: false };
          })();
      col = tok.end;
      state.lineHasContent = true;
      state.atLineStart = false;
      state.afterDelimiter = tok.quoted;
      if (!tok.quoted && tok.token === ':') {
        state.afterColon = true;
        state.afterDelimiter = true;
        continue;
      }
      state.afterColon = false;
      if (state.pendingDefault) {
        state.pendingDefault = false;
        if (tok.token.startsWith('#')) {
          state.pendingDefault = true;
          col = lineStr.length;
          break;
        }
        if (tok.token === 'default') {
          state.pendingDefault = true;
          state.stanzaCrossedBlankLine = false;
          continue;
        }
        if (tok.token === 'password') {
          handleStanzaPasswordKeyword(tok.quoted);
          continue;
        }
        if (NETRC_DEFAULT_FOLLOWERS.has(tok.token)) {
          state.inStanza = true;
          state.stanzaEndsAtEol = false;
          state.stanzaCrossedBlankLine = false;
          state.expectValue = 'consume';
          continue;
        }
        state.stanzaCrossedBlankLine = false;
      }
      if (state.inStanza) {
        if (tok.token.startsWith('#')) {
          col = lineStr.length;
          break;
        }
        if (tok.token === 'password') {
          handleStanzaPasswordKeyword(tok.quoted);
          continue;
        }
        if (NETRC_ARG_KEYWORDS.has(tok.token)) {
          state.stanzaCrossedBlankLine = false;
          state.expectValue = 'consume';
          continue;
        }
        if (tok.token === 'default') {
          state.stanzaCrossedBlankLine = false;
          continue;
        }
        resetAll();
        continue;
      }
      if (tok.token === 'machine' && wasBoundary) {
        state.inStanza = true;
        state.stanzaEndsAtEol = !wasLineOrColon;
        state.expectValue = 'consume';
      } else if (tok.token === 'default' && wasLineStart) {
        state.pendingDefault = true;
      } else if ((tok.token === 'login' || tok.token === 'account') && wasLineStart) {
        state.pendingEntryKeyword = true;
      } else if (tok.token === 'password' && wasLineStart) {
        const valueStartCol = skipHorizWhitespace(lineStr, col);
        if ((tok.quoted || valueStartCol > col) && valueStartCol < lineStr.length) {
          const span = scanOuterValueToken(k, valueStartCol, lineQuoteDepth, activeQuoteDepth, true);
          const endLineStr = span.endLine === k ? lineStr : strippedLineText(text, lines, span.endLine, span.endDepth);
          if (isStandalonePasswordSuffixValid(endLineStr, span.endCol, false, span.quoted)) {
            recordOuterSpan(span);
            advanceToOuterSpanEnd(span, k);
          }
        } else if (valueStartCol >= lineStr.length) {
          let m = k + 1;
          let curDepth = activeQuoteDepth;
          let prevBlank = false;
          while (m < lineCount) {
            const lineMeta = lines[m]!;
            if (lineMeta.maxQuoteDepth < curDepth) {
              if (prevBlank || lineMeta.isBlankAtMaxDepth) break;
              curDepth = lineMeta.maxQuoteDepth;
            }
            const candLine = strippedLineText(text, lines, m, curDepth);
            const candCol = skipHorizWhitespace(candLine, 0);
            if (candCol >= candLine.length) {
              if (!allowBlankWrappedStandalone) break;
              prevBlank = true;
              m++;
              continue;
            }
            if (candLine[candCol] === '#') {
              const afterHashWs = skipHorizWhitespace(candLine, candCol + 1);
              if (afterHashWs > candCol + 1 && afterHashWs < candLine.length) {
                prevBlank = false;
                m++;
                continue;
              }
            }
            if (parseMarkdownStructures) {
              const openFence = parseNetrcFenceOpen(candLine);
              if (openFence !== null && findMatchingClosingFenceLine(m, curDepth, openFence) !== -1) break;
              if (
                NETRC_LIST_MARKER_RE.test(candLine)
                || NETRC_ATX_HEADING_RE.test(candLine.slice(candCol))
                || NETRC_THEMATIC_BREAK_RE.test(candLine)
                || NETRC_SETEXT_UNDERLINE_RE.test(candLine)
              ) {
                break;
              }
              if (m + 1 < lineCount && lines[m + 1]!.maxQuoteDepth >= curDepth) {
                const nextLine = strippedLineText(text, lines, m + 1, curDepth);
                if (NETRC_SETEXT_UNDERLINE_RE.test(nextLine)) break;
              }
            }
            const span = scanOuterValueToken(m, candCol, curDepth, curDepth, true);
            const endLineStr = span.endLine === m ? candLine : strippedLineText(text, lines, span.endLine, span.endDepth);
            if (isStandalonePasswordSuffixValid(endLineStr, span.endCol, false, span.quoted)) {
              recordOuterSpan(span);
              advanceToOuterSpanEnd(span, k);
            }
            break;
          }
        }
      }
    }

    previousLineWasBlank = !state.lineHasContent;
    if (lines[k]!.eolEnd > lines[k]!.contentEnd) {
      if (!state.lineHasContent) {
        if (state.expectValue !== 'none' || state.pendingEntryKeyword) {
          // Keep incomplete keyword/value expectations across blank lines.
        } else if (state.stanzaEndsAtEol) {
          resetAll();
        } else if (state.inStanza || state.pendingDefault) {
          state.stanzaCrossedBlankLine = true;
        }
      } else if (state.stanzaEndsAtEol) {
        resetAll();
      }
      state.atLineStart = true;
      state.afterColon = false;
      state.afterDelimiter = true;
      state.lineHasContent = false;
    }
    k++;
  }
}

/** Unified linear/sub-quadratic `.netrc` password redactor coordinating Markdown blockquotes, continuation lines, paired fences, inline code spans, and Python `_netrclex` parity. */
function redactNetrcPasswordFields(text: string): string {
  const redactions: Array<readonly [number, number]> = [];
  scanNetrcOuter(text, redactions);
  if (redactions.length === 0) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of redactions) {
    parts.push(text.slice(cursor, start), '[REDACTED]');
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

/** Redact credential assignments (including case-insensitive keys such as `demo_secret_*`), `.netrc` password fields, and secret token literals. */
export function redactReviewInputText(text: string): string {
  const redactedAssignments = redactSecretAssignments(text, {
    caseInsensitiveKeys: true,
    allowQuotedKeys: true,
    notificationProse: true,
  });
  return redactNetrcPasswordFields(replaceSecrets(redactedAssignments));
}

function renderCheckStatusLines(label: string, check?: BoardRequiredCheckV1): readonly string[] {
  if (check === undefined) return [`${label}: unavailable: status not queried`];
  if (check.status === 'unavailable') return [`${label}: unavailable: ${check.reason}`];
  const completed = 'completed_at' in check ? ` (completed ${check.completed_at})` : '';
  return [
    `${label}: ${check.status}${completed}`,
    ...check.contexts.map(ctx => `- ${ctx.name}: ${ctx.status}`),
  ];
}

function renderProtocolFindingsLines(input: ReviewInputDocumentV1): readonly string[] {
  const lines: string[] = ['### Acceptance Records and Findings'];
  if (input.comments == null) {
    lines.push('unavailable: PR comments not available');
  } else {
    const startLen = lines.length;
    if (input.comments.truncated) {
      lines.push('unavailable: older PR comments truncated; protocol records may be incomplete');
    }
    for (const record of protocolComments(input.comments, ACCEPTANCE_RECORD_HEADER)) {
      const rows = parseAcceptanceRecord(record);
      if (rows === null) {
        lines.push(`- Record ${record.url}: unavailable: acceptance record unparsed`);
        continue;
      }
      const earlier = rows.filter(row => row.round < input.round || row.subject_sha !== input.head_sha);
      if (earlier.length === 0) continue;
      for (const row of earlier) {
        lines.push(`- Round ${row.round} | ${row.seat ?? 'unknown'} | ${row.verdict} | Subject ${row.subject_sha} | Claim ${row.claim ?? 'none'} | ${record.url}`);
      }
      const entries = parseRecordFindingEntries(record);
      if (entries !== null) {
        const bodyLines = record.body.replace(/\r\n/gu, '\n').split('\n');
        const idx = bodyLines.findIndex(line => line.trim() === 'Findings:');
        if (idx >= 0) {
          for (const rawLine of bodyLines.slice(idx + 1)) {
            if (/^- P[0-3]\s+/u.test(rawLine.trim())) lines.push(`  ${rawLine.trim()}`);
          }
        }
      }
    }
    for (const dispComment of protocolComments(input.comments, ACCEPTANCE_DISPOSITION_HEADER)) {
      const disp = parseAcceptanceDisposition(dispComment);
      if (disp !== null) {
        lines.push(`- Disposition ${dispComment.url} | Record ${disp.record} | Subject ${disp.subject_sha} | Findings: ${disp.findings.join(', ')}`);
      }
    }
    if (lines.length === startLen) lines.push('None.');
  }
  lines.push('', '### Open Review-Publish Threads');
  if (input.open_threads === undefined) {
    lines.push(`None (round ${input.round}; open thread lookup applies to delta checks).`);
  } else if (input.open_threads.status === 'unavailable') {
    lines.push(`unavailable: ${input.open_threads.reason}`);
  } else if (input.open_threads.threads.length === 0) {
    lines.push('None.');
  } else {
    for (const thread of input.open_threads.threads) {
      lines.push(`- ${thread.id} | ${thread.finding ?? '(no finding header)'} (round ${thread.round})${thread.url === null ? '' : ` | ${thread.url}`}`);
    }
  }
  return lines;
}

/**
 * Render `.repo-harness/review-input/<pr>-<round>.md` with strictly 4 structured parts:
 * 1. Closed issues (`Goal`, `Do`, `Acceptance`, `Out of scope`),
 * 2. PR body,
 * 3. Earlier-round protocol findings, dispositions, and open review-publish threads (no third-party comments or emails),
 * 4. CI status (`Required / CI` and draft fast check) for the subject SHA,
 * redacted over the entire document before leaving this function.
 */
export function renderReviewInputDocument(input: ReviewInputDocumentV1): string {
  const sections: string[] = [
    `# Review Input: PR #${input.pr} (Round ${input.round})`,
    '',
    `Subject SHA: ${input.head_sha}`,
    ...(input.base_ref === undefined ? [] : [`Base ref: ${input.base_ref}`]),
    ...(input.base_sha === undefined ? [] : [
      `Base SHA: ${input.base_sha}`,
      `Full PR diff base: ${input.base_ref ? `${input.base_ref} (${input.base_sha})` : input.base_sha} — use \`git diff ${input.base_sha}...${input.head_sha}\` for the full PR diff.`,
    ]),
    '',
    '## 1. Closed Issues',
  ];
  if (input.closed_issues.length === 0) {
    sections.push('', `unavailable: no closed issues linked on PR #${input.pr}`);
  } else {
    const byNumber = new Map(input.issue_reads.map(read => [read.issue, read] as const));
    for (const issueNumber of input.closed_issues) {
      const read = byNumber.get(issueNumber);
      if (read === undefined) {
        sections.push('', `### Issue #${issueNumber}`, '', 'unavailable: issue read not available');
        continue;
      }
      if (read.status === 'unavailable') {
        sections.push('', `### Issue #${issueNumber}`, '', `unavailable: ${read.reason}`);
        continue;
      }
      sections.push('', `### Issue #${issueNumber}${read.title ? `: ${read.title}` : ''}`);
      const extracted = extractIssueReviewSections(read.body);
      for (const section of ISSUE_REVIEW_SECTIONS) {
        sections.push('', `#### ${section}`, extracted[section] ?? '(not specified)');
      }
    }
  }
  sections.push('', '## 2. PR Body', '');
  if (input.pr_body.status === 'unavailable') {
    sections.push(`unavailable: ${input.pr_body.reason}`);
  } else {
    const trimmed = input.pr_body.text.trim();
    sections.push(trimmed === '' ? '(empty PR body)' : trimmed);
  }
  sections.push('', '## 3. Earlier-Round Protocol Findings and Dispositions', '', ...renderProtocolFindingsLines(input));
  sections.push('', '## 4. CI Status for Subject SHA', '', `Subject SHA: ${input.head_sha}`);
  sections.push(...renderCheckStatusLines('Required / CI', input.required_check));
  if (input.is_draft) {
    sections.push(...renderCheckStatusLines('Draft fast check', input.draft_fast_check));
  }
  sections.push('');
  return withReviewInputOwnershipMarker(input.pr, input.round, redactReviewInputText(sections.join('\n')));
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

const ACCEPTANCE_CHECK_HEADING = 'acceptance check';
const MODULE_SECTION_SEGMENT = /^(?:modules?(?:\s+and\s+files)?|architecture\s+slices?|模块(?:[与和]文件)?|架构切片)$/iu;
const MODULE_DECL_LINE_PREFIX = /^\s*(?:[-*•]\s*)?(?:module|architecture\s+slice|模块|架构切片)\s*[:：]/iu;
const DECLARED_MODULE_ID = /^[a-z0-9][a-z0-9-]{0,63}(?:\/[a-z0-9][a-z0-9-]{0,63})?$/u;
const CAPABILITY_ID_IN_TEXT = /\bcapability\.[a-z0-9-]+\.[a-z0-9-]+\b/gu;
const MODULE_DOC_IN_TEXT = /\bdocs\/architecture\/modules\/([a-z0-9-]+)\/([a-z0-9-]+)\.md\b/gu;
const MODULE_LINE_IN_TEXT = /^\s*(?:[-*•]\s*)?(?:module|模块)\s*[:：]\s*`?([^\s`,;]+)`?/gimu;
const CHECKLIST_ITEM_PREFIX = /^\[\s*([xX ])\s*\]\s+(.+)$/su;
const CHECKLIST_SEPARATOR = /\s+(?:—|–|--|-)\s+|\s+(?:—|–|--|-)\s*$/gu;
const QUALIFIED_BULLET_PREFIX = /^#([1-9][0-9]*)\s*(?:[:—–-]\s*|\s+)(.+)$/u;
const VISIBLE_EVIDENCE = /[\p{L}\p{N}]/u;
const DEFERRED_PREFIX = /\bdeferred\s*:/iu;
const OWNING_ISSUE_REF = /#[1-9][0-9]*/u;
const VERIFY_BULLET_PREFIX = /^(?:verify|验证)\s*:/iu;
const JOINT_DECISION_LINES = /\b(?:lines?|scope_line_limit|line[_ -]?limit|additions?)\b|\+\s*\d+|\bcap\b\s*[:=]?\s*\d+/iu;
const JOINT_DECISION_DENIAL = /\b(?:do\s+not|don't|does\s+not|doesn't|did\s+not|didn't|cannot|can't|can\s+not|must\s+not|mustn't|should\s+not|shouldn't|will\s+not|won't|would\s+not|wouldn't|may\s+not|shall\s+not|never|not\s+(?:approve|approved|approving|allow|allowed|allowing|authorize|authorized|authorizing|permit|permitted|permitting|accept|accepted|accepting|clear|cleared|clearing|waive|waived|waiving|expand|expanded|expanding|grow|grew|growing|add|added|adding|include|included|including|exceed|exceeded|exceeding)|reject(?:ed|s|ing)?|den(?:y|ied|ies|ying)|refuse(?:d|s|ing)?|forbid(?:s|den)?|forbade|disallow(?:ed|s|ing)?|withhold(?:s|ing)?|withheld|prohibit(?:ed|s|ing)?|exclud(?:e|ed|es|ing)|except(?:ed|ing)?)\b|(?:不批准|拒绝|不要|禁止|不得|不允许|不同意|排除)/iu;
const EXPLICIT_LINE_CAP = /(?:up\s+to|cap(?:\s+of|\s+to)?|max(?:imum)?(?:\s+of)?|at\s+most|<=|≤|(?:scope_line_limit|line[_ -]?limit)\s*(?:to|of|:|=))\s*[:=]?\s*\+?\s*(\d{1,3}(?:,\d{3})+|\d+)(?!(?:[A-Za-z0-9_/-]|\.(?=[A-Za-z0-9_/-])|:\d))/giu;
const GENERAL_LINE_COUNT = /(?<![#A-Za-z0-9_./-])(?:\+\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?!(?:[A-Za-z0-9_/-]|\.(?=[A-Za-z0-9_/-])|:\d))/gu;
const MODULE_EXEMPT_ROOTS = ['tests/', 'docs/', '.archcontext/', 'dist/'] as const;
const GENERATED_FILE_SUFFIX = /\.generated\.[^/]+$/u;

const stripHtmlComments = (text: string): string => text.replace(/<!--[\s\S]*?(?:-->|$)/gu, '');

function inlineMarkdownText(nodes: readonly (PhrasingContent | Nodes)[]): string {
  const parts: string[] = [];
  const visit = (node: Nodes): void => {
    if (node.type === 'html') {
      const visible = stripHtmlComments(node.value);
      if (visible !== '') parts.push(visible);
      return;
    }
    if ('value' in node && typeof node.value === 'string') {
      parts.push(node.value);
      return;
    }
    if ('children' in node) {
      for (const child of node.children) visit(child);
    }
  };
  for (const node of nodes) visit(node);
  return stripHtmlComments(parts.join('')).replace(/\s+/gu, ' ').trim();
}

function allSectionContentNodes(
  markdown: string,
  matchesHeading: (heading: string) => boolean,
): { readonly found: boolean; readonly nodes: readonly RootContent[] } {
  const tree = fromMarkdown(markdown);
  let collectingDepth: number | null = null;
  let found = false;
  const collected: RootContent[] = [];
  for (const node of tree.children) {
    if (node.type === 'heading') {
      const text = inlineMarkdownText(node.children).toLowerCase();
      if (collectingDepth !== null && node.depth <= collectingDepth) {
        collectingDepth = null;
      }
      if (collectingDepth === null) {
        if (matchesHeading(text)) {
          collectingDepth = node.depth;
          found = true;
        }
        continue;
      }
      collected.push(node);
      continue;
    }
    if (collectingDepth !== null) collected.push(node);
  }
  return { found, nodes: collected };
}

function listItemPrimaryText(item: RootContent): string {
  if (item.type !== 'listItem') return '';
  return item.children
    .filter(child => child.type !== 'list')
    .map(child => inlineMarkdownText([child]))
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function topLevelUnorderedListItems(nodes: readonly RootContent[]): string[] {
  const items: string[] = [];
  for (const node of nodes) {
    if (node.type !== 'list' || node.ordered) continue;
    for (const item of node.children) {
      const text = listItemPrimaryText(item);
      if (text !== '') items.push(text);
    }
  }
  return items;
}

const normalizeAcceptanceBullet = (text: string): string => text.replace(/\s+/gu, ' ').trim().toLowerCase();

/** Extract top-level acceptance bullets across all matching `## Acceptance` / `## 验收` / `## Acceptance / 验收` sections. */
function extractIssueAcceptanceBullets(body: string): {
  readonly hasSection: boolean;
  readonly bullets: readonly { readonly raw: string; readonly normalized: string }[];
} {
  const { found, nodes } = allSectionContentNodes(body, heading => matchIssueReviewSection(heading) === 'Acceptance');
  if (!found) return { hasSection: false, bullets: [] };
  return {
    hasSection: true,
    bullets: topLevelUnorderedListItems(nodes)
      .filter(text => !VERIFY_BULLET_PREFIX.test(text))
      .map(raw => ({ raw, normalized: normalizeAcceptanceBullet(raw) })),
  };
}

interface ParsedChecklistItem {
  readonly checked: boolean;
  readonly bulletText: string;
  readonly normalizedBullet: string;
  readonly suffix: string;
  readonly qualifiedIssue: number | null;
  readonly unqualifiedNormalized: string;
}

function parsePrChecklistItems(
  prBody: string,
  knownBullets: ReadonlySet<string>,
): readonly ParsedChecklistItem[] | null {
  const { found, nodes } = allSectionContentNodes(prBody, heading => heading === ACCEPTANCE_CHECK_HEADING);
  if (!found) return null;
  const parsed: ParsedChecklistItem[] = [];
  for (const rawItem of topLevelUnorderedListItems(nodes)) {
    const match = CHECKLIST_ITEM_PREFIX.exec(rawItem);
    if (match === null) continue;
    const checked = match[1]!.toLowerCase() === 'x';
    const rest = match[2]!.trim();
    const separators = [...rest.matchAll(CHECKLIST_SEPARATOR)];
    let splitIndex: number | null = null;
    let splitLength = 0;
    for (let idx = separators.length - 1; idx >= 0; idx -= 1) {
      const sep = separators[idx]!;
      const left = rest.slice(0, sep.index!).trim();
      const normLeft = normalizeAcceptanceBullet(left).replace(/^#\d+\s*(?:[:—–-]\s*|\s+)/u, '');
      if (knownBullets.has(normalizeAcceptanceBullet(left)) || knownBullets.has(normLeft)) {
        splitIndex = sep.index!;
        splitLength = sep[0].length;
        break;
      }
    }
    if (splitIndex === null && separators.length > 0 && !knownBullets.has(normalizeAcceptanceBullet(rest))) {
      const last = separators.at(-1)!;
      splitIndex = last.index!;
      splitLength = last[0].length;
    }
    const bulletText = (splitIndex === null ? rest : rest.slice(0, splitIndex)).trim();
    const suffix = stripHtmlComments(splitIndex === null ? '' : rest.slice(splitIndex + splitLength)).trim();
    const normalizedBullet = normalizeAcceptanceBullet(bulletText);
    const qualMatch = QUALIFIED_BULLET_PREFIX.exec(normalizedBullet);
    parsed.push({
      checked,
      bulletText,
      normalizedBullet,
      suffix,
      qualifiedIssue: qualMatch === null ? null : Number(qualMatch[1]),
      unqualifiedNormalized: qualMatch === null ? normalizedBullet : qualMatch[2]!.trim(),
    });
  }
  return parsed;
}

function isValidDeferralSuffix(rawSuffix: string): boolean {
  const visible = stripHtmlComments(rawSuffix).trim();
  if (!DEFERRED_PREFIX.test(visible) || !OWNING_ISSUE_REF.test(visible)) return false;
  const reason = visible
    .replace(/\bdeferred\s*:/giu, '')
    .replace(/#[0-9]+/gu, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
  return reason.length > 0;
}

/**
 * Part A (#3863): enforce `## Acceptance check` coverage before review starts.
 * Fails closed if any closed issue body is `unavailable`. Issues without `## Acceptance` are exempt.
 */
function checkAcceptanceChecklist(board: BoardV1, pr: BoardPullRequestV1): { readonly reason: ReviewSkipReason; readonly detail: string } | null {
  if (board.issue_bodies === undefined || pr.closes.length === 0) return null;
  let hasAcceptanceSection = false;
  const requiredBullets: { readonly issueNumber: number; readonly raw: string; readonly normalized: string }[] = [];
  for (const issueNumber of pr.closes) {
    const state = board.issue_bodies[String(issueNumber)];
    if (state === undefined || state.status !== 'observed') {
      return {
        reason: 'acceptance_check_missing',
        detail: `closed issue #${issueNumber} body is unavailable (${state?.reason ?? 'missing'})`,
      };
    }
    const extracted = extractIssueAcceptanceBullets(state.body);
    if (!extracted.hasSection) continue;
    hasAcceptanceSection = true;
    for (const bullet of extracted.bullets) requiredBullets.push({ issueNumber, ...bullet });
  }
  const knownNormalized = new Set(requiredBullets.map(entry => entry.normalized));
  const checklist = parsePrChecklistItems(pr.body ?? '', knownNormalized);
  if (checklist !== null) {
    const invalidItem = checklist.find(item => (
      item.checked
        ? !VISIBLE_EVIDENCE.test(item.suffix)
        : !isValidDeferralSuffix(item.suffix)
    ));
    if (invalidItem !== undefined) {
      return {
        reason: 'acceptance_check_missing',
        detail: invalidItem.checked
          ? `PR ## Acceptance check has a checked bullet without supporting evidence (${invalidItem.bulletText})`
          : `PR ## Acceptance check has an unchecked bullet without "deferred: <reason> #<n>" (${invalidItem.bulletText})`,
      };
    }
  }
  if (!hasAcceptanceSection) return null;
  if (checklist === null) {
    return {
      reason: 'acceptance_check_missing',
      detail: 'PR body omits ## Acceptance check required by closed issue acceptance criteria',
    };
  }
  const matchedRequired = new Set<number>();
  const consumedChecklist = new Set<number>();
  for (let reqIndex = 0; reqIndex < requiredBullets.length; reqIndex += 1) {
    const req = requiredBullets[reqIndex]!;
    const itemIndex = checklist.findIndex((item, index) => (
      !consumedChecklist.has(index)
      && item.qualifiedIssue === req.issueNumber
      && item.unqualifiedNormalized === req.normalized
    ));
    if (itemIndex !== -1) {
      matchedRequired.add(reqIndex);
      consumedChecklist.add(itemIndex);
    }
  }
  for (let reqIndex = 0; reqIndex < requiredBullets.length; reqIndex += 1) {
    if (matchedRequired.has(reqIndex)) continue;
    const req = requiredBullets[reqIndex]!;
    const itemIndex = checklist.findIndex((item, index) => (
      !consumedChecklist.has(index)
      && item.qualifiedIssue === null
      && item.normalizedBullet === req.normalized
    ));
    if (itemIndex === -1) {
      return {
        reason: 'acceptance_check_missing',
        detail: `PR ## Acceptance check does not cover #${req.issueNumber} acceptance bullet: ${req.raw}`,
      };
    }
    consumedChecklist.add(itemIndex);
  }
  return null;
}

function normalizeDeclaredModule(raw: string): string | null {
  const trimmed = raw.trim().replace(/^docs\/architecture\/modules\//u, '').replace(/\.md$/u, '');
  if (trimmed === '') return null;
  const fromCap = capabilityModuleId(trimmed);
  if (fromCap !== null) return fromCap;
  return DECLARED_MODULE_ID.test(trimmed) ? trimmed : null;
}

function isModuleDeclarationHeading(heading: string): boolean {
  return heading
    .split('/')
    .map(part => part.replace(/\s+/gu, ' ').trim())
    .filter(Boolean)
    .some(segment => MODULE_SECTION_SEGMENT.test(segment));
}

function extractIssueDeclaredModules(body: string): readonly string[] {
  const modules = new Set<string>();
  const addRefTargets = (text: string): boolean => {
    let foundExplicit = false;
    for (const match of text.matchAll(CAPABILITY_ID_IN_TEXT)) {
      const mod = normalizeDeclaredModule(match[0]);
      if (mod !== null) {
        modules.add(mod);
        foundExplicit = true;
      }
    }
    for (const match of text.matchAll(MODULE_DOC_IN_TEXT)) {
      modules.add(`${match[1]}/${match[2]}`);
      foundExplicit = true;
    }
    return foundExplicit;
  };
  walkPositiveIssueMarkdown(body, ({ text, inlines, headings }) => {
    const inModuleSection = headings.some(isModuleDeclarationHeading);
    const hasModulePrefix = MODULE_DECL_LINE_PREFIX.test(text);
    let explicitInlineFound = false;
    if (inModuleSection || hasModulePrefix) {
      explicitInlineFound = addRefTargets(text);
      for (const value of inlines) {
        if (addRefTargets(value)) explicitInlineFound = true;
      }
    }
    for (const match of text.matchAll(MODULE_LINE_IN_TEXT)) {
      const rawValue = match[1]!;
      const mod = normalizeDeclaredModule(rawValue);
      if (mod !== null && (!explicitInlineFound || capabilityModuleId(rawValue) !== null || MODULE_DOC_IN_TEXT.test(rawValue) || rawValue.includes('/'))) {
        modules.add(mod);
      }
      MODULE_DOC_IN_TEXT.lastIndex = 0;
    }
  });
  return [...modules];
}

function isExemptFromModuleCheck(path: string, generatedPaths: readonly string[]): boolean {
  if (path === 'tests' || path === 'docs' || MODULE_EXEMPT_ROOTS.some(prefix => path.startsWith(prefix))) return true;
  if (isDocumentationPath(path) || GENERATED_FILE_SUFFIX.test(path)) return true;
  return generatedPaths.some(pattern => protectedPathMatches(pattern, path));
}

function matchesDeclaredModule(resolvedModule: string, declaredModules: ReadonlySet<string>): boolean {
  if (declaredModules.has(resolvedModule)) return true;
  const short = resolvedModule.split('/').at(-1);
  return short !== undefined && [...declaredModules].some(mod => !mod.includes('/') && mod === short);
}

type ScopeViolation =
  | { readonly kind: 'module'; readonly path: string; readonly module: string }
  | { readonly kind: 'high_risk'; readonly path: string; readonly signals: readonly string[] }
  | { readonly kind: 'line_limit'; readonly additions: number; readonly limit: number };

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function mentionsToken(text: string, token: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_./-])${escapeRegex(token)}(?!(?:[A-Za-z0-9_/-]|\\.(?=[A-Za-z0-9_/-])))`, 'iu').test(text);
}

function splitDecisionClauses(body: string): readonly string[] {
  const chunks: string[] = [];
  const pushOuterChunks = (text: string): void => {
    for (const part of text.split(/\r?\n|[;；]+|(?:\.(?=\s|$)|。(?=\s|$))/gu)) {
      const subParts = part
        .split(/,\s+(?=(?:(?:do\s+not|don't|does\s+not|cannot|can't|must\s+not|reject|deny|refuse|forbid|disallow|withhold|prohibit|exclud(?:e|ed|es|ing)|not\s+|approve|allow|authorize|permit|accept|clear|waive)\b|不批准|拒绝|不要|禁止))|\s+(?=(?:exclud(?:e|ed|es|ing)|except)\b)/giu)
        .map(entry => entry.trim())
        .filter(Boolean);
      chunks.push(...subParts);
    }
  };
  // Peel parenthetical clauses without splitting e.g. `do not add (tmp) deploy/sql/.gitkeep` away from its negation.
  const withoutParens = body.replace(/\(([^()\n]+)\)|（([^（）\n]+)）/gu, (_, innerAscii: string | undefined, innerZh: string | undefined) => {
    pushOuterChunks(innerAscii ?? innerZh ?? '');
    return ' ';
  });
  pushOuterChunks(withoutParens);
  return chunks;
}

function parseLineCountToken(raw: string): number | null {
  const parsed = Number(raw.replace(/,/gu, ''));
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function extractApprovedLineCap(clause: string): number | null {
  const explicitCaps = [...clause.matchAll(EXPLICIT_LINE_CAP)]
    .map(match => parseLineCountToken(match[1]!))
    .filter((value): value is number => value !== null);
  if (explicitCaps.length > 0) return Math.max(...explicitCaps);
  const generalCounts = [...clause.matchAll(GENERAL_LINE_COUNT)]
    .map(match => parseLineCountToken(match[1]!))
    .filter((value): value is number => value !== null);
  return generalCounts.length > 0 ? Math.max(...generalCounts) : null;
}

function jointDecisionClears(page: BoardCommentPageV1, violations: readonly ScopeViolation[]): boolean {
  const comments = page.comments.filter(comment => !isCloudOrigin(comment)
    && WRITE_ACCESS.has(comment.author_association) && JOINT_DECISION_MARKER.test(comment.body));
  if (comments.length === 0) return false;
  const parsed = comments.map((comment) => {
    const affirmative: string[] = [];
    const negative: string[] = [];
    for (const clause of splitDecisionClauses(comment.body)) {
      if (JOINT_DECISION_DENIAL.test(clause)) negative.push(clause);
      else affirmative.push(clause);
    }
    return { affirmative, negative };
  });
  return violations.every((violation) => parsed.some(({ affirmative, negative }) => {
    if (violation.kind === 'module') {
      if (negative.some(clause => mentionsToken(clause, violation.path) || mentionsToken(clause, violation.module))) {
        return false;
      }
      const capability = violation.module.includes('/') ? `capability.${violation.module.replace('/', '.')}` : violation.module;
      return affirmative.some(clause => (
        mentionsToken(clause, violation.path) || mentionsToken(clause, violation.module) || mentionsToken(clause, capability)
      ));
    }
    if (violation.kind === 'high_risk') {
      if (negative.some(clause => mentionsToken(clause, violation.path))) return false;
      return affirmative.some(clause => mentionsToken(clause, violation.path));
    }
    return affirmative.some((clause) => {
      if (!JOINT_DECISION_LINES.test(clause)) return false;
      const cap = extractApprovedLineCap(clause);
      return cap === null || cap >= violation.additions;
    });
  }));
}

/**
 * Part B (#3864): enforce module boundaries, unlisted high-risk paths, and product-line additions limit
 * before review starts unless cleared by a write-access `Joint decision (orchestrator + advisor)` comment.
 */
function checkScopeGrowth(
  board: BoardV1,
  pr: BoardPullRequestV1,
  page: BoardCommentPageV1,
): { readonly reason: ReviewSkipReason; readonly detail: string } | null {
  if (pr.files === null) {
    return { reason: 'scope_growth', detail: 'PR file list is incomplete, so scope boundaries cannot be verified' };
  }
  if (pr.rename_sources === null) {
    return { reason: 'scope_growth', detail: 'PR rename sources could not be observed, so scope boundaries cannot be verified' };
  }
  if (pr.file_additions === null || (pr.files.length > 0 && pr.file_additions === undefined)) {
    return { reason: 'scope_growth', detail: 'PR per-file additions could not be observed, so review.scope_line_limit cannot be verified' };
  }
  if (board.review_scope_line_limit === null) {
    return { reason: 'scope_growth', detail: 'review.scope_line_limit policy is unreadable or invalid' };
  }
  if (board.review_i3_paths === null) {
    return { reason: 'scope_growth', detail: 'review.i3_paths policy is unreadable or invalid' };
  }

  const generatedPaths = board.generated_artifact_paths ?? [];
  const declaredModules = new Set<string>();
  const namedPaths = new Set<string>();
  let unavailableBody = false;
  const scopeIssueNumbers = pr.closes.length > 0
    ? [...new Set(pr.closes)]
    : [...new Set(pr.refs.filter(number => number !== board.parent?.number))];

  for (const issueNumber of scopeIssueNumbers) {
    const item = board.items.find(entry => entry.number === issueNumber);
    const bodyState = board.issue_bodies?.[String(issueNumber)];
    if (board.issue_bodies !== undefined && (bodyState === undefined || bodyState.status !== 'observed')) {
      unavailableBody = true;
    }
    const labels = [...(item?.labels ?? []), ...(bodyState?.status === 'observed' ? bodyState.labels ?? [] : [])];
    for (const label of labels) {
      if (!label.startsWith(MODULE_LABEL_PREFIX)) continue;
      const mod = normalizeDeclaredModule(label.slice(MODULE_LABEL_PREFIX.length));
      if (mod !== null) declaredModules.add(mod);
    }
    if (bodyState?.status === 'observed') {
      for (const mod of extractIssueDeclaredModules(bodyState.body)) declaredModules.add(mod);
      for (const cited of extractIssueScopePaths(bodyState.body)) namedPaths.add(cited);
    }
  }

  const allPaths = [...new Set([...pr.files, ...(pr.rename_sources ?? [])])];
  const nonExemptFiles = allPaths.filter(path => !isExemptFromModuleCheck(path, generatedPaths));
  const i3 = board.review_i3_paths ?? [];
  const highHits = [...pathHighHits(allPaths), ...pathHighTierHits(allPaths, i3, pr.cleared_hazard_paths)];
  if (unavailableBody && (highHits.length > 0 || (declaredModules.size === 0 && nonExemptFiles.length > 0))) {
    return {
      reason: 'scope_growth',
      detail: highHits.length > 0
        ? `cannot verify high-risk path ${highHits[0]!.path} against unavailable linked issue body`
        : 'cannot verify module boundaries against unavailable linked issue body',
    };
  }

  const violations: ScopeViolation[] = [];
  if (declaredModules.size > 0 && nonExemptFiles.length > 0) {
    if (board.path_owners === undefined || board.path_owners.status !== 'observed') {
      return { reason: 'scope_growth', detail: 'archctx path ownership is unavailable to verify PR module boundaries' };
    }
    const ownerByPath = new Map<string, BoardPathOwnerV1>(board.path_owners.owners.map(owner => [owner.path, owner]));
    for (const path of nonExemptFiles) {
      const owner = ownerByPath.get(path);
      if (owner === undefined) {
        return { reason: 'scope_growth', detail: `archctx path ownership is missing for ${path}` };
      }
      if (owner.status === 'ambiguous') {
        return { reason: 'scope_growth', detail: `archctx path ownership is ambiguous for ${path}` };
      }
      if (owner.status !== 'owned') continue;
      const moduleId = normalizeDeclaredModule(owner.capability) ?? owner.capability;
      if (!matchesDeclaredModule(moduleId, declaredModules)) {
        violations.push({ kind: 'module', path, module: moduleId });
      }
    }
  }

  const hitSignalsByPath = new Map<string, Set<string>>();
  for (const hit of highHits) {
    const set = hitSignalsByPath.get(hit.path) ?? new Set<string>();
    set.add(hit.signal);
    hitSignalsByPath.set(hit.path, set);
  }
  const namedGlobs = [...namedPaths].filter(entry => entry.includes('*') && entry.includes('/'));
  for (const [hitPath, signals] of hitSignalsByPath) {
    if (!namedPaths.has(hitPath) && !namedGlobs.some(glob => protectedPathMatches(glob, hitPath))) {
      violations.push({ kind: 'high_risk', path: hitPath, signals: [...signals] });
    }
  }

  const additions = pr.files.length === 0 ? 0 : sumScopeProductAdditions(pr.files, pr.file_additions ?? {}, generatedPaths);
  if (additions === null) {
    return { reason: 'scope_growth', detail: 'PR per-file additions are incomplete, so review.scope_line_limit cannot be verified' };
  }
  const baseLimit = board.review_scope_line_limit ?? DEFAULT_REVIEW_SCOPE_LINE_LIMIT;
  const limit = baseLimit * Math.max(1, scopeIssueNumbers.length);
  if (additions > limit) {
    violations.push({ kind: 'line_limit', additions, limit });
  }

  if (violations.length === 0 || jointDecisionClears(page, violations)) return null;

  const summary = violations.map((v) => {
    if (v.kind === 'module') return `${v.path} belongs to unlisted module ${v.module}`;
    if (v.kind === 'high_risk') return `unlisted high-risk path ${v.path} (${v.signals.join(', ')})`;
    return `product additions ${v.additions} exceed scope_line_limit ${v.limit}`;
  }).join('; ');
  return {
    reason: 'scope_growth',
    detail: `PR scope exceeds linked issue boundaries without Joint decision (orchestrator + advisor): ${summary}`,
  };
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
