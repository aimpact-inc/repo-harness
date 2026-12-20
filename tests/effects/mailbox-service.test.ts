import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { ORCHESTRATOR_THREAD_ID } from '../../src/core/board/mailbox';
import { mailboxServicePaths } from '../../src/effects/board/mailbox-paths';
import { mailboxClientRequest } from '../../src/effects/board/mailbox-client';

const ROOT = resolve(import.meta.dir, '../..');
const DAEMON_SCRIPT = join(ROOT, 'src/effects/board/mailbox-daemon.ts');

interface WireResponse {
  readonly ok: boolean;
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: string;
}

interface Registered {
  readonly assignment: {
    readonly repository_id: string;
    readonly thread_id: string;
    readonly role: 'worker' | 'orchestrator' | 'gatekeeper';
    readonly assignment_id: string;
    readonly session_id: string;
  };
  readonly key: string;
}

interface MessageRecord {
  readonly seq: number;
  readonly message_id: string;
  readonly sender_assignment_id: string;
  readonly sender_session_id: string;
  readonly recipient: {
    readonly repository_id: string;
    readonly thread_id: string;
    readonly role: string;
    readonly assignment_id: string;
  };
  readonly recipient_session_id: string;
  readonly purpose: string;
  readonly body: string;
  readonly state: string;
  readonly created_at: string;
}

interface WakeRecord {
  readonly wake_id: string;
  readonly message_id: string;
  readonly seat: Registered['assignment'];
  readonly state: string;
  readonly created_at: string;
}

interface ActionRecord {
  readonly action_id: string;
  readonly state: string;
}

interface SlotRecord {
  readonly repository_id: string;
  readonly thread_id: string;
  readonly role: string;
  readonly assignment_id: string;
  readonly session_id: string;
  readonly wake_id: string;
}

interface DeliverySnapshot {
  readonly wakes: readonly WakeRecord[];
  readonly actions: readonly ActionRecord[];
  readonly slots: readonly SlotRecord[];
}

interface MessageList {
  readonly messages: readonly MessageRecord[];
  readonly cursor: number;
}

function daemonEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.REPO_HARNESS_HOME;
  return env;
}

class MailboxDaemon {
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly argv = [DAEMON_SCRIPT];
  output = '';
  private child: ChildProcess | null = null;

  constructor(home: string) {
    this.home = home;
    this.env = daemonEnv(home);
  }

  get paths() {
    return mailboxServicePaths(this.env);
  }

  supervisorKey(): string {
    return readFileSync(this.paths.supervisorKeyPath, 'utf8').trim();
  }

  async start(): Promise<void> {
    if (this.child !== null && this.child.exitCode === null) return;
    const child = spawn(process.execPath, this.argv, { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { this.output += chunk; });
    child.stderr?.on('data', (chunk: string) => { this.output += chunk; });

    const socketPath = this.paths.socketPath;
    const deadline = Date.now() + 5_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`mailbox daemon exited with ${child.exitCode}: ${this.output}`);
      if (existsSync(socketPath) && existsSync(this.paths.supervisorKeyPath)
        && (statSync(socketPath).mode & 0o777) === 0o600) {
        try {
          const socket = createConnection(socketPath);
          await once(socket, 'connect');
          socket.destroy();
          return;
        } catch {
          // The daemon is still starting.
        }
      }
      if (Date.now() > deadline) throw new Error(`mailbox daemon not ready: ${this.output}`);
      await Bun.sleep(20);
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (child === null || child.exitCode !== null) return;
    await new Promise<void>((done) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
      child.once('close', () => {
        clearTimeout(timer);
        done();
      });
      child.kill('SIGTERM');
    });
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }
}

const activeDaemons: MailboxDaemon[] = [];

function makeDaemon(): MailboxDaemon {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-mailbox-')));
  const daemon = new MailboxDaemon(home);
  activeDaemons.push(daemon);
  return daemon;
}

afterEach(async () => {
  for (const daemon of activeDaemons.splice(0)) {
    await daemon.stop();
    rmSync(daemon.home, { recursive: true, force: true });
  }
});

async function openConnection(socketPath: string) {
  const socket = createConnection(socketPath);
  await once(socket, 'connect');
  const reader = createInterface({ input: socket, crlfDelay: Infinity });
  const lines = reader[Symbol.asyncIterator]();
  return {
    socket,
    lines,
    close() {
      reader.close();
      socket.destroy();
    },
  };
}

async function readResponse(lines: AsyncIterator<string>): Promise<WireResponse> {
  const next = await lines.next();
  if (next.done) throw new Error('mailbox socket closed');
  return JSON.parse(next.value) as WireResponse;
}

async function rpc(socketPath: string, key: string | undefined, request: Record<string, unknown>): Promise<WireResponse> {
  const connection = await openConnection(socketPath);
  try {
    const authenticate = key === undefined ? { op: 'authenticate' } : { op: 'authenticate', key };
    connection.socket.write(`${JSON.stringify(authenticate)}\n`);
    const auth = await readResponse(connection.lines);
    if (!auth.ok) return auth;
    connection.socket.write(`${JSON.stringify({ id: 1, ...request })}\n`);
    return await readResponse(connection.lines);
  } finally {
    connection.close();
  }
}

async function rpcOk<T>(socketPath: string, key: string | undefined, request: Record<string, unknown>): Promise<T> {
  const response = await rpc(socketPath, key, request);
  expect(response.ok).toBe(true);
  return response.result as T;
}

async function register(
  socketPath: string,
  supervisorKey: string,
  input: { repository_id: string; thread_id: string; role: 'worker' | 'orchestrator' | 'gatekeeper'; session_id: string },
): Promise<Registered> {
  return rpcOk<Registered>(socketPath, supervisorKey, {
    op: 'register_assignment',
    repository_id: input.repository_id,
    thread_id: input.thread_id,
    role: input.role,
    session_id: input.session_id,
  });
}

async function runSecondDaemon(env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  const child: ChildProcess = spawn(process.execPath, [DAEMON_SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => { output += chunk; });
  child.stderr?.on('data', (chunk: string) => { output += chunk; });
  const code = await new Promise<number | null>((done, reject) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    child.once('error', reject);
    child.once('close', (exitCode) => {
      clearTimeout(timer);
      done(exitCode);
    });
  });
  return { code, output };
}

describe('mailbox Supervisor daemon', () => {
  test('the shared path function keeps socket and database private and outside the worktree', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const assertPrivate = () => {
      expect(statSync(paths.directory).mode & 0o777).toBe(0o700);
      for (const file of [paths.socketPath, paths.databasePath, paths.supervisorKeyPath]) {
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }
      expect(paths.directory === ROOT || paths.directory.startsWith(`${ROOT}${sep}`)).toBe(false);
      const relativeToWorktree = relative(ROOT, paths.directory);
      expect(relativeToWorktree.startsWith(`..${sep}`) || isAbsolute(relativeToWorktree)).toBe(true);
    };
    assertPrivate();
    await rpcOk(paths.socketPath, daemon.supervisorKey(), {
      op: 'register_assignment', repository_id: 'repo', thread_id: 'thread', role: 'worker', session_id: 'session',
    });
    await daemon.restart();
    assertPrivate();
    await rpcOk<DeliverySnapshot>(paths.socketPath, daemon.supervisorKey(), { op: 'read_delivery' });
  });

  test('a second daemon for the same home refuses and leaves the first serving', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const firstKey = daemon.supervisorKey();
    const second = await runSecondDaemon(daemon.env);
    expect(second.code).not.toBe(0);
    await rpcOk(paths.socketPath, firstKey, {
      op: 'register_assignment', repository_id: 'repo', thread_id: 'thread', role: 'worker', session_id: 'session',
    });
    await daemon.restart();
    await rpcOk<DeliverySnapshot>(paths.socketPath, daemon.supervisorKey(), { op: 'read_delivery' });
  });

  test('refuses missing and unknown keys and an access outside the assignment without exposing key text', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = daemon.supervisorKey();
    const orchestrator = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orchestrator-session',
    });
    const worker = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'thread', role: 'worker', session_id: 'worker-session',
    });
    await daemon.restart();
    const supervisorAfter = daemon.supervisorKey();

    const missing = await rpc(paths.socketPath, undefined, { op: 'read_delivery' });
    expect(missing).toEqual({ ok: false, error: 'mail_caller_unbound' });

    const unknownKey = `unknown-${randomUUID()}`;
    const unknown = await rpc(paths.socketPath, unknownKey, { op: 'read_delivery' });
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toBe('mail_caller_unbound');
    expect(JSON.stringify(unknown)).not.toContain(unknownKey);

    const sent = await rpcOk<MessageRecord>(paths.socketPath, worker.key, {
      op: 'send',
      message_id: 'message-scope',
      recipient: { repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' },
      purpose: 'report',
      body: 'evidence',
    });
    expect(sent.recipient.assignment_id).toBe(orchestrator.assignment.assignment_id);

    const denied = await rpc(paths.socketPath, worker.key, { op: 'read', message_id: 'message-scope' });
    expect(denied.ok).toBe(false);
    expect(denied.error).toBe('mail_scope_denied');

    const read = await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, { op: 'read', message_id: 'message-scope' });
    expect(read.message_id).toBe('message-scope');

    const dbBytes = readFileSync(paths.databasePath);
    for (const key of [orchestrator.key, worker.key, supervisor, supervisorAfter]) {
      expect(dbBytes.includes(Buffer.from(key))).toBe(false);
    }
    await daemon.stop();
    expect(daemon.argv.join(' ')).not.toContain(worker.key);
    expect(daemon.argv.join(' ')).not.toContain(unknownKey);
    for (const key of [orchestrator.key, worker.key, supervisor, supervisorAfter, unknownKey]) {
      expect(daemon.output).not.toContain(key);
    }
  });

  test('a new assignment for the same seat revokes the old key and pins new mail to the new assignment', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = daemon.supervisorKey();
    const orchestrator = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orchestrator-session',
    });
    const oldWorker = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'thread', role: 'worker', session_id: 'old-worker-session',
    });
    await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, {
      op: 'send',
      message_id: 'message-old',
      recipient: { repository_id: 'repo', thread_id: 'thread', role: 'worker' },
      purpose: 'coordinate',
      body: 'old work',
    });
    await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, {
      op: 'send',
      message_id: 'message-old-acked',
      recipient: { repository_id: 'repo', thread_id: 'thread', role: 'worker' },
      purpose: 'coordinate',
      body: 'acknowledged old work',
    });
    await rpcOk<MessageRecord>(paths.socketPath, oldWorker.key, { op: 'acknowledge', message_id: 'message-old-acked' });
    await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, {
      op: 'send',
      message_id: 'message-old-late',
      recipient: { repository_id: 'repo', thread_id: 'thread', role: 'worker' },
      purpose: 'coordinate',
      body: 'later old work',
    });
    await rpcOk<WakeRecord>(paths.socketPath, supervisor, {
      op: 'record_wake', wake_id: 'wake-old-held', message_id: 'message-old',
    });
    const oldSlot = await rpcOk<SlotRecord>(paths.socketPath, supervisor, {
      op: 'acquire_slot', wake_id: 'wake-old-held',
    });
    await rpcOk<WakeRecord>(paths.socketPath, supervisor, {
      op: 'transition_wake', wake_id: 'wake-old-held', state: 'sent',
    });
    await rpcOk<WakeRecord>(paths.socketPath, supervisor, {
      op: 'record_wake', wake_id: 'wake-old-late', message_id: 'message-old-late',
    });
    const newWorker = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'thread', role: 'worker', session_id: 'new-worker-session',
    });
    expect(newWorker.assignment.assignment_id).not.toBe(oldWorker.assignment.assignment_id);
    expect(await rpcOk<{ exists: boolean; state: string | null }>(paths.socketPath, supervisor, {
      op: 'inspect_message', message_id: 'message-old-late',
    })).toEqual({ exists: true, state: 'superseded' });
    expect(await rpcOk<{ exists: boolean; state: string | null }>(paths.socketPath, supervisor, {
      op: 'inspect_message', message_id: 'message-old-acked',
    })).toEqual({ exists: true, state: 'acknowledged' });

    await daemon.restart();
    const supervisorAfter = daemon.supervisorKey();
    const staleAcquire = await rpc(paths.socketPath, supervisorAfter, {
      op: 'acquire_slot', wake_id: 'wake-old-late',
    });
    expect(staleAcquire.ok).toBe(false);
    expect(staleAcquire.error).toBe('mail_assignment_not_current');

    const newMessage = await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, {
      op: 'send',
      message_id: 'message-new',
      recipient: { repository_id: 'repo', thread_id: 'thread', role: 'worker' },
      purpose: 'coordinate',
      body: 'new work',
    });
    expect(newMessage.recipient).toEqual({
      repository_id: 'repo',
      thread_id: 'thread',
      role: 'worker',
      assignment_id: newWorker.assignment.assignment_id,
    });
    await rpcOk<WakeRecord>(paths.socketPath, supervisorAfter, {
      op: 'record_wake', wake_id: 'wake-new', message_id: 'message-new',
    });
    const newSlot = await rpcOk<SlotRecord>(paths.socketPath, supervisorAfter, {
      op: 'acquire_slot', wake_id: 'wake-new',
    });
    expect(newSlot.assignment_id).toBe(newWorker.assignment.assignment_id);
    expect(newSlot.assignment_id).not.toBe(oldSlot.assignment_id);
    await rpcOk<WakeRecord>(paths.socketPath, supervisorAfter, {
      op: 'transition_wake', wake_id: 'wake-new', state: 'sent',
    });
    const snapshot = await rpcOk<DeliverySnapshot>(paths.socketPath, supervisorAfter, { op: 'read_delivery' });
    const sortSlots = (slots: readonly SlotRecord[]) => [...slots].sort((a, b) => a.wake_id.localeCompare(b.wake_id));
    expect(sortSlots(snapshot.slots)).toEqual(sortSlots([oldSlot, newSlot]));

    const readNew = await rpcOk<MessageRecord>(paths.socketPath, newWorker.key, { op: 'read', message_id: 'message-new' });
    expect(readNew.message_id).toBe('message-new');

    const oldSession = await rpc(paths.socketPath, oldWorker.key, { op: 'read', message_id: 'message-new' });
    expect(oldSession.ok).toBe(false);
    expect(oldSession.error).toBe('mail_caller_unbound');
    expect(JSON.stringify(oldSession)).not.toContain(oldWorker.key);

    const oldMessage = await rpc(paths.socketPath, newWorker.key, { op: 'read', message_id: 'message-old' });
    expect(oldMessage.ok).toBe(false);
    expect(oldMessage.error).toBe('mail_scope_denied');

    const dbBytes = readFileSync(paths.databasePath);
    for (const key of [supervisor, supervisorAfter, orchestrator.key, oldWorker.key, newWorker.key]) {
      expect(dbBytes.includes(Buffer.from(key))).toBe(false);
    }
    await daemon.stop();
    const database = new Database(paths.databasePath, { readonly: true });
    try {
      const row = database.query<{ state: string }, [string]>('SELECT state FROM messages WHERE message_id = ?').get('message-old');
      expect(row?.state).toBe('superseded');
    } finally {
      database.close();
    }
    for (const key of [supervisor, supervisorAfter, orchestrator.key, oldWorker.key, newWorker.key]) {
      expect(daemon.output).not.toContain(key);
    }
  });

  test('send refuses an invalid message id and an invalid thread id', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = daemon.supervisorKey();
    const orchestrator = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orchestrator-session',
    });
    const worker = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'thread', role: 'worker', session_id: 'worker-session',
    });
    const invalidId = await rpc(paths.socketPath, orchestrator.key, {
      op: 'send', message_id: 'bad\nid', recipient: { repository_id: 'repo', thread_id: 'thread', role: 'worker' },
      purpose: 'coordinate', body: 'body',
    });
    expect(invalidId).toMatchObject({ ok: false, error: 'mail_message_id_invalid' });
    const tooLong = await rpc(paths.socketPath, orchestrator.key, {
      op: 'send', message_id: 'a'.repeat(129), recipient: { repository_id: 'repo', thread_id: 'thread', role: 'worker' },
      purpose: 'coordinate', body: 'body',
    });
    expect(tooLong).toMatchObject({ ok: false, error: 'mail_message_id_invalid' });
    const invalidThread = await rpc(paths.socketPath, orchestrator.key, {
      op: 'send', message_id: 'valid-id_1', recipient: { repository_id: 'repo', thread_id: 'bad\nthread', role: 'worker' },
      purpose: 'coordinate', body: 'body',
    });
    expect(invalidThread).toMatchObject({ ok: false, error: 'mail_thread_id_invalid' });
    const valid = await rpcOk<MessageRecord>(paths.socketPath, worker.key, {
      op: 'send', message_id: 'valid-id_1', recipient: { repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' },
      purpose: 'report', body: 'body',
    });
    expect(valid.message_id).toBe('valid-id_1');
  });

  test('list_inbox returns a bounded metadata page without bodies and the cursor of its last delivered row', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = daemon.supervisorKey();
    const orchestrator = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orchestrator-session',
    });
    const worker = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'thread', role: 'worker', session_id: 'worker-session',
    });
    for (const id of ['inbox-a', 'inbox-b', 'inbox-c']) {
      await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, {
        op: 'send', message_id: id, recipient: { repository_id: 'repo', thread_id: 'thread', role: 'worker' },
        purpose: 'coordinate', body: `body-${id}`,
      });
    }
    const first = await rpcOk<{ messages: Array<{ seq: number; message_id: string } & Record<string, unknown>>; cursor: number; has_more: boolean }>(
      paths.socketPath, worker.key, { op: 'list_inbox', cursor: 0, limit: 2 },
    );
    expect(first.messages.map(message => message.message_id)).toEqual(['inbox-a', 'inbox-b']);
    expect(first.messages.every(message => !('body' in message))).toBe(true);
    expect(first.has_more).toBe(true);
    expect(first.cursor).toBe(first.messages[1]!.seq);
    const second = await rpcOk<{ messages: Array<{ seq: number; message_id: string } & Record<string, unknown>>; cursor: number; has_more: boolean }>(
      paths.socketPath, worker.key, { op: 'list_inbox', cursor: first.cursor, limit: 2 },
    );
    expect(second.messages.map(message => message.message_id)).toEqual(['inbox-c']);
    expect(second.has_more).toBe(false);
    expect(second.cursor).toBe(second.messages[0]!.seq);
    expect(await rpc(paths.socketPath, worker.key, { op: 'list_inbox', limit: 0 })).toMatchObject({ ok: false, error: 'mail_request_invalid' });
  });

  test('mailbox client returns a CJK body of about 60 KB unchanged', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = daemon.supervisorKey();
    const orchestrator = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orchestrator-session',
    });
    const worker = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'thread', role: 'worker', session_id: 'worker-session',
    });
    const body = '测试'.repeat(11_000);
    await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, {
      op: 'send', message_id: 'cjk-body', recipient: { repository_id: 'repo', thread_id: 'thread', role: 'worker' },
      purpose: 'coordinate', body,
    });
    const response = mailboxClientRequest(daemon.env, worker.key, { op: 'read', message_id: 'cjk-body' });
    expect(response.ok).toBe(true);
    if (!response.ok) throw new Error('read failed');
    expect((response.result as MessageRecord).body).toBe(body);
  });

  test('a repeated message id returns the stored message and another body is refused', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = daemon.supervisorKey();
    const orchestrator = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orchestrator-session',
    });
    const worker = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'thread', role: 'worker', session_id: 'worker-session',
    });
    const gatekeeper = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'thread', role: 'gatekeeper', session_id: 'gatekeeper-session',
    });
    const request = {
      op: 'send',
      message_id: 'message-once',
      recipient: { repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' },
      purpose: 'report',
      body: 'same body',
    };
    const first = await rpcOk<MessageRecord>(paths.socketPath, worker.key, request);
    await rpcOk<MessageRecord>(paths.socketPath, worker.key, { ...request, message_id: 'message-second', body: 'second body' });
    await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, {
      op: 'send',
      message_id: 'message-gate',
      recipient: { repository_id: 'repo', thread_id: 'thread', role: 'gatekeeper' },
      purpose: 'coordinate',
      body: 'gate work',
    });
    await daemon.restart();
    const second = await rpcOk<MessageRecord>(paths.socketPath, worker.key, request);
    expect(second).toEqual(first);
    const conflict = await rpc(paths.socketPath, worker.key, { ...request, body: 'other body' });
    expect(conflict.ok).toBe(false);
    expect(conflict.error).toBe('mail_message_conflict');

    const listed = await rpcOk<MessageList>(paths.socketPath, orchestrator.key, { op: 'list_messages' });
    expect(listed.messages.map(message => message.message_id)).toEqual(['message-once', 'message-second']);
    expect(listed.messages[0]!.seq).toBeLessThan(listed.messages[1]!.seq);
    expect(listed.cursor).toBe(listed.messages[1]!.seq);
    const afterCursor = await rpcOk<MessageList>(paths.socketPath, orchestrator.key, {
      op: 'list_messages', cursor: listed.messages[0]!.seq,
    });
    expect(afterCursor.messages.map(message => message.message_id)).toEqual(['message-second']);
    const queued = await rpcOk<MessageList>(paths.socketPath, orchestrator.key, {
      op: 'list_messages', state: 'queued',
    });
    expect(queued.messages.map(message => message.message_id)).toEqual(['message-once', 'message-second']);
    const acknowledged = await rpcOk<MessageList>(paths.socketPath, orchestrator.key, {
      op: 'list_messages', state: 'acknowledged',
    });
    expect(acknowledged.messages).toEqual([]);
    const gateList = await rpcOk<MessageList>(paths.socketPath, gatekeeper.key, { op: 'list_messages' });
    expect(gateList.messages.map(message => message.message_id)).toEqual(['message-gate']);

    const read = await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, { op: 'read', message_id: 'message-once' });
    expect(read.body).toBe('same body');
  });

  test('mailbox state and an unreleased slot stay held across a restart until the turn end is confirmed', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = daemon.supervisorKey();
    const orchestrator = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orchestrator-session',
    });
    const worker = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'thread', role: 'worker', session_id: 'worker-session',
    });
    const gatekeeper = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'thread', role: 'gatekeeper', session_id: 'gatekeeper-session',
    });
    await rpcOk<MessageRecord>(paths.socketPath, worker.key, {
      op: 'send',
      message_id: 'message-state',
      recipient: { repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' },
      purpose: 'report',
      body: 'status',
    });
    await rpcOk<WakeRecord>(paths.socketPath, supervisor, {
      op: 'record_wake', wake_id: 'wake-sent', message_id: 'message-state',
    });
    const unslottedSent = await rpc(paths.socketPath, supervisor, {
      op: 'transition_wake', wake_id: 'wake-sent', state: 'sent',
    });
    expect(unslottedSent.ok).toBe(false);
    expect(unslottedSent.error).toBe('mail_slot_not_held');
    const orchestratorSlot = await rpcOk<SlotRecord>(paths.socketPath, supervisor, {
      op: 'acquire_slot', wake_id: 'wake-sent',
    });
    expect(orchestratorSlot.assignment_id).toBe(orchestrator.assignment.assignment_id);
    const sentWake = await rpcOk<WakeRecord>(paths.socketPath, supervisor, {
      op: 'transition_wake', wake_id: 'wake-sent', state: 'sent',
    });
    expect(sentWake.state).toBe('sent');

    await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, {
      op: 'send',
      message_id: 'message-gate',
      recipient: { repository_id: 'repo', thread_id: 'thread', role: 'gatekeeper' },
      purpose: 'coordinate',
      body: 'gate work',
    });
    await rpcOk<WakeRecord>(paths.socketPath, supervisor, {
      op: 'record_wake', wake_id: 'wake-gate', message_id: 'message-gate',
    });
    const heldGate = await rpcOk<WakeRecord>(paths.socketPath, supervisor, {
      op: 'transition_wake', wake_id: 'wake-gate', state: 'held',
    });
    expect(heldGate.state).toBe('held');
    const notPending = await rpc(paths.socketPath, supervisor, { op: 'acquire_slot', wake_id: 'wake-gate' });
    expect(notPending.ok).toBe(false);
    expect(notPending.error).toBe('mail_wake_not_pending');
    await rpcOk<WakeRecord>(paths.socketPath, supervisor, {
      op: 'transition_wake', wake_id: 'wake-gate', state: 'pending',
    });
    const gatekeeperSlot = await rpcOk<SlotRecord>(paths.socketPath, supervisor, {
      op: 'acquire_slot', wake_id: 'wake-gate',
    });
    expect(gatekeeperSlot.assignment_id).toBe(gatekeeper.assignment.assignment_id);
    expect(gatekeeperSlot.assignment_id).not.toBe(orchestratorSlot.assignment_id);
    await rpcOk<WakeRecord>(paths.socketPath, supervisor, {
      op: 'transition_wake', wake_id: 'wake-gate', state: 'sent',
    });

    const running = await rpcOk<ActionRecord>(paths.socketPath, supervisor, {
      op: 'action_event', action_id: 'action-1', event: 'start',
    });
    expect(running.state).toBe('running');
    const unknownAction = await rpcOk<ActionRecord>(paths.socketPath, supervisor, {
      op: 'action_event', action_id: 'action-1', event: 'unconfirmed',
    });
    expect(unknownAction.state).toBe('outcome_unknown');

    const acknowledged = await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, {
      op: 'acknowledge', message_id: 'message-state',
    });
    expect(acknowledged.state).toBe('acknowledged');
    const processed = await rpcOk<MessageRecord>(paths.socketPath, supervisor, {
      op: 'process_message', message_id: 'message-state',
    });
    expect(processed.state).toBe('processed');

    await daemon.restart();
    const supervisorAfter = daemon.supervisorKey();
    const read = await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, { op: 'read', message_id: 'message-state' });
    expect(read.state).toBe('processed');
    const snapshot = await rpcOk<DeliverySnapshot>(paths.socketPath, supervisorAfter, { op: 'read_delivery' });
    expect(snapshot.wakes.map(item => ({ wake_id: item.wake_id, state: item.state })).sort((a, b) => a.wake_id.localeCompare(b.wake_id))).toEqual([
      { wake_id: 'wake-gate', state: 'sent' },
      { wake_id: 'wake-sent', state: 'sent' },
    ]);
    expect(snapshot.actions).toEqual([{ action_id: 'action-1', state: 'outcome_unknown' }]);
    const sortSlots = (slots: readonly SlotRecord[]) => [...slots].sort((a, b) => a.wake_id.localeCompare(b.wake_id));
    expect(sortSlots(snapshot.slots)).toEqual(sortSlots([orchestratorSlot, gatekeeperSlot]));

    await rpcOk<MessageRecord>(paths.socketPath, worker.key, {
      op: 'send',
      message_id: 'message-next',
      recipient: { repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' },
      purpose: 'report',
      body: 'next status',
    });
    await rpcOk<WakeRecord>(paths.socketPath, supervisorAfter, {
      op: 'record_wake', wake_id: 'wake-next', message_id: 'message-next',
    });
    const busy = await rpc(paths.socketPath, supervisorAfter, { op: 'acquire_slot', wake_id: 'wake-next' });
    expect(busy.ok).toBe(false);
    expect(busy.error).toBe('mail_slot_busy');

    const wrongEnd = await rpc(paths.socketPath, supervisorAfter, {
      op: 'release_slot',
      wake_id: 'wake-sent',
      assignment_id: orchestrator.assignment.assignment_id,
      session_id: 'other-session',
    });
    expect(wrongEnd.ok).toBe(false);
    expect(wrongEnd.error).toBe('mail_slot_release_unconfirmed');
    const stillHeld = await rpcOk<DeliverySnapshot>(paths.socketPath, supervisorAfter, { op: 'read_delivery' });
    expect(sortSlots(stillHeld.slots)).toEqual(sortSlots([orchestratorSlot, gatekeeperSlot]));

    const released = await rpcOk<{ released: boolean }>(paths.socketPath, supervisorAfter, {
      op: 'release_slot',
      wake_id: 'wake-sent',
      assignment_id: orchestrator.assignment.assignment_id,
      session_id: orchestrator.assignment.session_id,
    });
    expect(released).toEqual({ released: true });
    const afterRelease = await rpcOk<DeliverySnapshot>(paths.socketPath, supervisorAfter, { op: 'read_delivery' });
    expect(afterRelease.slots).toEqual([gatekeeperSlot]);
    const reacquired = await rpcOk<SlotRecord>(paths.socketPath, supervisorAfter, { op: 'acquire_slot', wake_id: 'wake-next' });
    expect(reacquired.wake_id).toBe('wake-next');
    expect(reacquired.assignment_id).toBe(orchestrator.assignment.assignment_id);
  });

  test('supersede_message voids queued and acknowledged mail, keeps processed final, and is idempotent', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = daemon.supervisorKey();
    const orchestrator = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orchestrator-session',
    });
    const worker = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'issue:45', role: 'worker', session_id: 'worker-session',
    });
    const send = (messageId: string) => rpcOk<MessageRecord>(paths.socketPath, worker.key, {
      op: 'send', message_id: messageId, recipient: { repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' },
      purpose: 'report', body: `body ${messageId}`,
    });
    await send('message-queued');
    const supersededQueued = await rpcOk<MessageRecord>(paths.socketPath, worker.key, {
      op: 'supersede_message', message_id: 'message-queued',
    });
    expect(supersededQueued.state).toBe('superseded');
    const repeated = await rpcOk<MessageRecord>(paths.socketPath, worker.key, {
      op: 'supersede_message', message_id: 'message-queued',
    });
    expect(repeated).toEqual(supersededQueued);

    await send('message-acked');
    await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, { op: 'acknowledge', message_id: 'message-acked' });
    const supersededAcked = await rpcOk<MessageRecord>(paths.socketPath, worker.key, {
      op: 'supersede_message', message_id: 'message-acked',
    });
    expect(supersededAcked.state).toBe('superseded');

    await send('message-processed');
    await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, { op: 'acknowledge', message_id: 'message-processed' });
    await rpcOk<MessageRecord>(paths.socketPath, supervisor, { op: 'process_message', message_id: 'message-processed' });
    const refused = await rpc(paths.socketPath, worker.key, { op: 'supersede_message', message_id: 'message-processed' });
    expect(refused.ok).toBe(false);
    expect(refused.error).toBe('mail_state_transition_refused');

    await send('message-supervisor');
    const supervisorVoid = await rpcOk<MessageRecord>(paths.socketPath, supervisor, {
      op: 'supersede_message', message_id: 'message-supervisor',
    });
    expect(supervisorVoid.state).toBe('superseded');
  });

  test('inspect_message reports only existence and state, and returns absent for an unknown id', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = daemon.supervisorKey();
    const orchestrator = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orchestrator-session',
    });
    const worker = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'issue:45', role: 'worker', session_id: 'worker-session',
    });
    const missing = await rpcOk<{ exists: boolean; state: string | null }>(paths.socketPath, worker.key, {
      op: 'inspect_message', message_id: 'message-missing',
    });
    expect(missing).toEqual({ exists: false, state: null });
    await rpcOk<MessageRecord>(paths.socketPath, worker.key, {
      op: 'send', message_id: 'message-inspect', recipient: { repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' },
      purpose: 'report', body: 'secret body',
    });
    const inspected = await rpcOk<Record<string, unknown>>(paths.socketPath, worker.key, {
      op: 'inspect_message', message_id: 'message-inspect',
    });
    expect(inspected).toEqual({ exists: true, state: 'queued' });
    expect(Object.keys(inspected).sort()).toEqual(['exists', 'state']);
    await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, { op: 'acknowledge', message_id: 'message-inspect' });
    const inspectedAcked = await rpcOk<{ exists: boolean; state: string | null }>(paths.socketPath, supervisor, {
      op: 'inspect_message', message_id: 'message-inspect',
    });
    expect(inspectedAcked).toEqual({ exists: true, state: 'acknowledged' });
  });

  test('another caller cannot supersede or inspect a message sent by a different seat', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = daemon.supervisorKey();
    const orchestrator = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orchestrator-session',
    });
    const worker = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'issue:45', role: 'worker', session_id: 'worker-session',
    });
    await rpcOk<MessageRecord>(paths.socketPath, worker.key, {
      op: 'send', message_id: 'message-private', recipient: { repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' },
      purpose: 'report', body: 'worker body',
    });
    const inspect = await rpc(paths.socketPath, orchestrator.key, { op: 'inspect_message', message_id: 'message-private' });
    expect(inspect.ok).toBe(false);
    expect(inspect.error).toBe('mail_scope_denied');
    const supersede = await rpc(paths.socketPath, orchestrator.key, { op: 'supersede_message', message_id: 'message-private' });
    expect(supersede.ok).toBe(false);
    expect(supersede.error).toBe('mail_scope_denied');
    const stillQueued = await rpcOk<{ exists: boolean; state: string | null }>(paths.socketPath, worker.key, {
      op: 'inspect_message', message_id: 'message-private',
    });
    expect(stillQueued).toEqual({ exists: true, state: 'queued' });
  });
  test('refuses orchestrator addressing outside its fixed thread and other roles on that thread', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = daemon.supervisorKey();
    const orchestrator = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orchestrator-session',
    });
    const worker = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'issue:45', role: 'worker', session_id: 'worker-session',
    });
    const badOrchestratorRegister = await rpc(paths.socketPath, supervisor, {
      op: 'register_assignment', repository_id: 'repo', thread_id: 'issue:45', role: 'orchestrator', session_id: 'session',
    });
    expect(badOrchestratorRegister).toMatchObject({ ok: false, error: 'mail_request_invalid' });
    const badWorkerRegister = await rpc(paths.socketPath, supervisor, {
      op: 'register_assignment', repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'worker', session_id: 'session',
    });
    expect(badWorkerRegister).toMatchObject({ ok: false, error: 'mail_request_invalid' });
    const badOrchestratorRecipient = await rpc(paths.socketPath, worker.key, {
      op: 'send', message_id: 'message-bad-orchestrator-thread',
      recipient: { repository_id: 'repo', thread_id: 'issue:45', role: 'orchestrator' },
      purpose: 'report', body: 'bad recipient thread',
    });
    expect(badOrchestratorRecipient).toMatchObject({ ok: false, error: 'mail_request_invalid' });
    const badOtherRoleRecipient = await rpc(paths.socketPath, orchestrator.key, {
      op: 'send', message_id: 'message-bad-role-thread',
      recipient: { repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'worker' },
      purpose: 'coordinate', body: 'bad recipient role thread',
    });
    expect(badOtherRoleRecipient).toMatchObject({ ok: false, error: 'mail_request_invalid' });
  });
});
