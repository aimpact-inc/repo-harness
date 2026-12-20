import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORCHESTRATOR_THREAD_ID } from '../../src/core/board/mailbox';
import { DEFAULT_SEATS_CONFIG } from '../../src/core/board/seats-settings';
import { SEAT_MAILBOX_KEY_ENV } from '../../src/core/board/seats-dispatch/seat-reset';
import { selfLabelingArgv } from '../../src/cli/commands/seats-labels';
import { mailboxClientRequest } from '../../src/effects/board/mailbox-client';
import { mailboxServicePaths } from '../../src/effects/board/mailbox-paths';
import { effectiveSeatLaunch } from '../../src/cli/commands/seats-launch';
import { SEAT_SANDBOX_ENV } from '../../src/core/security/seat-sandbox';
import { ensureSupervisor } from '../../src/effects/board/supervisor-start';
import { processExists } from '../../src/effects/process-group-termination';
import { exclusiveDirectoryLockOwnerLiveness, readExclusiveDirectoryLockOwner } from '../../src/effects/locking/exclusive-directory-lock';
import { repoHarnessRepoIdFor } from '../../src/effects/repo-registry';

const ROOT = realpathSync(join(import.meta.dir, '../..'));
const DAEMON_SCRIPT = join(ROOT, 'src/effects/board/mailbox-daemon.ts');
const CLI = join(ROOT, 'src/cli/index.ts');
const HOOK_ENTRY = join(ROOT, 'src/cli/hook-entry.ts');

function baseEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, '.repo-harness') };
  delete env[SEAT_MAILBOX_KEY_ENV];
  return env;
}

class MailboxDaemon {
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  private child: ChildProcess | null = null;
  output = '';

  constructor(home: string) {
    this.home = home;
    this.env = baseEnv(home);
  }

  get paths() {
    return mailboxServicePaths(this.env);
  }

  supervisorKey(): string {
    return readFileSync(this.paths.supervisorKeyPath, 'utf8').trim();
  }

  async start(): Promise<void> {
    const child = spawn(process.execPath, [DAEMON_SCRIPT], { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { this.output += chunk; });
    child.stderr?.on('data', (chunk: string) => { this.output += chunk; });
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`mailbox daemon exited with ${child.exitCode}: ${this.output}`);
      if (existsSync(this.paths.socketPath)) {
        const probe = spawnSync(process.execPath, ['-e', `require('node:net').connect(${JSON.stringify(this.paths.socketPath)}).on('connect', function () { process.exit(0); }).on('error', function () { process.exit(1); })`]);
        if (probe.status === 0) return;
      }
      await Bun.sleep(20);
    }
    throw new Error('mailbox daemon did not start');
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (child === null || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    });
  }
}

const temporary: string[] = [];
const daemons: MailboxDaemon[] = [];

function makeHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-mailbox-launch-')));
  temporary.push(home);
  return home;
}

function makeDaemon(): MailboxDaemon {
  const home = makeHome();
  const daemon = new MailboxDaemon(home);
  const bin = join(home, 'daemon-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'codex'), `#!${process.execPath}\nprocess.exit(0);\n`, { mode: 0o755 });
  chmodSync(join(bin, 'codex'), 0o755);
  daemon.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
  daemons.push(daemon);
  return daemon;
}

function serviceOwner(home: string) {
  const root = join(home, '.repo-harness');
  return existsSync(join(root, 'mailbox', 'daemon.lock')) ? readExclusiveDirectoryLockOwner(root, 'mailbox/daemon.lock') : null;
}

/** Stop a service that a live launch started: it is detached, so only its lock names it. */
async function stopStartedService(home: string): Promise<void> {
  const owner = serviceOwner(home);
  if (owner === null || exclusiveDirectoryLockOwnerLiveness(owner) === 'dead') return;
  process.kill(owner.pid, 'SIGTERM');
  const deadline = Date.now() + 5_000;
  while (exclusiveDirectoryLockOwnerLiveness(owner) !== 'dead') {
    if (Date.now() > deadline) throw new Error(`mailbox service ${owner.pid} did not stop`);
    await Bun.sleep(20);
  }
}

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const home of temporary) await stopStartedService(home);
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function installFakeHc(home: string): { readonly bin: string; readonly log: string } {
  const bin = join(home, 'bin');
  const log = join(home, 'hc-label.json');
  mkdirSync(bin, { recursive: true });
  const hc = join(bin, 'hc');
  writeFileSync(hc, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.HC_LABEL_LOG, args.join(' ') + '\\n');
const separator = args.indexOf('--');
const address = separator === -1 ? 't1' : (args[separator + 1] ?? 't1');
const labels = Object.fromEntries(args.slice(separator + 2).filter(pair => pair.includes('=')).map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
fs.writeSync(1, JSON.stringify({ address, state: 'live', turn: 0, labels }) + '\\n');
`, { mode: 0o755 });
  chmodSync(hc, 0o755);
  return { bin, log };
}

function wrapperEnv(home: string, bin: string, keyOut: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...baseEnv(home),
    HOME: home,
    REPO_HARNESS_HOME: join(home, '.repo-harness'),
    HC_TERMINAL_ID: 't1',
    HC_LABEL_LOG: join(home, 'hc-label.json'),
    KEY_OUT: keyOut,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    ...extra,
  };
}

function agentArgs(): string[] {
  return ['/bin/sh', '-c', `if [ -n "$${SEAT_MAILBOX_KEY_ENV}" ]; then printf '%s' "$${SEAT_MAILBOX_KEY_ENV}" > "$KEY_OUT"; else : > "$KEY_OUT"; fi; printf 'agent-ran\\n'`];
}

function launchWrapper(seat: 'worker' | 'reviewer' | 'gatekeeper' | 'gatekeeper-light' | 'orchestrator', input: { repositoryId: string; issue?: string; pr?: string; qualifier?: string }, env: NodeJS.ProcessEnv, agent: readonly string[]) {
  const wrapper = selfLabelingArgv(seat, input, agent, env);
  return spawnSync(wrapper[0]!, wrapper.slice(1), { env, encoding: 'utf8', cwd: env.PWD ?? ROOT });
}

function prepareRepoLaunchEnv(home: string, bin: string): { readonly repo: string; readonly env: NodeJS.ProcessEnv } {
  const repo = join(home, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8' });
  expect(git('init', '-q').status).toBe(0);
  writeFileSync(join(repo, 'README.md'), 'fixture\n');
  expect(git('add', '-A').status).toBe(0);
  expect(git('commit', '-q', '-m', 'init').status).toBe(0);
  mkdirSync(join(home, '.repo-harness'), { recursive: true });
  const at = '2026-11-03T00:00:00.000Z';
  writeFileSync(join(home, '.repo-harness', 'registered-repos.json'), JSON.stringify({
    version: 1, authorizationRevision: 0,
    repos: [{ id: repoHarnessRepoIdFor(repo), path: repo, accessMode: 'read_only', source: 'manual', registeredAt: at, lastSeenAt: at, panePrefix: 'rh' }],
  }));
  const seats = JSON.parse(JSON.stringify(DEFAULT_SEATS_CONFIG)) as Record<string, unknown>;
  seats.worker = { runtime: 'claude', model: 'opus', advisor_model: null, effort: 'high', tools: ['gh', 'mcp', 'net', 'read', 'shell'], fleet: [] };
  writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({ seats }));
  return {
    repo,
    env: {
      ...baseEnv(home),
      HOME: home,
      REPO_HARNESS_HOME: join(home, '.repo-harness'),
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HC_TERMINAL_ID: 't1',
      HC_LABEL_LOG: join(home, 'hc-label.json'),
      BUN_INSTALL: join(home, '.bun'),
    },
  };
}

function prepareHookRepo(home: string): string {
  const repo = join(home, 'hook-repo');
  mkdirSync(join(repo, '.ai/harness'), { recursive: true });
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8' });
  expect(git('init', '-q', '-b', 'main').status).toBe(0);
  writeFileSync(join(repo, '.ai/harness/workflow-contract.json'), '{}\n');
  writeFileSync(join(repo, '.ai/harness/policy.json'), '{}\n');
  expect(git('add', '-A').status).toBe(0);
  expect(git('commit', '-q', '-m', 'fixture').status).toBe(0);
  return repo;
}

function hookEnvironment(home: string, repo: string, repository: string, key: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...baseEnv(home),
    HOME: home,
    REPO_HARNESS_HOME: join(home, '.repo-harness'),
    HOOK_REPO_ROOT: repo,
    HOOK_HOST: 'codex',
    REPO_HARNESS_SEAT: 'worker',
    REPO_HARNESS_SEAT_REPOSITORY: repository,
    REPO_HARNESS_WORKFLOW_PROFILE: 'routine',
    [SEAT_MAILBOX_KEY_ENV]: key,
    ...extra,
  };
}

function runCodexSessionStart(repo: string, env: NodeJS.ProcessEnv, payload: { session_id: string; source: string }) {
  return spawnSync(process.execPath, [HOOK_ENTRY, 'SessionStart', '--route', 'default'], {
    cwd: repo, env, encoding: 'utf8', input: JSON.stringify({
      cwd: repo, hook_event_name: 'SessionStart', model: 'gpt-6.2-sol', permission_mode: 'default',
      session_id: payload.session_id, source: payload.source, transcript_path: null,
    }),
  });
}

function assignmentSessionId(databasePath: string, assignmentId: string): string | null {
  const database = new Database(databasePath, { readonly: true });
  try {
    return database.query<{ session_id: string }, [string]>('SELECT session_id FROM assignments WHERE assignment_id = ?').get(assignmentId)?.session_id ?? null;
  } finally {
    database.close();
  }
}

function registerWorkerForHook(env: NodeJS.ProcessEnv, supervisorKey: string, repository: string): { readonly assignmentId: string; readonly key: string } {
  const registered = mailboxClientRequest(env, supervisorKey, {
    op: 'register_assignment', repository_id: repository, thread_id: 'issue:45', role: 'worker',
  });
  expect(registered.ok).toBe(true);
  if (!registered.ok) throw new Error('registration failed');
  const result = registered.result as { assignment: { assignment_id: string }; key: string };
  return { assignmentId: result.assignment.assignment_id, key: result.key };
}

describe('seat launch mailbox binding', () => {
  test('the launch wrapper registers the seat, passes the key only in the environment, and keeps it out of argv and output', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const home = daemon.home;
    const { bin, log } = installFakeHc(home);
    const keyOut = join(home, 'key.out');
    const inherited = 'inherited-other-seat-key';
    const env = wrapperEnv(home, bin, keyOut, { [SEAT_MAILBOX_KEY_ENV]: inherited });
    const result = launchWrapper('worker', { repositoryId: '123', issue: '45' }, env, agentArgs());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('agent-ran\n');
    const key = readFileSync(keyOut, 'utf8');
    expect(key.length).toBeGreaterThan(0);
    expect(key).not.toBe(inherited);
    expect(result.stdout).not.toContain(key);
    expect(result.stderr).not.toContain(key);
    expect(readFileSync(log, 'utf8')).not.toContain(key);
    const wrapper = selfLabelingArgv('worker', { repositoryId: '123', issue: '45' }, agentArgs(), env);
    expect(JSON.stringify(wrapper)).not.toContain(key);
    expect(wrapper.join(' ')).toContain(`unset ${SEAT_MAILBOX_KEY_ENV}`);
    expect(wrapper.join(' ')).toContain('--mailbox-binding');
    expect(wrapper.join(' ')).toContain('shift 2 && exec "$@"');
    expect(wrapper.join(' ')).not.toContain('_rh_exec');
    expect(wrapper.join(' ')).toContain(`export ${SEAT_MAILBOX_KEY_ENV}="$_RH_KEY"`);

    const prepared = prepareRepoLaunchEnv(home, bin);
    const cli = spawnSync(process.execPath, [CLI, 'seats', 'argv', 'worker', '--repository-id', '123', '--issue', '45', '--json'], {
      env: prepared.env, cwd: prepared.repo, encoding: 'utf8',
    });
    expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stdout).not.toContain(key);
    expect(cli.stderr).not.toContain(key);
    const parsed = JSON.parse(cli.stdout) as { argv: string[]; labels: string[] };
    expect(parsed.argv.join(' ')).not.toContain(key);
    expect(parsed.labels.join(' ')).not.toContain(key);
    expect(parsed.argv.join(' ')).toContain(SEAT_MAILBOX_KEY_ENV);
    expect(parsed.argv.join(' ')).not.toContain(`-u ${SEAT_MAILBOX_KEY_ENV}`);
    const mcpConfig = JSON.parse(parsed.argv[parsed.argv.indexOf('--mcp-config') + 1]!) as {
      mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
    };
    const mailboxServer = mcpConfig.mcpServers['repo-harness-mailbox']!;
    const wrapperForConfig = selfLabelingArgv('worker', { repositoryId: '123', issue: '45' }, [], prepared.env);
    expect(mailboxServer.command).toBe(wrapperForConfig[3]);
    expect(mailboxServer.args).toEqual([wrapperForConfig[4], 'mail', 'mcp']);
    expect(mailboxServer.env).toBeUndefined();
    expect(JSON.stringify(mailboxServer)).not.toContain(key);
    expect(mailboxServer.args[0]).toBe(fileURLToPath(new URL('../../src/cli/index.ts', import.meta.url)));
    const unlabeledCli = spawnSync(process.execPath, [CLI, 'seats', 'argv', 'worker', '--json'], {
      env: prepared.env, cwd: prepared.repo, encoding: 'utf8',
    });
    expect(unlabeledCli.status, unlabeledCli.stderr).toBe(0);
    expect((JSON.parse(unlabeledCli.stdout) as { argv: string[] }).argv.join(' ')).toContain(`-u ${SEAT_MAILBOX_KEY_ENV}`);
    const cliText = spawnSync(process.execPath, [CLI, 'seats', 'argv', 'worker', '--repository-id', '123', '--issue', '45'], {
      env: prepared.env, cwd: prepared.repo, encoding: 'utf8',
    });
    expect(cliText.status, cliText.stderr).toBe(0);
    expect(cliText.stdout).not.toContain(key);
    expect(cliText.stderr).not.toContain(key);
    await daemon.stop();
    expect(daemon.output).not.toContain(key);
    const database = new Database(daemon.paths.databasePath, { readonly: true });
    try {
      const row = database.query<{ repository_id: string; thread_id: string; role: string; session_id: string }, []>(
        `SELECT repository_id, thread_id, role, session_id FROM assignments WHERE status = 'active'`,
      ).get();
      expect(row).toMatchObject({ repository_id: '123', thread_id: 'issue:45', role: 'worker' });
      expect(row?.session_id.startsWith('launch:')).toBe(true);
    } finally {
      database.close();
    }
  });

  test('without a running service the wrapper refuses the seat and starts no service', () => {
    const home = makeHome();
    const { bin } = installFakeHc(home);
    const keyOut = join(home, 'key.out');
    const inherited = 'inherited-key-from-another-seat';
    const env = wrapperEnv(home, bin, keyOut, { [SEAT_MAILBOX_KEY_ENV]: inherited });
    const refused = (seat: 'worker' | 'orchestrator', issue?: string) => {
      const result = launchWrapper(seat, { repositoryId: '123', issue }, env, agentArgs());
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(existsSync(keyOut)).toBe(false);
      expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, error: 'seat_mailbox_binding_failed' });
      expect(result.stderr).not.toContain(inherited);
      return result.stderr;
    };
    refused('worker', '45');
    refused('orchestrator');
    expect(existsSync(join(home, '.repo-harness', 'mailbox'))).toBe(false);

    mkdirSync(join(home, '.repo-harness', 'mailbox'), { recursive: true });
    writeFileSync(join(home, '.repo-harness', 'mailbox', 'supervisor.key'), 'stale-key\n', { mode: 0o600 });
    const stale = refused('worker', '45');
    expect(stale).toContain('mailbox_daemon_unavailable');
    expect(stale).not.toContain('stale-key');
    expect(serviceOwner(home)).toBeNull();

    // A worker without an issue or PR has no mailbox address, so it still starts without a binding.
    const unaddressed = launchWrapper('worker', { repositoryId: '123' }, env, agentArgs());
    expect(unaddressed.status, unaddressed.stderr).toBe(0);
    expect(readFileSync(keyOut, 'utf8')).toBe('');
  });

  test('a live launch from an unbound shell starts one service and mounts its socket; argv and seat contexts start none', async () => {
    const home = makeHome();
    const { bin } = installFakeHc(home);
    const { repo, env } = prepareRepoLaunchEnv(home, bin);
    const socket = join(home, '.repo-harness', 'mailbox', 'm.sock');
    const launch = (issue: string, from: NodeJS.ProcessEnv, checkAvailability: boolean) =>
      effectiveSeatLaunch('worker', { repositoryId: '123', issue }, from, repo, {
        platform: 'linux', checkAvailability, terminal: 'existing', providerUnavailable: message => new Error(message),
        preflight: {
          probes: [{ id: 'claude', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'opus', disabled: false }] }],
          quota: {
            claude: { state: 'normal', remaining: 80, mode: 'normal' }, chatgpt: { state: 'normal', remaining: 80, mode: 'normal', credits: 'off' },
            agy_gemini: { state: 'unknown', remaining: null }, agy_other: { state: 'unknown', remaining: null },
            google_ai_ultra: { state: 'unknown', remaining: null }, gemini_app: { state: 'unknown', remaining: null },
          },
        },
      });
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const printed = await launch('45', env, false);
    expect(printed.launch.argv).not.toContain(socket);
    const printedRun = spawnSync(printed.launch.argv[0]!, printed.launch.argv.slice(1), { env: env, cwd: repo, encoding: 'utf8' });
    expect([printedRun.status, JSON.parse(printedRun.stderr).error]).toEqual([1, 'seat_mailbox_unavailable']);
    for (const bound of [{ [SEAT_SANDBOX_ENV]: 'linux' }, { REPO_HARNESS_SEAT: 'orchestrator' }]) {
      await expect(launch('45', { ...env, ...bound }, true)).rejects.toMatchObject({ code: 'seat_mailbox_unavailable' });
    }
    expect(serviceOwner(home)).toBeNull();

    const { launch: { argv } } = await launch('45', env, true);
    const owner = serviceOwner(home)!;
    expect(exclusiveDirectoryLockOwnerLiveness(owner)).toBe('live');
    const mount = argv.indexOf(socket);
    expect(argv.slice(mount - 1, mount + 2)).toEqual(['--bind', socket, socket]);
    expect(argv.join(' ')).not.toContain(readFileSync(mailboxServicePaths(env).supervisorKeyPath, 'utf8').trim());

    // A seat reuses the running service, and the wrapper then binds against it.
    await launch('47', { ...env, REPO_HARNESS_SEAT: 'orchestrator' }, true);
    expect(serviceOwner(home)?.pid).toBe(owner.pid);
    const keyOut = join(home, 'key.out');
    const bound = launchWrapper('worker', { repositoryId: '123', issue: '45' }, wrapperEnv(home, bin, keyOut), agentArgs());
    expect(bound.status, bound.stderr).toBe(0);
    expect(mailboxClientRequest(env, readFileSync(keyOut, 'utf8'), { op: 'caller_assignment' }))
      .toEqual({ ok: true, result: { repository_id: '123', thread_id: 'issue:45', role: 'worker' } });
  });

  test('a service that never becomes ready is stopped, and it gets no launcher secret or seat identity', async () => {
    const home = makeHome();
    const record = join(home, 'service.json');
    const script = join(home, 'service.ts');
    writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify({ pid: process.pid, cwd: process.cwd(), args: process.argv.slice(2), env: process.env }));
setInterval(() => {}, 1000);
`);
    const env = { ...baseEnv(home), GH_TOKEN: 'launcher-secret', HTTPS_PROXY: 'http://user:launcher-secret@proxy.invalid', HC_TERMINAL_ID: 't1', CODEX_HOME: join(home, 'codex') };
    await expect(ensureSupervisor(env, { cliArgv: [process.execPath, script], timeoutMs: 2_000 })).rejects.toMatchObject({ code: 'supervisor_start_failed' });
    const service = JSON.parse(readFileSync(record, 'utf8')) as { pid: number; cwd: string; args: string[]; env: Record<string, string> };
    expect(service).toMatchObject({ cwd: join(home, '.repo-harness'), args: ['board', 'supervisor'], env: { REPO_HARNESS_HOME: join(home, '.repo-harness'), CODEX_HOME: env.CODEX_HOME } });
    expect(JSON.stringify(service.env)).not.toContain('launcher-secret');
    expect(service.env.HC_TERMINAL_ID).toBeUndefined();
    const deadline = Date.now() + 5_000;
    while (processExists(service.pid) && Date.now() < deadline) await Bun.sleep(20);
    expect(processExists(service.pid)).toBe(false);
  });

  test('an in-place clear keeps the binding key and queued mail under the new session id', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const home = daemon.home;
    const env = baseEnv(home);
    const repository = String(9_460_000_000 + process.pid);
    const worker = registerWorkerForHook(env, daemon.supervisorKey(), repository);
    const orchestrator = mailboxClientRequest(env, daemon.supervisorKey(), {
      op: 'register_assignment', repository_id: repository, thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orch-session',
    });
    expect(orchestrator.ok).toBe(true);
    if (!orchestrator.ok) throw new Error('orchestrator registration failed');
    const orchKey = (orchestrator.result as { key: string }).key;
    const repo = prepareHookRepo(home);
    const hookEnv = hookEnvironment(home, repo, repository, worker.key);
    const first = runCodexSessionStart(repo, hookEnv, { session_id: 'seat-session-1', source: 'startup' });
    expect(first.status, first.stderr).toBe(0);
    expect(assignmentSessionId(daemon.paths.databasePath, worker.assignmentId)).toBe('seat-session-1');
    const sent = mailboxClientRequest(env, orchKey, {
      op: 'send', message_id: 'mail-in-place', recipient: { repository_id: repository, thread_id: 'issue:45', role: 'worker' },
      purpose: 'coordinate', body: 'waiting through clear',
    });
    expect(sent.ok).toBe(true);
    const cleared = runCodexSessionStart(repo, hookEnv, { session_id: 'seat-session-2', source: 'clear' });
    expect(cleared.status, cleared.stderr).toBe(0);
    expect(cleared.stderr).not.toContain('mailbox session not recorded');
    expect(assignmentSessionId(daemon.paths.databasePath, worker.assignmentId)).toBe('seat-session-2');
    const read = mailboxClientRequest(env, worker.key, { op: 'read', message_id: 'mail-in-place' });
    expect(read.ok).toBe(true);
    const supervisor = daemon.supervisorKey();
    expect(mailboxClientRequest(env, supervisor, { op: 'record_wake', wake_id: 'wake-in-place', message_id: 'mail-in-place' }).ok).toBe(true);
    expect(mailboxClientRequest(env, supervisor, { op: 'acquire_slot', wake_id: 'wake-in-place' }))
      .toMatchObject({ ok: true, result: { assignment_id: worker.assignmentId, session_id: 'seat-session-2' } });
  });

  test('a nested startup, resume or compact cannot replace the first bound session id and stays silent', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const home = daemon.home;
    const env = baseEnv(home);
    const repository = String(9_465_000_000 + process.pid);
    const worker = registerWorkerForHook(env, daemon.supervisorKey(), repository);
    const repo = prepareHookRepo(home);
    const hookEnv = hookEnvironment(home, repo, repository, worker.key);
    const first = runCodexSessionStart(repo, hookEnv, { session_id: 'seat-session-1', source: 'startup' });
    expect(first.status, first.stderr).toBe(0);
    const nested = runCodexSessionStart(repo, hookEnv, { session_id: 'nested-session', source: 'startup' });
    expect(nested.status, nested.stderr).toBe(0);
    expect(nested.stderr).toBe('');
    expect(assignmentSessionId(daemon.paths.databasePath, worker.assignmentId)).toBe('seat-session-1');
    for (const [source, sessionId] of [['resume', 'resume-session'], ['compact', 'compact-session'], ['fork', 'fork-session']] as const) {
      const bound = mailboxClientRequest(env, worker.key, { op: 'bind_session', session_id: sessionId, source });
      expect(bound.ok).toBe(true);
      if (!bound.ok) throw new Error('bind failed');
      expect((bound.result as { assignment: { assignment_id: string; session_id: string } }).assignment)
        .toMatchObject({ assignment_id: worker.assignmentId, session_id: 'seat-session-1' });
    }
    expect(assignmentSessionId(daemon.paths.databasePath, worker.assignmentId)).toBe('seat-session-1');
  });

  test('gatekeeper, gatekeeper-light and reviewer hold distinct review threads on one PR', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const home = daemon.home;
    const { bin } = installFakeHc(home);
    const env = baseEnv(home);
    const seats = ['gatekeeper', 'gatekeeper-light', 'reviewer'] as const;
    const keys: string[] = [];
    for (const seat of seats) {
      const keyOut = join(home, `key-${seat}.out`);
      const result = launchWrapper(seat, { repositoryId: '123', pr: '45' }, wrapperEnv(home, bin, keyOut), agentArgs());
      expect(result.status, result.stderr).toBe(0);
      const key = readFileSync(keyOut, 'utf8');
      expect(key.length).toBeGreaterThan(0);
      keys.push(key);
    }
    for (const key of keys) {
      expect(mailboxClientRequest(env, key, { op: 'list_messages' }).ok).toBe(true);
    }
    await daemon.stop();
    const database = new Database(daemon.paths.databasePath, { readonly: true });
    try {
      const rows = database.query<{ thread_id: string; role: string; status: string }, []>(
        `SELECT thread_id, role, status FROM assignments ORDER BY thread_id`,
      ).all();
      expect(rows).toEqual([
        { thread_id: 'pr:45:gatekeeper', role: 'gatekeeper', status: 'active' },
        { thread_id: 'pr:45:gatekeeper-light', role: 'gatekeeper', status: 'active' },
        { thread_id: 'pr:45:reviewer', role: 'gatekeeper', status: 'active' },
      ]);
    } finally {
      database.close();
    }
  });

  test('two workers of one issue with different qualifiers keep separate bindings, and relaunch with one qualifier replaces only that binding', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const home = daemon.home;
    const { bin } = installFakeHc(home);
    const env = baseEnv(home);
    const launch = (qualifier: string, keyOut: string) =>
      launchWrapper('worker', { repositoryId: '123', issue: '45', qualifier }, wrapperEnv(home, bin, keyOut), agentArgs());
    const docsKeyOut = join(home, 'key-docs-1.out');
    const testsKeyOut = join(home, 'key-tests.out');
    expect(launch('docs', docsKeyOut).status).toBe(0);
    expect(launch('tests', testsKeyOut).status).toBe(0);
    const docsKey = readFileSync(docsKeyOut, 'utf8');
    const testsKey = readFileSync(testsKeyOut, 'utf8');
    expect(docsKey.length).toBeGreaterThan(0);
    expect(testsKey.length).toBeGreaterThan(0);
    expect(docsKey).not.toBe(testsKey);
    expect(mailboxClientRequest(env, docsKey, { op: 'list_messages' }).ok).toBe(true);
    expect(mailboxClientRequest(env, testsKey, { op: 'list_messages' }).ok).toBe(true);

    const wrapper = selfLabelingArgv('worker', { repositoryId: '123', issue: '45', qualifier: 'docs' }, [], env);
    expect(wrapper.join(' ')).toContain("--qualifier 'docs'");
    expect(() => selfLabelingArgv('worker', { repositoryId: '123', issue: '45', qualifier: 'Bad!' }, [], env)).toThrow(expect.objectContaining({ code: 'pane_name_invalid' }));

    await daemon.stop();
    const before = new Database(daemon.paths.databasePath, { readonly: true });
    let firstDocsAssignment: string;
    try {
      const rows = before.query<{ assignment_id: string; thread_id: string; status: string }, []>(
        `SELECT assignment_id, thread_id, status FROM assignments WHERE role = 'worker' ORDER BY thread_id`,
      ).all();
      expect(rows).toEqual([
        { assignment_id: expect.any(String), thread_id: 'issue:45:docs', status: 'active' },
        { assignment_id: expect.any(String), thread_id: 'issue:45:tests', status: 'active' },
      ]);
      firstDocsAssignment = rows[0]!.assignment_id;
    } finally {
      before.close();
    }

    await daemon.start();
    const relaunchedKeyOut = join(home, 'key-docs-2.out');
    expect(launch('docs', relaunchedKeyOut).status).toBe(0);
    const relaunchedKey = readFileSync(relaunchedKeyOut, 'utf8');
    expect(relaunchedKey).not.toBe(docsKey);
    expect(mailboxClientRequest(env, docsKey, { op: 'list_messages' })).toMatchObject({ ok: false, error: 'mail_caller_unbound' });
    expect(mailboxClientRequest(env, relaunchedKey, { op: 'list_messages' }).ok).toBe(true);
    expect(mailboxClientRequest(env, testsKey, { op: 'list_messages' }).ok).toBe(true);
    await daemon.stop();
    const after = new Database(daemon.paths.databasePath, { readonly: true });
    try {
      const rows = after.query<{ assignment_id: string; thread_id: string; status: string }, []>(
        `SELECT assignment_id, thread_id, status FROM assignments WHERE role = 'worker' ORDER BY thread_id, status`,
      ).all();
      expect(rows).toEqual([
        { assignment_id: expect.any(String), thread_id: 'issue:45:docs', status: 'active' },
        { assignment_id: firstDocsAssignment, thread_id: 'issue:45:docs', status: 'replaced' },
        { assignment_id: expect.any(String), thread_id: 'issue:45:tests', status: 'active' },
      ]);
    } finally {
      after.close();
    }
  });

  test('manual seats label without the wrapper option registers nothing and prints nothing', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const home = daemon.home;
    const { bin } = installFakeHc(home);
    const env = wrapperEnv(home, bin, join(home, 'key.out'));
    const manual = spawnSync(process.execPath, [CLI, 'seats', 'label', 'worker', '--repository-id', '123', '--issue', '45'], {
      env, cwd: ROOT, encoding: 'utf8',
    });
    expect(manual.status, manual.stderr).toBe(0);
    expect(manual.stdout).toBe('');
    expect(manual.stderr).toBe('');
    const database = new Database(daemon.paths.databasePath, { readonly: true });
    try {
      expect(database.query<{ count: number }, []>('SELECT count(*) AS count FROM assignments').get()?.count).toBe(0);
    } finally {
      database.close();
    }
  });

  test('another registration error is visible and starts no seat', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const home = daemon.home;
    const { bin } = installFakeHc(home);
    const wrongKey = 'wrong-supervisor-key';
    writeFileSync(daemon.paths.supervisorKeyPath, `${wrongKey}\n`, { mode: 0o600 });
    const keyOut = join(home, 'key.out');
    const env = wrapperEnv(home, bin, keyOut);
    const result = launchWrapper('worker', { repositoryId: '123', issue: '45' }, env, agentArgs());
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(existsSync(keyOut)).toBe(false);
    expect(result.stderr).toContain('mail_caller_unbound');
    expect(result.stderr).not.toContain(wrongKey);
  });

  test('a Codex SessionStart records its thread id on the assignment and in the seat session record', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const home = daemon.home;
    const env = baseEnv(home);
    const repository = String(9_450_000_000 + process.pid);
    const registered = mailboxClientRequest(env, daemon.supervisorKey(), {
      op: 'register_assignment', repository_id: repository, thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator',
    });
    expect(registered.ok).toBe(true);
    if (!registered.ok) throw new Error('registration failed');
    const reg = registered.result as { assignment: { assignment_id: string; session_id: string }; key: string };
    expect(reg.assignment.session_id.startsWith('launch:')).toBe(true);
    const threadId = `codex-thread-${process.pid}`;
    const repo = join(home, 'hook-repo');
    mkdirSync(join(repo, '.ai/harness'), { recursive: true });
    const git = (...args: string[]) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8' });
    expect(git('init', '-q', '-b', 'main').status).toBe(0);
    writeFileSync(join(repo, '.ai/harness/workflow-contract.json'), '{}\n');
    writeFileSync(join(repo, '.ai/harness/policy.json'), '{}\n');
    expect(git('add', '-A').status).toBe(0);
    expect(git('commit', '-q', '-m', 'fixture').status).toBe(0);
    const transcript = join(home, 'codex-rollout.jsonl');
    writeFileSync(transcript, '{}\n');
    const hookEnv: NodeJS.ProcessEnv = {
      ...env,
      HOME: home,
      REPO_HARNESS_HOME: join(home, '.repo-harness'),
      HOOK_REPO_ROOT: repo,
      HOOK_HOST: 'codex',
      REPO_HARNESS_SEAT: 'orchestrator',
      REPO_HARNESS_SEAT_REPOSITORY: repository,
      REPO_HARNESS_WORKFLOW_PROFILE: 'routine',
      [SEAT_MAILBOX_KEY_ENV]: reg.key,
    };
    const payload = {
      cwd: repo,
      hook_event_name: 'SessionStart',
      model: 'gpt-6.2-sol',
      permission_mode: 'default',
      session_id: threadId,
      source: 'startup',
      transcript_path: transcript,
    };
    const hook = spawnSync(process.execPath, [HOOK_ENTRY, 'SessionStart', '--route', 'default'], {
      cwd: repo, env: hookEnv, input: JSON.stringify(payload), encoding: 'utf8',
    });
    expect(hook.status, hook.stderr).toBe(0);
    expect(hook.stdout).not.toContain(reg.key);
    expect(hook.stderr).not.toContain(reg.key);
    const sessionPath = join('/tmp/repo-harness-seats', repository, 'orchestrator', 'session.json');
    try {
      expect(JSON.parse(readFileSync(sessionPath, 'utf8'))).toMatchObject({
        session_id: threadId, transcript_path: transcript, source: 'startup', host: 'codex',
      });
    } finally {
      rmSync(join('/tmp/repo-harness-seats', repository), { recursive: true, force: true });
    }
    const list = mailboxClientRequest(env, reg.key, { op: 'list_messages' });
    expect(list.ok).toBe(true);
    await daemon.stop();
    const database = new Database(daemon.paths.databasePath, { readonly: true });
    try {
      const row = database.query<{ session_id: string }, [string]>(
        `SELECT session_id FROM assignments WHERE assignment_id = ?`,
      ).get(reg.assignment.assignment_id);
      expect(row?.session_id).toBe(threadId);
    } finally {
      database.close();
    }
  });
});
