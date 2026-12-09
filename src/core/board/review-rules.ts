import { PROJECTION_WRITER_DEFAULT_BRANCH } from 'archctx-contracts';
import { documentationOnly, isArchitectureDecisionPath } from '../ci/documentation-path';
import { modelFamily } from '../review/model-family';
import { AUTOPILOT_OWNER_PARK_PATHS, matchedOwnerParkPaths, type AutopilotMergeGateV1 } from './autopilot';
import { pathHighHits, pathHighTierHits, pathInvariantHits } from './hazards';
import { ACCEPTANCE_CLAIM_HEADER, claimedRows, highRuleMet, mediumRuleMet, resolvedFail } from './review-acceptance-predicates';
import { contextReports, joinStatuses, reportStatus } from './review-required-checks';
import {
  ACCEPTANCE_DISPOSITION_HEADER,
  BoardSourceError,
  claimStatusTarget,
  commentId,
  field,
  newestProtocolComment,
  parseAcceptanceDisposition,
  parseAcceptanceRecord,
  parseClaimStatus,
  protocolComments,
  type BoardCommentPageV1,
  type BoardCommentV1,
  type BoardParentReadV1,
  type BoardPullRequestReadV1,
  type BoardRollupContextV1,
  type AcceptanceRowV1,
} from './source';

export const REVIEW_START_HEADER = 'repo-harness review start';
export const REVIEW_START_STATUS_HEADER = 'repo-harness review start status';

export type BoardTier = 'low' | 'medium' | 'high';
const TIER_LABELS: Readonly<Record<string, BoardTier>> = { 'tier:low': 'low', 'tier:medium': 'medium', 'tier:high': 'high' };
const CLAIM_HEADER = 'repo-harness issue claim';
export const ACCEPTANCE_RECORD_HEADER = 'repo-harness acceptance record';

/** One required status context of the base protection and the state of its newest check run on the head. */
export interface BoardRequiredContextV1 {
  readonly name: string;
  readonly status: 'success' | 'failure' | 'pending' | 'missing';
}

/**
 * The join of every required context: `missing` when one has no run, else `pending` when one is not complete, else `failure` when one
 * failed, else `success`. `completed_at` is the newest completion of the failed runs, or of all runs on success. `unavailable`: the
 * protection read of the base gave no context list.
 */
export type BoardRequiredCheckV1 =
  | { readonly status: 'success' | 'failure'; readonly completed_at: string; readonly contexts: readonly BoardRequiredContextV1[] }
  | { readonly status: 'pending' | 'missing'; readonly contexts: readonly BoardRequiredContextV1[] }
  | { readonly status: 'unavailable'; readonly reason: string };

/** The required status contexts of one base branch, from the `required_status_checks.contexts` of its protection read. */
export type BoardRequiredContextsV1 =
  | { readonly status: 'observed'; readonly contexts: readonly string[] }
  | { readonly status: 'unavailable'; readonly reason: string };

export type BoardAcceptanceV1 =
  /**
   * `record`: an acceptance record has a PASS row for the head and no record has a FAIL row for it; an open High or unknown-tier pull request
   * also needs PASS rows of two distinct claims, one recorded `different-family`; an open Medium one needs one claimed PASS row recorded `different-family` (`acceptor.md` section 2.2). `tier_low`: every closed issue is `tier:low` and the required check passed. */
  | { readonly status: 'accepted'; readonly via: 'record' | 'tier_low'; readonly accepted_at: string; readonly evidence_url: string }
  | { readonly status: 'not_accepted' }
  | { readonly status: 'unknown'; readonly reason: 'acceptance_record_unparsed' | 'comments_truncated'; readonly evidence_url: string | null };

export type BoardSecondReviewV1 = 'not_required' | 'pending' | 'recorded';

/**
 * The verdict of `BoardPullRequestV1.gatekeeper_review`, the relay order of the second review (#2910): the reviewer seat starts for this head
 * only after the seat that is not the reviewer reviewed it. `pass`: a `PASS` row of the head that is not the reviewer's, and no unresolved `FAIL`
 * row of the head that is not the reviewer's. `fail`: such a `FAIL` row. `none`: no `PASS` row of the head that is not the reviewer's. `unknown`: an
 * older comment outside the read, or a record without a table row, can change either answer.
 */
export type BoardGatekeeperReviewV1 = 'pass' | 'fail' | 'none' | 'unknown';

/**
 * The comment time of the newest acceptance record with a row of each review seat, any subject SHA; null when no record has one.
 * `head` marks the seats with a row for the current PR head.
 * A row belongs to a seat only when GitHub facts on the record, its cited claim, or an unambiguous start marker establish `gatekeeper`
 * or `reviewer` (`acceptanceRowSeat`). Unestablished legacy rows without `Seat:` belong to no seat (`null`).
 * `unknown`: an older comment outside the read, or a record without a table row, can hold a row of any seat.
 */
export type BoardReviewRecordsV1 =
  | { readonly status: 'observed'; readonly gatekeeper: string | null; readonly reviewer: string | null; readonly head: Readonly<Record<'gatekeeper' | 'reviewer', boolean>> }
  | { readonly status: 'unknown'; readonly reason: 'comments_truncated' | 'acceptance_record_unparsed' };

/** The model family of a writer, from `modelFamily` on the `Model:` line of its claim. */
export type BoardWriterFamily = string;

export const DRAFT_FAST_CHECK_NAMES = Object.freeze([
  'Select test coverage',
  'State boundaries',
  'Typecheck',
  'LedgerEnforcement',
] as const);

const DOC_SKIPPABLE_FAST_CHECKS: ReadonlySet<string> = new Set(['State boundaries', 'Typecheck']);

function summarizeContextChecks(
  named: readonly { readonly name: string; readonly reports: readonly BoardRollupContextV1[] }[],
  statusOf: (name: string, report: BoardRollupContextV1) => 'success' | 'failure' | 'pending' | 'missing',
): BoardRequiredCheckV1 {
  const contexts = Object.freeze(named.map(({ name, reports }) => Object.freeze({ name, status: joinStatuses(reports.map(report => statusOf(name, report))) })));
  const status = joinStatuses(contexts.map(context => context.status));
  if (status === 'missing' || status === 'pending') return Object.freeze({ status, contexts });
  const completedAt = named.flatMap(({ name, reports }) => reports.filter(report => statusOf(name, report) === status))
    .map(report => report.completed_at!)
    .reduce((newest, at) => (at > newest ? at : newest));
  return Object.freeze({ status, completed_at: completedAt, contexts });
}

export function requiredCheck(read: BoardPullRequestReadV1, required: BoardRequiredContextsV1): BoardRequiredCheckV1 {
  if (required.status === 'unavailable') return Object.freeze({ status: 'unavailable', reason: required.reason });
  const named = required.contexts.map(name => ({ name, reports: contextReports(read, name) }));
  return summarizeContextChecks(named, (_name, report) => reportStatus(report));
}

/**
 * The join of the CI fast checks (`Select test coverage`, `State boundaries`, `Typecheck`, `LedgerEnforcement`) on a PR head.
 * Documentation-only diffs (and docs/manifest runs where CI `Select test coverage` succeeded and skipped downstream code checks)
 * treat `SKIPPED` on `State boundaries` and `Typecheck` as passing.
 */
export function draftFastCheck(read: BoardPullRequestReadV1): BoardRequiredCheckV1 {
  const ciReports = (name: string): readonly BoardRollupContextV1[] => contextReports(read, name).filter(
    report => report.type === 'CheckRun' && (report.workflow === null || (report.workflow.name === 'CI' && report.workflow.event === 'pull_request')),
  );
  const docOnly = read.files !== null && documentationOnly(read.files);
  const selectionPassed = ciReports('Select test coverage').some(
    report => report.type === 'CheckRun' && report.status === 'COMPLETED' && report.completed_at !== null && report.conclusion === 'SUCCESS',
  );
  const statusOf = (name: string, report: BoardRollupContextV1): 'success' | 'failure' | 'pending' | 'missing' => {
    if (report.type === 'StatusContext') return 'failure';
    if (report.status !== 'COMPLETED' || report.completed_at === null) return 'pending';
    if (report.conclusion === 'SUCCESS') return 'success';
    if ((docOnly || selectionPassed) && DOC_SKIPPABLE_FAST_CHECKS.has(name) && report.conclusion === 'SKIPPED') return 'success';
    return 'failure';
  };
  const named = DRAFT_FAST_CHECK_NAMES.map(name => ({ name, reports: ciReports(name) }));
  return summarizeContextChecks(named, statusOf);
}

/** The newest acceptance record with a FAIL row for the head that no disposition resolves, by the test of `acceptance`. An unparsed record has no row. */
export function reviewFail(read: BoardPullRequestReadV1): { readonly url: string; readonly recorded_at: string } | null {
  const dispositions = protocolComments(read.comments, ACCEPTANCE_DISPOSITION_HEADER).flatMap(comment => parseAcceptanceDisposition(comment) ?? []);
  const failing = protocolComments(read.comments, ACCEPTANCE_RECORD_HEADER).filter(record => (parseAcceptanceRecord(record) ?? [])
    .some(row => row.subject_sha === read.head_sha && row.verdict === 'FAIL' && !resolvedFail(record, row, dispositions)));
  const newest = failing.reduce<BoardCommentV1 | null>((latest, record) => (latest === null || record.created_at >= latest.created_at ? record : latest), null);
  return newest === null ? null : Object.freeze({ url: newest.url, recorded_at: newest.created_at });
}

/** Live `repo-harness review start` seats on `page` for `subjectSha` whose marker has no `released` status. */
function releasedStartMarkerUrls(page: BoardCommentPageV1): ReadonlySet<string | null> {
  return new Set(protocolComments(page, REVIEW_START_STATUS_HEADER)
    .filter(comment => parseClaimStatus(comment)?.status.startsWith('released') === true)
    .map(claimStatusTarget));
}

export function liveReviewStartSeats(page: BoardCommentPageV1, subjectSha: string): ReadonlySet<'gatekeeper' | 'reviewer'> {
  const released = releasedStartMarkerUrls(page);
  const seats = new Set<'gatekeeper' | 'reviewer'>();
  for (const comment of protocolComments(page, REVIEW_START_HEADER)) {
    if (released.has(comment.url) || field(comment.body, 'Subject') !== subjectSha) continue;
    const seat = field(comment.body, 'Seat');
    if (seat === 'gatekeeper' || seat === 'reviewer') seats.add(seat);
  }
  return seats;
}

/** Subjects bound by live (non-released) `repo-harness review start` markers carrying `Round: 3`. */
export function liveRound3StartSubjects(page: BoardCommentPageV1): ReadonlySet<string> {
  const released = releasedStartMarkerUrls(page);
  const subjects = new Set<string>();
  for (const comment of protocolComments(page, REVIEW_START_HEADER)) {
    if (released.has(comment.url) || field(comment.body, 'Round') !== '3') continue;
    const subject = field(comment.body, 'Subject');
    if (subject !== null && subject !== '') subjects.add(subject);
  }
  return subjects;
}

/**
 * Which review seat an acceptance row belongs to from GitHub comments alone:
 * 1) explicit `Seat: gatekeeper | reviewer` (or Role cell prefix) on the acceptance record,
 * 2) explicit `Seat: gatekeeper | reviewer` on the cited `acceptance claim`,
 * 3) an unambiguous single live `repo-harness review start` marker for `row.subject_sha`.
 * Otherwise null — never guesses a model family or misattributes an unestablished row to the other seat.
 */
export function acceptanceRowSeat(
  row: Pick<AcceptanceRowV1, 'seat' | 'claim' | 'subject_sha'>,
  page: BoardCommentPageV1,
): 'gatekeeper' | 'reviewer' | null {
  if (row.seat !== null) return row.seat;
  if (row.claim !== null) {
    const claim = protocolComments(page, ACCEPTANCE_CLAIM_HEADER).find(entry => commentId(entry.url) === row.claim);
    const claimSeat = claim === undefined ? null : field(claim.body, 'Seat');
    if (claimSeat === 'gatekeeper' || claimSeat === 'reviewer') return claimSeat;
  }
  const started = liveReviewStartSeats(page, row.subject_sha);
  if (started.size === 1) return [...started][0]!;
  return null;
}

/**
 * The verdict of the rows of the head that belong to the gatekeeper (`BoardPullRequestV1.gatekeeper_review`).
 * A `FAIL` row that does not belong to `reviewer` (explicit `gatekeeper` or unestablished `seat === null`) fails the relay unless a disposition resolves it.
 * A `PASS` row opens the relay only when `acceptanceRowSeat(row, read.comments) === 'gatekeeper'` and any named model has a known family (#3250).
 * With no row of the head, a carried `PASS` attributed to `gatekeeper` (`carriedPasses`) opens the relay, so a fix round starts only the seat that failed.
 */
export function gatekeeperReviewEvidence(
  read: Pick<BoardPullRequestReadV1, 'head_sha' | 'comments'>,
  carry: boolean | readonly AcceptanceRowV1[] = true,
): {
  readonly verdict: BoardGatekeeperReviewV1; readonly passFamilies: readonly string[];
} {
  if (read.comments.truncated) return { verdict: 'unknown', passFamilies: [] };
  const dispositions = protocolComments(read.comments, ACCEPTANCE_DISPOSITION_HEADER).flatMap(comment => parseAcceptanceDisposition(comment) ?? []);
  let passed = false;
  const passFamilies: string[] = [];
  for (const record of protocolComments(read.comments, ACCEPTANCE_RECORD_HEADER)) {
    const rows = parseAcceptanceRecord(record);
    if (rows === null) return { verdict: 'unknown', passFamilies: [] };
    for (const row of rows.filter(row => row.subject_sha === read.head_sha)) {
      const seat = acceptanceRowSeat(row, read.comments);
      if (seat === 'reviewer') continue;
      if (row.verdict === 'FAIL') {
        if (!resolvedFail(record, row, dispositions)) return { verdict: 'fail', passFamilies: [] };
        continue;
      }
      if (seat !== 'gatekeeper') continue;
      const family = row.model === null ? null : modelFamily(row.model);
      // A named model with no known family never opens the relay or supplies a model family (#3250).
      if (row.model !== null && family === null) continue;
      passed = true;
      if (family !== null) passFamilies.push(family);
    }
  }
  if (passed) return { verdict: 'pass', passFamilies };
  const carriedRows = Array.isArray(carry) ? carry : carry ? carriedPasses(read) : [];
  for (const row of carriedRows) {
    if (acceptanceRowSeat(row, read.comments) !== 'gatekeeper') continue;
    const family = row.model === null ? null : modelFamily(row.model);
    if (family !== null) passFamilies.push(family);
  }
  return { verdict: passFamilies.length === 0 ? 'none' : 'pass', passFamilies };
}

export function gatekeeperReview(read: BoardPullRequestReadV1, carry: boolean | readonly AcceptanceRowV1[] = true): BoardGatekeeperReviewV1 {
  return gatekeeperReviewEvidence(read, carry).verdict;
}

/** Only a known family differs from another family: an unknown family, such as a custom model id (#3250), is never the other family. */
const otherFamily = (family: string | null, than: string | null): boolean => family !== null && family !== than;

/** One carry hop between an earlier FAIL head (`from`) and a later head (`to`). */
export interface CarryHopV1 {
  readonly from: string;
  readonly to: string;
}

/** Observed changed files for one carry hop (`from...to`); `files` is null when compare failed, diverged, or truncated. */
export interface CarryHopDeltaFilesV1 {
  readonly from: string;
  readonly to: string;
  readonly files: readonly string[] | null;
}

export type FixDeltaInputV1 =
  | readonly string[]
  | readonly CarryHopDeltaFilesV1[]
  | null
  | undefined;

/** The PR-level carry inputs: a `touches:credentials` link and the repository I3 globs (null when the policy read failed). */
export interface CarryOptionsV1 {
  readonly touches_credentials?: boolean;
  readonly i3_paths?: readonly string[] | null;
  readonly differentFamilyOnly?: boolean;
}

/** Resolved Round-2 FAIL context driving a single-seat Round-3 focused fix check (`#3862`). */
export interface Round3FixCheckContextV1 {
  readonly source_sha: string;
  readonly target_sha: string;
  readonly fail_seat: 'gatekeeper' | 'reviewer' | null;
  readonly fail_family: string | null;
  readonly fail_rows: readonly AcceptanceRowV1[];
  readonly hop: CarryHopV1;
}

/**
 * Resolved Round-2 FAIL context driving a dual-seat Round-3 delta fix check on a dual-review head
 * (`I1/I2/I3`, `touches:credentials`, or dual Round-2 fail): carries zero earlier PASS rows and
 * requires both `gatekeeper` and `reviewer` to record fresh Round-3 PASS rows on `target_sha`.
 */
export interface Round3DualFixCheckContextV1 {
  readonly source_sha: string;
  readonly target_sha: string;
  readonly fail_rows: readonly AcceptanceRowV1[];
  readonly hop: CarryHopV1;
}

/** Resolved carry context of a PR head (`carriedPasses`, failing rows, and ordered fix hops). */
export interface CarriedPassContextV1 {
  readonly source_round: 1 | 2 | null;
  readonly target_round: 2 | 3 | null;
  readonly subject_sha: string | null;
  readonly rows: readonly AcceptanceRowV1[];
  readonly fail_rows: readonly AcceptanceRowV1[];
  readonly hops: readonly CarryHopV1[];
}

const NO_CARRY_CONTEXT: CarriedPassContextV1 = Object.freeze({
  source_round: null,
  target_round: null,
  subject_sha: null,
  rows: Object.freeze([]),
  fail_rows: Object.freeze([]),
  hops: Object.freeze([]),
});

function hasExternalRound3OrBeyondBinding(
  read: Pick<BoardPullRequestReadV1, 'head_sha' | 'comments'>,
  rows: readonly { readonly row: AcceptanceRowV1 }[],
): boolean {
  if (rows.some(item => item.row.round > 3 || (item.row.round === 3 && item.row.subject_sha !== read.head_sha))) {
    return true;
  }
  for (const claim of protocolComments(read.comments, ACCEPTANCE_CLAIM_HEADER)) {
    const round = Number(field(claim.body, 'Round'));
    if (!Number.isSafeInteger(round)) continue;
    if (round > 3) return true;
    if (round === 3 && field(claim.body, 'Subject') !== read.head_sha) return true;
  }
  for (const subject of liveRound3StartSubjects(read.comments)) {
    if (subject !== read.head_sha) return true;
  }
  return false;
}

function parseRound2BlockingFails(
  read: Pick<BoardPullRequestReadV1, 'head_sha' | 'comments'>,
): { readonly sha2: string; readonly fail_items: readonly { readonly record: BoardCommentV1; readonly row: AcceptanceRowV1 }[] } | null {
  if (read.comments.truncated) return null;
  const parsed: Array<{ readonly record: BoardCommentV1; readonly row: AcceptanceRowV1 }> = [];
  for (const record of protocolComments(read.comments, ACCEPTANCE_RECORD_HEADER)) {
    const recordRows = parseAcceptanceRecord(record);
    if (recordRows === null) return null;
    for (const row of recordRows) parsed.push({ record, row });
  }
  const claimedSet = new Set(claimedRows(read, parsed.map(item => item.row)));
  const rows = parsed.filter(item => claimedSet.has(item.row));
  if (hasExternalRound3OrBeyondBinding(read, rows)) return null;
  if (rows.some(item => item.row.round === 2 && item.row.subject_sha === read.head_sha)) return null;
  const dispositions = protocolComments(read.comments, ACCEPTANCE_DISPOSITION_HEADER).flatMap(comment => parseAcceptanceDisposition(comment) ?? []);
  const failItems2 = rows.filter(
    item => item.row.round === 2 && item.row.subject_sha !== read.head_sha && item.row.verdict === 'FAIL' && !resolvedFail(item.record, item.row, dispositions),
  );
  if (failItems2.length === 0) return null;
  const subjects2 = [...new Set(failItems2.map(item => item.row.subject_sha))];
  if (subjects2.length !== 1) return null;
  const sha2 = subjects2[0]!;
  const sha2FailItems = rows.filter(
    item => item.row.subject_sha === sha2 && item.row.verdict === 'FAIL' && !resolvedFail(item.record, item.row, dispositions),
  );
  return { sha2, fail_items: sha2FailItems };
}

/**
 * Dual-seat Round-2 blocking FAIL context eligible for a zero-carry dual Round-3 delta fix check
 * on a dual-review head (single or dual seat Round-2 FAIL on one prior `sha2 !== head_sha`).
 */
export function round3DualFixCheckContext(read: Pick<BoardPullRequestReadV1, 'head_sha' | 'comments'>): Round3DualFixCheckContextV1 | null {
  const found = parseRound2BlockingFails(read);
  if (found === null) return null;
  return Object.freeze({
    source_sha: found.sha2,
    target_sha: read.head_sha,
    fail_rows: Object.freeze(found.fail_items.map(item => item.row)),
    hop: Object.freeze({ from: found.sha2, to: read.head_sha }),
  });
}

/**
 * Single-seat Round-2 blocking FAIL context eligible for a Round-3 fix check (`#3862`), independent of whether
 * an earlier PASS row exists to carry. Returns null when comments are truncated, Round 2 covers head_sha, Round 3+ already
 * bound another SHA, or Round 2 fails on multiple SHAs / roles / unknown role.
 */
export function round3FixCheckContext(read: Pick<BoardPullRequestReadV1, 'head_sha' | 'comments'>): Round3FixCheckContextV1 | null {
  const found = parseRound2BlockingFails(read);
  if (found === null) return null;
  const { sha2, fail_items: sha2FailItems } = found;
  const failSeats = new Set<'gatekeeper' | 'reviewer'>();
  const failFamilies = new Set<string>();
  const roleKeys = new Set<string>();
  for (const item of sha2FailItems) {
    const seat = acceptanceRowSeat(item.row, read.comments);
    const rowFamily = item.row.model === null ? null : modelFamily(item.row.model);
    if (seat === null && rowFamily === null) return null;
    roleKeys.add(seat !== null ? `seat:${seat}` : `family:${rowFamily}`);
    if (seat !== null) failSeats.add(seat);
    if (rowFamily !== null) failFamilies.add(rowFamily);
  }
  if (roleKeys.size !== 1) return null;
  if (failSeats.size > 1 || (failSeats.size === 0 && failFamilies.size !== 1)) return null;
  return Object.freeze({
    source_sha: sha2,
    target_sha: read.head_sha,
    fail_seat: failSeats.size === 1 ? [...failSeats][0]! : null,
    fail_family: failFamilies.size === 1 ? [...failFamilies][0]! : null,
    fail_rows: Object.freeze(sha2FailItems.map(item => item.row)),
    hop: Object.freeze({ from: sha2, to: read.head_sha }),
  });
}

/**
 * The carried earlier-round PASS rows and failing context for the head (#3187, #3827, #3862): in a fix round only the seat that
 * returned FAIL reviews again. Matches reviewer roles by seat first (preserving carry across `--gatekeeper-light` model changes),
 * falling back to model family for legacy seatless records.
 */
export function carriedPassContext(read: Pick<BoardPullRequestReadV1, 'head_sha' | 'comments'>): CarriedPassContextV1 {
  if (read.comments.truncated) return NO_CARRY_CONTEXT;
  const parsed = protocolComments(read.comments, ACCEPTANCE_RECORD_HEADER).flatMap(record => (parseAcceptanceRecord(record) ?? []).map(row => ({ record, row })));
  const family = (row: AcceptanceRowV1): string | null => (row.model === null ? null : modelFamily(row.model));
  const sameReviewerRole = (left: AcceptanceRowV1, right: AcceptanceRowV1): boolean => {
    const leftSeat = acceptanceRowSeat(left, read.comments);
    const rightSeat = acceptanceRowSeat(right, read.comments);
    if (leftSeat !== null && rightSeat !== null) return leftSeat === rightSeat;
    const leftFamily = family(left);
    const rightFamily = family(right);
    return leftFamily !== null && leftFamily === rightFamily;
  };
  const claimedSet = new Set(claimedRows(read, parsed.map(item => item.row)));
  const rows = parsed.filter(item => claimedSet.has(item.row));
  const hasRoleOnSubject = (subjectSha: string, target: AcceptanceRowV1): boolean => rows.some(
    item => item.row.subject_sha === subjectSha && sameReviewerRole(item.row, target),
  );
  const hasAnsweredPass = (roundRows: typeof rows, pass: AcceptanceRowV1): boolean => pass.verdict === 'PASS'
    && family(pass) !== null
    && !roundRows.some(fail => fail.row.subject_sha === pass.subject_sha && fail.row.verdict === 'FAIL' && sameReviewerRole(fail.row, pass))
    && roundRows.some(fail => fail.row.subject_sha === pass.subject_sha && fail.row.verdict === 'FAIL' && !sameReviewerRole(fail.row, pass) && otherFamily(family(fail.row), family(pass)) && fail.row.claim !== pass.claim);
  const dispositions = protocolComments(read.comments, ACCEPTANCE_DISPOSITION_HEADER).flatMap(comment => parseAcceptanceDisposition(comment) ?? []);

  // Direct R2 -> R3: one round-2 subject (prior to head) with a PASS/FAIL pair from distinct claims/roles.
  const round2 = rows.filter(item => item.row.round === 2);
  const subjects2 = [...new Set(round2.filter(item => hasAnsweredPass(round2, item.row)).map(item => item.row.subject_sha))];
  if (subjects2.length === 1) {
    const sha2 = subjects2[0]!;
    if (sha2 !== read.head_sha && !round2.some(item => item.row.subject_sha === read.head_sha) && !hasExternalRound3OrBeyondBinding(read, rows)) {
      const failRows2 = round2.filter(item => item.row.subject_sha === sha2 && item.row.verdict === 'FAIL');
      const fixes3 = [...new Set(rows.filter(item => item.row.round === 3 && failRows2.some(fail => sameReviewerRole(item.row, fail.row))).map(item => item.row.subject_sha))];
      const fix3 = fixes3.length === 0 ? read.head_sha : fixes3.length === 1 ? fixes3[0] : null;
      const carried2 = fix3 === read.head_sha
        ? round2.filter(item => item.row.subject_sha === sha2 && hasAnsweredPass(round2, item.row) && !hasRoleOnSubject(read.head_sha, item.row)).map(item => item.row)
        : [];
      if (carried2.length > 0) {
        const failItems2 = failRows2.filter(item => !resolvedFail(item.record, item.row, dispositions));
        return Object.freeze({
          source_round: 2,
          target_round: 3,
          subject_sha: sha2,
          rows: Object.freeze(carried2),
          fail_rows: Object.freeze(failItems2.map(item => item.row)),
          hops: Object.freeze([Object.freeze({ from: sha2, to: read.head_sha })]),
        });
      }
    }
    return NO_CARRY_CONTEXT;
  }

  // Round-1 carry source: 1-hop R1 -> R2, or 2-hop R1 -> R2 -> R3 when round 2 only re-ran and failed the failing role.
  const round1 = rows.filter(item => item.row.round === 1);
  const subjects1 = [...new Set(round1.filter(item => hasAnsweredPass(round1, item.row)).map(item => item.row.subject_sha))];
  if (subjects1.length !== 1) return NO_CARRY_CONTEXT;
  const sha1 = subjects1[0]!;
  if (sha1 === read.head_sha) return NO_CARRY_CONTEXT;
  const r1FailRows = round1.filter(item => item.row.subject_sha === sha1 && item.row.verdict === 'FAIL');
  const failItems1 = r1FailRows.filter(item => !resolvedFail(item.record, item.row, dispositions));
  const r2Failing = round2.filter(item => r1FailRows.some(fail => sameReviewerRole(item.row, fail.row)));

  if (r2Failing.every(item => item.row.subject_sha === read.head_sha)) {
    const carried1 = round1.filter(item => item.row.subject_sha === sha1 && hasAnsweredPass(round1, item.row) && !hasRoleOnSubject(read.head_sha, item.row)).map(item => item.row);
    const laterRoleCapRow = rows.some(item =>
      item.row.round >= 3
      && (r1FailRows.some(fail => sameReviewerRole(item.row, fail.row)) || carried1.some(pass => sameReviewerRole(item.row, pass)))
      && item.row.subject_sha !== read.head_sha);
    const externalR3LiveStart = [...liveRound3StartSubjects(read.comments)].some(subject => subject !== read.head_sha);
    if (carried1.length === 0 || laterRoleCapRow || externalR3LiveStart) return NO_CARRY_CONTEXT;
    return Object.freeze({
      source_round: 1,
      target_round: 2,
      subject_sha: sha1,
      rows: Object.freeze(carried1),
      fail_rows: Object.freeze(failItems1.map(item => item.row)),
      hops: Object.freeze([Object.freeze({ from: sha1, to: read.head_sha })]),
    });
  }

  const r2Subjects = [...new Set(r2Failing.map(item => item.row.subject_sha))];
  if (r2Subjects.length !== 1) return NO_CARRY_CONTEXT;
  const sha2 = r2Subjects[0]!;
  if (sha2 === sha1 || sha2 === read.head_sha) return NO_CARRY_CONTEXT;
  if (hasExternalRound3OrBeyondBinding(read, rows)) return NO_CARRY_CONTEXT;
  // Multi-hop carry requires R2 on sha2 to re-run and fail only R1's failing role; both-seat FAIL or any R2 PASS blocks carry.
  const round2OnSha2 = round2.filter(item => item.row.subject_sha === sha2);
  if (round2OnSha2.some(item => !r1FailRows.some(fail => sameReviewerRole(item.row, fail.row)) || item.row.verdict !== 'FAIL')) {
    return NO_CARRY_CONTEXT;
  }
  const failItems2 = round2OnSha2.filter(item => item.row.verdict === 'FAIL' && !resolvedFail(item.record, item.row, dispositions));
  if (failItems2.length === 0) return NO_CARRY_CONTEXT;
  const fixes3 = [...new Set(rows.filter(item => item.row.round === 3 && failItems2.some(fail => sameReviewerRole(item.row, fail.row))).map(item => item.row.subject_sha))];
  const fix3 = fixes3.length === 0 ? read.head_sha : fixes3.length === 1 ? fixes3[0] : null;
  if (fix3 !== read.head_sha) return NO_CARRY_CONTEXT;
  const carriedMulti = round1.filter(
    item => item.row.subject_sha === sha1 && hasAnsweredPass(round1, item.row) && !hasRoleOnSubject(sha2, item.row) && !hasRoleOnSubject(read.head_sha, item.row),
  ).map(item => item.row);
  if (carriedMulti.length === 0) return NO_CARRY_CONTEXT;
  return Object.freeze({
    source_round: 1,
    target_round: 3,
    subject_sha: sha1,
    rows: Object.freeze(carriedMulti),
    fail_rows: Object.freeze(failItems2.map(item => item.row)),
    hops: Object.freeze([
      Object.freeze({ from: sha1, to: sha2 }),
      Object.freeze({ from: sha2, to: read.head_sha }),
    ]),
  });
}

/** Carried earlier-round PASS rows under the High rule (#3187). */
export function carriedPasses(read: Pick<BoardPullRequestReadV1, 'head_sha' | 'comments'>): readonly AcceptanceRowV1[] {
  return carriedPassContext(read).rows;
}

/**
 * The changed paths that take two reviews, one different-family (#3885): the I1 (credentials) and I2 (deletion) High-list signals,
 * the auto-pilot `high_security_uncertain` owner-park paths and the repository I3 globs.
 */
export function dualReviewPaths(paths: readonly string[], i3Paths: readonly string[]): readonly string[] {
  return [...new Set([
    ...pathInvariantHits(paths, i3Paths).map(hit => hit.path),
    ...matchedOwnerParkPaths(paths, AUTOPILOT_OWNER_PARK_PATHS.high_security_uncertain),
  ])];
}

function isHopDeltaList(value: FixDeltaInputV1): value is readonly CarryHopDeltaFilesV1[] {
  return Array.isArray(value) && value.length > 0 && typeof value[0] === 'object' && value[0] !== null;
}

function resolveHopDeltaFiles(hop: CarryHopV1, totalHops: number, fixDelta: FixDeltaInputV1): readonly string[] | null {
  if (fixDelta == null) return null;
  if (isHopDeltaList(fixDelta)) {
    const match = fixDelta.find(entry => entry.from === hop.from && entry.to === hop.to);
    return match?.files ?? null;
  }
  return totalHops === 1 ? (fixDelta as readonly string[]) : null;
}

/** A PASS carries over a hop only when its delta is observed and touches no I1/I2 or I3 path; an unknown delta or I3 list never carries. */
function hopCarries(hop: CarryHopV1, totalHops: number, fixDelta: FixDeltaInputV1, options: CarryOptionsV1): boolean {
  const deltaFiles = resolveHopDeltaFiles(hop, totalHops, fixDelta);
  const i3 = options.i3_paths === undefined ? [] : options.i3_paths;
  if (deltaFiles === null || i3 === null) return false;
  return dualReviewPaths(deltaFiles, i3).length === 0;
}

/**
 * True when the Round-2 FAIL -> Round-3 fix-check delta is observed and touches no I1/I2 or I3 path, and no linked issue
 * carries `touches:credentials`.
 */
export function isRound3FixCheckConfined(
  read: Pick<BoardPullRequestReadV1, 'head_sha' | 'comments'>,
  fixDelta: FixDeltaInputV1,
  options: CarryOptionsV1 = {},
): boolean {
  if (fixDelta == null || options.touches_credentials === true) return false;
  const ctx = round3FixCheckContext(read);
  if (ctx === null) return false;
  return hopCarries(ctx.hop, 1, fixDelta, options);
}

/**
 * True when a dual-review head can run a zero-carry dual-seat Round-3 delta fix check: a single prior
 * Round-2 head had at least one blocking FAIL and the Round-2 -> Round-3 hop delta is observed (non-null).
 * Both `gatekeeper` and `reviewer` must sign off on `head_sha` at Round 3; missing/unobserved deltas fail closed.
 */
export function isRound3DualFixCheckEligible(
  read: Pick<BoardPullRequestReadV1, 'head_sha' | 'comments'>,
  fixDelta: FixDeltaInputV1,
): boolean {
  if (fixDelta == null) return false;
  const ctx = round3DualFixCheckContext(read);
  if (ctx === null) return false;
  return resolveHopDeltaFiles(ctx.hop, 1, fixDelta) !== null;
}

/**
 * Carried earlier-round PASS rows when every hop delta is observed and touches no I1/I2 or I3 path, and no linked issue carries
 * `touches:credentials` (#3884): a fix round reruns only the seat that failed.
 */
export function confinedCarriedPasses(
  read: Pick<BoardPullRequestReadV1, 'head_sha' | 'comments'>,
  fixDelta: FixDeltaInputV1,
  options: CarryOptionsV1 = {},
): readonly AcceptanceRowV1[] {
  if (fixDelta == null || options.touches_credentials === true) return [];
  const ctx = carriedPassContext(read);
  if (ctx.hops.length === 0 || ctx.rows.length === 0) return [];
  for (const hop of ctx.hops) {
    if (!hopCarries(hop, ctx.hops.length, fixDelta, options)) return [];
  }
  return options.differentFamilyOnly === true ? ctx.rows.filter(row => row.different_family) : ctx.rows;
}

/** Carried earlier-round `different-family` PASS rows under the Medium rule. */
export function mediumCarriedPasses(
  read: Pick<BoardPullRequestReadV1, 'head_sha' | 'comments'>,
  fixDeltaFiles: FixDeltaInputV1,
  options: Omit<CarryOptionsV1, 'differentFamilyOnly'> = {},
): readonly AcceptanceRowV1[] {
  return confinedCarriedPasses(read, fixDeltaFiles, { ...options, differentFamilyOnly: true });
}

/** Carried PASS rows allowed by `rule`: `medium` carries `different-family` rows, `dual` carries every row. */
export function resolveCarriedPassesForRule(
  read: Pick<BoardPullRequestReadV1, 'head_sha' | 'comments'>,
  rule: ReviewRule,
  fixDeltaFiles?: FixDeltaInputV1,
  options: Omit<CarryOptionsV1, 'differentFamilyOnly'> = {},
): readonly AcceptanceRowV1[] {
  if (rule === 'medium') return mediumCarriedPasses(read, fixDeltaFiles, options);
  if (rule === 'dual') return confinedCarriedPasses(read, fixDeltaFiles, options);
  return [];
}

/** The newest acceptance record and current-head record presence of each review seat (`BoardPullRequestV1.review_records`). */
export function reviewRecords(read: BoardPullRequestReadV1): BoardReviewRecordsV1 {
  if (read.comments.truncated) return Object.freeze({ status: 'unknown', reason: 'comments_truncated' });
  const newest = { gatekeeper: '', reviewer: '' };
  const head = { gatekeeper: false, reviewer: false };
  for (const record of protocolComments(read.comments, ACCEPTANCE_RECORD_HEADER)) {
    const rows = parseAcceptanceRecord(record);
    if (rows === null) return Object.freeze({ status: 'unknown', reason: 'acceptance_record_unparsed' });
    for (const row of rows) {
      const seat = acceptanceRowSeat(row, read.comments);
      if (seat === null) continue;
      if (record.created_at > newest[seat]) newest[seat] = record.created_at;
      if (row.subject_sha === read.head_sha) head[seat] = true;
    }
  }
  return Object.freeze({ status: 'observed', gatekeeper: newest.gatekeeper || null, reviewer: newest.reviewer || null, head: Object.freeze(head) });
}

export function acceptance(
  read: BoardPullRequestReadV1,
  check: BoardRequiredCheckV1,
  closedTiers: readonly (BoardTier | null)[],
  rule: ReviewRule,
  verified = false,
  fixDeltaFiles?: FixDeltaInputV1,
  carryOptions: Omit<CarryOptionsV1, 'differentFamilyOnly'> = {},
): BoardAcceptanceV1 {
  // One round is one subject SHA, and a dual round has two reviews of it (`acceptor.md`, section 2): every record counts.
  const records = protocolComments(read.comments, ACCEPTANCE_RECORD_HEADER);
  const passes: BoardCommentV1[] = [];
  const head: AcceptanceRowV1[] = [];
  const dispositions = protocolComments(read.comments, ACCEPTANCE_DISPOSITION_HEADER).flatMap(comment => parseAcceptanceDisposition(comment) ?? []);
  let failed = false;
  for (const record of records) {
    const rows = parseAcceptanceRecord(record);
    if (rows === null) return { status: 'unknown', reason: 'acceptance_record_unparsed', evidence_url: record.url };
    const own = rows.filter(row => row.subject_sha === read.head_sha && !resolvedFail(record, row, dispositions));
    head.push(...own);
    if (own.some(row => row.verdict === 'FAIL')) failed = true;
    else if (own.length > 0) passes.push(record);
  }
  if (!failed && passes.length > 0) {
    // An older comment outside the read can hold a FAIL on the head.
    if (read.comments.truncated) return { status: 'unknown', reason: 'comments_truncated', evidence_url: null };
    const carried = resolveCarriedPassesForRule(read, rule, fixDeltaFiles, carryOptions);
    const claimedHead = claimedRows(read, head);
    if (rule !== 'none') {
      if (claimedHead.some(row => row.round > 3)) return { status: 'not_accepted' };
      if (claimedHead.some(row => row.round === 3)) {
        const r3HeadPasses = claimedHead.filter(row => row.round === 3 && row.verdict === 'PASS');
        const r3Seats = new Set(
          r3HeadPasses
            .map(row => acceptanceRowSeat(row, read.comments))
            .filter((seat): seat is 'gatekeeper' | 'reviewer' => seat !== null),
        );
        const dualR3MetOnHead = rule === 'dual'
          && isRound3DualFixCheckEligible(read, fixDeltaFiles)
          && r3Seats.has('gatekeeper')
          && r3Seats.has('reviewer')
          && highRuleMet(read, r3HeadPasses);
        if (!dualR3MetOnHead) {
          const r3 = round3FixCheckContext(read);
          if (r3 === null) return { status: 'not_accepted' };
          if (!isRound3FixCheckConfined(read, fixDeltaFiles, carryOptions)) {
            return { status: 'not_accepted' };
          }
          const matchingR3Pass = claimedHead.some((row) => {
            if (row.round !== 3 || row.verdict !== 'PASS') return false;
            if (r3.fail_seat !== null) return acceptanceRowSeat(row, read.comments) === r3.fail_seat;
            const rowFamily = row.model === null ? null : modelFamily(row.model);
            return r3.fail_family !== null && rowFamily === r3.fail_family;
          });
          if (!matchingR3Pass) return { status: 'not_accepted' };
          if (rule === 'dual' && carried.length === 0) {
            return { status: 'not_accepted' };
          }
        }
      }
    }
    const rows = [...head, ...carried];
    if (rule === 'none' || (rule === 'medium' ? mediumRuleMet(read, rows) : highRuleMet(read, rows))) {
      const newest = passes.reduce((latest, record) => (record.created_at >= latest.created_at ? record : latest));
      return { status: 'accepted', via: 'record', accepted_at: newest.created_at, evidence_url: newest.url };
    }
  }
  if (records.length === 0 && read.comments.truncated) return { status: 'unknown', reason: 'comments_truncated', evidence_url: null };
  // A Low pull request has no accept seat (`agentic-development-flow.md`, Review by risk).
  const skipAllowed = rule === 'verified_low' ? verified && !failed && !read.comments.truncated : rule === 'none';
  if (skipAllowed && check.status === 'success' && closedTiers.length > 0 && closedTiers.every(tier => tier === 'low')) {
    return { status: 'accepted', via: 'tier_low', accepted_at: check.completed_at, evidence_url: read.url };
  }
  return { status: 'not_accepted' };
}

export type ReviewRule = 'dual' | 'medium' | 'none' | 'verified_low';

/**
 * `dual`: two reviews of the head, one different-family, only when `dualReview` holds (#3885). Every other tier, the High tier and an
 * unknown tier included, takes the Medium rule: one different-family review. A Low tier takes no review seat: `none` outside auto-pilot,
 * `verified_low` under auto-pilot with the Low skip, and the Medium rule under auto-pilot without it.
 */
export function reviewRule(read: Pick<BoardPullRequestReadV1, 'state'>, tier: BoardTier | null, dual: boolean, autopilot?: AutopilotMergeGateV1): ReviewRule {
  if (read.state !== 'open') return 'none';
  if (dual) return 'dual';
  if (tier !== 'low') return 'medium';
  if (autopilot === undefined) return 'none';
  return autopilot.low_tier_skip ? 'verified_low' : 'medium';
}

/** The Low bound of a fix in added plus deleted lines outside `tests/` (`agentic-development-flow.md`, Review by risk). */
const LOW_FIX_MAX_LINES = 50;

/** Docs only (outside `docs/adr/`, which holds a Medium floor in `effectiveTier`), tests only and the projection pull request are Low at any size; every other change is a fix that the size bound applies to. */
function sizeExempt(read: BoardPullRequestReadV1, files: readonly string[]): boolean {
  return read.head_ref === PROJECTION_WRITER_DEFAULT_BRANCH || documentationOnly(files) || files.every(path => path.startsWith('tests/'));
}

/** The diff evidence of one open pull request that the tier reads beyond its path list. */
export interface BoardPullRequestTierEvidenceV1 {
  /** The source path of each renamed file; null when the PR files read failed. Read only while I3 globs exist. */
  readonly rename_sources: readonly string[] | null;
  /**
   * The modified workflow files whose diff the board read at both commits and proved on the workflow edit allowlist
   * (`workflowEditAllowed`). A failed or incomplete read proves no file, so its `.github/**` hit stays.
   */
  readonly cleared_paths: readonly string[];
  /**
   * Files touched between a candidate round-1 carry subject and `read.head_sha`, when a single-hop carry candidate exists;
   * null when compare failed, diverged, or truncated, and undefined when the PR has no single-hop carry candidate.
   */
  readonly fix_delta_files?: readonly string[] | null;
  /** Ordered per-hop changed files for carry chains (R1->R2, direct R2->R3, or multi-hop R1->R2->R3). */
  readonly fix_delta_hops?: readonly CarryHopDeltaFilesV1[];
}

/** The review evidence of a board read: the I3 globs of the default-branch policy and the diff evidence of each open pull request. */
export interface BoardReviewEvidenceV1 {
  /** `review.i3_paths`; null when the policy read or the value failed. */
  readonly i3_paths: readonly string[] | null;
  readonly pull_requests: ReadonlyMap<number, BoardPullRequestTierEvidenceV1>;
}

/** A closed pull request takes no review, so the board reads no diff evidence for it and its path list alone sets its tier. */
const NO_DIFF_EVIDENCE: BoardPullRequestTierEvidenceV1 = { rename_sources: [], cleared_paths: [] };

/** The paths of a pull request that the workflow edit allowlist cleared; the tier and R3 read the same list. */
export function clearedHazardPaths(read: BoardPullRequestReadV1, evidence: BoardReviewEvidenceV1): readonly string[] {
  return (read.state === 'open' ? evidence.pull_requests.get(read.number) : NO_DIFF_EVIDENCE)?.cleared_paths ?? [];
}

/** Every changed path and renamed source of a pull request, or null when incomplete evidence can hide a path hit. */
function observedPaths(read: BoardPullRequestReadV1, evidence: BoardReviewEvidenceV1): { readonly paths: readonly string[]; readonly i3: readonly string[]; readonly diff: BoardPullRequestTierEvidenceV1 } | null {
  const diff = read.state === 'open' ? evidence.pull_requests.get(read.number) : NO_DIFF_EVIDENCE;
  const i3 = evidence.i3_paths;
  if (read.files === null || i3 === null || diff === undefined) return null;
  if (i3.length > 0 && diff.rename_sources === null) return null;
  const renamed = read.file_details?.flatMap(file => (file.previous_path === null ? [] : [file.previous_path])) ?? [];
  return { paths: [...new Set([...read.files, ...(diff.rename_sources ?? []), ...renamed])], i3, diff };
}

/**
 * The hop from the newest reviewed head before `read.head_sha` to the head: a review that ran on a protected path takes two reviews
 * of the fix head even when the fix removed the path from the net diff. Null when no earlier head has an acceptance record.
 */
export function reviewedFixHop(read: Pick<BoardPullRequestReadV1, 'head_sha' | 'comments'>): CarryHopV1 | null {
  let newest: { readonly at: string; readonly subject: string } | null = null;
  for (const record of protocolComments(read.comments, ACCEPTANCE_RECORD_HEADER)) {
    for (const row of parseAcceptanceRecord(record) ?? []) {
      if (row.subject_sha !== read.head_sha && (newest === null || record.created_at > newest.at)) newest = { at: record.created_at, subject: row.subject_sha };
    }
  }
  return newest === null ? null : { from: newest.subject, to: read.head_sha };
}

/**
 * True when the head takes two reviews, one different-family (#3885): a changed path, or the source of a renamed path, on an I1/I2
 * or I3 path (`dualReviewPaths`), an observed fix delta since the newest reviewed head (`reviewedFixHop`) on such a path, a linked
 * issue with `touches:credentials`, or incomplete evidence that can hide such a hit (an incomplete file list, an I3 list that the
 * board could not read, or no rename sources while I3 globs exist).
 */
export function dualReview(read: BoardPullRequestReadV1, evidence: BoardReviewEvidenceV1, touchesCredentials: boolean): boolean {
  const observed = observedPaths(read, evidence);
  if (observed === null || touchesCredentials || dualReviewPaths(observed.paths, observed.i3).length > 0) return true;
  const hop = read.state === 'open' ? reviewedFixHop(read) : null;
  const delta = hop === null ? null : resolveHopDeltaFiles(hop, 1, observed.diff.fix_delta_hops ?? observed.diff.fix_delta_files);
  return delta !== null && dualReviewPaths(delta, observed.i3).length > 0;
}

/**
 * An acceptance FAIL that no disposition resolved, an acceptance record that does not parse, or comments that the board did not
 * read in full: the open pull request keeps its review rule through the fix check and the round cap, so it is never Low.
 */
function blockingReview(read: BoardPullRequestReadV1): boolean {
  if (read.state !== 'open') return false;
  if (read.comments.truncated) return true;
  const dispositions = protocolComments(read.comments, ACCEPTANCE_DISPOSITION_HEADER).flatMap(comment => parseAcceptanceDisposition(comment) ?? []);
  return protocolComments(read.comments, ACCEPTANCE_RECORD_HEADER).some((record) => {
    const rows = parseAcceptanceRecord(record);
    return rows === null || rows.some(row => row.verdict === 'FAIL' && !resolvedFail(record, row, dispositions));
  });
}

/**
 * The one effective tier of a pull request. High, whatever the labels say: a changed path, or the source of a renamed path, on the
 * I1/I2 High-list signals, on a path-visible change hazard (`.github/**`, except a file that the workflow edit allowlist cleared) or
 * on an I3 glob, or incomplete evidence (`observedPaths`). A path under `docs/adr/` (`isArchitectureDecisionPath`), any other
 * High-list hit, an auto-pilot owner-park path, or a cleared workflow edit, sets at least Medium; R3 and R5 name the labels to fix.
 * Otherwise null unless every linked issue (the parent excluded) is on the board with a tier label. Then the diff sets the floor
 * and a `tier:high` label raises it (#3887): docs only (outside `docs/adr/`), tests only, the projection pull request, or a fix of
 * at most 50 changed lines outside `tests/` is Low; a fix of unknown size is Medium, and so is an open pull request with a blocking
 * review (`blockingReview`). The tier selects the Low skip; `dualReview` selects two reviews.
 */
export function effectiveTier(read: BoardPullRequestReadV1, closes: readonly number[], refs: readonly number[], parent: BoardParentReadV1, tiers: ReadonlyMap<number, BoardTier | null>, evidence: BoardReviewEvidenceV1): BoardTier | null {
  const observed = observedPaths(read, evidence);
  if (observed === null) return 'high';
  const { paths, i3, diff } = observed;
  if (pathHighTierHits(paths, i3, diff.cleared_paths).length > 0) return 'high';
  const linked = [...new Set([...closes, ...refs])].filter(number => number !== parent.parent.number);
  const known = linked.map(number => tiers.get(number) ?? null);
  if (linked.length === 0 || known.includes(null)) return null;
  if (known.includes('high')) return 'high';
  if (paths.some(isArchitectureDecisionPath) || pathHighHits(paths).length > 0 || diff.cleared_paths.length > 0 || matchedOwnerParkPaths(paths, [...AUTOPILOT_OWNER_PARK_PATHS.high_security_uncertain, ...AUTOPILOT_OWNER_PARK_PATHS.deployment_request]).length > 0) return 'medium';
  if (blockingReview(read)) return 'medium';
  return sizeExempt(read, paths) || (read.non_test_changed_lines !== null && read.non_test_changed_lines <= LOW_FIX_MAX_LINES) ? 'low' : 'medium';
}

/**
 * The second-review state of a pull request: a projection of the dual rule, not a second rule. `recorded`: a reviewer row
 * (`acceptanceRowSeat(row, read.comments) === 'reviewer'`) exists for the head, or carries to it (`carriedPasses`). `pending`: the dual rule is
 * not met for the head and no such row exists, so the reviewer seat supplies the missing review.
 */
export function secondReview(
  read: BoardPullRequestReadV1,
  rule: ReviewRule,
  fixDeltaFiles?: FixDeltaInputV1,
  carryOptions: Omit<CarryOptionsV1, 'differentFamilyOnly'> = {},
): BoardSecondReviewV1 {
  if (rule !== 'dual') return 'not_required';
  const head = protocolComments(read.comments, ACCEPTANCE_RECORD_HEADER).flatMap(record => parseAcceptanceRecord(record) ?? [])
    .filter(row => row.subject_sha === read.head_sha);
  head.push(...resolveCarriedPassesForRule(read, rule, fixDeltaFiles, carryOptions));
  if (head.some(row => acceptanceRowSeat(row, read.comments) === 'reviewer' && (row.model === null || modelFamily(row.model) !== null))) return 'recorded';
  return highRuleMet(read, head) ? 'not_required' : 'pending';
}

/**
 * The writer attribution of a pull request comes from the newest writer claims of the head branch on its linked issues.
 * An unclaimed issue in a bundle is ignored. The family is null when no claim names a known family, claims disagree,
 * a matching claim has no known family, or a linked issue is off the board.
 */
export function writerAttribution(read: BoardPullRequestReadV1, closes: readonly number[], refs: readonly number[], parent: BoardParentReadV1): {
  readonly writer_models: readonly string[];
  readonly writer_family: BoardWriterFamily | null;
} {
  const issues = new Map(parent.sub_issues.map(issue => [issue.number, issue]));
  const linked = [...new Set([...closes, ...refs])].filter(number => number !== parent.parent.number);
  const models = new Set<string>();
  const families = new Set<string | null>();
  for (const number of linked) {
    const issue = issues.get(number);
    if (issue === undefined) {
      families.add(null);
      continue;
    }
    const claims = protocolComments(issue.comments, CLAIM_HEADER).filter(claim => field(claim.body, 'Role') === 'writer' && field(claim.body, 'Branch') === read.head_ref);
    const claim = newestProtocolComment({ ...issue.comments, comments: claims }, CLAIM_HEADER);
    if (claim === null) continue;
    const model = field(claim.body, 'Model');
    if (model !== null) models.add(model);
    families.add(model === null ? null : modelFamily(model));
  }
  return {
    writer_models: Object.freeze([...models]),
    writer_family: families.size === 1 ? ([...families][0] ?? null) : null,
  };
}

export function tierOf(labels: readonly string[]): BoardTier | null {
  const tiers = [...new Set(labels.flatMap(label => (TIER_LABELS[label] ? [TIER_LABELS[label]] : [])))];
  if (tiers.length > 1) throw new BoardSourceError(`an issue carries more than one tier label: ${tiers.join(', ')}`);
  return tiers[0] ?? null;
}
