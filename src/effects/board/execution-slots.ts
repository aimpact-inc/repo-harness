import { lstatSync } from 'node:fs';
import type { BoardHostPortsV1, BoardReapHostPortsV1 } from '../../core/board/board-contract';
import { ROLES } from '../../core/board/mailbox';
import {
  executionSlotKeepReason,
  executionSlotState,
  type ExecutionSlotLease,
  type ExecutionSlotReader,
  type ExecutionSlotsRead,
} from '../../core/board/seats-dispatch/execution-slots';
import { isRecord } from '../../core/evidence/is-record';
import type { MailboxClientResponse } from './mailbox-client-protocol';
import { mailboxServicePaths } from './mailbox-paths';

/**
 * The board host with the mailbox leases. Every seat list carries `execution_slot`, and `closeTerminal` reads the
 * leases again in the same synchronous step as the kill, so no caller can end a turn that started after its list.
 */
export function withExecutionSlots(host: BoardReapHostPortsV1, readSlots: ExecutionSlotReader): BoardReapHostPortsV1 {
  const repositories = new Map<string, string>();
  const list = (read: BoardHostPortsV1['seatTerminals']): BoardHostPortsV1['seatTerminals'] => (repositoryId) => {
    const result = read(repositoryId);
    if (result.status === 'unavailable') return result;
    const slots = readSlots(repositoryId);
    return {
      status: 'observed',
      terminals: result.terminals.map((terminal) => {
        repositories.set(terminal.address, repositoryId);
        return { ...terminal, execution_slot: executionSlotState(slots, repositoryId, terminal.address) };
      }),
    };
  };
  return {
    ...host,
    seatTerminals: list(host.seatTerminals),
    closeoutTerminals: list(host.closeoutTerminals),
    closeTerminal: (address) => {
      const repositoryId = repositories.get(address);
      const keep = executionSlotKeepReason(repositoryId === undefined
        ? 'unknown'
        : executionSlotState(readSlots(repositoryId), repositoryId, address));
      return keep === null ? host.closeTerminal(address) : { status: 'unavailable', reason: keep };
    },
  };
}

function decodeLease(value: unknown, repositoryId: string): ExecutionSlotLease | null {
  if (!isRecord(value) || value.repository_id !== repositoryId || !ROLES.some(role => role === value.role)) return null;
  const { thread_id, assignment_id, session_id, wake_id, hc_address } = value;
  if ([thread_id, assignment_id, session_id, wake_id].some(field => typeof field !== 'string' || field === '')) return null;
  if (hc_address !== null && (typeof hc_address !== 'string' || hc_address === '')) return null;
  return value as unknown as ExecutionSlotLease;
}

/** True only when no mailbox ran in this home. A sandbox can hide the database but binds the socket, so check both. */
export function mailboxNeverRan(env: NodeJS.ProcessEnv): boolean {
  const { databasePath, socketPath } = mailboxServicePaths(env);
  return [databasePath, socketPath].every((path) => {
    try {
      lstatSync(path);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  });
}

/**
 * The lease reader of a process outside the Supervisor. `request` holds the caller's own key; the
 * service answers only the Supervisor; historical role keys grant no live authority.
 * The Supervisor must read its store instead: this request would block the event loop that has to answer it.
 */
export function mailboxExecutionSlotReader(
  env: NodeJS.ProcessEnv,
  request: (payload: Readonly<Record<string, unknown>>) => MailboxClientResponse,
): ExecutionSlotReader {
  return (repositoryId): ExecutionSlotsRead => {
    if (mailboxNeverRan(env)) return { status: 'observed', slots: [] };
    const response = request({ op: 'list_execution_slots', repository_id: repositoryId });
    if (!response.ok) return { status: 'unavailable', reason: response.error };
    const rows = isRecord(response.result) ? response.result.slots : undefined;
    const slots = Array.isArray(rows) ? rows.map(row => decodeLease(row, repositoryId)) : [null];
    return slots.every(slot => slot !== null)
      ? { status: 'observed', slots }
      : { status: 'unavailable', reason: 'mailbox_client_failed' };
  };
}

/** For a caller with no key to present: every seat is `unknown` once a mailbox ran in this home. */
export function unboundExecutionSlotReader(env: NodeJS.ProcessEnv): ExecutionSlotReader {
  return mailboxExecutionSlotReader(env, () => ({ ok: false, error: 'mail_caller_unbound' }));
}
