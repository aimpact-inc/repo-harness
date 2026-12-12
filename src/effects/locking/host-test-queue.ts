import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { randomUUID } from 'crypto';
import { availableParallelism } from 'os';
import { join } from 'path';
import { retryWindowsSharingRace } from '../atomic-append.ts';
import { processGroupExists } from '../process-group-termination.ts';
import { repoHarnessHome } from '../repo-harness-home.ts';
import {
  acquireExclusiveDirectoryLock,
  ExclusiveLockContentionError,
  exclusiveDirectoryLockOwnerLiveness,
  type ExclusiveDirectoryLockHandle,
  type ExclusiveDirectoryLockOwnerLiveness,
} from './exclusive-directory-lock.ts';
import { currentProcessStartTime, isLinuxDeadState, linuxProcessTasksState, parseLinuxProcStat } from './process-start-time.ts';

/**
 * Set in the environment of a queued run to the slot's run id. A nested gate
 * skips the queue only while this id names a live holder.
 */
export const HOST_TEST_QUEUE_HOLDER_ENV = 'REPO_HARNESS_HOST_TEST_QUEUE_HOLDER';

/** Optional positive-integer override for concurrent `affected` slots. */
export const HOST_TEST_QUEUE_SLOTS_ENV = 'REPO_HARNESS_HOST_TEST_QUEUE_SLOTS';

export const HOST_TEST_RUN_KINDS = ['release', 'full', 'affected'] as const;
export type HostTestRunKind = (typeof HOST_TEST_RUN_KINDS)[number];

const QUEUE_DIR = 'host-test-queue';
const LOCK_PATH = `${QUEUE_DIR}/holder.lock`;
const TICKETS_PATH = `${QUEUE_DIR}/tickets`;
const DEFAULT_POLL_MS = 1_000;

export interface HostTestRunRequest {
  readonly kind: HostTestRunKind;
  readonly cwd: string;
  readonly command: readonly string[];
}

export interface HostTestQueueEntry extends HostTestRunRequest {
  readonly token: string;
  readonly pid: number;
  readonly startTime: string;
  readonly enqueuedAt: string;
  readonly acquiredAt: string | null;
  /** Run id of the lock this entry holds; null while it waits. */
  readonly lockToken: string | null;
  /**
   * Process group of the queued command; null before it starts. On Windows it
   * stays null: there are no POSIX process groups, so the lock follows the
   * wrapper alone, and a child that outlives a killed wrapper can overlap the
   * next run (accepted residual F8 on #2018).
   */
  readonly pgid: number | null;
}

export type HostTestQueueMember = HostTestQueueEntry & {
  readonly liveness: ExclusiveDirectoryLockOwnerLiveness;
};

export interface HostTestQueueState {
  readonly root: string;
  readonly slots: number;
  /** Active slot holders in run order; empty when the queue is free. */
  readonly holders: readonly HostTestQueueMember[];
  /** Waiting entries in run order: release checks first, then FIFO. */
  readonly waiting: readonly HostTestQueueMember[];
}

export interface HostTestQueueHandle {
  /** The lock's run id; export it as HOST_TEST_QUEUE_HOLDER_ENV. */
  readonly token: string;
  /** Binds the lock to the command's process group: the lock stays held while a member lives. */
  recordGroup(pgid: number): void;
  release(): void;
}

export interface EnterHostTestQueueOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly pollMs?: number;
  /** Called when the wait starts and each time the holder or position changes. */
  readonly onWait?: (state: HostTestQueueState, position: number) => void;
  readonly onStaleReclaim?: (lockPath: string) => void;
}

/**
 * Resolves the concurrent `affected` slot limit: `REPO_HARNESS_HOST_TEST_QUEUE_SLOTS`
 * when set, otherwise `max(1, floor(cores / 4))`. Fails closed on invalid values.
 */
export function resolveHostTestQueueSlots(
  env: NodeJS.ProcessEnv = process.env,
  cores: number = availableParallelism(),
): number {
  const raw = env[HOST_TEST_QUEUE_SLOTS_ENV]?.trim();
  if (!raw) return Math.max(1, Math.floor(cores / 4));
  const slots = /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(slots) || slots < 1) {
    throw new Error(`invalid ${HOST_TEST_QUEUE_SLOTS_ENV}: expected a positive integer, got ${JSON.stringify(raw)}`);
  }
  return slots;
}

let lastEnqueuedMs = 0;

function nextEnqueuedAt(): string {
  const now = Math.max(Date.now(), lastEnqueuedMs + 1);
  lastEnqueuedMs = now;
  return new Date(now).toISOString();
}

function queueHome(env: NodeJS.ProcessEnv): string {
  const home = repoHarnessHome(env);
  mkdirSync(join(home, TICKETS_PATH), { recursive: true, mode: 0o700 });
  // The lock primitive takes a canonical root.
  return realpathSync(home);
}

// The name sorts in run order: rank, then enqueue time, then token.
function ticketName(entry: HostTestQueueEntry): string {
  const rank = entry.kind === 'release' ? 0 : 1;
  return `${rank}-${String(Date.parse(entry.enqueuedAt)).padStart(15, '0')}-${entry.token}.json`;
}

function toRecord(entry: HostTestQueueEntry): Record<string, unknown> {
  return {
    token: entry.token,
    pid: entry.pid,
    start_time: entry.startTime,
    kind: entry.kind,
    cwd: entry.cwd,
    command: entry.command,
    enqueued_at: entry.enqueuedAt,
    acquired_at: entry.acquiredAt,
    lock_token: entry.lockToken,
    pgid: entry.pgid,
  };
}

function parseEntry(text: string): HostTestQueueEntry | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { token, pid, start_time, kind, cwd, command, enqueued_at, acquired_at, lock_token, pgid } = record;
  if (typeof token !== 'string'
    || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1
    || typeof start_time !== 'string' || start_time === ''
    || !HOST_TEST_RUN_KINDS.includes(kind as HostTestRunKind)
    || typeof cwd !== 'string'
    || !Array.isArray(command) || !command.every((part) => typeof part === 'string')
    || typeof enqueued_at !== 'string' || Number.isNaN(Date.parse(enqueued_at))
    || (acquired_at !== null && typeof acquired_at !== 'string')
    || (lock_token !== null && (typeof lock_token !== 'string' || lock_token === ''))
    || (pgid !== null && (typeof pgid !== 'number' || !Number.isSafeInteger(pgid) || pgid < 2))) return null;
  return {
    token,
    pid,
    startTime: start_time,
    kind: kind as HostTestRunKind,
    cwd,
    command,
    enqueuedAt: enqueued_at,
    acquiredAt: acquired_at,
    lockToken: lock_token,
    pgid,
  };
}

function writeTicket(root: string, entry: HostTestQueueEntry): string {
  const path = join(root, TICKETS_PATH, ticketName(entry));
  const staged = `${path}.tmp`;
  writeFileSync(staged, `${JSON.stringify(toRecord(entry))}\n`, { mode: 0o600 });
  try {
    retryWindowsSharingRace(() => renameSync(staged, path));
  } catch (error) {
    removeFile(staged);
    throw error;
  }
  return path;
}

function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

interface Ticket {
  readonly path: string;
  readonly entry: HostTestQueueEntry;
}

/** Tickets in run order. A malformed ticket names no process and is skipped. */
function readTickets(root: string): Ticket[] {
  const dir = join(root, TICKETS_PATH);
  const tickets: Ticket[] = [];
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith('.json')).sort()) {
    const path = join(dir, name);
    let text: string;
    try {
      // Windows gives EPERM for a ticket that another member just unlinked.
      text = retryWindowsSharingRace(() => readFileSync(path, 'utf-8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const entry = parseEntry(text);
    if (entry !== null) tickets.push({ path, entry });
  }
  return tickets;
}

/**
 * In Linux containers PID 1 can leave exited grandchildren unreaped.
 * Signal 0 still sees their group. Only release an existing group when
 * `/proc` positively identifies every observed member as dead (`Z`/`X`),
 * or when the group has already vanished.
 */
export function testGroupHasLiveMembers(pgid: number): boolean {
  if (!processGroupExists(pgid)) return false;
  if (process.platform !== 'linux') return true;
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return true;
  }
  let sawMember = false;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, 'utf-8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') continue;
      return true;
    }
    const parsed = parseLinuxProcStat(stat);
    if (parsed === null) return true;
    if (parsed.pgrp !== pgid) continue;
    if (!isLinuxDeadState(parsed.state)) return true;
    if (linuxProcessTasksState(entry) !== 'dead') return true;
    sawMember = true;
  }
  return sawMember ? false : processGroupExists(pgid);
}

/** A run is live while its wrapper runs or a member of its command group runs. */
function liveness(entry: HostTestQueueEntry): ExclusiveDirectoryLockOwnerLiveness {
  const wrapper = exclusiveDirectoryLockOwnerLiveness({ lockPath: '', pid: entry.pid, startTime: entry.startTime, token: entry.token });
  if (wrapper !== 'dead') return wrapper;
  return entry.pgid != null && testGroupHasLiveMembers(entry.pgid) ? 'live' : 'dead';
}

function isActiveEntry(entry: HostTestQueueEntry): boolean {
  return entry.lockToken !== null;
}

function stateOf(root: string, tickets: readonly Ticket[], slots: number): HostTestQueueState {
  const holders: HostTestQueueMember[] = [];
  const waiting: HostTestQueueMember[] = [];
  for (const { entry } of tickets) {
    const member: HostTestQueueMember = { ...entry, liveness: liveness(entry) };
    if (isActiveEntry(entry)) holders.push(member);
    else waiting.push(member);
  }
  return { root: join(root, QUEUE_DIR), slots, holders, waiting };
}

/** Reads who holds the host test queue and who waits. It writes nothing. */
export function readHostTestQueueState(env: NodeJS.ProcessEnv = process.env): HostTestQueueState {
  const slots = resolveHostTestQueueSlots(env);
  const home = repoHarnessHome(env);
  if (!existsSync(join(home, TICKETS_PATH))) {
    return { root: join(home, QUEUE_DIR), slots, holders: [], waiting: [] };
  }
  const root = realpathSync(home);
  return stateOf(root, readTickets(root), slots);
}

/** True when the environment's run id names a live holder of this host's queue. */
export function isHostTestQueueHolder(env: NodeJS.ProcessEnv = process.env): boolean {
  const token = env[HOST_TEST_QUEUE_HOLDER_ENV];
  const home = repoHarnessHome(env);
  if (!token || !existsSync(join(home, TICKETS_PATH))) return false;
  const root = realpathSync(home);
  const ticket = readTickets(root).find(({ entry }) => entry.lockToken === token);
  return ticket !== undefined && liveness(ticket.entry) !== 'dead';
}

/**
 * Evaluates whether `waiting` may enter now. Under the queue mutex (`reclaim`
 * passed), dead holders and dead waiters ahead are also removed.
 */
function evaluateAdmission(
  tickets: readonly Ticket[],
  waiting: HostTestQueueEntry,
  slots: number,
  reclaim?: { readonly onStaleReclaim?: (lockPath: string) => void },
): { readonly canAdmit: boolean; readonly position: number } {
  const liveHolders: HostTestQueueEntry[] = [];
  for (const ticket of tickets) {
    if (!isActiveEntry(ticket.entry)) continue;
    if (liveness(ticket.entry) === 'dead') {
      if (reclaim) {
        removeFile(ticket.path);
        reclaim.onStaleReclaim?.(ticket.path);
      }
    } else {
      liveHolders.push(ticket.entry);
    }
  }

  let position = 0;
  let found = false;
  for (const ticket of tickets) {
    if (isActiveEntry(ticket.entry)) continue;
    if (ticket.entry.token === waiting.token) {
      found = true;
      break;
    }
    if (liveness(ticket.entry) === 'dead') {
      if (reclaim) removeFile(ticket.path);
    } else {
      position += 1;
    }
  }
  if (!found) {
    throw new Error(`host test queue ticket ${waiting.token} disappeared while it waited`);
  }

  const slotsAvailable = waiting.kind === 'affected'
    ? liveHolders.length < slots && liveHolders.every((holder) => holder.kind === 'affected')
    : liveHolders.length === 0;

  return { canAdmit: position === 0 && slotsAvailable, position };
}

function makeHandle(
  root: string,
  ticketPath: string,
  admitted: HostTestQueueEntry & { readonly lockToken: string },
): HostTestQueueHandle {
  let current: HostTestQueueEntry = admitted;
  let released = false;
  return {
    token: admitted.lockToken,
    recordGroup(pgid) {
      if (released) return;
      current = { ...current, pgid };
      writeTicket(root, current);
    },
    release() {
      if (released) return;
      released = true;
      removeFile(ticketPath);
    },
  };
}

/**
 * Waits for the turn of this run and takes a host test slot. `affected` runs
 * share up to `N` slots; `full` and `release` runs take all slots alone. Order
 * is release checks first, then FIFO. Dead waiters are skipped and dead
 * holders' slots are freed.
 */
export async function enterHostTestQueue(
  request: HostTestRunRequest,
  options: EnterHostTestQueueOptions = {},
): Promise<HostTestQueueHandle> {
  const env = options.env ?? process.env;
  const slots = resolveHostTestQueueSlots(env);
  const root = queueHome(env);
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const waiting: HostTestQueueEntry = {
    ...request,
    token: `${process.pid}-${randomUUID()}`,
    pid: process.pid,
    startTime: currentProcessStartTime(),
    enqueuedAt: nextEnqueuedAt(),
    acquiredAt: null,
    lockToken: null,
    pgid: null,
  };
  const ticketPath = writeTicket(root, waiting);
  try {
    let reported = '';
    for (;;) {
      const snapshot = readTickets(root);
      const preview = evaluateAdmission(snapshot, waiting, slots);
      let position = preview.position;
      if (preview.canAdmit) {
        let lock: ExclusiveDirectoryLockHandle | null = null;
        try {
          lock = acquireExclusiveDirectoryLock(root, LOCK_PATH, {
            waitTimeoutMs: 1,
            reclaimStaleOwner: true,
            // A process killed between mkdir and owner publication leaves an empty lock.
            reclaimStaleEmptyDirectory: true,
            onStaleReclaim: options.onStaleReclaim,
          });
          lock.assertOwned();
          const fresh = readTickets(root);
          const decision = evaluateAdmission(fresh, waiting, slots, {
            onStaleReclaim: options.onStaleReclaim,
          });
          position = decision.position;
          if (decision.canAdmit) {
            const admitted = {
              ...waiting,
              acquiredAt: new Date().toISOString(),
              lockToken: lock.ownerToken,
            };
            writeTicket(root, admitted);
            return makeHandle(root, ticketPath, admitted);
          }
        } catch (error) {
          if (!(error instanceof ExclusiveLockContentionError)) throw error;
        } finally {
          lock?.release();
        }
      }
      if (options.onWait) {
        const state = stateOf(root, readTickets(root), slots);
        const index = state.waiting.findIndex((entry) => entry.token === waiting.token);
        const liveAhead = index === -1
          ? position
          : state.waiting.slice(0, index).filter((entry) => entry.liveness !== 'dead').length;
        const key = `${state.holders.map((entry) => entry.token).join(',')}:${liveAhead}`;
        if (key !== reported) {
          reported = key;
          options.onWait(state, liveAhead);
        }
      }
      await Bun.sleep(pollMs);
    }
  } catch (error) {
    removeFile(ticketPath);
    throw error;
  }
}
