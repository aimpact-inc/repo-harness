import type { BotEvent } from '../../../assets/herdr/github-events/bot-event.mjs';
import { isRecord } from '../evidence/is-record';
import { sha256Hex } from '../evidence/sha256';
import { AdvisorSeatError, resolveAdvisorSeat } from './advisor-seat';
import { advisorTurnState } from './advisor-turn-state';
import {
  isAutopilotParkCategory,
  type AdvisorParentsAuthorityV1,
  type AutopilotQuotaAuthorityV1,
  type AutopilotStateV1,
  type AutopilotStatusDocumentV1,
  type AutopilotTickPlanV1,
  type AutopilotTickSkipReason,
} from './autopilot';
import type { BoardHostPortsV1, BoardSeatTerminalReadV1 } from './board';
import { CREDENTIALS_LABEL, ROUTE_LABEL_PREFIX } from './dispatch';
import { canonicalSubjectKey, parsePlanEntrySubject } from './plan-block';
import type { QuotaReport } from './quota';
import { tierOf } from './review-rules';
import type { SeatOverridesV1 } from './seat-overrides';
import { selectSeatRoute, type SeatAccountQuotas } from './seat-routing';
import { ROUTING_CLASSES, isWorkerSeat, type RoutingClass, type SeatId, type SeatsConfigV1 } from './seats-settings';
import {
  ADVISOR_PLAN_HEADER,
  DECISION_HEADER,
  issueClaim,
  type AdvisorPlanCommentFieldsV1,
  type BoardCommentPageV1,
  type BoardIssueDependencyV1,
  type BoardOpenIssueSummaryV1,
} from './source';

export type AdvisorStallSkipReason = 'advisor_busy' | 'advisor_status_unknown' | 'advisor_in_reset';

export const ADVISOR_STALL_SKIP_REASONS: ReadonlySet<AutopilotTickSkipReason> = new Set<AdvisorStallSkipReason>([
  'advisor_busy',
  'advisor_status_unknown',
  'advisor_in_reset',
]);

/** Fault or stall skip reasons that count toward doctor warnings (>= 2) and P1 escalation (4 in a row, #3829). */
export type AutopilotStallSkipReason = Exclude<AutopilotTickSkipReason, 'not_due' | 'autopilot_off' | 'board_unchanged'>;

export const AUTOPILOT_STALL_SKIP_REASONS: ReadonlySet<AutopilotTickSkipReason> = new Set<AutopilotStallSkipReason>([
  'board_unavailable',
  'quota_unavailable',
  'quota_unknown',
  'advisor_quota_exhausted',
  'hc_unavailable',
  'advisor_seat_absent',
  'advisor_seat_ambiguous',
  'advisor_busy',
  'advisor_status_unknown',
  'advisor_in_reset',
  'timer_lock_busy',
]);

/** Warn in `rh doctor` (`board-advisor-timer`) once this many consecutive logged cycles skip on a fault/stall reason (#3829). */
export const ADVISOR_STALL_THRESHOLD = 2;

/** Escalate one P1 `[rh-attention] P1 autopilot-stalled <reason>` once this many identical fault/stall skips occur in a row (#3829). */
export const AUTOPILOT_STALL_THRESHOLD = 4;

export interface AutopilotSkipStreakV1 {
  readonly reason: AutopilotStallSkipReason | null;
  readonly count: number;
  readonly alerted: boolean;
}

export const INITIAL_AUTOPILOT_SKIP_STREAK: AutopilotSkipStreakV1 = Object.freeze({
  reason: null,
  count: 0,
  alerted: false,
});

export interface BoardFingerprintCheckStateV1 {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export interface BoardFingerprintPullRequestV1 {
  readonly number: number;
  readonly head_sha: string;
  readonly is_draft?: boolean;
  readonly checks: readonly BoardFingerprintCheckStateV1[];
}

export interface BoardFingerprintIssueV1 {
  readonly number: number;
  readonly updated_at: string;
}

export interface BoardFingerprintPlanV1 {
  readonly parent: number;
  readonly plan_url: string | null;
}

export interface BoardFingerprintInputV1 {
  readonly issues: readonly BoardFingerprintIssueV1[];
  readonly pull_requests: readonly BoardFingerprintPullRequestV1[];
  readonly plans: readonly BoardFingerprintPlanV1[];
}

const lexCompare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Deterministic SHA-256 board fingerprint over open issue `updated_at`, open PR heads + check states,
 * and each open parent's latest plan comment URL (#3828). Order-independent across all arrays.
 */
export function computeBoardFingerprint(input: BoardFingerprintInputV1): string {
  const issues = [...input.issues]
    .sort((left, right) => left.number - right.number || lexCompare(left.updated_at, right.updated_at))
    .map(issue => [issue.number, issue.updated_at]);
  const pullRequests = [...input.pull_requests]
    .sort((left, right) => left.number - right.number || lexCompare(left.head_sha, right.head_sha))
    .map(pr => [
      pr.number,
      pr.head_sha,
      pr.is_draft === true,
      [...pr.checks]
        .sort((left, right) =>
          lexCompare(left.name, right.name)
          || lexCompare(left.status, right.status)
          || lexCompare(left.conclusion ?? '', right.conclusion ?? ''))
        .map(check => [check.name, check.status, check.conclusion]),
    ]);
  const plans = [...input.plans]
    .sort((left, right) => left.parent - right.parent || lexCompare(left.plan_url ?? '', right.plan_url ?? ''))
    .map(plan => [plan.parent, plan.plan_url]);
  return sha256Hex(JSON.stringify({ v: 1, issues, pull_requests: pullRequests, plans }));
}

export type AdvisorTimerWakeKind = 'advisor_ready' | 'worker_changed' | 'orchestrator_ready' | 'issue_changed' | 'missed';

const BOT_ISSUE_EVENT_KINDS = new Set(['issue.opened', 'issue.ci_repair', 'issue.edited', 'issue.labeled']);
const BOT_EVENT_ERROR_PREFIX = 'invalid bot event: ';
const GITHUB_ISSUE_URL_REPOSITORY_PATTERN = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/\d+(?:[?#].*)?$/i;
const SELF_ECHO_COMMENT_HEADERS = new Set<string>([ADVISOR_PLAN_HEADER, DECISION_HEADER]);
const SELF_ECHO_TIMESTAMP_WINDOW_MS = 2_000;
const EMPTY_ISSUE_DIFF = Object.freeze({ new_issues: Object.freeze([] as number[]), changed_issues: Object.freeze([] as number[]) });
const EMPTY_ENTRY_PATTERN = /^(?:none|n\/a|-)$/iu;

export type ValidatedBotEventEnvelopeV1 = BotEvent;

/**
 * Validate one `repo-harness.bot-event/v1` envelope by lazily delegating to the canonical
 * `assertBotEvent` validator (`assets/herdr/github-events/bot-event.mjs`) without eagerly
 * loading peer-runtime assets during core CLI startup.
 */
export async function validateBotEventEnvelope(value: unknown): Promise<
  | { readonly ok: true; readonly event: ValidatedBotEventEnvelopeV1 }
  | { readonly ok: false; readonly field: string }
> {
  if (!isRecord(value)) return { ok: false, field: 'envelope' };
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return { ok: false, field: 'envelope' };
  const { assertBotEvent } = await import('../../../assets/herdr/github-events/bot-event.mjs');
  try {
    return { ok: true, event: assertBotEvent(value) };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(BOT_EVENT_ERROR_PREFIX)) {
      return { ok: false, field: error.message.slice(BOT_EVENT_ERROR_PREFIX.length) };
    }
    throw error;
  }
}

export interface OpenIssueStampV1 {
  readonly created_at: string;
  readonly updated_at: string;
  readonly title?: string;
  readonly body_sha256?: string;
  readonly labels?: readonly string[];
  readonly sub_issues_total?: number;
  readonly sub_issues_completed?: number;
}

export interface DiffOpenIssuesOptions {
  readonly seen?: ReadonlyMap<number, OpenIssueStampV1>;
  readonly event_issue_refs?: ReadonlySet<number>;
}

function sameIssueLabels(left: readonly string[], right: readonly string[]): boolean {
  const normalize = (labels: readonly string[]) => [...new Set(labels)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const normalizedLeft = normalize(left);
  const normalizedRight = normalize(right);
  return normalizedLeft.length === normalizedRight.length
    && normalizedLeft.every((label, index) => label === normalizedRight[index]);
}

type StampedOpenIssueFields = Partial<Pick<BoardOpenIssueSummaryV1, 'title' | 'labels' | 'sub_issues'>> & {
  readonly body_sha256?: string;
};

function hasIssueStampContentChanged(
  issue: Pick<BoardOpenIssueSummaryV1, 'number'> & StampedOpenIssueFields,
  prior: OpenIssueStampV1,
): boolean {
  return (
    (prior.title !== undefined && issue.title !== undefined && issue.title !== prior.title)
    || (prior.body_sha256 !== undefined && issue.body_sha256 !== undefined && issue.body_sha256 !== prior.body_sha256)
    || (prior.labels !== undefined && issue.labels !== undefined && !sameIssueLabels(prior.labels, issue.labels))
    || (prior.sub_issues_total !== undefined && issue.sub_issues !== undefined && issue.sub_issues.total !== prior.sub_issues_total)
    || (prior.sub_issues_completed !== undefined && issue.sub_issues !== undefined && issue.sub_issues.completed !== prior.sub_issues_completed)
  );
}

/**
 * Partition open issues created or updated since the last delivered tick timestamp.
 * Uses an inclusive overlapping 1-second boundary (for GitHub's 1s timestamp truncation)
 * paired with per-issue stamp deduplication, content change checks (`title`, `body_sha256`,
 * `labels`, `sub_issues`), and live bot-event issue refs.
 */
export function diffOpenIssuesSinceTick(
  issues: readonly (Pick<BoardOpenIssueSummaryV1, 'number' | 'created_at' | 'updated_at'> & StampedOpenIssueFields)[],
  sinceMs: number | null,
  options?: DiffOpenIssuesOptions,
): { readonly new_issues: readonly number[]; readonly changed_issues: readonly number[] } {
  if (sinceMs === null || !Number.isFinite(sinceMs) || issues.length === 0) return EMPTY_ISSUE_DIFF;
  const overlapMs = Math.floor(sinceMs / 1_000) * 1_000 - 1_000;
  const created = new Set<number>();
  const changed = new Set<number>();
  for (const issue of issues) {
    const createdMs = Date.parse(issue.created_at);
    const updatedMs = Date.parse(issue.updated_at);
    const prior = options?.seen?.get(issue.number);
    const eventRef = options?.event_issue_refs?.has(issue.number) ?? false;
    if (prior === undefined) {
      if (Number.isFinite(createdMs) && createdMs >= overlapMs) {
        created.add(issue.number);
      } else if ((Number.isFinite(updatedMs) && updatedMs >= overlapMs) || eventRef) {
        changed.add(issue.number);
      }
    } else if (
      eventRef
      || issue.updated_at !== prior.updated_at
      || issue.created_at !== prior.created_at
      || hasIssueStampContentChanged(issue, prior)
    ) {
      changed.add(issue.number);
    }
  }
  const sortAsc = (set: ReadonlySet<number>) => Object.freeze([...set].sort((left, right) => left - right));
  return Object.freeze({ new_issues: sortAsc(created), changed_issues: sortAsc(changed) });
}

function hasAdvisorSeatTraceLine(body: string, expectedTerminal?: string | null): boolean {
  const expected = expectedTerminal?.trim() ?? '';
  for (const rawLine of body.replace(/\r\n/gu, '\n').split('\n')) {
    const match = /^Seat:\s+advisor\s+(\S+)\s*$/u.exec(rawLine.trim());
    if (match === null) continue;
    if (expected === '' || match[1] === expected) return true;
  }
  return false;
}

/**
 * True when an issue's timestamp bump since `since_ms` is purely explained by recent advisor-seat protocol self-posts
 * (`repo-harness advisor-plan` / `repo-harness decision` carrying a `Seat: advisor <terminal>` trace line) with unchanged
 * title, body digest, labels, and sub-issue counts and no external edits or non-advisor-seat comments since `since_ms`.
 */
export function isTimerSelfPostEcho(input: {
  readonly issue: Pick<BoardOpenIssueSummaryV1, 'number' | 'title' | 'updated_at' | 'sub_issues'> & StampedOpenIssueFields;
  readonly prior?: OpenIssueStampV1;
  readonly thread: BoardCommentPageV1;
  readonly since_ms: number | null;
  readonly advisor_terminal?: string | null;
}): boolean {
  if (input.since_ms === null || !Number.isFinite(input.since_ms)) return false;
  if (input.thread.truncated || input.thread.comments.length === 0) return false;
  if (input.prior !== undefined && hasIssueStampContentChanged(input.issue, input.prior)) {
    return false;
  }
  const updatedMs = Date.parse(input.issue.updated_at);
  if (!Number.isFinite(updatedMs)) return false;
  const overlapMs = Math.floor(input.since_ms / 1_000) * 1_000 - 1_000;
  const recentComments = input.thread.comments.filter((comment) => {
    const createdMs = Date.parse(comment.created_at);
    return Number.isFinite(createdMs) && createdMs >= overlapMs;
  });
  if (recentComments.length === 0) return false;
  let latestSelfMs = -Infinity;
  for (const comment of recentComments) {
    const header = comment.body.split(/\r?\n/u, 1)[0]?.trim() ?? '';
    if (!SELF_ECHO_COMMENT_HEADERS.has(header)) return false;
    if (!hasAdvisorSeatTraceLine(comment.body, input.advisor_terminal)) return false;
    const createdMs = Date.parse(comment.created_at);
    if (createdMs > latestSelfMs) latestSelfMs = createdMs;
  }
  return Math.abs(updatedMs - latestSelfMs) <= SELF_ECHO_TIMESTAMP_WINDOW_MS;
}

/**
 * Extract the positive issue number from one valid `repo-harness.bot-event/v1` GitHub issue event, or null when irrelevant.
 * Matches `event.repository` against the expected leaf name (`repo-harness`), and when `expectedRepository` carries `<owner>/<repo>`
 * and `data.url` is present, requires the GitHub issue URL to match `<owner>/<repo>` case-insensitively.
 */
export function extractBotIssueEventNumber(
  event: unknown,
  expectedRepository?: string,
): number | null {
  if (!isRecord(event)) return null;
  const expectedProtocol: ValidatedBotEventEnvelopeV1['protocol'] = 'repo-harness.bot-event/v1';
  if (event.protocol !== expectedProtocol || event.source !== 'github') return null;
  if (typeof event.kind !== 'string' || !BOT_ISSUE_EVENT_KINDS.has(event.kind)) return null;
  if (!isRecord(event.data) || !Number.isSafeInteger(event.data.number) || (event.data.number as number) < 1) return null;
  if (expectedRepository !== undefined) {
    const expected = expectedRepository.trim();
    if (expected === '') return null;
    const slashIndex = expected.indexOf('/');
    const expectedLeaf = slashIndex >= 0 ? expected.slice(slashIndex + 1) : expected;
    if (typeof event.repository !== 'string' || event.repository === '') return null;
    if (event.repository.toLowerCase() !== expectedLeaf.toLowerCase()) return null;
    if (slashIndex >= 0 && event.data.url !== undefined) {
      if (typeof event.data.url !== 'string') return null;
      const urlMatch = GITHUB_ISSUE_URL_REPOSITORY_PATTERN.exec(event.data.url);
      if (urlMatch === null || urlMatch[1]!.toLowerCase() !== expected.toLowerCase()) return null;
    }
  }
  return event.data.number as number;
}

/** Classify one `repo-harness.bot-event/v1` GitHub issue event into an advisor-timer wakeup trigger, or null when irrelevant. */
export function classifyBotIssueEvent(
  event: unknown,
  expectedRepository?: string,
): 'issue_changed' | null {
  return extractBotIssueEventNumber(event, expectedRepository) !== null ? 'issue_changed' : null;
}

export { parsePlanEntrySubject } from './plan-block';

export interface StandaloneIntakeCandidateV1 {
  readonly number: number;
  readonly open_local_blockers: readonly number[];
  readonly has_external_open_blocker: boolean;
}

export interface StandaloneEvaluatedCandidateV1 extends StandaloneIntakeCandidateV1 {
  readonly labels: readonly string[];
}

export interface StandaloneIntakeScanResultV1 {
  readonly candidates: readonly StandaloneEvaluatedCandidateV1[];
  readonly unavailable_issue_numbers: readonly number[];
}

const TEMP_MANIFEST_PATH_PATTERN = /(?:^|[\s"'`([,;:=])((?:\/|[A-Za-z]:[\\/])[^\s"'`()[\],;]*?\.json)(?=$|[\s"'`)\],;.:])/gu;

function normalizeTempPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (trimmed === '' || trimmed.includes('<') || trimmed.includes('>') || /^\/\//u.test(trimmed)) {
    return null;
  }
  const posixMatch = /^\/(.*)$/u.exec(trimmed);
  const winMatch = /^([A-Za-z]):([\\/].*)$/u.exec(trimmed);
  let prefix = '';
  let rest = '';
  if (posixMatch !== null) {
    prefix = '/';
    rest = posixMatch[1]!;
  } else if (winMatch !== null) {
    prefix = `${winMatch[1]!.toUpperCase()}:/`;
    rest = winMatch[2]!;
  } else {
    return null;
  }
  const resolved: string[] = [];
  for (const segment of rest.split(/[\\/]/u)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return null;
    resolved.push(segment);
  }
  if (resolved.length === 0) return null;
  return `${prefix}${resolved.join('/')}`;
}

/**
 * Extract absolute `.json` triage manifest paths from `advisor-plan` `summary` and `bundle_audit` fields,
 * ignoring `<...>` placeholders, rejecting `..` traversal, and restricting strictly to normalized `tempRoots`.
 */
export function extractTriageManifestPaths(
  fields: Pick<AdvisorPlanCommentFieldsV1, 'summary' | 'bundle_audit'>,
  tempRoots: readonly string[],
): readonly string[] {
  const normalizedRoots = [...new Set(
    tempRoots
      .map(root => normalizeTempPath(root))
      .filter((root): root is string => root !== null),
  )];
  if (normalizedRoots.length === 0) return Object.freeze([]);
  const found: string[] = [];
  const seen = new Set<string>();
  for (const text of [fields.summary, fields.bundle_audit]) {
    TEMP_MANIFEST_PATH_PATTERN.lastIndex = 0;
    for (const match of text.matchAll(TEMP_MANIFEST_PATH_PATTERN)) {
      const normalized = normalizeTempPath(match[1]!);
      if (normalized === null) continue;
      const inTempRoot = normalizedRoots.some(root => normalized.startsWith(`${root}/`));
      if (!inTempRoot || seen.has(normalized)) continue;
      seen.add(normalized);
      found.push(normalized);
    }
  }
  return Object.freeze(found);
}

export interface StandaloneCandidateStructuralInput {
  readonly labels: readonly string[];
  readonly has_live_worker: boolean;
  readonly has_open_pr?: boolean;
  readonly parked?: boolean;
  readonly labels_truncated?: boolean;
  readonly blocked_by_truncated?: boolean;
  readonly timeline_truncated?: boolean;
}

export type StandaloneMetadataStatus = 'eligible' | 'ineligible' | 'unavailable';

function routeNamesOf(labels: readonly string[]): readonly string[] {
  return labels
    .filter(label => label.startsWith(ROUTE_LABEL_PREFIX))
    .map(label => label.slice(ROUTE_LABEL_PREFIX.length));
}

function hasStructuralHardDisqualifier(input: StandaloneCandidateStructuralInput): boolean {
  if (input.has_live_worker || input.has_open_pr === true || input.parked === true) return true;
  if (input.labels.some(label => label === 'status:deferred' || label === CREDENTIALS_LABEL || isAutopilotParkCategory(label))) {
    return true;
  }
  try {
    tierOf(input.labels);
  } catch {
    return true;
  }
  const routeNames = routeNamesOf(input.labels);
  if (routeNames.length > 1) return true;
  if (routeNames.length === 1 && !ROUTING_CLASSES.some(candidate => candidate === routeNames[0])) {
    return true;
  }
  return false;
}

function isTruncatedStandalone(input: StandaloneCandidateStructuralInput): boolean {
  return input.labels_truncated === true || input.blocked_by_truncated === true || input.timeline_truncated === true;
}

/**
 * Quota- and blocker-independent structural intake classification for standalone issues (#3833):
 * observed disqualifiers fail as `'ineligible'` before truncation yields `'unavailable'`.
 */
export function classifyStandaloneCandidateStructural(input: StandaloneCandidateStructuralInput): StandaloneMetadataStatus {
  if (hasStructuralHardDisqualifier(input)) return 'ineligible';
  return isTruncatedStandalone(input) ? 'unavailable' : 'eligible';
}

/** Quota- and blocker-independent structural intake eligibility for standalone issues (tier, route label syntax, no hold/deferred/credentials/live-worker/open-PR/truncated edges). */
export function isStandaloneCandidateStructurallyEligible(input: StandaloneCandidateStructuralInput): boolean {
  return classifyStandaloneCandidateStructural(input) === 'eligible';
}

/** True when at least one eligible seat route has available quota for a standalone candidate's route label(s). */
export function hasAvailableStandaloneSeatRoute(
  labels: readonly string[],
  seats: SeatsConfigV1,
  quota: SeatAccountQuotas,
  overrides?: SeatOverridesV1,
): boolean {
  const routeNames = routeNamesOf(labels);
  if (routeNames.length > 1) return false;
  if (routeNames.length === 1) {
    const kind = ROUTING_CLASSES.find(candidate => candidate === routeNames[0]);
    if (kind === undefined) return false;
    return selectSeatRoute(kind, seats, quota, undefined, undefined, overrides).id !== null;
  }
  return ROUTING_CLASSES.some(kind => selectSeatRoute(kind, seats, quota, undefined, undefined, overrides).id !== null);
}

/** Derive immediately dispatchable unblocked standalone singletons under current quota from structural candidates. */
export function filterReadyStandaloneCandidates(
  candidates: readonly StandaloneEvaluatedCandidateV1[],
  seats: SeatsConfigV1,
  quota: SeatAccountQuotas,
  overrides?: SeatOverridesV1,
): readonly number[] {
  return candidates
    .filter(candidate =>
      candidate.open_local_blockers.length === 0
      && !candidate.has_external_open_blocker
      && hasAvailableStandaloneSeatRoute(candidate.labels, seats, quota, overrides))
    .map(candidate => candidate.number)
    .sort((left, right) => left - right);
}

export interface StandaloneCandidateMetadataInput extends StandaloneCandidateStructuralInput {
  readonly blocked_by: readonly BoardIssueDependencyV1[];
  readonly seats: SeatsConfigV1;
  readonly quota: SeatAccountQuotas;
  readonly overrides?: SeatOverridesV1;
}

/**
 * Classify standalone issue metadata against observed disqualifiers (structural, observed open blocker,
 * or exhausted known route) before classifying remaining truncated edges as `'unavailable'`.
 */
export function classifyStandaloneCandidateMetadata(input: StandaloneCandidateMetadataInput): StandaloneMetadataStatus {
  if (hasStructuralHardDisqualifier(input)) return 'ineligible';
  if (input.blocked_by.some(blocker => blocker.state === 'open')) return 'ineligible';
  const routeNames = routeNamesOf(input.labels);
  if ((input.labels_truncated !== true || routeNames.length === 1)
    && !hasAvailableStandaloneSeatRoute(input.labels, input.seats, input.quota, input.overrides)) {
    return 'ineligible';
  }
  return isTruncatedStandalone(input) ? 'unavailable' : 'eligible';
}

/** True when standalone issue metadata passes structural, unblocked, and quota-route eligibility checks before per-candidate thread reads. */
export function isStandaloneMetadataEligible(input: StandaloneCandidateMetadataInput): boolean {
  return classifyStandaloneCandidateMetadata(input) === 'eligible';
}

export interface StandaloneIssueReadinessInput extends StandaloneCandidateMetadataInput {
  readonly number: number;
  readonly comments: BoardCommentPageV1;
  readonly has_open_pr: boolean;
  readonly parked: boolean;
}

/** True when a non-I1/I2/deployment non-parent standalone issue has no blocker, claim, open PR, park, hold, deferred label, truncated edge, or exhausted route. */
export function isStandaloneIssueReadyAfterIntake(input: StandaloneIssueReadinessInput): boolean {
  if (!isStandaloneMetadataEligible(input)) return false;
  return issueClaim(input.comments, input.number).status === 'none';
}

/** Priority of an `[rh-notice] advisor-plan` notice in `orchestrator.md` §8.1 (`P1` with ready units and free observed slots, `P3` otherwise). */
export function classifyAdvisorPlanPriority(input: {
  readonly ready_to_dispatch: readonly string[] | number;
  readonly busy: number;
  readonly target: number;
  readonly capacity_observed?: boolean;
}): 'P1' | 'P3' {
  if (input.capacity_observed === false) return 'P3';
  const readyCount = typeof input.ready_to_dispatch === 'number'
    ? input.ready_to_dispatch
    : input.ready_to_dispatch.map(entry => entry.trim()).filter(entry => entry !== '' && !EMPTY_ENTRY_PATTERN.test(entry)).length;
  return readyCount > 0 && input.busy < input.target ? 'P1' : 'P3';
}

export interface AdvisorPlanValidationInput {
  readonly ready_to_dispatch: readonly string[];
  readonly blocked: readonly string[];
  readonly needs_owner?: readonly string[];
  readonly dispatchable_issues?: readonly number[];
  readonly dispatchable_count?: number;
  readonly open_issues?: readonly number[];
  readonly open_issue_numbers?: readonly number[];
  readonly parent_issue_numbers?: readonly number[];
  readonly parent_sub_issue_numbers?: readonly number[];
  readonly proposed_parent_sub_issue_numbers?: readonly number[];
  readonly unavailable_parent_sub_issue_numbers?: readonly number[];
  readonly approved_units?: readonly (readonly number[])[];
  readonly standalone_intake_candidates?: readonly StandaloneIntakeCandidateV1[];
  readonly unavailable_standalone_issue_numbers?: readonly number[];
  readonly capacity_observed?: boolean;
  readonly unavailable_scopes?: readonly string[];
  readonly busy: number;
  readonly target: number;
}

export type AdvisorPlanValidationResult =
  | {
    readonly ok: true;
    readonly priority: 'P1' | 'P3';
    readonly unavailable_scopes?: readonly string[];
  }
  | {
    readonly ok: false;
    readonly reason:
      | 'status_only_plan_forbidden'
      | 'missing_open_issue_reasons'
      | 'non_open_ready_issue'
      | 'parent_ready_issue'
      | 'unapproved_ready_unit'
      | 'non_dispatchable_standalone_issue';
    readonly detail: string;
    readonly missing_issues?: readonly number[];
    readonly non_open_issues?: readonly number[];
    readonly invalid_issues?: readonly number[];
    readonly unavailable_scopes?: readonly string[];
  };

/** Reject status-only, closed/parent, or unapproved Ready entries in advisor plans and require reasons for unused free observed capacity. */
export function validateAdvisorPlan(input: AdvisorPlanValidationInput): AdvisorPlanValidationResult {
  const clean = (entries: readonly string[]) => entries.map(entry => entry.trim()).filter(entry => entry !== '' && !EMPTY_ENTRY_PATTERN.test(entry));
  const unavailableScopes = input.unavailable_scopes === undefined
    ? []
    : [...new Set(input.unavailable_scopes.map(scope => scope.trim()).filter(Boolean))];
  const scopesExtra = unavailableScopes.length > 0 ? { unavailable_scopes: Object.freeze(unavailableScopes) } : {};
  const scopeNote = unavailableScopes.length > 0
    ? ` (degraded context; unavailable scopes: ${unavailableScopes.join(', ')})`
    : '';
  const fail = (
    reason:
      | 'status_only_plan_forbidden'
      | 'missing_open_issue_reasons'
      | 'non_open_ready_issue'
      | 'parent_ready_issue'
      | 'unapproved_ready_unit'
      | 'non_dispatchable_standalone_issue',
    detail: string,
    extra: {
      readonly missing_issues?: readonly number[];
      readonly non_open_issues?: readonly number[];
      readonly invalid_issues?: readonly number[];
    } = {},
  ): AdvisorPlanValidationResult => ({
    ok: false,
    reason,
    detail: `${detail}${scopeNote}`,
    ...extra,
    ...scopesExtra,
  });

  const ready = clean(input.ready_to_dispatch);
  const readyEntries = ready.map(parsePlanEntrySubject);
  if (readyEntries.some(entry => entry.subjects.length === 0)) {
    return fail('status_only_plan_forbidden', 'status-only plan is forbidden; every Ready to dispatch entry must name an explicit #N dispatch unit');
  }
  if (readyEntries.some(entry => new Set(entry.subjects).size !== entry.subjects.length)) {
    return fail('unapproved_ready_unit', 'Ready to dispatch entry repeats an issue number');
  }
  const openSet = input.open_issue_numbers !== undefined ? new Set(input.open_issue_numbers) : null;
  if (openSet !== null) {
    const nonOpen = [...new Set(readyEntries.flatMap(entry => entry.subjects).filter(num => !openSet.has(num)))]
      .sort((left, right) => left - right);
    if (nonOpen.length > 0) {
      return fail(
        'non_open_ready_issue',
        `Ready to dispatch references non-open or unknown issue(s): ${nonOpen.map(num => `#${num}`).join(', ')}`,
        { non_open_issues: Object.freeze(nonOpen) },
      );
    }
  }
  if (input.parent_issue_numbers !== undefined) {
    const parentSet = new Set(input.parent_issue_numbers);
    const parentRefs = [...new Set(readyEntries.flatMap(entry => entry.subjects).filter(num => parentSet.has(num)))]
      .sort((left, right) => left - right);
    if (parentRefs.length > 0) {
      return fail(
        'parent_ready_issue',
        `Ready to dispatch cannot dispatch open parent issue(s) directly: ${parentRefs.map(num => `#${num}`).join(', ')}`,
        { invalid_issues: Object.freeze(parentRefs) },
      );
    }
  }
  const checksParentUnits =
    input.approved_units !== undefined
    || input.parent_sub_issue_numbers !== undefined
    || input.proposed_parent_sub_issue_numbers !== undefined;
  const existingParentSubIssues = new Set<number>(input.parent_sub_issue_numbers ?? []);
  const unavailableParentSubIssues = new Set<number>(input.unavailable_parent_sub_issue_numbers ?? []);
  const allowedUnitKeys = new Set<string>();
  const unitScopedIssues = new Set<number>([
    ...existingParentSubIssues,
    ...(input.proposed_parent_sub_issue_numbers ?? []),
  ]);
  for (const unit of input.approved_units ?? []) {
    for (const member of unit) unitScopedIssues.add(member);
    const fullKey = canonicalSubjectKey(unit);
    if (fullKey !== '') allowedUnitKeys.add(fullKey);
    if (openSet !== null) {
      const openMembers = unit.filter(member => openSet.has(member));
      if (openMembers.length > 0) allowedUnitKeys.add(canonicalSubjectKey(openMembers));
    }
  }
  const standaloneIntakeByNumber = input.standalone_intake_candidates !== undefined
    ? new Map(input.standalone_intake_candidates.map(candidate => [candidate.number, candidate] as const))
    : null;
  const unavailableStandalone = new Set<number>(input.unavailable_standalone_issue_numbers ?? []);
  for (const entry of readyEntries) {
    if (checksParentUnits && entry.subjects.some(num => unitScopedIssues.has(num))) {
      if (!allowedUnitKeys.has(canonicalSubjectKey(entry.subjects))) {
        const sortedSubjects = [...entry.subjects].sort((left, right) => left - right);
        return fail(
          'unapproved_ready_unit',
          `Ready to dispatch unit ${sortedSubjects.map(num => `#${num}`).join(', ')} does not match an approved parent plan unit`,
          { invalid_issues: Object.freeze(sortedSubjects) },
        );
      }
    }
    if (standaloneIntakeByNumber !== null) {
      const unitMembers = new Set(entry.subjects);
      for (const num of entry.subjects) {
        if (existingParentSubIssues.has(num) || unavailableParentSubIssues.has(num)) {
          continue;
        }
        const candidate = standaloneIntakeByNumber.get(num);
        if (candidate === undefined) {
          if (unavailableStandalone.has(num)) continue;
          return fail(
            'non_dispatchable_standalone_issue',
            `Ready to dispatch standalone issue #${num} is not structurally eligible for intake/dispatch`,
            { invalid_issues: Object.freeze([num]) },
          );
        }
        if (candidate.has_external_open_blocker) {
          return fail(
            'non_dispatchable_standalone_issue',
            `Ready to dispatch standalone issue #${num} has an external open blocker`,
            { invalid_issues: Object.freeze([num]) },
          );
        }
        const outsideBlockers = candidate.open_local_blockers.filter(blocker => !unitMembers.has(blocker));
        if (outsideBlockers.length > 0) {
          return fail(
            'non_dispatchable_standalone_issue',
            `Ready to dispatch standalone issue #${num} is blocked outside unit by ${outsideBlockers.map(blocker => `#${blocker}`).join(', ')}`,
            { invalid_issues: Object.freeze([num]) },
          );
        }
      }
    }
  }
  const explanations = [...clean(input.blocked), ...clean(input.needs_owner ?? [])].map(parsePlanEntrySubject);
  const dispatchableCount = input.dispatchable_count ?? input.dispatchable_issues?.length ?? 0;
  if (dispatchableCount > 0 && ready.length === 0) {
    const allDispatchableExplained = input.dispatchable_issues !== undefined
      && input.dispatchable_issues.length > 0
      && input.dispatchable_issues.every(num => explanations.some(entry => entry.has_reason && entry.subjects.includes(num)));
    if (!allDispatchableExplained) {
      return fail(
        'status_only_plan_forbidden',
        'status-only plan is forbidden when dispatchable work exists; Ready to dispatch must carry an explicit dispatch order or explain every blocked/held unit',
      );
    }
  }
  const capacityObserved = input.capacity_observed !== false;
  const free = capacityObserved ? Math.max(0, input.target - input.busy) : 0;
  if (capacityObserved && free > 0 && ready.length === 0 && input.open_issues !== undefined && input.open_issues.length > 0) {
    const open = [...new Set(input.open_issues)].sort((left, right) => left - right);
    const missing = open.filter(issueNum =>
      !explanations.some(entry => entry.has_reason && entry.subjects.includes(issueNum)));
    if (missing.length > 0) {
      return fail(
        'missing_open_issue_reasons',
        `free worker slots (${free}) exist with empty Ready to dispatch; missing why-blocked reason for open issue(s): ${missing.map(num => `#${num}`).join(', ')}`,
        { missing_issues: Object.freeze(missing) },
      );
    }
  }
  return {
    ok: true,
    priority: classifyAdvisorPlanPriority({
      ready_to_dispatch: ready,
      busy: input.busy,
      target: input.target,
      capacity_observed: capacityObserved,
    }),
    ...scopesExtra,
  };
}

export function isAdvisorStallSkipReason(reason: string | null): reason is AdvisorStallSkipReason {
  return reason !== null && ADVISOR_STALL_SKIP_REASONS.has(reason as AutopilotTickSkipReason);
}

export function isAutopilotStallSkipReason(reason: string | null): reason is AutopilotStallSkipReason {
  return reason !== null && AUTOPILOT_STALL_SKIP_REASONS.has(reason as AutopilotTickSkipReason);
}

/**
 * Pure transition for consecutive auto-pilot skip tracking (#3829).
 * `not_due` preserves an active streak; quiet idle skips (`board_unchanged`, `autopilot_off`) reset it;
 * any fault/stall skip reason repeated `AUTOPILOT_STALL_THRESHOLD` (4) times in a row requests one P1 escalation.
 */
export function advanceAutopilotSkipStreak(
  current: AutopilotSkipStreakV1,
  reason: AutopilotTickSkipReason,
): { readonly streak: AutopilotSkipStreakV1; readonly should_escalate: boolean } {
  if (reason === 'not_due') {
    return { streak: current, should_escalate: false };
  }
  if (!isAutopilotStallSkipReason(reason)) {
    return { streak: INITIAL_AUTOPILOT_SKIP_STREAK, should_escalate: false };
  }
  const next: AutopilotSkipStreakV1 = current.reason === reason
    ? Object.freeze({ reason, count: current.count + 1, alerted: current.alerted })
    : Object.freeze({ reason, count: 1, alerted: false });
  return {
    streak: next,
    should_escalate: next.count >= AUTOPILOT_STALL_THRESHOLD && !next.alerted,
  };
}

/** Exactly one live orchestrator terminal for the repository, or null when absent or ambiguous. */
export function resolveLiveOrchestratorSeat(terminals: readonly BoardSeatTerminalReadV1[]): BoardSeatTerminalReadV1 | null {
  const orchestrators = terminals.filter(terminal => terminal.state === 'live' && terminal.labels.seat === 'orchestrator');
  return orchestrators.length === 1 ? orchestrators[0]! : null;
}

/** True when the terminal is a live orchestrator whose turn has ended (`idle` or `done`). */
export function isOrchestratorSettled(terminal: BoardSeatTerminalReadV1): boolean {
  return terminal.state === 'live' && terminal.labels.seat === 'orchestrator' && advisorTurnState(terminal.status) === 'over';
}

/** Zero-token wakeup pointer sent to a settled orchestrator when worker slots free up on an active parent with ready units or intaken standalone issues. */
export function formatCapacityReadyNotice(input: {
  readonly repository_id: number;
  readonly parent: number | null;
  readonly busy: number;
  readonly target: number;
  readonly ready_units?: number;
  readonly standalone_issues?: readonly number[];
}): string {
  const free = Math.max(0, input.target - input.busy);
  const readyUnits = input.ready_units ?? 0;
  const standalone = [...new Set(input.standalone_issues ?? [])].sort((left, right) => left - right);
  if (standalone.length === 0) {
    if (input.parent === null) {
      throw new Error('formatCapacityReadyNotice requires parent or standalone_issues');
    }
    return `[rh-notice] capacity-ready #${input.parent} repository=${input.repository_id} workers=${input.busy}/${input.target} free=${free} ready=${readyUnits}: run \`rh board dispatch --parent ${input.parent} --space <space>\`.`;
  }
  const standaloneRefs = standalone.map(issue => `#${issue}`).join(', ');
  if (input.parent !== null && readyUnits > 0) {
    return `[rh-notice] capacity-ready #${input.parent} repository=${input.repository_id} workers=${input.busy}/${input.target} free=${free} ready=${readyUnits} standalone=${standaloneRefs}: run \`rh board dispatch --parent ${input.parent} --space <space>\` (intake standalone ${standaloneRefs} into the workshop batch via orch-adv dual sign-off with \`rh board post decision\` + \`rh board triage-apply\`, without holding for the owner).`;
  }
  return `[rh-notice] capacity-ready standalone repository=${input.repository_id} workers=${input.busy}/${input.target} free=${free} ready=${standalone.length} standalone=${standaloneRefs}: intake into the workshop batch via orch-adv dual sign-off (\`rh board post decision\` + \`rh board triage-apply\`) and dispatch without holding for the owner.`;
}

/** P1 stall notice escalated to the live orchestrator after 4 consecutive skips of the same fault/stall reason (#3829). */
export function formatAutopilotStallNotice(input: {
  readonly repository_id: number;
  readonly consecutive_skips: number;
  readonly reason: AutopilotStallSkipReason;
  readonly terminal: string | null;
  readonly detail: string;
}): string {
  const seatSuffix = input.terminal === null ? '' : ` on advisor ${input.terminal}`;
  return `[rh-attention] P1 autopilot-stalled ${input.reason} repository=${input.repository_id}: ${input.consecutive_skips} consecutive skipped ticks${seatSuffix} — ${input.detail}`;
}

/** Classify one `hc events` terminal transition into an advisor-timer wakeup trigger, or null when irrelevant. */
export function classifyAdvisorTimerSeatEvent(
  seat: string | undefined,
  event: string,
  statusState: string | null,
): Exclude<AdvisorTimerWakeKind, 'missed' | 'issue_changed'> | null {
  if (seat === undefined || seat === '') return null;
  const settled = (event === 'turn' || event === 'status') && (statusState === 'done' || statusState === 'idle');
  if (seat === 'advisor') return settled ? 'advisor_ready' : null;
  if (seat === 'orchestrator') return settled ? 'orchestrator_ready' : null;
  if (isWorkerSeat(seat as SeatId)) {
    if (event === 'exited' || event === 'finished' || event === 'removed') return 'worker_changed';
    if (settled || (event === 'status' && statusState === 'finished')) return 'worker_changed';
  }
  return null;
}

export function checkQuotaReportAccounts(
  report: QuotaReport,
): { readonly reason: 'quota_unknown'; readonly detail: string } | null {
  if (report.accounts.length === 0) {
    return { reason: 'quota_unknown', detail: 'quota report has no accounts' };
  }
  // A failed native Antigravity probe does not make it a required account for advisor ticks.
  const readable = report.accounts.filter(account => account.source !== 'unavailable'
    && !(account.source === 'agy_usage' && account.state === 'unknown'));
  if (readable.length === 0) {
    return { reason: 'quota_unknown', detail: 'quota report has no readable accounts' };
  }
  const unknown = readable.filter(account => account.state === 'unknown');
  if (unknown.length > 0) {
    const summary = unknown
      .map(account => account.reason === null ? `${account.account}: unknown` : `${account.account}: ${account.reason}`)
      .join('; ');
    return { reason: 'quota_unknown', detail: `required quota unknown (${summary})` };
  }
  return null;
}

export function checkAutopilotTickDue(
  dueAtMs: number,
  now: Date,
  parents: AdvisorParentsAuthorityV1,
  quota: AutopilotQuotaAuthorityV1,
  checkQuota: (q: AutopilotQuotaAuthorityV1) => { readonly reason: 'quota_unavailable' | 'quota_unknown'; readonly detail: string } | null,
  advisorResetAt: string | null = null,
): AutopilotTickPlanV1 | null {
  const nowMs = now.getTime();
  if (nowMs < dueAtMs) {
    return {
      action: 'skip',
      reason: 'not_due',
      terminal: null,
      detail: `next advisor tick in ${Math.ceil((dueAtMs - nowMs) / 60_000)}m`,
      next_due_ms: dueAtMs - nowMs,
    };
  }
  if (parents.status === 'unavailable') {
    return { action: 'skip', reason: 'board_unavailable', terminal: null, detail: parents.reason, next_due_ms: null };
  }
  if (advisorResetAt !== null && quota.status === 'observed') {
    const resetMs = Date.parse(advisorResetAt);
    if (resetMs > nowMs) {
      return { action: 'skip', reason: 'advisor_quota_exhausted', terminal: null, detail: `advisor quota exhausted until ${advisorResetAt}`, next_due_ms: resetMs - nowMs };
    }
  }
  const quotaIssue = checkQuota(quota);
  if (quotaIssue !== null) {
    return { action: 'skip', reason: quotaIssue.reason, terminal: null, detail: quotaIssue.detail, next_due_ms: null };
  }
  return null;
}

export function planAdvisorSeatDelivery(
  input: {
    readonly state: AutopilotStateV1;
    readonly repository_id: number;
    readonly repository: string;
    readonly parents: readonly number[];
    readonly new_issues?: readonly number[];
    readonly changed_issues?: readonly number[];
    readonly now: Date;
    readonly terminals: ReturnType<BoardHostPortsV1['seatTerminals']>;
    readonly advisor_in_reset: boolean;
    readonly defer_ms: number;
    readonly cadence_ms: number | null;
  },
  formatMessage: (args: {
    readonly repository_id: number;
    readonly repository: string;
    readonly parents: readonly number[];
    readonly new_issues?: readonly number[];
    readonly changed_issues?: readonly number[];
    readonly now: Date;
    readonly state: AutopilotStateV1;
  }) => string,
): AutopilotTickPlanV1 {
  if (input.terminals.status === 'unavailable') {
    return { action: 'skip', reason: 'hc_unavailable', terminal: null, detail: `hc did not list seat terminals: ${input.terminals.reason}`, next_due_ms: input.defer_ms };
  }
  let advisor: BoardSeatTerminalReadV1;
  try {
    advisor = resolveAdvisorSeat(input.terminals.terminals);
  } catch (error) {
    if (error instanceof AdvisorSeatError && (error.code === 'advisor_seat_absent' || error.code === 'advisor_seat_ambiguous')) {
      return { action: 'skip', reason: error.code, terminal: null, detail: error.message, next_due_ms: input.defer_ms };
    }
    throw error;
  }
  if (input.advisor_in_reset) {
    return { action: 'skip', reason: 'advisor_in_reset', terminal: advisor.address, detail: `advisor ${advisor.address} has an open reset request`, next_due_ms: input.defer_ms };
  }
  const turn = advisorTurnState(advisor.status);
  if (turn === 'running') {
    return { action: 'skip', reason: 'advisor_busy', terminal: advisor.address, detail: `advisor ${advisor.address} is ${advisor.status ?? 'busy'}`, next_due_ms: input.defer_ms };
  }
  if (turn !== 'over') {
    return { action: 'skip', reason: 'advisor_status_unknown', terminal: advisor.address, detail: `advisor ${advisor.address} status is ${advisor.status ?? 'unreported'}`, next_due_ms: input.defer_ms };
  }
  return {
    action: 'send',
    terminal: advisor.address,
    text: formatMessage({
      repository_id: input.repository_id,
      repository: input.repository,
      parents: input.parents,
      ...(input.new_issues !== undefined && input.new_issues.length > 0 ? { new_issues: input.new_issues } : {}),
      ...(input.changed_issues !== undefined && input.changed_issues.length > 0 ? { changed_issues: input.changed_issues } : {}),
      now: input.now,
      state: input.state,
    }),
    next_due_ms: input.cadence_ms,
  };
}

export function formatAutopilotParkedLines(doc: AutopilotStatusDocumentV1): string[] {
  if (doc.parked_unavailable !== undefined) {
    return [`Parked (Needs Owner): unavailable (${doc.parked_unavailable})`];
  }
  if (doc.parked.length === 0) {
    return ['Parked (Needs Owner): none'];
  }
  return [
    `Parked (Needs Owner): ${doc.parked.length}`,
    ...doc.parked.map(item => `- ${item.kind} #${item.number} [${item.category}]: ${item.reason}`),
  ];
}
