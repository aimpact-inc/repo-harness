import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { evaluateBoardAttention, isA22TaskSeat } from '../../core/board/attention';
import {
  ADVISOR_CAP_SPAN_MS, WINDOW_WITH_WORKERS_MS, attentionFindingKey, planAttentionDeliveries,
  type AttentionHostPortsV1, type AttentionSentEntryV1, type AttentionSentV1,
} from '../../core/board/attention-delivery';
import { AUTOPILOT_BUSY_RETRY_MS, autopilotQuotaProblem, planAutopilotAdvisorTick, type AutopilotBoardAuthorityV1, type AutopilotQuotaAuthorityV1 } from '../../core/board/autopilot';
import type { BoardHostPortsV1, BoardV1 } from '../../core/board/board';
import { liveSeats } from '../../core/board/desk';
import { accountExhaustedResetAt, type QuotaReport } from '../../core/board/quota';
import type { SeatOverridesV1 } from '../../core/board/seat-overrides';
import { effectiveSeatConfig, seatAccount, seatAccountQuotas, seatOnCredits } from '../../core/board/seat-routing';
import { SEAT_IDS, isReviewSeat, type SeatId, type SeatsConfigV1 } from '../../core/board/seats-settings';
import { isBlockingSeverity, type ReviewSeverity } from '../../core/review/finding-severity';
import { repoHarnessHome } from '../repo-harness-home';
import { checkAutopilotSchedule, deliverAutopilotTick, readAutopilotQuotaAuthority, readAutopilotTickState } from './attention-autopilot';
import { appendAttentionLog, createAutopilotWindowLoop, deliverAttentionWindow, notifyReviewReceipts, reviewWindow, sleepFor, sleepThroughWindow } from './attention-window';
import type { AutopilotStateReadV1 } from './autopilot-store';
import { BoardCollectError, boardAvailabilityFailure } from './collect';
import type { ReviewObserver } from './review';

/**
 * The resident attention watcher (#1509). It runs in an hc terminal that
 * carries the service label and the repository and parent labels of its
 * board. Each window it reads the board once, runs the attention rules, sends
 * the findings to the seat terminals and appends every finding and every send
 * attempt to its log. A provider 5xx or a gh call that ends with no exit status
 * skips one window; other board read failures end the watcher, and doctor then
 * reports it stopped.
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
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'finding'; readonly rule: string; readonly route: string; readonly message: string }
  | { readonly kind: 'review'; readonly pr: number | null; readonly seat: string | null; readonly outcome: 'started' | 'refused'; readonly detail: string | null }
  | { readonly kind: 'review_collect'; readonly line: ReviewCollectLine }
  | { readonly kind: 'autopilot_tick'; readonly outcome: 'sent' | 'skipped' | 'send_failed' | 'error'; readonly terminal: string | null; readonly reason: string | null; readonly detail: string | null }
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
/** Bounded local state recheck interval so `rh autopilot start` and cadence changes take effect without restarting the watcher. */
export const AUTOPILOT_STATE_REFRESH_MS = 30_000;

export type ReviewCollectLine =
  | { readonly kind: 'published'; readonly pr: number; readonly seat: string; readonly record_url: string }
  | { readonly kind: 'fail_held'; readonly pr: number; readonly seat: string; readonly terminal: string; readonly blocking: number }
  | { readonly kind: 'refused'; readonly pr: number; readonly seat: string; readonly terminal: string; readonly error: string };

type ReadReceipt = {
  readonly receipt: { readonly verdict: 'PASS' | 'FAIL'; readonly findings: readonly { readonly severity: ReviewSeverity }[] };
};

export interface ReviewCollectPorts<T extends ReadReceipt = ReadReceipt> {
  readonly terminals: () => readonly { readonly address: string; readonly seat: string; readonly pr: number | null; readonly status: string | null; readonly status_ms: number | null }[];
  readonly read: (terminal: string, pr: number) => T;
  readonly publish: (terminal: string, pr: number, read: T) => { readonly record_url: string };
  readonly errorCode: (error: unknown) => string | null;
}

/** Handle each completion once. A new status timestamp can carry a new receipt after a challenge. */
export function* collectFinishedReviews<T extends ReadReceipt>(ports: ReviewCollectPorts<T>, handled: Set<string>): IterableIterator<ReviewCollectLine> {
  for (const { address, seat, pr, status, status_ms } of ports.terminals()) {
    if (pr === null || (status !== 'done' && status !== 'idle')) continue;
    const key = `${address}:${status_ms}`;
    if (handled.has(key) || handled.has(address)) continue;
    handled.add(key);
    try {
      const read = ports.read(address, pr);
      if (read.receipt.verdict === 'FAIL') {
        const blocking = read.receipt.findings.filter(finding => isBlockingSeverity(finding.severity)).length;
        yield { kind: 'fail_held', pr, seat, terminal: address, blocking };
      } else {
        const published = ports.publish(address, pr, read);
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
  readonly lines: Iterable<ReviewCollectLine>;
  readonly orchestrators: readonly string[];
}

/** Discover seats from hc on every tick. The publisher makes its own live GitHub checks for PASS. */
export function attentionReviewCollector<T extends ReadReceipt>(repositoryId: number, host: BoardHostPortsV1, receipt: Omit<ReviewCollectPorts<T>, 'terminals'>): () => AttentionReviewTick {
  const handled = new Set<string>();
  return () => {
    const observed = host.seatTerminals(String(repositoryId));
    const live = observed.status === 'observed' ? observed.terminals.filter(terminal => terminal.state === 'live') : [];
    const orchestrators = live.filter(terminal => terminal.labels.seat === 'orchestrator').map(terminal => terminal.address);
    const lines = collectFinishedReviews({
      ...receipt,
      terminals: () => live.flatMap(({ address, labels: { seat, pr }, status, status_ms }) =>
        seat !== undefined && isReviewSeat(seat as SeatId) && pr !== undefined && /^[1-9][0-9]*$/u.test(pr)
          ? [{ address, seat, pr: Number(pr), status, status_ms }] : []),
    }, handled);
    return { lines, orchestrators };
  };
}

export interface AttentionAutopilotTickResultV1 {
  readonly outcome: 'sent' | 'skipped' | 'send_failed' | 'error';
  readonly terminal: string | null;
  readonly reason: string | null;
  readonly detail: string | null;
  /** Relative ms until the next scheduled tick when enabled and waiting for cadence; null otherwise. */
  readonly next_due_ms: number | null;
}

interface AttentionSeatConfiguration {
  readonly seats: SeatsConfigV1;
  readonly overrides: SeatOverridesV1;
}

interface AttentionQuotaPorts {
  readonly readQuota: () => QuotaReport | Promise<QuotaReport>;
  readonly readSeats: () => AttentionSeatConfiguration;
}

/** `undefined` means the account read cannot confirm whether a quota wait has ended. */
function seatQuotaResetLookup({ seats, overrides }: AttentionSeatConfiguration, report: QuotaReport, nowMs: number): (id: SeatId) => string | null | undefined {
  const quota = seatAccountQuotas(report.accounts, seats.routing);
  return id => {
    const seat = effectiveSeatConfig(id, seats, quota, overrides);
    if (seat === null || seatOnCredits(id, seat, quota)) return null;
    const accountId = seatAccount(seat);
    if (accountId === null) return null;
    const account = report.accounts.find(read => read.account === accountId);
    if (account === undefined || account.windows.length === 0) return undefined;
    if (account.state !== 'exhausted') return null;
    return accountExhaustedResetAt(account, nowMs) ?? undefined;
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
    const live = new Set(liveSeats(board.execution.terminals).filter(terminal => isA22TaskSeat(terminal.seat)).map(terminal => terminal.seat));
    if (live.size === 0) {
      pending.clear();
      return undefined;
    }
    const nowMs = Date.parse(board.observed_at);
    // A backwards clock adjustment must not rearm a reset already observed.
    latestObservation = Math.max(latestObservation, nowMs);
    const quota = await readAutopilotQuotaAuthority(ports.readQuota);
    const quotaReadAt = quota.status === 'observed' ? Date.parse(quota.report.read_at) : -Infinity;
    const lookup = quota.status === 'observed'
      ? seatQuotaResetLookup(ports.readSeats(), quota.report, latestObservation)
      : undefined;
    const next = new Map<SeatId, string>();
    const resets = new Map<string, string>();
    let wakeAt = Infinity;
    for (const id of SEAT_IDS) {
      if (!live.has(id)) continue;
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

export interface AttentionAutopilotTickContextV1 {
  readonly board: AutopilotBoardAuthorityV1;
  /** True on mid-window periodic refreshes; false on the window's initial post-board check. */
  readonly mid_window?: boolean;
  readonly quota?: AutopilotQuotaAuthorityV1;
}

export interface AttentionAutopilotPortsV1 extends AttentionQuotaPorts {
  readonly readState: () => AutopilotStateReadV1;
  readonly recordTick: (now: Date) => AutopilotStateReadV1;
  readonly seatTerminals: (repositoryId: string) => ReturnType<BoardHostPortsV1['seatTerminals']>;
  readonly isAdvisorInReset: (repositoryId: number) => boolean;
}

/**
 * Dynamic label-resolved hourly advisor ticker (#3574). Reads local autopilot state on every check,
 * gates due sends on observed board and non-unknown quota authorities, resolves the live advisor by
 * `repo-harness.repository` + `repo-harness.seat=advisor`, skips while working or in a reset, and
 * stamps `last_advisor_tick_at` only after a confirmed send.
 */
export function attentionAutopilotTicker(input: {
  readonly repository_id: number;
  readonly parent: number;
  readonly host: Pick<AttentionHostPortsV1, 'send'>;
  readonly ports: AttentionAutopilotPortsV1;
}): (now: Date, context?: AttentionAutopilotTickContextV1) => Promise<AttentionAutopilotTickResultV1> {
  let deferred: { readonly scheduleKey: string; readonly retryAtMs: number } | null = null;
  let quotaFailedReason: 'quota_unknown' | 'quota_unavailable' | null = null;

  return async (now, context) => {
    const board: AutopilotBoardAuthorityV1 = context?.board ?? { status: 'observed' };
    const midWindow = context?.mid_window === true;
    if (!midWindow) {
      deferred = null;
      quotaFailedReason = null;
    } else if (quotaFailedReason !== null) {
      return {
        outcome: 'skipped',
        terminal: null,
        reason: quotaFailedReason,
        detail: 'quota authority failed earlier in this board window',
        next_due_ms: null,
      };
    }

    const loaded = readAutopilotTickState(input.ports.readState);
    if (!loaded.ok) return loaded.result;
    const { state } = loaded.read;
    const nowMs = now.getTime();
    const schedule = checkAutopilotSchedule(state, nowMs, midWindow, deferred);
    if (!schedule.ready) {
      if (schedule.clearDeferred) deferred = null;
      return schedule.result;
    }
    const { scheduleKey } = schedule;
    deferred = null;
    if (board.status === 'unavailable') {
      return { outcome: 'skipped', terminal: null, reason: 'board_unavailable', detail: board.reason, next_due_ms: null };
    }
    const deferMs = Math.min(AUTOPILOT_BUSY_RETRY_MS, state.cadence_minutes * 60_000);
    const quota = context?.quota ?? await readAutopilotQuotaAuthority(input.ports.readQuota);
    const advisorResetAt = quota.status === 'observed' ? seatQuotaResetLookup(input.ports.readSeats(), quota.report, nowMs)('advisor') ?? null : null;
    const quotaIssue = autopilotQuotaProblem(quota);
    if (quotaIssue !== null && advisorResetAt === null) {
      quotaFailedReason = quotaIssue.reason;
      return { outcome: 'skipped', terminal: null, reason: quotaIssue.reason, detail: quotaIssue.detail, next_due_ms: null };
    }
    const plan = planAutopilotAdvisorTick({
      state,
      repository_id: input.repository_id,
      parent: input.parent,
      now,
      board,
      quota,
      terminals: input.ports.seatTerminals(String(input.repository_id)),
      advisor_in_reset: input.ports.isAdvisorInReset(input.repository_id),
      advisor_quota_resets_at: advisorResetAt,
    });
    if (plan.action === 'skip') {
      const retryMs = plan.next_due_ms ?? deferMs;
      deferred = { scheduleKey, retryAtMs: nowMs + retryMs };
      return { outcome: 'skipped', terminal: plan.terminal, reason: plan.reason, detail: plan.detail, next_due_ms: retryMs };
    }
    const delivered = deliverAutopilotTick(input.host, input.ports.recordTick, plan, now, deferMs);
    if (delivered.outcome !== 'sent') deferred = { scheduleKey, retryAtMs: nowMs + deferMs };
    return delivered;
  };
}

export interface AttentionWindowInput {
  readonly parent: number;
  readonly deliver: boolean;
  /** The same code path as `board review --parent <n>`; set only when the watcher starts with `--review`, which needs `deliver`. */
  readonly review?: (observe: ReviewObserver) => Promise<unknown>;
  /** The local receipt collector, retained across windows when --review is on. */
  readonly review_collect?: () => AttentionReviewTick;
  /** Dynamic hourly auto-pilot advisor ticker; runs only when `deliver` is true. */
  readonly autopilot_tick?: (
    now: Date,
    context?: AttentionAutopilotTickContextV1,
  ) => AttentionAutopilotTickResultV1 | Promise<AttentionAutopilotTickResultV1>;
  readonly observe_quota?: ReturnType<typeof attentionQuotaWatcher>;
  readonly log_path: string;
  /** The `sent` slots that the window before returned; empty for the first window. */
  readonly sent?: AttentionSentV1;
  readonly collect: () => BoardV1;
  /** The board that the window before read; A22 compares with it. */
  readonly previous?: BoardV1 | null;
  readonly host: AttentionHostPortsV1;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * One window. A blocked terminal gets `hc wait` up to the window end. When the
 * wait ends with the terminal still blocked, the watcher reads its status
 * again at the window end: still blocked is `skipped_blocked` (hc refuses to
 * send to it), any other status gets the send then. So the skip never comes
 * before the window end, whatever `hc wait` returns for a blocked terminal.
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
  const sleep = input.sleep ?? sleepFor;
  const prior = input.sent ?? new Map<string, ReadonlyMap<string, AttentionSentEntryV1>>();
  const started = now();
  const window = started.toISOString();
  const log = (record: Record<string, unknown>) => appendAttentionLog(input.log_path, { at: now().toISOString(), window, parent: input.parent, ...record } as AttentionLogRecordV1);
  const readReviews = input.review_collect;
  const reviewTick = readReviews === undefined ? undefined : () => notifyReviewReceipts(input, readReviews(), log);
  const autopilotLoop = createAutopilotWindowLoop(input.deliver, input.autopilot_tick, now, log, AUTOPILOT_STATE_REFRESH_MS);
  reviewTick?.();
  let board: BoardV1;
  try { board = input.collect(); } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
    if (autopilotLoop !== undefined) {
      await autopilotLoop.tick({ status: 'unavailable', reason: message }, false);
    }
    if (!boardAvailabilityFailure(error)) throw error;
    process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message })}\n`);
    log({ kind: 'error', message });
    // Failed board window: do not pass autopilotLoop so no advisor ticks send before the next successful board read.
    await sleepThroughWindow(started.getTime() + WINDOW_WITH_WORKERS_MS, now, sleep, REVIEW_COLLECT_TICK_MS, reviewTick);
    return prior;
  }
  const quota = await input.observe_quota?.(board);
  await autopilotLoop?.tick({ status: 'observed' }, false, quota?.quota);
  const attention = evaluateBoardAttention(board, input.previous ?? null, { seat_quota_resets_at: quota?.resets });
  const open = new Set(attention.findings.map(attentionFindingKey));
  // A slot that keeps no open key leaves the map: a watcher that runs for days keeps no empty slot for each terminal.
  const next = new Map<string, Map<string, AttentionSentEntryV1>>();
  for (const [slot, entries] of prior) {
    const held = [...entries].filter(([key]) => open.has(key));
    if (held.length > 0) next.set(slot, new Map(held));
  }
  for (const finding of attention.findings) log({ kind: 'finding', rule: finding.rule, route: finding.route, message: finding.message });
  const reviewLines = input.review === undefined ? [] : await reviewWindow(input.review, log);
  const plan = planAttentionDeliveries(board, attention, advisorWakes(input.log_path, started), prior, started.getTime());
  const end = Math.min(started.getTime() + plan.window_ms, quota?.wake_at_ms ?? Infinity);
  if (!input.deliver) {
    await sleep(Math.max(0, end - now().getTime()));
    return next;
  }
  await deliverAttentionWindow({ parent: input.parent, host: input.host, board, plan, next, now, sleep, end, reviewLines,
    reviewIntervalMs: REVIEW_COLLECT_TICK_MS, reviewTick, autopilotLoop, log });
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
  /** The Herdr space for review tabs; set to start the watcher with `--review`. */
  readonly review_space?: string;
}): { readonly address: string; readonly started: boolean } {
  const scope = { repository: input.repository_id, parent: input.parent };
  const refuse = (detail: string) => new AttentionWatchError(`hc did not start the attention watcher: ${detail}`);
  const read = input.host.watchers(scope);
  if (read.status === 'failed') throw refuse(read.detail);
  const live = read.watchers.find(watcher => watcher.state === 'live');
  if (live !== undefined) return { address: live.address, started: false };
  const started = input.host.startWatcher(scope, input.repo_root, [...input.cli, 'board', 'attention', '--parent', String(input.parent), '--watch', '--deliver',
    ...(input.review_space === undefined ? [] : ['--review', '--space', input.review_space])]);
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
