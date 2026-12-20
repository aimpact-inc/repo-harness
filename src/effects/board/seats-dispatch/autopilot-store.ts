import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  AUTOPILOT_LOCK_RELATIVE_PATH,
  AUTOPILOT_STATE_RELATIVE_PATH,
  AutopilotError,
  decodeAutopilotState,
  defaultAutopilotState,
  isAutopilotEnabled,
  recordAdvisorTickState,
  startAutopilotState,
  stopAutopilotState,
  type AutopilotStateV1,
  type BoardWorkerCapacityV1,
} from '../../../core/board/autopilot';
import type { BoardHostPortsV1, BoardSeatTerminalReadV1 } from '../../../core/board/board-contract';
import { busyRepositoryWorkerCount, type SeatBusyInput } from '../../../core/board/seats-dispatch/desk';
import { publishFileByRename } from '../../atomic-append';
import { resolveGitCommonDirectory } from '../../git/common-directory';
import { configuredGitBinary, withoutRepositorySelectingGitEnv } from '../../git/runner';
import { withExclusiveDirectoryLock } from '../../locking/exclusive-directory-lock';
import { isSeatResetActive } from './seat-reset-store';

export const BOARD_LAST_DISPATCH_RELATIVE_PATH = 'repo-harness/last-dispatch.json' as const;
const LAST_DISPATCH_PROTOCOL = 1 as const;
const ISO_UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;

export interface AutopilotStateReadV1 {
  readonly path: string;
  readonly exists: boolean;
  readonly state: AutopilotStateV1;
}

function assertSafeLocalPath(target: string): void {
  const dir = dirname(target);
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat !== undefined && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) {
    throw new AutopilotError('autopilot_store_failed', `autopilot state directory is not a regular directory: ${dir}`);
  }
  const fileStat = lstatSync(target, { throwIfNoEntry: false });
  if (fileStat !== undefined && (!fileStat.isFile() || fileStat.isSymbolicLink())) {
    throw new AutopilotError('autopilot_store_failed', `autopilot state path is not a regular file: ${target}`);
  }
}

function resolveCommonDir(repoRoot: string): string {
  try {
    return resolveGitCommonDirectory(repoRoot);
  } catch (error) {
    throw new AutopilotError(
      'autopilot_store_failed',
      `cannot resolve git common directory for ${repoRoot}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function hasGitDiscoveryMetadata(cwd: string): boolean {
  const start = resolve(cwd);
  const startStat = statSync(start, { throwIfNoEntry: false });
  if (startStat === undefined || !startStat.isDirectory()) return false;
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return true;
  let current = start;
  for (;;) {
    if (lstatSync(join(current, '.git'), { throwIfNoEntry: false }) !== undefined) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** Local per-repository path: `<git-common-dir>/repo-harness/autopilot.json` (shared across linked worktrees, never committed). */
export function autopilotStatePath(repoRoot: string): string {
  return join(resolveCommonDir(repoRoot), AUTOPILOT_STATE_RELATIVE_PATH);
}

/** Read and strictly validate an explicit autopilot state file; missing file returns default OFF state. */
export function readAutopilotStateAtPath(path: string): AutopilotStateReadV1 {
  assertSafeLocalPath(path);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { path, exists: false, state: defaultAutopilotState() };
    }
    throw new AutopilotError(
      'autopilot_store_failed',
      `failed to read autopilot state at ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AutopilotError('autopilot_invalid_state', `autopilot state at ${path} is not valid JSON`);
  }
  return { path, exists: true, state: decodeAutopilotState(parsed) };
}

/** Read the local autopilot state for `repoRoot`; fails closed if the file exists and is invalid. */
export function readAutopilotState(repoRoot: string): AutopilotStateReadV1 {
  return readAutopilotStateAtPath(autopilotStatePath(repoRoot));
}

/**
 * Read local autopilot state when `repoRoot` is inside a git repository; returns null outside a git repo.
 * Invalid or tampered `autopilot.json` inside a git repo still throws `AutopilotError` (fail closed).
 */
export function readAutopilotStateIfGitRepo(repoRoot: string): AutopilotStateReadV1 | null {
  if (!hasGitDiscoveryMetadata(repoRoot)) return null;
  return readAutopilotState(repoRoot);
}

function writeAutopilotStateAtomically(target: string, state: AutopilotStateV1): void {
  assertSafeLocalPath(target);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  publishFileByRename(target, Buffer.from(`${JSON.stringify(state, null, 2)}\n`, 'utf8'), temporary);
}

/** Activate auto-pilot locally. Refuses any non-`owner_local` activation source before touching disk. */
export function startAutopilot(input: {
  readonly repo_root: string;
  readonly source: unknown;
  readonly cadence_minutes?: number;
  readonly now?: Date;
}): AutopilotStateReadV1 {
  const now = input.now ?? new Date();
  // Validate local authority and options before acquiring lock or touching disk.
  startAutopilotState(defaultAutopilotState(), { now, source: input.source, cadence_minutes: input.cadence_minutes });
  const commonDir = resolveCommonDir(input.repo_root);
  const target = join(commonDir, AUTOPILOT_STATE_RELATIVE_PATH);
  return withExclusiveDirectoryLock(commonDir, AUTOPILOT_LOCK_RELATIVE_PATH, () => {
    const current = readAutopilotStateAtPath(target);
    const next = startAutopilotState(current.state, { now, source: input.source, cadence_minutes: input.cadence_minutes });
    writeAutopilotStateAtomically(target, next);
    return { path: target, exists: true, state: next };
  });
}

/** Disable auto-pilot locally at once, preserving activation history and recording stop time/reason. */
export function stopAutopilot(input: {
  readonly repo_root: string;
  readonly reason?: string | null;
  readonly now?: Date;
}): AutopilotStateReadV1 {
  const now = input.now ?? new Date();
  stopAutopilotState(defaultAutopilotState(), { now, reason: input.reason });
  const commonDir = resolveCommonDir(input.repo_root);
  const target = join(commonDir, AUTOPILOT_STATE_RELATIVE_PATH);
  return withExclusiveDirectoryLock(commonDir, AUTOPILOT_LOCK_RELATIVE_PATH, () => {
    const current = readAutopilotStateAtPath(target);
    const next = stopAutopilotState(current.state, { now, reason: input.reason });
    writeAutopilotStateAtomically(target, next);
    return { path: target, exists: true, state: next };
  });
}

/**
 * Record `last_advisor_tick_at` after a confirmed advisor tick send, with auto-pilot on or off
 * (including from the default state when `autopilot.json` does not exist yet).
 * Re-reads under lock so a concurrent local `stop` is never overwritten back to `enabled: true`.
 */
export function recordAutopilotAdvisorTick(input: {
  readonly repo_root: string;
  readonly now: Date;
}): AutopilotStateReadV1 {
  const commonDir = resolveCommonDir(input.repo_root);
  const target = join(commonDir, AUTOPILOT_STATE_RELATIVE_PATH);
  return withExclusiveDirectoryLock(commonDir, AUTOPILOT_LOCK_RELATIVE_PATH, () => {
    const current = readAutopilotStateAtPath(target);
    const next = recordAdvisorTickState(current.state, input.now);
    writeAutopilotStateAtomically(target, next);
    return { path: target, exists: true, state: next };
  });
}

/** True when the repository's advisor seat has an active bounded handoff/reset request (#3794). */
export function isAdvisorSeatInReset(repositoryId: number, nowMs: number = Date.now()): boolean {
  return isSeatResetActive({ seat: 'advisor' as const, repository: String(repositoryId) }, nowMs);
}

/** Local per-repository path: `<git-common-dir>/repo-harness/last-dispatch.json` (shared across worktrees, never committed). */
export function boardLastDispatchPath(repoRoot: string): string {
  return join(resolveCommonDir(repoRoot), BOARD_LAST_DISPATCH_RELATIVE_PATH);
}

/** Atomically record the newest `rh board dispatch` timestamp for `rh autopilot status` (#3829) and early-tick cancellation (#3828). */
export function recordBoardDispatch(input: { readonly repo_root: string; readonly now?: Date }): string {
  const now = input.now ?? new Date();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new AutopilotError('autopilot_invalid_option', 'dispatch timestamp must be a valid Date');
  }
  const iso = now.toISOString();
  const target = boardLastDispatchPath(input.repo_root);
  assertSafeLocalPath(target);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  publishFileByRename(target, Buffer.from(`${JSON.stringify({ protocol: LAST_DISPATCH_PROTOCOL, last_dispatch_at: iso }, null, 2)}\n`, 'utf8'), temporary);
  return iso;
}

/** Read the newest recorded dispatch ISO timestamp for `repoRoot`, or null when none has been recorded yet. */
export function readLastBoardDispatchAt(repoRoot: string): string | null {
  const target = boardLastDispatchPath(repoRoot);
  assertSafeLocalPath(target);
  let raw: string;
  try {
    raw = readFileSync(target, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new AutopilotError(
      'autopilot_store_failed',
      `failed to read last dispatch timestamp at ${target}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AutopilotError('autopilot_invalid_state', `last dispatch state at ${target} is not valid JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AutopilotError('autopilot_invalid_state', `last dispatch state at ${target} must be a JSON object`);
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(',');
  if (record.protocol !== LAST_DISPATCH_PROTOCOL || keys !== 'last_dispatch_at,protocol') {
    throw new AutopilotError('autopilot_invalid_state', `last dispatch state at ${target} has invalid schema`);
  }
  if (typeof record.last_dispatch_at !== 'string' || !ISO_UTC_INSTANT.test(record.last_dispatch_at) || !Number.isFinite(Date.parse(record.last_dispatch_at))) {
    throw new AutopilotError('autopilot_invalid_state', `last dispatch state at ${target} has invalid last_dispatch_at`);
  }
  return record.last_dispatch_at;
}

/** Read the newest recorded dispatch timestamp when `repoRoot` is inside a git repository; returns null outside a git repo. */
export function readLastBoardDispatchAtIfGitRepo(repoRoot: string): string | null {
  if (!hasGitDiscoveryMetadata(repoRoot)) return null;
  return readLastBoardDispatchAt(repoRoot);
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
  const terminals: readonly (BoardSeatTerminalReadV1 & SeatBusyInput)[] = read.terminals;
  if (terminals.some(terminal => terminal.execution_slot === 'unknown')) return undefined;
  const busy = busyRepositoryWorkerCount(terminals);
  const target = state.target_parallel_workers;
  if (busy >= target) return undefined;
  return { busy, target, free_slots: target - busy };
}
