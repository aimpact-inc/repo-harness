import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'fs';
import { basename, join, resolve } from 'path';
import { isJsonlReviewLaunch } from '../../core/board/acceptance-gate/review';
import { hcStatusClass } from '../../core/board/seats-dispatch/desk';
import { isRecord } from '../../core/evidence/is-record';
import { parseSessionLog, type SessionLog, type SessionLogEntry, type SessionLogHost, type SessionLogMessage } from '../../core/review/session-log';
import { piAgentDir } from '../pi-agent-dir';
import { osAccountHome } from '../runtime/os-account-home';
import type { HcTerminal } from '../terminal/herdr-core';
import { RH_LABEL } from '../terminal/herdr-labels';

/** The hosts whose sessions are found by working directory. agy has its own recorded binding. */
export type EvidenceHost = Exclude<SessionLogHost, 'agy'>;

/** The directory pi-coding-agent's `getDefaultSessionDirPath` names: agent dir, `sessions`, then the cwd without its leading separator, `/`, `\` and `:` as `-`, wrapped in `--`. */
function piSessionDirectory(agentDir: string, cwd: string): string {
  return join(agentDir, 'sessions', '--' + resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--');
}

/** Claude Code keeps a project's sessions under `projects/<cwd with every non-alphanumeric as '-'>`. */
function claudeSessionDirectory(configDir: string, cwd: string): string {
  return join(configDir, 'projects', resolve(cwd).replace(/[^A-Za-z0-9]/g, '-'));
}

const envDirectory = (name: string, fallback: string): string => {
  const configured = process.env[name];
  return configured === undefined || configured === '' ? fallback : configured;
};

function jsonlIn(directory: string): string[] {
  try {
    return readdirSync(directory).filter((name) => name.endsWith('.jsonl')).map((name) => join(directory, name));
  } catch {
    return [];
  }
}

/** The first line of a file, read in chunks: a Codex `session_meta` line carries the whole base instructions. */
function firstLine(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const chunk = Buffer.alloc(65536);
    let text = '';
    for (let read = readSync(fd, chunk, 0, chunk.length, null); read > 0 && !text.includes('\n'); read = readSync(fd, chunk, 0, chunk.length, null)) text += chunk.toString('utf8', 0, read);
    return text.split('\n')[0]!;
  } finally { closeSync(fd); }
}

/** Codex writes `sessions/YYYY/MM/DD/rollout-*.jsonl` for every working directory; the `session_meta` line names the one of each. */
function codexSessionFiles(codexHome: string, cwd: string): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.jsonl')) {
        try {
          const meta = JSON.parse(firstLine(path));
          if (meta?.type === 'session_meta' && typeof meta.payload?.cwd === 'string' && realpathSync(meta.payload.cwd) === cwd) found.push(path);
        } catch { /* a file that is no rollout of this working directory */ }
      }
    }
  };
  walk(join(codexHome, 'sessions'));
  return found;
}

export interface SeatSessionFiles {
  readonly files: readonly { readonly host: EvidenceHost; readonly path: string }[];
  readonly piDirectory: string;
  readonly claudeDirectory: string;
}

/** Every Pi, Claude and Codex session file of one real working directory. */
export function seatSessionFiles(home: string, realCwd: string): SeatSessionFiles {
  const piDirectory = piSessionDirectory(piAgentDir(home), realCwd);
  const claudeDirectory = claudeSessionDirectory(envDirectory('CLAUDE_CONFIG_DIR', join(home, '.claude')), realCwd);
  return {
    files: [
      ...jsonlIn(piDirectory).map(path => ({ host: 'pi' as const, path })),
      ...jsonlIn(claudeDirectory).map(path => ({ host: 'claude' as const, path })),
      ...codexSessionFiles(envDirectory('CODEX_HOME', join(home, '.codex')), realCwd).map(path => ({ host: 'codex' as const, path })),
    ],
    piDirectory,
    claudeDirectory,
  };
}

/** Read one host session file. Refuse a link or any other file that can stand in for the record of the host. */
export function readSessionFile(path: string): Buffer {
  const entry = lstatSync(path);
  // Windows has neither flag; there the comparison with lstat refuses a link.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!entry.isFile() || !opened.isFile() || opened.nlink !== 1 || opened.dev !== entry.dev || opened.ino !== entry.ino) {
      throw new Error('a session file is not one regular file');
    }
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

interface SeatLaunch {
  readonly worktree: string;
  readonly host: EvidenceHost;
  /** The exact launched task text. It ends with a review launch id line, so no other launch shares it. */
  readonly launch: string;
}

export interface SeatSessionEvidenceRequest extends SeatLaunch {
  /** A fresh `hcGet` result. */
  readonly terminal: HcTerminal;
}

/** The launcher and the receipt supply these values. Neither the stored answer nor the stored model is an input. */
export interface RecordedSeatSessionRequest extends SeatLaunch {
  /** The session id that the first collection observed. */
  readonly session_id: string;
}

export type SeatSessionRefusal =
  | 'agy_unsupported' | 'launch_invalid' | 'launch_mismatch' | 'worktree_mismatch' | 'seat_not_done'
  | 'session_unreadable' | 'session_missing' | 'session_ambiguous' | 'launch_repeated' | 'host_mismatch'
  | 'session_corrupt' | 'session_unidentified' | 'session_mismatch' | 'launch_altered' | 'session_not_fresh' | 'user_intervened'
  | 'turn_changed' | 'model_missing' | 'model_ambiguous' | 'output_missing';

export type SeatSessionEvidenceResult =
  | {
    readonly ok: true;
    readonly host: EvidenceHost;
    readonly session_id: string;
    /** The one model that the host log names for the launch turn. */
    readonly model: string;
    /** The assistant text after the last tool use of the launch turn. */
    readonly output: string;
  }
  | { readonly ok: false; readonly code: SeatSessionRefusal; readonly message: string };

const refuse = (code: SeatSessionRefusal, message: string): SeatSessionEvidenceResult => ({ ok: false, code, message });

const textOf = (entry: SessionLogMessage): string => entry.parts.flatMap(part => part.kind === 'text' ? [part.text] : []).join('\n');

const holdsLaunch = (entry: SessionLogEntry, launch: string): entry is SessionLogMessage =>
  entry.kind === 'message' && entry.role === 'user' && textOf(entry).includes(launch);

function realDirectory(path: string | null | undefined): string | null {
  if (path == null) return null;
  try { return realpathSync(path); } catch { return null; }
}

/** The id that the host records name. The file name must carry the same id. */
function sessionId(host: EvidenceHost, path: string, records: readonly Record<string, unknown>[]): string | null {
  const ids = new Set(records.flatMap(record => {
    const id = host === 'claude' ? record.sessionId
      : host === 'pi' ? (record.type === 'session' ? record.id : undefined)
      : record.type === 'session_meta' && isRecord(record.payload) ? record.payload.id : undefined;
    return typeof id === 'string' && id !== '' ? [id] : [];
  }));
  const [id] = ids;
  if (id === undefined || ids.size !== 1) return null;
  const name = basename(path, '.jsonl');
  return name === id || (host !== 'claude' && name.endsWith((host === 'pi' ? '_' : '-') + id)) ? id : null;
}

/** The directory that the host records for the launch. Claude Code gives `a-b` and `a/b` the same project directory, and a later Claude record follows `cd`. */
function launchDirectory(host: EvidenceHost, lines: readonly string[], records: readonly Record<string, unknown>[], launch: string): string | null {
  const at = host === 'claude'
    ? lines.findIndex(line => parseSessionLog(host, line).entries.some(entry => holdsLaunch(entry, launch)))
    : records.findIndex(record => record.type === (host === 'pi' ? 'session' : 'session_meta'));
  const record = records[at];
  const cwd = host === 'codex' ? isRecord(record?.payload) && record.payload.cwd : record?.cwd;
  return typeof cwd === 'string' ? realDirectory(cwd) : null;
}

/** Claude records a message that the user sends during a turn as a queued command, not as a user message. */
function isUserInput(entry: SessionLogEntry): boolean {
  if (entry.kind === 'message') return entry.role === 'user';
  if (entry.host !== 'claude' || !isRecord(entry.value)) return false;
  return entry.hostKind === 'queue-operation'
    || (isRecord(entry.value.attachment) && entry.value.attachment.type === 'queued_command');
}

/** A tool call or tool result supersedes earlier assistant text. One reply can span many records. Progress text is no answer. */
function finalOutput(entries: readonly SessionLogEntry[]): string {
  let texts: string[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'message' || entry.phase === 'commentary') continue;
    const final = entry.role === 'assistant'
      && !entry.parts.some(part => part.kind === 'tool_call' || part.kind === 'code_change');
    if (!final) texts = [];
    else if (entry.parts.some(part => part.kind === 'text')) texts.push(textOf(entry));
  }
  return texts.join('\n');
}

/**
 * Verify the one session that holds the launch, from the host log only.
 * The session must hold the launch once, with no earlier output and no later user input.
 */
function verifyLaunchSession(cwd: string, host: EvidenceHost, launch: string): SeatSessionEvidenceResult {
  const bound: { readonly host: EvidenceHost; readonly path: string; readonly text: string; readonly log: SessionLog; readonly launches: readonly number[] }[] = [];
  for (const file of seatSessionFiles(osAccountHome(), cwd).files) {
    let text: string;
    try { text = readSessionFile(file.path).toString('utf8'); } catch { return refuse('session_unreadable', `a ${file.host} session file of the review worktree is unreadable`); }
    const log = parseSessionLog(file.host, text);
    const launches = log.entries.flatMap((entry, index) => holdsLaunch(entry, launch) ? [index] : []);
    if (launches.length > 0) bound.push({ ...file, text, log, launches });
  }
  const [session] = bound;
  if (session === undefined) return refuse('session_missing', 'no session of the review worktree holds the launch text');
  if (bound.length > 1) return refuse('session_ambiguous', `${bound.length} sessions hold the launch text`);
  if (session.launches.length > 1) return refuse('launch_repeated', `the session holds the launch text ${session.launches.length} times`);
  if (session.host !== host) return refuse('host_mismatch', `the launch text is in a ${session.host} session, not a ${host} session`);

  const { entries, turns } = session.log;
  if (entries.some(entry => entry.kind === 'unknown' && (entry.hostKind === 'invalid_json' || entry.hostKind === 'invalid_entry'))) {
    return refuse('session_corrupt', 'the session has a record that is not a JSON object');
  }
  const lines = session.text.split('\n').filter(line => line.trim() !== '');
  const records = lines.map(line => JSON.parse(line) as Record<string, unknown>);
  const session_id = sessionId(host, session.path, records);
  if (session_id === null) return refuse('session_unidentified', 'the session records and file name do not name one session id');
  if (launchDirectory(host, lines, records, launch) !== cwd) return refuse('worktree_mismatch', 'the session does not record the launch in the review worktree');

  const at = session.launches[0]!;
  const launched = entries[at] as SessionLogMessage;
  const after = entries.slice(at + 1);
  if (textOf(launched) !== launch) return refuse('launch_altered', 'the launch message has other text in addition to the launch text');
  if (entries.slice(0, at).some(entry => entry.kind === 'message' && entry.role === 'assistant')) {
    return refuse('session_not_fresh', 'the session has assistant output before the launch');
  }
  if (after.some(isUserInput)) return refuse('user_intervened', 'the session has user input after the launch');

  // A Codex launch message can come before the record that names its turn, so the reply names the launch turn.
  const replyTurns = new Set(after.flatMap(entry => entry.kind === 'message' ? [entry.turn] : []));
  const [replyTurn] = replyTurns;
  if (replyTurn === undefined) return refuse('output_missing', 'the session has no reply to the launch');
  if (replyTurns.size > 1) return refuse('turn_changed', `the session has ${replyTurns.size} turns after the launch`);
  const models = turns.find(turn => turn.id === replyTurn)?.models ?? [];
  const [model] = models;
  if (model === undefined) return refuse('model_missing', 'the session log names no model for the launch turn');
  if (models.length > 1) return refuse('model_ambiguous', `the session log names ${models.length} models for the launch turn`);
  const output = finalOutput(after);
  if (output.trim() === '') return refuse('output_missing', 'the launch turn does not end with assistant text');
  // Codex names the model for each turn. Claude and Pi name it on each message, and a host error message names none.
  if (host !== 'codex') {
    const last = lines.map(line => parseSessionLog(host, line)).filter(log => log.entries.some(entry => entry.kind === 'message')).at(-1);
    if (!last?.turns.some(turn => turn.models.includes(model))) return refuse('model_missing', 'the last message of the session names no model');
  }
  return { ok: true, host, session_id, model, output };
}

/**
 * Read the final output of a one-shot seat and the model that its host log names.
 * `review collect` accepts later turns and an unknown model; this reader refuses both.
 */
export function readSeatSessionEvidence({ terminal, worktree, host, launch }: SeatSessionEvidenceRequest): SeatSessionEvidenceResult {
  if (terminal.labels[RH_LABEL.agyReview] !== undefined || terminal.foreground?.name === 'agy') {
    return refuse('agy_unsupported', 'an agy seat has no session evidence for this reader');
  }
  if (!isJsonlReviewLaunch(launch)) return refuse('launch_invalid', 'the launch text does not end with a review launch id');
  if (terminal.argv?.at(-1) !== launch) return refuse('launch_mismatch', 'the terminal was not launched with this launch text');
  const cwd = realDirectory(terminal.cwd);
  if (cwd === null || cwd !== realDirectory(worktree)) return refuse('worktree_mismatch', 'the terminal does not run in the review worktree');
  const status = hcStatusClass(terminal.status?.state ?? null);
  if (terminal.state !== 'live' || (status !== 'done' && status !== 'idle')) return refuse('seat_not_done', 'the terminal is not a live seat with a finished turn');
  return verifyLaunchSession(cwd, host, launch);
}

/**
 * Read the same evidence again after the terminal of the seat closed.
 * The log does not prove that the turn finished: the first collection read that from the live terminal.
 * Compare the result with the receipt of that collection.
 */
export function readRecordedSeatSessionEvidence({ worktree, host, launch, session_id }: RecordedSeatSessionRequest): SeatSessionEvidenceResult {
  if (!isJsonlReviewLaunch(launch)) return refuse('launch_invalid', 'the launch text does not end with a review launch id');
  const cwd = realDirectory(worktree);
  if (cwd === null) return refuse('worktree_mismatch', 'the review worktree does not exist');
  const evidence = verifyLaunchSession(cwd, host, launch);
  return evidence.ok && evidence.session_id !== session_id
    ? refuse('session_mismatch', 'the session that holds the launch text is not the recorded session')
    : evidence;
}
