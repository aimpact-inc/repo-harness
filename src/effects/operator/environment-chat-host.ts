import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { claudeRuntime, serveMcpTools, type RawEvent, type Session, type SessionOptions } from '@botiverse/oar';
import { initialSessionView, promptAndWait, reduceSessionView } from '@botiverse/oar/observe';

import {
  decodeEnvironmentChatView,
  ENVIRONMENT_CHAT_MCP_SERVER,
  ENVIRONMENT_CHAT_PROTOCOL,
  ENVIRONMENT_CHAT_VIEW_KIND,
  environmentChatClaudeLaunchArgs,
  environmentChatToolName,
  environmentRecheckState,
  isEnvironmentChatRuntimeId,
  isEnvironmentChatSessionId,
  publicEnvironmentChatText,
  type EnvironmentChatRuntimeId,
  type EnvironmentChatSource,
  type EnvironmentChatToolV1,
  type EnvironmentChatTurnState,
  type EnvironmentChatTurnV1,
  type EnvironmentChatViewV1,
} from '../../core/operator/environment-chat';
import { publishFileByRename } from '../atomic-append';
import { environmentChatTools, type EnvironmentChatToolPorts, type EnvironmentChatTurnLedger } from './environment-chat-tools';
import { operatorStateDir } from './write-audit';

/**
 * The environment chat host (G40). It keeps the open OAR sessions of the
 * Environment page, runs at most one turn per session, folds each turn with
 * `@botiverse/oar/observe` into the public view, and reruns the setup check
 * of a repair turn when the turn ends. The session record and the public turns
 * live in `~/.repo-harness/operator/environment-chat/<sid>/`, so a session
 * continues with `resume` after a restart.
 */

export type EnvironmentChatHostFailure = 'session_not_found' | 'turn_active' | 'no_active_turn' | 'runtime_unavailable' | 'runtime_not_restrictable';

export class EnvironmentChatHostError extends Error {
  constructor(readonly code: EnvironmentChatHostFailure) {
    super(code);
    this.name = 'EnvironmentChatHostError';
  }
}

/** Opens one session. Production opens claude; tests open OAR's scripted runtime. */
export interface EnvironmentChatRuntimePort {
  readonly open: (runtime: EnvironmentChatRuntimeId, options: SessionOptions) => Promise<Session>;
}

const OPEN_TIMEOUT_MS = 30_000;

export const claudeEnvironmentChatRuntime: EnvironmentChatRuntimePort = {
  async open(runtime, options) {
    if (runtime !== 'claude') throw new EnvironmentChatHostError('runtime_not_restrictable');
    const installation = await claudeRuntime.installation!({ timeoutMs: OPEN_TIMEOUT_MS });
    if (installation.kind !== 'available') throw new EnvironmentChatHostError('runtime_unavailable');
    return claudeRuntime.session(installation, options);
  },
};

const SYSTEM_PROMPT = [
  'You repair the local agent environment of this machine for repo-harness.',
  'Use only the rh tools: setup_check, run_repair_action, read_config_file, write_config_file and update_config_keys.',
  'To change hooks in ~/.claude/settings.json, use update_config_keys: it keeps the other keys, which a read may mask.',
  'You never write code and never change a code repository.',
  'Credentials, login, permissions and deletion stay with the user: give the command, do not act.',
].join(' ');

export const ENVIRONMENT_CHAT_TURN_TIMEOUT_MS = 15 * 60_000;
/** Open sessions beyond this close, oldest idle first; a closed session continues with `resume`. */
export const ENVIRONMENT_CHAT_LIVE_SESSIONS = 4;

interface SessionRecordV1 {
  readonly protocol: typeof ENVIRONMENT_CHAT_PROTOCOL;
  readonly session_id: string;
  readonly runtime: EnvironmentChatRuntimeId;
  readonly native_session_id: string;
}

interface TurnEntry {
  readonly turn_id: string;
  readonly source: EnvironmentChatSource;
  readonly action_id: string | null;
  readonly prompt: string;
  state: EnvironmentChatTurnState;
  reply: string;
  readonly tools: EnvironmentChatToolV1[];
  recheck: EnvironmentChatTurnV1['recheck'];
  /** The index of the first native record of the turn, while it runs. */
  readonly record_from: number;
  readonly controller: AbortController;
}

interface SessionEntry {
  readonly session_id: string;
  readonly runtime: EnvironmentChatRuntimeId;
  readonly directory: string;
  readonly turns: TurnEntry[];
  native: Session | null;
  served: { readonly close: () => Promise<void> } | null;
  active: TurnEntry | null;
  last_used: number;
}

export interface EnvironmentChatHostOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** The home that `~` paths name; HOME by default. */
  readonly home?: string;
  readonly runtime: EnvironmentChatRuntimePort;
  readonly tools: EnvironmentChatToolPorts;
  /** Called after each recheck, so the setup collector refreshes the Environment page. */
  readonly after_recheck?: () => void;
  readonly turn_timeout_ms?: number;
}

export interface EnvironmentChatStart {
  readonly session_id: string | null;
  readonly runtime: EnvironmentChatRuntimeId | null;
  readonly text: string;
  readonly source: EnvironmentChatSource;
  readonly action_id: string | null;
}

export interface EnvironmentChatHost {
  readonly start: (input: EnvironmentChatStart) => Promise<{ readonly session_id: string; readonly turn_id: string }>;
  readonly abort: (sessionId: string) => { readonly session_id: string; readonly turn_id: string };
  /** The public view; null when no session has this id. */
  readonly view: (sessionId: string) => EnvironmentChatViewV1 | null;
  /** Resolves when every turn and recheck in flight has settled (tests). */
  readonly settled: () => Promise<void>;
  readonly close: () => Promise<void>;
}

/** The reply text and the unexpected tools of one turn, folded from its native records. */
function foldTurn(records: readonly RawEvent[], home: string): { readonly reply: string; readonly tools: readonly EnvironmentChatToolV1[] } {
  let view = initialSessionView();
  for (const record of records) view = reduceSessionView(view, record);
  const text: string[] = [];
  const tools: EnvironmentChatToolV1[] = [];
  for (const message of view.messages) {
    if (message.kind !== 'turn' && message.kind !== 'activity') continue;
    for (const section of message.sections) {
      for (const part of section.parts) {
        if (part.kind === 'text' && section.agentPath.length === 0) text.push(part.text);
        if (part.kind !== 'tool') continue;
        const tool = environmentChatToolName(part.tool);
        // The served rh tools report through the ledger; any other tool is shown by name only.
        if (tool.category !== 'other') continue;
        tools.push(Object.freeze({ name: tool.name, category: 'other', state: part.result === 'running' ? 'running' : part.result === 'ok' ? 'ok' : 'failed', file: null, refusal: null }));
      }
    }
  }
  return { reply: publicEnvironmentChatText(text.join(''), home), tools };
}

function publicTurn(turn: TurnEntry): EnvironmentChatTurnV1 {
  return Object.freeze({
    turn_id: turn.turn_id,
    source: turn.source,
    action_id: turn.action_id,
    prompt: turn.prompt,
    state: turn.state,
    reply: turn.reply,
    tools: Object.freeze([...turn.tools]),
    recheck: turn.recheck,
  });
}

function turnState(run: Awaited<ReturnType<typeof promptAndWait>> | null, aborted: boolean): EnvironmentChatTurnState {
  if (run === null) return aborted ? 'aborted' : 'failed';
  if (run.kind === 'ended') return run.outcome.kind === 'completed' ? 'completed' : run.outcome.kind === 'aborted' ? 'aborted' : 'failed';
  if (run.kind === 'interrupted') return run.by === 'signal' ? 'aborted' : 'failed';
  return 'failed';
}

export function createEnvironmentChatHost(options: EnvironmentChatHostOptions): EnvironmentChatHost {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? homedir();
  const root = join(operatorStateDir(env), 'environment-chat');
  const sessions = new Map<string, SessionEntry>();
  const work = new Set<Promise<void>>();
  const closing = new AbortController();
  let closed = false;

  const track = (promise: Promise<void>) => {
    const tracked = promise.catch(() => {}).finally(() => work.delete(tracked));
    work.add(tracked);
  };

  const viewOf = (entry: SessionEntry): EnvironmentChatViewV1 => decodeEnvironmentChatView({
    protocol: ENVIRONMENT_CHAT_PROTOCOL,
    kind: ENVIRONMENT_CHAT_VIEW_KIND,
    session_id: entry.session_id,
    runtime: entry.runtime,
    active_turn: entry.active?.turn_id ?? null,
    turns: entry.turns.map((turn) => {
      if (turn !== entry.active || entry.native === null) return publicTurn(turn);
      const live = foldTurn(entry.native.records().slice(turn.record_from), home);
      return publicTurn({ ...turn, reply: live.reply, tools: [...turn.tools, ...live.tools] });
    }),
  });

  const persistTurns = (entry: SessionEntry) => {
    const body = Buffer.from(JSON.stringify(entry.turns.map(publicTurn)));
    publishFileByRename(join(entry.directory, 'turns.json'), body, join(entry.directory, `.turns-${randomUUID()}.tmp`));
  };

  const ledgerOf = (entry: SessionEntry) => (): EnvironmentChatTurnLedger | null => {
    const turn = entry.active;
    if (turn === null) return null;
    return { action_id: turn.action_id, record: (tool) => { if (entry.active === turn) turn.tools.push(tool); } };
  };

  /** Closes the oldest idle live session when the live cap is full. It stays resumable from disk. */
  const makeRoom = async () => {
    const live = [...sessions.values()].filter(entry => entry.native !== null);
    if (live.length < ENVIRONMENT_CHAT_LIVE_SESSIONS) return;
    const idle = live.filter(entry => entry.active === null).sort((left, right) => left.last_used - right.last_used)[0];
    if (idle === undefined) throw new EnvironmentChatHostError('runtime_unavailable');
    await detach(idle);
  };

  const detach = async (entry: SessionEntry) => {
    const native = entry.native;
    const served = entry.served;
    entry.native = null;
    entry.served = null;
    await native?.dispose().catch(() => {});
    await served?.close().catch(() => {});
  };

  /** Serves the rh tools and opens the native session; `resume` continues a recorded one. */
  const attach = async (entry: SessionEntry, resume: string | null): Promise<void> => {
    await makeRoom();
    const workspace = join(entry.directory, 'workspace');
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    const served = await serveMcpTools({
      name: ENVIRONMENT_CHAT_MCP_SERVER,
      tools: environmentChatTools({ home, backup_dir: join(entry.directory, 'backups'), ports: options.tools, turn: ledgerOf(entry) }),
      instructions: SYSTEM_PROMPT,
    });
    let native: Session;
    try {
      native = await options.runtime.open(entry.runtime, {
        cwd: workspace,
        mcpServers: [served.server],
        launchArgs: environmentChatClaudeLaunchArgs(),
        userConfiguration: 'exclude',
        appendSystemPrompt: SYSTEM_PROMPT,
        ...(resume === null ? {} : { resume }),
      });
    } catch (error) {
      await served.close().catch(() => {});
      throw error instanceof EnvironmentChatHostError ? error : new EnvironmentChatHostError('runtime_unavailable');
    }
    entry.native = native;
    entry.served = served;
  };

  /** Loads a recorded session; a running turn at the restart ends as failed. */
  const load = (sessionId: string): SessionEntry | null => {
    const directory = join(root, sessionId);
    if (!existsSync(join(directory, 'session.json'))) return null;
    try {
      const record = JSON.parse(readFileSync(join(directory, 'session.json'), 'utf8')) as SessionRecordV1;
      if (record.protocol !== ENVIRONMENT_CHAT_PROTOCOL || record.session_id !== sessionId || !isEnvironmentChatRuntimeId(record.runtime)
        || typeof record.native_session_id !== 'string' || record.native_session_id.length === 0) return null;
      const turnsPath = join(directory, 'turns.json');
      const stored = existsSync(turnsPath) ? JSON.parse(readFileSync(turnsPath, 'utf8')) as unknown[] : [];
      const ended = (Array.isArray(stored) ? stored : []).map(turn => ({ ...(turn as object), state: (turn as { state?: unknown }).state === 'running' ? 'failed' : (turn as { state?: unknown }).state }));
      const view = decodeEnvironmentChatView({ protocol: ENVIRONMENT_CHAT_PROTOCOL, kind: ENVIRONMENT_CHAT_VIEW_KIND, session_id: sessionId, runtime: record.runtime, active_turn: null, turns: ended });
      const entry: SessionEntry = {
        session_id: sessionId, runtime: record.runtime, directory,
        turns: view.turns.map(turn => ({ ...turn, tools: [...turn.tools], record_from: 0, controller: new AbortController(),
          recheck: turn.recheck?.state === 'running' ? { action_id: turn.recheck.action_id, state: 'unavailable' } : turn.recheck })),
        native: null, served: null, active: null, last_used: Date.now(),
      };
      sessions.set(sessionId, entry);
      return entry;
    } catch {
      return null;
    }
  };

  const nativeIdOf = (entry: SessionEntry): string | null => {
    try {
      return (JSON.parse(readFileSync(join(entry.directory, 'session.json'), 'utf8')) as SessionRecordV1).native_session_id;
    } catch {
      return null;
    }
  };

  const recheck = async (entry: SessionEntry, turn: TurnEntry, actionId: string) => {
    turn.recheck = { action_id: actionId, state: 'running' };
    persistTurns(entry);
    const read = await options.tools.check(closing.signal).catch(() => ({ ok: false as const }));
    // A recheck that could not run is `unavailable`, never `passed`.
    turn.recheck = { action_id: actionId, state: environmentRecheckState(actionId, read.ok ? read.snapshot : null) };
    persistTurns(entry);
    options.after_recheck?.();
  };

  /** The model gets the text the user sent; the view keeps only its public form. */
  const runTurn = async (entry: SessionEntry, turn: TurnEntry, native: Session, text: string) => {
    const run = await promptAndWait(native, text, {
      inputId: turn.turn_id,
      timeoutMs: options.turn_timeout_ms ?? ENVIRONMENT_CHAT_TURN_TIMEOUT_MS,
      signal: turn.controller.signal,
    }).catch(() => null);
    const folded = foldTurn(native.records().slice(turn.record_from), home);
    turn.reply = folded.reply;
    turn.tools.push(...folded.tools);
    turn.state = turnState(run, turn.controller.signal.aborted);
    entry.active = null;
    entry.last_used = Date.now();
    persistTurns(entry);
    if (turn.action_id !== null && !closed) await recheck(entry, turn, turn.action_id);
  };

  return Object.freeze({
    async start(input: EnvironmentChatStart) {
      if (closed) throw new EnvironmentChatHostError('runtime_unavailable');
      let entry: SessionEntry;
      if (input.session_id !== null) {
        if (!isEnvironmentChatSessionId(input.session_id)) throw new EnvironmentChatHostError('session_not_found');
        const found = sessions.get(input.session_id) ?? load(input.session_id);
        if (found === null) throw new EnvironmentChatHostError('session_not_found');
        if (found.active !== null) throw new EnvironmentChatHostError('turn_active');
        entry = found;
        if (entry.native === null) {
          const nativeId = nativeIdOf(entry);
          if (nativeId === null) throw new EnvironmentChatHostError('session_not_found');
          await attach(entry, nativeId);
        }
      } else {
        if (input.runtime === null) throw new EnvironmentChatHostError('runtime_not_restrictable');
        const sessionId = randomUUID();
        const directory = join(root, sessionId);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        entry = { session_id: sessionId, runtime: input.runtime, directory, turns: [], native: null, served: null, active: null, last_used: Date.now() };
        await attach(entry, null);
        const record: SessionRecordV1 = { protocol: ENVIRONMENT_CHAT_PROTOCOL, session_id: sessionId, runtime: input.runtime, native_session_id: entry.native!.id };
        publishFileByRename(join(directory, 'session.json'), Buffer.from(JSON.stringify(record)), join(directory, `.session-${randomUUID()}.tmp`));
        sessions.set(sessionId, entry);
      }
      const native = entry.native!;
      const turn: TurnEntry = {
        turn_id: randomUUID(), source: input.source, action_id: input.action_id,
        prompt: publicEnvironmentChatText(input.text, home), state: 'running', reply: '', tools: [], recheck: null,
        record_from: native.records().length, controller: new AbortController(),
      };
      entry.turns.push(turn);
      entry.active = turn;
      entry.last_used = Date.now();
      persistTurns(entry);
      track(runTurn(entry, turn, native, input.text).catch(() => {
        turn.state = 'failed';
        if (entry.active === turn) entry.active = null;
      }).then(() => undefined));
      return { session_id: entry.session_id, turn_id: turn.turn_id };
    },
    abort(sessionId: string) {
      const entry = sessions.get(sessionId);
      if (entry === undefined) {
        if (load(sessionId) === null) throw new EnvironmentChatHostError('session_not_found');
        throw new EnvironmentChatHostError('no_active_turn');
      }
      const turn = entry.active;
      if (turn === null) throw new EnvironmentChatHostError('no_active_turn');
      turn.controller.abort();
      return { session_id: entry.session_id, turn_id: turn.turn_id };
    },
    view(sessionId: string) {
      if (!isEnvironmentChatSessionId(sessionId)) return null;
      const entry = sessions.get(sessionId) ?? load(sessionId);
      return entry === null ? null : viewOf(entry);
    },
    async settled() {
      while (work.size > 0) await Promise.all([...work]);
    },
    async close() {
      if (closed) return;
      closed = true;
      closing.abort();
      for (const entry of sessions.values()) entry.active?.controller.abort();
      await Promise.all([...work]);
      await Promise.all([...sessions.values()].map(detach));
    },
  });
}
