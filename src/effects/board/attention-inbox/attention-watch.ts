import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { advanceA22ProbeObservations, evaluateBoardAttention, reviewSeatTerminalFinished, type A22ProbeObservationV1 } from '../../../core/board/attention';
import { isTaskSeat } from '../../../core/board/seats-dispatch/desk';
import {
  ADVISOR_CAP_SPAN_MS, attentionBaseFindingKey, attentionFindingKey, deliveryTiming, liveSeatTerminals, planAttentionDeliveries,
  type AttentionHostPortsV1, type AttentionSentEntryV1, type AttentionSentV1,
} from '../../../core/board/attention-inbox/attention-delivery';
import type { AutopilotQuotaAuthorityV1 } from '../../../core/board/autopilot';
import type { BoardHostPortsV1, BoardV1 } from '../../../core/board/board-contract';
import { hcStatusClass, liveSeats } from '../../../core/board/seats-dispatch/desk';
import { nextOwnerQuestionDefaultDueMs } from '../../../core/board/acceptance-gate/merge';
import {
  ATTENTION_FINDING_EVENT_KIND,
  buildAttentionFindingNotifyEvent,
  findingTouchesI1OrI2,
  mergeNotifyChannelProgress,
  notifyContentSha256,
  reusableSentChunks,
  shouldNotifyHumanChannel,
} from '../../../core/board/attention-inbox/owner-inbox';
import { contextReports, joinStatuses, reportStatus } from '../../../core/board/acceptance-gate/review-required-checks';
import { isReviewSeat, isSeatId, type SeatId } from '../../../core/board/seats-settings';
import { BoardSourceError } from '../../../core/board/source';
import { obj } from '../../../core/board/source-primitives';
import { decodeRestCheckRun } from '../../../core/board/source-pull-request';
import type { NotifyChannel } from '../../../core/decision/notify-relay-record';
import { isBlockingSeverity, type ReviewSeverity } from '../../../core/review/finding-severity';
import { repoHarnessHome } from '../../repo-harness-home';
import { readAutopilotSeatsAndQuota, seatQuotaResetLookup, type AttentionQuotaPorts } from './attention-autopilot';
import type { AttentionEngineActLogV1, AttentionEngineNoticeV1, AttentionEngineRunner } from './attention-engine';
import {
  appendAttentionLog,
  deliverAttentionWindow,
  notifyReviewReceipts,
  reviewWindow,
  sleepFor,
  sleepThroughWindow,
  waitForAttentionWindow,
  type AttentionEventSubscriber,
  type AttentionWindowTick,
  type ReviewWindowNoticeV1,
} from './attention-window';
import { BoardCollectError, GhOutputLimitError, runGhAsync, type ConcurrencyLimiter, type GhAsyncRunner, type GhCallResult } from '../collect-gh';
import { readRestCheckRunRollup } from '../board-snapshot/collect-pull-requests';
import type { OwnerQuestionDefaultOutcomeV1 } from './owner-question-defaults';
import type { OwnerDigestNotify } from './owner-inbox';
import { REVIEW_LOCK_CONTENTION_MESSAGE, withReviewLock, type ReviewLockedBoardInput, type ReviewObserver } from '../acceptance-gate/review';

/**
 * Each Supervisor window reads the board once, runs the attention rules, sends
 * the findings to the mailbox, waits for a seat transition, check
 * change or window deadline, and appends findings and send attempts to its log.
 * Recoverable board read errors (`BoardCollectError` except
 * `GhOutputLimitError`, and `BoardSourceError`) back off `1m -> 5m -> 15m`
 * and emit one `[rh-attention] P1 watcher-collect-error` notice on the 3rd
 * consecutive failure; `GhOutputLimitError` remains fatal.
 */
export class AttentionWatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttentionWatchError';
  }
}

export const attentionStartCommand = (parent: number): string => `rh board attention start --parent ${parent}`;

export function attentionLogPath(repositoryId: number, parent: number, env: NodeJS.ProcessEnv = process.env): string {
  return join(repoHarnessHome(env), 'board', `attention-${repositoryId}-${parent}.jsonl`);
}

export type AttentionSendOutcome = 'sent' | 'send_failed' | 'skipped_blocked' | 'terminal_ended';

/** One log line. The log is append-only; the weekly threshold review reads it. */
export type AttentionLogRecordV1 = { readonly at: string; readonly window: string; readonly parent: number } & (
  | { readonly kind: 'wake'; readonly reason: 'check' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'finding'; readonly rule: string; readonly route: string; readonly message: string }
  | { readonly kind: 'review'; readonly pr: number | null; readonly seat: string | null; readonly outcome: 'started' | 'refused'; readonly detail: string | null }
  | { readonly kind: 'review_collect'; readonly line: ReviewCollectLine }
  | { readonly kind: 'owner_question_default'; readonly outcome: OwnerQuestionDefaultOutcomeV1 }
  | { readonly kind: 'engine'; readonly act: AttentionEngineActLogV1 }
  | { readonly kind: 'skip'; readonly route: string; readonly reason: string }
  | { readonly kind: 'send'; readonly route: string; readonly terminal: string; readonly rules: readonly string[]; readonly outcome: AttentionSendOutcome; readonly detail: string | null }
);

/** Parent windows in the last 24 hours with an advisor send, across all logs of the repository. */
export function advisorWakes(path: string, now: Date): number {
  const directory = dirname(path);
  const name = basename(path);
  const prefix = name.slice(0, name.lastIndexOf('-') + 1);
  let files: string[];
  try { files = readdirSync(directory); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  const since = now.getTime() - ADVISOR_CAP_SPAN_MS;
  let wakes = 0;
  for (const file of files.filter(file => file.startsWith(prefix) && file.endsWith('.jsonl'))) {
    const text = readFileSync(join(directory, file), 'utf8');
    // Different parents can start a window at the same time.
    const windows = new Set<string>();
    for (const line of text.split('\n').filter(Boolean)) {
      const record = JSON.parse(line) as AttentionLogRecordV1;
      if (record.kind === 'send' && record.route === 'advisor' && record.outcome === 'sent' && Date.parse(record.at) > since) windows.add(record.window);
    }
    wakes += windows.size;
  }
  return wakes;
}

export const REVIEW_COLLECT_TICK_MS = 30_000;

export type ReviewCollectLine =
  | { readonly kind: 'published'; readonly pr: number; readonly seat: string; readonly record_url: string }
  | { readonly kind: 'fail_held'; readonly pr: number; readonly seat: string; readonly terminal: string; readonly blocking: number }
  | { readonly kind: 'seat_stuck'; readonly pr: number; readonly seat: string; readonly terminal: string; readonly status: string }
  | { readonly kind: 'refused'; readonly pr: number; readonly seat: string; readonly terminal: string; readonly error: string };

type ReadReceipt = {
  readonly receipt: { readonly verdict: 'PASS' | 'FAIL'; readonly findings: readonly { readonly severity: ReviewSeverity }[] };
};

type PublishedReceipt = { readonly record_url: string };

export interface ReviewCollectPorts<T extends ReadReceipt = ReadReceipt> {
  readonly terminals: () => readonly { readonly address: string; readonly seat: string; readonly pr: number | null; readonly status: string | null; readonly status_ms: number | null }[];
  readonly read: (terminal: string, pr: number) => T;
  readonly publish: (terminal: string, pr: number, read: T) => PublishedReceipt | Promise<PublishedReceipt>;
  readonly errorCode: (error: unknown) => string | null;
}

/** Handle each completion or error/blocked transition once. A new status timestamp can carry a new receipt or error after recovery. */
export async function* collectFinishedReviews<T extends ReadReceipt>(
  ports: ReviewCollectPorts<T>,
  handled: Set<string>,
  board?: Pick<BoardV1, 'pull_requests'> | null,
): AsyncIterableIterator<ReviewCollectLine> {
  for (const { address, seat, pr, status, status_ms } of ports.terminals()) {
    if (pr === null) continue;
    const word = hcStatusClass(status);
    if (word === 'error' || word === 'blocked') {
      if (board == null) continue;
      const key = `${address}:${word}:${status_ms}`;
      if (handled.has(key) || handled.has(address)) continue;
      handled.add(key);
      if (reviewSeatTerminalFinished(board, { seat, pr, status_ms })) continue;
      yield { kind: 'seat_stuck', pr, seat, terminal: address, status: status ?? word };
      continue;
    }
    if (word !== 'done' && word !== 'idle') continue;
    const key = `${address}:${status_ms}`;
    if (handled.has(key) || handled.has(address)) continue;
    handled.add(key);
    try {
      const read = ports.read(address, pr);
      if (read.receipt.verdict === 'FAIL') {
        const blocking = read.receipt.findings.filter(finding => isBlockingSeverity(finding.severity)).length;
        yield { kind: 'fail_held', pr, seat, terminal: address, blocking };
      } else {
        const published = await ports.publish(address, pr, read);
        yield { kind: 'published', pr, seat, record_url: published.record_url };
      }
    } catch (error) {
      const code = ports.errorCode(error);
      if (code === null) throw error;
      // An incomplete or unknown GitHub write needs manual inspection, even if the seat status changes.
      if (code === 'review_publish_partial' || code === 'review_publish_unknown') handled.add(address);
      yield { kind: 'refused', pr, seat, terminal: address, error: code };
    }
  }
}

interface AttentionReviewTick {
  readonly lines: AsyncIterable<ReviewCollectLine>;
  readonly orchestrators: readonly string[];
}

/** Discover seats from hc on every tick. The publisher makes its own live GitHub checks for PASS. */
export function attentionReviewCollector<T extends ReadReceipt>(repositoryId: number, parent: number, host: BoardHostPortsV1, receipt: Omit<ReviewCollectPorts<T>, 'terminals'>): (board?: Pick<BoardV1, 'pull_requests'> | null) => AttentionReviewTick {
  const handled = new Set<string>();
  return (board) => {
    const observed = host.seatTerminals(String(repositoryId));
    const live = observed.status === 'observed' ? observed.terminals.filter(terminal => terminal.state === 'live') : [];
    const orchestrators = live.filter(terminal => terminal.labels.seat === 'orchestrator').map(terminal => terminal.address);
    const lines = collectFinishedReviews({
      ...receipt,
      terminals: () => live.flatMap(({ address, labels: { seat, pr, parent: label }, status, status_ms }) =>
        seat !== undefined && isReviewSeat(seat as SeatId) && pr !== undefined && /^[1-9][0-9]*$/u.test(pr)
          && label === String(parent)
          ? [{ address, seat, pr: Number(pr), status, status_ms }] : []),
    }, handled, board);
    return { lines, orchestrators };
  };
}

interface AttentionQuotaObservation {
  readonly quota: AutopilotQuotaAuthorityV1;
  readonly resets: ReadonlyMap<string, string>;
  readonly wake_at_ms: number;
}

/** Carry a scheduled reset into the first board read at or after that reset. */
export function attentionQuotaWatcher(ports: AttentionQuotaPorts): (board: BoardV1) => Promise<AttentionQuotaObservation | undefined> {
  let pending = new Map<SeatId, string>();
  let latestObservation = -Infinity;
  return async board => {
    if (board.execution.status !== 'observed') return undefined;
    const live = new Set(liveSeats(board.execution.terminals).filter(terminal => isTaskSeat(terminal.seat)).map(terminal => terminal.seat));
    if (live.size === 0) {
      pending.clear();
      return undefined;
    }
    const nowMs = Date.parse(board.observed_at);
    // A backwards clock adjustment must not rearm a reset already observed.
    latestObservation = Math.max(latestObservation, nowMs);
    const { seats, quota } = await readAutopilotSeatsAndQuota(ports);
    const quotaReadAt = quota.status === 'observed' ? Date.parse(quota.report.read_at) : -Infinity;
    const lookup = quota.status === 'observed' && seats !== null
      ? seatQuotaResetLookup(seats, quota.report, latestObservation)
      : undefined;
    const next = new Map<SeatId, string>();
    const resets = new Map<string, string>();
    let wakeAt = Infinity;
    for (const rawId of live) {
      if (!isSeatId(rawId)) continue;
      const id = rawId;
      const previous = pending.get(id);
      const observedReset = lookup?.(id);
      // A quota read can cross a reset before the board observation does.
      const crossedDuringRead = previous !== undefined && Date.parse(previous) <= quotaReadAt;
      const reset = observedReset ?? (observedReset === undefined || crossedDuringRead ? previous : undefined);
      if (reset === undefined) continue;
      const resetMs = Date.parse(reset);
      if (resetMs > latestObservation) {
        // A second exhausted window can keep the seat waiting after the first reset.
        next.set(id, reset);
        resets.set(id, reset);
        wakeAt = Math.min(wakeAt, resetMs);
      } else if (observedReset === undefined) {
        // Keep an unconfirmed reset for the normal window retry without scheduling it again.
        next.set(id, reset);
      } else if (resetMs <= nowMs) {
        resets.set(id, reset);
      }
    }
    pending = next;
    return { quota, resets, wake_at_ms: wakeAt };
  };
}

const MINUTE = 60_000;
/** Exponential-step backoff schedule (`1m -> 5m -> 15m`) for consecutive recoverable board read failures (#3796). */
export const WATCHER_COLLECT_BACKOFF_MS: readonly [number, number, number] = Object.freeze([1 * MINUTE, 5 * MINUTE, 15 * MINUTE]);
/** Consecutive recoverable board read failure count that emits one `[rh-attention] P1 watcher-collect-error` notice. */
export const WATCHER_COLLECT_ALERT_ATTEMPT = 3;

const ATTENTION_LOG_NAME = /^attention-([1-9][0-9]*)-[1-9][0-9]*\.jsonl$/u;

interface CollectFailureState {
  readonly failures: number;
  readonly notified: boolean;
  readonly finding_logged: boolean;
}

interface A22WindowTracker {
  readonly board: BoardV1;
  readonly probes: ReadonlyMap<string, A22ProbeObservationV1>;
}

interface DeferredWindowCarry {
  readonly started_ms: number;
  readonly deadline_ms: number | null;
  readonly pending_review_by_terminal: ReadonlyMap<string, readonly ReviewWindowNoticeV1[]>;
  readonly pending_engine_notices: readonly AttentionEngineNoticeV1[];
  readonly suppressed_refusals_by_terminal: ReadonlyMap<string, ReadonlyMap<string, number>>;
}
interface UrgentNotifyDeliveryState {
  readonly complete: boolean;
  readonly sent_channels: readonly NotifyChannel[];
  readonly sent_chunks?: Readonly<Partial<Record<NotifyChannel, number>>>;
  readonly content_sha256?: string;
  readonly channel_targets?: Readonly<Partial<Record<NotifyChannel, string>>>;
  readonly chunk_sequence_sha256?: Readonly<Partial<Record<NotifyChannel, string>>>;
}

interface WindowMemory {
  failure?: CollectFailureState;
  tracker?: A22WindowTracker;
  carry?: DeferredWindowCarry;
  notified?: Map<string, UrgentNotifyDeliveryState>;
  checks?: ReadonlyMap<string, CheckSample>;
}

/** A parent carries its observations with its sent slots, including across failed reads. */
export class AttentionWindowSlots extends Map<string, ReadonlyMap<string, AttentionSentEntryV1>> {
  constructor(readonly memory: WindowMemory = {}, sent?: AttentionSentV1) {
    super(sent);
  }
}

function repositoryIdFromLogPath(path: string): number | null {
  const match = ATTENTION_LOG_NAME.exec(basename(path));
  return match === null ? null : Number(match[1]);
}

/** True when a board collect/decode failure should back off instead of exiting the watcher. `GhOutputLimitError` stays fatal. */
export function isRecoverableCollectError(error: unknown): error is BoardCollectError | BoardSourceError {
  if (error instanceof GhOutputLimitError) return false;
  return error instanceof BoardCollectError || error instanceof BoardSourceError;
}

interface CollectErrorStageTargets {
  readonly orchestrators: readonly string[];
  readonly advisors: readonly string[];
}

function resolveCollectErrorStageTargets(
  input: AttentionWindowInput,
  repositoryId: number | null,
): CollectErrorStageTargets {
  const readTerminals = input.seat_terminals
    ?? (repositoryId !== null && input.host.seatTerminals !== undefined
      ? () => input.host.seatTerminals!(String(repositoryId))
      : undefined);
  if (readTerminals !== undefined) {
    const read = readTerminals();
    if (read.status === 'observed') {
      return {
        orchestrators: read.terminals
          .filter(terminal => terminal.state === 'live' && terminal.labels.seat === 'orchestrator')
          .map(terminal => terminal.address),
        advisors: read.terminals
          .filter(terminal => terminal.state === 'live' && terminal.labels.seat === 'advisor')
          .map(terminal => terminal.address),
      };
    }
  }
  if (input.previous != null) {
    return {
      orchestrators: liveSeatTerminals(input.previous, 'orchestrator').map(terminal => terminal.address),
      advisors: liveSeatTerminals(input.previous, 'advisor').map(terminal => terminal.address),
    };
  }
  return { orchestrators: [], advisors: [] };
}

export type AttentionWindowReview = (
  observe: ReviewObserver,
  lockedBoard: ReviewLockedBoardInput,
) => Promise<unknown>;

export interface AttentionWindowInput {
  readonly parent: number;
  readonly repo_root?: string;
  /** Serialize the active part of a window in its repository. Never hold the queue during sleep. */
  readonly schedule?: ConcurrencyLimiter;
  /** Optional numeric GitHub repository id for `hcEvents` subscription; defaults to parsing `log_path`. */
  readonly repository_id?: number;
  readonly deliver: boolean;
  /** The same review path as `board review --parent <n>`, using the tick's locked board snapshot. */
  readonly review?: AttentionWindowReview;
  /** The local receipt collector, retained across windows when --review is on. */
  readonly review_collect?: (board?: Pick<BoardV1, 'pull_requests'> | null) => AttentionReviewTick;
  /** Optional runtime executor for expired `owner_question` defaults (#3820), invoked only when `deliver` is true. */
  readonly run_owner_question_defaults?: (board: BoardV1, nowIso: string) => readonly OwnerQuestionDefaultOutcomeV1[];
  /** Optional auto-pilot engine tick runner (#3901), invoked only when `deliver` is true and local auto-pilot is on. */
  readonly run_engine?: AttentionEngineRunner;
  /** The deadline this window will use, after quota, defaults, engine and outstanding deliveries. */
  readonly on_deadline?: (nextCheckMs: number | null) => void | Promise<void>;
  readonly observe_quota?: ReturnType<typeof attentionQuotaWatcher>;
  readonly log_path: string;
  /** The `sent` slots that the window before returned; empty for the first window. */
  readonly sent?: AttentionSentV1;
  readonly collect: () => BoardV1 | Promise<BoardV1>;
  /** The board that the window before read; A22 compares with it. */
  readonly previous?: BoardV1 | null;
  readonly host: AttentionHostPortsV1;
  /** Optional notify port for immediate human-channel pushes on new P0 and new I1/I2 P1 findings (#3819). */
  readonly notify?: OwnerDigestNotify;
  readonly env?: NodeJS.ProcessEnv;
  /** Optional effect seam to look up live stage seats when `collect` fails 3 times before any prior board was read. */
  readonly seat_terminals?: () => ReturnType<BoardHostPortsV1['seatTerminals']>;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Optional gh transport for a simulated window. Real windows use gh with HTTP headers. */
  readonly check_gh?: GhAsyncRunner;
  /** Optional `hcEvents` subscriber for tests; defaults to `hcEvents` when `sleep` is omitted and `repository_id` is known. */
  readonly subscribe_events?: AttentionEventSubscriber;
  readonly signal?: AbortSignal;
}

const REQUIRED_CI = 'Required / CI';
interface CheckSample {
  readonly etag: string | undefined;
  readonly state: string;
}

function requiredCheckTick(
  board: BoardV1,
  memory: WindowMemory,
  read: (args: readonly string[]) => Promise<GhCallResult>,
  log: (record: Record<string, unknown>) => void,
): AttentionWindowTick | undefined {
  const heads = new Map(board.pull_requests.filter(pr => pr.state === 'open').map(pr => [pr.head_sha, pr.required_check]));
  const samples = new Map<string, CheckSample>();
  for (const [head, sample] of memory.checks ?? []) {
    if (heads.has(head)) samples.set(head, sample);
  }
  memory.checks = samples;
  if (heads.size === 0) return undefined;
  return async () => {
    const changed = await Promise.all([...heads].map(async ([head, required]) => {
      const prior = samples.get(head);
      const endpoint = `repos/${board.repository}/commits/${head}/check-runs?check_name=${encodeURIComponent(REQUIRED_CI)}&filter=latest&per_page=100`;
      const result = await read(['api', '--hostname', 'github.com', '--include',
        ...(prior?.etag === undefined ? [] : ['-H', `If-None-Match: ${prior.etag}`]), endpoint]);
      const { stdout } = result;
      const separator = /\r?\n\r?\n/u.exec(stdout);
      const headers = stdout.slice(0, separator?.index ?? stdout.length);
      const status = /^HTTP\/\S+ (\d{3})\b/u.exec(headers)?.[1];
      if (status === '304') return false; // gh exits 1 for a 304 and still prints its headers.
      try {
        if (result.status !== 0 || status !== '200' || separator === null) throw new BoardSourceError('missing HTTP 200 response');
        const body = obj(JSON.parse(stdout.slice(separator.index + separator[0].length)), 'check runs');
        if (!Array.isArray(body.check_runs) || body.check_runs.length !== body.total_count) throw new BoardSourceError('incomplete check runs');
        const runs = body.check_runs.map(row => decodeRestCheckRun(row, head)).filter(run => run.name === REQUIRED_CI && run.actions);
        const state = JSON.stringify(runs.map(run => `${run.status}/${run.conclusion ?? ''}`).sort());
        const etag = /^etag:[ \t]*([^\r\n]+)/imu.exec(headers)?.[1];
        let changed = prior !== undefined && prior.state !== state;
        if (prior === undefined && required.status !== 'unavailable') {
          // The first poll can already see a completion since the full board read.
          const observed = required.contexts.find(check => check.name === REQUIRED_CI)?.status;
          if (observed !== undefined) {
            const rollup = runs.length > 1
              ? await readRestCheckRunRollup(read, board.repository, head, runs)
              : runs.map(run => ({ ...run, workflow: null }));
            const reports = contextReports({ readiness_inputs: { rollup } }, REQUIRED_CI);
            changed = joinStatuses(reports.map(reportStatus)) !== observed;
          }
        }
        samples.set(head, { etag, state });
        return changed;
      } catch (error) {
        if (!(isRecoverableCollectError(error) || error instanceof SyntaxError)) throw error;
        log({ kind: 'error', message: `Required / CI poll failed for ${head} (HTTP ${status ?? 'unavailable'})` });
        return false;
      }
    }));
    if (changed.some(Boolean)) return 'check';
  };
}

async function handleRecoverableCollectError(
  error: unknown,
  input: AttentionWindowInput,
  repositoryId: number | null,
  prior: AttentionWindowSlots,
  now: () => Date,
  sleep: (ms: number) => Promise<void>,
  log: (record: Record<string, unknown>) => void,
  reviewTick: (() => Promise<void>) | undefined,
): Promise<AttentionSentV1> {
  if (!isRecoverableCollectError(error)) throw error;
  const message = error.message.slice(0, 300);
  const prevFailure = prior.memory.failure;
  const failures = (prevFailure?.failures ?? 0) + 1;
  const alreadyNotified = prevFailure?.notified ?? false;
  let findingLogged = prevFailure?.finding_logged ?? false;
  let notified = alreadyNotified;
  const backoffMs = WATCHER_COLLECT_BACKOFF_MS[Math.min(failures - 1, WATCHER_COLLECT_BACKOFF_MS.length - 1)]!;
  process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message })}\n`);
  log({ kind: 'error', message });
  if (failures >= WATCHER_COLLECT_ALERT_ATTEMPT && !alreadyNotified) {
    const notice = `[rh-attention] P1 watcher-collect-error #${input.parent}: ${failures} consecutive board read failures (${error.name}): ${message}`;
    const targets = resolveCollectErrorStageTargets(input, repositoryId);
    const fallbackRoute: 'orchestrator' | 'advisor' = targets.orchestrators.length > 0
      ? 'orchestrator'
      : targets.advisors.length > 0 ? 'advisor' : 'orchestrator';
    if (!input.deliver) {
      if (!findingLogged) {
        log({ kind: 'finding', rule: 'watcher-collect-error', route: fallbackRoute, message: notice });
        findingLogged = true;
      }
      notified = true;
    } else {
      const sendRecords: { readonly route: 'orchestrator' | 'advisor'; readonly terminal: string; readonly outcome: 'sent' | 'send_failed'; readonly detail: string | null }[] = [];
      let deliveredRoute: 'orchestrator' | 'advisor' | null = null;
      for (const terminal of targets.orchestrators) {
        const result = input.host.send(terminal, notice, 'orchestrator');
        sendRecords.push({
          route: 'orchestrator',
          terminal,
          outcome: result.status === 'sent' ? 'sent' : 'send_failed',
          detail: result.status === 'sent' ? null : result.detail,
        });
        if (result.status === 'sent') {
          notified = true;
          deliveredRoute = 'orchestrator';
        }
      }
      if (!notified) {
        for (const terminal of targets.advisors) {
          const result = input.host.send(terminal, notice, 'advisor');
          sendRecords.push({
            route: 'advisor',
            terminal,
            outcome: result.status === 'sent' ? 'sent' : 'send_failed',
            detail: result.status === 'sent' ? null : result.detail,
          });
          if (result.status === 'sent') {
            notified = true;
            deliveredRoute = 'advisor';
          }
        }
      }
      if (!findingLogged) {
        log({ kind: 'finding', rule: 'watcher-collect-error', route: deliveredRoute ?? fallbackRoute, message: notice });
        findingLogged = true;
      }
      for (const entry of sendRecords) {
        log({
          kind: 'send',
          route: entry.route,
          terminal: entry.terminal,
          rules: ['watcher-collect-error'],
          outcome: entry.outcome,
          detail: entry.detail,
        });
      }
    }
  }
  prior.memory.failure = { failures, notified, finding_logged: findingLogged };
  await sleepThroughWindow(now().getTime() + backoffMs, now, sleep, REVIEW_COLLECT_TICK_MS, reviewTick, input.signal);
  return prior;
}

/**
 * Read the window board once and, when `--review` is on, run the review start under `withReviewLock`
 * taken before the board read so eligibility and markers stay guarded while the lock releases before
 * attention delivery and window sleep.
 */
async function collectWindowBoardAndReview(
  input: AttentionWindowInput,
  repositoryId: number | null,
  memory: WindowMemory,
  env: NodeJS.ProcessEnv,
  log: (record: Record<string, unknown>) => void,
): Promise<{ readonly board: BoardV1; readonly review_notices: ReviewWindowNoticeV1[] } | { readonly collect_error: unknown }> {
  const collectOnce = async (): Promise<BoardV1> => {
    const collected = await input.collect();
    input.signal?.throwIfAborted();
    memory.failure = undefined;
    return collected;
  };
  if (input.review === undefined) {
    try {
      return { board: await collectOnce(), review_notices: [] };
    } catch (error) {
      return { collect_error: error };
    }
  }
  if (repositoryId === null) throw new AttentionWatchError('attention review needs a repository id');
  let enteredLock = false;
  let collectFailed = false;
  let collectError: unknown = null;
  let lockError: unknown = null;
  let lockedResult: { readonly board: BoardV1; readonly review_notices: ReviewWindowNoticeV1[] } | null = null;
  try {
    lockedResult = await withReviewLock(String(repositoryId), async (lock) => {
      enteredLock = true;
      let board: BoardV1;
      try {
        board = await collectOnce();
      } catch (error) {
        collectFailed = true;
        collectError = error;
        throw error;
      }
      const review_notices = await reviewWindow(observe => input.review!(observe, { board, lock }), log);
      return { board, review_notices };
    }, env);
  } catch (error) {
    if (collectFailed && error === collectError) {
      return { collect_error: collectError };
    }
    if (enteredLock) throw error;
    lockError = error;
  }
  if (lockedResult !== null) return lockedResult;
  // Lock is held by another review run (or could not be acquired): still read the board once for
  // attention rules, and report the refusal without passing an unlocked board to review.
  let board: BoardV1;
  try {
    board = await collectOnce();
  } catch (error) {
    return { collect_error: error };
  }
  const refusalError = lockError ?? new BoardCollectError(REVIEW_LOCK_CONTENTION_MESSAGE);
  const review_notices = await reviewWindow(async () => { throw refusalError; }, log);
  return { board, review_notices };
}

/** Plan findings, review starts and auto-pilot engine acts from one snapshot before the watcher waits for another wake. */
async function runAttentionTick(
  input: AttentionWindowInput,
  repositoryId: number | null,
  started: Date,
  prior: AttentionWindowSlots,
  log: (record: Record<string, unknown>) => void,
) {
  const { memory } = prior;
  const collected = await collectWindowBoardAndReview(input, repositoryId, memory, input.env ?? process.env, log);
  if ('collect_error' in collected) return collected;
  const { board } = collected;
  const previous = input.previous ?? null;
  const checkTick = input.check_gh === undefined && input.sleep !== undefined ? undefined : requiredCheckTick(
    board, memory, args => runGhAsync({ repo_root: input.repo_root ?? process.cwd(), env: input.env, gh_runner: input.check_gh }, args), log,
  );
  const quota = await input.observe_quota?.(board);
  input.signal?.throwIfAborted();
  const previousObserved = previous !== null && previous.seat_liveness.status === 'observed';
  const tracker = previousObserved ? memory.tracker : undefined;
  const trackerMatchesPrevious = tracker !== undefined && previous !== null
    && (tracker.board === previous
      || (tracker.board.observed_at === previous.observed_at && tracker.board.seat_liveness === previous.seat_liveness));
  const priorA22 = previousObserved
    ? (trackerMatchesPrevious ? tracker.probes : advanceA22ProbeObservations(new Map(), previous))
    : undefined;
  const attention = evaluateBoardAttention(board, previous, {
    seat_quota_resets_at: quota?.resets,
    a22_probes: priorA22,
  });
  memory.tracker = { board, probes: advanceA22ProbeObservations(priorA22 ?? new Map(), board) };
  const engine = input.deliver && board.autopilot !== undefined && input.run_engine !== undefined
    ? await input.run_engine(board, attention, started)
    : null;
  const deliverableAttention = engine !== null && engine.suppressed_finding_keys.size > 0
    ? { ...attention, findings: attention.findings.filter(finding => !engine.suppressed_finding_keys.has(attentionFindingKey(finding))) }
    : attention;
  const plan = planAttentionDeliveries(board, deliverableAttention, advisorWakes(input.log_path, started), prior, started.getTime());
  return { ...collected, attention, deliverableAttention, plan, checkTick, quotaWakeAtMs: quota?.wake_at_ms, engine };
}

/**
 * A seat transition wakes the Supervisor for a fresh board. At the deadline,
 * recheck each blocked terminal before sending deferred notices.
 *
 * Returns the `sent` slots for the next window: of each slot, the
 * `{ count, last_sent_ms }` entries of this window's open findings that it
 * held before, incremented and stamped when a `sent` delivery carried them. A
 * failed, skipped or ended send does not update `next`, so the next window
 * retries that finding; a finding that is gone leaves every slot, and a slot
 * that keeps no key leaves the map. A window that could not read the board
 * returns the slots it got.
 */
export async function runAttentionWindow(input: AttentionWindowInput): Promise<AttentionSentV1> {
  const now = input.now ?? (() => new Date());
  const sleep = input.sleep ?? (ms => sleepFor(ms, input.signal));
  const repositoryId = input.repository_id ?? repositoryIdFromLogPath(input.log_path);
  const prior = input.sent instanceof AttentionWindowSlots ? input.sent : new AttentionWindowSlots({}, input.sent);
  const { memory } = prior;
  const started = now();
  const window = started.toISOString();
  const log = (record: Record<string, unknown>) => appendAttentionLog(input.log_path, { at: now().toISOString(), window, parent: input.parent, ...record } as AttentionLogRecordV1);
  const readReviews = input.review_collect;
  let observedBoard: Pick<BoardV1, 'pull_requests'> | null = input.previous ?? null;
  const reviewTick = readReviews === undefined ? undefined : async () => {
    if (!input.signal?.aborted) await notifyReviewReceipts(input, readReviews(observedBoard), log);
  };
  const run = async () => {
    await reviewTick?.();
    input.signal?.throwIfAborted();
    return runAttentionTick(input, repositoryId, started, prior, log);
  };
  const tick = await (input.schedule === undefined ? run() : input.schedule(run));
  if (input.signal?.aborted) return prior;
  if ('collect_error' in tick) {
    return handleRecoverableCollectError(tick.collect_error, input, repositoryId, prior, now, sleep, log, reviewTick);
  }
  const { board, attention, deliverableAttention, plan, checkTick, quotaWakeAtMs, review_notices: newReviewNotices, engine } = tick;
  const hadBoard = observedBoard !== null;
  observedBoard = board;
  if (!hadBoard) await reviewTick?.();
  if (input.signal?.aborted) return prior;
  const windowTick: AttentionWindowTick | undefined = checkTick === undefined ? reviewTick : async () => {
    await reviewTick?.();
    if (!input.signal?.aborted) return checkTick();
  };
  const open = new Set(deliverableAttention.findings.map(attentionFindingKey));
  // A slot that keeps no open key leaves the map: a watcher that runs for days keeps no empty slot for each terminal.
  const next = new AttentionWindowSlots(memory);
  for (const [slot, entries] of prior) {
    const held = [...entries].filter(([key]) => open.has(attentionBaseFindingKey(key)));
    if (held.length > 0) next.set(slot, new Map(held));
  }
  for (const finding of attention.findings) log({ kind: 'finding', rule: finding.rule, route: finding.route, message: finding.message });
  for (const act of engine?.acts ?? []) log({ kind: 'engine', act });
  if (input.deliver && input.notify !== undefined) {
    const priorNotified = memory.notified ?? new Map<string, UrgentNotifyDeliveryState>();
    const retainedNotified = new Map<string, UrgentNotifyDeliveryState>();
    for (const [key, state] of priorNotified) {
      if (open.has(key)) retainedNotified.set(key, state);
    }
    for (const finding of attention.findings) {
      const key = attentionFindingKey(finding);
      const existing = retainedNotified.get(key);
      if (existing?.complete === true) continue;
      const touchesI1OrI2 = findingTouchesI1OrI2(board, finding);
      if (!shouldNotifyHumanChannel({
        kind: ATTENTION_FINDING_EVENT_KIND,
        priority: finding.priority,
        is_new: true,
        touches_i1_or_i2: touchesI1OrI2,
      })) continue;
      const notifyEvent = buildAttentionFindingNotifyEvent(board, finding, touchesI1OrI2);
      const contentSha256 = notifyContentSha256(notifyEvent.text);
      const alreadySent = existing?.sent_channels ?? [];
      const alreadyChunks = reusableSentChunks(existing?.sent_chunks, existing?.content_sha256, contentSha256);
      const alreadyTargets = existing?.channel_targets;
      const alreadyChunksSha = alreadyChunks === undefined ? undefined : existing?.chunk_sequence_sha256;
      try {
        const delivery = await input.notify(input.env ?? process.env, {
          ...notifyEvent,
          ...(alreadySent.length > 0 ? { skip_channels: [...alreadySent] } : {}),
          ...(alreadyChunks !== undefined ? { skip_chunks: alreadyChunks } : {}),
          ...(alreadyTargets !== undefined && Object.keys(alreadyTargets).length > 0 ? { skip_channel_targets: alreadyTargets } : {}),
          ...(alreadyChunksSha !== undefined && Object.keys(alreadyChunksSha).length > 0 ? { skip_chunks_sha256: alreadyChunksSha } : {}),
        });
        if (delivery.status === 'sent') {
          retainedNotified.set(key, {
            complete: true,
            sent_channels: Object.freeze([...new Set<NotifyChannel>([...alreadySent, ...delivery.succeeded_channels])]),
          });
        } else if (delivery.status === 'failed') {
          const merged = mergeNotifyChannelProgress(
            alreadySent,
            alreadyChunks,
            delivery.succeeded_channels,
            delivery.channel_chunks_sent,
            alreadyTargets,
            delivery.channel_targets,
            alreadyChunksSha,
            delivery.channel_chunks_sha256,
            delivery.failed_channels,
          );
          if (merged.sent_channels.length > 0 || merged.sent_chunks !== undefined) {
            retainedNotified.set(key, {
              complete: false,
              sent_channels: merged.sent_channels,
              ...(merged.sent_chunks !== undefined ? { sent_chunks: merged.sent_chunks, content_sha256: contentSha256 } : {}),
              ...(merged.channel_targets !== undefined ? { channel_targets: merged.channel_targets } : {}),
              ...(merged.chunk_sequence_sha256 !== undefined ? { chunk_sequence_sha256: merged.chunk_sequence_sha256 } : {}),
            });
          } else {
            retainedNotified.delete(key);
          }
        }
      } catch {
        // Urgent notify delivery is best-effort and never aborts the attention watcher loop.
      }
    }
    memory.notified = retainedNotified;
  }
  const nowMs = started.getTime();
  if (input.signal?.aborted) return prior;
  if (input.deliver && board.autopilot !== undefined && input.run_owner_question_defaults !== undefined) {
    for (const outcome of input.run_owner_question_defaults(board, window)) {
      log({ kind: 'owner_question_default', outcome });
    }
  }
  const rawCarry = memory.carry;
  const carry = rawCarry !== undefined && nowMs >= rawCarry.started_ms ? rawCarry : undefined;
  const liveOrchestrators = liveSeatTerminals(board, 'orchestrator');
  const reviewNoticesByTerminal = new Map<string, readonly ReviewWindowNoticeV1[]>();
  const pendingEngineNotices: AttentionEngineNoticeV1[] = [];
  const seenEngine = new Set<string>();
  for (const notice of [...(carry?.pending_engine_notices ?? []), ...(engine?.notices ?? [])]) {
    const key = `${notice.priority}:${notice.text}`;
    if (seenEngine.has(key)) continue;
    seenEngine.add(key);
    pendingEngineNotices.push(notice);
  }
  for (const terminal of liveOrchestrators) {
    const address = terminal.address;
    const suppressed = carry?.suppressed_refusals_by_terminal.get(address);
    const carried = carry?.pending_review_by_terminal.get(address) ?? [];
    const merged: ReviewWindowNoticeV1[] = [];
    const seen = new Set<string>();
    for (const notice of carried) {
      if (seen.has(notice.text)) continue;
      seen.add(notice.text);
      merged.push(notice);
    }
    for (const notice of newReviewNotices) {
      if (seen.has(notice.text)) continue;
      if (notice.outcome === 'refused') {
        const suppressUntil = suppressed?.get(notice.text);
        if (suppressUntil !== undefined && nowMs < suppressUntil) continue;
      }
      seen.add(notice.text);
      merged.push(notice);
    }
    if (merged.length > 0) reviewNoticesByTerminal.set(address, merged);
  }
  const pollingDeadlineMs = nowMs + plan.window_ms;
  const nextDefaultDueMs = input.deliver && board.autopilot !== undefined && input.run_owner_question_defaults !== undefined
    ? nextOwnerQuestionDefaultDueMs(board, nowMs)
    : null;
  const naturalEnd = Math.min(
    pollingDeadlineMs,
    quotaWakeAtMs ?? Infinity,
    nextDefaultDueMs ?? Infinity,
    engine?.next_wake_at_ms ?? Infinity,
  );
  const hasDeferredWork = input.deliver && (
    plan.deliveries.some(entry => entry.timing !== 'now')
    || liveOrchestrators.some(terminal => (
      ((reviewNoticesByTerminal.get(terminal.address)?.length ?? 0) > 0
        || pendingEngineNotices.length > 0)
      && deliveryTiming(terminal.status) !== 'now'
    ))
  );
  const end = hasDeferredWork && carry?.deadline_ms != null
    ? Math.min(naturalEnd, carry.deadline_ms)
    : naturalEnd;
  if (input.on_deadline) {
    await input.on_deadline(engine === null ? null : end);
    if (input.signal?.aborted) return prior;
  }
  if (!input.deliver) {
    memory.carry = undefined;
    const wake = await waitForAttentionWindow({
      repositoryId,
      end,
      now,
      sleep: input.sleep,
      subscribeEvents: input.subscribe_events,
      signal: input.signal,
      reviewIntervalMs: REVIEW_COLLECT_TICK_MS,
      tick: windowTick,
    });
    if (wake === 'check') log({ kind: 'wake', reason: wake });
    return next;
  }
  const deliveryResult = await deliverAttentionWindow({
    parent: input.parent,
    repositoryId,
    host: input.host,
    board,
    plan,
    next,
    now,
    sleep: input.sleep,
    subscribeEvents: input.subscribe_events,
    signal: input.signal,
    end,
    reviewNoticesByTerminal,
    engineNotices: pendingEngineNotices,
    reviewIntervalMs: REVIEW_COLLECT_TICK_MS,
    tick: windowTick,
    log,
  });
  if (deliveryResult.wake_reason === 'check') log({ kind: 'wake', reason: deliveryResult.wake_reason });
  const keepSuppressed = deliveryResult.wake_reason === 'event' || deliveryResult.wake_reason === 'check'
    || (deliveryResult.wake_reason === 'deadline' && end < pollingDeadlineMs);
  const remainingEngineNotices = deliveryResult.pending_engine_notices;
  if (keepSuppressed) {
    const cutoffMs = deliveryResult.wake_reason === 'deadline' ? Math.max(nowMs, now().getTime()) : nowMs;
    const nextSuppressed = new Map<string, Map<string, number>>();
    if (carry !== undefined) {
      for (const [address, entries] of carry.suppressed_refusals_by_terminal) {
        const kept = new Map<string, number>();
        for (const [text, untilMs] of entries) {
          if (untilMs > cutoffMs) kept.set(text, untilMs);
        }
        if (kept.size > 0) nextSuppressed.set(address, kept);
      }
    }
    for (const [address, texts] of deliveryResult.attempted_refusals_by_terminal) {
      const existing = nextSuppressed.get(address) ?? new Map<string, number>();
      for (const text of texts) {
        if (!existing.has(text) && pollingDeadlineMs > cutoffMs) existing.set(text, pollingDeadlineMs);
      }
      if (existing.size > 0) nextSuppressed.set(address, existing);
    }
    if (deliveryResult.deferred_pending
      || deliveryResult.pending_review_by_terminal.size > 0
      || remainingEngineNotices.length > 0
      || nextSuppressed.size > 0) {
      memory.carry = {
        started_ms: carry?.started_ms ?? nowMs,
        deadline_ms: deliveryResult.deferred_pending ? end : null,
        pending_review_by_terminal: deliveryResult.pending_review_by_terminal,
        pending_engine_notices: remainingEngineNotices,
        suppressed_refusals_by_terminal: nextSuppressed,
      };
    } else {
      memory.carry = undefined;
    }
  } else if (remainingEngineNotices.length > 0) {
    memory.carry = {
      started_ms: carry?.started_ms ?? nowMs,
      deadline_ms: null,
      pending_review_by_terminal: new Map(),
      pending_engine_notices: remainingEngineNotices,
      suppressed_refusals_by_terminal: new Map(),
    };
  } else {
    memory.carry = undefined;
  }
  return next;
}

/** The repository id of the watcher terminal that runs this process. `--watch` runs only there, so doctor sees every watcher. */
export function serviceTerminalRepository(parent: number, host: AttentionHostPortsV1): number {
  const own = host.ownTerminal();
  const refuse = (why: string) => new AttentionWatchError(`--watch runs only in the hc terminal that \`${attentionStartCommand(parent)}\` opens (${why})`);
  if (own.status === 'failed') throw refuse(own.detail);
  if (own.parent !== String(parent) || own.repository === null || !/^[1-9][0-9]*$/u.test(own.repository)) {
    throw refuse(`terminal ${own.address} does not carry the repository and parent #${parent} labels`);
  }
  return Number(own.repository);
}

/** Start the watcher of one board unless a live one runs. Returns its address and whether it was started now. */
export function startAttentionWatch(input: {
  readonly parent: number; readonly repository_id: number; readonly repo_root: string; readonly cli: readonly [string, ...string[]]; readonly host: AttentionHostPortsV1;
  /** Start the watcher with `--review`; the review seats resolve their space from their worktree (#4067). */
  readonly review?: boolean;
}): { readonly address: string; readonly started: boolean } {
  const scope = { repository: input.repository_id, parent: input.parent };
  const refuse = (detail: string) => new AttentionWatchError(`hc did not start the attention watcher: ${detail}`);
  const read = input.host.watchers(scope);
  if (read.status === 'failed') throw refuse(read.detail);
  const live = read.watchers.find(watcher => watcher.state === 'live');
  if (live !== undefined) return { address: live.address, started: false };
  const started = input.host.startWatcher(scope, input.repo_root, [...input.cli, 'board', 'attention', '--parent', String(input.parent), '--watch', '--deliver',
    ...(input.review === true ? ['--review'] : [])]);
  if (started.status === 'failed') throw refuse(started.detail);
  return { address: started.address, started: true };
}

/**
 * Read-only: the watcher terminals of the current repository by their service
 * label, finished ones too. Doctor runs in one repository, so the check reads
 * its repository id, and only when a watcher terminal exists. A checkout
 * without a GitHub remote has no repository id and no watcher. A parent whose
 * watcher terminals all finished is stopped. After `hc rm` removes them, the
 * parent has no watcher terminal and the result is `na`.
 */
export function attentionWatchDoctorCheck(host: AttentionHostPortsV1, repositoryId: () => number | null): { id: string; describe: string; status: 'ok' | 'warn' | 'na'; detail: string } {
  const id = 'board-attention-watcher';
  const describe = 'Board attention watcher';
  const read = host.watchers();
  if (read.status === 'failed') {
    if (read.reason === 'hc_missing') return { id, describe, status: 'na', detail: 'hc is not installed.' };
    return { id, describe, status: 'warn', detail: 'hc did not answer, so the watcher state is unknown (hc_unavailable).' };
  }
  if (read.watchers.length === 0) return { id, describe, status: 'na', detail: 'No attention watcher was started.' };
  let local: number | null;
  try { local = repositoryId(); } catch (error) {
    if (!(error instanceof BoardCollectError)) throw error;
    return { id, describe, status: 'warn', detail: `The GitHub repository id of this checkout is unknown, so its watcher state is unknown (repository_unknown): ${error.message}` };
  }
  if (local === null) return { id, describe, status: 'na', detail: 'This checkout has no GitHub remote, so it has no attention watcher.' };
  const repository = String(local);
  const parents = new Map<string, boolean>();
  for (const watcher of read.watchers.filter(entry => entry.repository === repository)) {
    const parent = watcher.parent ?? `(no parent label on ${watcher.address})`;
    parents.set(parent, (parents.get(parent) ?? false) || watcher.state === 'live');
  }
  if (parents.size === 0) return { id, describe, status: 'na', detail: `No attention watcher was started for repository ${repository}.` };
  const numeric = (parent: string) => /^[1-9][0-9]*$/u.test(parent);
  const name = (parent: string) => (numeric(parent) ? `#${parent}` : parent);
  const stopped = [...parents].filter(([, live]) => !live).map(([parent]) => parent);
  if (stopped.length > 0) {
    const commands = stopped.filter(numeric).map(parent => attentionStartCommand(Number(parent)));
    const run = commands.length === 0 ? '' : ` Run in the checkout of repository ${repository}: ${commands.join('; ')}`;
    return { id, describe, status: 'warn', detail: `The attention watcher of repository ${repository} ${stopped.map(name).join(', ')} is not live (attention_stopped).${run}` };
  }
  return { id, describe, status: 'ok', detail: `The attention watcher of repository ${repository} ${[...parents.keys()].map(name).join(', ')} is live.` };
}
