import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export interface CleanRoomEnv extends NodeJS.ProcessEnv {
  readonly HOME: string;
  readonly ARCHCONTEXT_STATE_DIR: string;
  readonly NPM_CONFIG_REGISTRY: string;
  readonly BUN_CONFIG_REGISTRY: string;
}

export function cleanRoomEnvironment(workspace: string, inherited: NodeJS.ProcessEnv): CleanRoomEnv {
  const env = { ...inherited };
  delete env.ARCHCONTEXT_LOCAL_STORE_PATH;
  delete env.ARCHCONTEXT_CODE_FACTS_STORE_PATH;
  return {
    ...env,
    HOME: join(workspace, 'host-home'),
    ARCHCONTEXT_STATE_DIR: join(workspace, 'runtime-state'),
    NPM_CONFIG_REGISTRY: 'http://127.0.0.1:9',
    BUN_CONFIG_REGISTRY: 'http://127.0.0.1:9',
  };
}

const DAEMON_DIR = 'daemon';
const DAEMON_CONTROL_FILES = ['archctxd.json', 'archctxd.lock', 'archctxd.log'] as const;
const DAEMON_ARTIFACT = /^(?:archctxd.*|daemon\.(?:pid|sock)|.*\.sock)$/u;
const LOCAL_STORE_HOLD_ARTIFACT = /^local-cache-v2\.sqlite(?:-wal|-shm|-journal|\.cache\.lock)$/u;

/** The identity fields of the singleton `archctxd` connection record; tokens are never read out. */
export interface SingletonHostRecord {
  readonly pid: number;
  readonly startIdentity: string;
  readonly socketPath: string;
}

/** Reads `<stateDir>/daemon/archctxd.json`, or returns null when no singleton host has published one. */
export function readSingletonHost(stateDir: string): SingletonHostRecord | null {
  const path = join(stateDir, DAEMON_DIR, 'archctxd.json');
  if (!existsSync(path)) return null;
  const value = JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown; startIdentity?: unknown; socketPath?: unknown };
  if (typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid <= 0
    || typeof value.startIdentity !== 'string' || value.startIdentity === ''
    || typeof value.socketPath !== 'string' || value.socketPath === '') {
    throw new Error(`archctxd connection record is invalid: ${path}`);
  }
  return { pid: value.pid, startIdentity: value.startIdentity, socketPath: value.socketPath };
}

/** archctx's own liveness rule: `kill(pid, 0)` succeeds, or fails with EPERM for another user's process. */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const ARCHCTX_ENTRY = /(?:^|\/)archctx(?:\.mjs)?(?:\s|$)/u;

/** True only while `pid` runs the archctx entry; a crashed daemon's recycled pid runs something else. */
function runsArchctxEntry(pid: number): boolean {
  const ps = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  return ps.status === 0 && ARCHCTX_ENTRY.test(ps.stdout.trim());
}

/**
 * Stops the singleton `archctxd` of one isolated state directory: SIGTERM to the pid in its
 * connection record, then a poll until that process exits. The daemon drains and removes its
 * connection file, lock and socket on SIGTERM. A recorded pid that no longer runs archctx is
 * treated as already stopped and is never signalled. POSIX only (`ps`).
 */
export function stopSingletonHost(stateDir: string, timeoutMs = 15_000): void {
  const host = readSingletonHost(stateDir);
  if (host === null || !runsArchctxEntry(host.pid)) return;
  try {
    process.kill(host.pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    throw error;
  }
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(host.pid)) {
    if (Date.now() > deadline) throw new Error(`archctxd ${host.pid} did not exit within ${timeoutMs} ms`);
    sleepSync(50);
  }
}

function findEntries(root: string, matches: (name: string) => boolean): string[] {
  const found: string[] = [];
  if (!existsSync(root)) return found;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (matches(entry.name)) found.push(fullPath);
      if (entry.isDirectory()) walk(fullPath);
    }
  };
  walk(root);
  return found;
}

/**
 * True when the singleton host keeps its control files only in `<stateDir>/daemon`, its socket
 * there or at archctx's per-user temp name for this state directory, and no daemon artifact
 * anywhere else in the state directory or under `outsideRoots` (HOME, the worktree).
 */
export function singletonHostStateScoped(stateDir: string, host: SingletonHostRecord, outsideRoots: readonly string[]): boolean {
  const canonicalStateDir = realpathSync(stateDir);
  const daemonDir = join(canonicalStateDir, DAEMON_DIR);
  if (!DAEMON_CONTROL_FILES.every(name => existsSync(join(daemonDir, name)))) return false;
  const stateHash = createHash('sha256').update(canonicalStateDir).digest('hex').slice(0, 16);
  const tempSocketName = `archctxd-${process.getuid?.() ?? ''}-${stateHash}.sock`;
  const socketDir = realpathSync(dirname(host.socketPath));
  const socketScoped = (socketDir === daemonDir && basename(host.socketPath) === 'archctxd.sock')
    || (basename(host.socketPath) === tempSocketName && [tmpdir(), '/tmp'].some(dir => realpathSync(dir) === socketDir));
  if (!socketScoped) return false;
  const strayInState = findEntries(canonicalStateDir, name => DAEMON_ARTIFACT.test(name))
    .filter(path => dirname(path) !== daemonDir);
  const strayOutside = outsideRoots.flatMap(root => findEntries(root, name => DAEMON_ARTIFACT.test(name)));
  return strayInState.length === 0 && strayOutside.length === 0;
}

/**
 * True after a stop when the host process has exited, its connection file, lock and socket are
 * gone, and no local store keeps a SQLite sidecar or writer lock. The log may remain.
 */
export function singletonHostShutDownCleanly(stateDir: string, host: SingletonHostRecord): boolean {
  const daemonDir = join(stateDir, DAEMON_DIR);
  return !isProcessAlive(host.pid)
    && !existsSync(join(daemonDir, 'archctxd.json'))
    && !existsSync(join(daemonDir, 'archctxd.lock'))
    && !existsSync(host.socketPath)
    && findEntries(stateDir, name => LOCAL_STORE_HOLD_ARTIFACT.test(name)).length === 0;
}

export function finishCleanRoom(input: {
  cleanup: () => void;
  failure?: { error: unknown };
}): void {
  try {
    input.cleanup();
  } catch (error) {
    if (input.failure) throw new AggregateError([input.failure.error, error], 'clean-room operation and cleanup failed; inspect retained workspace');
    throw error;
  }
}
