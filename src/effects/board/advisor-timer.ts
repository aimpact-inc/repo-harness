import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import { devNull } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AdvisorTimerHostPortsV1 } from '../../core/board/attention-delivery';
import {
  ADVISOR_EARLY_TICK_INTERVAL_MS,
  AUTOPILOT_BUSY_RETRY_MS,
  AutopilotError,
  advisorTickCadenceMinutes,
  autopilotQuotaProblem,
  isAutopilotEnabled,
  lastAdvisorTickAtMs,
  nextAdvisorTickAtMs,
  planAdvisorTimerTick,
  type AdvisorParentsAuthorityV1,
  type AutopilotStateV1,
  type AutopilotTickSkipReason,
} from '../../core/board/autopilot';
import {
  ADVISOR_STALL_THRESHOLD,
  INITIAL_AUTOPILOT_SKIP_STREAK,
  advanceAutopilotSkipStreak,
  classifyAdvisorTimerSeatEvent,
  classifyStandaloneCandidateMetadata,
  classifyStandaloneCandidateStructural,
  diffOpenIssuesSinceTick,
  extractBotIssueEventNumber,
  filterReadyStandaloneCandidates,
  formatAutopilotStallNotice,
  formatCapacityReadyNotice,
  isAdvisorStallSkipReason,
  isAutopilotStallSkipReason,
  isOrchestratorSettled,
  isTimerSelfPostEcho,
  resolveLiveOrchestratorSeat,
  validateBotEventEnvelope,
  type AdvisorTimerWakeKind,
  type AutopilotSkipStreakV1,
  type OpenIssueStampV1,
  type StandaloneEvaluatedCandidateV1,
  type StandaloneIntakeScanResultV1,
} from '../../core/board/autopilot-tick-delivery';
import {
  computeBoardFingerprint,
  normalizeParentHoldDigest,
  normalizeParentPlanDigest,
  type BoardFingerprintInputV1,
  type BoardFingerprintPlanV1,
  type BoardFingerprintPullRequestV1,
} from '../../core/board/board-fingerprint';
import { bodyLinks, type BoardHostPortsV1, type BoardSeatTerminalReadV1 } from '../../core/board/board';
import { busyRepositoryWorkerCount, isBusyWorkerStatus } from '../../core/board/desk';
import { DispatchError, planDispatch } from '../../core/board/dispatch';
import { readMergeHold, readParkedItem } from '../../core/board/merge';
import { OWNER_DIGEST_TIMES_ENV_KEY, OwnerInboxError, parseDigestTimes } from '../../core/board/owner-inbox';
import type { BoardParentV1 } from '../../core/board/parents';
import { PLAN_COMMENT_HEADER } from '../../core/board/plan-block';
import type { SeatOverridesV1 } from '../../core/board/seat-overrides';
import { seatAccountQuotas, type SeatAccountQuotas } from '../../core/board/seat-routing';
import { isWorkerSeat, type SeatId, type SeatsConfigV1 } from '../../core/board/seats-settings';
import {
  BOARD_PAGE,
  BoardSourceError,
  decodeOpenPullRequestsFingerprintPage,
  decodeStandaloneCandidateDetail,
  decodeStandaloneOpenIssuesMetadataPage,
  issueClaim,
  newestProtocolComment,
  type BoardCommentPageV1,
  type BoardOpenIssueSummaryV1,
  type BoardStandaloneIssueMetadataV1,
} from '../../core/board/source';
import type { BoardParentsReadWithRepositoryV1 } from './parents';
import { isRecord } from '../../core/evidence/is-record';
import { sha256Hex } from '../../core/evidence/sha256';
import { appendLineDurably } from '../atomic-append';
import { resolveGitCommonDirectory } from '../git/common-directory';
import {
  acquireExclusiveDirectoryLock,
  ExclusiveLockContentionError,
  withExclusiveDirectoryLock,
  type ExclusiveDirectoryLockHandle,
} from '../locking/exclusive-directory-lock';
import { repoHarnessHome } from '../repo-harness-home';
import {
  HERDR_APP_LABEL,
  HerdrCoreError,
  RH_LABEL,
  attentionHostPorts,
  hcEvents,
  hcGet,
  type HcEventStream,
  type HcLabels,
  type HcStreamItem,
} from '../terminal/herdr-core';
import {
  checkAdvisorTimerSchedule,
  deliverAutopilotTick,
  readAutopilotQuotaAuthority,
  readAutopilotTickState,
  seatQuotaResetLookup,
  type AdvisorTimerTickResultV1,
  type AttentionQuotaPorts,
} from './attention-autopilot';
import { AttentionWatchError, startAttentionWatch } from './attention-watch';
import { sleepFor } from './attention-window';
import { readLastBoardDispatchAtIfGitRepo, type AutopilotStateReadV1 } from './autopilot-store';
import { BoardCollectError, readGhJson, readIssueComments, readParent, type GhCallResult } from './collect';
import { BLOCKED_BY, COMMENTS } from './collect-github';
import { readDefaultGitHubRepository } from './triage-apply';

/**
 * Resident per-repository advisor dispatch-plan timer (#3762, #3794, #3828, #3829). Runs in its own hc terminal with
 * `repo-harness.service=advisor-timer` and `repo-harness.repository=<id>`, wakes from live `hcEvents`
 * and issue events (with scheduled cadence ticks only while auto-pilot is on, skipping unchanged boards as
 * `board_unchanged`), emits zero-token `[rh-notice] capacity-ready` wakeups to settled orchestrator
 * (cancelling the early tick once a dispatch follows), reconciles `attention-watch` for active open parents,
 * escalates `[rh-attention] P1 autopilot-stalled <reason>` after 4 identical fault skips in a row,
 * and continues across transient board, quota or state read failures with bounded retries.
 */
export class AdvisorTimerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdvisorTimerError';
  }
}

export const ADVISOR_TIMER_START_COMMAND = 'rh board advisor-timer start';
export const ADVISOR_TIMER_LOCK_RELATIVE_PATH = 'repo-harness/advisor-timer.start.lock' as const;
/** Per-repository send lock held across state read, due check, async send and stamp write (distinct from start and state locks). */
export const ADVISOR_TIMER_SEND_LOCK_RELATIVE_PATH = 'repo-harness/advisor-timer.send.lock' as const;
/** Bounded local state recheck interval so `rh autopilot start` or a shorter cadence takes effect without a restart. */
export const AUTOPILOT_STATE_REFRESH_MS = 30_000;
/** Short timeout budget for `rh board advisor-timer start` (including detached SessionStart invocations). */
export const ADVISOR_TIMER_START_TIMEOUT_MS = 5_000;
/** Initial reconnect delay after an `hc events` stream closes or errors before falling back to interval polling. */
export const ADVISOR_TIMER_EVENT_RECONNECT_MS = 1_000;
/** Fallback poll interval for detecting created/updated open issues when no `repo-harness.bot-event/v1` issue worker arrives. */
export const ISSUE_CHANGE_POLL_MS = 15 * 60_000;
/** Shared git-common-dir NDJSON spool receiving live `repo-harness.bot-event/v1` issue events (#3833). */
export const ADVISOR_TIMER_EVENTS_RELATIVE_PATH = 'repo-harness/advisor-timer-events.ndjson' as const;
/** Lightweight backup stat interval (ms) alongside `fs.watch` in `createAdvisorTimerEventSpoolSubscriber`. */
export const ADVISOR_TIMER_EVENT_SPOOL_POLL_MS = 1_000;
const STANDALONE_OPEN_PAGE_SIZE = 50;

/** Stage 1 lightweight metadata query (no comments or PR bodies) so oversized threads never blow one page read. */
const OPEN_STANDALONE_METADATA_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issues(states: OPEN, first: ${STANDALONE_OPEN_PAGE_SIZE}, after: $after, orderBy: { field: CREATED_AT, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url state
        labels(first: ${BOARD_PAGE.labels}) { pageInfo { hasNextPage } nodes { name } }
        parent { number }
        subIssuesSummary { total }
        ${BLOCKED_BY}
      }
    }
  }
}`;

/** Stage 3 bounded per-candidate read: comments and cross-referenced open PR links for one surviving candidate issue. */
const STANDALONE_CANDIDATE_DETAIL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issue(number: $number) {
      number
      ${COMMENTS}
      timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], last: ${BOARD_PAGE.timeline}) {
        pageInfo { hasPreviousPage }
        nodes { ... on CrossReferencedEvent { source {
          __typename
          ... on PullRequest { state body repository { nameWithOwner } }
        } } }
      }
    }
  }
}`;

const CLI_ENTRY = fileURLToPath(new URL('../../cli/index.ts', import.meta.url));
const verifiedWatchHosts = new WeakSet<object>();

export type AdvisorTimerEventSubscriber = (labels: HcLabels, onItem: (item: HcStreamItem) => void) => HcEventStream;
export type AdvisorTimerIssueEventSubscription = { close(): void; readonly done?: Promise<void> };
export type AdvisorTimerIssueEventSubscriber = (
  repositoryId: number,
  onEvent: (event: unknown) => void,
) => AdvisorTimerIssueEventSubscription;

export interface AdvisorTimerTickWakeContext {
  readonly issue_changed?: boolean;
  readonly issue_refs?: readonly number[];
  readonly worker_changed?: boolean;
  readonly missed?: boolean;
}

export type AdvisorTimerBotEventIngestResult =
  | { readonly ok: true; readonly accepted: true; readonly issue: number; readonly kind: string }
  | { readonly ok: true; readonly accepted: false; readonly reason: 'ignored' };

export interface AdvisorTimerEventSpoolSubscriberOptions {
  readonly repo_root: string;
  readonly repository?: string;
  readonly poll_backup_ms?: number;
}

/** Per-repository event spool path under `<git-common-dir>/repo-harness/advisor-timer-events.ndjson`. */
export function advisorTimerEventsPath(repoRoot: string): string {
  try {
    return join(resolveGitCommonDirectory(repoRoot), ADVISOR_TIMER_EVENTS_RELATIVE_PATH);
  } catch (error) {
    throw new AdvisorTimerError(
      `cannot resolve git common directory for ${repoRoot}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function assertSafeSpoolFile(target: string): void {
  const dir = dirname(target);
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat !== undefined && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) {
    throw new AdvisorTimerError(`advisor-timer event spool directory is not a regular directory: ${dir}`);
  }
  const fileStat = lstatSync(target, { throwIfNoEntry: false });
  if (fileStat !== undefined && (!fileStat.isFile() || fileStat.isSymbolicLink())) {
    throw new AdvisorTimerError(`advisor-timer event spool path is not a regular file: ${target}`);
  }
}

/**
 * Validate and append one pushed `repo-harness.bot-event/v1` issue event onto the repository's
 * advisor-timer event spool (#3833). Malformed JSON or invalid envelopes fail closed; unrelated
 * event kinds or repositories return `{ ok: true, accepted: false, reason: 'ignored' }` without writing.
 */
export async function ingestAdvisorTimerBotEvent(input: {
  readonly repo_root: string;
  readonly payload: string | unknown;
  readonly repository?: string;
  readonly gh_bin?: string;
  readonly gh_runner?: (args: readonly string[]) => GhCallResult;
}): Promise<AdvisorTimerBotEventIngestResult> {
  let parsed: unknown;
  if (typeof input.payload === 'string') {
    try {
      parsed = JSON.parse(input.payload);
    } catch {
      throw new AdvisorTimerError('invalid advisor-timer event payload: malformed JSON');
    }
  } else {
    parsed = input.payload;
  }
  const checked = await validateBotEventEnvelope(parsed);
  if (!checked.ok) {
    throw new AdvisorTimerError(`invalid repo-harness.bot-event/v1 envelope: ${checked.field}`);
  }
  const expectedRepository = input.repository ?? readDefaultGitHubRepository({
    repo_root: input.repo_root,
    ...(input.gh_bin === undefined ? {} : { gh_bin: input.gh_bin }),
    ...(input.gh_runner === undefined ? {} : { gh_runner: input.gh_runner }),
  });
  if (expectedRepository === null) {
    throw new AdvisorTimerError('cannot resolve checkout GitHub repository (owner/repo) for advisor-timer event ingestion');
  }
  const issue = extractBotIssueEventNumber(checked.event, expectedRepository);
  if (issue === null) {
    return { ok: true, accepted: false, reason: 'ignored' };
  }
  const eventsPath = advisorTimerEventsPath(input.repo_root);
  assertSafeSpoolFile(eventsPath);
  mkdirSync(dirname(eventsPath), { recursive: true, mode: 0o700 });
  appendLineDurably(eventsPath, JSON.stringify(checked.event), 0o600);
  return { ok: true, accepted: true, issue, kind: checked.event.kind };
}

/**
 * Tail `<git-common-dir>/repo-harness/advisor-timer-events.ndjson` from its EOF byte offset
 * via `fs.watch` + lightweight backup stat so pushed GitHub issue events wake `advisor-timer --watch`
 * immediately without replaying pre-existing lines on restart (#3833).
 */
export function createAdvisorTimerEventSpoolSubscriber(
  options: AdvisorTimerEventSpoolSubscriberOptions,
): AdvisorTimerIssueEventSubscriber {
  const backupMs = Math.max(20, options.poll_backup_ms ?? ADVISOR_TIMER_EVENT_SPOOL_POLL_MS);

  return (_repositoryId, onEvent) => {
    const eventsPath = advisorTimerEventsPath(options.repo_root);
    const spoolDir = dirname(eventsPath);
    const eventFilename = basename(eventsPath);
    let closed = false;
    let offset = 0;
    let remainder = Buffer.alloc(0);
    let scanning = false;
    let pendingScan = false;
    let watcher: FSWatcher | null = null;
    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => {
      resolveDone = resolve;
    });

    assertSafeSpoolFile(eventsPath);
    mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
    const initialStat = lstatSync(eventsPath, { throwIfNoEntry: false });
    if (initialStat !== undefined && initialStat.isFile() && !initialStat.isSymbolicLink()) {
      offset = initialStat.size;
    }

    const scan = (): void => {
      if (closed) return;
      if (scanning) {
        pendingScan = true;
        return;
      }
      scanning = true;
      try {
        do {
          pendingScan = false;
          const stat = lstatSync(eventsPath, { throwIfNoEntry: false });
          if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
            offset = 0;
            remainder = Buffer.alloc(0);
            continue;
          }
          if (stat.size < offset) {
            offset = 0;
            remainder = Buffer.alloc(0);
          }
          if (stat.size === offset) continue;
          const bytesToRead = stat.size - offset;
          const buf = Buffer.allocUnsafe(bytesToRead);
          const fd = openSync(eventsPath, constants.O_RDONLY | constants.O_NOFOLLOW);
          let bytesRead = 0;
          try {
            while (bytesRead < bytesToRead) {
              const chunk = readSync(fd, buf, bytesRead, bytesToRead - bytesRead, offset + bytesRead);
              if (chunk === 0) break;
              bytesRead += chunk;
            }
          } finally {
            closeSync(fd);
          }
          if (bytesRead === 0) continue;
          offset += bytesRead;
          const combined = remainder.length > 0
            ? Buffer.concat([remainder, buf.subarray(0, bytesRead)])
            : buf.subarray(0, bytesRead);
          const lastNewline = combined.lastIndexOf(0x0a);
          if (lastNewline === -1) {
            remainder = Buffer.from(combined);
            continue;
          }
          const text = combined.subarray(0, lastNewline).toString('utf8');
          remainder = Buffer.from(combined.subarray(lastNewline + 1));
          for (const rawLine of text.split('\n')) {
            if (closed) break;
            const trimmed = rawLine.trim();
            if (trimmed === '') continue;
            let parsed: unknown;
            try {
              parsed = JSON.parse(trimmed);
            } catch {
              continue;
            }
            if (options.repository === undefined || extractBotIssueEventNumber(parsed, options.repository) !== null) {
              onEvent(parsed);
            }
          }
        } while (pendingScan && !closed);
      } catch {
        // Keep watching across transient file rotation or stat errors.
      } finally {
        scanning = false;
      }
    };

    try {
      watcher = watch(spoolDir, { persistent: false }, (_eventType, filename) => {
        if (closed) return;
        if (filename !== null && String(filename) !== eventFilename) return;
        scan();
      });
      watcher.on('error', () => {
        watcher?.close();
        watcher = null;
      });
    } catch {
      // Fallback interval scan covers filesystems where fs.watch is unavailable.
    }

    const backupTimer = setInterval(() => {
      scan();
    }, backupMs);
    backupTimer.unref?.();

    return {
      done,
      close() {
        if (closed) return;
        closed = true;
        clearInterval(backupTimer);
        watcher?.close();
        watcher = null;
        resolveDone();
      },
    };
  };
}

export interface ScanStandaloneIntakeCandidatesInput {
  readonly repo_root: string;
  readonly repository: string;
  readonly open_issues: readonly BoardOpenIssueSummaryV1[];
  readonly terminals: readonly BoardSeatTerminalReadV1[];
  readonly gh_runner?: (args: readonly string[]) => GhCallResult;
}

export interface ScanReadyStandaloneIssuesInput extends ScanStandaloneIntakeCandidatesInput {
  readonly seats: SeatsConfigV1;
  readonly quota: SeatAccountQuotas;
  readonly overrides?: SeatOverridesV1;
}

function scanStandaloneCandidatesInternal(
  input: ScanStandaloneIntakeCandidatesInput,
  readyFilter?: { readonly seats: SeatsConfigV1; readonly quota: SeatAccountQuotas; readonly overrides?: SeatOverridesV1 },
): StandaloneIntakeScanResultV1 {
  if (input.open_issues.length > 0 && input.open_issues.every(issue => issue.sub_issues.total > 0 || (typeof issue.parent_number === 'number' && issue.parent_number > 0))) {
    return Object.freeze({ candidates: Object.freeze([]), unavailable_issue_numbers: Object.freeze([]) });
  }
  const [owner, name] = input.repository.split('/') as [string, string];
  const candidates: BoardStandaloneIssueMetadataV1[] = [];
  const cursors = new Set<string>();
  let after: string | null = null;
  for (;;) {
    const response = readGhJson({ repo_root: input.repo_root, gh_runner: input.gh_runner }, [
      'api', 'graphql', '--hostname', 'github.com',
      '-f', `query=${OPEN_STANDALONE_METADATA_QUERY}`,
      '-f', `owner=${owner}`,
      '-f', `name=${name}`,
      ...(after === null ? [] : ['-f', `after=${after}`]),
    ]) as { data?: unknown; errors?: unknown } | null;
    if (response === null || typeof response !== 'object' || response.errors !== undefined) {
      throw new BoardSourceError('GitHub GraphQL returned errors for the standalone open issue metadata read');
    }
    const decoded = decodeStandaloneOpenIssuesMetadataPage(response.data, input.repository);
    candidates.push(...decoded.candidates);
    if (!decoded.has_next_page) break;
    if (decoded.end_cursor === null || cursors.has(decoded.end_cursor)) {
      throw new BoardSourceError('the standalone open issue cursor is empty or repeats');
    }
    cursors.add(decoded.end_cursor);
    after = decoded.end_cursor;
  }
  const liveIssues = new Set(input.terminals
    .filter(terminal => terminal.state === 'live' && terminal.labels.seat !== undefined && isWorkerSeat(terminal.labels.seat as SeatId))
    .map(terminal => terminal.labels.issue));
  const evaluated: StandaloneEvaluatedCandidateV1[] = [];
  const unavailableIssueNumbers = new Set<number>();
  for (const candidate of candidates) {
    if (candidate.state !== 'open') continue;
    const hasLiveWorker = liveIssues.has(String(candidate.number));
    const stage2Status = readyFilter === undefined
      ? classifyStandaloneCandidateStructural({
        labels: candidate.labels,
        has_live_worker: hasLiveWorker,
        labels_truncated: candidate.labels_truncated,
        blocked_by_truncated: candidate.blocked_by_truncated,
      })
      : classifyStandaloneCandidateMetadata({
        labels: candidate.labels,
        blocked_by: candidate.blocked_by,
        has_live_worker: hasLiveWorker,
        labels_truncated: candidate.labels_truncated,
        blocked_by_truncated: candidate.blocked_by_truncated,
        seats: readyFilter.seats,
        quota: readyFilter.quota,
        overrides: readyFilter.overrides,
      });
    if (stage2Status === 'unavailable') {
      unavailableIssueNumbers.add(candidate.number);
      continue;
    }
    if (stage2Status === 'ineligible') continue;
    try {
      const detailResponse = readGhJson({ repo_root: input.repo_root, gh_runner: input.gh_runner }, [
        'api', 'graphql', '--hostname', 'github.com',
        '-f', `query=${STANDALONE_CANDIDATE_DETAIL_QUERY}`,
        '-f', `owner=${owner}`,
        '-f', `name=${name}`,
        '-F', `number=${candidate.number}`,
      ]) as { data?: unknown; errors?: unknown } | null;
      if (detailResponse === null || typeof detailResponse !== 'object' || detailResponse.errors !== undefined) {
        throw new BoardSourceError(`GitHub GraphQL returned errors for standalone candidate #${candidate.number}`);
      }
      const detail = decodeStandaloneCandidateDetail(detailResponse.data, input.repository, candidate.number);
      if (detail.timeline_truncated) {
        unavailableIssueNumbers.add(candidate.number);
        continue;
      }
      const hasOpenPr = detail.open_pr_bodies.some((body) => {
        const { closes, refs } = bodyLinks(input.repository, body);
        return closes.includes(candidate.number) || refs.includes(candidate.number);
      });
      if (hasOpenPr) continue;
      const thread = detail.comments.truncated
        ? readIssueComments({ repo_root: input.repo_root, gh_runner: input.gh_runner }, input.repository, candidate.number)
        : detail.comments;
      const parked = readParkedItem('issue', candidate.number, thread) !== null
        || readMergeHold(thread, false).status !== 'none';
      if (parked || issueClaim(thread, candidate.number).status !== 'none') continue;
      const openLocalBlockers = [...new Set(
        candidate.blocked_by
          .filter(blocker => blocker.state === 'open' && blocker.repository === undefined)
          .map(blocker => blocker.number),
      )].sort((left, right) => left - right);
      const hasExternalOpenBlocker = candidate.blocked_by.some(
        blocker => blocker.state === 'open' && blocker.repository !== undefined,
      );
      evaluated.push(Object.freeze({
        number: candidate.number,
        labels: candidate.labels,
        open_local_blockers: Object.freeze(openLocalBlockers),
        has_external_open_blocker: hasExternalOpenBlocker,
      }));
    } catch (error) {
      if (error instanceof BoardCollectError || error instanceof BoardSourceError) {
        unavailableIssueNumbers.add(candidate.number);
        continue;
      }
      throw error;
    }
  }
  return Object.freeze({
    candidates: Object.freeze(evaluated.sort((left, right) => left.number - right.number)),
    unavailable_issue_numbers: Object.freeze([...unavailableIssueNumbers].sort((left, right) => left - right)),
  });
}

/**
 * Quota-independent structural intake scan for standalone (non-parent, non-sub-issue) issues (#3833).
 * Returns each candidate's open local blockers, external blocker bit, and per-candidate unavailable issue numbers
 * so `validateAdvisorPlan` permits intra-bundle dependencies and degrades unavailable candidates cleanly.
 */
export function scanStandaloneIntakeCandidates(input: ScanStandaloneIntakeCandidatesInput): StandaloneIntakeScanResultV1 {
  return scanStandaloneCandidatesInternal(input);
}

/**
 * Scan every page of open standalone (non-parent, non-sub-issue) issues in `repository`
 * and return sorted unblocked issue numbers with an available quota route (`#3833`).
 * Truncated edges or unreadable comments fail closed per candidate without hiding others.
 */
export function scanReadyStandaloneIssues(input: ScanReadyStandaloneIssuesInput): readonly number[] {
  return filterReadyStandaloneCandidates(
    scanStandaloneCandidatesInternal(input, { seats: input.seats, quota: input.quota, overrides: input.overrides }).candidates,
    input.seats,
    input.quota,
    input.overrides,
  );
}

export function advisorTimerLogPath(repositoryId: number, env: NodeJS.ProcessEnv = process.env): string {
  return join(repoHarnessHome(env), 'board', `advisor-timer-${repositoryId}.jsonl`);
}

export interface AdvisorTimerLogRecordV1 {
  readonly at: string;
  readonly repository_id: number;
  readonly outcome: 'sent' | 'skipped' | 'send_failed' | 'unknown' | 'error';
  readonly terminal: string | null;
  readonly reason: string | null;
  readonly detail: string | null;
}

export function appendAdvisorTimerLog(path: string, record: AdvisorTimerLogRecordV1): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export interface AdvisorTimerStallSummary {
  readonly consecutiveSkips: number;
  readonly reasons: readonly string[];
  readonly logPath: string;
}

export interface AdvisorTimerLatestSkipV1 {
  readonly reason: string;
  readonly at: string;
}

function readNonEmptyLogLines(logPath: string): readonly string[] | null {
  if (!existsSync(logPath)) return null;
  let content: string;
  try {
    content = readFileSync(logPath, 'utf8');
  } catch {
    return null;
  }
  const lines = content.split('\n').map(line => line.trim()).filter(Boolean);
  return lines.length === 0 ? null : lines;
}

function readLastAdvisorTimerLogRecord(logPath: string): Partial<AdvisorTimerLogRecordV1> | null {
  const lines = readNonEmptyLogLines(logPath);
  if (lines === null) return null;
  try {
    const parsed: unknown = JSON.parse(lines[lines.length - 1]!);
    return isRecord(parsed) ? parsed as Partial<AdvisorTimerLogRecordV1> : null;
  } catch {
    return null;
  }
}

function readAdvisorTimerLogLines(repositoryId: number, env: NodeJS.ProcessEnv = process.env): { readonly logPath: string; readonly lines: readonly string[] } | null {
  const logPath = advisorTimerLogPath(repositoryId, env);
  const lines = readNonEmptyLogLines(logPath);
  return lines === null ? null : { logPath, lines };
}

/**
 * Count trailing consecutive advisor-timer log skips caused by any fault/stall skip reason (#3829).
 * Quiet idle skips (`board_unchanged`, `autopilot_off`, `not_due`) and deliveries (`sent`) break the streak.
 */
export function checkAdvisorTimerLogStall(
  repositoryId: number,
  env: NodeJS.ProcessEnv = process.env,
): AdvisorTimerStallSummary | null {
  const read = readAdvisorTimerLogLines(repositoryId, env);
  if (read === null) return null;
  const reasons: string[] = [];
  for (let index = read.lines.length - 1; index >= 0; index -= 1) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.lines[index]!);
    } catch {
      break;
    }
    if (!isRecord(parsed)) break;
    const record = parsed as Partial<AdvisorTimerLogRecordV1>;
    if (record.outcome !== 'skipped' || typeof record.reason !== 'string' || !isAutopilotStallSkipReason(record.reason)) {
      break;
    }
    reasons.push(record.reason);
  }
  if (reasons.length < ADVISOR_STALL_THRESHOLD) return null;
  return {
    consecutiveSkips: reasons.length,
    reasons: reasons.reverse(),
    logPath: read.logPath,
  };
}

const DOCTOR_MAX_DISPLAYED_SKIP_REASONS = 5;

/** Format a live `board-advisor-timer` doctor warning with bounded skip-reason history (#3829). */
export function formatAdvisorTimerDoctorStallDetail(
  liveDetail: string,
  stall: AdvisorTimerStallSummary,
): string {
  const summary = stall.reasons.length <= DOCTOR_MAX_DISPLAYED_SKIP_REASONS
    ? stall.reasons.join(', ')
    : `${stall.reasons.slice(-DOCTOR_MAX_DISPLAYED_SKIP_REASONS).join(', ')}; +${stall.reasons.length - DOCTOR_MAX_DISPLAYED_SKIP_REASONS} earlier`;
  return `${liveDetail} Latest ${stall.consecutiveSkips} consecutive cycles skipped (${summary}); inspect advisor timer and seat status.`;
}

/** Read the most recent logged non-`not_due` skip reason and timestamp for `rh autopilot status` (#3829). */
export function readAdvisorTimerLogLatestSkip(
  repositoryId: number,
  env: NodeJS.ProcessEnv = process.env,
): AdvisorTimerLatestSkipV1 | null {
  const read = readAdvisorTimerLogLines(repositoryId, env);
  if (read === null) return null;
  for (let index = read.lines.length - 1; index >= 0; index -= 1) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.lines[index]!);
    } catch {
      break;
    }
    if (!isRecord(parsed)) break;
    const record = parsed as Partial<AdvisorTimerLogRecordV1>;
    if (
      record.outcome === 'skipped'
      && typeof record.reason === 'string'
      && record.reason !== ''
      && record.reason !== 'not_due'
      && typeof record.at === 'string'
    ) {
      return { reason: record.reason, at: record.at };
    }
  }
  return null;
}

const OPEN_PULL_REQUESTS_FINGERPRINT_PAGE_SIZE = 50;

/** Lightweight paginated GraphQL read of open PR head SHAs and head check states for the board fingerprint (#3828). */
export const OPEN_PULL_REQUESTS_FINGERPRINT_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequests(states: OPEN, first: ${OPEN_PULL_REQUESTS_FINGERPRINT_PAGE_SIZE}, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number isDraft headRefOid
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                contexts(first: ${BOARD_PAGE.checks}) {
                  pageInfo { hasNextPage }
                  nodes {
                    ... on CheckRun { name status conclusion }
                    ... on StatusContext { context state }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

export interface BoardFingerprintSnapshotV1 extends BoardFingerprintInputV1 {
  /** False when any PR check rollup or parent thread was truncated; never skip `board_unchanged` on an incomplete read. */
  readonly complete?: boolean;
}

/**
 * Collect the board fingerprint inputs from existing GitHub/board ports (#3828):
 * open issue `updated_at`, open PR heads + check states, and each open parent's latest `repo-harness plan` URL.
 */
export function readBoardFingerprintSnapshot(input: {
  readonly repo_root: string;
  readonly repository: string;
  readonly parents: readonly number[];
  readonly open_issues: readonly BoardOpenIssueSummaryV1[];
  readonly parent_details?: readonly BoardParentV1[];
  readonly gh_runner?: (args: readonly string[]) => GhCallResult;
  readonly readIssueThread?: (repository: string, issue: number) => BoardCommentPageV1;
}): BoardFingerprintSnapshotV1 {
  const [owner, name] = input.repository.split('/') as [string, string];
  const pullRequests: BoardFingerprintPullRequestV1[] = [];
  let complete = true;
  const cursors = new Set<string>();
  let after: string | null = null;
  for (;;) {
    const response = readGhJson({ repo_root: input.repo_root, gh_runner: input.gh_runner }, [
      'api', 'graphql', '--hostname', 'github.com',
      '-f', `query=${OPEN_PULL_REQUESTS_FINGERPRINT_QUERY}`,
      '-f', `owner=${owner}`,
      '-f', `name=${name}`,
      ...(after === null ? [] : ['-f', `after=${after}`]),
    ]) as { data?: unknown; errors?: unknown } | null;
    if (response === null || typeof response !== 'object' || response.errors !== undefined) {
      throw new BoardSourceError('GitHub GraphQL returned errors for the open pull requests fingerprint read');
    }
    const decoded = decodeOpenPullRequestsFingerprintPage(response.data, input.repository);
    for (const pr of decoded.pull_requests) {
      if (pr.checks_truncated) complete = false;
      pullRequests.push(Object.freeze({
        number: pr.number,
        head_sha: pr.head_sha,
        is_draft: pr.is_draft,
        checks: pr.checks,
      }));
    }
    if (!decoded.has_next_page) break;
    if (decoded.end_cursor === null || cursors.has(decoded.end_cursor)) {
      throw new BoardSourceError('the open pull requests fingerprint cursor is empty or repeats');
    }
    cursors.add(decoded.end_cursor);
    after = decoded.end_cursor;
  }
  const readThread = input.readIssueThread ?? ((repository: string, issue: number) =>
    readIssueComments({ repo_root: input.repo_root, gh_runner: input.gh_runner }, repository, issue));
  const plans: BoardFingerprintPlanV1[] = [];
  for (const parentNumber of [...new Set(input.parents)].sort((left, right) => left - right)) {
    const thread = readThread(input.repository, parentNumber);
    const latestPlan = newestProtocolComment(thread, PLAN_COMMENT_HEADER);
    const hold = readMergeHold(thread, true);
    if (thread.truncated || hold.status === 'unknown') complete = false;
    plans.push(Object.freeze({
      parent: parentNumber,
      plan_digest: normalizeParentPlanDigest(latestPlan?.body ?? null),
      hold_digest: normalizeParentHoldDigest(hold),
    }));
  }
  const issueSource = input.open_issues.length > 0
    ? input.open_issues
    : (input.parent_details ?? []);
  const issues = issueSource.map(issue => Object.freeze({ number: issue.number, updated_at: issue.updated_at }));
  return Object.freeze({
    issues: Object.freeze(issues),
    pull_requests: Object.freeze(pullRequests),
    plans: Object.freeze(plans),
    complete,
  });
}

export interface AdvisorTimerPortsV1 extends AttentionQuotaPorts {
  readonly readState: () => AutopilotStateReadV1;
  readonly recordTick: (now: Date) => AutopilotStateReadV1;
  readonly readParents: () => BoardParentsReadWithRepositoryV1;
  readonly seatTerminals: (repositoryId: string) => ReturnType<BoardHostPortsV1['seatTerminals']>;
  readonly isAdvisorInReset: (repositoryId: number, nowMs?: number) => boolean;
  /** Optional effect seam for tests; defaults in verified `--watch` hosts to `readBoardFingerprintSnapshot`. */
  readonly readBoardSnapshot?: (input: {
    readonly repository: string;
    readonly parents: readonly number[];
    readonly open_issues: readonly BoardOpenIssueSummaryV1[];
    readonly parent_details: readonly BoardParentV1[];
  }) => BoardFingerprintSnapshotV1 | Promise<BoardFingerprintSnapshotV1>;
  /** Optional effect seam for tests; defaults to reading `<git-common-dir>/repo-harness/last-dispatch.json`. */
  readonly readLastDispatchAt?: () => string | null;
  /** Optional effect seam for tests; defaults in verified `--watch` hosts to `readParent` + `planDispatch`. */
  readonly readReadyUnits?: (input: {
    readonly parent: number;
    readonly repository: string;
    readonly terminals: readonly BoardSeatTerminalReadV1[];
  }) => readonly (readonly number[])[] | Promise<readonly (readonly number[])[]>;
  /** Optional effect seam for tests; defaults in verified `--watch` hosts to checking open non-parent standalone issues ready for dispatch after intake. */
  readonly readReadyStandaloneIssues?: (input: {
    readonly repository: string;
    readonly open_issues: readonly BoardOpenIssueSummaryV1[];
    readonly terminals: readonly BoardSeatTerminalReadV1[];
  }) => readonly number[] | Promise<readonly number[]>;
  /** Optional effect seam for tests; defaults in verified `--watch` hosts to `hcGet(address).labels['herdr.space']`. */
  readonly readOrchestratorSpace?: (address: string) => string | null;
  /** Optional effect seam for tests; defaults in verified `--watch` hosts to `startAttentionWatch`. */
  readonly reconcileAttentionWatch?: (input: {
    readonly parent: number;
    readonly repository_id: number;
    readonly repo_root: string;
    readonly review_space: string;
  }) => { readonly address: string; readonly started: boolean };
  /** Optional effect seam for tests; defaults in verified `--watch` hosts to `readIssueComments`. */
  readonly readIssueThread?: (repository: string, issue: number) => BoardCommentPageV1;
}

type AdvisorTimerParentsAuthorityV1 =
  | {
      readonly status: 'observed';
      readonly repository_id: number;
      readonly repository: string;
      readonly parents: readonly number[];
      readonly parent_details: readonly BoardParentV1[];
      readonly open_issues: readonly BoardOpenIssueSummaryV1[];
    }
  | { readonly status: 'unavailable'; readonly reason: string };

function readAdvisorParentsAuthority(readParents: AdvisorTimerPortsV1['readParents']): AdvisorTimerParentsAuthorityV1 {
  try {
    const read = readParents();
    return {
      status: 'observed',
      repository_id: read.repository_id,
      repository: read.parents.repository,
      parents: read.parents.parents.map(parent => parent.number),
      parent_details: read.parents.parents,
      open_issues: read.open_issues ?? [],
    };
  } catch (error) {
    return { status: 'unavailable', reason: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  }
}

function activeOpenParents(
  parents: readonly BoardParentV1[],
  terminals: readonly BoardSeatTerminalReadV1[],
): readonly BoardParentV1[] {
  return parents.filter(parent =>
    parent.sub_issues.completed < parent.sub_issues.total
    || terminals.some(terminal => terminal.state === 'live' && terminal.labels.parent === String(parent.number)));
}

/**
 * Dynamic label-resolved per-repository advisor ticker (#3762, #3794). Holds the per-repository send lock
 * across the state read, due check, parents/quota reads, advisor send and stamp write so two timers
 * for one repository never double-send, and tracks `lastSentAtMs` in memory so a failed stamp write
 * after a confirmed send does not send again in the same interval.
 */
export function advisorTimerTicker(input: {
  readonly repository_id: number;
  readonly repo_root: string;
  readonly host: Pick<AdvisorTimerHostPortsV1, 'send'>;
  readonly ports: AdvisorTimerPortsV1;
}): (
  now: Date,
  wake?: AdvisorTimerWakeKind | null,
  wakeContext?: AdvisorTimerTickWakeContext,
) => Promise<AdvisorTimerTickResultV1> {
  let deferred: { readonly scheduleKey: string; readonly retryAtMs: number; readonly reason: string } | null = null;
  let lastSentAtMs: number | null = null;
  let lastDeliveredAdvisorTerminal: string | null = null;
  let scheduledBaseline: {
    readonly activated_at: string | null;
    readonly snapshot: BoardFingerprintInputV1;
    readonly fingerprint: string;
  } | null = null;
  let offBaseline: {
    readonly delivered: boolean;
    readonly snapshot: BoardFingerprintInputV1 | null;
    readonly fingerprint: string | null;
  } | null = null;
  let lastIssuePollAtMs: number | null = null;
  let offIssuePollAnchorMs: number | null = null;
  let pendingIssueChange = false;
  let offIssueChangeFromPoll = false;
  let pendingSeatWake: 'worker_changed' | null = null;
  const deliveredIssueStamps = new Map<number, OpenIssueStampV1>();
  const pendingEventIssueRefs = new Set<number>();
  let previousBusy: number | null = null;
  let lastObservedOffBusyWorkers: ReadonlySet<string> | null = null;
  let earlyTickAtMs: number | null = null;
  let pendingCapacityPulse = false;
  let capacityReadyDelivered: {
    readonly atMs: number;
    readonly fallbackDueAtMs: number;
    readonly busyAtSend: number;
    readonly dispatchAtBeforeMs: number | null;
  } | null = null;
  let skipStreak: AutopilotSkipStreakV1 = INITIAL_AUTOPILOT_SKIP_STREAK;
  let lastKnownOrchestratorAddress: string | null = null;
  let reconciledOnStartup = false;
  let commonDir: string | null = null;
  const readTerminals = () => input.ports.seatTerminals(String(input.repository_id));
  const liveWatchHost = verifiedWatchHosts.has(input.host);

  const busyWorkerAddresses = (terminals: readonly BoardSeatTerminalReadV1[]): Set<string> => new Set(
    terminals
      .filter(terminal => terminal.state === 'live'
        && terminal.labels.seat !== undefined
        && isWorkerSeat(terminal.labels.seat as SeatId)
        && isBusyWorkerStatus(terminal.status))
      .map(terminal => terminal.address),
  );

  const noteObservedTerminals = (terminalsRead: ReturnType<BoardHostPortsV1['seatTerminals']>): void => {
    if (terminalsRead.status === 'observed') {
      lastKnownOrchestratorAddress = resolveLiveOrchestratorSeat(terminalsRead.terminals)?.address ?? null;
      lastObservedOffBusyWorkers = busyWorkerAddresses(terminalsRead.terminals);
    }
  };

  const retryDelayWithCapacityFallback = (baseMs: number, nowMs: number): number => (
    capacityReadyDelivered !== null && capacityReadyDelivered.fallbackDueAtMs > nowMs
      ? Math.min(baseMs, capacityReadyDelivered.fallbackDueAtMs - nowMs)
      : baseMs
  );

  const readLastDispatchAtMs = (): number | null => {
    let iso: string | null;
    try {
      iso = input.ports.readLastDispatchAt !== undefined
        ? input.ports.readLastDispatchAt()
        : readLastBoardDispatchAtIfGitRepo(input.repo_root);
    } catch (error) {
      if (error instanceof AutopilotError) return null;
      throw error;
    }
    if (iso === null) return null;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  };

  const cancelEarlyTickIfDispatched = (busy: number): boolean => {
    if (capacityReadyDelivered === null) return false;
    const dispatchMs = readLastDispatchAtMs();
    const dispatchedByBusy = busy > capacityReadyDelivered.busyAtSend;
    const dispatchedByStamp = dispatchMs !== null
      && dispatchMs >= capacityReadyDelivered.atMs
      && dispatchMs !== capacityReadyDelivered.dispatchAtBeforeMs;
    if (!dispatchedByBusy && !dispatchedByStamp) return false;
    earlyTickAtMs = null;
    capacityReadyDelivered = null;
    pendingCapacityPulse = false;
    return true;
  };

  const handleSkipOutcome = (
    reason: AutopilotTickSkipReason,
    terminal: string | null,
    detail: string,
    terminalsRead?: ReturnType<BoardHostPortsV1['seatTerminals']>,
  ): void => {
    const advanced = advanceAutopilotSkipStreak(skipStreak, reason);
    skipStreak = advanced.streak;
    if (!advanced.should_escalate || !isAutopilotStallSkipReason(reason)) return;
    let target: string | null;
    if (terminalsRead !== undefined) {
      noteObservedTerminals(terminalsRead);
      target = terminalsRead.status === 'observed'
        ? resolveLiveOrchestratorSeat(terminalsRead.terminals)?.address ?? null
        : lastKnownOrchestratorAddress;
    } else {
      const read = readTerminals();
      noteObservedTerminals(read);
      target = read.status === 'observed'
        ? resolveLiveOrchestratorSeat(read.terminals)?.address ?? null
        : lastKnownOrchestratorAddress;
    }
    if (target === null) return;
    const notice = formatAutopilotStallNotice({
      repository_id: input.repository_id,
      consecutive_skips: skipStreak.count,
      reason,
      terminal,
      detail,
    });
    const escalated = input.host.send(target, notice);
    if (escalated.status === 'sent' || escalated.status === 'unknown') {
      skipStreak = Object.freeze({ ...skipStreak, alerted: true });
    }
  };

  const readIssueThread = input.ports.readIssueThread ?? (liveWatchHost
    ? (repository: string, issue: number) => readIssueComments({ repo_root: input.repo_root }, repository, issue)
    : undefined);

  const readBoardSnapshot = input.ports.readBoardSnapshot ?? (liveWatchHost
    ? (args: {
      readonly repository: string;
      readonly parents: readonly number[];
      readonly open_issues: readonly BoardOpenIssueSummaryV1[];
      readonly parent_details: readonly BoardParentV1[];
    }) => readBoardFingerprintSnapshot({
      repo_root: input.repo_root,
      repository: args.repository,
      parents: args.parents,
      open_issues: args.open_issues,
      parent_details: args.parent_details,
      readIssueThread,
    })
    : undefined);

  const defaultBoardSnapshot = (
    observedParents: Extract<AdvisorTimerParentsAuthorityV1, { readonly status: 'observed' }>,
  ): BoardFingerprintSnapshotV1 => {
    const issueSource = observedParents.open_issues.length > 0
      ? observedParents.open_issues
      : observedParents.parent_details;
    return Object.freeze({
      issues: Object.freeze(issueSource.map(issue => Object.freeze({ number: issue.number, updated_at: issue.updated_at }))),
      pull_requests: Object.freeze([]),
      plans: Object.freeze([]),
      complete: true,
    });
  };

  const absorbSnapshotIssueUpdatedAt = (
    snapshot: BoardFingerprintInputV1,
    issueNumber: number,
    updatedAt: string,
  ): { readonly snapshot: BoardFingerprintInputV1; readonly fingerprint: string } | null => {
    let changed = false;
    const issues = snapshot.issues.map(entry => {
      if (entry.number !== issueNumber || entry.updated_at === updatedAt) return entry;
      changed = true;
      return Object.freeze({ number: entry.number, updated_at: updatedAt });
    });
    if (!changed) return null;
    const nextSnapshot = Object.freeze({ ...snapshot, issues: Object.freeze(issues) });
    return { snapshot: nextSnapshot, fingerprint: computeBoardFingerprint(nextSnapshot) };
  };

  const absorbSelfPostEchoIntoFingerprint = (issueNumber: number, updatedAt: string): void => {
    if (scheduledBaseline !== null) {
      const absorbed = absorbSnapshotIssueUpdatedAt(scheduledBaseline.snapshot, issueNumber, updatedAt);
      if (absorbed !== null) scheduledBaseline = { ...scheduledBaseline, ...absorbed };
    }
    if (offBaseline !== null && offBaseline.snapshot !== null && offBaseline.fingerprint !== null) {
      const absorbed = absorbSnapshotIssueUpdatedAt(offBaseline.snapshot, issueNumber, updatedAt);
      if (absorbed !== null) offBaseline = { ...offBaseline, ...absorbed };
    }
  };

  type StampedOpenIssueSummary = BoardOpenIssueSummaryV1 & { readonly body_sha256?: string };
  const withBodyDigest = (issue: BoardOpenIssueSummaryV1): StampedOpenIssueSummary => (
    issue.body === undefined
      ? issue
      : { ...issue, body_sha256: sha256Hex(issue.body) }
  );

  const snapshotStampOf = (issue: StampedOpenIssueSummary): OpenIssueStampV1 => ({
    created_at: issue.created_at,
    updated_at: issue.updated_at,
    title: issue.title,
    ...(issue.body_sha256 === undefined ? {} : { body_sha256: issue.body_sha256 }),
    ...(issue.labels === undefined ? {} : { labels: issue.labels }),
    sub_issues_total: issue.sub_issues.total,
    sub_issues_completed: issue.sub_issues.completed,
  });

  const seedDeliveredIssueStamps = (openIssues: readonly BoardOpenIssueSummaryV1[]): void => {
    deliveredIssueStamps.clear();
    for (const issue of openIssues) {
      deliveredIssueStamps.set(issue.number, snapshotStampOf(withBodyDigest(issue)));
    }
  };

  const recordDeliveredIssueStamps = (openIssues: readonly BoardOpenIssueSummaryV1[]): void => {
    seedDeliveredIssueStamps(openIssues);
    pendingEventIssueRefs.clear();
  };

  const diffRealOpenIssues = (
    observedParents: Extract<AdvisorTimerParentsAuthorityV1, { readonly status: 'observed' }>,
    sinceMs: number | null,
  ): { readonly new_issues: readonly number[]; readonly changed_issues: readonly number[] } => {
    const stampedIssues = observedParents.open_issues.map(withBodyDigest);
    const raw = diffOpenIssuesSinceTick(stampedIssues, sinceMs, {
      seen: deliveredIssueStamps,
      event_issue_refs: pendingEventIssueRefs,
    });
    if (readIssueThread === undefined || sinceMs === null || raw.changed_issues.length === 0) return raw;
    const byNumber = new Map(stampedIssues.map(issue => [issue.number, issue] as const));
    const keptChanged: number[] = [];
    for (const issueNumber of raw.changed_issues) {
      if (pendingEventIssueRefs.has(issueNumber)) {
        keptChanged.push(issueNumber);
        continue;
      }
      const issue = byNumber.get(issueNumber);
      if (issue === undefined) {
        keptChanged.push(issueNumber);
        continue;
      }
      try {
        const thread = readIssueThread(observedParents.repository, issueNumber);
        if (isTimerSelfPostEcho({
          issue,
          prior: deliveredIssueStamps.get(issueNumber),
          thread,
          since_ms: sinceMs,
          advisor_terminal: lastDeliveredAdvisorTerminal,
        })) {
          deliveredIssueStamps.set(issueNumber, snapshotStampOf(issue));
          absorbSelfPostEchoIntoFingerprint(issueNumber, issue.updated_at);
          continue;
        }
      } catch (error) {
        if (!(error instanceof BoardCollectError || error instanceof BoardSourceError)) throw error;
      }
      keptChanged.push(issueNumber);
    }
    return keptChanged.length === raw.changed_issues.length
      ? raw
      : Object.freeze({ new_issues: raw.new_issues, changed_issues: Object.freeze(keptChanged) });
  };

  const readOrchestratorSpace = input.ports.readOrchestratorSpace ?? (liveWatchHost
    ? (address: string): string | null => {
      try {
        const space = hcGet(address).labels[HERDR_APP_LABEL.space];
        return space !== undefined && space.trim() !== '' ? space : null;
      } catch (error) {
        if (error instanceof HerdrCoreError) return null;
        throw error;
      }
    }
    : undefined);

  const reconcileAttentionWatch = input.ports.reconcileAttentionWatch ?? (liveWatchHost
    ? (args: { readonly parent: number; readonly repository_id: number; readonly repo_root: string; readonly review_space: string }) =>
      startAttentionWatch({
        parent: args.parent,
        repository_id: args.repository_id,
        repo_root: args.repo_root,
        cli: [process.execPath, '--no-env-file', `--config=${devNull}`, CLI_ENTRY],
        host: attentionHostPorts(),
        review_space: args.review_space,
      })
    : undefined);

  const readReadyUnits = input.ports.readReadyUnits ?? (liveWatchHost
    ? async (args: { readonly parent: number; readonly repository: string; readonly terminals: readonly BoardSeatTerminalReadV1[] }) => {
      const quota = await readAutopilotQuotaAuthority(input.ports.readQuota);
      if (quota.status !== 'observed') return [];
      const { seats } = input.ports.readSeats();
      const { parent } = readParent({ repo_root: input.repo_root, repository: args.repository, parent: args.parent });
      const plan = planDispatch({
        parent,
        terminals: args.terminals.map(({ state, status, labels }) => ({ state, status, labels })),
        seats,
        quota: seatAccountQuotas(quota.report.accounts, seats.routing),
        readIssueThread: (repository, number) => readIssueComments({ repo_root: input.repo_root }, repository, number),
      });
      return plan.units;
    }
    : undefined);

  const readReadyStandaloneIssues = input.ports.readReadyStandaloneIssues ?? (liveWatchHost
    ? async (args: {
      readonly repository: string;
      readonly open_issues: readonly BoardOpenIssueSummaryV1[];
      readonly terminals: readonly BoardSeatTerminalReadV1[];
    }) => {
      if (args.open_issues.every(issue => issue.sub_issues.total > 0)) return [];
      const quota = await readAutopilotQuotaAuthority(input.ports.readQuota);
      if (quota.status !== 'observed') return [];
      const { seats, overrides } = input.ports.readSeats();
      return scanReadyStandaloneIssues({
        repo_root: input.repo_root,
        repository: args.repository,
        open_issues: args.open_issues,
        terminals: args.terminals,
        seats,
        quota: seatAccountQuotas(quota.report.accounts, seats.routing),
        overrides,
      });
    }
    : undefined);

  const emitCapacityReadyIfEligible = async (
    state: AutopilotStateV1,
    terminals: readonly BoardSeatTerminalReadV1[],
    nowMs: number,
    regularDueAtMs: number | null,
    observedParents?: AdvisorTimerParentsAuthorityV1,
  ): Promise<void> => {
    if (!pendingCapacityPulse || (readReadyUnits === undefined && readReadyStandaloneIssues === undefined)) return;
    const busy = busyRepositoryWorkerCount(terminals);
    if (busy >= state.target_parallel_workers) {
      pendingCapacityPulse = false;
      capacityReadyDelivered = null;
      return;
    }
    const orchestrator = resolveLiveOrchestratorSeat(terminals);
    if (orchestrator === null || !isOrchestratorSettled(orchestrator)) return;
    const parents = observedParents ?? readAdvisorParentsAuthority(input.ports.readParents);
    if (parents.status !== 'observed' || parents.repository_id !== input.repository_id) {
      pendingCapacityPulse = false;
      return;
    }
    const markCapacityReadySent = (): void => {
      const fallbackDueAtMs = nowMs + ADVISOR_EARLY_TICK_INTERVAL_MS;
      pendingCapacityPulse = false;
      capacityReadyDelivered = {
        atMs: nowMs,
        fallbackDueAtMs,
        busyAtSend: busy,
        dispatchAtBeforeMs: readLastDispatchAtMs(),
      };
      // Give every delivered capacity-ready notice a full fallback window from delivery (#3828).
      earlyTickAtMs = fallbackDueAtMs;
    };
    const activeParents = activeOpenParents(parents.parent_details, terminals);
    let standaloneIssues: readonly number[] = [];
    if (readReadyStandaloneIssues !== undefined) {
      try {
        standaloneIssues = await readReadyStandaloneIssues({
          repository: parents.repository,
          open_issues: parents.open_issues,
          terminals,
        });
      } catch (error) {
        if (!(error instanceof DispatchError || error instanceof BoardCollectError || error instanceof BoardSourceError)) throw error;
      }
    }
    for (const parent of activeParents) {
      if (readReadyUnits === undefined) break;
      let units: readonly (readonly number[])[];
      try {
        units = await readReadyUnits({ parent: parent.number, repository: parents.repository, terminals });
      } catch (error) {
        if (!(error instanceof DispatchError || error instanceof BoardCollectError || error instanceof BoardSourceError)) throw error;
        continue;
      }
      if (units.length === 0) continue;
      const text = formatCapacityReadyNotice({
        repository_id: input.repository_id,
        parent: parent.number,
        busy,
        target: state.target_parallel_workers,
        ready_units: units.length,
        ...(standaloneIssues.length > 0 ? { standalone_issues: standaloneIssues } : {}),
      });
      const sent = input.host.send(orchestrator.address, text);
      if (sent.status === 'sent' || sent.status === 'unknown') markCapacityReadySent();
      return;
    }
    if (standaloneIssues.length > 0) {
      const text = formatCapacityReadyNotice({
        repository_id: input.repository_id,
        parent: null,
        busy,
        target: state.target_parallel_workers,
        ready_units: 0,
        standalone_issues: standaloneIssues,
      });
      const sent = input.host.send(orchestrator.address, text);
      if (sent.status === 'sent' || sent.status === 'unknown') markCapacityReadySent();
      return;
    }
    pendingCapacityPulse = false;
  };

  const reconcileActiveWatchers = (
    parents: readonly BoardParentV1[],
    terminalsRead: ReturnType<BoardHostPortsV1['seatTerminals']>,
  ): void => {
    if (reconcileAttentionWatch === undefined || readOrchestratorSpace === undefined) return;
    if (terminalsRead.status !== 'observed') return;
    const active = activeOpenParents(parents, terminalsRead.terminals);
    if (active.length === 0) {
      reconciledOnStartup = true;
      return;
    }
    const orchestrator = resolveLiveOrchestratorSeat(terminalsRead.terminals);
    if (orchestrator === null) return;
    const space = readOrchestratorSpace(orchestrator.address);
    if (space === null || space.trim() === '') return;
    reconciledOnStartup = true;
    for (const parent of active) {
      try {
        reconcileAttentionWatch({
          parent: parent.number,
          repository_id: input.repository_id,
          repo_root: input.repo_root,
          review_space: space,
        });
      } catch (error) {
        if (!(error instanceof AttentionWatchError || error instanceof HerdrCoreError)) throw error;
        // Reconcile is per-parent; a single watcher failure must not abort the timer loop.
      }
    }
  };

  const observeEarlyTick = (
    state: AutopilotStateV1,
    nowMs: number,
    regularDueAtMs: number,
    isRegularDeferred: boolean,
  ): { readonly earlyDueAtMs: number | null; readonly terminals: ReturnType<BoardHostPortsV1['seatTerminals']> } => {
    const terminals = readTerminals();
    noteObservedTerminals(terminals);
    if (terminals.status !== 'observed') return { earlyDueAtMs: null, terminals };
    const busy = busyRepositoryWorkerCount(terminals.terminals);
    const dropped = previousBusy !== null && previousBusy > busy;
    previousBusy = busy;
    if (busy >= state.target_parallel_workers) {
      earlyTickAtMs = null;
      capacityReadyDelivered = null;
      pendingCapacityPulse = false;
      return { earlyDueAtMs: null, terminals };
    }
    if (cancelEarlyTickIfDispatched(busy) && !dropped) {
      return { earlyDueAtMs: null, terminals };
    }
    if (dropped) pendingCapacityPulse = true;
    const earliest = nextAdvisorTickAtMs(state, lastSentAtMs, ADVISOR_EARLY_TICK_INTERVAL_MS) ?? 0;
    if (earlyTickAtMs !== null && capacityReadyDelivered === null && earlyTickAtMs < earliest) earlyTickAtMs = null;
    // Preserve worker drop edges observed during cooldown so the early tick fires once cooldown elapses.
    if (dropped) {
      const fallbackFloor = capacityReadyDelivered?.fallbackDueAtMs ?? 0;
      const scheduled = Math.max(nowMs, earliest, fallbackFloor);
      earlyTickAtMs = earlyTickAtMs === null ? scheduled : Math.min(earlyTickAtMs, scheduled);
    }
    if (
      earlyTickAtMs !== null
      && capacityReadyDelivered === null
      && !isRegularDeferred
      && (nowMs >= regularDueAtMs || earlyTickAtMs >= regularDueAtMs)
    ) {
      earlyTickAtMs = null;
    }
    return { earlyDueAtMs: earlyTickAtMs, terminals };
  };

  return async (now, wake = null, wakeContext) => {
    if (commonDir === null) {
      try {
        commonDir = resolveGitCommonDirectory(input.repo_root);
      } catch (error) {
        return {
          outcome: 'error',
          terminal: null,
          reason: 'advisor_timer_lock_failed',
          detail: error instanceof Error ? error.message : String(error),
          next_due_ms: AUTOPILOT_BUSY_RETRY_MS,
        };
      }
    }
    let lock: ExclusiveDirectoryLockHandle;
    try {
      lock = acquireExclusiveDirectoryLock(commonDir, ADVISOR_TIMER_SEND_LOCK_RELATIVE_PATH, {
        waitTimeoutMs: 1,
        reclaimStaleEmptyDirectory: true,
      });
    } catch (error) {
      if (error instanceof ExclusiveLockContentionError) {
        handleSkipOutcome('timer_lock_busy', null, error.message);
        return {
          outcome: 'skipped',
          terminal: null,
          reason: 'timer_lock_busy',
          detail: error.message,
          next_due_ms: AUTOPILOT_BUSY_RETRY_MS,
        };
      }
      return {
        outcome: 'error',
        terminal: null,
        reason: 'advisor_timer_lock_failed',
        detail: error instanceof Error ? error.message : String(error),
        next_due_ms: AUTOPILOT_BUSY_RETRY_MS,
      };
    }

    try {
      lock.assertOwned();
      const loaded = readAutopilotTickState(input.ports.readState);
      if (!loaded.ok) return loaded.result;
      const { state } = loaded.read;
      const nowMs = now.getTime();
      if (wake === 'advisor_ready' && deferred !== null && isAdvisorStallSkipReason(deferred.reason)) {
        deferred = null;
      }
      const lastDeliveredMs = lastAdvisorTickAtMs(state, lastSentAtMs);
      const enabled = isAutopilotEnabled(state);
      const activatedAt = state.activated_at ?? null;
      if (!enabled) {
        scheduledBaseline = null;
      } else if (scheduledBaseline !== null && scheduledBaseline.activated_at !== activatedAt) {
        scheduledBaseline = null;
      }
      const incomingIssueWake = wake === 'issue_changed' || wakeContext?.issue_changed === true;
      const incomingWorkerWake = wake === 'worker_changed' || wakeContext?.worker_changed === true;
      const incomingMissedWake = wake === 'missed' || wakeContext?.missed === true;
      if (incomingIssueWake) {
        pendingIssueChange = true;
        offIssueChangeFromPoll = false;
        if (deferred?.reason === 'board_unchanged') deferred = null;
      }
      if (wakeContext?.issue_refs !== undefined) {
        for (const issueNumber of wakeContext.issue_refs) pendingEventIssueRefs.add(issueNumber);
      }
      if (!enabled && incomingWorkerWake) {
        pendingSeatWake = 'worker_changed';
        if (deferred?.reason === 'board_unchanged') deferred = null;
      } else if (enabled) {
        pendingSeatWake = null;
      }
      const regularDueAtMs = nextAdvisorTickAtMs(state, lastSentAtMs);
      let earlyDueAtMs: number | null = null;
      let preReadTerminals: ReturnType<BoardHostPortsV1['seatTerminals']> | null = null;
      let preReadParents: AdvisorTimerParentsAuthorityV1 | null = null;
      let dueAtMs: number;
      let tickKind: 'early' | 'regular';
      let scheduleKey: string;
      let cadenceMs: number | null;
      let regularDeferredUntilMs: number | null = null;
      const eventWakeOnly = !enabled;
      const directSeatWake = incomingWorkerWake || wake === 'advisor_ready' || wake === 'orchestrator_ready';

      if (!enabled) {
        previousBusy = null;
        pendingCapacityPulse = false;
        earlyTickAtMs = null;
        capacityReadyDelivered = null;
        if (!incomingWorkerWake && pendingSeatWake === null && incomingMissedWake) {
          const missedTerminals = readTerminals();
          if (missedTerminals.status === 'observed' && lastObservedOffBusyWorkers !== null) {
            const currentBusy = busyWorkerAddresses(missedTerminals.terminals);
            if ([...lastObservedOffBusyWorkers].some(address => !currentBusy.has(address))) {
              pendingSeatWake = 'worker_changed';
              if (deferred?.reason === 'board_unchanged') deferred = null;
            }
          }
          noteObservedTerminals(missedTerminals);
          preReadTerminals = missedTerminals;
        }
        // Run the 15-minute fallback open-issue poll in OFF mode when idle (#3828 R1 P1 off-lost-event-wakes).
        if (!pendingIssueChange && pendingSeatWake === null && !directSeatWake) {
          const pollAnchorMs = lastIssuePollAtMs;
          if (pollAnchorMs === null || nowMs >= pollAnchorMs + ISSUE_CHANGE_POLL_MS) {
            const polledParents = readAdvisorParentsAuthority(input.ports.readParents);
            if (polledParents.status === 'observed') {
              if (polledParents.repository_id !== input.repository_id) {
                return {
                  outcome: 'error',
                  terminal: null,
                  reason: 'repository_mismatch',
                  detail: `advisor timer repository label ${input.repository_id} does not match checkout repository ${polledParents.repository_id} (${polledParents.repository})`,
                  next_due_ms: null,
                };
              }
              preReadParents = polledParents;
              lastIssuePollAtMs = nowMs;
              const diffSinceMs = lastDeliveredMs ?? offIssuePollAnchorMs;
              if (diffSinceMs === null) {
                offIssuePollAnchorMs = nowMs;
                seedDeliveredIssueStamps(polledParents.open_issues);
              } else {
                const polledDiff = diffRealOpenIssues(polledParents, diffSinceMs);
                if (polledDiff.new_issues.length > 0 || polledDiff.changed_issues.length > 0) {
                  pendingIssueChange = true;
                  offIssueChangeFromPoll = true;
                  if (deferred?.reason === 'board_unchanged') deferred = null;
                }
              }
            } else {
              lastIssuePollAtMs = nowMs;
            }
          }
        }
        if (!pendingIssueChange && pendingSeatWake === null && !directSeatWake) {
          if (reconcileAttentionWatch !== undefined && !reconciledOnStartup) {
            const startupParents = preReadParents ?? readAdvisorParentsAuthority(input.ports.readParents);
            if (startupParents.status === 'observed') {
              if (startupParents.repository_id !== input.repository_id) {
                return {
                  outcome: 'error',
                  terminal: null,
                  reason: 'repository_mismatch',
                  detail: `advisor timer repository label ${input.repository_id} does not match checkout repository ${startupParents.repository_id} (${startupParents.repository})`,
                  next_due_ms: null,
                };
              }
              const startupTerminals = preReadTerminals ?? readTerminals();
              noteObservedTerminals(startupTerminals);
              reconcileActiveWatchers(startupParents.parent_details, startupTerminals);
            }
          }
          deferred = null;
          skipStreak = INITIAL_AUTOPILOT_SKIP_STREAK;
          return {
            outcome: 'skipped',
            terminal: null,
            reason: 'autopilot_off',
            detail: 'auto-pilot is off; scheduled plan ticks are disabled',
            next_due_ms: null,
          };
        }
        dueAtMs = nowMs;
        tickKind = 'early';
        const schedule = checkAdvisorTimerSchedule(state, nowMs, deferred, dueAtMs, lastSentAtMs, tickKind);
        if (!schedule.ready) {
          if (schedule.clearDeferred) deferred = null;
          return schedule.result;
        }
        scheduleKey = schedule.scheduleKey;
        cadenceMs = schedule.cadenceMs;
        deferred = null;
      } else {
        const scheduledDueAtMs = regularDueAtMs!;
        const cadenceMsForKey = advisorTickCadenceMinutes(state)! * 60_000;
        const regularScheduleKey = `regular:${enabled}:${cadenceMsForKey}:${state.last_advisor_tick_at ?? ''}:${lastSentAtMs ?? ''}`;
        const earlyScheduleKey = `early:${enabled}:${cadenceMsForKey}:${state.last_advisor_tick_at ?? ''}:${lastSentAtMs ?? ''}`;
        const isRegularDeferred = deferred !== null && deferred.scheduleKey === regularScheduleKey && nowMs < deferred.retryAtMs;
        const isBoardUnchangedDeferred = isRegularDeferred && deferred!.reason === 'board_unchanged';
        const isEarlyDeferredNow = deferred !== null && deferred.scheduleKey === earlyScheduleKey && nowMs < deferred.retryAtMs;
        regularDeferredUntilMs = isRegularDeferred ? deferred!.retryAtMs : null;

        const earlyFallbackPending = capacityReadyDelivered !== null && nowMs >= capacityReadyDelivered.fallbackDueAtMs;
        const shouldObserveBeforeParents = nowMs < scheduledDueAtMs
          || earlyFallbackPending
          || (
            isRegularDeferred
            && (readReadyUnits !== undefined || readReadyStandaloneIssues !== undefined || capacityReadyDelivered !== null || earlyTickAtMs !== null)
          );
        if (shouldObserveBeforeParents) {
          const observed = observeEarlyTick(state, nowMs, scheduledDueAtMs, isRegularDeferred);
          preReadTerminals = observed.terminals;
          if (
            observed.terminals.status === 'observed'
            && (nowMs < scheduledDueAtMs || isRegularDeferred || pendingIssueChange || isEarlyDeferredNow)
          ) {
            await emitCapacityReadyIfEligible(state, observed.terminals.terminals, nowMs, scheduledDueAtMs);
          }
          earlyDueAtMs = earlyTickAtMs;
        } else if (capacityReadyDelivered === null) {
          earlyTickAtMs = null;
        } else {
          earlyDueAtMs = earlyTickAtMs;
        }

        const earlyFallbackDueNow = capacityReadyDelivered !== null && earlyDueAtMs !== null && nowMs >= earlyDueAtMs;
        if (earlyFallbackDueNow) {
          dueAtMs = earlyDueAtMs!;
          tickKind = 'early';
        } else if (isEarlyDeferredNow && (pendingIssueChange || nowMs < scheduledDueAtMs || isBoardUnchangedDeferred)) {
          dueAtMs = earlyDueAtMs ?? scheduledDueAtMs;
          tickKind = 'early';
        } else if (isBoardUnchangedDeferred && earlyDueAtMs !== null) {
          dueAtMs = earlyDueAtMs;
          tickKind = 'early';
        } else if (earlyDueAtMs !== null && nowMs < scheduledDueAtMs) {
          dueAtMs = earlyDueAtMs;
          tickKind = 'early';
        } else {
          dueAtMs = scheduledDueAtMs;
          tickKind = 'regular';
        }
        if (isRegularDeferred && !isBoardUnchangedDeferred && pendingIssueChange && nowMs < scheduledDueAtMs) {
          tickKind = 'early';
        }

        const activeDeferral = deferred !== null
          && deferred.scheduleKey === (tickKind === 'early' ? earlyScheduleKey : regularScheduleKey)
          && nowMs < deferred.retryAtMs;
        if ((!activeDeferral || isBoardUnchangedDeferred) && lastDeliveredMs !== null && (nowMs < dueAtMs || isBoardUnchangedDeferred)) {
          const pollAnchorMs = lastIssuePollAtMs ?? lastDeliveredMs;
          if (pendingIssueChange || nowMs >= pollAnchorMs + ISSUE_CHANGE_POLL_MS) {
            preReadParents = readAdvisorParentsAuthority(input.ports.readParents);
            lastIssuePollAtMs = nowMs;
            if (preReadParents.status === 'observed') {
              if (preReadParents.repository_id !== input.repository_id) {
                return {
                  outcome: 'error',
                  terminal: null,
                  reason: 'repository_mismatch',
                  detail: `advisor timer repository label ${input.repository_id} does not match checkout repository ${preReadParents.repository_id} (${preReadParents.repository})`,
                  next_due_ms: null,
                };
              }
              const issueDiff = diffRealOpenIssues(preReadParents, lastDeliveredMs);
              if (issueDiff.new_issues.length > 0 || issueDiff.changed_issues.length > 0) {
                pendingIssueChange = true;
                if (isBoardUnchangedDeferred) deferred = null;
                dueAtMs = nowMs;
                tickKind = 'early';
              } else {
                pendingIssueChange = false;
              }
            } else if (pendingIssueChange) {
              if (isBoardUnchangedDeferred) deferred = null;
              dueAtMs = nowMs;
              tickKind = 'early';
            }
          }
        }
        const schedule = checkAdvisorTimerSchedule(state, nowMs, deferred, dueAtMs, lastSentAtMs, tickKind);
        if (!schedule.ready) {
          if (schedule.clearDeferred && (deferred === null || deferred.scheduleKey.startsWith(`${tickKind}:`))) {
            deferred = null;
          }
          // Reconcile active attention-watch processes on startup even if the first cycle is not due.
          if (reconcileAttentionWatch !== undefined && !reconciledOnStartup) {
            const startupParents = preReadParents ?? readAdvisorParentsAuthority(input.ports.readParents);
            if (startupParents.status === 'observed') {
              if (startupParents.repository_id !== input.repository_id) {
                return {
                  outcome: 'error',
                  terminal: null,
                  reason: 'repository_mismatch',
                  detail: `advisor timer repository label ${input.repository_id} does not match checkout repository ${startupParents.repository_id} (${startupParents.repository})`,
                  next_due_ms: null,
                };
              }
              const startupTerminals = preReadTerminals ?? readTerminals();
              noteObservedTerminals(startupTerminals);
              reconcileActiveWatchers(startupParents.parent_details, startupTerminals);
            }
          }
          if (schedule.result.next_due_ms !== null) {
            let nextDueMs = retryDelayWithCapacityFallback(schedule.result.next_due_ms, nowMs);
            if ((deferred === null || deferred.reason === 'board_unchanged') && lastDeliveredMs !== null) {
              const nextIssuePollMs = Math.max(1, (lastIssuePollAtMs ?? lastDeliveredMs) + ISSUE_CHANGE_POLL_MS - nowMs);
              if (nextIssuePollMs < nextDueMs) nextDueMs = nextIssuePollMs;
            }
            if (nextDueMs !== schedule.result.next_due_ms) {
              return { ...schedule.result, next_due_ms: nextDueMs };
            }
          }
          return schedule.result;
        }
        scheduleKey = schedule.scheduleKey;
        cadenceMs = schedule.cadenceMs;
        deferred = null;
      }

      const retryLimitMs = tickKind === 'early' && regularDueAtMs !== null && regularDueAtMs > nowMs
        ? regularDueAtMs - nowMs
        : Infinity;
      const deferMs = Math.min(AUTOPILOT_BUSY_RETRY_MS, cadenceMs ?? AUTOPILOT_BUSY_RETRY_MS, retryLimitMs);

      const parents = preReadParents ?? readAdvisorParentsAuthority(input.ports.readParents);
      if (parents.status === 'unavailable') {
        handleSkipOutcome('board_unavailable', null, parents.reason);
        deferred = { scheduleKey, retryAtMs: nowMs + deferMs, reason: 'board_unavailable' };
        return {
          outcome: 'skipped',
          terminal: null,
          reason: 'board_unavailable',
          detail: parents.reason,
          next_due_ms: retryDelayWithCapacityFallback(deferMs, nowMs),
        };
      }
      if (parents.repository_id !== input.repository_id) {
        return {
          outcome: 'error',
          terminal: null,
          reason: 'repository_mismatch',
          detail: `advisor timer repository label ${input.repository_id} does not match checkout repository ${parents.repository_id} (${parents.repository})`,
          next_due_ms: null,
        };
      }
      lastIssuePollAtMs = nowMs;
      const issueDiffSinceMs = lastDeliveredMs ?? offIssuePollAnchorMs;
      const issueDiff = issueDiffSinceMs !== null
        ? diffRealOpenIssues(parents, issueDiffSinceMs)
        : pendingEventIssueRefs.size > 0
          ? (() => {
              const openSet = new Set(parents.open_issues.map(issue => issue.number));
              const refs = [...pendingEventIssueRefs]
                .filter(num => openSet.size === 0 || openSet.has(num))
                .sort((left, right) => left - right);
              return Object.freeze({ new_issues: Object.freeze([] as number[]), changed_issues: Object.freeze(refs) });
            })()
          : Object.freeze({ new_issues: Object.freeze([] as number[]), changed_issues: Object.freeze([] as number[]) });
      const hasPendingWorkerWake = incomingWorkerWake || pendingSeatWake !== null;
      if (
        eventWakeOnly
        && !directSeatWake
        && !hasPendingWorkerWake
        && (lastDeliveredMs !== null || offIssueChangeFromPoll)
        && issueDiff.new_issues.length === 0
        && issueDiff.changed_issues.length === 0
      ) {
        pendingIssueChange = false;
        offIssueChangeFromPoll = false;
        pendingEventIssueRefs.clear();
        return {
          outcome: 'skipped',
          terminal: null,
          reason: 'autopilot_off',
          detail: 'auto-pilot is off; no open issue change remained',
          next_due_ms: null,
        };
      }
      const parentsAuthority: AdvisorParentsAuthorityV1 = {
        status: 'observed',
        repository: parents.repository,
        parents: parents.parents,
        ...(issueDiff.new_issues.length > 0 ? { new_issues: issueDiff.new_issues } : {}),
        ...(issueDiff.changed_issues.length > 0 ? { changed_issues: issueDiff.changed_issues } : {}),
      };

      let boardSnapshot: BoardFingerprintSnapshotV1;
      try {
        boardSnapshot = readBoardSnapshot !== undefined
          ? await readBoardSnapshot({
              repository: parents.repository,
              parents: parents.parents,
              open_issues: parents.open_issues,
              parent_details: parents.parent_details,
            })
          : defaultBoardSnapshot(parents);
      } catch (error) {
        if (error instanceof BoardCollectError || error instanceof BoardSourceError) {
          const reason = error.message.slice(0, 300);
          handleSkipOutcome('board_unavailable', null, reason);
          deferred = { scheduleKey, retryAtMs: nowMs + deferMs, reason: 'board_unavailable' };
          return {
            outcome: 'skipped',
            terminal: null,
            reason: 'board_unavailable',
            detail: reason,
            next_due_ms: retryDelayWithCapacityFallback(deferMs, nowMs),
          };
        }
        throw error;
      }
      const currentFingerprint = boardSnapshot.complete === false ? null : computeBoardFingerprint(boardSnapshot);
      if (enabled) {
        const isUnchangedScheduledTick = tickKind === 'regular' && !pendingIssueChange;
        if (
          isUnchangedScheduledTick
          && currentFingerprint !== null
          && scheduledBaseline !== null
          && currentFingerprint === scheduledBaseline.fingerprint
        ) {
          if (reconcileAttentionWatch !== undefined && !reconciledOnStartup) {
            const startupTerminals = preReadTerminals ?? readTerminals();
            noteObservedTerminals(startupTerminals);
            reconcileActiveWatchers(parents.parent_details, startupTerminals);
          }
          if (
            preReadTerminals === null
            && regularDueAtMs !== null
            && (readReadyUnits !== undefined || readReadyStandaloneIssues !== undefined)
          ) {
            preReadTerminals = observeEarlyTick(state, nowMs, regularDueAtMs, true).terminals;
          }
          if (pendingCapacityPulse && preReadTerminals?.status === 'observed') {
            await emitCapacityReadyIfEligible(state, preReadTerminals.terminals, nowMs, regularDueAtMs, parents);
          }
          handleSkipOutcome('board_unchanged', null, 'board fingerprint matches last delivered tick');
          const unchangedBaseMs = cadenceMs ?? AUTOPILOT_BUSY_RETRY_MS;
          deferred = { scheduleKey, retryAtMs: nowMs + unchangedBaseMs, reason: 'board_unchanged' };
          return {
            outcome: 'skipped',
            terminal: null,
            reason: 'board_unchanged',
            detail: 'board fingerprint matches last delivered tick',
            next_due_ms: retryDelayWithCapacityFallback(unchangedBaseMs, nowMs),
          };
        }
      } else {
        const hasOffTrigger = pendingIssueChange || hasPendingWorkerWake;
        if (!hasOffTrigger) {
          // Bare advisor_ready / orchestrator_ready wakes in OFF mode require a proven board delta (#3828 R1 P1 off-ready-echo-loop).
          const hasIssueDelta = issueDiff.new_issues.length > 0 || issueDiff.changed_issues.length > 0;
          const hasFingerprintDelta = currentFingerprint !== null
            && offBaseline !== null
            && offBaseline.fingerprint !== null
            && currentFingerprint !== offBaseline.fingerprint;
          if (!hasIssueDelta && !hasFingerprintDelta) {
            const matchesOffFingerprint = currentFingerprint !== null
              && offBaseline !== null
              && offBaseline.fingerprint !== null
              && currentFingerprint === offBaseline.fingerprint;
            if (matchesOffFingerprint) {
              if (reconcileAttentionWatch !== undefined && !reconciledOnStartup) {
                const startupTerminals = preReadTerminals ?? readTerminals();
                noteObservedTerminals(startupTerminals);
                reconcileActiveWatchers(parents.parent_details, startupTerminals);
              }
              handleSkipOutcome('board_unchanged', null, 'board fingerprint matches last delivered tick');
              return {
                outcome: 'skipped',
                terminal: null,
                reason: 'board_unchanged',
                detail: 'board fingerprint matches last delivered tick',
                next_due_ms: null,
              };
            }
            skipStreak = INITIAL_AUTOPILOT_SKIP_STREAK;
            return {
              outcome: 'skipped',
              terminal: null,
              reason: 'autopilot_off',
              detail: 'auto-pilot is off; ready wake had no proven board change',
              next_due_ms: null,
            };
          }
        }
      }

      const quota = await readAutopilotQuotaAuthority(input.ports.readQuota);
      const advisorResetAt = quota.status === 'observed'
        ? seatQuotaResetLookup(input.ports.readSeats(), quota.report, nowMs)('advisor') ?? null
        : null;
      const quotaIssue = autopilotQuotaProblem(quota);
      if (quotaIssue !== null && advisorResetAt === null) {
        const reconcileTerminals = reconcileAttentionWatch !== undefined ? readTerminals() : undefined;
        if (reconcileTerminals !== undefined) {
          noteObservedTerminals(reconcileTerminals);
          reconcileActiveWatchers(parents.parent_details, reconcileTerminals);
        }
        handleSkipOutcome(quotaIssue.reason, null, quotaIssue.detail, reconcileTerminals);
        deferred = { scheduleKey, retryAtMs: nowMs + deferMs, reason: quotaIssue.reason };
        return {
          outcome: 'skipped',
          terminal: null,
          reason: quotaIssue.reason,
          detail: quotaIssue.detail,
          next_due_ms: retryDelayWithCapacityFallback(deferMs, nowMs),
        };
      }

      const terminals = readTerminals();
      noteObservedTerminals(terminals);
      reconcileActiveWatchers(parents.parent_details, terminals);
      if (enabled && terminals.status === 'observed') {
        const busy = busyRepositoryWorkerCount(terminals.terminals);
        const dropped = previousBusy !== null && previousBusy > busy;
        previousBusy = busy;
        if (busy >= state.target_parallel_workers) {
          pendingCapacityPulse = false;
          capacityReadyDelivered = null;
        } else {
          cancelEarlyTickIfDispatched(busy);
          if (dropped) pendingCapacityPulse = true;
        }
        await emitCapacityReadyIfEligible(state, terminals.terminals, nowMs, regularDueAtMs, parents);
        if (
          tickKind === 'early'
          && !pendingIssueChange
          && (busy >= state.target_parallel_workers || earlyTickAtMs === null || earlyTickAtMs > nowMs)
        ) {
          if (busy >= state.target_parallel_workers) earlyTickAtMs = null;
          const nextDueTarget = earlyTickAtMs ?? regularDeferredUntilMs ?? regularDueAtMs!;
          if (nextDueTarget > nowMs) {
            return {
              outcome: 'skipped',
              terminal: null,
              reason: 'not_due',
              detail: null,
              next_due_ms: retryDelayWithCapacityFallback(nextDueTarget - nowMs, nowMs),
            };
          }
        }
      }
      const plan = planAdvisorTimerTick({
        state,
        repository_id: input.repository_id,
        now,
        parents: parentsAuthority,
        quota,
        terminals,
        advisor_in_reset: input.ports.isAdvisorInReset(input.repository_id, nowMs),
        advisor_quota_resets_at: advisorResetAt,
        due_at_ms: dueAtMs,
        event_wake: eventWakeOnly,
      });
      if (plan.action === 'skip') {
        handleSkipOutcome(plan.reason, plan.terminal, plan.detail, terminals);
        const retryMs = Math.min(plan.next_due_ms ?? deferMs, retryLimitMs);
        deferred = { scheduleKey, retryAtMs: nowMs + retryMs, reason: plan.reason };
        return {
          outcome: 'skipped',
          terminal: plan.terminal,
          reason: plan.reason,
          detail: plan.detail,
          next_due_ms: retryDelayWithCapacityFallback(retryMs, nowMs),
        };
      }
      skipStreak = INITIAL_AUTOPILOT_SKIP_STREAK;
      lock.assertOwned();
      const delivered = deliverAutopilotTick(input.host, input.ports.recordTick, plan, now, deferMs, () => {
        lastSentAtMs = nowMs;
        lastDeliveredAdvisorTerminal = plan.terminal;
        lastIssuePollAtMs = nowMs;
        pendingIssueChange = false;
        offIssueChangeFromPoll = false;
        pendingSeatWake = null;
        earlyTickAtMs = null;
        capacityReadyDelivered = null;
        recordDeliveredIssueStamps(parents.open_issues);
      });
      if (delivered.outcome === 'sent') {
        if (enabled) {
          scheduledBaseline = currentFingerprint === null
            ? null
            : { activated_at: activatedAt, snapshot: boardSnapshot, fingerprint: currentFingerprint };
        } else {
          offBaseline = {
            delivered: true,
            snapshot: currentFingerprint === null ? null : boardSnapshot,
            fingerprint: currentFingerprint,
          };
        }
      }
      if (delivered.outcome === 'send_failed') {
        deferred = { scheduleKey, retryAtMs: nowMs + deferMs, reason: delivered.reason ?? 'send_failed' };
        return { ...delivered, next_due_ms: retryDelayWithCapacityFallback(deferMs, nowMs) };
      }
      return delivered;
    } catch (error) {
      if (error instanceof ExclusiveLockContentionError) {
        handleSkipOutcome('timer_lock_busy', null, error.message);
        return {
          outcome: 'skipped',
          terminal: null,
          reason: 'timer_lock_busy',
          detail: error.message,
          next_due_ms: AUTOPILOT_BUSY_RETRY_MS,
        };
      }
      throw error;
    } finally {
      lock.release();
    }
  };
}

type AdvisorTimerSeatWakeKind = Exclude<AdvisorTimerWakeKind, 'issue_changed'>;

const WAKE_PRIORITY: Readonly<Record<AdvisorTimerSeatWakeKind, number>> = {
  advisor_ready: 5,
  worker_changed: 4,
  orchestrator_ready: 2,
  missed: 1,
};

function extractSeatLabel(labels: unknown): { readonly service: boolean; readonly seat: string | undefined } {
  if (typeof labels !== 'object' || labels === null || Array.isArray(labels)) {
    return { service: false, seat: undefined };
  }
  const record = labels as Record<string, unknown>;
  const seat = record[RH_LABEL.seat];
  return {
    service: record[RH_LABEL.service] !== undefined,
    seat: typeof seat === 'string' ? seat : undefined,
  };
}

function extractEventStatusState(event: string, data: Readonly<Record<string, unknown>>): string | null {
  if (event === 'turn') return typeof data.state === 'string' ? data.state : null;
  if (event === 'status') {
    const raw = data.status;
    if (typeof raw === 'string') return raw;
    if (typeof raw === 'object' && raw !== null && typeof (raw as { state?: unknown }).state === 'string') {
      return (raw as { state: string }).state;
    }
    if (typeof data.state === 'string') return data.state;
  }
  return null;
}

interface AdvisorTimerWakeConsumption {
  readonly wake: AdvisorTimerWakeKind | null;
  readonly worker_changed: boolean;
  readonly missed: boolean;
  readonly issue_changed: boolean;
  readonly issue_refs: readonly number[];
}

interface AdvisorTimerWakeHub {
  consumeNextWake(): AdvisorTimerWakeConsumption;
  waitOrTimeout(ms: number): Promise<void>;
  close(): void;
}

function createAdvisorTimerWakeHub(
  repositoryId: number,
  subscribe: AdvisorTimerEventSubscriber | null,
  reconnectMs: number,
  signal?: AbortSignal,
  issueEvents?: {
    readonly subscribe: AdvisorTimerIssueEventSubscriber;
    readonly repository?: string;
  },
): AdvisorTimerWakeHub {
  const initialReconnectMs = Math.max(10, reconnectMs);
  let closed = false;
  let connectedOnce = false;
  let stream: HcEventStream | null = null;
  let issueSubscription: AdvisorTimerIssueEventSubscription | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let issueReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let nextReconnectMs = initialReconnectMs;
  let nextIssueReconnectMs = initialReconnectMs;
  let snapshotSeq = -1;
  const terminalSeats = new Map<string, string | undefined>();
  const busyWorkers = new Set<string>();
  let nextSeatWake: AdvisorTimerSeatWakeKind | null = null;
  let pendingWorkerWake = false;
  let pendingMissedWake = false;
  let pendingIssueWake = false;
  const pendingIssueRefs = new Set<number>();
  let waiter: (() => void) | null = null;

  const triggerWake = (kind: AdvisorTimerWakeKind, issueRef?: number | null): void => {
    if (closed) return;
    if (kind === 'issue_changed') {
      pendingIssueWake = true;
      if (issueRef !== undefined && issueRef !== null) pendingIssueRefs.add(issueRef);
    } else {
      if (kind === 'worker_changed') pendingWorkerWake = true;
      if (kind === 'missed') pendingMissedWake = true;
      nextSeatWake = nextSeatWake === null || WAKE_PRIORITY[kind] > WAKE_PRIORITY[nextSeatWake]
        ? kind
        : nextSeatWake;
    }
    if (waiter !== null) {
      const wake = waiter;
      waiter = null;
      wake();
    }
  };

  const handleItem = (item: HcStreamItem): void => {
    if (closed) return;
    if (item.type === 'snapshot' || item.type === 'missed') {
      nextReconnectMs = initialReconnectMs;
      snapshotSeq = item.seq;
      terminalSeats.clear();
      const nextBusyWorkers = new Set<string>();
      for (const terminal of item.terminals) {
        if (terminal.labels[RH_LABEL.service] === undefined) {
          const seat = terminal.labels[RH_LABEL.seat];
          terminalSeats.set(terminal.address, seat);
          if (
            terminal.state === 'live'
            && seat !== undefined
            && isWorkerSeat(seat as SeatId)
            && isBusyWorkerStatus(terminal.status?.state ?? null)
          ) {
            nextBusyWorkers.add(terminal.address);
          }
        }
      }
      const workerCompleted = (item.type === 'missed' || connectedOnce)
        && [...busyWorkers].some(address => !nextBusyWorkers.has(address));
      busyWorkers.clear();
      for (const address of nextBusyWorkers) busyWorkers.add(address);
      if (workerCompleted) triggerWake('worker_changed');
      if (item.type === 'missed' || connectedOnce) triggerWake('missed');
      connectedOnce = true;
      return;
    }
    if (item.seq <= snapshotSeq || item.data === null) return;
    const { terminal: address, event, data } = item;
    if (event === 'created') {
      const { service, seat } = extractSeatLabel(data.labels);
      if (!service) terminalSeats.set(address, seat);
      if (!service && seat !== undefined && isWorkerSeat(seat as SeatId)) {
        const createdState = extractEventStatusState('status', data);
        if (data.state !== 'finished' && isBusyWorkerStatus(createdState)) {
          busyWorkers.add(address);
        }
      }
      return;
    }
    if (event === 'labels') {
      const rawLabels = data.labels ?? (typeof data.record === 'object' && data.record !== null
        ? (data.record as Record<string, unknown>).labels
        : undefined);
      const { service, seat } = extractSeatLabel(rawLabels);
      if (service) {
        terminalSeats.delete(address);
        busyWorkers.delete(address);
      } else {
        terminalSeats.set(address, seat);
        if (seat === undefined || !isWorkerSeat(seat as SeatId)) busyWorkers.delete(address);
      }
      return;
    }
    const seat = terminalSeats.get(address);
    if (event === 'removed') {
      terminalSeats.delete(address);
      busyWorkers.delete(address);
    }
    const statusState = extractEventStatusState(event, data);
    const kind = classifyAdvisorTimerSeatEvent(seat, event, statusState);
    if (seat !== undefined && isWorkerSeat(seat as SeatId)) {
      if (kind === 'worker_changed') {
        busyWorkers.delete(address);
      } else if ((event === 'turn' || event === 'status') && statusState !== null && isBusyWorkerStatus(statusState)) {
        busyWorkers.add(address);
      }
    }
    if (kind !== null) triggerWake(kind);
  };

  const scheduleReconnect = (): void => {
    if (closed || subscribe === null || reconnectTimer !== null) return;
    const delay = nextReconnectMs;
    nextReconnectMs = Math.min(nextReconnectMs * 2, AUTOPILOT_STATE_REFRESH_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    reconnectTimer.unref?.();
  };

  const connect = (): void => {
    if (closed || subscribe === null || stream !== null) return;
    let next: HcEventStream;
    try {
      next = subscribe({ [RH_LABEL.repository]: String(repositoryId) }, handleItem);
    } catch (error) {
      if (!(error instanceof HerdrCoreError)) throw error;
      scheduleReconnect();
      return;
    }
    stream = next;
    const onEnd = () => {
      if (stream !== next) return;
      stream = null;
      if (!closed) scheduleReconnect();
    };
    next.done.then(onEnd, onEnd);
  };

  const scheduleIssueReconnect = (): void => {
    if (closed || issueEvents === undefined || issueReconnectTimer !== null) return;
    const delay = nextIssueReconnectMs;
    nextIssueReconnectMs = Math.min(nextIssueReconnectMs * 2, AUTOPILOT_STATE_REFRESH_MS);
    issueReconnectTimer = setTimeout(() => {
      issueReconnectTimer = null;
      connectIssueEvents();
    }, delay);
    issueReconnectTimer.unref?.();
  };

  const connectIssueEvents = (): void => {
    if (closed || issueEvents === undefined || issueSubscription !== null) return;
    let next: AdvisorTimerIssueEventSubscription;
    try {
      next = issueEvents.subscribe(repositoryId, (event) => {
        if (closed) return;
        const issueRef = extractBotIssueEventNumber(event, issueEvents.repository);
        if (issueRef !== null) {
          nextIssueReconnectMs = initialReconnectMs;
          triggerWake('issue_changed', issueRef);
        }
      });
    } catch {
      scheduleIssueReconnect();
      return;
    }
    issueSubscription = next;
    const onEnd = () => {
      if (issueSubscription !== next) return;
      issueSubscription = null;
      if (!closed) scheduleIssueReconnect();
    };
    next.done?.then(onEnd, onEnd);
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (issueReconnectTimer !== null) {
      clearTimeout(issueReconnectTimer);
      issueReconnectTimer = null;
    }
    const current = stream;
    stream = null;
    current?.close();
    const currentIssue = issueSubscription;
    issueSubscription = null;
    currentIssue?.close();
    if (waiter !== null) {
      const wake = waiter;
      waiter = null;
      wake();
    }
  };

  if (signal !== undefined) {
    if (signal.aborted) close();
    else signal.addEventListener('abort', close, { once: true });
  }

  connect();
  connectIssueEvents();

  return {
    consumeNextWake(): AdvisorTimerWakeConsumption {
      const seatWake = nextSeatWake;
      const workerChanged = pendingWorkerWake;
      const missed = pendingMissedWake;
      const issueChanged = pendingIssueWake;
      const issueRefs = [...pendingIssueRefs];
      nextSeatWake = null;
      pendingWorkerWake = false;
      pendingMissedWake = false;
      pendingIssueWake = false;
      pendingIssueRefs.clear();
      return {
        wake: seatWake ?? (issueChanged ? 'issue_changed' : null),
        worker_changed: workerChanged,
        missed,
        issue_changed: issueChanged,
        issue_refs: issueRefs,
      };
    },
    waitOrTimeout(ms: number): Promise<void> {
      if (closed || nextSeatWake !== null || pendingWorkerWake || pendingMissedWake || pendingIssueWake) {
        return Promise.resolve();
      }
      if (subscribe !== null && stream === null && reconnectTimer === null) connect();
      if (issueEvents !== undefined && issueSubscription === null && issueReconnectTimer === null) connectIssueEvents();
      return new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          waiter = null;
          resolve();
        }, Math.max(1, ms));
        waiter = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    },
    close,
  };
}

const cycleWakeHubs = new WeakMap<Function, AdvisorTimerWakeHub>();
const cycleTrailingFaultSkip = new WeakMap<Function, boolean>();

export interface AdvisorTimerCycleInput {
  readonly repository_id: number;
  /** Optional `owner/name` repository filter for `subscribeIssueEvents` tests. */
  readonly repository?: string;
  readonly tick: (
    now: Date,
    wake?: AdvisorTimerWakeKind | null,
    wakeContext?: AdvisorTimerTickWakeContext,
  ) => AdvisorTimerTickResultV1 | Promise<AdvisorTimerTickResultV1>;
  readonly log_path: string;
  readonly refresh_ms?: number;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Optional scheduled owner-inbox digest hook (`09:00` / `18:00` local slots; non-fatal on transient errors). */
  readonly run_owner_digest?: (now: Date) => Promise<unknown> | unknown;
  /** Optional `hcEvents` subscriber for tests; defaults to `hcEvents` when `sleep` is omitted. */
  readonly subscribeEvents?: AdvisorTimerEventSubscriber;
  /** Optional `repo-harness.bot-event/v1` issue event subscriber for `<1s` open-issue change wakes (#3833). */
  readonly subscribeIssueEvents?: AdvisorTimerIssueEventSubscriber;
  /** Reconnect delay (ms) after an `hcEvents` stream closes or errors. */
  readonly reconnect_ms?: number;
  /** Optional abort signal that tears down any persistent `hcEvents` hub for this ticker. */
  readonly signal?: AbortSignal;
}

async function runScheduledOwnerDigest(input: AdvisorTimerCycleInput, at: Date): Promise<void> {
  if (input.run_owner_digest === undefined) return;
  try {
    await input.run_owner_digest(at);
  } catch (error) {
    process.stderr.write(`${JSON.stringify({
      ok: false,
      warning: 'owner_digest_failed',
      message: error instanceof Error ? error.message : String(error),
    })}\n`);
  }
}

/**
 * One timer cycle: run the ticker, log every non-`not_due` outcome, and wait up to `refresh_ms`
 * (or until an earlier due/retry instant or `hcEvents` seat transition) so worker drops, advisor
 * completions, and local state changes take effect without a restart.
 */
export async function runAdvisorTimerCycle(input: AdvisorTimerCycleInput): Promise<AdvisorTimerTickResultV1> {
  const now = input.now ?? (() => new Date());
  const refreshMs = Math.max(1, input.refresh_ms ?? AUTOPILOT_STATE_REFRESH_MS);
  const useEventHub = input.subscribeEvents !== undefined || input.subscribeIssueEvents !== undefined || input.sleep === undefined;
  let hub = useEventHub ? cycleWakeHubs.get(input.tick) : undefined;
  const consumed = hub?.consumeNextWake();
  const started = now();
  const wakeContext: AdvisorTimerTickWakeContext | undefined = consumed !== undefined && (
    consumed.issue_changed || consumed.worker_changed || consumed.missed
  )
    ? {
        ...(consumed.issue_changed ? { issue_changed: true, issue_refs: consumed.issue_refs } : {}),
        ...(consumed.worker_changed ? { worker_changed: true } : {}),
        ...(consumed.missed ? { missed: true } : {}),
      }
    : undefined;
  const result = await input.tick(started, consumed?.wake ?? null, wakeContext);
  const isFaultSkipResult = result.outcome === 'skipped'
    && result.reason !== null
    && isAutopilotStallSkipReason(result.reason);
  if (result.outcome !== 'skipped' || (result.reason !== 'not_due' && result.reason !== 'autopilot_off')) {
    appendAdvisorTimerLog(input.log_path, {
      at: now().toISOString(),
      repository_id: input.repository_id,
      outcome: result.outcome,
      terminal: result.terminal,
      reason: result.reason,
      detail: result.detail,
    });
    cycleTrailingFaultSkip.set(input.tick, isFaultSkipResult);
  } else if (result.outcome === 'skipped' && result.reason === 'autopilot_off') {
    const tracked = cycleTrailingFaultSkip.get(input.tick);
    const lastRecord = tracked === undefined ? readLastAdvisorTimerLogRecord(input.log_path) : null;
    const endsFaultStreak = tracked ?? (
      lastRecord !== null
      && lastRecord.outcome === 'skipped'
      && typeof lastRecord.reason === 'string'
      && isAutopilotStallSkipReason(lastRecord.reason)
    );
    if (endsFaultStreak) {
      appendAdvisorTimerLog(input.log_path, {
        at: now().toISOString(),
        repository_id: input.repository_id,
        outcome: result.outcome,
        terminal: result.terminal,
        reason: result.reason,
        detail: result.detail,
      });
    }
    cycleTrailingFaultSkip.set(input.tick, false);
  }
  if (result.outcome === 'error' && result.reason === 'repository_mismatch') {
    if (hub !== undefined) {
      hub.close();
      cycleWakeHubs.delete(input.tick);
    }
    throw new AdvisorTimerError(result.detail ?? 'advisor timer repository label does not match checkout repository');
  }
  await runScheduledOwnerDigest(input, started);
  const completedMs = now().getTime();
  const refreshAt = completedMs + refreshMs;
  const dueAt = result.next_due_ms !== null && result.next_due_ms > 0
    ? started.getTime() + result.next_due_ms
    : null;
  const wakeAt = dueAt !== null && dueAt < refreshAt
    ? Math.max(dueAt, completedMs + 1)
    : refreshAt;
  const waitMs = Math.max(1, wakeAt - completedMs);
  if (useEventHub) {
    if (hub === undefined) {
      const subscribe: AdvisorTimerEventSubscriber | null = input.subscribeEvents !== undefined
        ? input.subscribeEvents
        : input.sleep === undefined
          ? ((labels, onItem) => hcEvents(labels, onItem))
          : null;
      hub = createAdvisorTimerWakeHub(
        input.repository_id,
        subscribe,
        input.reconnect_ms ?? ADVISOR_TIMER_EVENT_RECONNECT_MS,
        input.signal,
        input.subscribeIssueEvents !== undefined
          ? { subscribe: input.subscribeIssueEvents, repository: input.repository }
          : undefined,
      );
      cycleWakeHubs.set(input.tick, hub);
    }
    await hub.waitOrTimeout(waitMs);
  } else {
    const sleep = input.sleep ?? sleepFor;
    await sleep(waitMs);
  }
  return result;
}

/** The repository id of the advisor-timer terminal that runs this process. `--watch` runs only there, so doctor sees it. */
export function advisorTimerTerminalRepository(host: AdvisorTimerHostPortsV1): number {
  const own = host.ownTerminal();
  const refuse = (why: string) => new AdvisorTimerError(`--watch runs only in the hc terminal that \`${ADVISOR_TIMER_START_COMMAND}\` opens (${why})`);
  if (own.status === 'failed') throw refuse(own.detail);
  if (own.repository === null || !/^[1-9][0-9]*$/u.test(own.repository)) {
    throw refuse(`terminal ${own.address} does not carry a valid repository label`);
  }
  verifiedWatchHosts.add(host);
  return Number(own.repository);
}

/**
 * Start the advisor timer of one repository unless a live one runs.
 * Holds an exclusive lock in the git common directory from the live check until `hc run` returns
 * so concurrent starts (such as startup + `/clear` or a manual start) yield one live timer.
 */
export function startAdvisorTimer(input: {
  readonly repository_id: number;
  readonly repo_root: string;
  readonly cli: readonly [string, ...string[]];
  readonly host: AdvisorTimerHostPortsV1;
  readonly digest_times?: readonly [string, string];
  readonly env?: NodeJS.ProcessEnv;
}): { readonly address: string; readonly started: boolean } {
  const refuse = (detail: string) => new AdvisorTimerError(`hc did not start the advisor timer: ${detail}`);
  const envTimesRaw = (input.env ?? process.env)[OWNER_DIGEST_TIMES_ENV_KEY]?.trim();
  const digestTimes = input.digest_times !== undefined
    ? parseDigestTimes(input.digest_times)
    : envTimesRaw !== undefined && envTimesRaw !== ''
      ? parseDigestTimes(envTimesRaw)
      : undefined;
  let commonDir: string;
  try {
    commonDir = resolveGitCommonDirectory(input.repo_root);
  } catch (error) {
    throw refuse(`cannot resolve git common directory: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return withExclusiveDirectoryLock(commonDir, ADVISOR_TIMER_LOCK_RELATIVE_PATH, () => {
      const read = input.host.timers(input.repository_id);
      if (read.status === 'failed') throw refuse(read.detail);
      const live = read.timers.find(timer => timer.state === 'live');
      if (live !== undefined) return { address: live.address, started: false };
      const argv: readonly [string, ...string[]] = [
        ...input.cli,
        'board',
        'advisor-timer',
        '--watch',
        ...(digestTimes === undefined ? [] : ['--times', digestTimes.join(',')]),
      ];
      const started = input.host.startTimer(input.repository_id, input.repo_root, argv);
      if (started.status === 'failed') throw refuse(started.detail);
      return { address: started.address, started: true };
    });
  } catch (error) {
    if (error instanceof AdvisorTimerError || error instanceof OwnerInboxError) throw error;
    throw refuse(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Read-only doctor check for the repository advisor timer (#3762, #3829).
 * Queries hc first and returns `na` without any GitHub call when no timer and no live orchestrator exist.
 * Reports `ok` when this repository's timer is live with < 2 trailing fault skips, `warn` when >= 2 trailing
 * fault/stall skips occurred in the timer log, `warn` with `rh board advisor-timer start` when a live
 * orchestrator exists for this repository without a live timer, `na` without hc or without a live orchestrator,
 * and `warn` with `hc_unavailable` when hc fails to answer.
 */
export function advisorTimerDoctorCheck(
  host: AdvisorTimerHostPortsV1,
  repositoryId: () => number | null,
  env: NodeJS.ProcessEnv = process.env,
): { id: string; describe: string; status: 'ok' | 'warn' | 'na'; detail: string } {
  const id = 'board-advisor-timer';
  const describe = 'Board advisor timer';
  const timers = host.timers();
  if (timers.status === 'failed') {
    if (timers.reason === 'hc_missing') return { id, describe, status: 'na', detail: 'hc is not installed.' };
    return { id, describe, status: 'warn', detail: 'hc did not answer, so the advisor timer state is unknown (hc_unavailable).' };
  }
  const orchestrators = host.liveOrchestratorRepositories();
  if (orchestrators.status === 'failed') {
    if (orchestrators.reason === 'hc_missing') return { id, describe, status: 'na', detail: 'hc is not installed.' };
    return { id, describe, status: 'warn', detail: 'hc did not answer, so the advisor timer state is unknown (hc_unavailable).' };
  }
  const liveTimers = timers.timers.filter(entry => entry.state === 'live');
  if (liveTimers.length === 0 && orchestrators.repositories.length === 0) {
    return { id, describe, status: 'na', detail: 'No live orchestrator seat was found.' };
  }
  let local: number | null;
  try { local = repositoryId(); } catch (error) {
    if (!(error instanceof BoardCollectError)) throw error;
    return { id, describe, status: 'warn', detail: `The GitHub repository id of this checkout is unknown, so its advisor timer state is unknown (repository_unknown): ${error.message}` };
  }
  if (local === null) {
    return { id, describe, status: 'na', detail: 'This checkout has no GitHub remote, so it has no advisor timer.' };
  }
  const repository = String(local);
  const repoLiveTimers = liveTimers.filter(entry => entry.repository === repository);
  if (repoLiveTimers.length > 0) {
    const liveDetail = `The advisor timer of repository ${repository} is live (${repoLiveTimers.map(entry => entry.address).join(', ')}).`;
    const stall = checkAdvisorTimerLogStall(local, env);
    if (stall !== null) {
      return {
        id,
        describe,
        status: 'warn',
        detail: formatAdvisorTimerDoctorStallDetail(liveDetail, stall),
      };
    }
    return { id, describe, status: 'ok', detail: liveDetail };
  }
  if (orchestrators.repositories.includes(repository)) {
    return {
      id,
      describe,
      status: 'warn',
      detail: `The advisor timer of repository ${repository} is not live (advisor_timer_stopped). Run in the checkout of repository ${repository}: ${ADVISOR_TIMER_START_COMMAND}`,
    };
  }
  return { id, describe, status: 'na', detail: `No live orchestrator seat was found for repository ${repository}.` };
}
