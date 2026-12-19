import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SEAT_MAILBOX_KEY_ENV } from '../../src/core/board/seats-dispatch/seat-reset';
import { mailboxClientRequest } from '../../src/effects/board/mailbox-client';
import { mailboxServicePaths } from '../../src/effects/board/mailbox-paths';
import { discoverMailboxSocketPath } from '../../src/cli/commands/seats-launch';
import { runMailboxInbox } from '../../src/cli/hook/mailbox-inbox';
import { resolveWakeRoute, buildNativeWakePlan, wakeResendAction, decideLeaseRecovery, MAILBOX_WAKE_MESSAGE } from '../../src/cli/hook/mailbox-wake';
import { runWakeAdapter } from '../../src/cli/hook/mailbox-wake-adapter';
import { registerPiHooks } from '../../src/pi/extension';

const ROOT = realpathSync(join(import.meta.dir, '../..'));
const CLI = join(ROOT, 'src/cli/index.ts');
const DAEMON_SCRIPT = join(ROOT, 'src/effects/board/mailbox-daemon.ts');

function baseEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, '.repo-harness') };
  delete env[SEAT_MAILBOX_KEY_ENV];
  delete env.REPO_HARNESS_SEAT;
  return env;
}

const temporary: string[] = [];
const children: ChildProcess[] = [];

function makeHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-mailbox-a2-')));
  temporary.push(home);
  return home;
}

async function startDaemon(env: NodeJS.ProcessEnv): Promise<{ readonly output: () => string; stop: () => Promise<void> }> {
  let output = '';
  const child = spawn(process.execPath, [DAEMON_SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => { output += chunk; });
  child.stderr?.on('data', (chunk: string) => { output += chunk; });
  const paths = mailboxServicePaths(env);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`mailbox daemon exited with ${child.exitCode}: ${output}`);
    if (existsSync(paths.socketPath)) {
      const probe = spawnSync(process.execPath, ['-e', `require('node:net').connect(${JSON.stringify(paths.socketPath)}).on('connect', function () { process.exit(0); }).on('error', function () { process.exit(1); })`]);
      if (probe.status === 0) break;
    }
    await Bun.sleep(20);
  }
  if (!existsSync(paths.socketPath)) throw new Error('mailbox daemon did not start');
  return {
    output: () => output,
    stop: async () => {
      if (child.exitCode !== null) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
        child.once('close', () => { clearTimeout(timer); resolve(); });
        child.kill('SIGTERM');
      });
    },
  };
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function supervisorKey(env: NodeJS.ProcessEnv): string {
  return readFileSync(mailboxServicePaths(env).supervisorKeyPath, 'utf8').trim();
}

function register(env: NodeJS.ProcessEnv, role: 'worker' | 'orchestrator' | 'gatekeeper', sessionId: string, repository = 'repo-1', thread = 'issue:4352') {
  const response = mailboxClientRequest(env, supervisorKey(env), {
    op: 'register_assignment', repository_id: repository, thread_id: thread, role, session_id: sessionId,
  });
  if (!response.ok) throw new Error(response.error);
  return response.result as { assignment: { assignment_id: string }; key: string };
}

describe('rh mail CLI and mailbox MCP server', () => {
  test('read, send and ack use the Supervisor service; the MCP server exposes the same tools and Channel capability', async () => {
    const home = makeHome();
    const env = baseEnv(home);
    const daemon = await startDaemon(env);
    try {
      const orchestrator = register(env, 'orchestrator', 'orch-session', 'repo-1', 'orchestrator');
      const worker = register(env, 'worker', 'worker-session');
      const envFor = (key: string): NodeJS.ProcessEnv => ({ ...env, [SEAT_MAILBOX_KEY_ENV]: key });

      const sent = spawnSync(process.execPath, [CLI, 'mail', 'send',
        '--repository-id', 'repo-1', '--thread-id', 'issue:4352', '--role', 'worker',
        '--purpose', 'coordinate', '--body', 'read this', '--message-id', 'm-1', '--json',
      ], { env: envFor(orchestrator.key), encoding: 'utf8' });
      expect(sent.status, sent.stderr).toBe(0);
      expect((JSON.parse(sent.stdout) as { result: { state: string } }).result.state).toBe('queued');

      const read = spawnSync(process.execPath, [CLI, 'mail', 'read', '--json'], { env: envFor(worker.key), encoding: 'utf8' });
      expect(read.status, read.stderr).toBe(0);
      const listed = JSON.parse(read.stdout) as { result: { messages: Array<{ message_id: string; body: string }> } };
      expect(listed.result.messages).toHaveLength(1);
      expect(listed.result.messages[0]).toMatchObject({ message_id: 'm-1', body: 'read this' });

      const acked = spawnSync(process.execPath, [CLI, 'mail', 'ack', 'm-1', '--json'], { env: envFor(worker.key), encoding: 'utf8' });
      expect(acked.status, acked.stderr).toBe(0);
      expect((JSON.parse(acked.stdout) as { result: { state: string } }).result.state).toBe('acknowledged');

      const report = spawnSync(process.execPath, [CLI, 'mail', 'send',
        '--repository-id', 'repo-1', '--role', 'orchestrator',
        '--purpose', 'report', '--body', 'done', '--json',
      ], { env: envFor(worker.key), encoding: 'utf8' });
      expect(report.status, report.stderr).toBe(0);

    } finally {
      await daemon.stop();
    }
  });

  test('the mailbox MCP server exposes read, send and ack plus the Claude Channel capability', async () => {
    const home = makeHome();
    const env = baseEnv(home);
    const daemon = await startDaemon(env);
    try {
      const orchestrator = register(env, 'orchestrator', 'orch-session', 'repo-1', 'orchestrator');
      const worker = register(env, 'worker', 'worker-session');
      expect(mailboxClientRequest(env, orchestrator.key, {
        op: 'send', message_id: 'm-mcp', recipient: { repository_id: 'repo-1', thread_id: 'issue:4352', role: 'worker' },
        purpose: 'coordinate', body: 'read through mcp',
      }).ok).toBe(true);
      const client = new Client({ name: 'rh-mail-mcp-test', version: '0' }, { capabilities: {} });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [CLI, 'mail', 'mcp'],
        env: { ...env, [SEAT_MAILBOX_KEY_ENV]: worker.key },
        stderr: 'pipe',
      });
      try {
        await client.connect(transport);
        expect(client.getServerCapabilities()?.experimental).toHaveProperty('claude/channel');
        const listedTools = (await client.listTools()).tools;
        expect(listedTools.map(tool => tool.name)).toEqual(['mail_read', 'mail_send', 'mail_ack']);
        const sendSchema = listedTools.find(tool => tool.name === 'mail_send')!.inputSchema;
        expect(sendSchema.required).not.toContain('thread_id');
        const result = await client.callTool({ name: 'mail_read', arguments: {} });
        const payload = JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text) as { ok: boolean; result: { messages: Array<{ body: string }> } };
        expect(payload.ok).toBe(true);
        expect(payload.result.messages.map(message => message.body)).toContain('read through mcp');
      } finally {
        await client.close();
      }
    } finally {
      await daemon.stop();
    }
  });
});

describe('wake adapters, resend table and lease recovery', () => {
  test('each host records native, Herdr fallback or unavailable with a reason, and fixture argv matches the A0 matrix', () => {
    expect(resolveWakeRoute('codex', { sessionId: 'thread-1' })).toMatchObject({
      mode: 'native',
      argv: ['codex', 'queue', '--thread', 'thread-1', '--message', MAILBOX_WAKE_MESSAGE],
    });
    expect(resolveWakeRoute('pi')).toMatchObject({ mode: 'native', transport: 'extension_send_message' });
    expect(buildNativeWakePlan('claude', 'claude-session')).toEqual({
      host: 'claude', transport: 'mcp_channel', serverArgv: ['rh', 'mail', 'mcp'],
    });
    expect(buildNativeWakePlan('antigravity', 'conv-1')).toEqual({
      host: 'antigravity', transport: 'command',
      argv: ['agy', '--server', '--conversation', 'conv-1', '-i', '[rh-wake]'],
    });
    expect(resolveWakeRoute('claude', { herdrAddress: 't3' })).toMatchObject({
      mode: 'herdr_fallback',
      reason: 'native_wake_open',
      argv: ['hc', 'send', '--', 't3', MAILBOX_WAKE_MESSAGE],
    });
    expect(resolveWakeRoute('antigravity', { herdrAddress: 't4' })).toMatchObject({
      mode: 'herdr_fallback',
      reason: 'native_wake_open',
      argv: ['hc', 'send', '--', 't4', MAILBOX_WAKE_MESSAGE],
    });
    for (const host of ['claude', 'codex', 'antigravity'] as const) {
      expect(resolveWakeRoute(host)).toMatchObject({ mode: 'unavailable', reason: 'wake_mode_unavailable' });
    }
    expect(resolveWakeRoute('pi')).toMatchObject({ mode: 'native', transport: 'extension_send_message' });
    expect(resolveWakeRoute('codex', { sessionId: 'thread-1' })).not.toHaveProperty('reason');

    const calls: string[][] = [];
    const fixture = runWakeAdapter(resolveWakeRoute('antigravity', { herdrAddress: 't4' }), {
      spawn: argv => { calls.push([...argv]); return { status: 0 }; },
    });
    expect(fixture).toMatchObject({ mode: 'herdr_fallback', outcome: 'submitted' });
    expect(calls).toEqual([['hc', 'send', '--', 't4', '[rh-wake]']]);
    expect(runWakeAdapter(resolveWakeRoute('claude'), { spawn: () => ({ status: 0 }) })).toEqual({
      mode: 'unavailable', outcome: 'unavailable', reason: 'wake_mode_unavailable',
    });
  });

  test('resend follows run state and lease recovery keeps unknown submission blocked', () => {
    expect(wakeResendAction('submit_failed')).toBe('retry');
    expect(wakeResendAction('running')).toBe('no_new_wake');
    expect(wakeResendAction('outcome_unknown')).toBe('check_session_and_turn');
    expect(wakeResendAction('acknowledged')).toBe('stop_redelivery');

    expect(decideLeaseRecovery({ submission: 'not_submitted', turn: 'not_started' })).toEqual({
      action: 'resume_submission', keepLease: true, reason: 'wake_not_submitted',
    });
    expect(decideLeaseRecovery({
      submission: 'unknown', turn: 'unknown', acknowledged: true, timedOut: true, sessionChanged: true,
    })).toEqual({ action: 'keep_lease', keepLease: true, reason: 'submission_unknown' });
    expect(decideLeaseRecovery({ submission: 'submitted', turn: 'running' })).toEqual({
      action: 'keep_lease', keepLease: true, reason: 'running',
    });
    expect(decideLeaseRecovery({ submission: 'submitted', turn: 'ended' })).toEqual({
      action: 'release_lease', keepLease: false, reason: 'turn_end_confirmed',
    });
  });
});

describe('inbox hook injection and Pi native wake', () => {
  test('the inbox route injects one line per new message with a cursor and does not repeat it', async () => {
    const home = makeHome();
    const env = baseEnv(home);
    const daemon = await startDaemon(env);
    try {
      const orchestrator = register(env, 'orchestrator', 'orch-session', 'repo-1', 'orchestrator');
      const worker = register(env, 'worker', 'worker-session');
      const cursorTmp = join(home, 'tmp');
      mkdirSync(cursorTmp, { recursive: true });
      const hookEnv = { ...env, TMPDIR: cursorTmp, [SEAT_MAILBOX_KEY_ENV]: worker.key };
      const send = (id: string, body: string) => expect(mailboxClientRequest(env, orchestrator.key, {
        op: 'send', message_id: id, recipient: { repository_id: 'repo-1', thread_id: 'issue:4352', role: 'worker' },
        purpose: 'coordinate', body,
      }).ok).toBe(true);
      send('m-a', 'first body');
      send('m-b', 'second body');
      const context = {
        event: 'UserPromptSubmit' as const, repoRoot: home, payload: {}, identity: { host: 'codex' as const, sessionId: 'worker-session', runId: null, turnId: null },
        env: hookEnv, now: new Date(), collector: {} as never,
      };
      const first = runMailboxInbox(context);
      expect(first.exitCode).toBe(0);
      expect(first.additionalContext).toContain('2 new messages');
      expect(first.additionalContext).toContain('m-a');
      expect(first.additionalContext).toContain('m-b');
      expect(first.additionalContext).not.toContain('first body');
      const second = runMailboxInbox(context);
      expect(second.additionalContext).toBeUndefined();
      send('m-c', 'third body');
      const third = runMailboxInbox(context);
      expect(third.additionalContext).toContain('1 new messages');
      expect(third.additionalContext).toContain('m-c');
    } finally {
      await daemon.stop();
    }
  });

  test('Pi extension sends one wake with triggerTurn and followUp when queued mail appears', async () => {
    const home = makeHome();
    const env = baseEnv(home);
    const daemon = await startDaemon(env);
    const previous = { ...process.env };
    try {
      const orchestrator = register(env, 'orchestrator', 'orch-session', 'repo-1', 'orchestrator');
      const worker = register(env, 'worker', 'worker-session');
      process.env.REPO_HARNESS_HOME = env.REPO_HARNESS_HOME!;
      process.env[SEAT_MAILBOX_KEY_ENV] = worker.key;
      const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
      const sends: Array<{ message: unknown; options: unknown }> = [];
      const pi = {
        on(name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) { handlers.set(name, handler); },
        sendMessage(message: unknown, options: unknown) { sends.push({ message, options }); },
      } as never;
      registerPiHooks(pi, { mailboxPollMs: 10, probe: async () => ({ state: 'unavailable', code: 'PI_HOST_PATH_RESOLVER_UNAVAILABLE' }) });
      const ctx = {
        cwd: home,
        sessionManager: { getSessionId: () => 'pi-session', getSessionFile: () => null },
      };
      await handlers.get('session_start')!({ reason: 'startup' }, ctx);
      expect(mailboxClientRequest(env, orchestrator.key, {
        op: 'send', message_id: 'm-pi', recipient: { repository_id: 'repo-1', thread_id: 'issue:4352', role: 'worker' },
        purpose: 'coordinate', body: 'wake up',
      }).ok).toBe(true);
      const deadline = Date.now() + 2_000;
      while (sends.length === 0 && Date.now() < deadline) await Bun.sleep(20);
      expect(sends).toEqual([{
        message: { customType: 'repo-harness', content: '[rh-wake]', display: false },
        options: { triggerTurn: true, deliverAs: 'followUp' },
      }]);
      await Bun.sleep(60);
      expect(sends).toHaveLength(1);
      await handlers.get('session_shutdown')!({}, ctx);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
      for (const [key, value] of Object.entries(previous)) process.env[key] = value;
      await daemon.stop();
    }
  });
});

describe('seat sandbox mailbox reach', () => {
  test('the seat sandbox allowlist discovers the live mailbox socket path', async () => {
    const home = makeHome();
    const env = baseEnv(home);
    mkdirSync(join(home, '.repo-harness', 'mailbox'), { recursive: true });
    const socketPath = mailboxServicePaths(env).socketPath;
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, () => resolve());
      });
      expect(discoverMailboxSocketPath(env)).toBe(join(realpathSync(join(home, '.repo-harness', 'mailbox')), 'm.sock'));
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
