import {
  appendFileSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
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
  advisorTickCadenceMinutes,
  autopilotQuotaProblem,
  isAutopilotEnabled,
  lastAdvisorTickAtMs,
  nextAdvisorTickAtMs,
  planAdvisorTimerTick,
  type AdvisorParentsAuthorityV1,
  type AutopilotStateV1,
} from '../../core/board/autopilot';
import {
  ADVISOR_STALL_THRESHOLD,
  classifyAdvisorTimerSeatEvent,
  classifyStandaloneCandidateMetadata,
  classifyStandaloneCandidateStructural,
  diffOpenIssuesSinceTick,
  extractBotIssueEventNumber,
  filterReadyStandaloneCandidates,
  formatAdvisorStallNotice,
  formatCapacityReadyNotice,
  isAdvisorStallSkipReason,
  isOrchestratorSettled,
  isTimerSelfPostEcho,
  resolveLiveOrchestratorSeat,
  validateBotEventEnvelope,
  type AdvisorTimerWakeKind,
  type OpenIssueStampV1,
  type StandaloneEvaluatedCandidateV1,
  type StandaloneIntakeScanResultV1,
} from '../../core/board/autopilot-tick-delivery';
import { bodyLinks, type BoardHostPortsV1, type BoardSeatTerminalReadV1 } from '../../core/board/board';
import { busyRepositoryWorkerCount } from '../../core/board/desk';
import { DispatchError, planDispatch } from '../../core/board/dispatch';
import { readMergeHold, readParkedItem } from '../../core/board/merge';
import type { BoardParentV1 } from '../../core/board/parents';
import type { SeatOverridesV1 } from '../../core/board/seat-overrides';
import { seatAccountQuotas, type SeatAccountQuotas } from '../../core/board/seat-routing';
import { isWorkerSeat, type SeatId, type SeatsConfigV1 } from '../../core/board/seats-settings';
import {
  BOARD_PAGE,
  BoardSourceError,
  decodeStandaloneCandidateDetail,
  decodeStandaloneOpenIssuesMetadataPage,
  issueClaim,
  type BoardCommentPageV1,
  type BoardOpenIssueSummaryV1,
  type BoardStandaloneIssueMetadataV1,
} from '../../core/board/source';
import type { BoardParentsReadWithRepositoryV1 } from './parents';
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
import type { AutopilotStateReadV1 } from './autopilot-store';
import { BoardCollectError, readGhJson, readIssueComments, readParent, type GhCallResult } from './collect';
import { BLOCKED_BY, COMMENTS } from './collect-github';
import { readDefaultGitHubRepository } from './triage-apply';

/**
 * Resident per-repository advisor dispatch-plan timer (#3762, #3794). Runs in its own hc terminal with
 * `repo-harness.service=advisor-timer` and `repo-harness.repository=<id>`, wakes from live `hcEvents`
 * plus periodic ticks, emits zero-token `[rh-notice] capacity-ready` wakeups to settled orchestrator,
 * reconciles `attention-watch` for active open parents, escalates `[rh-attention] P1 advisor-stall`
 * after repeated skips, and continues across transient board, quota or state read failures with bounded retries.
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

export interface AdvisorTimerPortsV1 extends AttentionQuotaPorts {
  readonly readState: () => AutopilotStateReadV1;
  readonly recordTick: (now: Date) => AutopilotStateReadV1;
  readonly readParents: () => BoardParentsReadWithRepositoryV1;
  readonly seatTerminals: (repositoryId: string) => ReturnType<BoardHostPortsV1['seatTerminals']>;
  readonly isAdvisorInReset: (repositoryId: number, nowMs?: number) => boolean;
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
  let lastIssuePollAtMs: number | null = null;
  let pendingIssueChange = false;
  const deliveredIssueStamps = new Map<number, OpenIssueStampV1>();
  const pendingEventIssueRefs = new Set<number>();
  let previousBusy: number | null = null;
  let earlyTickAtMs: number | null = null;
  let pendingCapacityPulse = false;
  let consecutiveAdvisorStalls = 0;
  let stallAlerted = false;
  let reconciledOnStartup = false;
  let commonDir: string | null = null;
  const readTerminals = () => input.ports.seatTerminals(String(input.repository_id));
  const liveWatchHost = verifiedWatchHosts.has(input.host);

  const readIssueThread = input.ports.readIssueThread ?? (liveWatchHost
    ? (repository: string, issue: number) => readIssueComments({ repo_root: input.repo_root }, repository, issue)
    : undefined);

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

  const recordDeliveredIssueStamps = (openIssues: readonly BoardOpenIssueSummaryV1[]): void => {
    deliveredIssueStamps.clear();
    for (const issue of openIssues) {
      deliveredIssueStamps.set(issue.number, snapshotStampOf(withBodyDigest(issue)));
    }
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
    observedParents?: AdvisorTimerParentsAuthorityV1,
  ): Promise<void> => {
    if (!pendingCapacityPulse || (readReadyUnits === undefined && readReadyStandaloneIssues === undefined)) return;
    const busy = busyRepositoryWorkerCount(terminals);
    if (busy >= state.target_parallel_workers) {
      pendingCapacityPulse = false;
      return;
    }
    const orchestrator = resolveLiveOrchestratorSeat(terminals);
    if (orchestrator === null || !isOrchestratorSettled(orchestrator)) return;
    const parents = observedParents ?? readAdvisorParentsAuthority(input.ports.readParents);
    if (parents.status !== 'observed' || parents.repository_id !== input.repository_id) {
      pendingCapacityPulse = false;
      return;
    }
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
      if (sent.status === 'sent' || sent.status === 'unknown') pendingCapacityPulse = false;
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
      if (sent.status === 'sent' || sent.status === 'unknown') pendingCapacityPulse = false;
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
  ): { readonly earlyDueAtMs: number | null; readonly terminals: ReturnType<BoardHostPortsV1['seatTerminals']> } => {
    const terminals = readTerminals();
    if (terminals.status !== 'observed') return { earlyDueAtMs: null, terminals };
    const busy = busyRepositoryWorkerCount(terminals.terminals);
    const dropped = previousBusy !== null && previousBusy > busy;
    previousBusy = busy;
    if (busy >= state.target_parallel_workers) {
      earlyTickAtMs = null;
      pendingCapacityPulse = false;
      return { earlyDueAtMs: null, terminals };
    }
    if (dropped) pendingCapacityPulse = true;
    const earliest = nextAdvisorTickAtMs(state, lastSentAtMs, ADVISOR_EARLY_TICK_INTERVAL_MS);
    if (earlyTickAtMs !== null && earlyTickAtMs < earliest) earlyTickAtMs = null;
    // Preserve worker drop edges observed during cooldown so the early tick fires once cooldown elapses.
    if (dropped) {
      const scheduled = Math.max(nowMs, earliest);
      earlyTickAtMs = earlyTickAtMs === null ? scheduled : Math.min(earlyTickAtMs, scheduled);
    }
    if (earlyTickAtMs !== null && earlyTickAtMs >= regularDueAtMs) earlyTickAtMs = null;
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
      if ((wake === 'issue_changed' || wakeContext?.issue_changed === true) && lastDeliveredMs !== null) {
        pendingIssueChange = true;
      }
      if (lastDeliveredMs !== null && wakeContext?.issue_refs !== undefined) {
        for (const issueNumber of wakeContext.issue_refs) pendingEventIssueRefs.add(issueNumber);
      }
      const enabled = isAutopilotEnabled(state);
      const regularDueAtMs = nextAdvisorTickAtMs(state, lastSentAtMs);
      let earlyDueAtMs: number | null = null;
      let preReadTerminals: ReturnType<BoardHostPortsV1['seatTerminals']> | null = null;
      if (!enabled || nowMs >= regularDueAtMs) {
        if (!enabled) {
          previousBusy = null;
          pendingCapacityPulse = false;
        }
        earlyTickAtMs = null;
      } else {
        const observed = observeEarlyTick(state, nowMs, regularDueAtMs);
        earlyDueAtMs = observed.earlyDueAtMs;
        preReadTerminals = observed.terminals;
        if (observed.terminals.status === 'observed') {
          await emitCapacityReadyIfEligible(state, observed.terminals.terminals);
        }
      }
      let dueAtMs = earlyDueAtMs ?? regularDueAtMs;
      let tickKind: 'early' | 'regular' = earlyDueAtMs === null ? 'regular' : 'early';
      const cadenceMsForKey = advisorTickCadenceMinutes(state) * 60_000;
      const baseScheduleKey = `${tickKind}:${enabled}:${cadenceMsForKey}:${state.last_advisor_tick_at ?? ''}:${lastSentAtMs ?? ''}`;
      const earlyCheckKey = `early:${enabled}:${cadenceMsForKey}:${state.last_advisor_tick_at ?? ''}:${lastSentAtMs ?? ''}`;
      const isEarlyDeferredNow = deferred !== null && deferred.scheduleKey === earlyCheckKey && nowMs < deferred.retryAtMs;
      const isDeferredNow = deferred !== null
        && (deferred.scheduleKey === baseScheduleKey || isEarlyDeferredNow)
        && nowMs < deferred.retryAtMs;
      let preReadParents: AdvisorTimerParentsAuthorityV1 | null = null;
      if (isDeferredNow && (pendingIssueChange || isEarlyDeferredNow) && nowMs < regularDueAtMs) {
        tickKind = 'early';
      } else if (!isDeferredNow && lastDeliveredMs !== null && nowMs < dueAtMs) {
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
              dueAtMs = nowMs;
              tickKind = 'early';
            } else {
              pendingIssueChange = false;
            }
          } else if (pendingIssueChange) {
            dueAtMs = nowMs;
            tickKind = 'early';
          }
        }
      }
      const schedule = checkAdvisorTimerSchedule(state, nowMs, deferred, dueAtMs, lastSentAtMs, tickKind);
      if (!schedule.ready) {
        if (schedule.clearDeferred) deferred = null;
        // Observe worker-slot drops for capacity-ready even when a regular tick is deferred (e.g. advisor busy/in reset).
        if (enabled && (readReadyUnits !== undefined || readReadyStandaloneIssues !== undefined) && nowMs >= regularDueAtMs) {
          preReadTerminals = readTerminals();
          if (preReadTerminals.status === 'observed') {
            const busy = busyRepositoryWorkerCount(preReadTerminals.terminals);
            const dropped = previousBusy !== null && previousBusy > busy;
            previousBusy = busy;
            if (busy >= state.target_parallel_workers) pendingCapacityPulse = false;
            else if (dropped) pendingCapacityPulse = true;
            await emitCapacityReadyIfEligible(state, preReadTerminals.terminals, preReadParents ?? undefined);
          }
        }
        // Reconcile active attention-watch processes on startup even if the first cycle is not due.
        if (reconcileAttentionWatch !== undefined && !reconciledOnStartup) {
          const startupParents = preReadParents ?? readAdvisorParentsAuthority(input.ports.readParents);
          if (startupParents.status === 'observed' && startupParents.repository_id === input.repository_id) {
            reconcileActiveWatchers(startupParents.parent_details, preReadTerminals ?? readTerminals());
          }
        }
        if (deferred === null && lastDeliveredMs !== null && schedule.result.next_due_ms !== null) {
          const nextIssuePollMs = Math.max(1, (lastIssuePollAtMs ?? lastDeliveredMs) + ISSUE_CHANGE_POLL_MS - nowMs);
          if (nextIssuePollMs < schedule.result.next_due_ms) {
            return { ...schedule.result, next_due_ms: nextIssuePollMs };
          }
        }
        return schedule.result;
      }
      const { scheduleKey, cadenceMs } = schedule;
      deferred = null;
      const retryLimitMs = tickKind === 'early' ? regularDueAtMs - nowMs : Infinity;
      const deferMs = Math.min(AUTOPILOT_BUSY_RETRY_MS, cadenceMs, retryLimitMs);

      const parents = preReadParents ?? readAdvisorParentsAuthority(input.ports.readParents);
      if (parents.status === 'unavailable') {
        deferred = { scheduleKey, retryAtMs: nowMs + deferMs, reason: 'board_unavailable' };
        return { outcome: 'skipped', terminal: null, reason: 'board_unavailable', detail: parents.reason, next_due_ms: deferMs };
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
      const issueDiff = diffRealOpenIssues(parents, lastDeliveredMs);
      const parentsAuthority: AdvisorParentsAuthorityV1 = {
        status: 'observed',
        repository: parents.repository,
        parents: parents.parents,
        ...(issueDiff.new_issues.length > 0 ? { new_issues: issueDiff.new_issues } : {}),
        ...(issueDiff.changed_issues.length > 0 ? { changed_issues: issueDiff.changed_issues } : {}),
      };

      const quota = await readAutopilotQuotaAuthority(input.ports.readQuota);
      const advisorResetAt = quota.status === 'observed'
        ? seatQuotaResetLookup(input.ports.readSeats(), quota.report, nowMs)('advisor') ?? null
        : null;
      const quotaIssue = autopilotQuotaProblem(quota);
      if (quotaIssue !== null && advisorResetAt === null) {
        if (reconcileAttentionWatch !== undefined) reconcileActiveWatchers(parents.parent_details, readTerminals());
        deferred = { scheduleKey, retryAtMs: nowMs + deferMs, reason: quotaIssue.reason };
        return { outcome: 'skipped', terminal: null, reason: quotaIssue.reason, detail: quotaIssue.detail, next_due_ms: deferMs };
      }

      const terminals = readTerminals();
      reconcileActiveWatchers(parents.parent_details, terminals);
      if (enabled && terminals.status === 'observed') {
        const busy = busyRepositoryWorkerCount(terminals.terminals);
        const dropped = previousBusy !== null && previousBusy > busy;
        previousBusy = busy;
        if (busy >= state.target_parallel_workers) {
          pendingCapacityPulse = false;
        } else if (dropped) {
          pendingCapacityPulse = true;
        }
        await emitCapacityReadyIfEligible(state, terminals.terminals, parents);
        if (tickKind === 'early' && !pendingIssueChange && busy >= state.target_parallel_workers) {
          earlyTickAtMs = null;
          return { outcome: 'skipped', terminal: null, reason: 'not_due', detail: null, next_due_ms: regularDueAtMs - nowMs };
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
      });
      if (plan.action === 'skip') {
        if (isAdvisorStallSkipReason(plan.reason)) {
          consecutiveAdvisorStalls += 1;
          if (consecutiveAdvisorStalls >= ADVISOR_STALL_THRESHOLD && !stallAlerted && terminals.status === 'observed') {
            const orchestrator = resolveLiveOrchestratorSeat(terminals.terminals);
            if (orchestrator !== null) {
              const notice = formatAdvisorStallNotice({
                repository_id: input.repository_id,
                consecutive_skips: consecutiveAdvisorStalls,
                reason: plan.reason,
                terminal: plan.terminal,
                detail: plan.detail,
              });
              const escalated = input.host.send(orchestrator.address, notice);
              if (escalated.status === 'sent' || escalated.status === 'unknown') stallAlerted = true;
            }
          }
        } else {
          consecutiveAdvisorStalls = 0;
          stallAlerted = false;
        }
        const retryMs = Math.min(plan.next_due_ms ?? deferMs, retryLimitMs);
        deferred = { scheduleKey, retryAtMs: nowMs + retryMs, reason: plan.reason };
        return { outcome: 'skipped', terminal: plan.terminal, reason: plan.reason, detail: plan.detail, next_due_ms: retryMs };
      }
      consecutiveAdvisorStalls = 0;
      stallAlerted = false;
      lock.assertOwned();
      const delivered = deliverAutopilotTick(input.host, input.ports.recordTick, plan, now, deferMs, () => {
        lastSentAtMs = nowMs;
        lastDeliveredAdvisorTerminal = plan.terminal;
        lastIssuePollAtMs = nowMs;
        pendingIssueChange = false;
        earlyTickAtMs = null;
        recordDeliveredIssueStamps(parents.open_issues);
      });
      if (delivered.outcome === 'sent' || delivered.outcome === 'unknown') {
        lastDeliveredAdvisorTerminal = plan.terminal;
        lastIssuePollAtMs = nowMs;
        pendingIssueChange = false;
        recordDeliveredIssueStamps(parents.open_issues);
      }
      if (delivered.outcome === 'send_failed') deferred = { scheduleKey, retryAtMs: nowMs + deferMs, reason: delivered.reason ?? 'send_failed' };
      return delivered;
    } catch (error) {
      if (error instanceof ExclusiveLockContentionError) {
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
  let nextSeatWake: AdvisorTimerSeatWakeKind | null = null;
  let pendingIssueWake = false;
  const pendingIssueRefs = new Set<number>();
  let waiter: (() => void) | null = null;

  const triggerWake = (kind: AdvisorTimerWakeKind, issueRef?: number | null): void => {
    if (closed) return;
    if (kind === 'issue_changed') {
      pendingIssueWake = true;
      if (issueRef !== undefined && issueRef !== null) pendingIssueRefs.add(issueRef);
    } else {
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
      for (const terminal of item.terminals) {
        if (terminal.labels[RH_LABEL.service] === undefined) {
          terminalSeats.set(terminal.address, terminal.labels[RH_LABEL.seat]);
        }
      }
      if (item.type === 'missed' || connectedOnce) triggerWake('missed');
      connectedOnce = true;
      return;
    }
    if (item.seq <= snapshotSeq || item.data === null) return;
    const { terminal: address, event, data } = item;
    if (event === 'created') {
      const { service, seat } = extractSeatLabel(data.labels);
      if (!service) terminalSeats.set(address, seat);
      return;
    }
    if (event === 'labels') {
      const rawLabels = data.labels ?? (typeof data.record === 'object' && data.record !== null
        ? (data.record as Record<string, unknown>).labels
        : undefined);
      const { service, seat } = extractSeatLabel(rawLabels);
      if (service) terminalSeats.delete(address);
      else terminalSeats.set(address, seat);
      return;
    }
    const seat = terminalSeats.get(address);
    if (event === 'removed') terminalSeats.delete(address);
    const kind = classifyAdvisorTimerSeatEvent(seat, event, extractEventStatusState(event, data));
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
      const issueChanged = pendingIssueWake;
      const issueRefs = [...pendingIssueRefs];
      nextSeatWake = null;
      pendingIssueWake = false;
      pendingIssueRefs.clear();
      return {
        wake: seatWake ?? (issueChanged ? 'issue_changed' : null),
        issue_changed: issueChanged,
        issue_refs: issueRefs,
      };
    },
    waitOrTimeout(ms: number): Promise<void> {
      if (closed || nextSeatWake !== null || pendingIssueWake) return Promise.resolve();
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
  /** Optional `hcEvents` subscriber for tests; defaults to `hcEvents` when `sleep` is omitted. */
  readonly subscribeEvents?: AdvisorTimerEventSubscriber;
  /** Optional `repo-harness.bot-event/v1` issue event subscriber for `<1s` open-issue change wakes (#3833). */
  readonly subscribeIssueEvents?: AdvisorTimerIssueEventSubscriber;
  /** Reconnect delay (ms) after an `hcEvents` stream closes or errors. */
  readonly reconnect_ms?: number;
  /** Optional abort signal that tears down any persistent `hcEvents` hub for this ticker. */
  readonly signal?: AbortSignal;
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
  const result = await input.tick(
    started,
    consumed?.wake ?? null,
    consumed?.issue_changed ? { issue_changed: true, issue_refs: consumed.issue_refs } : undefined,
  );
  if (result.outcome !== 'skipped' || result.reason !== 'not_due') {
    appendAdvisorTimerLog(input.log_path, {
      at: now().toISOString(),
      repository_id: input.repository_id,
      outcome: result.outcome,
      terminal: result.terminal,
      reason: result.reason,
      detail: result.detail,
    });
  }
  if (result.outcome === 'error' && result.reason === 'repository_mismatch') {
    if (hub !== undefined) {
      hub.close();
      cycleWakeHubs.delete(input.tick);
    }
    throw new AdvisorTimerError(result.detail ?? 'advisor timer repository label does not match checkout repository');
  }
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
}): { readonly address: string; readonly started: boolean } {
  const refuse = (detail: string) => new AdvisorTimerError(`hc did not start the advisor timer: ${detail}`);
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
      const started = input.host.startTimer(input.repository_id, input.repo_root, [...input.cli, 'board', 'advisor-timer', '--watch']);
      if (started.status === 'failed') throw refuse(started.detail);
      return { address: started.address, started: true };
    });
  } catch (error) {
    if (error instanceof AdvisorTimerError) throw error;
    throw refuse(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Read-only doctor check for the repository advisor timer (#3762).
 * Queries hc first and returns `na` without any GitHub call when no timer and no live orchestrator exist.
 * Reports `ok` when this repository's timer is live, `warn` with `rh board advisor-timer start` when a live
 * orchestrator exists for this repository without a live timer, `na` without hc or without a live orchestrator,
 * and `warn` with `hc_unavailable` when hc fails to answer.
 */
export function advisorTimerDoctorCheck(
  host: AdvisorTimerHostPortsV1,
  repositoryId: () => number | null,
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
    return { id, describe, status: 'ok', detail: `The advisor timer of repository ${repository} is live (${repoLiveTimers.map(entry => entry.address).join(', ')}).` };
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
