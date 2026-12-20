import type { MailboxExecutionSlot } from '../mailbox';

/** `unknown`: the mailbox could not answer, so nothing proves that the slot is free. */
export type ExecutionSlotState = 'free' | 'held' | 'unknown';

/** One unreleased lease with the terminal of its own assignment, which a redispatch can have replaced. */
export interface ExecutionSlotLease extends MailboxExecutionSlot {
  /** Null for a session outside Herdr; it names no board terminal. */
  readonly hc_address: string | null;
}

export type ExecutionSlotsRead =
  | { readonly status: 'observed'; readonly slots: readonly ExecutionSlotLease[] }
  | { readonly status: 'unavailable'; readonly reason: string };

/** Synchronous, so that a check and the action it guards run in one step. */
export type ExecutionSlotReader = (repositoryId: string) => ExecutionSlotsRead;

/**
 * The lease state of one terminal. The address identifies the seat: the labels of a replaced seat and its successor
 * are equal, and the session id of a lease can be older than the session that the terminal runs now.
 */
export function executionSlotState(read: ExecutionSlotsRead, repositoryId: string, address: string): ExecutionSlotState {
  if (read.status === 'unavailable') return 'unknown';
  return read.slots.some(slot => slot.repository_id === repositoryId && slot.hc_address === address) ? 'held' : 'free';
}

export const EXECUTION_SLOT_KEEP_REASON = {
  held: 'execution_slot_held',
  unknown: 'execution_slot_unknown',
} as const satisfies Record<Exclude<ExecutionSlotState, 'free'>, string>;

/** The reason to keep a seat for its lease, or null. A host without a mailbox sets no state. */
export function executionSlotKeepReason(
  state: ExecutionSlotState | undefined,
): typeof EXECUTION_SLOT_KEEP_REASON[keyof typeof EXECUTION_SLOT_KEEP_REASON] | null {
  return state === undefined || state === 'free' ? null : EXECUTION_SLOT_KEEP_REASON[state];
}
