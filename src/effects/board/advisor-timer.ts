import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
import type { BoardHostPortsV1 } from '../../core/board/board';
import { busyRepositoryWorkerCount } from '../../core/board/desk';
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
  checkAdvisorTimerSchedule,
  deliverAutopilotTick,
  readAutopilotQuotaAuthority,
  readAutopilotTickState,
  seatQuotaResetLookup,
  type AdvisorTimerTickResultV1,
  type AttentionQuotaPorts,
} from './attention-autopilot';
import { sleepFor } from './attention-window';
import type { AutopilotStateReadV1 } from './autopilot-store';
import { BoardCollectError } from './collect';

/**
 * Resident per-repository advisor dispatch-plan timer (#3762). Runs in its own hc terminal with
 * `repo-harness.service=advisor-timer` and `repo-harness.repository=<id>`, asks the live advisor
 * for a dispatch plan on `cadence_minutes` when auto-pilot is on or 120 minutes when off, and
 * continues across transient board, quota or state read failures with bounded retries.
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
  readonly isAdvisorInReset: (repositoryId: number) => boolean;
}

type AdvisorTimerParentsAuthorityV1 =
  | { readonly status: 'observed'; readonly repository_id: number; readonly repository: string; readonly parents: readonly number[] }
  | { readonly status: 'unavailable'; readonly reason: string };

function readAdvisorParentsAuthority(readParents: AdvisorTimerPortsV1['readParents']): AdvisorTimerParentsAuthorityV1 {
  try {
    const read = readParents();
    return {
      status: 'observed',
      repository_id: read.repository_id,
      repository: read.parents.repository,
      parents: read.parents.parents.map(parent => parent.number),
    };
  } catch (error) {
    return { status: 'unavailable', reason: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  }
}

/**
 * Dynamic label-resolved per-repository advisor ticker (#3762). Holds the per-repository send lock
 * across the state read, due check, parents/quota reads, advisor send and stamp write so two timers
 * for one repository never double-send, and tracks `lastSentAtMs` in memory so a failed stamp write
 * after a confirmed send does not send again in the same interval.
 */
export function advisorTimerTicker(input: {
  readonly repository_id: number;
  readonly repo_root: string;
  readonly host: Pick<AdvisorTimerHostPortsV1, 'send'>;
  readonly ports: AdvisorTimerPortsV1;
}): (now: Date) => Promise<AdvisorTimerTickResultV1> {
  let deferred: { readonly scheduleKey: string; readonly retryAtMs: number } | null = null;
  let lastSentAtMs: number | null = null;
  let previousBusy: number | null = null;
  let earlyTickAtMs: number | null = null;
  let commonDir: string | null = null;
  const readTerminals = () => input.ports.seatTerminals(String(input.repository_id));

  const observeEarlyTick = (state: AutopilotStateV1, nowMs: number): number | null => {
    const terminals = readTerminals();
    if (terminals.status !== 'observed') return null;
    const busy = busyRepositoryWorkerCount(terminals.terminals);
    const dropped = previousBusy !== null && previousBusy > busy;
    previousBusy = busy;
    if (busy >= state.target_parallel_workers) {
      earlyTickAtMs = null;
      return null;
    }
    const earliest = nextAdvisorTickAtMs(state, lastSentAtMs, ADVISOR_EARLY_TICK_INTERVAL_MS);
    if (earlyTickAtMs !== null && earlyTickAtMs < earliest) earlyTickAtMs = null;
    // Keep eligible drops through the planner's usual retries while capacity is still free.
    if (dropped && nowMs >= earliest) earlyTickAtMs = nowMs;
    return earlyTickAtMs;
  };

  return async (now) => {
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
      const enabled = isAutopilotEnabled(state);
      const regularDueAtMs = nextAdvisorTickAtMs(state, lastSentAtMs);
      let earlyDueAtMs: number | null = null;
      if (!enabled || nowMs >= regularDueAtMs) {
        if (!enabled) previousBusy = null;
        earlyTickAtMs = null;
      } else {
        earlyDueAtMs = observeEarlyTick(state, nowMs);
      }
      const dueAtMs = earlyDueAtMs ?? regularDueAtMs;
      const tickKind = earlyDueAtMs === null ? 'regular' : 'early';
      const schedule = checkAdvisorTimerSchedule(state, nowMs, deferred, dueAtMs, lastSentAtMs, tickKind);
      if (!schedule.ready) {
        if (schedule.clearDeferred) deferred = null;
        return schedule.result;
      }
      const { scheduleKey, cadenceMs } = schedule;
      deferred = null;
      const retryLimitMs = tickKind === 'early' ? regularDueAtMs - nowMs : Infinity;
      const deferMs = Math.min(AUTOPILOT_BUSY_RETRY_MS, cadenceMs, retryLimitMs);

      const parents = readAdvisorParentsAuthority(input.ports.readParents);
      if (parents.status === 'unavailable') {
        deferred = { scheduleKey, retryAtMs: nowMs + deferMs };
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
        deferred = { scheduleKey, retryAtMs: nowMs + deferMs };
        return { outcome: 'skipped', terminal: null, reason: quotaIssue.reason, detail: quotaIssue.detail, next_due_ms: deferMs };
      }

      const terminals = readTerminals();
      if (enabled && terminals.status === 'observed') {
        previousBusy = busyRepositoryWorkerCount(terminals.terminals);
        if (tickKind === 'early' && previousBusy >= state.target_parallel_workers) {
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
        advisor_in_reset: input.ports.isAdvisorInReset(input.repository_id),
        advisor_quota_resets_at: advisorResetAt,
        due_at_ms: dueAtMs,
      });
      if (plan.action === 'skip') {
        const retryMs = Math.min(plan.next_due_ms ?? deferMs, retryLimitMs);
        deferred = { scheduleKey, retryAtMs: nowMs + retryMs };
        return { outcome: 'skipped', terminal: plan.terminal, reason: plan.reason, detail: plan.detail, next_due_ms: retryMs };
      }
      lock.assertOwned();
      const delivered = deliverAutopilotTick(input.host, input.ports.recordTick, plan, now, deferMs, () => {
        lastSentAtMs = nowMs;
        earlyTickAtMs = null;
      });
      if (delivered.outcome === 'send_failed') deferred = { scheduleKey, retryAtMs: nowMs + deferMs };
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

export interface AdvisorTimerCycleInput {
  readonly repository_id: number;
  readonly tick: (now: Date) => AdvisorTimerTickResultV1 | Promise<AdvisorTimerTickResultV1>;
  readonly log_path: string;
  readonly refresh_ms?: number;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * One timer cycle: run the ticker, log every non-`not_due` outcome, and sleep up to `refresh_ms`
 * (or until an earlier due/retry instant) so local state changes take effect without a restart.
 */
export async function runAdvisorTimerCycle(input: AdvisorTimerCycleInput): Promise<AdvisorTimerTickResultV1> {
  const now = input.now ?? (() => new Date());
  const sleep = input.sleep ?? sleepFor;
  const refreshMs = Math.max(1, input.refresh_ms ?? AUTOPILOT_STATE_REFRESH_MS);
  const started = now();
  const result = await input.tick(started);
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
  await sleep(Math.max(1, wakeAt - completedMs));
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
