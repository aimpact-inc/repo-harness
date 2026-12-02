import { appendFileSync, mkdirSync } from 'node:fs';
import { devNull } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AdvisorTimerHostPortsV1 } from '../../core/board/attention-delivery';
import {
  ADVISOR_EARLY_TICK_INTERVAL_MS,
  AUTOPILOT_BUSY_RETRY_MS,
  autopilotQuotaProblem,
  isAutopilotEnabled,
  nextAdvisorTickAtMs,
  planAdvisorTimerTick,
  type AdvisorParentsAuthorityV1,
  type AutopilotStateV1,
} from '../../core/board/autopilot';
import {
  ADVISOR_STALL_THRESHOLD,
  classifyAdvisorTimerSeatEvent,
  formatAdvisorStallNotice,
  formatCapacityReadyNotice,
  isAdvisorStallSkipReason,
  isOrchestratorSettled,
  resolveLiveOrchestratorSeat,
  type AdvisorTimerWakeKind,
} from '../../core/board/autopilot-tick-delivery';
import type { BoardHostPortsV1, BoardSeatTerminalReadV1 } from '../../core/board/board';
import { busyRepositoryWorkerCount } from '../../core/board/desk';
import { DispatchError, planDispatch } from '../../core/board/dispatch';
import type { BoardParentV1 } from '../../core/board/parents';
import { seatAccountQuotas } from '../../core/board/seat-routing';
import { BoardSourceError } from '../../core/board/source';
import type { BoardParentsReadWithRepositoryV1 } from './parents';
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
import { BoardCollectError, readIssueComments, readParent } from './collect';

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

const CLI_ENTRY = fileURLToPath(new URL('../../cli/index.ts', import.meta.url));
const verifiedWatchHosts = new WeakSet<object>();

export type AdvisorTimerEventSubscriber = (labels: HcLabels, onItem: (item: HcStreamItem) => void) => HcEventStream;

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
  /** Optional effect seam for tests; defaults in verified `--watch` hosts to `hcGet(address).labels['herdr.space']`. */
  readonly readOrchestratorSpace?: (address: string) => string | null;
  /** Optional effect seam for tests; defaults in verified `--watch` hosts to `startAttentionWatch`. */
  readonly reconcileAttentionWatch?: (input: {
    readonly parent: number;
    readonly repository_id: number;
    readonly repo_root: string;
    readonly review_space: string;
  }) => { readonly address: string; readonly started: boolean };
}

type AdvisorTimerParentsAuthorityV1 =
  | {
      readonly status: 'observed';
      readonly repository_id: number;
      readonly repository: string;
      readonly parents: readonly number[];
      readonly parent_details: readonly BoardParentV1[];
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
}): (now: Date, wake?: AdvisorTimerWakeKind | null) => Promise<AdvisorTimerTickResultV1> {
  let deferred: { readonly scheduleKey: string; readonly retryAtMs: number; readonly reason: string } | null = null;
  let lastSentAtMs: number | null = null;
  let previousBusy: number | null = null;
  let earlyTickAtMs: number | null = null;
  let pendingCapacityPulse = false;
  let consecutiveAdvisorStalls = 0;
  let stallAlerted = false;
  let reconciledOnStartup = false;
  let commonDir: string | null = null;
  const readTerminals = () => input.ports.seatTerminals(String(input.repository_id));
  const liveWatchHost = verifiedWatchHosts.has(input.host);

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

  const emitCapacityReadyIfEligible = async (
    state: AutopilotStateV1,
    terminals: readonly BoardSeatTerminalReadV1[],
    observedParents?: AdvisorTimerParentsAuthorityV1,
  ): Promise<void> => {
    if (!pendingCapacityPulse || readReadyUnits === undefined) return;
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
    for (const parent of activeOpenParents(parents.parent_details, terminals)) {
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

  return async (now, wake = null) => {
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
      const dueAtMs = earlyDueAtMs ?? regularDueAtMs;
      const tickKind = earlyDueAtMs === null ? 'regular' : 'early';
      const schedule = checkAdvisorTimerSchedule(state, nowMs, deferred, dueAtMs, lastSentAtMs, tickKind);
      if (!schedule.ready) {
        if (schedule.clearDeferred) deferred = null;
        // Observe worker-slot drops for capacity-ready even when a regular tick is deferred (e.g. advisor busy/in reset).
        if (enabled && readReadyUnits !== undefined && nowMs >= regularDueAtMs) {
          preReadTerminals = readTerminals();
          if (preReadTerminals.status === 'observed') {
            const busy = busyRepositoryWorkerCount(preReadTerminals.terminals);
            const dropped = previousBusy !== null && previousBusy > busy;
            previousBusy = busy;
            if (busy >= state.target_parallel_workers) pendingCapacityPulse = false;
            else if (dropped) pendingCapacityPulse = true;
            await emitCapacityReadyIfEligible(state, preReadTerminals.terminals);
          }
        }
        // Reconcile active attention-watch processes on startup even if the first cycle is not due.
        if (reconcileAttentionWatch !== undefined && !reconciledOnStartup) {
          const startupParents = readAdvisorParentsAuthority(input.ports.readParents);
          if (startupParents.status === 'observed' && startupParents.repository_id === input.repository_id) {
            reconcileActiveWatchers(startupParents.parent_details, preReadTerminals ?? readTerminals());
          }
        }
        return schedule.result;
      }
      const { scheduleKey, cadenceMs } = schedule;
      deferred = null;
      const retryLimitMs = tickKind === 'early' ? regularDueAtMs - nowMs : Infinity;
      const deferMs = Math.min(AUTOPILOT_BUSY_RETRY_MS, cadenceMs, retryLimitMs);

      const parents = readAdvisorParentsAuthority(input.ports.readParents);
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
      const parentsAuthority: AdvisorParentsAuthorityV1 = {
        status: 'observed',
        repository: parents.repository,
        parents: parents.parents,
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
        if (tickKind === 'early' && busy >= state.target_parallel_workers) {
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
        earlyTickAtMs = null;
      });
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

const WAKE_PRIORITY: Readonly<Record<AdvisorTimerWakeKind, number>> = {
  advisor_ready: 4,
  worker_changed: 3,
  orchestrator_ready: 2,
  missed: 1,
};

function mergeWakeKind(current: AdvisorTimerWakeKind | null, next: AdvisorTimerWakeKind): AdvisorTimerWakeKind {
  if (current === null) return next;
  return WAKE_PRIORITY[next] > WAKE_PRIORITY[current] ? next : current;
}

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

interface AdvisorTimerWakeHub {
  consumeNextWake(): AdvisorTimerWakeKind | null;
  waitOrTimeout(ms: number): Promise<void>;
  close(): void;
}

function createAdvisorTimerWakeHub(
  repositoryId: number,
  subscribe: AdvisorTimerEventSubscriber,
  reconnectMs: number,
  signal?: AbortSignal,
): AdvisorTimerWakeHub {
  const initialReconnectMs = Math.max(10, reconnectMs);
  let closed = false;
  let connectedOnce = false;
  let stream: HcEventStream | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let nextReconnectMs = initialReconnectMs;
  let snapshotSeq = -1;
  const terminalSeats = new Map<string, string | undefined>();
  let nextWake: AdvisorTimerWakeKind | null = null;
  let waiter: ((wake: AdvisorTimerWakeKind) => void) | null = null;

  const triggerWake = (kind: AdvisorTimerWakeKind): void => {
    if (closed) return;
    if (waiter !== null) {
      const wake = waiter;
      waiter = null;
      wake(kind);
    } else {
      nextWake = mergeWakeKind(nextWake, kind);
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
    if (closed || reconnectTimer !== null) return;
    const delay = nextReconnectMs;
    nextReconnectMs = Math.min(nextReconnectMs * 2, AUTOPILOT_STATE_REFRESH_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    reconnectTimer.unref?.();
  };

  const connect = (): void => {
    if (closed || stream !== null) return;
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

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const current = stream;
    stream = null;
    current?.close();
    if (waiter !== null) {
      const wake = waiter;
      waiter = null;
      wake('missed');
    }
  };

  if (signal !== undefined) {
    if (signal.aborted) close();
    else signal.addEventListener('abort', close, { once: true });
  }

  connect();

  return {
    consumeNextWake(): AdvisorTimerWakeKind | null {
      const wake = nextWake;
      nextWake = null;
      return wake;
    },
    waitOrTimeout(ms: number): Promise<void> {
      if (closed || nextWake !== null) return Promise.resolve();
      if (stream === null && reconnectTimer === null) connect();
      return new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          waiter = null;
          resolve();
        }, Math.max(1, ms));
        waiter = (wake) => {
          clearTimeout(timer);
          if (!closed) nextWake = mergeWakeKind(nextWake, wake);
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
  readonly tick: (now: Date, wake?: AdvisorTimerWakeKind | null) => AdvisorTimerTickResultV1 | Promise<AdvisorTimerTickResultV1>;
  readonly log_path: string;
  readonly refresh_ms?: number;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Optional `hcEvents` subscriber for tests; defaults to `hcEvents` when `sleep` is omitted. */
  readonly subscribeEvents?: AdvisorTimerEventSubscriber;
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
  const useEventHub = input.subscribeEvents !== undefined || input.sleep === undefined;
  let hub = useEventHub ? cycleWakeHubs.get(input.tick) : undefined;
  const wake = hub?.consumeNextWake() ?? null;
  const started = now();
  const result = await input.tick(started, wake);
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
      const subscribe = input.subscribeEvents ?? ((labels, onItem) => hcEvents(labels, onItem));
      hub = createAdvisorTimerWakeHub(
        input.repository_id,
        subscribe,
        input.reconnect_ms ?? ADVISOR_TIMER_EVENT_RECONNECT_MS,
        input.signal,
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
