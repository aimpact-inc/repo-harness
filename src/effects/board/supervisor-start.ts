import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { devNull } from 'node:os';
import { OWNER_DIGEST_TIMES_ENV_KEY } from '../../core/board/attention-inbox/owner-inbox';
import { SEAT_ENV, SEAT_MAILBOX_KEY_ENV } from '../../core/board/seats-dispatch/seat-reset';
import { SEAT_SANDBOX_ENV, SEAT_SANDBOX_POLICY_ENV } from '../../core/security/seat-sandbox';
import { repoHarnessHome } from '../repo-harness-home';
import { seatMailboxKey } from '../seat-mailbox-key';
import { readPrivateFile } from '../terminal/notify-read';
import { mailboxClientRequestAsync } from './mailbox-client';
import { mailboxServicePaths } from './mailbox-paths';
import { agyProbeEnv } from './seats-catalog';

export type SupervisorStartErrorCode =
  | 'supervisor_seat_forbidden'
  | 'supervisor_not_running'
  | 'supervisor_key_unreadable'
  | 'supervisor_key_rejected'
  | 'supervisor_unresponsive'
  | 'supervisor_start_failed';

const MESSAGES: Readonly<Record<SupervisorStartErrorCode, string>> = {
  supervisor_seat_forbidden: 'A seat cannot run the Supervisor launcher or read its key.',
  supervisor_not_running: 'The mailbox service is not running, and a seat cannot start it. Run rh board supervisor outside the seats, then retry.',
  supervisor_key_unreadable: 'The Supervisor key file of this home is not readable.',
  supervisor_key_rejected: 'The running mailbox service refuses the Supervisor key of this home. Restart rh board supervisor.',
  supervisor_unresponsive: 'The mailbox service did not answer.',
  supervisor_start_failed: 'The mailbox service did not become ready. Run rh board supervisor to see the reason.',
};

export class SupervisorStartError extends Error {
  constructor(readonly code: SupervisorStartErrorCode) {
    super(MESSAGES[code]);
    this.name = 'SupervisorStartError';
  }
}

const READY_TIMEOUT_MS = 10_000;
const READY_POLL_MS = 50;

/** The label helper and resident processes run before a sandbox can exclude checkout preloads. */
export const SUPERVISOR_BUN_FLAGS = ['--no-env-file', `--config=${devNull}`] as const;

/** A terminal with any of these markers must keep its seat identity during launch. */
export const SEAT_BINDING_ENV = [SEAT_SANDBOX_ENV, SEAT_SANDBOX_POLICY_ENV, SEAT_MAILBOX_KEY_ENV] as const;

/** The CLI takes the binding out of the environment before it dispatches a command. */
export function isSeatContext(env: NodeJS.ProcessEnv): boolean {
  return seatMailboxKey() !== null || [SEAT_ENV, ...SEAT_BINDING_ENV]
    .some(name => env[name] !== undefined || process.env[name] !== undefined);
}

export function assertSupervisorLauncher(env: NodeJS.ProcessEnv): void {
  if (isSeatContext(env)) throw new SupervisorStartError('supervisor_seat_forbidden');
}

/** The Supervisor key of this home, or null when no service has run here. */
export function readSupervisorKey(env: NodeJS.ProcessEnv): string | null {
  assertSupervisorLauncher(env);
  const { supervisorKeyPath } = mailboxServicePaths(env);
  try {
    // The service stores one base64url-encoded 256-bit key and a newline.
    return readPrivateFile(supervisorKeyPath, 64)?.trim() || null;
  } catch {
    throw new SupervisorStartError('supervisor_key_unreadable');
  }
}

type SupervisorState = 'ready' | 'absent' | 'rejected' | 'unresponsive';

/**
 * Asynchronous, because the Supervisor itself launches seats: a synchronous probe would block the loop that answers it.
 * `caller_assignment` changes nothing and answers `mail_scope_denied` only to an authenticated Supervisor key.
 */
async function probeSupervisor(env: NodeJS.ProcessEnv, checkKey: boolean): Promise<SupervisorState> {
  const response = await mailboxClientRequestAsync(env, checkKey ? readSupervisorKey(env) ?? '' : '', { op: 'caller_assignment' });
  if (response.ok) return 'rejected';
  switch (response.error) {
    case 'mail_scope_denied': return 'ready';
    case 'mailbox_daemon_unavailable': return 'absent';
    // A seat cannot read the key, so an answer proves only reach. The launch wrapper then proves the key.
    case 'mail_caller_unbound': return checkKey ? 'rejected' : 'ready';
    default: return 'unresponsive';
  }
}

/** Locations and selectors that the service and its children read. Seat identity, tokens and vendor keys stay out. */
const FORWARDED_ENV = ['USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'BUN_INSTALL', 'HC_SOCKET', 'HC_SESSION',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'GH_CONFIG_DIR', 'REPO_HARNESS_WORKTREE_ROOT', OWNER_DIGEST_TIMES_ENV_KEY] as const;

function detachedSupervisorEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...agyProbeEnv(env),
    ...Object.fromEntries(FORWARDED_ENV.flatMap(name => env[name] === undefined ? [] : [[name, env[name]]])),
    REPO_HARNESS_HOME: repoHarnessHome(env),
  };
}

function spawnSupervisor(env: NodeJS.ProcessEnv, cliArgv: readonly string[]): ChildProcess {
  const home = repoHarnessHome(env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const [command, ...args] = cliArgv;
  // Bun loads .env and bunfig.toml from the cwd, so the service must not start in a checkout.
  // An inherited stream would keep a caller's command substitution open until the service exits.
  const child = spawn(command!, [...SUPERVISOR_BUN_FLAGS, ...args, 'board', 'supervisor'], {
    cwd: home, env: detachedSupervisorEnvironment(env), detached: true, stdio: 'ignore',
  });
  child.unref();
  return child;
}

/**
 * Return when the one mailbox service of this home answers. An unbound local caller starts it when it is absent; a
 * seat never does. The service's own lock decides between concurrent starters, so a losing child exits by itself.
 * `cliArgv` is the pinned runtime and CLI entry, the same pair that the launch wrapper runs.
 */
export async function ensureSupervisor(env: NodeJS.ProcessEnv, options: {
  readonly cliArgv: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<void> {
  options.signal?.throwIfAborted();
  const inSeat = isSeatContext(env);
  let state = await probeSupervisor(env, !inSeat);
  // A restart can replace the key between the read and the connection.
  if (state === 'rejected') {
    options.signal?.throwIfAborted();
    state = await probeSupervisor(env, !inSeat);
  }
  if (state === 'ready') return;
  if (state === 'rejected') throw new SupervisorStartError('supervisor_key_rejected');
  if (state === 'unresponsive') throw new SupervisorStartError('supervisor_unresponsive');
  if (inSeat) throw new SupervisorStartError('supervisor_not_running');

  options.signal?.throwIfAborted();
  assertSupervisorLauncher(env);
  const child = spawnSupervisor(env, options.cliArgv);
  let spawnFailed = false;
  child.once('error', () => { spawnFailed = true; });
  const deadline = Date.now() + (options.timeoutMs ?? READY_TIMEOUT_MS);
  while (!spawnFailed && Date.now() < deadline) {
    // A cancelled client no longer needs key access. Finish supervising the shared child's startup.
    if (await probeSupervisor(env, !options.signal?.aborted) === 'ready') {
      options.signal?.throwIfAborted();
      return;
    }
    await Bun.sleep(READY_POLL_MS);
  }
  child.kill('SIGTERM');
  throw new SupervisorStartError('supervisor_start_failed');
}
