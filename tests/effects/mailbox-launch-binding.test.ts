import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_SEATS_CONFIG } from '../../src/core/board/seats-settings';
import { SEAT_MAILBOX_KEY_ENV } from '../../src/core/board/seats-dispatch/seat-reset';
import { selfLabelingArgv } from '../../src/cli/commands/seats-labels';
import { mailboxClientRequest } from '../../src/effects/board/mailbox-client';
import { mailboxServicePaths } from '../../src/effects/board/mailbox-paths';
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
  const daemon = new MailboxDaemon(makeHome());
  daemons.push(daemon);
  return daemon;
}

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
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

function launchWrapper(seat: 'worker' | 'reviewer' | 'orchestrator', input: { repositoryId: string; issue?: string; pr?: string }, env: NodeJS.ProcessEnv, agent: readonly string[]) {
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

describe('seat launch mailbox binding', () => {
  test('the launch wrapper registers the seat, passes the key only in the environment, and keeps it out of argv and output', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const home = daemon.home;
    const { bin, log } = installFakeHc(home);
    const keyOut = join(home, 'key.out');
    const inherited = 'inherited-other-seat-key';
    const env = wrapperEnv(home, bin, keyOut, { [SEAT_MAILBOX_KEY_ENV]: inherited });
    const result = launchWrapper('worker', { repositoryId: '123', issue: '45' }, env, ['env', '-u', SEAT_MAILBOX_KEY_ENV, ...agentArgs()]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('agent-ran\n');
    const key = readFileSync(keyOut, 'utf8');
    expect(key.length).toBeGreaterThan(0);
    expect(key).not.toBe(inherited);
    expect(result.stdout).not.toContain(key);
    expect(result.stderr).not.toContain(key);
    expect(readFileSync(log, 'utf8')).not.toContain(key);
    const wrapper = selfLabelingArgv('worker', { repositoryId: '123', issue: '45' }, ['env', '-u', SEAT_MAILBOX_KEY_ENV, ...agentArgs()], env);
    expect(JSON.stringify(wrapper)).not.toContain(key);
    expect(wrapper.join(' ')).toContain(`unset ${SEAT_MAILBOX_KEY_ENV}`);
    expect(wrapper.join(' ')).toContain(`-u ${SEAT_MAILBOX_KEY_ENV}`);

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

  test('without a daemon the seat still starts, gets no key, drops an inherited key, and the launch says once that the mailbox does not run', async () => {
    const home = makeHome();
    const { bin } = installFakeHc(home);
    const keyOut = join(home, 'key.out');
    const inherited = 'inherited-key-from-another-seat';
    const env = wrapperEnv(home, bin, keyOut, { [SEAT_MAILBOX_KEY_ENV]: inherited });
    const result = launchWrapper('worker', { repositoryId: '123', issue: '45' }, env, agentArgs());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('agent-ran\n');
    expect(readFileSync(keyOut, 'utf8')).toBe('');
    expect((result.stderr.match(/mailbox service is not running/g) ?? []).length).toBe(1);
    expect(result.stderr).not.toContain(inherited);
    expect(result.stdout).not.toContain(inherited);
  });

  test('another registration error is visible and does not stop the seat either', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const home = daemon.home;
    const { bin } = installFakeHc(home);
    const wrongKey = 'wrong-supervisor-key';
    writeFileSync(daemon.paths.supervisorKeyPath, `${wrongKey}\n`, { mode: 0o600 });
    const keyOut = join(home, 'key.out');
    const env = wrapperEnv(home, bin, keyOut);
    const result = launchWrapper('worker', { repositoryId: '123', issue: '45' }, env, agentArgs());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('agent-ran\n');
    expect(readFileSync(keyOut, 'utf8')).toBe('');
    expect(result.stderr).toContain('mailbox registration failed: mail_caller_unbound');
    expect(result.stderr).not.toContain(wrongKey);
  });

  test('a Codex SessionStart records its thread id on the assignment and in the seat session record', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const home = daemon.home;
    const env = baseEnv(home);
    const repository = String(9_450_000_000 + process.pid);
    const registered = mailboxClientRequest(env, daemon.supervisorKey(), {
      op: 'register_assignment', repository_id: repository, thread_id: 'issue:45', role: 'orchestrator',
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
