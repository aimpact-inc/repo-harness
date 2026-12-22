import type { BoardItemV1, BoardPullRequestV1, BoardSeatTerminalReadV1, BoardTerminalV1, BoardV1 } from '../board-contract';
import { branchPullRequests, itemPullRequests, newestActivePullRequest } from '../pull-requests';
import { ROLE_SEAT_IDS, isReviewSeat, isWorkerSeat, type SeatId } from '../seats-settings';
import { executionSlotKeepReason, type ExecutionSlotState } from './execution-slots';

/**
 * The room rules of one board: which seats have a desk, the state of a desk,
 * and the worker limit. The Office room and the stored
 * board summary read these rules, so the two cannot differ.
 */

/** A seat terminal whose labels the board accepted. */
export type BoardSeatTerminal = Extract<BoardTerminalV1, { readonly seat_status: 'observed' }>;

/** The seat limit without a plan: at most 8 active writer seats (`orchestrator.md`, seat limits). */
export const ISSUE_FLOW_WORKER_LIMIT = 8;
/** Total live worker seats per parent: twice the busy target so waiting (`done`/`idle`) workers can coexist up to 16. */
export const ISSUE_FLOW_LIVE_WORKER_LIMIT = ISSUE_FLOW_WORKER_LIMIT * 2;
export const REVIEW_SEATS = new Set<string>(ROLE_SEAT_IDS.filter(isReviewSeat));
/** Worker and review task seats monitored for quota reset recovery (A23). */
export const isTaskSeat = (seat: string): boolean => isWorkerSeat(seat) || REVIEW_SEATS.has(seat);
/** Every seat observed by A22 liveness monitoring, including `orchestrator` (#3796). */
export const isA22ObservedSeat = (seat: string): boolean => isTaskSeat(seat) || seat === 'orchestrator';

/** The desk states in legend order; `unknown` is a seat with no issue and no pull request. `deskState` holds the rule order. */
export const DESK_STATES = ['blocked', 'error', 'ci_failed', 'ci_pending', 'acceptance_queue', 'no_claim_status', 'coding', 'done', 'idle', 'unknown'] as const;
export type DeskState = typeof DESK_STATES[number];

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

/** Busy slots across the live terminals returned by a repository-scoped seat read. */
export function busyRepositoryWorkerCount(terminals: readonly (BoardSeatTerminalReadV1 & SeatBusyInput)[]): number {
  return workerCounts(terminals.map(({ state, status, execution_slot, labels }) => ({ state, status, execution_slot, seat: labels.seat }))).busy;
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
 * Shared by `planDispatch` and the Office room view so slot limits cannot drift.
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

export function liveSeats(terminals: readonly BoardTerminalV1[]): readonly BoardSeatTerminal[] {
  return terminals.flatMap(terminal => (terminal.seat_status === 'observed' && terminal.state === 'live' ? [terminal] : []));
}

/** Each live seat outside the stage has a desk. */
export const hasDesk = (seat: BoardSeatTerminal): boolean => seat.seat !== 'orchestrator';

export function seatItem(board: BoardV1, terminal: BoardSeatTerminal): BoardItemV1 | null {
  return board.items.find(item => item.number === terminal.issue)
    ?? (terminal.pr === null ? undefined : board.items.find(item => item.pull_requests.includes(terminal.pr!)))
    ?? null;
}

/**
 * The pull request of one seat: its direct `pr` label, else the item's newest open or merged pull request bound to this seat.
 * An observed seat branch binds only to pull requests on that head branch (`branchPullRequests`, matching `workerA22PullRequest`
 * and closeout `paneBinding`). Without an observed branch, a `Refs`-only merged pull request does not bind.
 */
export function seatPullRequest(board: BoardV1, terminal: BoardSeatTerminal, item: BoardItemV1 | null): BoardPullRequestV1 | null {
  if (terminal.pr !== null) return board.pull_requests.find(pr => pr.number === terminal.pr) ?? null;
  if (item === null) return null;
  const prs = terminal.branch !== null
    ? branchPullRequests(board, terminal.branch).filter(pr => item.pull_requests.includes(pr.number))
    : itemPullRequests(board, item).filter(pr => pr.state !== 'merged' || pr.closes.includes(item.number));
  return newestActivePullRequest(prs);
}

/** The acceptance queue: an open pull request whose required check passed and that is not accepted. */
export function isQueued(pr: BoardPullRequestV1): boolean {
  return pr.state === 'open' && pr.acceptance.status === 'not_accepted' && pr.required_check.status === 'success';
}

/** The desk state rules of the data map, first match wins. A seat reports blocked or error before any label or CI rule; an unreported or other word keeps the idle desk. */
export function deskState(terminal: BoardSeatTerminal & SeatBusyInput, item: BoardItemV1 | null, pr: BoardPullRequestV1 | null): DeskState {
  const word = hcStatusClass(terminal.status);
  if (word === 'blocked' || word === 'error') return word;
  if (terminal.issue === null && terminal.pr === null) return 'unknown';
  if (pr?.required_check.status === 'failure') return 'ci_failed';
  if (pr?.required_check.status === 'pending') return 'ci_pending';
  if (pr !== null && isQueued(pr)) return 'acceptance_queue';
  if (item?.claim_status.status_kind === 'none') return 'no_claim_status';
  if (word === 'working' || terminal.execution_slot === 'held') return 'coding';
  return word === 'done' ? 'done' : 'idle';
}

/** The plan worker limit, else the issue-flow limit. */
export function workerLimit(board: BoardV1 | null): number {
  return board?.plan.status === 'observed' ? board.plan.block.seat_limits.worker : ISSUE_FLOW_WORKER_LIMIT;
}
