import { AdvisorSeatError, resolveAdvisorSeat } from './advisor-seat';
import { advisorTurnState } from './advisor-turn-state';
import type {
  AdvisorParentsAuthorityV1,
  AutopilotQuotaAuthorityV1,
  AutopilotStateV1,
  AutopilotStatusDocumentV1,
  AutopilotTickPlanV1,
  AutopilotTickSkipReason,
} from './autopilot';
import type { BoardHostPortsV1, BoardSeatTerminalReadV1 } from './board';
import type { QuotaReport } from './quota';
import { isWorkerSeat, type SeatId } from './seats-settings';

export type AdvisorStallSkipReason = 'advisor_busy' | 'advisor_status_unknown' | 'advisor_in_reset';

export const ADVISOR_STALL_SKIP_REASONS: ReadonlySet<AutopilotTickSkipReason> = new Set<AdvisorStallSkipReason>([
  'advisor_busy',
  'advisor_status_unknown',
  'advisor_in_reset',
]);

/** Escalate `[rh-attention] P1 advisor-stall` once this many consecutive ticks skip on advisor stall/reset. */
export const ADVISOR_STALL_THRESHOLD = 2;

export type AdvisorTimerWakeKind = 'advisor_ready' | 'worker_changed' | 'orchestrator_ready' | 'missed';

export function isAdvisorStallSkipReason(reason: string | null): reason is AdvisorStallSkipReason {
  return reason !== null && ADVISOR_STALL_SKIP_REASONS.has(reason as AutopilotTickSkipReason);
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

/** Zero-token wakeup pointer sent to a settled orchestrator when worker slots free up on an active parent with ready units. */
export function formatCapacityReadyNotice(input: {
  readonly repository_id: number;
  readonly parent: number;
  readonly busy: number;
  readonly target: number;
  readonly ready_units: number;
}): string {
  const free = Math.max(0, input.target - input.busy);
  return `[rh-notice] capacity-ready #${input.parent} repository=${input.repository_id} workers=${input.busy}/${input.target} free=${free} ready=${input.ready_units}: run \`rh board dispatch --parent ${input.parent} --space <space>\`.`;
}

/** P1 stall notice escalated to the live orchestrator after consecutive advisor-timer skips. */
export function formatAdvisorStallNotice(input: {
  readonly repository_id: number;
  readonly consecutive_skips: number;
  readonly reason: AdvisorStallSkipReason;
  readonly terminal: string | null;
  readonly detail: string;
}): string {
  const seat = input.terminal === null ? 'advisor' : `advisor ${input.terminal}`;
  return `[rh-attention] P1 advisor-stall repository=${input.repository_id}: ${input.consecutive_skips} consecutive skipped ticks (${input.reason}) on ${seat} — ${input.detail}`;
}

/** Classify one `hc events` terminal transition into an advisor-timer wakeup trigger, or null when irrelevant. */
export function classifyAdvisorTimerSeatEvent(
  seat: string | undefined,
  event: string,
  statusState: string | null,
): Exclude<AdvisorTimerWakeKind, 'missed'> | null {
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
    readonly now: Date;
    readonly terminals: ReturnType<BoardHostPortsV1['seatTerminals']>;
    readonly advisor_in_reset: boolean;
    readonly defer_ms: number;
    readonly cadence_ms: number;
  },
  formatMessage: (args: {
    readonly repository_id: number;
    readonly repository: string;
    readonly parents: readonly number[];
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
