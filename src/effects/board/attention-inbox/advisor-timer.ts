import type { AdvisorTimerHostPortsV1 } from '../../../core/board/attention-inbox/attention-delivery';
import {
  isAutopilotStallSkipReason,
  type AdvisorTimerWakeKind,
} from '../../../core/board/seats-dispatch/autopilot-tick-delivery';
import { OWNER_DIGEST_TIMES_ENV_KEY, OwnerInboxError, parseDigestTimes } from '../../../core/board/attention-inbox/owner-inbox';
import { resolveGitCommonDirectory } from '../../git/common-directory';
import { withExclusiveDirectoryLock } from '../../locking/exclusive-directory-lock';
import { hcEvents } from '../../terminal/herdr-core';
import type { AdvisorTimerTickResultV1 } from './attention-autopilot';
import { sleepFor } from './attention-window';
import { BoardCollectError } from '../collect-gh';
import {
  appendAdvisorTimerLog,
  checkAdvisorTimerLogStall,
  formatAdvisorTimerDoctorStallDetail,
  readLastAdvisorTimerLogRecord,
} from './advisor-timer-log';
import {
  ADVISOR_TIMER_EVENT_RECONNECT_MS,
  ADVISOR_TIMER_LOCK_RELATIVE_PATH,
  ADVISOR_TIMER_START_COMMAND,
  AUTOPILOT_STATE_REFRESH_MS,
  AdvisorTimerError,
  verifiedWatchHosts,
  type AdvisorTimerEventSubscriber,
  type AdvisorTimerIssueEventSubscriber,
  type AdvisorTimerTickWakeContext,
} from './advisor-timer-shared';
import { createAdvisorTimerWakeHub, type AdvisorTimerWakeHub } from './advisor-timer-wake';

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
