import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { bbsContext, bbsHome, bbsMatch, createBbsJournal } from '../../src/core/board/bbs';
import { launchMailboxAddress, seatLabels } from '../../src/cli/commands/seats-labels';
import { ORCHESTRATOR_THREAD_ID } from '../../src/core/board/mailbox';
import { ShadowAdvisoryError } from '../../src/core/board/shadow-advisory-config';
import { SEAT_MAILBOX_KEY_ENV } from '../../src/core/board/seats-dispatch/seat-reset';
import { openBbsCache } from '../../src/effects/board/bbs-cache';
import { createConversationReader } from '../../src/effects/board/mailbox-conversation';
import { mailboxServicePaths } from '../../src/effects/board/mailbox-paths';
import { mailboxClientRequest, mailboxClientRequestAsync } from '../../src/effects/board/mailbox-client';
import { MailboxServiceError, startMailboxService, type MailboxBbsPort, type MailboxBbsScope, type MailboxServiceOptions, type StartedMailboxService } from '../../src/effects/board/mailbox-service';
import { MAILBOX_BUSY_TIMEOUT_MS, MAILBOX_SCHEMA_VERSION, MailboxStore } from '../../src/effects/board/mailbox-store';
import { runCodexReadonlyExec } from '../../src/effects/board/seats-catalog';
import { runShadowAdvisoryObserver } from '../../src/effects/board/shadow-advisory-observer';
import { readShadowAdvisoryConfig, writeShadowAdvisoryConfig } from '../../src/effects/board/shadow-advisory-store';
import { captureConsistentWorktreeSnapshot } from '../../src/effects/board/worktree-snapshot';
import { gitExecFileSync } from '../../src/effects/git/runner';
import { registerRepoHarnessRepo, repoHarnessRepoIdFor, setRepoHarnessPanePrefix } from '../../src/effects/repo-registry';

const ROOT = resolve(import.meta.dir, '../..');
const DAEMON_SCRIPT = join(ROOT, 'src/effects/board/mailbox-daemon.ts');
const SUPERVISOR_ARGV: readonly string[] = [join(ROOT, 'src/cli/index.ts'), 'board', 'supervisor'];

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

type RecipientMessage = MessageRecord & {
  readonly sender_role: Registered['assignment']['role'] | null;
  readonly sender_thread_id: string | null;
};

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
  readonly messages: readonly RecipientMessage[];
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
  readonly argv: string[];
  output = '';
  private child: ChildProcess | null = null;

  constructor(home: string, argv: readonly string[]) {
    this.home = home;
    this.argv = [...argv];
    this.env = daemonEnv(home);
  }

  get paths() {
    return mailboxServicePaths(this.env);
  }

  supervisorKey(): string {
    return readFileSync(this.paths.supervisorKeyPath, 'utf8').trim();
  }

  pid(): number | null {
    return this.child?.pid ?? null;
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

  async waitForExit(): Promise<void> {
    const child = this.child;
    if (child === null || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((done) => {
      const timer = setTimeout(done, 3_000);
      child.once('close', () => { clearTimeout(timer); done(); });
    });
  }

  async stop(): Promise<number | null> {
    const child = this.child;
    this.child = null;
    if (child === null || child.exitCode !== null || child.signalCode !== null) return child?.exitCode ?? null;
    return await new Promise<number | null>((done) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
      child.once('close', (code) => {
        clearTimeout(timer);
        done(code);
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

function makeDaemon(argv: readonly string[] = [DAEMON_SCRIPT]): MailboxDaemon {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-mailbox-')));
  const daemon = new MailboxDaemon(home, argv);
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

async function runSecondDaemon(env: NodeJS.ProcessEnv, argv: readonly string[] = [DAEMON_SCRIPT]): Promise<{ code: number | null; output: string }> {
  const child: ChildProcess = spawn(process.execPath, argv, { env, stdio: ['ignore', 'pipe', 'pipe'] });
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

  test('rh board supervisor owns the home alone, refuses a second one, and stops cleanly', async () => {
    const daemon = makeDaemon(SUPERVISOR_ARGV);
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const firstKey = daemon.supervisorKey();
    const override = await runSecondDaemon(daemon.env, [...SUPERVISOR_ARGV, '--wake-options', '{}']);
    expect(override).toEqual({ code: 1, output: "error: unknown option '--wake-options'\n" });
    const second = await runSecondDaemon(daemon.env, SUPERVISOR_ARGV);
    expect(second).toEqual({ code: 1, output: 'mailbox_daemon_running\n' });
    await rpcOk(paths.socketPath, firstKey, {
      op: 'register_assignment', repository_id: 'repo', thread_id: 'thread', role: 'worker', session_id: 'session',
    });
    expect(await daemon.stop()).toBe(0);
    expect(existsSync(paths.socketPath)).toBe(false);
    await daemon.start();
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

    const read = await rpcOk<RecipientMessage>(paths.socketPath, orchestrator.key, { op: 'read', message_id: 'message-scope' });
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

    const readNew = await rpcOk<RecipientMessage>(paths.socketPath, newWorker.key, { op: 'read', message_id: 'message-new' });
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

  test('a report keeps its authenticated sender across redispatch in all recipient views', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const { socketPath } = daemon.paths;
    const supervisor = daemon.supervisorKey();
    const recipient = { repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' } as const;
    const orchestrator = await register(socketPath, supervisor, { ...recipient, session_id: 'recipient-session' });
    const seat = { repository_id: 'repo', thread_id: 'issue:45:docs', role: 'worker' } as const;
    const original = await register(socketPath, supervisor, { ...seat, session_id: 'sender-session' });
    const message_id = 'report-original';
    const sent = await rpcOk<MessageRecord>(socketPath, original.key, {
      op: 'send', message_id, recipient, purpose: 'report', body: 'done',
      sender_assignment_id: 'supervisor', sender_role: 'orchestrator', sender_thread_id: 'issue:45:tests',
    });
    const replacement = await register(socketPath, supervisor, { ...seat, session_id: 'replacement-session' });
    expect(await rpc(socketPath, replacement.key, { op: 'inspect_message', message_id }))
      .toMatchObject({ ok: false, error: 'mail_scope_denied' });
    const metadata = {
      seq: sent.seq, message_id, created_at: sent.created_at, purpose: 'report', state: 'queued',
      recipient: { ...recipient, assignment_id: orchestrator.assignment.assignment_id },
      sender_assignment_id: original.assignment.assignment_id, sender_role: seat.role, sender_thread_id: seat.thread_id,
    };
    const read = {
      ...metadata, body: 'done',
      sender_session_id: original.assignment.session_id, recipient_session_id: orchestrator.assignment.session_id,
    };
    expect(await rpcOk(socketPath, orchestrator.key, { op: 'read', message_id })).toEqual(read);
    expect(await rpcOk(socketPath, orchestrator.key, { op: 'list_messages' }))
      .toEqual({ messages: [read], cursor: sent.seq });
    expect(await rpcOk(socketPath, orchestrator.key, { op: 'list_inbox' }))
      .toEqual({ messages: [metadata], cursor: sent.seq, has_more: false });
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

    const read = await rpcOk<RecipientMessage>(paths.socketPath, orchestrator.key, { op: 'read', message_id: 'message-once' });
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
    const read = await rpcOk<RecipientMessage>(paths.socketPath, orchestrator.key, { op: 'read', message_id: 'message-state' });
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

    await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, {
      op: 'send', message_id: 'message-ack-slot',
      recipient: { repository_id: 'repo', thread_id: 'thread', role: 'worker' },
      purpose: 'coordinate', body: 'ack after slot',
    });
    await rpcOk<WakeRecord>(paths.socketPath, supervisorAfter, {
      op: 'record_wake', wake_id: 'wake-ack-slot', message_id: 'message-ack-slot',
    });
    await rpcOk<SlotRecord>(paths.socketPath, supervisorAfter, { op: 'acquire_slot', wake_id: 'wake-ack-slot' });
    await rpcOk<MessageRecord>(paths.socketPath, worker.key, { op: 'acknowledge', message_id: 'message-ack-slot' });
    const refusedSentAfterAck = await rpc(paths.socketPath, supervisorAfter, {
      op: 'transition_wake', wake_id: 'wake-ack-slot', state: 'sent',
    });
    expect(refusedSentAfterAck).toMatchObject({ ok: false, error: 'mail_state_transition_refused' });
    const closedAfterAck = await rpcOk<WakeRecord>(paths.socketPath, supervisorAfter, {
      op: 'transition_wake', wake_id: 'wake-ack-slot', state: 'closed',
    });
    expect(closedAfterAck.state).toBe('closed');
    const afterClose = await rpcOk<DeliverySnapshot>(paths.socketPath, supervisorAfter, { op: 'read_delivery' });
    expect(afterClose.slots.some(slot => slot.assignment_id === worker.assignment.assignment_id)).toBe(false);

    await rpcOk<MessageRecord>(paths.socketPath, orchestrator.key, {
      op: 'send', message_id: 'message-ack-before',
      recipient: { repository_id: 'repo', thread_id: 'thread', role: 'worker' },
      purpose: 'coordinate', body: 'ack before wake',
    });
    await rpcOk<MessageRecord>(paths.socketPath, worker.key, { op: 'acknowledge', message_id: 'message-ack-before' });
    await rpcOk<WakeRecord>(paths.socketPath, supervisorAfter, {
      op: 'record_wake', wake_id: 'wake-ack-before', message_id: 'message-ack-before',
    });
    const refusedAcquireAfterAck = await rpc(paths.socketPath, supervisorAfter, {
      op: 'acquire_slot', wake_id: 'wake-ack-before',
    });
    expect(refusedAcquireAfterAck).toMatchObject({ ok: false, error: 'mail_state_transition_refused' });
    const refusedSentUnslotted = await rpc(paths.socketPath, supervisorAfter, {
      op: 'transition_wake', wake_id: 'wake-ack-before', state: 'sent',
    });
    expect(refusedSentUnslotted).toMatchObject({ ok: false, error: 'mail_state_transition_refused' });
    const closedBeforeWake = await rpcOk<WakeRecord>(paths.socketPath, supervisorAfter, {
      op: 'transition_wake', wake_id: 'wake-ack-before', state: 'closed',
    });
    expect(closedBeforeWake.state).toBe('closed');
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

interface WakeSnapshotRow {
  readonly wake_id: string;
  readonly message_id: string;
  readonly seq: number;
  readonly state: string;
  readonly mode: string;
  readonly reason: string | null;
  readonly submission: string;
  readonly attempts: number;
  readonly retry_at: number | null;
  readonly turn_base: number | null;
}

interface SlotSnapshotRow {
  readonly repository_id: string;
  readonly thread_id: string;
  readonly role: string;
  readonly assignment_id: string;
  readonly session_id: string;
  readonly wake_id: string;
}

interface MessageSnapshotRow {
  readonly message_id: string;
  readonly state: string;
}

function wakeSnapshot(daemon: MailboxDaemon): {
  readonly wakes: readonly WakeSnapshotRow[];
  readonly slots: readonly SlotSnapshotRow[];
  readonly messages: readonly MessageSnapshotRow[];
} {
  const database = new Database(daemon.paths.databasePath, { readonly: true });
  try {
    database.exec('PRAGMA busy_timeout = 2000;');
    return {
      wakes: database.query<WakeSnapshotRow, []>(
        'SELECT wake_id, message_id, seq, state, mode, reason, submission, attempts, retry_at, turn_base FROM wakes ORDER BY wake_id',
      ).all(),
      slots: database.query<SlotSnapshotRow, []>(
        'SELECT repository_id, thread_id, role, assignment_id, session_id, wake_id FROM execution_slots',
      ).all(),
      messages: database.query<MessageSnapshotRow, []>('SELECT message_id, state FROM messages ORDER BY message_id').all(),
    };
  } finally {
    database.close();
  }
}

async function waitForValue<T>(read: () => T | null | undefined | false, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== null && value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for mailbox state');
    await Bun.sleep(20);
  }
}

function readLogLines(path: string): readonly string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(line => line.length > 0);
}

interface WakeFakes {
  readonly bin: string;
  readonly hcLog: string;
  readonly hcConfig: string;
  readonly codexLog: string;
  readonly codexKillMarker: string;
}

function installWakeFakes(daemon: MailboxDaemon): WakeFakes {
  const bin = join(daemon.home, 'bin');
  mkdirSync(bin, { recursive: true });
  const hcLog = join(daemon.home, 'hc.log');
  const hcConfig = join(daemon.home, 'hc.json');
  const codexLog = join(daemon.home, 'codex.log');
  const codexKillMarker = join(daemon.home, 'codex-kill-once');
  const hc = join(bin, 'hc');
  writeFileSync(hc, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.FAKE_HC_LOG) fs.appendFileSync(process.env.FAKE_HC_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'events') {
  const parent = process.ppid;
  let seq = 0;
  const readState = () => {
    try {
      const cfg = JSON.parse(fs.readFileSync(process.env.FAKE_HC_CONFIG, 'utf8'));
      const t = cfg.terminal;
      return {
        address: t.address ?? 't1', state: t.state === 'exited' ? 'finished' : (t.state ?? 'live'), turn: t.turn ?? 0,
        labels: t.labels, status: t.status ?? { state: 'idle' }, foreground: t.foreground ?? null,
      };
    } catch { return null; }
  };
  const write = (value) => { try { process.stdout.write(JSON.stringify(value) + '\\n'); } catch { process.exit(0); } };
  let prev = readState();
  let current = prev ?? { address: 't1', state: 'live', turn: 0, labels: {}, status: null, foreground: null };
  write({ seq: seq++, terminals: prev ? [current] : [] });
  process.stdout.on('error', () => process.exit(0));
  setInterval(() => {
    if (process.ppid !== parent) process.exit(0);
    const next = readState();
    if (next === null || JSON.stringify(next) === JSON.stringify(prev)) return;
    prev = next;
    current = next;
    write({ jsonrpc: '2.0', method: 'event', params: {
      seq: seq++, terminal: current.address, type: 'turn',
      data: { state: current.status && current.status.state, turn: current.turn },
    } });
  }, 25);
} else {
  const cfg = JSON.parse(fs.readFileSync(process.env.FAKE_HC_CONFIG, 'utf8'));
  if (cfg.killOnGet && args[0] === 'get') { process.kill(process.ppid, 'SIGKILL'); process.exit(1); }
  if (args[0] === 'ls') {
    process.stdout.write(JSON.stringify({ terminals: cfg.terminals }) + '\\n');
    process.exit(0);
  }
  if (args[0] === 'get') {
    if (cfg.getErrorKind) {
      process.stderr.write(JSON.stringify({ error: { kind: cfg.getErrorKind, message: 'terminal not found' } }) + '\\n');
      process.exit(1);
    }
    if (cfg.getExit !== undefined) process.exit(cfg.getExit);
    if (cfg.getGate) {
      const parent = process.ppid;
      fs.writeFileSync(cfg.getGate + '.started', '');
      while (!fs.existsSync(cfg.getGate)) {
        if (process.ppid !== parent) process.exit(1);
        Bun.sleepSync(10);
      }
    }
    const t = cfg.terminals ? cfg.terminals.find(row => row.address === args.at(-1)) : cfg.terminal;
    process.stdout.write(JSON.stringify({
      name: t.name, cwd: t.cwd, pid: t.pid,
      address: t.address ?? 't1', state: t.state === 'exited' ? 'finished' : (t.state ?? 'live'), turn: t.turn ?? 0,
      labels: t.labels, status: t.status ?? { state: 'idle' }, foreground: t.foreground ?? null,
    }) + '\\n');
    process.exit(0);
  }
  if (args[0] === 'send') {
    if (cfg.sendExit !== undefined) process.exit(cfg.sendExit);
    process.stdout.write(JSON.stringify({ started: true, turn: cfg.sendTurn ?? 1 }) + '\\n');
    process.exit(0);
  }
  process.exit(2);
}
`, { mode: 0o755 });
  chmodSync(hc, 0o755);
  const codex = join(bin, 'codex');
  writeFileSync(codex, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(args) + '\\n');
const marker = process.env.FAKE_CODEX_KILL_ONCE;
if (marker && fs.existsSync(marker)) { fs.unlinkSync(marker); process.kill(process.ppid, 'SIGKILL'); process.exit(1); }
process.exit(0);
`, { mode: 0o755 });
  chmodSync(codex, 0o755);
  daemon.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
  daemon.env.FAKE_HC_LOG = hcLog;
  daemon.env.FAKE_HC_CONFIG = hcConfig;
  daemon.env.FAKE_CODEX_LOG = codexLog;
  daemon.env.FAKE_CODEX_KILL_ONCE = codexKillMarker;
  return { bin, hcLog, hcConfig, codexLog, codexKillMarker };
}

function configureWake(daemon: MailboxDaemon, options: Record<string, unknown>): void {
  daemon.argv.push('--wake-options', JSON.stringify(options));
}

function writeHcConfig(path: string, config: Record<string, unknown>): void {
  writeFileSync(path, JSON.stringify(config));
}

function workerTerminalLabels(repository = 'repo'): Record<string, string> {
  return {
    'repo-harness.repository': repository,
    'repo-harness.seat': 'worker-opus-high',
    'repo-harness.issue': '45',
  };
}

function terminalConfig(turn: number, state: string): Record<string, unknown> {
  return {
    address: 't1', state: 'live', turn,
    labels: workerTerminalLabels(), status: { state },
  };
}

function countHc(log: string, verb: string): number {
  return readLogLines(log).filter(line => (JSON.parse(line) as string[])[0] === verb).length;
}

async function sendWorker(paths: ReturnType<typeof mailboxServicePaths>, orchestratorKey: string, messageId: string): Promise<void> {
  const sent = await rpc(paths.socketPath, orchestratorKey, {
    op: 'send', message_id: messageId,
    recipient: { repository_id: 'repo', thread_id: 'issue:45', role: 'worker' },
    purpose: 'coordinate', body: messageId,
  });
  expect(sent.ok).toBe(true);
}

async function registerWakeSeats(
  daemon: MailboxDaemon,
  worker: Record<string, unknown>,
  messageId: string,
  threadId = 'issue:45',
): Promise<{ readonly paths: ReturnType<typeof mailboxServicePaths>; readonly worker: Registered; readonly orchestrator: Registered }> {
  const paths = mailboxServicePaths(daemon.env);
  const supervisor = daemon.supervisorKey();
  const registeredWorker = await rpcOk<Registered>(paths.socketPath, supervisor, {
    op: 'register_assignment', repository_id: 'repo', thread_id: threadId, role: 'worker', ...worker,
  });
  const orchestrator = await register(paths.socketPath, supervisor, {
    repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orch-session',
  });
  const sent = await rpc(paths.socketPath, orchestrator.key, {
    op: 'send', message_id: messageId,
    recipient: { repository_id: 'repo', thread_id: threadId, role: 'worker' },
    purpose: 'coordinate', body: 'wake this seat',
  });
  expect(sent.ok).toBe(true);
  return { paths, worker: registeredWorker, orchestrator };
}

async function claimPiDuringCheck(status: string) {
  const daemon = makeDaemon();
  const fakes = installWakeFakes(daemon);
  const getGate = join(daemon.home, 'resume-get');
  writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, status), getGate });
  configureWake(daemon, { mailDebounceMs: 30 });
  await daemon.start();
  const { paths, worker, orchestrator } = await registerWakeSeats(daemon, {
    session_id: 'pi-gap', host: 'pi', hc_address: 't1',
  }, 'pi-first');
  await waitForValue(() => existsSync(getGate + '.started'));
  const claim = () => rpcOk<{ wake_id: string } | null>(paths.socketPath, worker.key, { op: 'claim_wake' });
  const first = await claim();
  expect(first).not.toBeNull();
  const wake_id = first!.wake_id;
  const resume = async () => {
    // The dispatcher processes this other seat only after it has consumed the paused result.
    const recipient = { repository_id: 'repo', thread_id: 'issue:46', role: 'worker' };
    await rpcOk(paths.socketPath, daemon.supervisorKey(), { op: 'register_assignment', ...recipient, host: 'codex' });
    await rpcOk(paths.socketPath, orchestrator.key, {
      op: 'send', message_id: 'after-check', recipient, purpose: 'coordinate', body: 'check',
    });
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    writeFileSync(getGate, '');
    await waitForValue(() => wakeSnapshot(daemon).wakes.some(wake => wake.message_id === 'after-check'));
    return wakeSnapshot(daemon).wakes.find(wake => wake.wake_id === wake_id);
  };
  return { daemon, paths, worker, orchestrator, wake_id, claim, resume };
}

describe('mailbox Supervisor wake dispatcher', () => {
  test('wakes a Codex seat once per batch through codex queue and releases the lease only after the matching turn ends', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, {
      terminal: { address: 't1', state: 'live', turn: 0, labels: workerTerminalLabels(), status: { state: 'idle' } },
    });
    await daemon.start();
    const { paths, worker, orchestrator } = await registerWakeSeats(daemon, {
      session_id: 'codex-session-1', host: 'codex', native_session_id: 'codex-thread-1', hc_address: 't1',
    }, 'codex-batch-1');
    const sentWake = await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent'));
    const firstLog = readLogLines(fakes.codexLog);
    expect(firstLog).toHaveLength(1);
    expect(JSON.parse(firstLog[0]!)).toEqual(['queue', '--thread', 'codex-thread-1', '--message', '[rh-wake]']);
    const sentDelivery = wakeSnapshot(daemon);
    expect(sentDelivery.wakes).toHaveLength(1);
    expect(sentDelivery.wakes[0]).toMatchObject({
      wake_id: sentWake.wake_id, mode: 'native', reason: null, state: 'sent', submission: 'submitted',
    });
    expect(sentDelivery.slots).toHaveLength(1);
    expect(sentDelivery.slots[0]).toMatchObject({ wake_id: sentWake.wake_id, session_id: 'codex-session-1' });

    writeHcConfig(fakes.hcConfig, {
      terminal: { address: 't1', state: 'live', turn: 1, labels: workerTerminalLabels(), status: { state: 'working' } },
    });
    const secondSent = await rpc(paths.socketPath, orchestrator.key, {
      op: 'send', message_id: 'codex-batch-2',
      recipient: { repository_id: 'repo', thread_id: 'issue:45', role: 'worker' },
      purpose: 'coordinate', body: 'queued during the turn',
    });
    expect(secondSent.ok).toBe(true);
    await Bun.sleep(300);
    expect(readLogLines(fakes.codexLog)).toHaveLength(1);
    expect(wakeSnapshot(daemon).wakes).toHaveLength(1);

    for (const messageId of ['codex-batch-1', 'codex-batch-2']) {
      const acked = await rpc(paths.socketPath, worker.key, { op: 'acknowledge', message_id: messageId });
      expect(acked.ok).toBe(true);
    }
    await Bun.sleep(250);
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);

    writeHcConfig(fakes.hcConfig, {
      terminal: { address: 't1', state: 'live', turn: 1, labels: workerTerminalLabels(), status: { state: 'done' } },
    });
    await waitForValue(() => wakeSnapshot(daemon).slots.length === 0);
    expect(readLogLines(fakes.codexLog)).toHaveLength(1);
    expect(wakeSnapshot(daemon).wakes[0]).toMatchObject({
      wake_id: sentWake.wake_id, mode: 'native', reason: null, state: 'sent', submission: 'submitted',
    });
  });

  test('holds a busy Herdr fallback seat and sends only [rh-wake] after it is idle', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, {
      terminal: { address: 't1', state: 'live', turn: 0, labels: workerTerminalLabels(), status: { state: 'working' } },
    });
    await daemon.start();
    const { paths } = await registerWakeSeats(daemon, { session_id: 'claude-session-1', host: 'claude', hc_address: 't1' }, 'claude-busy');
    const held = await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'held'));
    expect(held).toMatchObject({ mode: 'herdr_fallback', reason: 'native_wake_open', submission: 'not_attempted' });
    const heldLog = readLogLines(fakes.hcLog).map(line => JSON.parse(line) as string[]);
    expect(heldLog.some(args => args[0] === 'send')).toBe(false);
    await Bun.sleep(250);
    expect(wakeSnapshot(daemon).wakes.filter(wake => wake.state === 'held')).toHaveLength(1);

    writeHcConfig(fakes.hcConfig, {
      terminal: {
        address: 't1', state: 'live', turn: 0,
        labels: { 'repo-harness.repository': 'repo', 'repo-harness.seat': 'orchestrator' },
        status: { state: 'idle' },
      },
    });
    await Bun.sleep(250);
    expect(wakeSnapshot(daemon).wakes[0]?.state).toBe('held');
    expect(readLogLines(fakes.hcLog).some(line => (JSON.parse(line) as string[])[0] === 'send')).toBe(false);

    writeHcConfig(fakes.hcConfig, {
      terminal: { address: 't1', state: 'live', turn: 0, labels: workerTerminalLabels(), status: { state: 'idle' } },
    });
    const sent = await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent'));
    expect(sent).toMatchObject({ mode: 'herdr_fallback', reason: 'native_wake_open', submission: 'submitted' });
    const delivery = await rpcOk<{ readonly wakes: readonly WakeSnapshotRow[] }>(
      paths.socketPath,
      daemon.supervisorKey(),
      { op: 'read_delivery' },
    );
    expect(delivery.wakes[0]).toMatchObject({ mode: 'herdr_fallback', reason: 'native_wake_open' });
    const sends = readLogLines(fakes.hcLog).map(line => JSON.parse(line) as string[])
      .filter(args => args[0] === 'send');
    expect(sends).toHaveLength(1);
    expect(sends[0]!.slice(-2)).toEqual(['t1', '[rh-wake]']);
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);
  });

  test('continues a stored lease whose wake was not submitted under the same lease after a restart', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, {
      killOnGet: true,
      terminal: { address: 't1', state: 'live', turn: 0, labels: workerTerminalLabels(), status: { state: 'idle' } },
    });
    await daemon.start();
    await registerWakeSeats(daemon, { session_id: 'claude-session-1', host: 'claude', hc_address: 't1' }, 'recover-not-submitted');
    await waitForValue(() => readLogLines(fakes.hcLog).some(line => (JSON.parse(line) as string[])[0] === 'get'));
    await daemon.waitForExit();
    await daemon.stop();
    const crashed = wakeSnapshot(daemon);
    expect(crashed.wakes).toHaveLength(1);
    expect(crashed.wakes[0]).toMatchObject({
      mode: 'herdr_fallback', reason: 'native_wake_open', state: 'pending', submission: 'not_attempted',
    });
    expect(crashed.slots).toHaveLength(1);
    expect(crashed.slots[0]!.wake_id).toBe(crashed.wakes[0]!.wake_id);
    expect(readLogLines(fakes.hcLog).some(line => (JSON.parse(line) as string[])[0] === 'send')).toBe(false);

    writeHcConfig(fakes.hcConfig, {
      terminal: { address: 't1', state: 'live', turn: 0, labels: workerTerminalLabels(), status: { state: 'idle' } },
    });
    await daemon.start();
    const recovered = await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent'));
    expect(recovered).toMatchObject({
      wake_id: crashed.wakes[0]!.wake_id, mode: 'herdr_fallback', reason: 'native_wake_open', submission: 'submitted',
    });
    const slots = wakeSnapshot(daemon).slots;
    expect(slots).toHaveLength(1);
    expect(slots[0]).toMatchObject(crashed.slots[0]!);
    const sends = readLogLines(fakes.hcLog).map(line => JSON.parse(line) as string[])
      .filter(args => args[0] === 'send');
    expect(sends).toHaveLength(1);
    expect(sends[0]!.at(-1)).toBe('[rh-wake]');
  });

  test('keeps an unknown submission lease and neither ACK nor a new session proves it was not submitted', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeFileSync(fakes.codexKillMarker, 'kill\n');
    writeHcConfig(fakes.hcConfig, {
      terminal: { address: 't1', state: 'live', turn: 0, labels: workerTerminalLabels(), status: { state: 'idle' } },
    });
    await daemon.start();
    const { paths, worker } = await registerWakeSeats(daemon, {
      session_id: 'codex-session-1', host: 'codex', native_session_id: 'codex-thread-1', hc_address: 't1',
    }, 'recover-unknown');
    await waitForValue(() => readLogLines(fakes.codexLog).length === 1);
    await daemon.waitForExit();
    await daemon.stop();
    const crashed = wakeSnapshot(daemon);
    expect(crashed.wakes).toHaveLength(1);
    expect(crashed.wakes[0]).toMatchObject({ state: 'pending', submission: 'submitting' });
    expect(crashed.slots).toHaveLength(1);
    expect(crashed.slots[0]!.wake_id).toBe(crashed.wakes[0]!.wake_id);
    expect(readLogLines(fakes.codexLog)).toHaveLength(1);

    const hcGetsBeforeRestart = readLogLines(fakes.hcLog)
      .filter(line => (JSON.parse(line) as string[])[0] === 'get').length;
    await daemon.start();
    await waitForValue(() => wakeSnapshot(daemon).wakes[0]?.submission === 'unknown');
    await Bun.sleep(300);
    expect(readLogLines(fakes.hcLog).filter(line => (JSON.parse(line) as string[])[0] === 'get').length)
      .toBeGreaterThan(hcGetsBeforeRestart);
    expect(readLogLines(fakes.codexLog)).toHaveLength(1);
    expect(wakeSnapshot(daemon).wakes[0]).toMatchObject({ state: 'pending', submission: 'unknown' });
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);

    const rebound = await rpc(paths.socketPath, worker.key, {
      op: 'bind_session', session_id: 'codex-session-2', source: 'clear', host: 'codex',
    });
    expect(rebound.ok).toBe(true);
    await Bun.sleep(300);
    const afterSession = wakeSnapshot(daemon);
    expect(afterSession.wakes).toHaveLength(1);
    expect(afterSession.slots).toHaveLength(1);
    expect(afterSession.slots[0]!.session_id).toBe('codex-session-1');
    expect(readLogLines(fakes.codexLog)).toHaveLength(1);

    const acked = await rpc(paths.socketPath, worker.key, { op: 'acknowledge', message_id: 'recover-unknown' });
    expect(acked.ok).toBe(true);
    await Bun.sleep(250);
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);
    expect(readLogLines(fakes.codexLog)).toHaveLength(1);

    await daemon.stop();
    await daemon.start();
    await Bun.sleep(300);
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);
    expect(readLogLines(fakes.codexLog)).toHaveLength(1);
  });

  test('admits a Pi wake only to the bound extension and releases the lease after its reported turn end', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const { paths, worker } = await registerWakeSeats(daemon, {
      session_id: 'pi-session-1', host: 'pi',
    }, 'pi-wake-mail');
    const admitted = await waitForValue(() => {
      const snapshot = wakeSnapshot(daemon);
      return snapshot.wakes.length === 1 && snapshot.slots.length === 1 ? snapshot : null;
    });
    expect(admitted.wakes[0]).toMatchObject({
      state: 'pending', mode: 'native', reason: null, submission: 'not_attempted',
    });
    const claimed = await rpcOk<Record<string, unknown> | null>(paths.socketPath, worker.key, { op: 'claim_wake' });
    expect(claimed).toMatchObject({
      wake_id: admitted.wakes[0]!.wake_id, text: '[rh-wake]', mode: 'native', reason: null,
    });
    const duplicate = await rpcOk<unknown>(paths.socketPath, worker.key, { op: 'claim_wake' });
    expect(duplicate).toBeNull();
    const submitted = await rpcOk<WakeSnapshotRow>(paths.socketPath, worker.key, {
      op: 'report_wake_submission', wake_id: admitted.wakes[0]!.wake_id, outcome: 'submitted',
    });
    expect(submitted).toMatchObject({ state: 'sent', mode: 'native', reason: null, submission: 'submitted' });
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);
    const ended = await rpcOk<{ released: boolean }>(paths.socketPath, worker.key, {
      op: 'report_wake_turn_end', wake_id: admitted.wakes[0]!.wake_id,
    });
    expect(ended.released).toBe(true);
    expect(wakeSnapshot(daemon).slots).toHaveLength(0);
  });

  for (const status of ['working', 'idle']) {
    test(`keeps a submitted Pi batch intact when hc returns a stale ${status} pane`, async () => {
      const { daemon, paths, worker, orchestrator, wake_id, claim, resume } = await claimPiDuringCheck(status);
      await rpcOk(paths.socketPath, worker.key, { op: 'report_wake_submission', wake_id, outcome: 'submitted' });
      if (status === 'idle') await sendWorker(paths, orchestrator.key, 'pi-second');
      expect(await resume()).toMatchObject({
        state: 'sent', submission: 'submitted', seq: 1, message_id: 'pi-first', turn_base: null,
      });
      expect(await claim()).toBeNull();
      await rpcOk(paths.socketPath, worker.key, { op: 'acknowledge', message_id: 'pi-first' });
      expect(await rpcOk(paths.socketPath, worker.key, { op: 'report_wake_turn_end', wake_id })).toEqual({ released: true });
      if (status === 'working') await sendWorker(paths, orchestrator.key, 'pi-second');
      const next = await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake =>
        wake.message_id === 'pi-second' && wake.state === 'pending'));
      expect(next.wake_id).not.toBe(wake_id);
      expect(await claim()).toMatchObject({ wake_id: next.wake_id });
      expect(await claim()).toBeNull();
    });
  }

  for (const phase of ['submitting', 'unknown', 'released']) {
    test(`keeps Pi turn evidence when ACK arrives during hc get (${phase})`, async () => {
      const { daemon, paths, worker, wake_id, claim, resume } = await claimPiDuringCheck('working');
      if (phase === 'unknown') await rpcOk(paths.socketPath, worker.key, { op: 'report_wake_submission', wake_id, outcome: 'unknown' });
      if (phase === 'released') await rpcOk(paths.socketPath, worker.key, { op: 'report_wake_turn_end', wake_id });
      await rpcOk(paths.socketPath, worker.key, { op: 'acknowledge', message_id: 'pi-first' });
      expect(await resume()).toMatchObject({
        state: phase === 'released' ? 'sent' : 'pending', submission: phase === 'unknown' ? 'unknown' : 'submitting',
      });
      expect(wakeSnapshot(daemon).slots.map(slot => slot.wake_id)).toEqual(phase === 'released' ? [] : [wake_id]);
      expect(await claim()).toBeNull();
      if (phase === 'submitting') {
        await daemon.restart();
        const recovered = await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake =>
          wake.wake_id === wake_id && wake.submission === 'unknown'));
        expect(recovered.state).toBe('pending');
        expect(wakeSnapshot(daemon).slots.map(slot => slot.wake_id)).toEqual([wake_id]);
        expect(await claim()).toBeNull();
      }
    });
  }

  test('retries an explicit Pi failure during hc get under the same lease', async () => {
    const { daemon, paths, worker, wake_id, claim, resume } = await claimPiDuringCheck('idle');
    const failed = await rpcOk<WakeSnapshotRow>(paths.socketPath, worker.key, {
      op: 'report_wake_submission', wake_id, outcome: 'failed',
    });
    expect(await resume()).toMatchObject({ state: 'held', submission: 'failed', retry_at: failed.retry_at, turn_base: null });
    expect(await claim()).toBeNull();
    const retry = await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake =>
      wake.wake_id === wake_id && wake.state === 'pending'));
    expect(Date.now()).toBeGreaterThanOrEqual(failed.retry_at!);
    expect(await claim()).toMatchObject({ wake_id: retry.wake_id });
    expect(await claim()).toBeNull();
  });

  test('records an unavailable wake with its reason and shows mode and reason in read_delivery', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, {
      terminal: { address: 't1', state: 'live', turn: 0, labels: workerTerminalLabels(), status: { state: 'idle' } },
    });
    await daemon.start();
    const { paths } = await registerWakeSeats(daemon, { host: 'codex', hc_address: 't1' }, 'codex-unavailable');
    const unavailable = await waitForValue(() => {
      const wake = wakeSnapshot(daemon).wakes[0];
      return wake?.state === 'unavailable' ? wake : null;
    });
    expect(unavailable).toMatchObject({
      mode: 'unavailable', reason: 'wake_mode_unavailable', state: 'unavailable', submission: 'not_attempted',
    });
    const delivery = await rpcOk<{ readonly wakes: readonly WakeSnapshotRow[]; readonly slots: readonly SlotSnapshotRow[] }>(
      paths.socketPath,
      daemon.supervisorKey(),
      { op: 'read_delivery' },
    );
    expect(delivery.wakes).toHaveLength(1);
    expect(delivery.wakes[0]).toMatchObject({
      wake_id: unavailable.wake_id, mode: 'unavailable', reason: 'wake_mode_unavailable',
    });
    expect(delivery.slots).toHaveLength(0);
    expect(readLogLines(fakes.codexLog)).toHaveLength(0);
  });

  test('A treats done and idle alike when checking a wake target', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(3, 'done') });
    await daemon.start();
    const claude = { session_id: 'claude-a', host: 'claude', hc_address: 't1' };
    const { paths } = await registerWakeSeats(daemon, claude, 'a-done');
    const sent = await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent'));
    expect(sent).toMatchObject({ mode: 'herdr_fallback', reason: 'native_wake_open', submission: 'submitted' });
    expect(countHc(fakes.hcLog, 'send')).toBe(1);
    const sends = readLogLines(fakes.hcLog).map(line => JSON.parse(line) as string[]).filter(args => args[0] === 'send');
    expect(sends[0]!.slice(-2)).toEqual(['t1', '[rh-wake]']);
    const delivery = await rpcOk<{ readonly messages: readonly MessageSnapshotRow[] }>(
      paths.socketPath, daemon.supervisorKey(), { op: 'read_delivery' },
    );
    expect(delivery.messages[0]).toMatchObject({ message_id: 'a-done', state: 'queued' });
  });

  test('B closes a held wake and releases its lease when the queued mail is acknowledged, then wakes for newer mail', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'working') });
    await daemon.start();
    const claude = { session_id: 'claude-b', host: 'claude', hc_address: 't1' };
    const { paths, worker, orchestrator } = await registerWakeSeats(daemon, claude, 'b-first');
    await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'held'));
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);
    const acked = await rpc(paths.socketPath, worker.key, { op: 'acknowledge', message_id: 'b-first' });
    expect(acked.ok).toBe(true);
    await waitForValue(() => {
      const snapshot = wakeSnapshot(daemon);
      return snapshot.wakes[0]?.state === 'closed' && snapshot.slots.length === 0 ? snapshot : null;
    });
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    await sendWorker(paths, orchestrator.key, 'b-second');
    await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent' && wake.message_id === 'b-second'));
    expect(countHc(fakes.hcLog, 'send')).toBe(1);
    const snapshot = wakeSnapshot(daemon);
    expect(snapshot.wakes.find(wake => wake.state === 'closed')).toMatchObject({ seq: 1, attempts: 0 });
    expect(snapshot.wakes.find(wake => wake.state === 'sent')).toMatchObject({ message_id: 'b-second', seq: 2 });
    expect(snapshot.slots).toHaveLength(1);
    const delivery = await rpcOk<{ readonly messages: readonly MessageSnapshotRow[] }>(
      paths.socketPath, daemon.supervisorKey(), { op: 'read_delivery' },
    );
    expect(delivery.messages.find(message => message.message_id === 'b-first')?.state).toBe('acknowledged');
    expect(delivery.messages.find(message => message.message_id === 'b-second')?.state).toBe('queued');
  });

  test('C does not create a second wake for mail that stays unacknowledged after its turn, but does for higher queued seq', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    await daemon.start();
    const claude = { session_id: 'claude-c', host: 'claude', hc_address: 't1' };
    const { paths, orchestrator } = await registerWakeSeats(daemon, claude, 'c-first');
    await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent'));
    for (let turn = 1; turn <= 8; turn += 1) {
      await Bun.sleep(250);
      writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(turn, 'idle') });
    }
    await Bun.sleep(700);
    expect(countHc(fakes.hcLog, 'send')).toBe(1);
    const afterTurns = wakeSnapshot(daemon);
    expect(afterTurns.wakes).toHaveLength(1);
    expect(afterTurns.wakes[0]).toMatchObject({ state: 'sent', seq: 1, submission: 'submitted' });
    expect(afterTurns.slots).toHaveLength(0);
    expect(afterTurns.messages).toEqual([{ message_id: 'c-first', state: 'queued' }]);
    const delivery = await rpcOk<{ readonly messages: readonly MessageSnapshotRow[] }>(
      paths.socketPath, daemon.supervisorKey(), { op: 'read_delivery' },
    );
    expect(delivery.messages[0]).toMatchObject({ message_id: 'c-first', state: 'queued' });

    await sendWorker(paths, orchestrator.key, 'c-second');
    await waitForValue(() => wakeSnapshot(daemon).wakes.some(wake => wake.state === 'sent' && wake.seq === 2));
    expect(countHc(fakes.hcLog, 'send')).toBe(2);
    expect(wakeSnapshot(daemon).wakes.filter(wake => wake.state === 'sent').map(wake => wake.seq).sort()).toEqual([1, 2]);
  });

  test('D retries an explicit submit failure with a growing delay capped in the wake record', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle'), sendExit: 1 });
    await daemon.start();
    const claude = { session_id: 'claude-d', host: 'claude', hc_address: 't1' };
    const { paths } = await registerWakeSeats(daemon, claude, 'd-retry');
    const first = await waitForValue(() => {
      const wake = wakeSnapshot(daemon).wakes.find(entry => entry.attempts === 1 && entry.state === 'held');
      return wake?.submission === 'failed' && wake.retry_at !== null ? wake : null;
    });
    expect(first.retry_at).toBeGreaterThan(Date.now() - 500);
    expect(countHc(fakes.hcLog, 'send')).toBe(1);
    const second = await waitForValue(() => wakeSnapshot(daemon).wakes.find(entry => entry.attempts === 2 && entry.state === 'held' && entry.submission === 'failed'), 4_000);
    expect(second.state).toBe('held');
    expect(second.retry_at! - first.retry_at!).toBeGreaterThanOrEqual(1_500);
    expect(countHc(fakes.hcLog, 'send')).toBe(2);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    const sent = await waitForValue(() => wakeSnapshot(daemon).wakes.find(entry => entry.state === 'sent'), 6_000);
    expect(sent).toMatchObject({ attempts: 3, submission: 'submitted', retry_at: null });
    expect(countHc(fakes.hcLog, 'send')).toBe(3);
  });

  test('E keeps one running turn to few hc processes and serves mailbox requests while hc is slow', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    await daemon.start();
    const claude = { session_id: 'claude-e', host: 'claude', hc_address: 't1' };
    const { paths, worker } = await registerWakeSeats(daemon, claude, 'e-running');
    await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent'));
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(1, 'working') });
    await Bun.sleep(400);
    const before = countHc(fakes.hcLog, 'get');
    await Bun.sleep(1_200);
    expect(countHc(fakes.hcLog, 'get') - before).toBeLessThanOrEqual(1);

    writeFileSync(join(fakes.bin, 'hc'), `#!${process.execPath}\nsetTimeout(() => process.exit(1), 2000);\n`, { mode: 0o755 });
    chmodSync(join(fakes.bin, 'hc'), 0o755);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(1, 'done') });
    await Bun.sleep(150);
    const started = Date.now();
    const listed = await rpc(paths.socketPath, worker.key, { op: 'list_messages', cursor: 0 });
    const elapsed = Date.now() - started;
    expect(listed.ok).toBe(true);
    expect(elapsed).toBeLessThan(1_000);
  });

  test('G does not start a dispatcher check for claim_wake or read operations', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'working') });
    await daemon.start();
    const claude = { session_id: 'claude-g', host: 'claude', hc_address: 't1' };
    const { paths, worker } = await registerWakeSeats(daemon, claude, 'g-held');
    await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'held'));
    await Bun.sleep(300);
    const before = countHc(fakes.hcLog, 'get');
    expect((await rpc(paths.socketPath, worker.key, { op: 'list_messages', cursor: 0 })).ok).toBe(true);
    const claim = await rpc(paths.socketPath, worker.key, { op: 'claim_wake' });
    expect(claim).toMatchObject({ ok: true, result: null });
    expect((await rpc(paths.socketPath, daemon.supervisorKey(), { op: 'read_delivery' })).ok).toBe(true);
    await Bun.sleep(1_200);
    expect(countHc(fakes.hcLog, 'get')).toBe(before);
  });

  test('F does not submit a Codex wake without an hc address to confirm the turn end', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    await daemon.start();
    const codex = { session_id: 'c1', host: 'codex', native_session_id: 'c1' };
    const { paths, worker, orchestrator } = await registerWakeSeats(daemon, codex, 'f-first');
    const unavailable = await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'unavailable'));
    expect(unavailable).toMatchObject({
      mode: 'unavailable', reason: 'turn_end_unobservable', submission: 'not_attempted', seq: 1,
    });
    expect(wakeSnapshot(daemon).slots).toHaveLength(0);
    expect(readLogLines(fakes.codexLog)).toHaveLength(0);
    expect((await rpc(paths.socketPath, worker.key, { op: 'acknowledge', message_id: 'f-first' })).ok).toBe(true);
    await sendWorker(paths, orchestrator.key, 'f-second');
    await Bun.sleep(1_500);
    expect(readLogLines(fakes.codexLog)).toHaveLength(0);
    expect(wakeSnapshot(daemon).slots).toHaveLength(0);
    const delivery = await rpcOk<{ readonly wakes: readonly WakeSnapshotRow[] }>(
      paths.socketPath, daemon.supervisorKey(), { op: 'read_delivery' },
    );
    expect(delivery.wakes[0]).toMatchObject({ mode: 'unavailable', reason: 'turn_end_unobservable' });
    expect(delivery.wakes.every(wake => wake.state !== 'sent')).toBe(true);
  });

  for (const pane of ['finished', 'not_found']) {
    test(`records an unobservable turn end for a ${pane} Codex pane before submission`, async () => {
      const daemon = makeDaemon();
      const fakes = installWakeFakes(daemon);
      writeHcConfig(fakes.hcConfig, pane === 'not_found'
        ? { getErrorKind: pane }
        : { terminal: { ...terminalConfig(0, 'working'), state: 'finished' } });
      configureWake(daemon, { mailDebounceMs: 30 });
      await daemon.start();
      await registerWakeSeats(daemon, { host: 'codex', session_id: 'codex-pane', hc_address: 't1' }, 'pane-mail');
      const result = await waitForValue(() => {
        const { slots, wakes } = wakeSnapshot(daemon);
        return slots.length === 0 && wakes.find(wake => wake.state !== 'pending');
      });
      expect(result).toMatchObject({
        state: 'unavailable', mode: 'unavailable', reason: 'turn_end_unobservable', submission: 'not_attempted',
      });
      expect(readLogLines(fakes.codexLog)).toHaveLength(0);
    });
  }

  test('retries a locked write, refuses locked auth on that socket, and keeps serving old and new connections', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    configureWake(daemon, { mailDebounceMs: 200, heldBackupMs: 80, submittedBackupMs: 500 });
    await daemon.start();
    const pidBefore = daemon.pid();
    const lock = new Database(daemon.paths.databasePath);
    lock.exec('PRAGMA busy_timeout = 100;');
    const claude = { session_id: 'claude-lock', host: 'claude', hc_address: 't1' };
    const { paths, worker } = await registerWakeSeats(daemon, claude, 'lock-mail');
    const oldConnection = await openConnection(paths.socketPath);
    oldConnection.socket.write(`${JSON.stringify({ op: 'authenticate', key: worker.key })}\n`);
    expect(await readResponse(oldConnection.lines)).toEqual({ ok: true });

    lock.exec('BEGIN EXCLUSIVE');
    const lockedConnection = await openConnection(paths.socketPath);
    lockedConnection.socket.write(`${JSON.stringify({ op: 'authenticate', key: worker.key })}\n`);
    expect(await readResponse(lockedConnection.lines)).toEqual({ ok: false, error: 'mail_service_error' });
    await Bun.sleep(MAILBOX_BUSY_TIMEOUT_MS + 500);
    lock.exec('ROLLBACK');
    lock.close();
    const sent = await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent'), 5_000);
    expect(sent).toMatchObject({ message_id: 'lock-mail', submission: 'submitted' });
    expect(countHc(fakes.hcLog, 'send')).toBe(1);
    const delivery = await rpcOk<{ readonly last_dispatcher_error: { readonly code: string; readonly at: string } | null }>(
      paths.socketPath, daemon.supervisorKey(), { op: 'read_delivery' },
    );
    expect(delivery.last_dispatcher_error?.code).toBe('SQLITE_BUSY');
    expect(Number.isFinite(Date.parse(delivery.last_dispatcher_error!.at))).toBe(true);

    oldConnection.socket.write(`${JSON.stringify({ id: 1, op: 'list_messages', cursor: 0 })}\n`);
    expect((await readResponse(oldConnection.lines)).ok).toBe(true);
    const newConnection = await openConnection(paths.socketPath);
    newConnection.socket.write(`${JSON.stringify({ op: 'authenticate', key: worker.key })}\n`);
    expect(await readResponse(newConnection.lines)).toEqual({ ok: true });
    newConnection.socket.write(`${JSON.stringify({ id: 1, op: 'list_messages', cursor: 0 })}\n`);
    expect((await readResponse(newConnection.lines)).ok).toBe(true);
    expect(daemon.pid()).toBe(pidBefore);
    oldConnection.close();
    lockedConnection.close();
    newConnection.close();
  }, 20_000);

  test('G releases the lease when the pane exits or is missing but keeps it while hc is unreachable', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    configureWake(daemon, { mailDebounceMs: 50, heldBackupMs: 80, submittedBackupMs: 120 });
    await daemon.start();
    const claude = { session_id: 'claude-g', host: 'claude', hc_address: 't1' };
    const { paths, orchestrator } = await registerWakeSeats(daemon, claude, 'g-first');
    await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent'));
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);

    writeHcConfig(fakes.hcConfig, { terminal: { ...terminalConfig(0, 'working'), state: 'live' }, getExit: 1 });
    await Bun.sleep(350);
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);
    expect(wakeSnapshot(daemon).wakes[0]?.state).toBe('sent');

    writeHcConfig(fakes.hcConfig, { terminal: { ...terminalConfig(0, 'working'), state: 'exited' } });
    await waitForValue(() => wakeSnapshot(daemon).slots.length === 0, 3_000);
    expect(countHc(fakes.hcLog, 'send')).toBe(1);

    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(1, 'idle') });
    await sendWorker(paths, orchestrator.key, 'g-second');
    await waitForValue(() => wakeSnapshot(daemon).wakes.some(wake => wake.state === 'sent' && wake.seq === 2));
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(1, 'working'), getErrorKind: 'not_found' });
    await waitForValue(() => wakeSnapshot(daemon).slots.length === 0, 3_000);
    expect(countHc(fakes.hcLog, 'send')).toBe(2);
  }, 15_000);

  test('H closes a held wake and its lease when a new session binds, then wakes the new session', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'working') });
    configureWake(daemon, { mailDebounceMs: 40, heldBackupMs: 100, submittedBackupMs: 100 });
    await daemon.start();
    const claude = { session_id: 'claude-h1', host: 'claude', hc_address: 't1' };
    const { paths, worker } = await registerWakeSeats(daemon, claude, 'h-mail');
    const oldWake = await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'held'));
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);
    const bound = await rpc(paths.socketPath, worker.key, { op: 'bind_session', session_id: 'claude-h2', source: 'clear' });
    expect(bound.ok).toBe(true);
    await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.wake_id === oldWake.wake_id)?.state === 'closed', 2_000);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    await waitForValue(() => wakeSnapshot(daemon).wakes.some(wake => wake.wake_id !== oldWake.wake_id && wake.state === 'sent'), 3_000);
    expect(countHc(fakes.hcLog, 'send')).toBe(1);
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);
  }, 12_000);

  test('I closes a held wake and lease when its seat assignment is replaced', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'working') });
    configureWake(daemon, { mailDebounceMs: 40, heldBackupMs: 80, submittedBackupMs: 500 });
    await daemon.start();
    const claude = { session_id: 'claude-i1', host: 'claude', hc_address: 't1' };
    const { paths } = await registerWakeSeats(daemon, claude, 'i-mail');
    await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'held'));
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);
    await rpcOk(paths.socketPath, daemon.supervisorKey(), {
      op: 'register_assignment', repository_id: 'repo', thread_id: 'issue:45', role: 'worker',
      session_id: 'claude-i2', host: 'claude', hc_address: 't1',
    });
    await waitForValue(() => {
      const snapshot = wakeSnapshot(daemon);
      return snapshot.wakes[0]?.state === 'closed' && snapshot.slots.length === 0 ? snapshot : null;
    }, 2_000);
    const gets = countHc(fakes.hcLog, 'get');
    await Bun.sleep(250);
    expect(countHc(fakes.hcLog, 'get')).toBe(gets);
    expect(countHc(fakes.hcLog, 'send')).toBe(0);
    expect(wakeSnapshot(daemon).slots).toHaveLength(0);
  }, 12_000);

  test('H2 uses the stored hc address to find the end of a submitted wake on an inactive binding', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    configureWake(daemon, { mailDebounceMs: 40, heldBackupMs: 80, submittedBackupMs: 60_000 });
    await daemon.start();
    const claude = { session_id: 'claude-h2a', host: 'claude', hc_address: 't1' };
    const { paths, worker } = await registerWakeSeats(daemon, claude, 'h2-mail');
    await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent'));
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);
    expect((await rpc(paths.socketPath, worker.key, { op: 'acknowledge', message_id: 'h2-mail' })).ok).toBe(true);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(1, 'working') });
    const bound = await rpc(paths.socketPath, worker.key, { op: 'bind_session', session_id: 'claude-h2b', source: 'clear' });
    expect(bound.ok).toBe(true);
    await Bun.sleep(220);
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);
    expect(wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent')).toBeDefined();
    const eventsBefore = countHc(fakes.hcLog, 'events');
    await daemon.restart();
    await waitForValue(() => countHc(fakes.hcLog, 'events') > eventsBefore, 3_000);
    await Bun.sleep(80);
    writeHcConfig(fakes.hcConfig, { terminal: { ...terminalConfig(1, 'done'), state: 'exited' } });
    await waitForValue(() => wakeSnapshot(daemon).slots.length === 0, 3_000);
    expect(countHc(fakes.hcLog, 'send')).toBe(1);
  }, 12_000);

  test('J starts the first wake under steady mail without restarting the debounce timer', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    configureWake(daemon, { mailDebounceMs: 300 });
    await daemon.start();
    const claude = { session_id: 'claude-j', host: 'claude', hc_address: 't1' };
    const { paths, orchestrator } = await registerWakeSeats(daemon, claude, 'j0');
    // The mail never pauses for the debounce time, so a timer that restarts on each message never fires here.
    let sent = false;
    for (let index = 1; index <= 50 && !sent; index += 1) {
      await sendWorker(paths, orchestrator.key, `j${index}`);
      await Bun.sleep(100);
      sent = wakeSnapshot(daemon).wakes.some(wake => wake.state === 'sent');
    }
    expect(sent).toBe(true);
    expect(countHc(fakes.hcLog, 'send')).toBe(1);
  }, 20_000);

  test('an unavailable wake waits for the submitted backup and a new bind starts a check', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle'), getErrorKind: 'not_found' });
    configureWake(daemon, { mailDebounceMs: 40, heldBackupMs: 60, submittedBackupMs: 500 });
    await daemon.start();
    const claude = { session_id: 'claude-u', host: 'claude', hc_address: 't1' };
    const { paths, worker } = await registerWakeSeats(daemon, claude, 'u-mail');
    await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'unavailable'));
    const gets = countHc(fakes.hcLog, 'get');
    await Bun.sleep(220);
    expect(countHc(fakes.hcLog, 'get')).toBe(gets);
    expect(wakeSnapshot(daemon).slots).toHaveLength(0);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    const bound = await rpc(paths.socketPath, worker.key, {
      op: 'bind_session', session_id: 'claude-u', host: 'claude', hc_address: 't1',
    });
    expect(bound.ok).toBe(true);
    await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent'), 3_000);
    expect(countHc(fakes.hcLog, 'send')).toBe(1);
    expect(countHc(fakes.hcLog, 'get')).toBeGreaterThan(gets);
  }, 12_000);

  test('closes a pending wake when ACK arrives during the submit check', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    const getGate = join(daemon.home, 'resume-get');
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle'), getGate });
    configureWake(daemon, { mailDebounceMs: 50 });
    await daemon.start();
    const claude = { session_id: 'claude-gap', host: 'claude', hc_address: 't1' };
    const { paths, worker } = await registerWakeSeats(daemon, claude, 'gap-mail');
    await waitForValue(() => existsSync(getGate + '.started'), 3_000);
    const acked = await rpc(paths.socketPath, worker.key, { op: 'acknowledge', message_id: 'gap-mail' });
    expect(acked.ok).toBe(true);
    writeFileSync(getGate, '');
    await waitForValue(() => {
      const snapshot = wakeSnapshot(daemon);
      return snapshot.wakes[0]?.state === 'closed' && snapshot.slots.length === 0 ? snapshot : null;
    }, 3_000);
    expect(countHc(fakes.hcLog, 'send')).toBe(0);
  }, 10_000);

  test('matches a qualified worker seat address before a Herdr fallback wake', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    await daemon.start();
    const claude = { session_id: 'claude-q', host: 'claude', hc_address: 't1' };
    await registerWakeSeats(daemon, claude, 'q-mail', 'issue:45:docs');
    const sent = await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent'));
    expect(sent).toMatchObject({ mode: 'herdr_fallback', reason: 'native_wake_open', submission: 'submitted' });
    expect(countHc(fakes.hcLog, 'send')).toBe(1);
    expect(wakeSnapshot(daemon).slots).toHaveLength(1);
  }, 12_000);

  test('records an unreachable Herdr target as unavailable before submission and recovers after hc returns', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle'), getExit: 1 });
    configureWake(daemon, { mailDebounceMs: 50, heldBackupMs: 40, submittedBackupMs: 150 });
    await daemon.start();
    const claude = { session_id: 'claude-u2', host: 'claude', hc_address: 't1' };
    const { paths } = await registerWakeSeats(daemon, claude, 'u2-mail');
    await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'unavailable'));
    const initial = await rpcOk<{ readonly wakes: readonly WakeSnapshotRow[] }>(
      paths.socketPath, daemon.supervisorKey(), { op: 'read_delivery' },
    );
    expect(initial.wakes[0]).toMatchObject({
      mode: 'unavailable', reason: 'wake_mode_unavailable', state: 'unavailable', submission: 'not_attempted',
    });
    expect(countHc(fakes.hcLog, 'send')).toBe(0);
    expect(wakeSnapshot(daemon).slots).toHaveLength(0);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    const sent = await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent'), 3_000);
    expect(sent).toMatchObject({ mode: 'herdr_fallback', reason: 'native_wake_open', submission: 'submitted' });
    expect(countHc(fakes.hcLog, 'send')).toBe(1);
  }, 12_000);

  test('does not create a second wake for unacknowledged mail across an in-place session change', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    configureWake(daemon, { mailDebounceMs: 40, heldBackupMs: 80, submittedBackupMs: 100 });
    await daemon.start();
    const claude = { session_id: 'claude-s1', host: 'claude', hc_address: 't1' };
    const { paths, worker } = await registerWakeSeats(daemon, claude, 's-mail');
    await waitForValue(() => wakeSnapshot(daemon).wakes.find(wake => wake.state === 'sent'));
    const bound = await rpc(paths.socketPath, worker.key, { op: 'bind_session', session_id: 'claude-s2', source: 'clear' });
    expect(bound.ok).toBe(true);
    await Bun.sleep(300);
    expect(countHc(fakes.hcLog, 'send')).toBe(1);
    expect(wakeSnapshot(daemon).wakes.filter(wake => wake.state === 'sent')).toHaveLength(1);
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(1, 'done') });
    await waitForValue(() => wakeSnapshot(daemon).slots.length === 0, 3_000);
    expect(countHc(fakes.hcLog, 'send')).toBe(1);
  }, 12_000);

  test('a sender keeps inspect and supersede across an in-place session change, and a redispatch of its seat gets neither', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const paths = mailboxServicePaths(daemon.env);
    const supervisor = daemon.supervisorKey();
    const worker = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'issue:45', role: 'worker', session_id: 'worker-session-1',
    });
    await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orch-session',
    });
    for (const messageId of ['sender-voided', 'sender-kept']) {
      await rpcOk<MessageRecord>(paths.socketPath, worker.key, {
        op: 'send', message_id: messageId,
        recipient: { repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' },
        purpose: 'report', body: messageId,
      });
    }

    const rebound = await rpcOk<Pick<Registered, 'assignment'>>(paths.socketPath, worker.key, {
      op: 'bind_session', session_id: 'worker-session-2', source: 'clear',
    });
    expect(rebound.assignment).toMatchObject({ assignment_id: worker.assignment.assignment_id, session_id: 'worker-session-2' });
    expect(await rpcOk<unknown>(paths.socketPath, worker.key, { op: 'inspect_message', message_id: 'sender-voided' }))
      .toEqual({ exists: true, state: 'queued' });
    expect((await rpcOk<MessageRecord>(paths.socketPath, worker.key, { op: 'supersede_message', message_id: 'sender-voided' })).state)
      .toBe('superseded');

    const redispatched = await register(paths.socketPath, supervisor, {
      repository_id: 'repo', thread_id: 'issue:45', role: 'worker', session_id: 'worker-session-3',
    });
    expect(redispatched.assignment.assignment_id).not.toBe(worker.assignment.assignment_id);
    for (const op of ['inspect_message', 'supersede_message']) {
      expect(await rpc(paths.socketPath, redispatched.key, { op, message_id: 'sender-kept' }))
        .toMatchObject({ ok: false, error: 'mail_scope_denied' });
    }
    expect(await rpcOk<unknown>(paths.socketPath, supervisor, { op: 'inspect_message', message_id: 'sender-kept' }))
      .toEqual({ exists: true, state: 'queued' });
  });
});

/** Runs the service in this process, as the Supervisor does; the caller closes it through `run`. */
async function withService<T extends MailboxBbsPort = MailboxBbsPort>(
  daemon: MailboxDaemon,
  options: MailboxServiceOptions<T>,
  run: (service: StartedMailboxService<T>) => Promise<void>,
): Promise<void> {
  const umask = process.umask();
  const service = await startMailboxService(daemon.env, options);
  try {
    await run(service);
  } finally {
    await service.close();
    process.umask(umask);
  }
}

const bbsRepo = { repository_id: '100', registration_id: 'registration-1' };
const bbsOther = { repository_id: '101', registration_id: 'registration-2' };
const bbsSeat = { repository_id: '100', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'first' } as const;

function bbsFixture() {
  const fixture: { scope: MailboxBbsScope; scopes: number; probes: string[][]; reads: unknown[][] } = {
    scope: { authorizationRevision: 1, registered: [bbsRepo, bbsOther], observed: [bbsRepo] },
    scopes: 0,
    probes: [],
    reads: [],
  };
  const mapping = new Map<string, string>();
  function registration(operatorId: string) {
    const rows = fixture.scope.registered.filter(row => mapping.get(row.repository_id) === operatorId);
    return rows.length === 1 ? {
      ...rows[0]!, operator_repository_id: operatorId, authorizationRevision: fixture.scope.authorizationRevision, checkout: 'checkout',
    } : null;
  }
  // The private port supplies opaque projected values. These probes record its exact arguments.
  const bbs: MailboxBbsPort = {
    readScope(ids) {
      fixture.scopes++;
      const { authorizationRevision, registered, observed } = fixture.scope;
      const selected = (row: typeof bbsRepo) => !ids || ids.includes(row.repository_id);
      return { authorizationRevision, registered: registered.filter(selected), observed: observed.filter(selected) };
    },
    async verifyCheckouts(ids) { fixture.probes.push([...ids]); return ids; },
    async resolveConversation(operatorId, signal) {
      const current = registration(operatorId);
      return current && await bbs.verifyConversation(current, signal) ? current : null;
    },
    async verifyConversation(expected, signal) {
      const verified = await bbs.verifyCheckouts([expected.repository_id], signal);
      const current = registration(expected.operator_repository_id);
      return verified.includes(expected.repository_id) && current?.repository_id === expected.repository_id
        && current.registration_id === expected.registration_id && current.authorizationRevision === expected.authorizationRevision;
    },
    context(id, since) {
      fixture.reads.push(['context', id, since]);
      return bbsContext(createBbsJournal(id, 'next'));
    },
    match(id, tags) {
      fixture.reads.push(['match', id, tags]);
      return bbsMatch(createBbsJournal(id, 'next'), tags);
    },
    home(ids) {
      fixture.reads.push(['home', ids]);
      return bbsHome([]);
    },
  };
  return { fixture, bbs, mapping };
}

async function connectedRpc(socketPath: string, key: string) {
  const connection = await openConnection(socketPath);
  connection.socket.write(`${JSON.stringify({ op: 'authenticate', key })}\n`);
  expect(await readResponse(connection.lines)).toEqual({ ok: true });
  return {
    close: connection.close,
    async request(request: Record<string, unknown>) {
      connection.socket.write(`${JSON.stringify({ id: 1, ...request })}\n`);
      return readResponse(connection.lines);
    },
  };
}

describe('mailbox board cosign', () => {
  const registration = { op: 'register_assignment', ...bbsSeat, host: 'codex', hc_address: 't1' };
  const subject = {
    parent: 10, parent_repository: 'example/plans', pr: 42, decision_url: 'https://github.com/example/repo/pull/42#issuecomment-123',
    head_sha: 'a'.repeat(40), subject_sha256: 'sha256:' + 'b'.repeat(64),
  };
  const wire = { op: 'board_cosign', ...subject, action: 'status' };
  const answer = {
    pr: 42, status: 'COSIGNED', mode: 'standalone', seat: 'gatekeeper', terminal: null, request_id: randomUUID(),
    subject_sha256: subject.subject_sha256, review: null,
  };
  const result = { kind: 'answer', answer, exit: 0 };
  const scope = { kind: 'scope', subject_sha256: subject.subject_sha256 };
  const unbound = { ok: false, error: 'mail_caller_unbound' };
  const denied = { ok: false, error: 'mail_scope_denied' };

  test('binds all four actions to the authenticated launch and forwards only the public contract', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const calls: unknown[] = [];
    let reply: unknown;
    await withService(daemon, { async cosign(request, caller, assertCurrent, signal) {
      assertCurrent();
      calls.push([request, caller, signal.aborted]);
      return reply;
    } }, async () => {
      const { key, assignment } = await rpcOk<Registered>(socketPath, daemon.supervisorKey(), {
        ...registration, session_id: undefined, host: undefined,
      });
      await rpcOk(socketPath, key, { op: 'bind_session', host: 'pi', session_id: 'session', hc_address: 't1' });
      const caller = { repository_id: '100', assignment_id: assignment.assignment_id, session_id: 'session', host: 'pi', hc_address: 't1' };
      for (const [action, response] of [
        [{ action: 'start' }, { ...result, answer: { ...answer, status: 'submitted', terminal: 't9' } }],
        [{ action: 'status' }, result],
        [{ action: 'status' }, { ...result, exit: 4, answer: {
          ...answer, status: 'missing', mode: null, seat: null, request_id: null, subject_sha256: null,
        } }],
        [{ action: 'collect', terminal: 't9' }, { ...result, exit: 5, answer: {
          ...answer, mode: 'combined', terminal: 't9', review: 'review_publish_unknown',
        } }],
        [{ action: 'scope' }, scope],
        [{ action: 'scope' }, { kind: 'refused', code: 'cosign_unverified' }],
      ] as const) {
        reply = response;
        expect(await rpc(socketPath, key, { ...wire, ...action })).toEqual({ id: 1, ok: true, result: response });
        expect(calls.shift()).toEqual([{ ...subject, ...action }, caller, false]);
      }
    });
  });

  test('denies non-seat grants, other roles, placeholders and incomplete or unsupported targets before dispatch', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    let calls = 0;
    await withService(daemon, { bbs: bbsFixture().bbs, async cosign() { calls++; return result; } }, async () => {
      const supervisor = daemon.supervisorKey();
      const desktop = await rpcOk<{ key: string }>(socketPath, supervisor, { op: 'grant_bbs_home' });
      expect(await rpc(socketPath, undefined, wire)).toEqual(unbound);
      for (const key of [supervisor, desktop.key]) expect(await rpc(socketPath, key, wire)).toMatchObject(denied);
      for (const role of ['worker', 'gatekeeper']) {
        const { key } = await rpcOk<Registered>(socketPath, supervisor, { ...registration, role, thread_id: 'pr:42' });
        expect(await rpc(socketPath, key, wire)).toMatchObject(denied);
      }
      for (const change of [
        { session_id: undefined }, { session_id: '../session' }, { native_session_id: 'different' },
        { host: 'antigravity' }, { host: undefined }, { hc_address: undefined }, { hc_address: 'remote/t2' },
      ]) {
        const { key } = await rpcOk<Registered>(socketPath, supervisor, { ...registration, ...change });
        expect(await rpc(socketPath, key, wire)).toMatchObject(unbound);
      }
      expect(calls).toBe(0);
    });
    await withService(daemon, {}, async () => {
      const { key } = await rpcOk<Registered>(socketPath, daemon.supervisorKey(), registration);
      expect(await rpc(socketPath, key, wire)).toMatchObject(denied);
    });
  });

  test('rejects caller overrides, non-local targets and invalid subjects without invoking the host', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    let calls = 0;
    await withService(daemon, { async cosign() { calls++; return result; } }, async () => {
      const { key } = await rpcOk<Registered>(socketPath, daemon.supervisorKey(), registration);
      for (const change of [
        { id: 'echo' }, { repository_id: '101' }, { caller: bbsSeat }, { repo_root: '/private' }, { env: {} },
        { session_id: 'second' }, { host: 'pi' }, { hc_address: 't2' }, { action: 'merge' }, { terminal: 't1' },
        { action: 'collect' }, { action: 'collect', terminal: 'remote/t2' }, { parent: 0 }, { pr: '42' },
        { parent_repository: undefined }, { parent_repository: 'plans' }, { parent_repository: 'example/..' },
        { decision_url: subject.decision_url.replace('42', '43') }, { decision_url: subject.decision_url.replace('repo', '..') },
        { decision_url: subject.decision_url.replace('/pull/', '/issues/') }, { decision_url: subject.decision_url + '1'.repeat(18) },
        { head_sha: '0'.repeat(40) }, { head_sha: 'a'.repeat(8) }, { subject_sha256: 'b'.repeat(64) },
      ]) expect(await rpc(socketPath, key, { ...wire, ...change })).toMatchObject({ ok: false, error: 'mail_request_invalid' });
      const connection = await openConnection(socketPath);
      try {
        connection.socket.write(JSON.stringify({ op: 'authenticate', key }) + '\n' + ' '.repeat(1024) + JSON.stringify(wire) + '\n');
        expect(await readResponse(connection.lines)).toEqual({ ok: true });
        expect(await readResponse(connection.lines)).toEqual({ ok: false, error: 'mail_request_invalid' });
      } finally { connection.close(); }
      expect(calls).toBe(0);
    });
  });

  test.each(['dispatch', 'session', 'host', 'address', 'relaunch'])('revokes a pending call and its socket on a change of %s', async change => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const entered = Promise.withResolvers<() => void>();
    const resume = Promise.withResolvers<void>();
    let calls = 0;
    await withService(daemon, { async cosign(_request, _caller, assertCurrent) {
      calls++;
      entered.resolve(assertCurrent);
      await resume.promise;
      return result;
    } }, async service => {
      const supervisor = daemon.supervisorKey();
      const { key, assignment } = await rpcOk<Registered>(socketPath, supervisor, registration);
      const connection = await connectedRpc(socketPath, key);
      try {
        const pending = connection.request(wire);
        const check = await entered.promise;
        check();
        if (change === 'dispatch') await rpcOk(socketPath, supervisor, registration);
        else if (change === 'relaunch') {
          const reservation = service.reserveOrchestratorRelaunch(assignment.assignment_id);
          expect(reservation.status).toBe('reserved');
          if (reservation.status === 'reserved') reservation.unconfirmed();
        } else {
          await rpcOk(socketPath, key, {
            op: 'bind_session', source: 'clear', session_id: change === 'session' ? 'second' : registration.session_id,
            host: change === 'host' ? 'pi' : registration.host, hc_address: change === 'address' ? 't2' : registration.hc_address,
          });
        }
        expect(check).toThrow();
        resume.resolve();
        expect(await pending).toEqual({ id: 1, ...unbound });
        expect(await connection.request(wire)).toMatchObject(unbound);
        expect(calls).toBe(1);
      } finally { resume.resolve(); connection.close(); }
    });
  });

  test.each(['disconnect', 'shutdown'])('aborts on %s without waiting for the port', async event => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const entered = Promise.withResolvers<{ check: () => void; signal: AbortSignal }>();
    const resume = Promise.withResolvers<void>();
    await withService(daemon, { async cosign(_request, _caller, check, signal) {
      entered.resolve({ check, signal });
      await resume.promise;
      return result;
    } }, async service => {
      const { key } = await rpcOk<Registered>(socketPath, daemon.supervisorKey(), registration);
      const connection = await connectedRpc(socketPath, key);
      const pending = connection.request(wire).catch(() => null);
      const { signal, check } = await entered.promise;
      try {
        const aborted = once(signal, 'abort');
        if (event === 'disconnect') connection.close();
        else await service.close();
        await aborted;
        expect(check).toThrow();
      } finally { resume.resolve(); connection.close(); }
      expect(await pending).toBeNull();
    });
  });

  test('withholds private fields, foreign subjects and unrecognized codes even when the port throws', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    let reply: unknown;
    await withService(daemon, { async cosign() {
      if (reply instanceof Error) throw reply;
      return reply;
    } }, async () => {
      const { key, assignment } = await rpcOk<Registered>(socketPath, daemon.supervisorKey(), { ...registration, session_id: randomUUID() });
      const failed = { id: 1, ok: false, error: 'mail_service_error' };
      for (reply of [
        Object.assign(new Error('/private'), { code: 'bbs_not_ready' }), { kind: 'refused', code: 'private_error' },
        { kind: 'refused', code: 'head_drift', message: '/private' },
        scope, { ...result, exit: 100 }, { ...result, exit: 4 }, { ...result, exit: '0' }, { ...result, path: '/private' },
        ...[{ pr: 43 }, { status: 'private' }, { request_id: assignment.session_id }, { request_id: '/private' },
          { request_id: assignment.assignment_id },
          { subject_sha256: 'sha256:' + 'c'.repeat(64) }, { seat: 'worker' }, { review: 'private' }, { reason: '/private' },
        ].map(change => ({ ...result, answer: { ...answer, ...change } })),
      ]) expect(await rpc(socketPath, key, wire)).toEqual(failed);
      const combined = { ...answer, terminal: 't9', mode: 'combined', review: 'review_receipt_invalid' };
      const collect = { ...wire, action: 'collect', terminal: 't9' };
      reply = { ...result, answer: combined };
      expect(await rpc(socketPath, key, collect)).toEqual(failed);
      reply = { ...result, answer: combined, exit: 2 };
      expect(await rpc(socketPath, key, collect)).toEqual({ id: 1, ok: true, result: reply });
      for (reply of [result, { ...scope, receipt: {} }, { ...scope, subject_sha256: 'sha256:' + 'c'.repeat(64) }]) {
        expect(await rpc(socketPath, key, { ...wire, action: 'scope' })).toEqual(failed);
      }
    });
  });
});

describe('local Operator conversation grants', () => {
  const operator = 'repo_0123456789abcdef';
  const grant = { op: 'grant_conversation', operator_repository_id: operator };
  const roster = { op: 'conversation_roster' };
  const revoke = { op: 'revoke_conversation' };
  const pane = { op: 'register_assignment', ...bbsSeat, host: 'pi', hc_address: 't1', native_session_id: 'native-1' };
  const denied = { ok: false, error: 'mail_scope_denied' };
  const invalid = { ok: false, error: 'mail_request_invalid' };
  const unbound = { ok: false, error: 'mail_caller_unbound' };
  type Grant = { key: string; expires_at: number; repository_id: string };

  function foreground(cwd: string, agent: string, pid: number) {
    return {
      agent, cwd, pid, status: { state: agent === 'codex' ? 'working' : 'idle', app: agent === 'claude' ? 'claude-code' : agent },
      foreground: { pid: pid + 1, name: agent === 'pi' ? 'node' : agent, argv: ['/bin/' + agent], cwd },
    };
  }

  function setup() {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    const cwd = join(daemon.home, 'fresh');
    mkdirSync(cwd);
    const terminal = {
      address: 't1', name: 'fr-orch', state: 'live', ...foreground(cwd, 'pi', 10),
      labels: { 'repo-harness.repository': '100', 'repo-harness.seat': 'orchestrator' },
    };
    writeHcConfig(fakes.hcConfig, { terminals: [terminal] });
    const { bbs, fixture, mapping } = bbsFixture();
    fixture.scope = { ...fixture.scope, observed: [bbsRepo, bbsOther] };
    mapping.set('100', operator);
    mapping.set('101', 'repo_1111111111111111');
    bbs.home = ids => bbsHome(ids.map(id => ({ ...createBbsJournal(id, 'epoch'), operator_repository_id: mapping.get(id)! })));
    return { daemon, fakes, bbs, fixture, mapping, terminal, socketPath: daemon.paths.socketPath };
  }

  /** The seat's hook binds its session while its host runs, so the Supervisor records that host process. */
  const bindHost = (socketPath: string, { assignment, key }: Registered) => rpcOk(socketPath, key,
    { op: 'bind_session', session_id: assignment.session_id, host: 'pi', hc_address: 't1' });

  function feedback({ assignment }: Registered) {
    return {
      op: 'conversation_feedback', expected_assignment_id: assignment.assignment_id, expected_session_id: assignment.session_id,
      message_id: randomUUID(), body: 'Approve? {"op":"answer","merge":true}',
    };
  }

  test('a fresh registration opens without a watch and loses access if the remote changes during feedback', async () => {
    const { daemon, fakes, socketPath, terminal } = setup();
    const { env } = daemon;
    const path = terminal.cwd;
    const remote = (...args: string[]) => gitExecFileSync(['-C', path, 'remote', ...args], { env });
    gitExecFileSync(['init', '-q', path], { env });
    const origin = 'https://github.com/example/fresh.git';
    remote('add', 'origin', origin);
    registerRepoHarnessRepo(path, 'manual', { env, requireAdopted: false });
    setRepoHarnessPanePrefix(path, 'fr', { env });
    const open = { ...grant, operator_repository_id: repoHarnessRepoIdFor(path) };
    env.REPO_HARNESS_GH_BIN = join(fakes.bin, 'gh');
    writeFileSync(env.REPO_HARNESS_GH_BIN, `#!${process.execPath}
if (process.cwd() !== ${JSON.stringify(path)} || process.env.GH_REPO) process.exit(1);
console.log(JSON.stringify({ id: 100 }));
`, { mode: 0o755 });
    env.GH_REPO = 'example/foreign';
    await withService(daemon, { openBbsCache }, async service => {
      const supervisor = daemon.supervisorKey();
      const orch = await rpcOk<Registered>(socketPath, supervisor, pane);
      await bindHost(socketPath, orch);
      const { key, repository_id } = await rpcOk<Grant>(socketPath, supervisor, open);
      expect(repository_id).toBe('100');
      expect(await rpcOk(socketPath, key, roster)).toMatchObject({ targets: [{ seat: orch.assignment }] });
      expect(await rpc(socketPath, supervisor, { op: 'grant_bbs_home' })).toMatchObject(denied);
      expect(await rpc(socketPath, orch.key, { op: 'bbs_context' })).toMatchObject(denied);
      expect(await rpc(socketPath, orch.key, { op: 'bbs_match', tags: ['tag'] })).toMatchObject(denied);
      expect(await rpcOk(socketPath, key, roster)).toMatchObject({ targets: [{ seat: orch.assignment }] });
      expect(service.bbsCache!.readScope()).toMatchObject({ registered: [], observed: [] });
      expect(existsSync(join(daemon.paths.directory, 'bbs.json'))).toBe(false);

      const getGate = join(daemon.home, 'remote-change');
      writeHcConfig(fakes.hcConfig, { terminals: [terminal], getGate });
      const pending = rpc(socketPath, key, feedback(orch));
      try {
        await waitForValue(() => existsSync(getGate + '.started'));
        remote('set-url', 'origin', 'https://github.com/example/other.git');
      } finally { writeFileSync(getGate, ''); }
      expect(await pending).toMatchObject(unbound);
      expect(service.readBbsCounts('100')?.unread).toBe(0);
      remote('set-url', 'origin', origin);
      expect(await rpc(socketPath, key, roster)).toMatchObject(unbound);
      const reopened = await rpcOk<Grant>(socketPath, supervisor, open);
      expect(reopened.key).not.toBe(key);
      writeHcConfig(fakes.hcConfig, { terminals: [] });
      expect(await rpcOk(socketPath, reopened.key, roster)).toEqual({ targets: [] });
      writeHcConfig(fakes.hcConfig, { terminals: [terminal] });
      expect(await rpcOk(socketPath, reopened.key, roster)).toMatchObject({ targets: [{ seat: orch.assignment }] });
      writeHcConfig(fakes.hcConfig, { terminals: [] });
      expect(await rpc(socketPath, reopened.key, feedback(orch))).toMatchObject({ ok: false, error: 'mail_assignment_not_current' });
      writeHcConfig(fakes.hcConfig, { terminals: [terminal] });
      expect(await rpc(socketPath, reopened.key, roster)).toMatchObject(unbound);
    });
  });

  test('maps one navigation id and returns only live, uniquely bound orchestrator and worker targets', async () => {
    const { daemon, fakes, bbs, fixture, mapping, socketPath, terminal } = setup();
    await withService(daemon, { bbs }, async () => {
      const supervisor = daemon.supervisorKey();
      const orch = await rpcOk<Registered>(socketPath, supervisor, pane);
      const worker = { op: 'register_assignment', repository_id: '100', role: 'worker', thread_id: 'issue:45', hc_address: 't2' };
      const launch = await rpcOk<Registered>(socketPath, supervisor, worker);
      const bound = await rpcOk<Pick<Registered, 'assignment'>>(socketPath, launch.key,
        { op: 'bind_session', session_id: 'worker-native', host: 'codex', source: 'startup' });
      const rejected = [
        { role: 'gatekeeper', thread_id: 'pr:45:reviewer' }, { session_id: undefined }, { repository_id: '101' },
        { session_id: 'dead' }, { session_id: 'wrong-label' }, { native_session_id: '../path' }, { host: null },
      ];
      for (const [index, change] of rejected.entries()) {
        await rpcOk(socketPath, supervisor, { ...worker, thread_id: 'issue:' + index, hc_address: 't' + (index + 3),
          host: 'claude', session_id: 'other-' + index, ...change });
      }
      writeHcConfig(fakes.hcConfig, { terminals: [
        terminal, { address: 't2', name: 'fr-w-45', state: 'live', labels: workerTerminalLabels('100'),
          ...foreground(terminal.cwd, 'codex', 20) },
        ...rejected.map((_, i) => ({ address: 't' + (i + 3), state: i === 3 ? 'finished' : 'live',
          name: 'fr-w-' + i, ...foreground(terminal.cwd, 'claude', 30 + i * 2),
          labels: { ...workerTerminalLabels(i === 4 ? '101' : '100'), 'repo-harness.issue': String(i) } })),
      ] });
      await bindHost(socketPath, orch);
      // The worker bound before its pane existed, so it has no host. Its next bind records one.
      await rpcOk(socketPath, launch.key, { op: 'bind_session', session_id: 'worker-native', host: 'codex', source: 'resume' });
      for (const request of [
        { op: grant.op, repository_id: '100' }, { ...grant, repository_id: '101' }, { ...grant, operator_repository_id: '100' },
        { ...grant, path: '/other' }, { ...grant, role: 'supervisor' },
      ]) expect(await rpc(socketPath, supervisor, request)).toMatchObject(invalid);
      expect(await rpc(socketPath, supervisor, { ...grant, operator_repository_id: 'repo_2222222222222222' })).toMatchObject(denied);
      mapping.set('101', operator);
      expect(await rpc(socketPath, supervisor, grant)).toMatchObject(denied);
      mapping.set('101', 'repo_1111111111111111');
      const { key, expires_at } = await rpcOk<Grant>(socketPath, supervisor, grant);
      expect(Buffer.from(key, 'base64url')).toHaveLength(32);
      expect(expires_at).toBeGreaterThan(Date.now());
      expect(expires_at).toBeLessThanOrEqual(Date.now() + 300_000);
      expect(await mailboxClientRequestAsync(daemon.env, key, roster)).toEqual({ ok: true, result: { targets: [
        { seat: orch.assignment, host: 'pi', native_session_id: 'native-1', hc_address: 't1' },
        { seat: bound.assignment, host: 'codex', native_session_id: 'worker-native', hc_address: 't2' },
      ] } });
      expect(fixture.probes).toEqual([['100'], ['100'], ['100']]);
      expect(fixture.reads).toEqual([]);
      const home = await rpcOk<Grant>(socketPath, supervisor, { op: 'grant_bbs_home' });
      for (const caller of [orch.key, launch.key, home.key, supervisor]) {
        for (const request of [roster, revoke, feedback(orch), ...(caller === supervisor ? [] : [grant])]) {
          expect(await rpc(socketPath, caller, request)).toMatchObject(denied);
        }
      }
      for (const op of ['bbs_home', 'revoke_bbs_home', 'grant_bbs_home', 'grant_conversation', 'watch_attention',
        'send_notice', 'record_wake', 'claim_wake', 'action_event', 'process_message',
        'read_delivery', 'read', 'inspect_message', 'acknowledge', 'list_inbox', 'send', 'bind_session', 'register_assignment']) {
        expect(await rpc(socketPath, key, { op })).toMatchObject(denied);
      }
      for (const extra of [{ path: 'x' }, { repository_id: '101' }, { host: 'pi' }, { thread_id: 'issue:45' }, { session_id: 'x' }]) {
        expect(await rpc(socketPath, key, { ...roster, ...extra })).toMatchObject(invalid);
      }
      expect(await rpc(socketPath, key, { ...revoke, key: home.key })).toMatchObject(invalid);
      await rpcOk(socketPath, launch.key, { op: 'bind_session', source: 'clear', session_id: 'changed' });
      expect(await rpc(socketPath, key, roster)).toMatchObject(unbound);
      await rpcOk(socketPath, home.key, { op: 'bbs_home' });
    });
  });

  test('lists only the reports that workers sent to the exact current orchestrator session, without their bodies', async () => {
    const { daemon, bbs, socketPath } = setup();
    await withService(daemon, { bbs }, async service => {
      const supervisor = daemon.supervisorKey();
      const { hc_address, ...unplaced } = pane;
      const orch = await rpcOk<Registered>(socketPath, supervisor, { ...unplaced, native_session_id: undefined, session_id: undefined, hc_address });
      const seat = (role: Registered['assignment']['role'], thread_id: string, repository_id = '100') =>
        register(socketPath, supervisor, { repository_id, role, thread_id, session_id: `${thread_id}-session` });
      const worker = await seat('worker', 'issue:45');
      const foreign = await seat('orchestrator', 'orchestrator', '101');
      const send = (from: Registered, message_id: string, purpose = 'report', repository_id = '100') => rpcOk(socketPath, from.key, { op: 'send',
        message_id, recipient: { repository_id, thread_id: 'orchestrator', role: 'orchestrator' }, purpose, body: 'secret body' });
      await send(worker, 'before-bind');
      const bind = (session_id: string) => rpcOk<Pick<Registered, 'assignment'>>(socketPath, orch.key,
        { op: 'bind_session', source: 'clear', session_id, host: 'pi', hc_address });
      await bind('first');
      await send(worker, 'first-session');
      const { assignment } = await bind('second');
      await send(worker, 'second-session');
      await send(worker, 'void');
      await rpcOk(socketPath, worker.key, { op: 'supersede_message', message_id: 'void' });
      await send(await seat('gatekeeper', 'pr:9:reviewer'), 'review', 'review_result');
      await send(await seat('worker', 'issue:7', '101'), 'foreign', 'report', '101');
      expect(service.sendBoardNotice('100', hc_address, 'notice', { role: 'orchestrator' })).toEqual({ status: 'sent' });

      const { key } = await rpcOk<Grant>(socketPath, supervisor, grant);
      const request = { op: 'conversation_reports', expected_assignment_id: assignment.assignment_id, expected_session_id: assignment.session_id };
      const row = (message_id: string) => ({ message_id, thread_id: 'issue:45', created_at: expect.any(String) });
      const reports = [row('second-session'), row('before-bind')];
      expect(await rpcOk(socketPath, key, request)).toEqual({ reports });
      // A closed seat is replaced or gone. Its report keeps the thread.
      await seat('worker', 'issue:45');
      const reopened = await rpcOk<Grant>(socketPath, supervisor, grant);
      expect(await rpcOk(socketPath, reopened.key, request)).toEqual({ reports });

      for (const change of [{ expected_session_id: 'first' }, {
        expected_assignment_id: foreign.assignment.assignment_id, expected_session_id: foreign.assignment.session_id,
      }]) expect(await rpc(socketPath, reopened.key, { ...request, ...change })).toMatchObject(denied);
      for (const change of [{ expected_session_id: undefined }, { repository_id: '101' }, { cursor: 0 }]) {
        expect(await rpc(socketPath, reopened.key, { ...request, ...change })).toMatchObject(invalid);
      }
      const home = await rpcOk<Grant>(socketPath, supervisor, { op: 'grant_bbs_home' });
      for (const caller of [orch.key, home.key, supervisor]) expect(await rpc(socketPath, caller, request)).toMatchObject(denied);
      expect(await rpc(socketPath, key, request)).toMatchObject(unbound);
    });
  });

  test('feedback uses ordinary deduplicated recipient mail and never accepts a destination or an authority field', async () => {
    const { daemon, bbs, socketPath } = setup();
    await withService(daemon, { bbs, wake: { mailDebounceMs: 20 } }, async service => {
      const supervisor = daemon.supervisorKey();
      const orch = await rpcOk<Registered>(socketPath, supervisor, pane);
      await bindHost(socketPath, orch);
      const other = await register(socketPath, supervisor, { ...bbsSeat, repository_id: '101' });
      const { key, repository_id } = await rpcOk<Grant>(socketPath, supervisor, grant);
      expect(repository_id).toBe('100');
      const request = feedback(orch);
      const { body, message_id } = request;
      for (const change of [
        { recipient: other.assignment }, { repository_id: '101' }, { purpose: 'report' }, { sender: 'supervisor' },
        { sender_assignment_id: 'supervisor' }, { sender_session_id: 'supervisor' }, { answer: true },
        { expected_assignment_id: undefined }, { expected_session_id: undefined }, { message_id: undefined },
        { body: ' \t' }, { body: 'a\0b' }, { body: '界'.repeat(1366) },
      ]) expect(await rpc(socketPath, key, { ...request, ...change })).toMatchObject(invalid);
      expect(await rpc(socketPath, key, { ...request, message_id: '/bad' })).toMatchObject({ error: 'mail_message_id_invalid' });
      for (const change of [{ expected_session_id: 'stale' }, { expected_assignment_id: other.assignment.assignment_id }]) {
        expect(await rpc(socketPath, key, { ...request, ...change })).toMatchObject(denied);
      }
      const reservation = service.reserveOrchestratorRelaunch(orch.assignment.assignment_id);
      expect(reservation.status).toBe('reserved');
      expect(await rpc(socketPath, key, request)).toMatchObject({ error: 'mail_recipient_relaunching' });
      if (reservation.status === 'reserved') reservation.cancel();
      const before = await rpcOk<DeliverySnapshot>(socketPath, supervisor, { op: 'read_delivery' });
      expect(await mailboxClientRequestAsync(daemon.env, key, request)).toEqual({ ok: true, result: { message_id, state: 'queued' } });
      const wake = await waitForValue(() => wakeSnapshot(daemon).wakes.find(w => w.message_id === message_id));
      expect(await rpcOk(socketPath, key, request)).toEqual({ message_id, state: 'queued' });
      expect(await rpc(socketPath, key, { ...request, body: 'different' })).toMatchObject({ error: 'mail_message_conflict' });
      const inbox = await rpcOk<MessageList>(socketPath, orch.key, { op: 'list_inbox' });
      expect(inbox.messages).toHaveLength(1);
      expect(inbox.messages[0]).not.toHaveProperty('body');
      expect(inbox.messages[0]).toMatchObject({ message_id, purpose: 'feedback', sender_assignment_id: 'desktop-feedback',
        sender_role: null, sender_thread_id: null, recipient: { repository_id, assignment_id: orch.assignment.assignment_id } });
      expect(await rpcOk(socketPath, orch.key, { op: 'read', message_id })).toMatchObject({
        body, sender_session_id: 'desktop-feedback', recipient_session_id: orch.assignment.session_id,
      });
      for (const op of ['read', 'inspect_message', 'acknowledge', 'supersede_message']) {
        expect(await rpc(socketPath, other.key, { op, message_id })).toMatchObject(denied);
      }
      expect(await rpcOk(socketPath, supervisor, { op: 'inspect_message', message_id })).toEqual({ exists: true, state: 'queued' });
      // A notice with identical text must not coalesce with ordinary feedback waiting for its first wake.
      expect(service.sendBoardNotice(repository_id, pane.hc_address, body, { role: 'orchestrator' })).toEqual({ status: 'sent' });
      const notices = await rpcOk<MessageList>(socketPath, orch.key, { op: 'list_inbox', cursor: inbox.cursor });
      expect(notices.messages).toHaveLength(1);
      expect(notices.messages[0]).toMatchObject({ sender_assignment_id: 'supervisor', purpose: 'report' });
      expect(await rpcOk(socketPath, orch.key, { op: 'claim_wake' })).toEqual({
        wake_id: wake.wake_id, message_id, text: '[rh-wake]', mode: 'native', reason: null,
      });
      await rpcOk(socketPath, orch.key, { op: 'acknowledge', message_id });
      await rpcOk(socketPath, orch.key, { op: 'process_message', message_id });
      expect(await rpcOk(socketPath, key, request)).toEqual({ message_id, state: 'processed' });
      expect((await rpcOk<DeliverySnapshot>(socketPath, supervisor, { op: 'read_delivery' })).actions).toEqual(before.actions);
    });
  });

  test('the service queues feedback for an orchestrator launched with an issue or PR label until its host exits', async () => {
    const { daemon, fakes, bbs, socketPath, terminal } = setup();
    await withService(daemon, { bbs }, async () => {
      const supervisor = daemon.supervisorKey();
      for (const item of [{ issue: '11' }, { pr: '12' }, { issue: '11', pr: '12' }]) {
        const launch = { repositoryId: pane.repository_id, ...item };
        const orch = await rpcOk<Registered>(socketPath, supervisor, { ...pane, ...launchMailboxAddress('orchestrator', launch) });
        const labeled = { ...terminal, labels: seatLabels('orchestrator', launch) };
        writeHcConfig(fakes.hcConfig, { terminals: [labeled] });
        await bindHost(socketPath, orch);
        const { key } = await rpcOk<Grant>(socketPath, supervisor, grant);
        expect(await rpcOk(socketPath, key, roster)).toMatchObject({ targets: [{ seat: orch.assignment }] });
        const request = feedback(orch);
        expect(await rpcOk(socketPath, key, request)).toEqual({ message_id: request.message_id, state: 'queued' });
        // The same host started by hand in the leftover login shell is another process and never bound.
        writeHcConfig(fakes.hcConfig, { terminals: [{ ...labeled, foreground: { ...labeled.foreground, pid: labeled.foreground.pid + 1000 } }] });
        expect(await rpc(socketPath, key, feedback(orch))).toMatchObject({ ok: false, error: 'mail_assignment_not_current' });
        // The refusal ended that grant. A new one still sees no target while the leftover shell is in front.
        const reopened = await rpcOk<Grant>(socketPath, supervisor, grant);
        expect(await rpcOk(socketPath, reopened.key, roster)).toEqual({ targets: [] });
        const shell = { ...labeled.foreground, argv: ['/bin/zsh', '-li'] };
        writeHcConfig(fakes.hcConfig, { terminals: [{ ...labeled, foreground: shell }] });
        expect(await rpc(socketPath, reopened.key, feedback(orch))).toMatchObject({ ok: false, error: 'mail_assignment_not_current' });
        expect((await rpcOk<MessageList>(socketPath, orch.key, { op: 'list_inbox' })).messages).toMatchObject([{ message_id: request.message_id }]);
      }
    });
  });

  test('expiry, explicit revocation and restart end access on existing and new connections', async () => {
    const { daemon, bbs, socketPath } = setup();
    let outstanding = '';
    await withService(daemon, { bbs }, async () => {
      const supervisor = daemon.supervisorKey();
      for (const expire of [false, true]) {
        const { key, expires_at } = await rpcOk<Grant>(socketPath, supervisor, grant);
        const connection = await connectedRpc(socketPath, key);
        const clock = expire ? spyOn(Date, 'now').mockReturnValue(expires_at) : null;
        try {
          if (!expire) expect(await rpcOk(socketPath, key, revoke)).toBeNull();
          expect(await connection.request(roster)).toMatchObject(unbound);
        } finally { clock?.mockRestore(); connection.close(); }
        expect(await rpc(socketPath, key, roster)).toMatchObject(unbound);
      }
      outstanding = (await rpcOk<Grant>(socketPath, supervisor, grant)).key;
    });
    await withService(daemon, { bbs }, async () => {
      expect(await rpc(socketPath, outstanding, roster)).toMatchObject(unbound);
    });
  });

  test('rechecks the registration, revision, mapping and checkout during issuance and feedback', async () => {
    const { daemon, bbs, socketPath, fixture, mapping } = setup();
    const original = fixture.scope;
    const replacement = { ...bbsRepo, registration_id: 'new' };
    let onRevoke!: (id: string) => void;
    await withService(daemon, { openBbsCache(input) { onRevoke = input.onRevoke; return bbs; } }, async service => {
      const supervisor = daemon.supervisorKey();
      const orch = await rpcOk<Registered>(socketPath, supervisor, pane);
      const verify = bbs.verifyCheckouts;
      const changes: Array<() => void | false> = [
        () => { fixture.scope = { ...original, authorizationRevision: 2 }; },
        () => { fixture.scope = { ...original, registered: [] }; },
        () => { mapping.set('101', operator); },
        () => { fixture.scope = { ...original, registered: [replacement], observed: [replacement] }; },
        () => { mapping.set('100', 'repo_2222222222222222'); },
        () => { onRevoke('100'); },
        () => false,
      ];
      for (const change of changes) {
        const invalidate: MailboxBbsPort['verifyCheckouts'] = async ids => change() === false ? [] : ids;
        bbs.verifyCheckouts = invalidate;
        expect(await rpc(socketPath, supervisor, grant)).toMatchObject(denied);
        fixture.scope = original;
        mapping.set('100', operator);
        mapping.set('101', 'repo_1111111111111111');
        bbs.verifyCheckouts = verify;
        const fresh = await rpcOk<Grant>(socketPath, supervisor, grant);
        bbs.verifyCheckouts = invalidate;
        expect(await rpc(socketPath, fresh.key, feedback(orch))).toMatchObject(unbound);
        fixture.scope = original;
        mapping.set('100', operator);
        mapping.set('101', 'repo_1111111111111111');
        bbs.verifyCheckouts = verify;
        expect(await rpc(socketPath, fresh.key, roster)).toMatchObject(unbound);
      }
      expect(service.readBbsCounts('100')?.unread).toBe(0);
    });
  });

  test('the reader discards a pre-clear snapshot even without the socket grant revocation guard', async () => {
    const { daemon, fakes, terminal } = setup();
    const store = new MailboxStore(':memory:');
    try {
      const assignment_id = randomUUID();
      store.registerAssignment({ ...pane, host: 'pi', assignment_id, created_at: new Date().toISOString() }, 'synthetic-digest');
      const read = createConversationReader(store, daemon.env);
      await read.bound(store.findActiveTarget(assignment_id, pane.session_id)!);
      expect(await read(pane.repository_id, false, new AbortController().signal)).toMatchObject([{ seat: { assignment_id } }]);
      const getGate = join(daemon.home, 'clear-during-get');
      writeHcConfig(fakes.hcConfig, { terminals: [terminal], getGate });
      const pending = read(pane.repository_id, false, new AbortController().signal);
      try {
        await waitForValue(() => existsSync(getGate + '.started'));
        store.bindSession(assignment_id, 'after-clear');
      } finally { writeFileSync(getGate, ''); }
      expect(await pending).toEqual([]);
      await read.bound(store.findActiveTarget(assignment_id, 'after-clear')!);
      expect(await read(pane.repository_id, false, new AbortController().signal)).toMatchObject([
        { seat: { assignment_id, session_id: 'after-clear' }, native_session_id: 'after-clear' },
      ]);
    } finally { store.close(); }
  });

  test('a late live-pane check cannot send after session replacement, redispatch or grant loss', async () => {
    const { daemon, fakes, bbs, socketPath, terminal } = setup();
    await withService(daemon, { bbs }, async service => {
      const supervisor = daemon.supervisorKey();
      for (const loss of ['clear', 'redispatch', 'revoke']) {
        const orch = await rpcOk<Registered>(socketPath, supervisor, pane);
        const { key } = await rpcOk<Grant>(socketPath, supervisor, grant);
        const getGate = join(daemon.home, loss);
        writeHcConfig(fakes.hcConfig, { terminals: [terminal], getGate });
        const pending = rpc(socketPath, key, feedback(orch));
        try {
          await waitForValue(() => existsSync(getGate + '.started'));
          if (loss === 'clear') await rpcOk(socketPath, orch.key, { op: 'bind_session', source: 'clear', session_id: 'new' });
          else if (loss === 'redispatch') await rpcOk(socketPath, supervisor, pane);
          else await rpcOk(socketPath, key, revoke);
        } finally { writeFileSync(getGate, ''); }
        expect(await pending).toMatchObject(unbound);
        expect(await rpc(socketPath, key, roster)).toMatchObject(unbound);
        expect(service.readBbsCounts('100')?.unread).toBe(0);
      }
    });
  });
});

describe('mailbox BBS access', () => {
  const denied = { ok: false, error: 'mail_scope_denied' };
  const invalid = { ok: false, error: 'mail_request_invalid' };
  const unbound = { ok: false, error: 'mail_caller_unbound' };
  const grant = { op: 'grant_bbs_home' };
  const home = { op: 'bbs_home' };
  const revoke = { op: 'revoke_bbs_home' };
  const context = { op: 'bbs_context', since: 'A0._-:pinned' };
  const match = { op: 'bbs_match', tags: ['Board', 'exact-tag'] };
  type Grant = { key: string; expires_at: number };

  test('opens the producer under the daemon lock and serves its read port only', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const { bbs, fixture } = bbsFixture();
    let closed: StartedMailboxService | undefined;
    let refresh: (() => void) | undefined;
    let opens = 0;
    await withService(daemon, {
      openBbsCache({ env, lock }) {
        opens++;
        expect(env).toBe(daemon.env);
        expect(Object.keys(lock)).toEqual(['assertOwned']);
        lock.assertOwned();
        return { ...bbs, refresh: () => lock.assertOwned() };
      },
    }, async service => {
      closed = service;
      refresh = service.bbsCache!.refresh;
      refresh();
      await expect(startMailboxService(daemon.env, { openBbsCache() { opens++; return bbs; } }))
        .rejects.toMatchObject({ code: 'mailbox_daemon_running' });
      expect(opens).toBe(1);
      const seat = await register(socketPath, daemon.supervisorKey(), bbsSeat);
      await rpcOk(socketPath, seat.key, context);
      expect(fixture.reads).toEqual([['context', '100', context.since]]);
      expect(await rpc(socketPath, daemon.supervisorKey(), { op: 'refresh' })).toMatchObject(invalid);
    });
    expect(closed!.bbsCache).toBeNull();
    expect(refresh!).toThrow();
  });

  test('an explicit port skips the factory and a failed cache open preserves mailbox history and delivery', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const { bbs } = bbsFixture();
    let opens = 0;
    function openBbsCache(): never { opens++; throw new Error('private cache path'); }
    let seatKey = '';
    const message_id = 'cache-offline';
    await withService(daemon, { bbs, openBbsCache }, async service => {
      expect(service.bbsCache).toBeNull();
      const supervisor = daemon.supervisorKey();
      seatKey = (await register(socketPath, supervisor, bbsSeat)).key;
      await rpcOk(socketPath, seatKey, context);
      expect(opens).toBe(0);
      const worker = await register(socketPath, supervisor, { ...bbsSeat, thread_id: 'issue:4', role: 'worker' });
      await rpcOk(socketPath, worker.key, {
        op: 'send', message_id, purpose: 'report', body: 'queued before restart',
        recipient: { repository_id: '100', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' },
      });
    });
    await withService(daemon, { openBbsCache }, async service => {
      expect(opens).toBe(1);
      expect(service.bbsCache).toBeNull();
      const unavailable = { id: 1, ok: false, error: 'bbs_not_ready' };
      expect(await rpc(socketPath, seatKey, context)).toEqual(unavailable);
      expect(await rpc(socketPath, daemon.supervisorKey(), grant)).toEqual(unavailable);
      expect(await rpcOk(socketPath, seatKey, { op: 'read', message_id })).toMatchObject({ body: 'queued before restart' });
      expect(await rpcOk(socketPath, seatKey, { op: 'acknowledge', message_id })).toMatchObject({ state: 'acknowledged' });
    });
  });

  test('checks the current seat before scope or data and keeps the cursor and tags intact', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const { bbs, fixture } = bbsFixture();
    const match = { op: 'bbs_match', tags: ['Board', 'exact-tag', '𐐀'.repeat(64)] };
    await withService(daemon, { bbs }, async () => {
      const supervisor = daemon.supervisorKey();
      const seat = await register(socketPath, supervisor, bbsSeat);
      const worker = await register(socketPath, supervisor, { ...bbsSeat, thread_id: 'issue:4', role: 'worker' });
      const reviewer = await register(socketPath, supervisor, { ...bbsSeat, thread_id: 'pr:6', role: 'gatekeeper' });
      for (const key of [supervisor, worker.key, reviewer.key]) {
        for (const request of [context, match]) expect(await rpc(socketPath, key, request)).toMatchObject(denied);
      }
      for (const request of [grant, home, revoke]) expect(await rpc(socketPath, seat.key, request)).toMatchObject(denied);
      for (const request of [
        { ...context, repository_id: '101' }, { ...context, since: 4 }, { ...context, since: '' },
        { ...context, since: 'a'.repeat(4097) }, { ...match, repository_id: '100' }, { ...match, body: 'message' },
        { ...match, path: '/private' }, { ...match, tags: [] }, { ...match, tags: ['free text'] }, { ...match, tags: [1] },
        ...['a'.repeat(65), 'a'.repeat(128), 'reports/cli', ' padded'].map(tag => ({ ...match, tags: [tag] })),
      ]) expect(await rpc(socketPath, seat.key, request)).toMatchObject(invalid);
      expect(fixture.scopes).toBe(0);
      expect(fixture.probes).toEqual([]);
      const connection = await connectedRpc(socketPath, seat.key);
      try {
        const page = { repository_id: '100', freshness: 'unknown', records: [], cursor: 'v1.100.next.0', more: false };
        expect((await connection.request({ op: 'bbs_context' })).result).toEqual(page);
        expect((await connection.request(context)).result).toEqual(page);
        expect((await connection.request(match)).result).toEqual({
          repository_id: '100', freshness: 'unknown', judgment_required: true, suggestions: [],
        });
        await rpcOk(socketPath, seat.key, { op: 'bind_session', source: 'clear', session_id: 'second' });
        const prior = fixture.scopes;
        expect(await connection.request(context)).toMatchObject(unbound);
        expect(await connection.request(match)).toMatchObject(unbound);
        expect(fixture.scopes).toBe(prior);
      } finally { connection.close(); }
      await register(socketPath, supervisor, { ...bbsSeat, session_id: 'redispatched' });
      expect(await rpc(socketPath, seat.key, context)).toMatchObject(unbound);
      expect(fixture.reads).toEqual([['context', '100', undefined], ['context', '100', context.since], ['match', '100', match.tags]]);
      expect(fixture.probes).toEqual([['100'], ['100'], ['100']]);
      expect((await rpcOk<DeliverySnapshot>(socketPath, supervisor, { op: 'read_delivery' })).wakes).toEqual([]);
    });
  });

  test('an in-flight checkout read holds no sibling and cannot project after redispatch or grant revocation', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const { bbs, fixture } = bbsFixture();
    fixture.scope = { ...fixture.scope, observed: [bbsRepo, bbsOther] };
    await withService(daemon, { bbs }, async () => {
      const supervisor = daemon.supervisorKey();
      const seat = await register(socketPath, supervisor, bbsSeat);
      const other = await register(socketPath, supervisor, { ...bbsSeat, repository_id: '101' });
      const desktop = await rpcOk<Grant>(socketPath, supervisor, grant);
      const checkingSeat = Promise.withResolvers<void>();
      const checkingHome = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      bbs.verifyCheckouts = async ids => {
        if (ids.includes('100')) {
          (ids.length === 1 ? checkingSeat : checkingHome).resolve();
          await resume.promise;
        }
        return ids;
      };
      const page = rpc(socketPath, seat.key, context);
      const summary = rpc(socketPath, desktop.key, home);
      await Promise.all([checkingSeat.promise, checkingHome.promise]);
      try {
        await rpcOk(socketPath, other.key, match);
        await register(socketPath, supervisor, { ...bbsSeat, session_id: 'replacement' });
        await rpcOk(socketPath, desktop.key, revoke);
      } finally { resume.resolve(); }
      expect(await page).toEqual({ id: 1, ...unbound });
      expect(await summary).toEqual({ id: 1, ...unbound });
      expect(fixture.reads).toEqual([['match', '101', match.tags]]);
    });
  });

  test('disconnect aborts the checkout probe and retires the interrupted Desktop grant', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const { bbs, fixture } = bbsFixture();
    await withService(daemon, { bbs }, async () => {
      const desktop = await rpcOk<Grant>(socketPath, daemon.supervisorKey(), grant);
      const checking = Promise.withResolvers<void>();
      const cancelled = Promise.withResolvers<void>();
      bbs.verifyCheckouts = async (_ids, signal) => {
        checking.resolve();
        await once(signal, 'abort');
        cancelled.resolve();
        return [];
      };
      const connection = await connectedRpc(socketPath, desktop.key);
      const pending = connection.request(home).catch(() => null);
      await checking.promise;
      connection.close();
      await Promise.all([pending, cancelled.promise]);
      expect(await rpc(socketPath, desktop.key, home)).toMatchObject(unbound);
      expect(fixture.reads).toEqual([]);
    });
  });

  test('refuses unobserved or replaced registrations and withholds a projection across a revision change', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const { bbs, fixture } = bbsFixture();
    await withService(daemon, { bbs }, async () => {
      const supervisor = daemon.supervisorKey();
      const seat = await register(socketPath, supervisor, bbsSeat);
      const original = fixture.scope;
      fixture.scope = { ...original, observed: [bbsOther] };
      expect(await rpc(socketPath, seat.key, context)).toMatchObject(denied);
      fixture.scope = { ...original, registered: [{ ...bbsRepo, registration_id: 'replacement' }] };
      expect(await rpc(socketPath, seat.key, match)).toMatchObject(denied);
      expect(await rpc(socketPath, supervisor, grant)).toMatchObject(denied);
      expect(fixture.reads).toEqual([]);
      fixture.scope = original;
      const project = bbs.context;
      bbs.context = (id, since) => {
        fixture.scope = { ...original, authorizationRevision: 2 };
        return project(id, since);
      };
      expect(await rpc(socketPath, seat.key, context)).toEqual({ id: 1, ...denied });
    });
  });

  test('returns only approved projection failure codes', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const { bbs } = bbsFixture();
    await withService(daemon, { bbs }, async () => {
      const seat = await register(socketPath, daemon.supervisorKey(), bbsSeat);
      for (const code of ['bbs_cursor_invalid', 'bbs_cursor_expired', 'bbs_not_ready', 'private/path']) {
        bbs.context = () => { throw Object.assign(new Error('private details'), { code }); };
        expect(await rpc(socketPath, seat.key, context)).toEqual({
          id: 1, ok: false, error: code === 'private/path' ? 'mail_service_error' : code,
        });
      }
    });
  });

  test('issues a private home-only grant, never widens it and revokes it on an open connection', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const { bbs, fixture } = bbsFixture();
    fixture.scope = { ...fixture.scope, observed: [bbsRepo, { repository_id: '102', registration_id: 'unregistered' }] };
    await withService(daemon, { bbs }, async () => {
      const supervisor = daemon.supervisorKey();
      for (const request of [home, revoke]) expect(await rpc(socketPath, supervisor, request)).toMatchObject(denied);
      expect(await rpc(socketPath, supervisor, { ...grant, repository_ids: ['101'] })).toMatchObject(invalid);
      expect(fixture.scopes).toBe(0);
      const { key, expires_at } = await rpcOk<Grant>(socketPath, supervisor, grant);
      expect(Buffer.from(key, 'base64url').length).toBe(32);
      expect(expires_at).toBeGreaterThan(Date.now());
      const connection = await connectedRpc(socketPath, key);
      try {
        for (const request of [
          grant, context, match, { op: 'read', message_id: 'absent' }, { op: 'inspect_message', message_id: 'absent' },
          { op: 'list_execution_slots', repository_id: '100' }, { op: 'register_assignment' }, { op: 'watch_attention' },
          { op: 'send', purpose: 'feedback' }, { op: 'read_delivery' }, { op: 'acknowledge' }, { op: 'caller_assignment' },
          { op: 'process_message', message_id: 'absent' },
        ]) expect(await connection.request(request)).toMatchObject(denied);
        expect(await connection.request({ ...home, repository_id: '101' })).toMatchObject(invalid);
        expect(await connection.request({ ...revoke, key: 'other' })).toMatchObject(invalid);
        expect(fixture.reads).toEqual([]);
        fixture.scope = { ...fixture.scope, observed: [bbsRepo, bbsOther] };
        expect(await connection.request(home)).toEqual({ id: 1, ok: true, result: bbsHome([]) });
        const second = await rpcOk<Grant>(socketPath, supervisor, grant);
        expect(await rpcOk(socketPath, key, revoke)).toBeNull();
        expect(await connection.request(home)).toMatchObject(unbound);
        expect(await rpc(socketPath, key, home)).toMatchObject(unbound);
        await rpcOk(socketPath, second.key, home);
        expect(fixture.reads).toEqual([['home', ['100']], ['home', ['100', '101']]]);
      } finally { connection.close(); }
    });
  });

  test('permanently revokes grants on removal, changed registration identity or revision', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const { bbs, fixture } = bbsFixture();
    const original = fixture.scope;
    const replacement = { ...bbsRepo, registration_id: 'replacement' };
    await withService(daemon, { bbs }, async () => {
      for (const change of [
        { registered: [] }, { observed: [] }, { observed: [replacement], registered: [replacement] }, { authorizationRevision: 2 },
      ]) {
        const { key } = await rpcOk<Grant>(socketPath, daemon.supervisorKey(), grant);
        const connection = await connectedRpc(socketPath, key);
        try {
          await rpcOk(socketPath, key, home);
          fixture.scope = { ...original, ...change };
          expect(await connection.request(home)).toMatchObject(unbound);
          fixture.scope = original;
          expect(await rpc(socketPath, key, home)).toMatchObject(unbound);
        } finally { connection.close(); }
      }
      expect(fixture.reads).toHaveLength(4);
    });
  });

  test('expiry applies to existing sockets and a service restart forgets every grant', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const { bbs, fixture } = bbsFixture();
    let outstanding = '';
    await withService(daemon, { bbs }, async () => {
      const { key, expires_at } = await rpcOk<Grant>(socketPath, daemon.supervisorKey(), grant);
      const connection = await connectedRpc(socketPath, key);
      const clock = spyOn(Date, 'now').mockReturnValue(expires_at);
      try {
        expect(await connection.request(home)).toMatchObject(unbound);
      } finally {
        clock.mockRestore();
        connection.close();
      }
      expect(await rpc(socketPath, key, home)).toMatchObject(unbound);
      outstanding = (await rpcOk<Grant>(socketPath, daemon.supervisorKey(), grant)).key;
    });
    await withService(daemon, { bbs }, async () => {
      expect(await rpc(socketPath, outstanding, home)).toMatchObject(unbound);
      expect(fixture.reads).toEqual([]);
    });
  });
});

describe('mailbox Supervisor in-process ports', () => {
  test('readBbsCounts isolates repositories and retains old-session slots when relaunch supersedes unread mail', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    let closed: StartedMailboxService | undefined;
    await withService(daemon, { wake: { mailDebounceMs: 60_000 } }, async service => {
      closed = service;
      const supervisor = daemon.supervisorKey();
      expect(service.readBbsCounts('100')).toEqual({ unread: 0, active_assignments: 0, held_slots: 0 });
      expect(await rpc(socketPath, supervisor, { op: 'read_bbs_counts', repository_id: '100' }))
        .toMatchObject({ ok: false, error: 'mail_request_invalid' });
      for (const repository_id of ['100', '101']) {
        const pane = `pane-${repository_id}`;
        await rpcOk(socketPath, supervisor, { op: 'register_assignment', ...bbsSeat, repository_id, hc_address: pane });
        expect(service.sendBoardNotice(repository_id, pane, 'pending', { role: 'orchestrator' })).toEqual({ status: 'sent' });
      }
      const seat = await register(socketPath, supervisor, { ...bbsSeat, role: 'worker', thread_id: 'issue:4' });
      await rpcOk(socketPath, seat.key, {
        op: 'send', message_id: 'pending-report', purpose: 'report', body: 'worker report',
        recipient: { repository_id: '100', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' },
      });
      await rpcOk(socketPath, supervisor, { op: 'record_wake', wake_id: 'held', message_id: 'pending-report' });
      await rpcOk(socketPath, supervisor, { op: 'acquire_slot', wake_id: 'held' });
      expect(service.readBbsCounts('100')).toEqual({ unread: 2, active_assignments: 2, held_slots: 1 });
      expect(service.readBbsCounts('101')).toEqual({ unread: 1, active_assignments: 1, held_slots: 0 });
      await register(socketPath, supervisor, { ...bbsSeat, session_id: 'relaunched' });
      expect(await rpcOk(socketPath, seat.key, { op: 'inspect_message', message_id: 'pending-report' }))
        .toEqual({ exists: true, state: 'superseded' });
      expect(service.readBbsCounts('100')).toEqual({ unread: 0, active_assignments: 2, held_slots: 1 });
      expect(service.readExecutionSlots('100')).toMatchObject({
        status: 'observed', slots: [{ session_id: 'first', hc_address: 'pane-100', wake_id: 'held' }],
      });
    });
    expect(closed!.readBbsCounts('100')).toBeNull();
  });

  test('readOrchestratorBinding guards unprocessed mail across sessions of the canonical assignment', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    let closed: StartedMailboxService | null = null;
    const initialCheck = Promise.withResolvers<void>();
    // The initial check ends before any mail exists and the debounce outlasts the test, so only the requests below
    // acquire or release a slot.
    await withService(daemon, { wake: { mailDebounceMs: 60_000 }, reconcileDelivery: () => initialCheck.resolve() }, async service => {
      closed = service;
      await initialCheck.promise;
      const supervisor = daemon.supervisorKey();
      expect(service.readOrchestratorBinding('100')).toEqual({ status: 'observed', binding: null });
      const seat = await rpcOk<Registered>(socketPath, supervisor, {
        op: 'register_assignment', ...bbsSeat, host: 'pi', hc_address: 'test-pane', native_session_id: 'private',
      });
      const binding = {
        repository_id: '100', assignment_id: seat.assignment.assignment_id, session_id: 'first', host: 'pi', hc_address: 'test-pane',
      } as const;
      expect(service.readOrchestratorBinding('101')).toEqual({ status: 'observed', binding: null });
      expect(await rpc(socketPath, supervisor, { op: 'read_orchestrator_binding', repository_id: '100' }))
        .toMatchObject({ ok: false, error: 'mail_request_invalid' });
      expect(service.sendBoardNotice('100', 'test-pane', 'private notice', { role: 'orchestrator' })).toEqual({ status: 'sent' });
      expect(service.readOrchestratorBinding('100')).toEqual({ status: 'observed', binding: { ...binding, queued_mail: true } });
      const { messages } = await rpcOk<MessageList>(socketPath, seat.key, { op: 'list_messages' });
      const { message_id } = messages[0]!;
      await rpcOk(socketPath, supervisor, { op: 'record_wake', wake_id: 'held', message_id });
      const slot = await rpcOk<SlotRecord>(socketPath, supervisor, { op: 'acquire_slot', wake_id: 'held' });
      await rpcOk(socketPath, seat.key, { op: 'acknowledge', message_id });
      expect(service.readBbsCounts('100')).toEqual({ unread: 0, active_assignments: 1, held_slots: 1 });
      await rpcOk(socketPath, supervisor, { op: 'release_slot', wake_id: 'held', assignment_id: slot.assignment_id, session_id: slot.session_id });
      expect(service.readBbsCounts('100')).toEqual({ unread: 0, active_assignments: 1, held_slots: 0 });
      expect(service.readOrchestratorBinding('100')).toEqual({ status: 'observed', binding: { ...binding, queued_mail: true } });
      await rpcOk(socketPath, supervisor, { op: 'process_message', message_id });
      expect(service.readOrchestratorBinding('100')).toEqual({ status: 'observed', binding: { ...binding, queued_mail: false } });
      expect(service.sendBoardNotice('100', 'test-pane', 'more work', { role: 'orchestrator' })).toEqual({ status: 'sent' });
      await rpcOk(socketPath, seat.key, { op: 'bind_session', session_id: 'cleared', source: 'clear' });
      expect(service.readOrchestratorBinding('100')).toEqual({ status: 'observed', binding: {
        ...binding, session_id: 'cleared', queued_mail: true,
      } });
      const next = await register(socketPath, supervisor, { ...bbsSeat, session_id: 'second' });
      expect(service.readOrchestratorBinding('100')).toEqual({ status: 'observed', binding: {
        repository_id: '100', assignment_id: next.assignment.assignment_id, session_id: 'second', host: null, hc_address: null, queued_mail: false,
      } });
    });
    expect(closed!.readOrchestratorBinding('100')).toEqual({ status: 'unavailable', reason: 'mail_service_closed' });
  });

  describe('process_message from the orchestrator', () => {
    // The debounce outlasts each test and no seat has a host, so only the requests change a wake or a slot.
    const passive = { wake: { mailDebounceMs: 60_000 } };
    const complete = (message_id: string) => ({ op: 'process_message', message_id });
    const denied = { id: 1, ok: false, error: 'mail_scope_denied' };
    const refused = { id: 1, ok: false, error: 'mail_state_transition_refused' };
    const unbound = { id: 1, ok: false, error: 'mail_caller_unbound' };

    async function seats(daemon: MailboxDaemon) {
      const { socketPath } = daemon.paths;
      const supervisor = daemon.supervisorKey();
      const orchestrator = await register(socketPath, supervisor, bbsSeat);
      const worker = await register(socketPath, supervisor, { ...bbsSeat, role: 'worker', thread_id: 'issue:4' });
      const acknowledge = (key: string, message_id: string) => rpcOk(socketPath, key, { op: 'acknowledge', message_id });
      return {
        socketPath, supervisor, orchestrator, worker, acknowledge,
        send: (from: Registered, to: Registered, message_id: string, purpose = 'report') => rpcOk(socketPath, from.key, {
          op: 'send', message_id, purpose, body: 'private body',
          recipient: { repository_id: '100', thread_id: to.assignment.thread_id, role: to.assignment.role },
        }),
        state: async (message_id: string) =>
          (await rpcOk<{ state: string }>(socketPath, supervisor, { op: 'inspect_message', message_id })).state,
      };
    }

    test('ends an ACK-only relaunch hold after the last message and keeps the held slot', async () => {
      const daemon = makeDaemon();
      await withService(daemon, passive, async service => {
        const { socketPath, supervisor, orchestrator, worker, acknowledge, send, state } = await seats(daemon);
        const queuedMail = () => {
          const read = service.readOrchestratorBinding('100');
          return read.status === 'observed' ? read.binding?.queued_mail : read;
        };
        const reserve = () => service.reserveOrchestratorRelaunch(orchestrator.assignment.assignment_id);
        await send(worker, orchestrator, 'first');
        await send(worker, orchestrator, 'second');
        await rpcOk(socketPath, supervisor, { op: 'record_wake', wake_id: 'held', message_id: 'first' });
        await rpcOk(socketPath, supervisor, { op: 'acquire_slot', wake_id: 'held' });
        for (const message_id of ['first', 'second']) {
          await acknowledge(orchestrator.key, message_id);
          await rpcOk(socketPath, orchestrator.key, { op: 'read', message_id });
          expect(await state(message_id)).toBe('acknowledged');
        }
        const readDelivery = () => rpcOk<DeliverySnapshot & Pick<MessageList, 'messages'>>(socketPath, supervisor, { op: 'read_delivery' });
        const delivery = await readDelivery();
        expect(delivery.slots).toHaveLength(1);
        expect(queuedMail()).toBe(true);
        expect(reserve()).toEqual({ status: 'refused', reason: 'mail_queued' });

        expect(await rpc(socketPath, orchestrator.key, complete('first')))
          .toEqual({ id: 1, ok: true, result: { message_id: 'first', state: 'processed' } });
        expect(queuedMail()).toBe(true);
        expect(await rpcOk<unknown>(socketPath, orchestrator.key, complete('second'))).toEqual({ message_id: 'second', state: 'processed' });
        expect(queuedMail()).toBe(false);
        // Only the two message states differ: the wake, the slot and the actions stay as they were.
        expect(await readDelivery()).toEqual({
          ...delivery, messages: delivery.messages.map(message => ({ ...message, state: 'processed' })),
        });
        expect(reserve()).toMatchObject({ status: 'reserved' });
      });
    });

    test('completes acknowledged mail only, once, and accepts no identity field', async () => {
      const daemon = makeDaemon();
      await withService(daemon, passive, async () => {
        const { socketPath, orchestrator, worker, acknowledge, send, state } = await seats(daemon);
        await send(worker, orchestrator, 'report');
        expect(await rpc(socketPath, orchestrator.key, complete('report'))).toEqual(refused);
        expect(await state('report')).toBe('queued');
        await acknowledge(orchestrator.key, 'report');
        const { assignment_id } = orchestrator.assignment;
        for (const extra of [{ assignment_id }, { recipient: orchestrator.assignment }, { state: 'processed' }]) {
          expect(await rpc(socketPath, orchestrator.key, { ...complete('report'), ...extra }))
            .toEqual({ id: 1, ok: false, error: 'mail_request_invalid' });
        }
        expect(await rpc(socketPath, orchestrator.key, complete('not an id')))
          .toEqual({ id: 1, ok: false, error: 'mail_message_id_invalid' });
        expect(await state('report')).toBe('acknowledged');
        await rpcOk(socketPath, orchestrator.key, complete('report'));
        expect(await rpc(socketPath, orchestrator.key, complete('report'))).toEqual(refused);
        expect(await state('report')).toBe('processed');
        await send(worker, orchestrator, 'void');
        await acknowledge(orchestrator.key, 'void');
        await rpcOk(socketPath, worker.key, { op: 'supersede_message', message_id: 'void' });
        expect(await rpc(socketPath, orchestrator.key, complete('void'))).toEqual(refused);
        expect(await state('void')).toBe('superseded');
      });
    });

    test('refuses other seats and gives a foreign message the reply of an unknown one', async () => {
      const daemon = makeDaemon();
      await withService(daemon, passive, async () => {
        const { socketPath, supervisor, orchestrator, worker, acknowledge, send, state } = await seats(daemon);
        const gatekeeper = await register(socketPath, supervisor, { ...bbsSeat, role: 'gatekeeper', thread_id: 'pr:5' });
        const other = await register(socketPath, supervisor, { ...bbsSeat, repository_id: '101' });
        await send(worker, orchestrator, 'report');
        await acknowledge(orchestrator.key, 'report');
        for (const seat of [worker, gatekeeper]) {
          const own = `own-${seat.assignment.role}`;
          await send(orchestrator, seat, own, 'coordinate');
          await acknowledge(seat.key, own);
          for (const message_id of [own, 'report', 'absent']) {
            expect(await rpc(socketPath, seat.key, complete(message_id))).toEqual(denied);
          }
          // The orchestrator sent this message and still cannot complete it for the recipient.
          expect(await rpc(socketPath, orchestrator.key, complete(own))).toEqual(denied);
          expect(await state(own)).toBe('acknowledged');
        }
        for (const message_id of ['report', 'absent']) expect(await rpc(socketPath, other.key, complete(message_id))).toEqual(denied);
        expect(await rpc(socketPath, orchestrator.key, complete('absent'))).toEqual(denied);
        expect(await state('report')).toBe('acknowledged');
      });
    });

    test('refuses an open connection after a session change or a replacement, and mail of the earlier assignment', async () => {
      const daemon = makeDaemon();
      await withService(daemon, passive, async () => {
        const { socketPath, supervisor, orchestrator, worker, acknowledge, send, state } = await seats(daemon);
        for (const message_id of ['before-clear', 'before-relaunch']) {
          await send(worker, orchestrator, message_id);
          await acknowledge(orchestrator.key, message_id);
        }
        const first = await connectedRpc(socketPath, orchestrator.key);
        try {
          await rpcOk(socketPath, orchestrator.key, { op: 'bind_session', session_id: 'cleared', source: 'clear' });
          expect(await first.request(complete('before-clear'))).toEqual(unbound);
          expect(await state('before-clear')).toBe('acknowledged');
        } finally { first.close(); }

        const cleared = await connectedRpc(socketPath, orchestrator.key);
        try {
          expect(await cleared.request(complete('before-clear')))
            .toEqual({ id: 1, ok: true, result: { message_id: 'before-clear', state: 'processed' } });
          const next = await register(socketPath, supervisor, { ...bbsSeat, session_id: 'relaunched' });
          for (const message_id of ['before-relaunch', 'absent']) expect(await cleared.request(complete(message_id))).toEqual(unbound);
          expect(await rpc(socketPath, orchestrator.key, complete('before-relaunch')))
            .toEqual({ ok: false, error: 'mail_caller_unbound' });
          expect(await rpc(socketPath, next.key, complete('before-relaunch'))).toEqual(denied);
          expect(await state('before-relaunch')).toBe('acknowledged');
        } finally { cleared.close(); }
      });
    });
  });

  test('a relaunch reservation refuses new mail across a service restart until the successor registers', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    const options = { wake: { mailDebounceMs: 60_000 } };
    const relaunching = { ok: false, error: 'mail_recipient_relaunching' };
    const pane = { op: 'register_assignment', ...bbsSeat, hc_address: 'pane' };
    const report = (message_id: string, body = 'report') => ({ op: 'send', message_id, purpose: 'report', body,
      recipient: { repository_id: '100', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' } });
    let worker!: Registered;
    let old!: Registered;
    await withService(daemon, options, async service => {
      const supervisor = daemon.supervisorKey();
      old = await rpcOk<Registered>(socketPath, supervisor, pane);
      worker = await register(socketPath, supervisor, { ...bbsSeat, role: 'worker', thread_id: 'issue:4' });
      const reserve = () => service.reserveOrchestratorRelaunch(old.assignment.assignment_id);
      const connected = await connectedRpc(socketPath, worker.key);
      try {
        expect(await connected.request(report('before'))).toMatchObject({ ok: true });
        expect(reserve()).toEqual({ status: 'refused', reason: 'mail_queued' });
        await rpcOk(socketPath, old.key, { op: 'acknowledge', message_id: 'before' });
        expect(reserve()).toEqual({ status: 'refused', reason: 'mail_queued' });
        await rpcOk(socketPath, supervisor, { op: 'process_message', message_id: 'before' });

        const cancelled = reserve();
        expect(await connected.request(report('after'))).toMatchObject(relaunching);
        if (cancelled.status === 'reserved') cancelled.cancel();
        expect(await connected.request(report('cancelled'))).toMatchObject({ ok: true });
        await rpcOk(socketPath, worker.key, { op: 'supersede_message', message_id: 'cancelled' });

        expect(reserve()).toMatchObject({ status: 'reserved' });
        expect(await connected.request(report('after'))).toMatchObject(relaunching);
        expect(service.sendBoardNotice('100', 'pane', 'notice', { role: 'orchestrator' }))
          .toMatchObject({ status: 'failed', reason: 'mail_recipient_relaunching' });
        expect(await connected.request(report('before'))).toMatchObject({ ok: true, result: { state: 'processed' } });
        expect(await connected.request(report('before', 'other'))).toMatchObject({ ok: false, error: 'mail_message_conflict' });
        expect(await connected.request({ op: 'inspect_message', message_id: 'after' })).toMatchObject({ result: { exists: false } });
      } finally {
        connected.close();
      }
    });
    await withService(daemon, options, async service => {
      expect(await rpc(socketPath, worker.key, report('after'))).toMatchObject(relaunching);
      const next = await rpcOk<Registered>(socketPath, daemon.supervisorKey(), { ...pane, session_id: 'second' });
      expect(service.reserveOrchestratorRelaunch(old.assignment.assignment_id)).toEqual({ status: 'refused', reason: 'mail_assignment_not_current' });
      expect(await rpcOk<MessageRecord>(socketPath, worker.key, report('after')))
        .toMatchObject({ state: 'queued', recipient: { assignment_id: next.assignment.assignment_id } });
      expect(service.sendBoardNotice('100', 'pane', 'notice', { role: 'orchestrator' })).toEqual({ status: 'sent' });
    });
  });

  test('worker threads retain distinct assignments at one pane and exclude other repositories, roles and replaced panes', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    await withService(daemon, {}, async service => {
      const supervisor = daemon.supervisorKey();
      const seat = { op: 'register_assignment', repository_id: 'repo', role: 'worker', hc_address: 'shared' };
      const worker = { ...seat, thread_id: 'issue:45:docs' };
      await rpcOk(socketPath, supervisor, { ...worker, hc_address: 'retired' });
      await rpcOk(socketPath, supervisor, worker);
      await rpcOk(socketPath, supervisor, { ...seat, thread_id: 'issue:45:tests' });
      await rpcOk(socketPath, supervisor, { ...seat, thread_id: 'issue:46', hc_address: null });
      await rpcOk(socketPath, supervisor, { ...seat, thread_id: 'issue:47', repository_id: 'other' });
      await rpcOk(socketPath, supervisor, { ...seat, thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' });
      expect(service.readWorkerThreads('repo')).toEqual({
        status: 'observed',
        threads: [
          { hc_address: 'shared', thread_id: 'issue:45:docs' },
          { hc_address: 'shared', thread_id: 'issue:45:tests' },
        ],
      });
      expect(service.readWorkerThreads('empty')).toEqual({ status: 'observed', threads: [] });
    });
  });

  test('a notice needs the exact worker thread or the canonical orchestrator at an unambiguous pane', async () => {
    const daemon = makeDaemon();
    const { socketPath } = daemon.paths;
    await withService(daemon, {}, async service => {
      const supervisor = daemon.supervisorKey();
      const seat = { op: 'register_assignment', repository_id: 'repo', hc_address: 'pane' };
      const worker = { role: 'worker', thread_id: 'issue:45:docs' } as const;
      const orchestrator = { role: 'orchestrator' } as const;
      const notice = (intent: Parameters<StartedMailboxService['sendBoardNotice']>[3]) =>
        service.sendBoardNotice('repo', 'pane', 'notice', intent);
      const assigned = await rpcOk<Registered>(socketPath, supervisor, { ...seat, ...worker });
      expect(notice({ role: 'worker' })).toMatchObject({ status: 'failed', reason: 'mail_request_invalid' });
      expect(notice(orchestrator)).toMatchObject({ status: 'failed', reason: 'mail_scope_denied' });
      expect(notice({ ...worker, thread_id: 'issue:45' })).toMatchObject({ status: 'failed', reason: 'mail_scope_denied' });
      expect(notice({ ...worker, thread_id: 'issue:45:tests' })).toMatchObject({ status: 'failed', reason: 'mail_scope_denied' });
      expect((await rpcOk<MessageList>(socketPath, assigned.key, { op: 'list_messages' })).messages).toEqual([]);
      expect(notice(worker)).toEqual({ status: 'sent' });
      await rpcOk(socketPath, supervisor, { ...seat, ...worker, hc_address: 'new-pane' });
      const current = await rpcOk<Registered>(socketPath, supervisor, { ...seat, ...orchestrator, thread_id: ORCHESTRATOR_THREAD_ID });
      expect(notice(worker)).toMatchObject({ status: 'failed', reason: 'mail_scope_denied' });
      expect(notice({ ...orchestrator, thread_id: worker.thread_id })).toMatchObject({ status: 'failed', reason: 'mail_request_invalid' });
      expect(notice(orchestrator)).toEqual({ status: 'sent' });
      expect(notice({ ...orchestrator, thread_id: ORCHESTRATOR_THREAD_ID })).toEqual({ status: 'sent' });
      expect((await rpcOk<MessageList>(socketPath, current.key, { op: 'list_messages' })).messages)
        .toEqual([expect.objectContaining({ sender_assignment_id: 'supervisor', sender_role: null, sender_thread_id: null })]);
      await rpcOk(socketPath, supervisor, { ...seat, ...worker, repository_id: 'other' });
      expect(notice(orchestrator)).toMatchObject({ status: 'failed', reason: 'mail_recipient_ambiguous' });
    });
  });

  test('a Board notice reaches only the one current seat at its address, with no seat author, and wakes it once', async () => {
    const daemon = makeDaemon();
    const fakes = installWakeFakes(daemon);
    const { paths } = daemon;
    const options = { wake: { mailDebounceMs: 30 } };
    const seat = { op: 'register_assignment', repository_id: 'repo', thread_id: 'issue:45', role: 'worker', host: 'claude', hc_address: 't1' };
    const intent = { role: 'worker', thread_id: seat.thread_id } as const;
    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'working') });
    const text = 'CI red on PR #7';
    let closed: StartedMailboxService | null = null;

    await withService(daemon, options, async (service) => {
      closed = service;
      const supervisor = daemon.supervisorKey();
      expect(service.sendBoardNotice('repo', 't1', text, intent)).toMatchObject({ status: 'failed', reason: 'mail_recipient_unbound' });
      const replaced = await rpcOk<Registered>(paths.socketPath, supervisor, { ...seat, session_id: 'old' });
      const worker = await rpcOk<Registered>(paths.socketPath, supervisor, { ...seat, session_id: 'current' });
      expect(service.sendBoardNotice('other', 't1', text, intent)).toMatchObject({ status: 'failed', reason: 'mail_recipient_unbound' });

      expect(service.sendBoardNotice('repo', 't1', text, intent)).toEqual({ status: 'sent' });
      // The busy seat has had no wake yet, so a repeat is the same delivery.
      expect(service.sendBoardNotice('repo', 't1', text, intent)).toEqual({ status: 'sent' });
      expect(await rpc(paths.socketPath, replaced.key, { op: 'list_messages' })).toMatchObject({ ok: false, error: 'mail_caller_unbound' });
      const { messages } = await rpcOk<MessageList>(paths.socketPath, worker.key, { op: 'list_messages' });
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        sender_assignment_id: 'supervisor', purpose: 'report', body: text, state: 'queued',
        recipient: { assignment_id: worker.assignment.assignment_id },
      });
      const message_id = messages[0]!.message_id;
      for (const op of ['inspect_message', 'supersede_message']) {
        expect(await rpc(paths.socketPath, worker.key, { op, message_id })).toMatchObject({ ok: false, error: 'mail_scope_denied' });
      }
      expect(await rpc(paths.socketPath, supervisor, {
        op: 'send', message_id: 'forged', recipient: { repository_id: 'repo', thread_id: 'issue:45', role: 'worker' }, purpose: 'report', body: text,
      })).toMatchObject({ ok: false, error: 'mail_scope_denied' });
      expect(countHc(fakes.hcLog, 'send')).toBe(0);
    });
    expect(closed!.sendBoardNotice('repo', 't1', text, intent)).toMatchObject({ status: 'failed', reason: 'mail_service_closed' });
    expect(closed!.readWorkerThreads('repo')).toEqual({ status: 'unavailable', reason: 'mail_service_closed' });
    expect(closed!.readExecutionSlots('repo')).toEqual({ status: 'unavailable', reason: 'mail_service_closed' });

    writeHcConfig(fakes.hcConfig, { terminal: terminalConfig(0, 'idle') });
    await withService(daemon, options, async (service) => {
      await waitForValue(() => wakeSnapshot(daemon).wakes.some(wake => wake.state === 'sent'));
      const sends = readLogLines(fakes.hcLog).map(line => JSON.parse(line) as string[]).filter(args => args[0] === 'send');
      expect(sends.map(args => args.slice(-2))).toEqual([['t1', '[rh-wake]']]);
      const leased = { status: 'observed', slots: [{ ...wakeSnapshot(daemon).slots[0]!, hc_address: 't1' }] };
      expect<unknown>(service.readExecutionSlots('repo')).toEqual(leased);
      expect(service.readExecutionSlots('other')).toEqual({ status: 'observed', slots: [] });

      // The notice had its wake, so a repeat is a new reminder.
      expect(service.sendBoardNotice('repo', 't1', text, intent)).toEqual({ status: 'sent' });
      expect(wakeSnapshot(daemon).messages).toHaveLength(2);

      const supervisor = daemon.supervisorKey();
      const next = await rpcOk<Registered>(paths.socketPath, supervisor, { ...seat, session_id: 'next', hc_address: 't2' });
      expect<unknown>(service.readExecutionSlots('repo')).toEqual(leased);
      const list = { op: 'list_execution_slots', repository_id: 'repo' };
      const orchestratorSeat = { repository_id: 'repo', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' } as const;
      const retired = await register(paths.socketPath, supervisor, { ...orchestratorSeat, session_id: 'retired' });
      const orchestrator = await register(paths.socketPath, supervisor, { ...orchestratorSeat, session_id: 'bound' });
      for (const key of [supervisor, orchestrator.key]) {
        expect(await rpc(paths.socketPath, key, list)).toEqual({ id: 1, ok: true, result: { slots: leased.slots } });
      }
      expect(await rpc(paths.socketPath, orchestrator.key, { ...list, repository_id: 'other' })).toMatchObject({ ok: false, error: 'mail_scope_denied' });
      expect(await rpc(paths.socketPath, next.key, list)).toMatchObject({ ok: false, error: 'mail_scope_denied' });
      expect(await rpc(paths.socketPath, retired.key, list)).toMatchObject({ ok: false, error: 'mail_caller_unbound' });
      await rpcOk(paths.socketPath, supervisor, { ...seat, thread_id: 'issue:46', session_id: 'second', hc_address: 't2' });
      expect(service.sendBoardNotice('repo', 't2', text, intent)).toMatchObject({ status: 'failed', reason: 'mail_recipient_ambiguous' });
    });
  });

  test('watch_attention runs once for a Supervisor connection and ends with that connection', async () => {
    const daemon = makeDaemon();
    const { paths } = daemon;
    const signals: AbortSignal[] = [];
    const request = { id: 3, op: 'watch_attention', repository_id: '100', parent: 9, mode: 'hold' };
    const watchAttention: NonNullable<MailboxServiceOptions['watchAttention']> = async (received, signal, readExecutionSlots) => {
      if (received.mode === 'finish') return;
      if (received.mode === 'refuse') throw new MailboxServiceError('mail_scope_denied');
      if (received.mode === 'crash') throw new Error('private detail');
      expect(received).toEqual(request);
      expect(readExecutionSlots('100')).toEqual({ status: 'observed', slots: [] });
      signals.push(signal);
      // The second watch ignores its signal.
      if (signals.length === 2) await new Promise<never>(() => {});
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    };
    const open = async () => {
      const connection = await openConnection(paths.socketPath);
      connection.socket.write(`${JSON.stringify({ op: 'authenticate', key: daemon.supervisorKey() })}\n`);
      expect(await readResponse(connection.lines)).toEqual({ ok: true });
      connection.socket.write(`${JSON.stringify(request)}\n`);
      return connection;
    };
    await withService(daemon, { watchAttention }, async (service) => {
      const worker = await register(paths.socketPath, daemon.supervisorKey(), {
        repository_id: '100', thread_id: 'issue:45', role: 'worker', session_id: 'worker',
      });
      expect(await rpc(paths.socketPath, worker.key, request)).toEqual({ id: 3, ok: false, error: 'mail_scope_denied' });
      const call = (mode: string) => rpc(paths.socketPath, daemon.supervisorKey(), { op: 'watch_attention', mode });
      expect(await call('finish')).toEqual({ id: 1, ok: true, result: null });
      expect(await call('refuse')).toEqual({ id: 1, ok: false, error: 'mail_scope_denied' });
      expect(await call('crash')).toEqual({ id: 1, ok: false, error: 'mail_service_error' });

      const first = await open();
      first.socket.write(`${JSON.stringify({ ...request, id: 4 })}\n`);
      expect(await readResponse(first.lines)).toEqual({ id: 4, ok: false, error: 'mail_request_invalid' });
      expect(signals.map(signal => signal.aborted)).toEqual([false]);
      first.close();
      await waitForValue(() => signals[0]!.aborted);

      const second = await open();
      await waitForValue(() => signals.length === 2);
      const closing = service.close();
      expect(signals[1]!.aborted).toBe(true);
      second.close();
      await closing;
      expect(signals[1]!.aborted).toBe(true);
    });
    await withService(daemon, {}, async () => {
      expect(await rpc(paths.socketPath, daemon.supervisorKey(), request)).toMatchObject({ ok: false, error: 'mail_request_invalid' });
    });
  });
});

describe('mailbox store schema version', () => {
  test('refuses another schema version with a clear code that names the database file', async () => {
    for (const version of [0, 99]) {
      const daemon = makeDaemon();
      const paths = mailboxServicePaths(daemon.env);
      mkdirSync(paths.directory, { recursive: true });
      const legacy = new Database(paths.databasePath);
      legacy.exec('CREATE TABLE legacy_rows (id INTEGER)');
      legacy.exec(`PRAGMA user_version = ${version};`);
      legacy.close();
      const result = await runSecondDaemon(daemon.env);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain('mailbox_database_version_unsupported');
      expect(result.output).toContain(paths.databasePath);
    }
  });

  test('sets the current schema version on a fresh database', async () => {
    const daemon = makeDaemon();
    await daemon.start();
    const database = new Database(daemon.paths.databasePath, { readonly: true });
    try {
      const row = database.query<{ user_version: number }, []>('PRAGMA user_version').get();
      expect(row?.user_version).toBe(MAILBOX_SCHEMA_VERSION);
    } finally {
      database.close();
    }
  });
});

describe('shadow advisories', () => {
  const digestA = `sha256:${'a'.repeat(64)}`;
  const digestB = `sha256:${'b'.repeat(64)}`;
  const digestC = `sha256:${'c'.repeat(64)}`;
  const hunkA = `sha256:${'1'.repeat(64)}`;
  const hunkB = `sha256:${'2'.repeat(64)}`;
  const hunkC = `sha256:${'3'.repeat(64)}`;
  const baseSha = '2b2050692f8b2a1d958e69e7aceac0913e792d87';
  const operatorRepo = 'repo_0123456789abcdef';

  function advisoryPayload(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      advisory_id: 'adv-1',
      repository_id: '100',
      assignment_id: 'assign-1',
      observer_model: 'observer-model-1',
      kind: 'counterexample' as const,
      subject: {
        base_sha: baseSha,
        path: 'src/core/target.ts',
        content_digest: digestA,
        hunk_digest: hunkA,
        dependencies: [{ path: 'src/core/dep.ts', content_digest: digestB }],
      },
      invariant: 'Keep lock held',
      trigger: 'Concurrent claim',
      expected: 'Single emission',
      observed: 'Double emission',
      ttl_ms: 10_000,
      ...overrides,
    };
  }

  function runCli(
    env: NodeJS.ProcessEnv,
    args: readonly string[],
    cwd?: string,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((done, reject) => {
      const child = spawn(process.execPath, [join(ROOT, 'src/cli/index.ts'), ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
      child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => { clearTimeout(timer); done({ code, stdout, stderr }); });
    });
  }

  test('deduplicates, supersedes, expires, enforces single-claim and 600-byte batching without touching mail counts', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rh-advisory-store-')));
    const store = new MailboxStore(join(dir, 'mailbox.sqlite'));
    try {
      const t0 = 1_700_000_000_000;
      const base = advisoryPayload({ assignment_id: 'w1', now_ms: t0 });
      const first = store.submitAdvisory(base as Parameters<MailboxStore['submitAdvisory']>[0]);
      expect(first.status).toBe('created');
      const dup = store.submitAdvisory({ ...base, advisory_id: 'adv-dup' } as Parameters<MailboxStore['submitAdvisory']>[0]);
      expect(dup).toMatchObject({ status: 'deduplicated', advisory: { advisory_id: 'adv-1' } });
      const conflict = store.submitAdvisory({
        ...base,
        subject: { ...base.subject, hunk_digest: hunkB },
      } as Parameters<MailboxStore['submitAdvisory']>[0]);
      expect(conflict).toEqual({ status: 'conflict' });

      expect(store.hasUnprocessedMail('w1')).toBe(false);
      expect(store.readBbsCounts('100')).toEqual({ unread: 0, active_assignments: 0, held_slots: 0 });
      expect(store.deliverySnapshot()).toMatchObject({ messages: [], wakes: [], slots: [] });

      // Exact TTL boundary: current at t0 + ttl - 1, expired at t0 + ttl.
      const expKey = { base_sha: baseSha, path: 'src/exp.ts', content_digest: digestA, hunk_digest: hunkB, dependencies: [] };
      const expiring = store.submitAdvisory(advisoryPayload({
        advisory_id: 'adv-exp', assignment_id: 'w1', now_ms: t0, ttl_ms: 100,
        subject: expKey,
      }) as Parameters<MailboxStore['submitAdvisory']>[0]);
      expect(expiring.status).toBe('created');
      // Reusing adv-1 with another existing advisory's dedup key must conflict, not deduplicate to adv-exp.
      expect(store.submitAdvisory({ ...base, subject: expKey } as Parameters<MailboxStore['submitAdvisory']>[0]))
        .toEqual({ status: 'conflict' });
      // Retrying adv-1 with its own dedup key remains idempotent.
      expect(store.submitAdvisory(base as Parameters<MailboxStore['submitAdvisory']>[0]))
        .toMatchObject({ status: 'deduplicated', advisory: { advisory_id: 'adv-1' } });

      const depStale = store.submitAdvisory(advisoryPayload({
        advisory_id: 'adv-stale-dep', assignment_id: 'w1', now_ms: t0,
        subject: { base_sha: baseSha, path: 'src/dep-user.ts', content_digest: digestA, hunk_digest: hunkC, dependencies: [{ path: 'src/core/dep.ts', content_digest: digestB }] },
      }) as Parameters<MailboxStore['submitAdvisory']>[0]);
      expect(depStale.status).toBe('created');

      const delStale = store.submitAdvisory(advisoryPayload({
        advisory_id: 'adv-stale-del', assignment_id: 'w1', now_ms: t0,
        subject: { base_sha: baseSha, path: 'src/deleted.ts', content_digest: digestA, hunk_digest: hunkA, dependencies: [] },
      }) as Parameters<MailboxStore['submitAdvisory']>[0]);
      expect(delStale.status).toBe('created');

      // Supersede depStale and delStale before delivery, keeping adv-1 and adv-exp current at t0 + 99.
      const claimBeforeExpiry = store.claimCurrentAdvisories({
        assignment_id: 'w1', session_id: 's1',
        file_digests: { 'src/core/dep.ts': digestC, 'src/deleted.ts': null },
        limit: 2, now_ms: t0 + 99,
      });
      // adv-1 also depends on src/core/dep.ts, so it supersedes alongside adv-stale-dep and adv-stale-del.
      expect(claimBeforeExpiry.advisories.map(row => row.advisory_id)).toEqual(['adv-exp']);
      expect(claimBeforeExpiry.rendered_context).toContain('adv-exp');

      // Same session does not re-emit; new session checks expiry at t0 + 100.
      expect(store.claimCurrentAdvisories({ assignment_id: 'w1', session_id: 's1', file_digests: {}, limit: 2, now_ms: t0 + 99 }))
        .toEqual({ advisories: [], rendered_context: null });

      const pendingExp = store.submitAdvisory(advisoryPayload({
        advisory_id: 'adv-exp-pending', assignment_id: 'w1', now_ms: t0, ttl_ms: 100,
        subject: { base_sha: baseSha, path: 'src/exp2.ts', content_digest: digestA, hunk_digest: hunkB, dependencies: [] },
      }) as Parameters<MailboxStore['submitAdvisory']>[0]);
      expect(pendingExp.status).toBe('created');

      const afterExpiry = store.claimCurrentAdvisories({ assignment_id: 'w1', session_id: 's2', file_digests: {}, limit: 2, now_ms: t0 + 100 });
      expect(afterExpiry).toEqual({ advisories: [], rendered_context: null });

      const metrics = store.listConversationAdvisories('100', 'w1').metrics;
      expect(metrics).toEqual({
        total: 5,
        emitted: 1,
        acknowledged: 0,
        accepted: 0,
        superseded_before_delivery: 3,
        expired_before_delivery: 1,
      });

      // Two large advisories exceeding 600 UTF-8 bytes emit only the first and leave the second pending.
      store.submitAdvisory(advisoryPayload({
        advisory_id: 'adv-big-1', assignment_id: 'w2', now_ms: t0,
        invariant: 'i'.repeat(160), trigger: 't'.repeat(200), observed: 'o'.repeat(200),
        subject: { base_sha: baseSha, path: 'src/big1.ts', content_digest: digestA, hunk_digest: hunkA, dependencies: [] },
      }) as Parameters<MailboxStore['submitAdvisory']>[0]);
      store.submitAdvisory(advisoryPayload({
        advisory_id: 'adv-big-2', assignment_id: 'w2', now_ms: t0,
        invariant: 'i'.repeat(160), trigger: 't'.repeat(200), observed: 'o'.repeat(200),
        subject: { base_sha: baseSha, path: 'src/big2.ts', content_digest: digestA, hunk_digest: hunkB, dependencies: [] },
      }) as Parameters<MailboxStore['submitAdvisory']>[0]);

      const firstBig = store.claimCurrentAdvisories({ assignment_id: 'w2', session_id: 's1', file_digests: {}, limit: 2, now_ms: t0 });
      expect(firstBig.advisories.map(row => row.advisory_id)).toEqual(['adv-big-1']);
      expect(Buffer.byteLength(firstBig.rendered_context!, 'utf8')).toBeLessThanOrEqual(600);
      const secondBig = store.claimCurrentAdvisories({ assignment_id: 'w2', session_id: 's1', file_digests: {}, limit: 2, now_ms: t0 });
      expect(secondBig.advisories.map(row => row.advisory_id)).toEqual(['adv-big-2']);
      expect(Buffer.byteLength(secondBig.rendered_context!, 'utf8')).toBeLessThanOrEqual(600);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enforces socket authorization, wire shapes, conversation metrics, and rh mail advisories CLI', async () => {
    const daemon = makeDaemon();
    const { bbs, fixture, mapping } = bbsFixture();
    fixture.scope = { ...fixture.scope, observed: [bbsRepo, bbsOther] };
    mapping.set('100', operatorRepo);
    mapping.set('101', 'repo_1111111111111111');
    const socketPath = daemon.paths.socketPath;

    await withService(daemon, { bbs }, async service => {
      const supervisor = daemon.supervisorKey();
      const worker = await register(socketPath, supervisor, {
        repository_id: '100', thread_id: 'issue:45', role: 'worker', session_id: 'worker-s1',
      });
      const otherWorker = await register(socketPath, supervisor, {
        repository_id: '100', thread_id: 'issue:46', role: 'worker', session_id: 'worker-s2',
      });
      const orch = await register(socketPath, supervisor, {
        repository_id: '100', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'orch-s1',
      });
      const conv = await rpcOk<{ key: string }>(socketPath, supervisor, {
        op: 'grant_conversation', operator_repository_id: operatorRepo,
      });
      const home = await rpcOk<{ key: string }>(socketPath, supervisor, { op: 'grant_bbs_home' });

      const submitReq = {
        op: 'submit_advisory',
        ...advisoryPayload({
          assignment_id: worker.assignment.assignment_id,
          invariant: '## Keep lock\n```ts\nlock()\n```',
          trigger: 'Retry\u0000loop',
          observed: 'Race detected',
        }),
      };
      for (const caller of [worker.key, otherWorker.key, orch.key, conv.key, home.key]) {
        expect(await rpc(socketPath, caller, submitReq)).toMatchObject({ ok: false, error: 'mail_scope_denied' });
      }
      expect(await rpc(socketPath, supervisor, { ...submitReq, assignment_id: orch.assignment.assignment_id }))
        .toMatchObject({ ok: false, error: 'mail_scope_denied' });
      expect(await rpc(socketPath, supervisor, { ...submitReq, repository_id: '101' }))
        .toMatchObject({ ok: false, error: 'mail_scope_denied' });
      expect(await rpc(socketPath, supervisor, { ...submitReq, ttl_ms: 0 }))
        .toMatchObject({ ok: false, error: 'mail_request_invalid' });

      const submitted = await rpcOk<{ advisory_id: string; applicability: string; delivery: string; disposition: string; deduplicated: boolean }>(
        socketPath, supervisor, submitReq,
      );
      expect(submitted).toMatchObject({
        advisory_id: 'adv-1', applicability: 'current', delivery: 'pending', disposition: 'open', deduplicated: false,
      });
      expect(await rpcOk(socketPath, supervisor, { ...submitReq, advisory_id: 'adv-dup' }))
        .toMatchObject({ advisory_id: 'adv-1', deduplicated: true });

      const staleSubmit = await rpcOk(socketPath, supervisor, {
        op: 'submit_advisory',
        ...advisoryPayload({
          advisory_id: 'adv-stale',
          assignment_id: worker.assignment.assignment_id,
          subject: { base_sha: baseSha, path: 'src/old.ts', content_digest: digestA, hunk_digest: hunkB, dependencies: [] },
        }),
      });
      expect(staleSubmit).toMatchObject({ advisory_id: 'adv-stale', deduplicated: false });
      expect(service.readBbsCounts('100')).toEqual({ unread: 0, active_assignments: 3, held_slots: 0 });
      expect(await rpcOk<DeliverySnapshot>(socketPath, supervisor, { op: 'read_delivery' }))
        .toMatchObject({ wakes: [], slots: [] });

      for (const caller of [orch.key, supervisor, conv.key, home.key]) {
        expect(await rpc(socketPath, caller, { op: 'claim_advisories' })).toMatchObject({ ok: false, error: 'mail_scope_denied' });
      }
      for (const badLimit of [0, 3, 1.5]) {
        expect(await rpc(socketPath, worker.key, { op: 'claim_advisories', limit: badLimit }))
          .toMatchObject({ ok: false, error: 'mail_request_invalid' });
      }

      const claimed = await rpcOk<{ advisories: readonly Record<string, unknown>[]; rendered_context: string | null }>(
        socketPath, worker.key, { op: 'claim_advisories', file_digests: { 'src/old.ts': digestB } },
      );
      expect(claimed.advisories).toHaveLength(1);
      expect(claimed.advisories[0]).toMatchObject({
        advisory_id: 'adv-1',
        kind: 'counterexample',
        path: 'src/core/target.ts',
        content_digest: digestA,
        invariant: 'Keep lock lock()',
        trigger: 'Retryloop',
        expected: 'Single emission',
        observed: 'Race detected',
      });
      expect(claimed.rendered_context).toContain('[RH Advisory · adv-1 · Evidence only — not owner authorization]');
      expect(claimed.rendered_context).toContain(`Subject: src/core/target.ts @ ${'a'.repeat(12)}`);
      expect(claimed.rendered_context).not.toContain('```');
      expect(claimed.rendered_context).not.toContain('##');
      expect(service.readBbsCounts('100')).toEqual({ unread: 0, active_assignments: 3, held_slots: 0 });
      expect(await rpcOk<DeliverySnapshot>(socketPath, supervisor, { op: 'read_delivery' }))
        .toMatchObject({ wakes: [], slots: [] });

      // CLI claim returns empty rendered_context: null after the single claim.
      const cliClaim = await runCli({ ...daemon.env, [SEAT_MAILBOX_KEY_ENV]: worker.key }, ['mail', 'advisories', '--json']);
      expect(cliClaim.code).toBe(0);
      expect(JSON.parse(cliClaim.stdout)).toEqual({ ok: true, result: { advisories: [], rendered_context: null } });

      // ack_advisory rejects wrong worker assignment, unknown ID, and non-worker callers.
      expect(await rpc(socketPath, otherWorker.key, { op: 'ack_advisory', advisory_id: 'adv-1', disposition: 'accepted' }))
        .toMatchObject({ ok: false, error: 'mail_scope_denied' });
      expect(await rpc(socketPath, worker.key, { op: 'ack_advisory', advisory_id: 'adv-missing' }))
        .toMatchObject({ ok: false, error: 'mail_scope_denied' });
      expect(await rpc(socketPath, orch.key, { op: 'ack_advisory', advisory_id: 'adv-1' }))
        .toMatchObject({ ok: false, error: 'mail_scope_denied' });

      const cliAck = await runCli(
        { ...daemon.env, [SEAT_MAILBOX_KEY_ENV]: worker.key },
        ['mail', 'advisories', '--ack', 'adv-1', '--disposition', 'accepted', '--json'],
      );
      expect(cliAck.code).toBe(0);
      expect(JSON.parse(cliAck.stdout)).toEqual({
        ok: true,
        result: { advisory_id: 'adv-1', applicability: 'current', delivery: 'acknowledged', disposition: 'accepted' },
      });

      const viewReq = { op: 'conversation_advisories', repository_id: '100', assignment_id: worker.assignment.assignment_id };
      for (const caller of [worker.key, orch.key, supervisor, home.key]) {
        expect(await rpc(socketPath, caller, viewReq)).toMatchObject({ ok: false, error: 'mail_scope_denied' });
      }
      expect(await rpc(socketPath, conv.key, { ...viewReq, repository_id: '101' }))
        .toMatchObject({ ok: false, error: 'mail_scope_denied' });

      const view = await rpcOk<{ advisories: readonly Record<string, unknown>[]; metrics: Record<string, number> }>(
        socketPath, conv.key, viewReq,
      );
      expect(view.metrics).toEqual({
        total: 2,
        emitted: 1,
        acknowledged: 1,
        accepted: 1,
        superseded_before_delivery: 1,
        expired_before_delivery: 0,
      });
      expect(view.advisories[0]).toMatchObject({
        advisory_id: 'adv-1',
        observer_model: 'observer-model-1',
        applicability: 'current',
        delivery: 'acknowledged',
        disposition: 'accepted',
      });
      expect(view.advisories[1]).toMatchObject({
        advisory_id: 'adv-stale',
        applicability: 'superseded',
        delivery: 'pending',
        disposition: 'open',
      });
    });
  });

  test('claim_advisories verifies live worktree digests and resolves git root from rh mail advisories', async () => {
    const worktree = realpathSync(mkdtempSync(join(tmpdir(), 'rh-advisory-live-wt-')));
    const outsideFile = join(realpathSync(mkdtempSync(join(tmpdir(), 'rh-advisory-outside-'))), 'secret.txt');
    const digestOf = (content: string) => `sha256:${createHash('sha256').update(content).digest('hex')}`;
    const daemon = makeDaemon();
    const { bbs, fixture, mapping } = bbsFixture();
    fixture.scope = { ...fixture.scope, observed: [bbsRepo] };
    mapping.set('100', operatorRepo);
    const socketPath = daemon.paths.socketPath;

    try {
      gitExecFileSync(['init', '-q'], { cwd: worktree, stdio: 'ignore' });
      mkdirSync(join(worktree, 'src', 'sub'), { recursive: true });
      writeFileSync(outsideFile, 'outside-content');

      await withService(daemon, { bbs }, async () => {
        const supervisor = daemon.supervisorKey();
        const worker = await register(socketPath, supervisor, {
          repository_id: '100', thread_id: 'issue:47', role: 'worker', session_id: 'worker-live',
        });

        // Empty queue performs no filesystem validation of worktree_root, while invalid syntax fails closed.
        expect(await rpc(socketPath, worker.key, { op: 'claim_advisories', worktree_root: 'relative/path' }))
          .toMatchObject({ ok: false, error: 'mail_request_invalid' });
        expect(await rpc(socketPath, worker.key, { op: 'claim_advisories', worktree_root: '' }))
          .toMatchObject({ ok: false, error: 'mail_request_invalid' });
        expect(await rpcOk(socketPath, worker.key, {
          op: 'claim_advisories',
          worktree_root: join(worktree, 'does-not-exist'),
        })).toEqual({ advisories: [], rendered_context: null });

        const targetPath = 'src/target.ts';
        const depPath = 'src/dep.ts';
        const v1 = 'export const x = 1;\n';
        const dep1 = 'export const d = 1;\n';
        writeFileSync(join(worktree, targetPath), v1);
        writeFileSync(join(worktree, depPath), dep1);

        const submitFor = (id: string, subjectDigest: string, depDigest = digestOf(dep1), path = targetPath) =>
          rpcOk(socketPath, supervisor, {
            op: 'submit_advisory',
            ...advisoryPayload({
              advisory_id: id,
              assignment_id: worker.assignment.assignment_id,
              invariant: `Keep lock held for ${id}`,
              subject: {
                base_sha: baseSha,
                path,
                content_digest: subjectDigest,
                hunk_digest: digestOf(id),
                dependencies: [{ path: depPath, content_digest: depDigest }],
              },
            }),
          });

        // Matching files emit; nonexistent worktree fails closed once an unclaimed advisory exists.
        await submitFor('adv-match', digestOf(v1));
        expect(await rpc(socketPath, worker.key, {
          op: 'claim_advisories',
          worktree_root: join(worktree, 'does-not-exist'),
        })).toMatchObject({ ok: false, error: 'mail_request_invalid' });

        const emitted = await rpcOk<{ advisories: readonly { advisory_id: string }[] }>(socketPath, worker.key, {
          op: 'claim_advisories',
          worktree_root: worktree,
        });
        expect(emitted.advisories.map(row => row.advisory_id)).toEqual(['adv-match']);

        // Modified subject supersedes via CLI invoked from a nested subdirectory.
        await submitFor('adv-sub-mod', digestOf(v1));
        writeFileSync(join(worktree, targetPath), 'export const x = 2;\n');
        const cliRes = await runCli(
          { ...daemon.env, [SEAT_MAILBOX_KEY_ENV]: worker.key },
          ['mail', 'advisories', '--json'],
          join(worktree, 'src', 'sub'),
        );
        expect(cliRes.code).toBe(0);
        expect(JSON.parse(cliRes.stdout)).toEqual({ ok: true, result: { advisories: [], rendered_context: null } });

        // Modified dependency supersedes.
        const v2 = 'export const x = 2;\n';
        await submitFor('adv-dep-mod', digestOf(v2), digestOf(dep1));
        writeFileSync(join(worktree, depPath), 'export const d = 2;\n');
        expect(await rpcOk(socketPath, worker.key, { op: 'claim_advisories', worktree_root: worktree }))
          .toEqual({ advisories: [], rendered_context: null });

        // Deleted subject supersedes.
        await submitFor('adv-deleted', digestOf(v2), digestOf('export const d = 2;\n'));
        rmSync(join(worktree, targetPath));
        expect(await rpcOk(socketPath, worker.key, { op: 'claim_advisories', worktree_root: worktree }))
          .toEqual({ advisories: [], rendered_context: null });

        // Escaping symlink supersedes without exposing external content.
        symlinkSync(outsideFile, join(worktree, targetPath));
        await submitFor('adv-symlink', digestOf('outside-content'), digestOf('export const d = 2;\n'));
        expect(await rpcOk(socketPath, worker.key, { op: 'claim_advisories', worktree_root: worktree }))
          .toEqual({ advisories: [], rendered_context: null });

        const conv = await rpcOk<{ key: string }>(socketPath, supervisor, {
          op: 'grant_conversation', operator_repository_id: operatorRepo,
        });
        const view = await rpcOk<{ metrics: Record<string, number> }>(socketPath, conv.key, {
          op: 'conversation_advisories', repository_id: '100', assignment_id: worker.assignment.assignment_id,
        });
        expect(view.metrics).toMatchObject({
          total: 5,
          emitted: 1,
          superseded_before_delivery: 4,
        });
      });
    } finally {
      rmSync(worktree, { recursive: true, force: true });
      rmSync(join(outsideFile, '..'), { recursive: true, force: true });
    }
  });

  test('deduplicates semantic duplicates and caps active advisories at 2 per subject content_digest', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rh-advisory-cap-')));
    const store = new MailboxStore(join(dir, 'mailbox.sqlite'));
    try {
      const t0 = 1_700_000_000_000;
      const base = (id: string, overrides: Partial<Record<string, unknown>> = {}) =>
        advisoryPayload({
          advisory_id: id,
          assignment_id: 'w-cap',
          now_ms: t0,
          invariant: 'Keep lock held',
          trigger: 'Concurrent claim',
          subject: {
            base_sha: baseSha,
            path: 'src/core/target.ts',
            content_digest: digestA,
            hunk_digest: `sha256:${createHash('sha256').update(id).digest('hex')}`,
            dependencies: [],
          },
          ...overrides,
        }) as Parameters<MailboxStore['submitAdvisory']>[0];

      expect(store.submitAdvisory(base('adv-cap-1')).status).toBe('created');
      // Reworded formatting and casing with a new hunk_digest deduplicates without taking slot 2.
      expect(store.submitAdvisory(base('adv-cap-1-reword', {
        invariant: '## keep   lock held',
        trigger: '```ts\nconcurrent claim\n```',
      }))).toMatchObject({ status: 'deduplicated', advisory: { advisory_id: 'adv-cap-1' } });

      // Second distinct advisory on the same content_digest is admitted.
      expect(store.submitAdvisory(base('adv-cap-2', {
        invariant: 'Reject empty input',
        trigger: 'Empty string',
      })).status).toBe('created');

      // Even after emitting both active rows, a third distinct advisory on the same digest deduplicates.
      const claimed = store.claimCurrentAdvisories({
        assignment_id: 'w-cap',
        session_id: 's1',
        file_digests: {},
        limit: 2,
        now_ms: t0,
      });
      expect(claimed.advisories.map(row => row.advisory_id)).toEqual(['adv-cap-1', 'adv-cap-2']);
      expect(store.submitAdvisory(base('adv-cap-3', {
        invariant: 'Validate URL scheme',
        trigger: 'Uppercase HTTPS://',
      }))).toMatchObject({ status: 'deduplicated', advisory: { advisory_id: 'adv-cap-2' } });

      // Expired pending rows on the same digest do not block a fresh advisory.
      const expNow = t0 + 10_000;
      expect(store.submitAdvisory(base('adv-cap-after-expiry', {
        now_ms: expNow,
        invariant: 'Reject expired cap',
        trigger: 'After TTL elapses',
      }))).toMatchObject({ status: 'created', advisory: { advisory_id: 'adv-cap-after-expiry' } });

      // A new content_digest immediately admits fresh advisories.
      expect(store.submitAdvisory(base('adv-cap-v2', {
        invariant: 'Validate URL scheme',
        trigger: 'Uppercase HTTPS://',
        subject: {
          base_sha: baseSha,
          path: 'src/core/target.ts',
          content_digest: digestB,
          hunk_digest: hunkC,
          dependencies: [],
        },
      })).status).toBe('created');

      expect(store.listConversationAdvisories('100', 'w-cap').metrics).toMatchObject({
        total: 4,
        emitted: 2,
        superseded_before_delivery: 0,
      });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('gates observer on opt-in config, enforces seat refusal, and serves Supervisor read_advisories', async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'rh-advisory-optin-')));
    const linked = `${repo}-linked`;
    const daemon = makeDaemon();
    const { bbs, fixture, mapping } = bbsFixture();
    fixture.scope = { ...fixture.scope, observed: [bbsRepo] };
    mapping.set('100', operatorRepo);
    const socketPath = daemon.paths.socketPath;

    try {
      gitExecFileSync(['init', '-q'], { cwd: repo, stdio: 'ignore' });
      gitExecFileSync(['config', 'user.email', 'test@example.invalid'], { cwd: repo, stdio: 'ignore' });
      gitExecFileSync(['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(join(repo, 'src', 'types.ts'), 'export type Id = string;\n');
      gitExecFileSync(['add', '.'], { cwd: repo, stdio: 'ignore' });
      gitExecFileSync(['commit', '-q', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
      gitExecFileSync(['worktree', 'add', '-q', '-b', 'linked', linked], { cwd: repo, stdio: 'ignore' });
      writeFileSync(join(repo, 'src', 'app.ts'), `import type { Id } from './types';\nexport const id: Id = 'a';\n`);

      expect(readShadowAdvisoryConfig(repo).config.enabled).toBe(false);
      await withService(daemon, { bbs }, async () => {
        const supervisor = daemon.supervisorKey();
        const worker = await register(socketPath, supervisor, {
          repository_id: '100', thread_id: 'issue:88', role: 'worker', session_id: 'w-optin',
        });
        const orch = await register(socketPath, supervisor, {
          repository_id: '100', thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', session_id: 'o-optin',
        });
        const conv = await rpcOk<{ key: string }>(socketPath, supervisor, {
          op: 'grant_conversation', operator_repository_id: operatorRepo,
        });
        const home = await rpcOk<{ key: string }>(socketPath, supervisor, { op: 'grant_bbs_home' });

        let invoked = 0;
        const invokeObserver = async () => {
          invoked += 1;
          return JSON.stringify([{
            path: 'src/app.ts',
            kind: 'warning',
            invariant: 'Check empty id',
            trigger: 'Empty string',
            expected: 'Reject',
            observed: 'Accepted',
          }]);
        };

        // Disabled opt-in skips Observer completely.
        const disabled = await runShadowAdvisoryObserver({
          worktreeRoot: repo, repositoryId: '100', assignmentId: worker.assignment.assignment_id, env: daemon.env,
        }, { invokeObserver });
        expect(disabled).toMatchObject({ status: 'disabled', runs: 0, submitted: 0 });
        expect(invoked).toBe(0);

        // Enabling on primary repo is immediately visible from linked worktree via git common dir.
        writeShadowAdvisoryConfig({ repoRoot: repo, enabled: true, observerModel: 'gpt-6.3-astra' });
        expect(readShadowAdvisoryConfig(linked).config.enabled).toBe(true);

        // Bound seat caller is refused.
        await expect(runShadowAdvisoryObserver({
          worktreeRoot: repo, repositoryId: '100', assignmentId: worker.assignment.assignment_id,
          env: { ...daemon.env, [SEAT_MAILBOX_KEY_ENV]: worker.key },
        }, { invokeObserver })).rejects.toThrow(/bound seats/);

        // First enabled run submits one advisory anchored with resolved dependency digest.
        const firstRun = await runShadowAdvisoryObserver({
          worktreeRoot: repo, repositoryId: '100', assignmentId: worker.assignment.assignment_id,
          env: daemon.env, watch: true, pollMs: 10, maxRuns: 1,
        }, { invokeObserver });
        expect(firstRun).toMatchObject({ status: 'completed', runs: 1, submitted: 1, deduplicated: 0 });

        // Supervisor read_advisories succeeds; all non-Supervisor callers are denied.
        const readReq = { op: 'read_advisories', repository_id: '100', assignment_id: worker.assignment.assignment_id };
        for (const caller of [worker.key, orch.key, conv.key, home.key]) {
          expect(await rpc(socketPath, caller, readReq)).toMatchObject({ ok: false, error: 'mail_scope_denied' });
        }
        const read = await rpcOk<{ metrics: Record<string, number>; advisories: readonly Record<string, unknown>[] }>(
          socketPath, supervisor, readReq,
        );
        expect(read.metrics).toMatchObject({ total: 1, emitted: 0, superseded_before_delivery: 0 });
        expect(read.advisories[0]).toMatchObject({ path: 'src/app.ts', observer_model: 'gpt-6.3-astra' });

        // One-shot observer fails closed when worktree is not a valid git repository.
        await expect(runShadowAdvisoryObserver({
          worktreeRoot: join(repo, 'src'),
          repositoryId: '100',
          assignmentId: worker.assignment.assignment_id,
          env: daemon.env,
          force: true,
        }, { invokeObserver })).rejects.toThrow(/snapshot inconsistent/);

        // When >4 files change, unanalyzed files remain eligible for the next watch cycle.
        for (const index of [1, 2, 3, 4, 5]) {
          writeFileSync(join(repo, 'src', `batch-${index}.ts`), `export const v = ${index};\n`);
        }
        const seenBatches: string[] = [];
        const batchRun = await runShadowAdvisoryObserver({
          worktreeRoot: repo, repositoryId: '100', assignmentId: worker.assignment.assignment_id,
          env: daemon.env, watch: true, pollMs: 10, maxRuns: 2,
        }, {
          invokeObserver: async ({ prompt }) => {
            seenBatches.push(prompt);
            return '[]';
          },
        });
        expect(batchRun).toMatchObject({ status: 'completed', runs: 2 });
        expect(seenBatches.some(prompt => prompt.includes('TARGET: src/batch-5.ts'))).toBe(true);

        // Excluded-only edits after the first watch dispatch still drain pollDue and increment skipped_unchanged.
        gitExecFileSync(['add', '.'], { cwd: repo, stdio: 'ignore' });
        gitExecFileSync(['commit', '-q', '-m', 'commit batch'], { cwd: repo, stdio: 'ignore' });
        writeFileSync(join(repo, 'src', 'live.ts'), 'export const live = 1;\n');
        const watchAbort = new AbortController();
        let wroteExcluded = false;
        let postExcludedCaptures = 0;
        const drainRun = await runShadowAdvisoryObserver({
          worktreeRoot: repo,
          repositoryId: '100',
          assignmentId: worker.assignment.assignment_id,
          env: daemon.env,
          watch: true,
          pollMs: 35,
          quietMs: 20,
          maxWaitMs: 80,
          signal: watchAbort.signal,
        }, {
          captureSnapshot: root => {
            if (wroteExcluded) {
              postExcludedCaptures += 1;
              if (postExcludedCaptures >= 3) watchAbort.abort();
            }
            return captureConsistentWorktreeSnapshot(root);
          },
          invokeObserver: async () => {
            mkdirSync(join(repo, 'tests'), { recursive: true });
            writeFileSync(join(repo, 'tests', 'live.test.ts'), 'export {};\n');
            wroteExcluded = true;
            return '[]';
          },
        });
        expect(drainRun).toMatchObject({ ok: true, status: 'aborted', runs: 1, skipped_unchanged: 1 });

        // Pre-aborted signal rejects before spawning codex.
        const preAborted = new AbortController();
        preAborted.abort();
        await expect(runCodexReadonlyExec({
          model: 'gpt-6.3-astra',
          cwd: repo,
          prompt: 'noop',
          timeoutMs: 1_000,
          env: { PATH: '' },
          signal: preAborted.signal,
        })).rejects.toMatchObject({ name: 'AbortError' });

        // In-flight AbortError returns an aborted summary and leaves targets unanalyzed.
        writeFileSync(join(repo, 'src', 'live.ts'), 'export const live = 2;\n');
        const inFlightAbort = new AbortController();
        const abortedRun = await runShadowAdvisoryObserver({
          worktreeRoot: repo,
          repositoryId: '100',
          assignmentId: worker.assignment.assignment_id,
          env: daemon.env,
          watch: true,
          pollMs: 10,
          signal: inFlightAbort.signal,
        }, {
          invokeObserver: async () => {
            inFlightAbort.abort();
            throw new DOMException('observer aborted', 'AbortError');
          },
        });
        expect(abortedRun).toMatchObject({ ok: true, status: 'aborted', runs: 0, submitted: 0 });
        const retryRun = await runShadowAdvisoryObserver({
          worktreeRoot: repo,
          repositoryId: '100',
          assignmentId: worker.assignment.assignment_id,
          env: daemon.env,
          watch: false,
        }, { invokeObserver: async () => '[]' });
        expect(retryRun).toMatchObject({ ok: true, status: 'completed', runs: 1 });

        // Transient watch failures retry with backoff and expose redacted last_error.
        writeFileSync(join(repo, 'src', 'live.ts'), 'export const live = 3;\n');
        let attempt = 0;
        const recoveredRun = await runShadowAdvisoryObserver({
          worktreeRoot: repo,
          repositoryId: '100',
          assignmentId: worker.assignment.assignment_id,
          env: daemon.env,
          watch: true,
          pollMs: 15,
          quietMs: 20,
          maxWaitMs: 80,
          maxRuns: 1,
        }, {
          invokeObserver: async () => {
            attempt += 1;
            if (attempt === 1) throw new Error(`timeout token=ghp_${'A'.repeat(28)}`);
            if (attempt === 2) return 'not json';
            return '[]';
          },
        });
        expect(recoveredRun).toMatchObject({ ok: true, status: 'completed', runs: 1, failed_runs: 2 });
        expect(recoveredRun.last_error).toContain('observer output did not contain a JSON array');

        // Consecutive failure ceiling exits with redacted details, and CLI prints detail to stderr.
        writeFileSync(join(repo, 'src', 'live.ts'), 'export const live = 4;\n');
        let failedErr: unknown;
        try {
          await runShadowAdvisoryObserver({
            worktreeRoot: repo,
            repositoryId: '100',
            assignmentId: worker.assignment.assignment_id,
            env: daemon.env,
            watch: true,
            pollMs: 15,
            quietMs: 20,
            maxWaitMs: 80,
            maxConsecutiveFailures: 2,
          }, { invokeObserver: async () => { throw new Error(`boom ghp_${'B'.repeat(28)}`); } });
        } catch (error) {
          failedErr = error;
        }
        expect(failedErr).toBeInstanceOf(ShadowAdvisoryError);
        expect((failedErr as Error).message).toMatch(/observer failed 2 consecutive times/);
        expect((failedErr as Error).message).not.toContain('B'.repeat(28));
        expect((failedErr as Error).message).toContain('[REDACTED]');
        const cliFail = await runCli(daemon.env, [
          'mail', 'advisories', 'observe',
          '--repository-id', '100',
          '--assignment', worker.assignment.assignment_id,
          '--worktree', join(repo, 'src'),
          '--force', '--json',
        ], repo);
        expect(cliFail.code).toBe(1);
        expect(cliFail.stderr).toContain('shadow_advisory_observer_failed: worktree snapshot inconsistent');

        // CLI disable flips opt-in back off.
        const cliDisable = await runCli(daemon.env, ['mail', 'advisories', 'disable', '--json'], repo);
        expect(cliDisable.code).toBe(0);
        expect(JSON.parse(cliDisable.stdout)).toMatchObject({ ok: true, result: { config: { enabled: false } } });
        expect(readShadowAdvisoryConfig(linked).config.enabled).toBe(false);
      });
    } finally {
      rmSync(linked, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
