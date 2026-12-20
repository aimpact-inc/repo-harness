import { A13_IDLE_MS } from '../attention';
import { formatBoardWorkerCapacity, type BoardWorkerCapacityV1 } from '../autopilot';
import type { BoardSeatTerminalReadV1 } from '../board-contract';
import type { SeatBusyInput } from '../seats-dispatch/desk';
import { executionSlotKeepReason } from '../seats-dispatch/execution-slots';
import { isReviewSeat, isWorkerSeat } from '../seats-settings';

/**
 * Pure selection rule for `rh board reap` (#3738, #4043): identifies finished live worker and review seats whose bound
 * managed task worktree root is gone or whose bound pull request is merged with a clean, pushed (or missing) checkout.
 * All filesystem, path, git, GitHub and worktree facts are collected outside this module and passed in as observations
 * so every failure or unknown value keeps the seat.
 */
export const BOARD_REAP_KIND = 'repo-harness.board-reap' as const;

export type BoardReapBinding = 'launch_cwd' | 'issue_label' | 'merged_pr';

export type BoardReapKeepReason =
  | 'caller_terminal'
  | 'seat_label_missing'
  | 'seat_not_reapable'
  | 'issue_label_invalid'
  | 'pr_label_invalid'
  | 'not_live'
  | 'status_not_reapable'
  | NonNullable<ReturnType<typeof executionSlotKeepReason>>
  | 'status_time_unknown'
  | 'idle_too_recent'
  | 'foreground_cwd_unknown'
  | 'worktrees_unreadable'
  | 'lstat_failed'
  | 'worktree_exists'
  | 'checkout_unbound'
  | 'launch_cwd_unknown'
  | 'launch_cwd_in_existing_checkout'
  | 'issue_worktree_exists'
  | 'merged_pr_checkout_unsafe'
  | 'live_child_terminal'
  | 'child_terminals_unreadable'
  | 'terminal_gone';

export type ReapForegroundObservationV1 =
  | { readonly status: 'unknown' }
  | { readonly status: 'lstat_error'; readonly code: string }
  | { readonly status: 'outside_managed_worktree' }
  | {
      readonly status: 'managed_worktree';
      readonly root: string;
      readonly slug: string;
      readonly root_state: 'missing' | 'exists' | 'lstat_error';
      readonly lstat_code?: string;
    };

export type ReapLaunchCwdObservationV1 =
  | { readonly status: 'unknown' }
  | {
      readonly status: 'observed';
      /** True when launch cwd is at or below the missing managed worktree root. */
      readonly in_worktree_root: boolean;
      /** True when launch cwd is at or below the primary checkout of this repository. */
      readonly in_primary_checkout: boolean;
      /** True when launch cwd is at or below another existing linked checkout of this repository. */
      readonly in_other_existing_checkout: boolean;
    };

export type ReapWorktreesObservationV1 =
  | {
      readonly status: 'observed';
      readonly primary: string;
      readonly linked: readonly string[];
      readonly slugs: readonly string[];
    }
  | { readonly status: 'unavailable'; readonly reason: string };

export type ReapChildrenObservationV1 =
  | { readonly status: 'observed'; readonly has_live_child: boolean }
  | { readonly status: 'unavailable'; readonly reason: string };

export type ReapShellChildrenObservationV1 =
  | { readonly status: 'observed'; readonly has_child_process: boolean }
  | { readonly status: 'unavailable'; readonly reason: string };

export type ReapMergedPrObservationV1 =
  | { readonly status: 'none' }
  | { readonly status: 'merged'; readonly pr: number; readonly issue?: number; readonly checkout_safe: boolean }
  | { readonly status: 'not_merged'; readonly pr?: number; readonly issue?: number }
  | { readonly status: 'unavailable'; readonly pr?: number; readonly issue?: number; readonly reason: string };

export interface BoardReapSeatInputV1 {
  readonly terminal: BoardSeatTerminalReadV1 & SeatBusyInput;
  readonly now_ms: number;
  readonly caller_terminal: string | null;
  readonly worktrees: ReapWorktreesObservationV1;
  readonly foreground: ReapForegroundObservationV1;
  readonly launch_cwd: ReapLaunchCwdObservationV1;
  /** Observed process-tree child check for a `status: null` shell seat; unreadable or any child process keeps the seat (#4043). */
  readonly shell_children?: ReapShellChildrenObservationV1;
  /** Optional observation for a seat carrying a `repo-harness.pr` label whose managed worktree is not proven gone (#4043). */
  readonly merged_pr?: ReapMergedPrObservationV1;
  /** Checked last: a missing or unavailable observation keeps the seat with `child_terminals_unreadable`. */
  readonly children?: ReapChildrenObservationV1;
}

export type BoardReapSelectionV1 =
  | {
      readonly address: string;
      readonly seat: string;
      readonly issue: number | null;
      readonly selected: true;
      readonly binding: BoardReapBinding;
      readonly worktree_root: string | null;
      readonly slug: string | null;
      readonly reason: null;
    }
  | {
      readonly address: string;
      readonly seat: string | null;
      readonly issue: number | null;
      readonly selected: false;
      readonly binding: null;
      readonly worktree_root: string | null;
      readonly slug: string | null;
      readonly reason: BoardReapKeepReason;
    };

export interface BoardReapSeatResultV1 {
  readonly address: string;
  readonly seat: string | null;
  readonly issue: number | null;
  readonly outcome: 'would_close' | 'closed' | 'kept';
  readonly reason: string | null;
  readonly binding: BoardReapBinding | null;
  readonly worktree_root: string | null;
}

export interface BoardReapCloseFailureV1 {
  readonly address: string;
  readonly reason: string;
}

export interface BoardReapResultV1 {
  readonly kind: typeof BOARD_REAP_KIND;
  readonly repository_id: string;
  readonly apply: boolean;
  readonly observed_at: string;
  readonly capacity?: BoardWorkerCapacityV1;
  readonly seats: readonly BoardReapSeatResultV1[];
  readonly close_failures: readonly BoardReapCloseFailureV1[];
}

const POSITIVE = /^[1-9][0-9]*$/u;

function isReapableSeat(seat: string): boolean {
  return isWorkerSeat(seat) || isReviewSeat(seat);
}

/** True when a status-null live seat is proven to be a bare interactive shell at its prompt with zero child processes (#4043, #4082). */
export function isBareShellAtPrompt(
  terminal: Pick<BoardSeatTerminalReadV1, 'status' | 'foreground_is_shell'>,
  shellChildren: ReapShellChildrenObservationV1 | undefined,
): boolean {
  return terminal.status === null
    && terminal.foreground_is_shell === true
    && shellChildren?.status === 'observed'
    && !shellChildren.has_child_process;
}

function worktreeGoneKeepReason(
  issue: number | null,
  worktrees: ReapWorktreesObservationV1,
  foreground: ReapForegroundObservationV1,
  launch_cwd: ReapLaunchCwdObservationV1,
): BoardReapKeepReason | null {
  if (foreground.status === 'unknown') return 'foreground_cwd_unknown';
  if (foreground.status === 'lstat_error') return 'lstat_failed';
  if (worktrees.status === 'unavailable') return 'worktrees_unreadable';
  if (foreground.status === 'outside_managed_worktree') return 'checkout_unbound';
  if (foreground.root_state === 'exists') return 'worktree_exists';
  if (foreground.root_state === 'lstat_error') return 'lstat_failed';

  if (launch_cwd.status === 'unknown') return 'launch_cwd_unknown';
  const boundByLaunch = launch_cwd.in_worktree_root;
  const boundByIssue = issue !== null && foreground.slug.startsWith(`${issue}-`);
  if (!boundByLaunch && !boundByIssue) return 'checkout_unbound';
  if (launch_cwd.in_other_existing_checkout) return 'launch_cwd_in_existing_checkout';
  if (launch_cwd.in_primary_checkout && !boundByIssue) return 'launch_cwd_in_existing_checkout';
  if (issue !== null && worktrees.slugs.some(slug => slug.startsWith(`${issue}-`))) return 'issue_worktree_exists';
  return null;
}

/** Pure selection rule for one repository seat. Every unreadable, unbound or ambiguous condition keeps the seat. */
export function evaluateReapSeat(input: BoardReapSeatInputV1): BoardReapSelectionV1 {
  const { terminal, now_ms, caller_terminal, worktrees, foreground, launch_cwd, shell_children, merged_pr, children } = input;
  const rawSeat = terminal.labels.seat;
  const seat = rawSeat !== undefined && rawSeat !== '' ? rawSeat : null;
  const rawIssue = terminal.labels.issue;
  const validIssue = rawIssue !== undefined && POSITIVE.test(rawIssue);
  const issue = validIssue ? Number(rawIssue) : null;
  const rawPr = terminal.labels.pr;
  const validPr = rawPr !== undefined && POSITIVE.test(rawPr);
  const pr = validPr ? Number(rawPr) : null;

  const keep = (reason: BoardReapKeepReason): BoardReapSelectionV1 => Object.freeze({
    address: terminal.address,
    seat,
    issue,
    selected: false,
    binding: null,
    worktree_root: null,
    slug: null,
    reason,
  });

  if (caller_terminal !== null && terminal.address === caller_terminal) return keep('caller_terminal');
  if (seat === null) return keep('seat_label_missing');
  if (!isReapableSeat(seat)) return keep('seat_not_reapable');
  if (rawIssue !== undefined && !validIssue) return keep('issue_label_invalid');
  if (rawPr !== undefined && !validPr) return keep('pr_label_invalid');
  if (terminal.state !== 'live') return keep('not_live');
  const shellAtPrompt = isBareShellAtPrompt(terminal, shell_children);
  if (terminal.status !== 'done' && terminal.status !== 'idle' && !shellAtPrompt) return keep('status_not_reapable');
  const slotReason = executionSlotKeepReason(terminal.execution_slot);
  if (slotReason !== null) return keep(slotReason);
  if (terminal.status_ms === null || !Number.isSafeInteger(terminal.status_ms) || terminal.status_ms < 0) return keep('status_time_unknown');
  if (now_ms - terminal.status_ms <= A13_IDLE_MS) return keep('idle_too_recent');
  if (foreground.status === 'unknown') return keep('foreground_cwd_unknown');
  if (foreground.status === 'lstat_error') return keep('lstat_failed');

  const worktreeKeep = worktreeGoneKeepReason(issue, worktrees, foreground, launch_cwd);
  const mergedPrMatches = merged_pr?.status === 'merged'
    && (pr !== null ? merged_pr.pr === pr : issue !== null && merged_pr.issue === issue);
  let binding: BoardReapBinding;
  let worktree_root: string | null;
  let slug: string | null;
  if (worktreeKeep === null) {
    binding = launch_cwd.status === 'observed' && launch_cwd.in_worktree_root ? 'launch_cwd' : 'issue_label';
    worktree_root = foreground.status === 'managed_worktree' ? foreground.root : null;
    slug = foreground.status === 'managed_worktree' ? foreground.slug : null;
  } else if (mergedPrMatches) {
    if (!merged_pr.checkout_safe) return keep('merged_pr_checkout_unsafe');
    binding = 'merged_pr';
    worktree_root = foreground.status === 'managed_worktree' ? foreground.root : null;
    slug = foreground.status === 'managed_worktree' ? foreground.slug : null;
  } else {
    return keep(worktreeKeep);
  }

  if (children === undefined || children.status === 'unavailable') return keep('child_terminals_unreadable');
  if (children.has_live_child) return keep('live_child_terminal');

  return Object.freeze({
    address: terminal.address,
    seat,
    issue,
    selected: true,
    binding,
    worktree_root,
    slug,
    reason: null,
  });
}

export function formatBoardReapText(result: BoardReapResultV1): string {
  const capacity = result.capacity === undefined ? '' : formatBoardWorkerCapacity(result.capacity);
  if (result.seats.length === 0) return `no seats in repository\n${capacity}`;
  return `${result.seats.map((seat) => {
    const label = seat.seat ?? 'unlabeled';
    if (seat.outcome === 'would_close' || seat.outcome === 'closed') {
      return `${seat.address} (${label}) ${seat.outcome}: ${seat.worktree_root ?? 'merged PR'} (${seat.binding})`;
    }
    return `${seat.address} (${label}) kept (${seat.reason ?? 'unknown'})`;
  }).join('\n')}\n${capacity}`;
}
