import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AdvisorTimerHostPortsV1 } from '../../core/board/attention-delivery';
import {
  ADVISOR_PLAN_DIRECTORY,
  AUTOPILOT_STATE_RELATIVE_PATH,
  AutopilotError,
  advisorTickCadenceMinutes,
  isAutopilotEnabled,
  type AutopilotQuotaAuthorityV1,
  type AutopilotStateV1,
  type BoardWorkerCapacityV1,
  type planAdvisorTimerTick,
} from '../../core/board/autopilot';
import type { BoardHostPortsV1 } from '../../core/board/board';
import { busyRepositoryWorkerCount } from '../../core/board/desk';
import { accountExhaustedResetAt, decodeQuotaReport, type QuotaReport } from '../../core/board/quota';
import type { SeatOverridesV1 } from '../../core/board/seat-overrides';
import { effectiveSeatConfig, seatAccount, seatAccountQuotas, seatOnCredits } from '../../core/board/seat-routing';
import type { SeatId, SeatsConfigV1 } from '../../core/board/seats-settings';
import { resolveGitCommonDirectory } from '../git/common-directory';
import { configuredGitBinary, withoutRepositorySelectingGitEnv } from '../git/runner';
import { readAutopilotStateAtPath, type AutopilotStateReadV1 } from './autopilot-store';

export interface AttentionSeatConfiguration {
  readonly seats: SeatsConfigV1;
  readonly overrides: SeatOverridesV1;
}

export interface AttentionQuotaPorts {
  readonly readQuota: () => QuotaReport | Promise<QuotaReport>;
  readonly readSeats: () => AttentionSeatConfiguration;
}

export interface AdvisorTimerTickResultV1 {
  readonly outcome: 'sent' | 'skipped' | 'send_failed' | 'unknown' | 'error';
  readonly terminal: string | null;
  readonly reason: string | null;
  readonly detail: string | null;
  /** Relative ms until the next scheduled tick or retry; null when only the state-refresh interval applies. */
  readonly next_due_ms: number | null;
}

/** `undefined` means the account read cannot confirm whether a quota wait has ended. */
export function seatQuotaResetLookup(
  { seats, overrides }: AttentionSeatConfiguration,
  report: QuotaReport,
  nowMs: number,
): (id: SeatId) => string | null | undefined {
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

export async function readAutopilotQuotaAuthority(
  readQuota: AttentionQuotaPorts['readQuota'],
): Promise<AutopilotQuotaAuthorityV1> {
  try {
    return { status: 'observed', report: decodeQuotaReport(await readQuota()) };
  } catch (error) {
    return { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  }
}

export function deliverAutopilotTick(
  host: Pick<AdvisorTimerHostPortsV1, 'send'>,
  recordTick: (now: Date) => AutopilotStateReadV1,
  plan: Extract<ReturnType<typeof planAdvisorTimerTick>, { readonly action: 'send' }>,
  now: Date,
  deferMs: number,
  onSendAttempted?: () => void,
): AdvisorTimerTickResultV1 {
  const sent = host.send(plan.terminal, plan.text);
  if (sent.status === 'failed') {
    return { outcome: 'send_failed', terminal: plan.terminal, reason: sent.reason, detail: sent.detail, next_due_ms: deferMs };
  }
  onSendAttempted?.();
  if (sent.status === 'unknown') {
    return { outcome: 'unknown', terminal: plan.terminal, reason: sent.reason, detail: sent.detail, next_due_ms: plan.next_due_ms };
  }
  try {
    recordTick(now);
  } catch (error) {
    return {
      outcome: 'error',
      terminal: plan.terminal,
      reason: error instanceof AutopilotError ? error.code : 'autopilot_store_failed',
      detail: error instanceof Error ? error.message : String(error),
      next_due_ms: plan.next_due_ms,
    };
  }
  return { outcome: 'sent', terminal: plan.terminal, reason: null, detail: null, next_due_ms: plan.next_due_ms };
}

export function readAutopilotTickState(
  readState: () => AutopilotStateReadV1,
): { readonly ok: true; readonly read: AutopilotStateReadV1 } | { readonly ok: false; readonly result: AdvisorTimerTickResultV1 } {
  try {
    return { ok: true, read: readState() };
  } catch (error) {
    if (error instanceof AutopilotError) {
      return { ok: false, result: { outcome: 'error', terminal: null, reason: error.code, detail: error.message, next_due_ms: null } };
    }
    throw error;
  }
}

export function checkAdvisorTimerSchedule(
  state: AutopilotStateV1,
  nowMs: number,
  deferred: { readonly scheduleKey: string; readonly retryAtMs: number } | null,
  dueAtMs: number,
  lastSentAtMs: number | null,
  tickKind: 'early' | 'regular',
): { readonly ready: true; readonly scheduleKey: string; readonly cadenceMs: number }
  | { readonly ready: false; readonly clearDeferred: boolean; readonly result: AdvisorTimerTickResultV1 } {
  const cadenceMs = advisorTickCadenceMinutes(state) * 60_000;
  const scheduleKey = `${tickKind}:${isAutopilotEnabled(state)}:${cadenceMs}:${state.last_advisor_tick_at ?? ''}:${lastSentAtMs ?? ''}`;
  if (deferred !== null && deferred.scheduleKey === scheduleKey && nowMs < deferred.retryAtMs) {
    return {
      ready: false,
      clearDeferred: false,
      result: { outcome: 'skipped', terminal: null, reason: 'not_due', detail: null, next_due_ms: deferred.retryAtMs - nowMs },
    };
  }
  if (nowMs < dueAtMs) {
    return {
      ready: false,
      clearDeferred: true,
      result: { outcome: 'skipped', terminal: null, reason: 'not_due', detail: null, next_due_ms: dueAtMs - nowMs },
    };
  }
  return { ready: true, scheduleKey, cadenceMs };
}

/** Reports capacity only when local auto-pilot state and the post-action seat inventory are known. */
export function readBoardWorkerCapacity(
  repoRoot: string,
  repositoryId: string,
  readTerminals: BoardHostPortsV1['seatTerminals'],
  env: NodeJS.ProcessEnv = process.env,
): BoardWorkerCapacityV1 | undefined {
  let state: AutopilotStateV1;
  try {
    const gitEnv = withoutRepositorySelectingGitEnv(env);
    const commonDir = resolveGitCommonDirectory(repoRoot, configuredGitBinary(gitEnv), undefined, gitEnv);
    state = readAutopilotStateAtPath(join(commonDir, AUTOPILOT_STATE_RELATIVE_PATH)).state;
  } catch (error) {
    // Capacity is optional after cleanup. State decode errors and filesystem failures omit it.
    if (error instanceof AutopilotError || (error instanceof Error && 'code' in error)) return undefined;
    throw error;
  }
  if (!isAutopilotEnabled(state)) return undefined;
  const read = readTerminals(repositoryId);
  if (read.status === 'unavailable') return undefined;
  const busy = busyRepositoryWorkerCount(read.terminals);
  const target = state.target_parallel_workers;
  if (busy >= target) return undefined;
  return { busy, target, free_slots: target - busy, latest_advisor_plan: latestAdvisorPlan(repositoryId) };
}

function latestAdvisorPlan(repositoryId: string): string | null {
  const prefix = `${repositoryId}-`;
  try {
    const latest = readdirSync(ADVISOR_PLAN_DIRECTORY, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.startsWith(prefix) && /^\d{8}-\d{4}\.md$/u.test(entry.name.slice(prefix.length)))
      .map(entry => entry.name)
      .sort()
      .at(-1);
    return latest === undefined ? null : `${ADVISOR_PLAN_DIRECTORY}/${latest}`;
  } catch (error) {
    // Plan files are optional, and an unreadable directory cannot establish a path.
    if ((error as NodeJS.ErrnoException).code === undefined) throw error;
    return null;
  }
}
