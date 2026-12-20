import { SEAT_MAILBOX_KEY_ENV } from '../core/board/seats-dispatch/seat-reset';

let heldKey: string | null = null;

/**
 * Move the seat mailbox key out of the process environment, so that no child process inherits it.
 * Each process that a seat or its launch wrapper starts calls this first: the CLI, the hook entry and
 * the Pi Ultra launcher. Every other rh process is a child of one of them.
 */
export function takeSeatMailboxKey(env: NodeJS.ProcessEnv): void {
  const key = env[SEAT_MAILBOX_KEY_ENV];
  delete env[SEAT_MAILBOX_KEY_ENV];
  heldKey = key === undefined || key.length === 0 ? null : key;
}

export function seatMailboxKey(): string | null {
  return heldKey;
}
