import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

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

/** One archctx binary run under a fixed Node runtime against one isolated state directory. */
export interface ArchctxStateDirInvocation {
  readonly nodeBin: string;
  readonly archctxBin: string;
  readonly stateDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

interface ArchctxEnvelope {
  readonly ok?: unknown;
  readonly data?: Record<string, unknown>;
  readonly error?: { readonly code?: unknown; readonly reasonCode?: unknown; readonly message?: unknown; readonly details?: unknown; readonly facts?: unknown };
}

function runArchctxJson(invocation: ArchctxStateDirInvocation, args: readonly string[]): { status: number | null; envelope: ArchctxEnvelope } {
  const result = spawnSync(invocation.nodeBin, [invocation.archctxBin, ...args, '--json'], {
    cwd: invocation.cwd ?? tmpdir(),
    env: { ...(invocation.env ?? process.env), ARCHCONTEXT_STATE_DIR: invocation.stateDir },
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  let envelope: ArchctxEnvelope;
  try {
    envelope = JSON.parse(result.stdout) as ArchctxEnvelope;
  } catch {
    throw new Error(`archctx ${args.join(' ')} returned no JSON envelope (exit ${String(result.status)}): ${result.stderr.trim()}`);
  }
  return { status: result.status, envelope };
}

/** The singleton host status that `archctx doctor` reports for one state directory. */
export interface SingletonHostStatus {
  readonly running: boolean;
  readonly pid?: number;
  readonly daemonDir: string;
  readonly socketPath: string;
}

export function readSingletonHostStatus(invocation: ArchctxStateDirInvocation): SingletonHostStatus {
  const { status, envelope } = runArchctxJson(invocation, ['doctor']);
  const runtime = envelope.data?.runtime as Partial<SingletonHostStatus> | undefined;
  if (status !== 0 || envelope.ok !== true || runtime === undefined
    || typeof runtime.running !== 'boolean' || typeof runtime.daemonDir !== 'string' || typeof runtime.socketPath !== 'string'
    || (runtime.pid !== undefined && (typeof runtime.pid !== 'number' || !Number.isInteger(runtime.pid) || runtime.pid <= 0))) {
    throw new Error(`archctx doctor reported no singleton host status: ${JSON.stringify(envelope.error ?? envelope.data?.runtime ?? null)}`);
  }
  return { running: runtime.running, ...(runtime.pid === undefined ? {} : { pid: runtime.pid }), daemonDir: runtime.daemonDir, socketPath: runtime.socketPath };
}

/**
 * Runs `archctx daemon stop` against one isolated state directory. archctx drains the singleton
 * host and checks the store and code-facts sidecars itself; any result other than `stopped` or
 * `not-running` (an unclean stop with leftovers, a timeout) fails closed with archctx's reason.
 */
export function stopArchctxDaemon(invocation: ArchctxStateDirInvocation): 'stopped' | 'not-running' {
  const { status, envelope } = runArchctxJson(invocation, ['daemon', 'stop']);
  const outcome = envelope.data?.outcome;
  if (status !== 0 || envelope.ok !== true || (outcome !== 'stopped' && outcome !== 'not-running')) {
    throw new Error(`archctx daemon stop failed for ${invocation.stateDir}: ${JSON.stringify(envelope.error ?? envelope.data ?? null)}`);
  }
  const canonical = (path: string): string => (existsSync(path) ? realpathSync(path) : resolve(path));
  if (canonical(String(envelope.data?.stateRoot)) !== canonical(invocation.stateDir)) {
    throw new Error(`archctx daemon stop addressed ${String(envelope.data?.stateRoot)}, not ${invocation.stateDir}`);
  }
  return outcome;
}

const DAEMON_DIR = 'daemon';
const DAEMON_CONTROL_FILES = ['archctxd.json', 'archctxd.lockdb', 'archctxd.log'] as const;
const DAEMON_ARTIFACT = /^(?:archctxd.*|daemon\.(?:pid|sock)|.*\.sock)$/u;
const TEMP_SOCKET_NAME = /^archctxd-\d+-[0-9a-f]{16}\.sock$/u;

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
 * True when the running singleton host keeps its control files only in `<stateDir>/daemon`, its
 * socket there or at archctx's per-user temp name, and no daemon artifact anywhere else in the
 * state directory or under `outsideRoots` (HOME, the worktree).
 */
export function singletonHostStateScoped(stateDir: string, host: SingletonHostStatus, outsideRoots: readonly string[]): boolean {
  const canonicalStateDir = realpathSync(stateDir);
  const daemonDir = join(canonicalStateDir, DAEMON_DIR);
  if (!host.running || !existsSync(host.daemonDir) || realpathSync(host.daemonDir) !== daemonDir) return false;
  if (!DAEMON_CONTROL_FILES.every(name => existsSync(join(daemonDir, name)))) return false;
  const socketDir = realpathSync(dirname(host.socketPath));
  const socketScoped = (socketDir === daemonDir && basename(host.socketPath) === 'archctxd.sock')
    || (TEMP_SOCKET_NAME.test(basename(host.socketPath)) && [tmpdir(), '/tmp'].some(dir => realpathSync(dir) === socketDir));
  if (!socketScoped) return false;
  const strayInState = findEntries(canonicalStateDir, name => DAEMON_ARTIFACT.test(name))
    .filter(path => dirname(path) !== daemonDir);
  const strayOutside = outsideRoots.flatMap(root => findEntries(root, name => DAEMON_ARTIFACT.test(name)));
  return strayInState.length === 0 && strayOutside.length === 0;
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
