import { ROLE_SEAT_IDS, isReviewSeat, isWorkerSeat, type SeatId } from '../seats-settings';
import { executionSlotKeepReason, type ExecutionSlotState } from './execution-slots';

/** The seat limit without a plan: at most 8 active writer seats (`orchestrator.md`, seat limits). */
export const ISSUE_FLOW_WORKER_LIMIT = 8;
/** Total live worker seats per parent: twice the busy target so waiting (`done`/`idle`) workers can coexist up to 16. */
export const ISSUE_FLOW_LIVE_WORKER_LIMIT = ISSUE_FLOW_WORKER_LIMIT * 2;
export const REVIEW_SEATS = new Set<string>(ROLE_SEAT_IDS.filter(isReviewSeat));
/** Worker and review task seats monitored for quota reset recovery (A23). */
export const isTaskSeat = (seat: string): boolean => isWorkerSeat(seat) || REVIEW_SEATS.has(seat);
/** Every seat observed by A22 liveness monitoring, including `orchestrator` (#3796). */
export const isA22ObservedSeat = (seat: string): boolean => isTaskSeat(seat) || seat === 'orchestrator';

const HC_STATUS_WORDS = ['working', 'blocked', 'error', 'done', 'idle'] as const;
export type HcStatusClass = typeof HC_STATUS_WORDS[number] | 'unreported' | 'other';

/** The one reading of the hc status word: `unreported` is no word, `other` is a word outside the hc docs. */
export function hcStatusClass(status: string | null): HcStatusClass {
  if (status === null) return 'unreported';
  return (HC_STATUS_WORDS as readonly string[]).includes(status) ? status as HcStatusClass : 'other';
}

/** `over` is an allow list, so a missing or new status word never reads as a finished turn. */
const SEAT_TURN: Readonly<Record<HcStatusClass, 'over' | 'running' | 'unknown'>> = {
  idle: 'over', done: 'over', working: 'running', blocked: 'running', error: 'unknown', unreported: 'unknown', other: 'unknown',
};

/** The turn of a seat as its hc status word proves it. */
export function seatTurnState(status: string | null): 'over' | 'running' | 'unknown' {
  return SEAT_TURN[hcStatusClass(status)];
}

/** True when a live worker's hc status uses a busy writer slot: every status except `done` and `idle` (missing or unknown counts as busy). */
export function isBusyWorkerStatus(status: string | null | undefined): boolean {
  const word = hcStatusClass(status ?? null);
  return word !== 'done' && word !== 'idle';
}

export interface SeatBusyInput {
  readonly status?: string | null;
  readonly execution_slot?: ExecutionSlotState;
}

/**
 * The one busy rule of a live seat: its hc status, or an execution slot that is not proven free. A wake can start a
 * turn from outside the pane, so hc can report `idle` while the turn runs.
 */
export function isBusySeat({ status, execution_slot }: SeatBusyInput): boolean {
  return isBusyWorkerStatus(status) || executionSlotKeepReason(execution_slot) !== null;
}

export interface ParentWorkerSeatInput extends SeatBusyInput {
  readonly state: 'live' | 'finished';
  readonly seat?: string;
  readonly parent?: string | null;
}

export interface ParentWorkerCounts {
  readonly busy: number;
  readonly live: number;
}

/**
 * Busy and live worker seat counts for one parent: live worker seats carrying `parent`.
 * Used by planDispatch before launching additional work.
 */
export function parentWorkerCounts(
  terminals: readonly ParentWorkerSeatInput[],
  parent: string | null,
): ParentWorkerCounts {
  return workerCounts(parent === null ? [] : terminals.filter(terminal => terminal.parent === parent));
}

function workerCounts(terminals: readonly Omit<ParentWorkerSeatInput, 'parent'>[]): ParentWorkerCounts {
  let busy = 0;
  let live = 0;
  for (const terminal of terminals) {
    if (terminal.state !== 'live' || terminal.seat === undefined || !isWorkerSeat(terminal.seat as SeatId)) continue;
    live += 1;
    if (isBusySeat(terminal)) busy += 1;
  }
  return { busy, live };
}
