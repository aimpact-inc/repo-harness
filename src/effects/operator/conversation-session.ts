import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { MAILBOX_INBOX_SOURCE, ORCHESTRATOR_THREAD_ID, sameMailboxSeatBinding } from '../../core/board/mailbox';
import { MAILBOX_WAKE_MESSAGE } from '../../core/board/mailbox-wake';
import { seatPaneName } from '../../core/board/seats-dispatch/seat-pane-name';
import { isSeatSessionSource, seatSessionPath } from '../../core/board/seats-dispatch/seat-reset';
import { isWorkerSeat, SEAT_RUNTIMES, seatHostId } from '../../core/board/seats-settings';
import { isRecord } from '../../core/evidence/is-record';
import type { ConversationLog, ConversationLogMessage } from '../../core/operator/conversation';
import { isPublicConversationText } from '../../core/operator/conversation-text';
import { isPublicDevActivityText } from '../../core/public-projections/public-text';
import { parseSessionLog, type SessionLogHost, type SessionLogPart } from '../../core/review/session-log';
import { ANTIGRAVITY_BRAIN_ROOTS } from '../board/antigravity-transcript';
import { isConversationTerminal } from '../board/mailbox-conversation';
import type { MailboxAssignmentTarget } from '../board/mailbox-store';
import { NATIVE_PI_AGENT_DIR_ENV, nativePiAgentEnv, piAgentDir } from '../pi-agent-dir';
import { requireHome } from '../repo-harness-home';
import { hcGet, hcRead, type HcTerminal } from '../terminal/herdr-core';
import { isHcAddress, RH_LABEL } from '../terminal/herdr-labels';

export interface ConversationSessionInput {
  readonly repositoryId: string;
  readonly repoRoot: string;
  readonly target: MailboxAssignmentTarget;
  /** Recheck the grant, registration, exact assignment and session, and unique address binding. */
  readonly isCurrent: () => boolean | Promise<boolean>;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
}

/** Internal to the local service. The display projection must redact text before publication. */
export type ConversationSession =
  | { readonly source: 'log'; readonly log: ConversationLog }
  | { readonly source: 'pane'; readonly text: string }
  | { readonly source: 'unavailable' };

const UNAVAILABLE = { source: 'unavailable' } as const;
const WINDOW = 256 * 1024;
const HC_TIMEOUT_MS = 1500;
const active = new Set<string>();
/** Session reads that may run at once. A caller batches its targets by this limit. */
export const CONVERSATION_SESSION_READS = 12;

interface Job {
  kind: 'conversation-session';
  root: string;
  target: MailboxAssignmentTarget;
  address: string;
  native: string;
  runtime: SessionLogHost;
  record: string | null;
  env: NodeJS.ProcessEnv;
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('conversation unavailable');
}

function jobFor(input: ConversationSessionInput): Job {
  const { repositoryId, repoRoot, target, env = process.env } = input;
  const { seat, host, hc_address: address, native_session_id: native } = target;
  check(Object.keys(input).every(key => ['repositoryId', 'repoRoot', 'target', 'isCurrent', 'signal', 'env'].includes(key)));
  check(Object.keys(target).every(key => ['seat', 'host', 'native_session_id', 'hc_address'].includes(key)));
  check(Object.keys(seat).every(key => ['repository_id', 'thread_id', 'role', 'assignment_id', 'session_id'].includes(key)));
  check(/^[1-9][0-9]*$/.test(repositoryId) && repositoryId === seat.repository_id && isAbsolute(repoRoot));
  check(seat.assignment_id && seat.session_id && !seat.session_id.startsWith('launch:'));
  check(seat.role === 'orchestrator' ? seat.thread_id === ORCHESTRATOR_THREAD_ID
    : seat.role === 'worker' && /^(?:issue:[1-9]\d*(?::[a-z][a-z0-9]*)?|pr:[1-9]\d*)$/.test(seat.thread_id));
  const runtime = SEAT_RUNTIMES.find(value => seatHostId(value) === host);
  check(runtime && address && isHcAddress(address) && native && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(native));
  const record = seat.role === 'orchestrator' ? seatSessionPath({ seat: seat.role, repository: repositoryId }) : null;
  const local: NodeJS.ProcessEnv = { HOME: requireHome(env) };
  for (const key of ['PATH', 'HC_SESSION', 'HC_SOCKET', 'HC_TERMINAL_ID', 'HERDR_ENV', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) {
    if (env[key] !== undefined) local[key] = env[key];
  }
  if (runtime === 'pi') local.PI_CODING_AGENT_DIR = piAgentDir(local.HOME!, nativePiAgentEnv({
    PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR, [NATIVE_PI_AGENT_DIR_ENV]: env[NATIVE_PI_AGENT_DIR_ENV],
  }));
  return { kind: 'conversation-session', root: repoRoot, target: structuredClone(target), address, native, runtime, record, env: local };
}

// A missing leaf permits a pane read. A symlink, including a dangling one above a missing leaf, never does.
function entry(path: string): Stats | null {
  check(isAbsolute(path) && resolve(path) === path);
  let current = path;
  for (;;) {
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat) {
      check(!stat.isSymbolicLink() && realpathSync(current) === current);
      if (current === path) return stat;
      check(stat.isDirectory());
      return null;
    }
    check(dirname(current) !== current);
    current = dirname(current);
  }
}

function identity(stat: Stats): string {
  return `${stat.dev}/${stat.ino}/${stat.birthtimeMs}`;
}

function bytes(fd: number, start: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  check(readSync(fd, buffer, 0, length, start) === length);
  return buffer;
}

function regular<T>(path: string, expected: Stats, read: (fd: number) => T): T {
  check(expected.isFile() && expected.nlink === 1);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && identity(stat) === identity(expected) && stat.size === expected.size);
    return read(fd);
  } finally { closeSync(fd); }
}

function smallFile(path: string, stat = entry(path)): string {
  check(stat && stat.size > 0 && stat.size <= 8192);
  return regular(path, stat, fd => bytes(fd, 0, stat.size).toString('utf8').trimEnd());
}

/** `work` can be a subdirectory. Its nearest `.git` must be the registered checkout or one of its linked worktrees. */
function checkout(root: string, work: string): string {
  const common = join(root, '.git');
  const primary = entry(common);
  const directory = entry(work);
  check(primary && primary.isDirectory() && directory && directory.isDirectory());
  let top = work;
  while (top !== root && !lstatSync(join(top, '.git'), { throwIfNoEntry: false })) {
    check(dirname(top) !== top);
    top = dirname(top);
  }
  if (top !== root) {
    // Require Git's reciprocal registration. A .git file in an unrelated checkout is not proof.
    const pointer = join(top, '.git');
    const link = smallFile(pointer);
    check(link.startsWith('gitdir: '));
    const admin = resolve(top, link.slice('gitdir: '.length));
    check(dirname(admin) === join(common, 'worktrees') && entry(admin)?.isDirectory());
    check(resolve(admin, smallFile(join(admin, 'commondir'))) === common);
    check(resolve(admin, smallFile(join(admin, 'gitdir'))) === pointer);
  }
  return JSON.stringify([work, identity(directory), identity(primary)]);
}

/** The bound host runs in this terminal and in a checkout of the registered repository. A log read can still fail later. */
export function isConversationCheckout(target: MailboxAssignmentTarget, terminal: HcTerminal, root: string): boolean {
  try {
    check(isConversationTerminal(target, terminal) && terminal.foreground && isAbsolute(terminal.foreground.cwd));
    checkout(root, realpathSync(terminal.foreground.cwd));
    return true;
  } catch {
    return false;
  }
}

function terminalProof(job: Job, terminal: HcTerminal): { cwd: string; proof: string } {
  const { labels, name, foreground, pid } = terminal;
  check(isConversationTerminal(job.target, terminal) && pid && foreground);
  const label = labels[RH_LABEL.seat]!;
  const [kind, issue, qualifier] = job.target.seat.thread_id.split(':');
  // The seat launcher sets no hc name. A manual hc run can set one, and it must not name another item or qualifier.
  if (kind === 'issue' && name != null) {
    check(isWorkerSeat(label) && name === seatPaneName({ prefix: name.split('-')[0]!, seat: label, issue, qualifier }));
  }
  check(isAbsolute(foreground.cwd));
  const cwd = realpathSync(foreground.cwd);
  check(terminal.cwd == null || (isAbsolute(terminal.cwd) && realpathSync(terminal.cwd) === cwd));
  return { cwd, proof: JSON.stringify([pid, foreground.pid, label, name, checkout(job.root, cwd)]) };
}

function sessionRecord(job: Job): { path: string; started: string } | null {
  if (!job.record) return null;
  // macOS exposes /tmp through /private/tmp. Resolve only that platform alias.
  const path = job.record.startsWith('/tmp/') ? join(realpathSync('/tmp'), job.record.slice(5)) : job.record;
  const stat = entry(path);
  if (!stat) return null;
  const value: unknown = JSON.parse(smallFile(path, stat));
  check(isRecord(value));
  const own = value.host === job.target.host && value.session_id === job.native;
  // The Codex launcher clears the reset identity, so this record can still describe an earlier seat. The mailbox
  // binding and the rollout header identify a Codex session. A record of this exact session must still agree.
  if (job.runtime === 'codex' && !own) return null;
  check(own);
  check(isSeatSessionSource(value.source) && typeof value.started_at === 'string'
    && new Date(value.started_at).toISOString() === value.started_at);
  check(typeof value.transcript_path === 'string' && isAbsolute(value.transcript_path) && resolve(value.transcript_path) === value.transcript_path);
  return { path: value.transcript_path, started: value.started_at };
}

const PI_FILE = /^\d{4}-(?:0[1-9]|1[012])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3])-[0-5]\d-[0-5]\d-\d{3}Z_(.+)\.jsonl$/;
const ROLLOUT = /^rollout-(\d{4})-(0[1-9]|1[012])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3])-[0-5]\d-[0-5]\d-(.+)\.jsonl$/;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Codex files a rollout under the local day of its creation, and the UUIDv7 session id holds that time. The days
// at UTC-12 and UTC+14 enclose every local day, so the lookup never depends on the length of the account history.
function codexDays(root: string, native: string): string[] {
  check(UUID_V7.test(native));
  const created = Number.parseInt(native.slice(0, 8) + native.slice(9, 13), 16);
  const days = [-12, 0, 14].map(hours => new Date(created + hours * 3_600_000).toISOString().slice(0, 10));
  return [...new Set(days)].map(day => join(root, ...day.split('-')));
}

// Workers have no reset record. Inspect names only, never the contents of a different run.
function locateTimestamped(root: string, native: string, codex: boolean, recorded: string | null): string | null {
  const matches = (path: string) => {
    if (!codex) return dirname(path) === root && PI_FILE.exec(basename(path))?.[1] === native;
    const match = ROLLOUT.exec(basename(path));
    return match !== null && match[4] === native && dirname(path) === join(root, match[1]!, match[2]!, match[3]!);
  };
  if (recorded !== null) {
    check(matches(recorded));
    return recorded;
  }
  let found: string | null = null;
  let entries = 8192;
  for (const directory of codex ? codexDays(root, native) : [root]) {
    const stat = entry(directory);
    if (!stat) continue;
    check(stat.isDirectory());
    const dir = opendirSync(directory);
    try {
      for (let item = dir.readSync(); item; item = dir.readSync()) {
        check(--entries >= 0);
        if (!item.name.endsWith((codex ? '-' : '_') + native + '.jsonl')) continue;
        const path = join(directory, item.name);
        const parsed = (codex ? ROLLOUT : PI_FILE).exec(item.name);
        check(parsed);
        if (parsed.at(-1) !== native) continue;
        check(matches(path) && item.isFile() && found === null);
        found = path;
      }
    } finally { dir.closeSync(); }
  }
  return found;
}

function logPath(job: Job, cwd: string, recorded: string | null): string | null {
  const { env, runtime, native } = job;
  const home = requireHome(env);
  if (runtime === 'claude') {
    const path = join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), native + '.jsonl');
    check(recorded === null || recorded === path);
    return path;
  }
  if (runtime === 'agy') {
    const roots = ANTIGRAVITY_BRAIN_ROOTS.map(root => join(home, root, native, '.system_generated', 'logs'));
    const directory = recorded === null ? join(home, '.gemini/antigravity-cli/brain', native, '.system_generated', 'logs') : dirname(recorded);
    check(roots.includes(directory));
    const full = join(directory, 'transcript_full.jsonl');
    const compact = join(directory, 'transcript.jsonl');
    check(recorded === null || recorded === full || recorded === compact);
    return recorded === full || entry(full) ? full : compact;
  }
  if (runtime === 'pi') {
    const project = '--' + cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--';
    return locateTimestamped(join(piAgentDir(home, env), 'sessions', project), native, false, recorded);
  }
  return locateTimestamped(join(env.CODEX_HOME || join(home, '.codex'), 'sessions'), native, true, recorded);
}

function json(line: string): Record<string, unknown> {
  const value: unknown = JSON.parse(line);
  check(isRecord(value));
  return value;
}

function verifyHeader(job: Job, cwd: string, line: string): void {
  const first = json(line);
  if (job.runtime === 'pi') check(first.type === 'session' && first.id === job.native && first.cwd === cwd && !first.parentSession);
  if (job.runtime === 'codex') {
    check(first.type === 'session_meta' && isRecord(first.payload)
      && first.payload.id === job.native && first.payload.cwd === cwd && !first.payload.forked_from_id);
  }
}

function hidden(value: Record<string, unknown>): boolean {
  return value.isSidechain === true || value.isMeta === true || value.hidden === true || value.isHidden === true
    || value.isCompactSummary === true || value.isSynthetic === true || value.model === '<synthetic>'
    || value.internal === true || value.isInternal === true || value.visible === false
    || value.visibility === 'private' || value.visibility === 'internal' || value.visibility === 'hidden'
    || value.phase === 'analysis' || (value.channel != null && value.channel !== 'final' && value.channel !== 'commentary');
}

// Claude Code writes text absorbed during a turn as a `queued_command` attachment with no `user` row.
function claudeTypedMidTurnPrompt(row: Record<string, unknown>): unknown {
  const { attachment } = row;
  if (!isRecord(attachment) || attachment.type !== 'queued_command' || hidden(attachment)) return null;
  if (attachment.commandMode !== 'prompt' || attachment.humanTurn !== true) return null;
  if (attachment.textNotTyped === true || attachment.rowSource != null) return null;
  if (attachment.recipient != null && attachment.recipient !== 'all') return null;
  if (!isRecord(attachment.origin) || attachment.origin.kind !== 'human') return null;
  const { prompt } = attachment;
  if (typeof prompt === 'string') return prompt.trim() === '' ? null : prompt;
  return Array.isArray(prompt) && prompt.length > 0 ? prompt : null;
}

// The shared evidence adapter does not retain host visibility flags. Check them on the
// original envelope and blank thinking before decoding. The adapter owns all part formats.
function admitRecord(job: Job, cwd: string, row: Record<string, unknown>): boolean {
  const { runtime, native } = job;
  check(row.sessionId === undefined || row.sessionId === native);
  check(row.session_id === undefined || row.session_id === native);
  check(row.conversation_id === undefined || row.conversation_id === native);
  check(row.conversationId === undefined || row.conversationId === native);
  check(row.cwd === undefined || row.cwd === cwd);
  if (hidden(row)) return false;
  if (runtime === 'agy') {
    if (typeof row.thinking === 'string') row.thinking = '';
    if (Array.isArray(row.tool_calls)) row.tool_calls = row.tool_calls.filter(call => isRecord(call) && !hidden(call));
    return row.type === 'USER_INPUT' || row.type === 'PLANNER_RESPONSE';
  }
  let message = runtime === 'codex' ? row.payload : row.message;
  if (runtime === 'codex') {
    check(row.type !== 'session_meta');
    if (!isRecord(message)) return false;
    check(message.thread_id === undefined || message.thread_id === native);
    check(message.session_id === undefined || message.session_id === native);
    if (row.type === 'turn_context') check(message.cwd === undefined || message.cwd === cwd);
    if (row.type !== 'response_item') return !hidden(message) && (row.type === 'turn_context'
      || (row.type === 'event_msg' && message.type === 'task_started'));
  } else if (runtime === 'pi') {
    check(row.type !== 'session');
    if (row.type !== 'message') return false;
  } else if (row.type === 'attachment') {
    const prompt = claudeTypedMidTurnPrompt(row);
    if (prompt === null) return false;
    check(row.sessionId === native && row.cwd === cwd);
    message = { role: 'user', content: prompt };
    row.message = message;
  } else {
    if (row.type !== 'user' && row.type !== 'assistant') return false;
    check(row.sessionId === native && row.cwd === cwd);
  }
  if (!isRecord(message) || hidden(message) || (message.recipient != null && message.recipient !== 'all')) return false;
  if (runtime === 'codex' && message.type === 'reasoning') {
    delete message.content;
    delete message.encrypted_content;
    if (!Array.isArray(message.summary)) return false;
    message.summary = message.summary.filter(block => isRecord(block) && typeof block.text === 'string' && !hidden(block))
      .map(block => ({ type: block.type, text: '' }));
  } else if (Array.isArray(message.content)) {
    message.content = message.content.filter(block => isRecord(block) && !hidden(block))
      .map(block => block.type === 'thinking' && typeof block.thinking === 'string' ? { type: block.type, thinking: '' } : block);
  }
  return true;
}

const inboxSources = Object.values(MAILBOX_INBOX_SOURCE);

function harnessText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === MAILBOX_WAKE_MESSAGE
    || inboxSources.some(source => trimmed.startsWith(source))
    || /^\s*(?:# AGENTS\.md instructions for |<(?:environment_context|user_instructions|developer_instructions|system-reminder|turn_aborted|subagent_notification|local-command-stdout|local-command-caveat|fb-inbox|hc)\b)/u.test(text);
}

function visiblePart(part: SessionLogPart, assistant: boolean): boolean {
  switch (part.kind) {
    case 'text': return !harnessText(part.text);
    case 'image': return true;
    case 'tool_call': return assistant && part.name.trim() !== '';
    case 'code_change': return assistant;
    case 'thinking': return assistant && part.text === '';
    case 'unknown': return false;
  }
}

// A Claude user row can also emit a tool result. All four hosts emit at most
// one visible message per row, even when that message contains many parts.
function visibleMessage(host: SessionLogHost, row: Record<string, unknown>): ConversationLogMessage | null {
  // Antigravity records whole seconds.
  const time = Date.parse(String(host === 'agy' ? row.created_at : row.timestamp));
  const at = Number.isNaN(time) ? null : time;
  let message: ConversationLogMessage | null = null;
  for (const entry of parseSessionLog(host, JSON.stringify(row)).entries) {
    if (entry.kind !== 'message' || (entry.role !== 'assistant' && entry.role !== 'user')) continue;
    const parts = entry.parts.filter(part => visiblePart(part, entry.role === 'assistant'));
    if (!parts.length) continue;
    check(message === null);
    message = { kind: entry.kind, role: entry.role, parts, at };
  }
  return message;
}

function readLog(job: Job, cwd: string, fd: number, size: number): ConversationLog {
  check(Number.isSafeInteger(size));
  const header = job.runtime === 'pi' || job.runtime === 'codex';
  // One lookbehind byte tells us whether the first byte in the window starts a complete row.
  const start = Math.max(0, size - WINDOW - 1);
  const window = bytes(fd, start, size - start);
  const entries = new Map<number, ConversationLogMessage>();
  const log: ConversationLog = { host: job.runtime, entries, source_truncated: size > WINDOW };
  if (header) {
    const head = start === 0 ? window.subarray(0, WINDOW) : bytes(fd, 0, WINDOW);
    const end = head.indexOf(10);
    check(end >= 0 || !log.source_truncated);
    verifyHeader(job, cwd, head.toString('utf8', 0, end < 0 ? head.length : end));
  }
  let cursor = 0;
  if (log.source_truncated || header) {
    const skip = window.indexOf(10);
    // A tail wholly inside one record has no complete rows to parse.
    if (skip < 0) return log;
    cursor = skip + 1;
  }
  while (cursor < window.length) {
    // Number log bytes from one so the first row cannot reuse the empty log's pane key m0.
    const position = start + cursor + 1;
    const newline = window.indexOf(10, cursor);
    const end = newline < 0 ? window.length : newline;
    const line = window.toString('utf8', cursor, end);
    cursor = end + 1;
    if (!line.trim()) continue;
    const row = json(line);
    if (!admitRecord(job, cwd, row)) continue;
    const message = visibleMessage(job.runtime, row);
    if (message) entries.set(position, message);
  }
  return log;
}

function observe(job: Job) {
  const terminal = hcGet(job.address, { env: job.env, timeoutMs: HC_TIMEOUT_MS });
  const { proof, cwd } = terminalProof(job, terminal);
  const record = sessionRecord(job);
  const path = logPath(job, cwd, record?.path ?? null);
  const stat = path === null ? null : entry(path);
  if (stat) check(stat.isFile() && stat.nlink === 1);
  const run = JSON.stringify([proof, record, path, stat && [identity(stat), stat.size, stat.mtimeMs, stat.ctimeMs]]);
  return { run, cwd, path, stat };
}

// hc supplies no hard/soft wrap map. Check the entire screen, including possible continuations,
// before separating visible lines. Withhold the whole frame when any fragment could be exposed.
function visiblePane(job: Job, screen: string): string {
  check(Buffer.byteLength(screen) <= 64 * 1024);
  const text = screen.replaceAll('\r\n', '\n');
  const lines = text.split('\n');
  check(lines.every(line => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line)));
  const rows = lines.map(line => line.replace(/^[\s│┃║|>]+|[\s│┃║|]+$/gu, ''));
  // Joining all rows can hide a token boundary at the start of a continuation pair.
  const pairs = rows.slice(1).map((row, index) => rows[index]! + row).join('\n');
  const { assignment_id, session_id } = job.target.seat;
  for (const candidate of new Set([text, pairs, rows.join(''), rows.join(' ')])) {
    check(!candidate.split('\n').some(harnessText));
    check(!/(?:thinking|reasoning|chain of thought|<\/?(?:analysis|think|private|internal)\b|\b(?:analysis|private|internal|tool result|system|developer)\s*:)/iu.test(candidate));
    check(isPublicDevActivityText(candidate) && isPublicConversationText(candidate));
    check(![job.native, job.address, assignment_id, session_id].some(id => candidate.includes(id)));
  }
  return text;
}

// hcRead and the host parsers are synchronous. A disposable thread owns one bounded read.
if (!isMainThread && parentPort && workerData?.kind === 'conversation-session') {
  const port = parentPort;
  const job: Job = workerData;
  try {
    const before = observe(job);
    port.once('message', () => {
      try {
        let result: ConversationSession;
        if (before.path && before.stat?.size) {
          const log = regular(before.path, before.stat, fd => readLog(job, before.cwd, fd, before.stat!.size));
          result = { source: 'log', log };
        } else {
          check(observe(job).run === before.run);
          const { text } = hcRead(job.address, 0, { env: job.env, timeoutMs: HC_TIMEOUT_MS });
          result = { source: 'pane', text: visiblePane(job, text) };
        }
        check(observe(job).run === before.run);
        port.postMessage(result);
      } catch { port.postMessage(UNAVAILABLE); }
    });
    port.postMessage('verify');
  } catch { port.postMessage(UNAVAILABLE); }
}

export async function readConversationSession(input: ConversationSessionInput): Promise<ConversationSession> {
  let job: Job;
  try { job = jobFor(input); } catch { return UNAVAILABLE; }
  if (input.signal?.aborted || active.has(job.address) || active.size >= CONVERSATION_SESSION_READS) return UNAVAILABLE;
  active.add(job.address);
  return new Promise<ConversationSession>(resolveRead => {
    let worker: Worker | undefined;
    let finished = false;
    const finish = (result: ConversationSession) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', abort);
      void worker?.terminate();
      resolveRead(result);
    };
    const abort = () => finish(UNAVAILABLE);
    const timer = setTimeout(abort, 2500);
    input.signal?.addEventListener('abort', abort, { once: true });
    const current = async () => {
      check(!finished && await input.isCurrent() === true && !finished);
      check(input.repoRoot === job.root && input.repositoryId === job.target.seat.repository_id
        && sameMailboxSeatBinding(job.target.seat, input.target.seat) && input.target.host === job.target.host
        && input.target.native_session_id === job.native && input.target.hc_address === job.address);
    };
    void current().then(() => {
      if (finished) return;
      worker = new Worker(new URL(import.meta.url), { env: job.env, workerData: job });
      worker.on('error', abort);
      worker.once('exit', abort);
      worker.on('message', (result: ConversationSession | 'verify') => {
        if (finished || (result !== 'verify' && result.source === 'unavailable')) return abort();
        if (result !== 'verify') worker?.off('exit', abort);
        void current().then(() => {
          if (result === 'verify') worker?.postMessage('read');
          else finish(result);
        }).catch(abort);
      });
    }).catch(abort);
  }).finally(() => active.delete(job.address));
}
