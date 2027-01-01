import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { temporaryPath } from '../../scripts/lib/test-home-isolation.mjs';
import { RH_LABEL } from '../../src/effects/terminal/herdr-labels';
import { ORCHESTRATOR_THREAD_ID } from '../../src/core/board/mailbox';
import type { MailboxAssignment } from '../../src/core/board/mailbox';
import { SEAT_MAILBOX_KEY_ENV } from '../../src/core/board/seats-dispatch/seat-reset';
import { mailboxServicePaths } from '../../src/effects/board/mailbox-paths';
import { MailboxStore, type RegisterAssignmentInput } from '../../src/effects/board/mailbox-store';
import { exclusiveDirectoryLockOwnerLiveness, readExclusiveDirectoryLockOwner, type ExclusiveDirectoryLockOwner } from '../../src/effects/locking/exclusive-directory-lock';

const DAEMON_SCRIPT = realpathSync(join(import.meta.dir, '../../src/effects/board/mailbox-daemon.ts'));
const SUPERVISOR_START = realpathSync(join(import.meta.dir, '../../src/effects/board/supervisor-start.ts'));
const CLI = realpathSync(join(import.meta.dir, '../../src/cli/index.ts'));
const READY_LINE = 'mailbox service ready:';
const READY_TIMEOUT_MS = 10_000;
const LAUNCH_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 5_000;
const KILL_TIMEOUT_MS = 2_000;

/** Seed an assignment directly in SQLite for historical-orchestrator fixtures without calling RPC register_assignment. */
export function seedHistoricalAssignment(
  databasePath: string,
  input: Omit<RegisterAssignmentInput, 'assignment_id' | 'session_id' | 'host' | 'native_session_id' | 'hc_address' | 'created_at'>
    & Partial<Pick<RegisterAssignmentInput, 'assignment_id' | 'session_id' | 'host' | 'native_session_id' | 'hc_address' | 'created_at'>>,
): { readonly assignment: Omit<MailboxAssignment, 'session_id'> & { readonly session_id: string }; readonly key: string } {
  const key = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(key, 'utf8').digest('hex');
  const sessionId = input.session_id ?? `launch:${randomUUID()}`;
  const store = new MailboxStore(databasePath);
  try {
    const assignment = store.registerAssignment({
      repository_id: input.repository_id,
      thread_id: input.thread_id,
      role: input.role,
      assignment_id: input.assignment_id ?? randomUUID(),
      session_id: sessionId,
      host: input.host ?? null,
      native_session_id: input.native_session_id ?? (input.session_id !== undefined && !sessionId.startsWith('launch:') ? sessionId : null),
      hc_address: input.hc_address ?? null,
      created_at: input.created_at ?? new Date().toISOString(),
    }, digest);
    return { assignment: { ...assignment, session_id: sessionId }, key };
  } finally {
    store.close();
  }
}

/** Prior-release facts, not a way to generate a new launch or route. */
export function historicalOrchestratorAddress(repository_id:string) {
  return {repository_id,role:'orchestrator',thread_id:ORCHESTRATOR_THREAD_ID} as const;
}
export function historicalOrchestratorLabels({repositoryId,issue,pr,parent}:{repositoryId:string;issue?:string;pr?:string;parent?:string}) {
  return {[RH_LABEL.seat]:'orchestrator',[RH_LABEL.repository]:repositoryId,
    ...(issue===undefined?{}:{[RH_LABEL.issue]:issue}),...(pr===undefined?{}:{[RH_LABEL.pr]:pr}),...(parent===undefined?{}:{[RH_LABEL.parent]:parent}),
    ...(issue===undefined&&pr===undefined&&parent===undefined?{}:{[RH_LABEL.notify]:'on'})};
}

/** The one state directory of a disposable home. The test preload exports its own REPO_HARNESS_HOME, so name this one. */
export function mailboxFixtureEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, '.repo-harness') };
  delete env[SEAT_MAILBOX_KEY_ENV];
  return env;
}

/** The service starts no real agent CLI or hc: its PATH holds one stub and the system tools. */
function serviceEnv(home: string): NodeJS.ProcessEnv {
  const bin = join(home, 'daemon-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return { ...mailboxFixtureEnv(home), PATH: [bin, '/usr/bin', '/bin'].join(delimiter) };
}

/** A real mailbox service that the test process owns, without the Board scheduler. */
export class MailboxDaemon {
  readonly env: NodeJS.ProcessEnv;
  private readonly argv: readonly string[];
  private child: ChildProcess | null = null;
  output = '';

  constructor(readonly home: string, argv?: readonly string[]) {
    this.argv = argv ?? [DAEMON_SCRIPT];
    this.env = serviceEnv(home);
  }

  get paths() {
    return mailboxServicePaths(this.env);
  }

  supervisorKey(): string {
    return readFileSync(this.paths.supervisorKeyPath, 'utf8').trim();
  }

  async start(): Promise<void> {
    const child = spawn(process.execPath, this.argv, { cwd: this.home, env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    const ready = Promise.withResolvers<void>();
    const timer = setTimeout(() => ready.reject(new Error(`mailbox daemon did not start: ${this.output}`)), READY_TIMEOUT_MS);
    const from = this.output.length;
    const read = (chunk: string) => {
      this.output += chunk;
      if (this.output.includes(READY_LINE, from)) ready.resolve();
    };
    child.stdout.setEncoding('utf8').on('data', read);
    child.stderr.setEncoding('utf8').on('data', read);
    child.once('error', ready.reject);
    child.once('close', code => ready.reject(new Error(`mailbox daemon exited with ${code}: ${this.output}`)));
    try {
      await ready.promise;
    } catch (error) {
      await this.stop();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (child === null || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), STOP_TIMEOUT_MS);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    });
  }
}

/**
 * Start the Supervisor of a disposable home the way a live launch does, for a synchronous test that runs a printed
 * argv. Start it before the argv is printed: the Linux sandbox mounts the socket at that time. removeLaunchHomes stops it.
 */
export function startLaunchedMailboxService(home: string): void {
  const program = `const { ensureSupervisor } = await import(${JSON.stringify(SUPERVISOR_START)});
await ensureSupervisor(process.env, { cliArgv: ${JSON.stringify([process.execPath, CLI])} });
process.exit(0);`;
  const started = spawnSync(process.execPath, ['-e', program], { cwd: home, env: serviceEnv(home), encoding: 'utf8', timeout: LAUNCH_TIMEOUT_MS });
  if (started.status !== 0) throw new Error(`mailbox service did not start: ${started.error?.message ?? started.stderr}`);
}

/** The recorded owner of the mailbox service under one state directory, or null when no service holds its lock. */
export function mailboxServiceOwner(rhHome: string): ExclusiveDirectoryLockOwner | null {
  return existsSync(join(rhHome, 'mailbox', 'daemon.lock'))
    ? readExclusiveDirectoryLockOwner(realpathSync(rhHome), 'mailbox/daemon.lock')
    : null;
}

function waitForOwnerExit(owner: ExclusiveDirectoryLockOwner, timeoutMs: number): boolean {
  const deadline = Date.now() + timeoutMs;
  while (exclusiveDirectoryLockOwnerLiveness(owner) !== 'dead') {
    if (Date.now() > deadline) return false;
    Bun.sleepSync(20);
  }
  return true;
}

/**
 * Stop the detached service that a live launch started. Only its lock names it, so call this before the home goes.
 * The lock holds the PID and the process start time. A reused or unreadable PID therefore gets no signal, and a state
 * directory outside the test temporary root is refused. Synchronous, because most launch fixtures are.
 */
export function stopLaunchedMailboxService(rhHome: string): void {
  if (!existsSync(join(rhHome, 'mailbox', 'daemon.lock'))) return;
  if (temporaryPath(realpathSync(rhHome), true) === null) throw new Error(`refused to stop a mailbox service outside the test root: ${rhHome}`);
  const owner = mailboxServiceOwner(rhHome);
  if (owner === null) return;
  const liveness = exclusiveDirectoryLockOwnerLiveness(owner);
  if (liveness === 'dead') return;
  if (liveness === 'unverified') throw new Error(`mailbox service ${owner.pid} of ${rhHome} has no verified process identity`);
  process.kill(owner.pid, 'SIGTERM');
  if (waitForOwnerExit(owner, STOP_TIMEOUT_MS)) return;
  if (exclusiveDirectoryLockOwnerLiveness(owner) === 'live') process.kill(owner.pid, 'SIGKILL');
  const killed = waitForOwnerExit(owner, KILL_TIMEOUT_MS);
  throw new Error(`mailbox service ${owner.pid} of ${rhHome} ignored SIGTERM${killed ? '' : ' and still runs after SIGKILL'}`);
}

/**
 * Remove disposable roots after their launched services stop. `rhHome` names a state directory that is not
 * `<root>/.repo-harness`. A root whose service did not stop cleanly stays, because its lock is the only record of the PID.
 */
export function removeLaunchHomes(roots: readonly string[], rhHome: (root: string) => string = root => join(root, '.repo-harness')): void {
  const errors: unknown[] = [];
  for (const root of roots) {
    try {
      stopLaunchedMailboxService(rhHome(root));
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, errors.map(String).join('\n'));
}
