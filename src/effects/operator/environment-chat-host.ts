import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  decodeEnvironmentChatView,
  ENVIRONMENT_CHAT_MCP_SERVER,
  ENVIRONMENT_CHAT_PROTOCOL,
  ENVIRONMENT_CHAT_VIEW_KIND,
  ENVIRONMENT_SEAT_TIERS_ACTION,
  environmentChatClaudeLaunchArgs,
  environmentChatToolName,
  environmentRecheckState,
  isEnvironmentChatModel,
  isEnvironmentChatRuntimeId,
  isEnvironmentChatSessionId,
  isEnvironmentSeatTiersPreview,
  localEnvironmentChatText,
  type EnvironmentChatRuntimeId,
  type EnvironmentChatSource,
  type EnvironmentChatToolV1,
  type EnvironmentChatTurnState,
  type EnvironmentChatTurnV1,
  type EnvironmentChatViewV1,
} from '../../core/operator/environment-chat';
import { publishFileByRename } from '../atomic-append';
import { environmentChatTools, pendingSeatTiersTurn, type EnvironmentChatToolPorts, type EnvironmentChatTurnLedger, type SeatTiersProposalIdentity } from './environment-chat-tools';
import { serveHostTools } from './host-tools';
import { openRestrictedClaudeSession, type ClaudeSession, type ClaudeSessionOptions } from './restricted-claude-session';
import { operatorStateDir } from './write-audit';

/**
 * The Environment page runs one turn at a time per Claude session and
 * reruns the setup check when a repair turn ends. The session record and the public turns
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

export interface EnvironmentChatRuntimePort {
  readonly open: (runtime: EnvironmentChatRuntimeId, options: ClaudeSessionOptions) => Promise<ClaudeSession>;
}

export const claudeEnvironmentChatRuntime: EnvironmentChatRuntimePort = {
  async open(runtime, options) {
    if (runtime !== 'claude') throw new EnvironmentChatHostError('runtime_not_restrictable');
    return openRestrictedClaudeSession(options);
  },
};

const SYSTEM_PROMPT = [
  'You repair the local agent environment of this machine for repo-harness.',
  'Use only the rh tools: setup_check, run_repair_action, read_config_file, write_config_file, update_config_keys, read_seat_tiers, preview_seat_tiers, apply_seat_tiers, read_security_findings, preview_security_review and apply_security_review.',
  'To change hooks in ~/.claude/settings.json, use update_config_keys: it keeps the other keys, which a read may mask.',
  'For doctor.seat-tiers, call read_seat_tiers and preview_seat_tiers, show the user the table and ask for confirmation. Call apply_seat_tiers only after the user confirms that table in a later message. Never change seats with a config file tool.',
  'Only when the user explicitly requests a security scan, call read_security_findings and explain each finding in plain words: the file, what runs, when it runs, and that a masked or missing command must be read in that file. Call preview_security_review with the entries you propose, list every proposed entry with its reason and ask for confirmation. For a part of the list, preview that part again. Call apply_security_review only after the user confirms that list in a later message. Never remove or change a hook to clear a finding.',
  'You never write code and never change a code repository.',
  'When a tool refuses with global_cli_outdated or global_cli_version_unknown, stop, tell the user why and give the command in the answer. Try no other tool.',
  'Credentials, login, permissions and deletion stay with the user: give the command, do not act.',
].join(' ');

export const ENVIRONMENT_CHAT_TURN_TIMEOUT_MS = 15 * 60_000;
/** Open sessions beyond this close, oldest idle first; a closed session continues with `resume`. */
export const ENVIRONMENT_CHAT_LIVE_SESSIONS = 4;

interface SessionRecordV1 {
  readonly protocol: typeof ENVIRONMENT_CHAT_PROTOCOL;
  readonly session_id: string;
  readonly runtime: EnvironmentChatRuntimeId;
  readonly model: string | null;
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
  consumedSeatTiersProposal?: SeatTiersProposalIdentity;
  readonly controller: AbortController;
}

interface SessionEntry {
  readonly session_id: string;
  readonly runtime: EnvironmentChatRuntimeId;
  readonly model: string | null;
  readonly directory: string;
  readonly turns: TurnEntry[];
  native: ClaudeSession | null;
  served: { readonly close: () => Promise<void> } | null;
  active: TurnEntry | null;
  opening: boolean;
  last_used: number;
}

export interface EnvironmentChatHostOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** The home that `~` paths name; HOME by default. */
  readonly home?: string;
  readonly runtime: EnvironmentChatRuntimePort;
  readonly tools: EnvironmentChatToolPorts;
  /** Called after each recheck and after a typed turn that changed the environment, so the Environment page shows the new state. */
  readonly refresh_setup?: () => void;
  readonly turn_timeout_ms?: number;
}

export interface EnvironmentChatStart {
  readonly session_id: string | null;
  readonly runtime: EnvironmentChatRuntimeId | null;
  /** Set only when a new session opens; null uses the runtime default. */
  readonly model: string | null;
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

function projectTurn(view: NonNullable<ReturnType<ClaudeSession['view']>>, home: string): { readonly reply: string; readonly tools: readonly EnvironmentChatToolV1[] } {
  // The served rh tools already report through the ledger.
  const tools = view.tools.flatMap(use => {
    const tool = environmentChatToolName(use.name);
    return tool.category === 'other' ? [{ name: tool.name, category: 'other' as const, state: use.state, file: null, refusal: null }] : [];
  });
  return { reply: localEnvironmentChatText(view.text.join(''), home), tools };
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

export function createEnvironmentChatHost(options: EnvironmentChatHostOptions): EnvironmentChatHost {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? homedir();
  const root = join(operatorStateDir(env), 'environment-chat');
  const sessions = new Map<string, SessionEntry>();
  const work = new Set<Promise<void>>();
  const openings = new Set<Promise<void>>();
  const closing = new AbortController();
  let closed = false;

  const track = (promise: Promise<void>) => {
    const tracked = promise.catch(() => {}).finally(() => work.delete(tracked));
    work.add(tracked);
  };

  const viewOf = (entry: SessionEntry): EnvironmentChatViewV1 => {
    const proposalTurn = pendingSeatTiersTurn(entry.directory);
    // A preview alone does not mean the agent has shown a complete answer.
    const pendingTurn = entry.turns.find(turn => turn.turn_id === proposalTurn && isEnvironmentSeatTiersPreview(turn));
    return decodeEnvironmentChatView({
      protocol: ENVIRONMENT_CHAT_PROTOCOL,
      kind: ENVIRONMENT_CHAT_VIEW_KIND,
      session_id: entry.session_id,
      runtime: entry.runtime,
      active_turn: entry.active?.turn_id ?? null,
      pending_seat_tiers_turn: pendingTurn?.turn_id ?? null,
      turns: entry.turns.map((turn) => {
        const view = turn === entry.active ? entry.native?.view() : null;
        if (!view) return publicTurn(turn === pendingTurn ? { ...turn, recheck: null } : turn);
        const live = projectTurn(view, home);
        return publicTurn({ ...turn, reply: live.reply, tools: [...turn.tools, ...live.tools] });
      }),
    });
  };

  const persistTurns = (entry: SessionEntry) => {
    const body = Buffer.from(JSON.stringify(entry.turns.map(publicTurn)));
    publishFileByRename(join(entry.directory, 'turns.json'), body, join(entry.directory, `.turns-${randomUUID()}.tmp`));
  };

  const ledgerOf = (entry: SessionEntry) => (): EnvironmentChatTurnLedger | null => {
    const turn = entry.active;
    if (turn === null) return null;
    return { turn_id: turn.turn_id, action_id: turn.action_id, record: (tool) => { if (entry.active === turn) turn.tools.push(tool); },
      consumeSeatTiersProposal: proposal => { if (entry.active === turn) turn.consumedSeatTiersProposal = proposal; } };
  };

  /** Closes the oldest idle live session when the live cap is full. It stays resumable from disk. */
  const makeRoom = async () => {
    const live = [...sessions.values()].filter(entry => entry.native !== null);
    if (live.length < ENVIRONMENT_CHAT_LIVE_SESSIONS) return;
    const idle = live.filter(entry => entry.active === null && !entry.opening).sort((left, right) => left.last_used - right.last_used)[0];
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

  const attachProcess = async (entry: SessionEntry, resume: string | null): Promise<void> => {
    await makeRoom();
    const workspace = join(entry.directory, 'workspace');
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    const served = await serveHostTools(ENVIRONMENT_CHAT_MCP_SERVER, environmentChatTools({
      home, backup_dir: join(entry.directory, 'backups'), proposal_dir: entry.directory, ports: options.tools, turn: ledgerOf(entry),
    }), SYSTEM_PROMPT);
    let native: ClaudeSession;
    try {
      native = await options.runtime.open(entry.runtime, {
        cwd: workspace,
        mcpServer: served.server,
        launchArgs: environmentChatClaudeLaunchArgs(),
        excludeUserSettings: true,
        appendSystemPrompt: SYSTEM_PROMPT,
        ...(entry.model === null ? {} : { model: entry.model }),
        ...(resume === null ? {} : { resume }),
      });
    } catch (error) {
      await served.close().catch(() => {});
      throw error instanceof EnvironmentChatHostError ? error : new EnvironmentChatHostError('runtime_unavailable');
    }
    entry.native = native;
    entry.served = served;
  };

  /** Claim the session through startup so two follow-ups cannot resume it at once. */
  const attach = async (entry: SessionEntry, resume: string | null): Promise<void> => {
    entry.opening = true;
    const opening = (async () => {
      if (entry.native !== null) await detach(entry);
      await attachProcess(entry, resume);
      if (closed) {
        await detach(entry);
        throw new EnvironmentChatHostError('runtime_unavailable');
      }
    })();
    openings.add(opening);
    try {
      await opening;
    } catch (error) {
      throw error instanceof EnvironmentChatHostError ? error : new EnvironmentChatHostError('runtime_unavailable');
    } finally {
      openings.delete(opening);
      entry.opening = false;
    }
  };

  /** Loads a recorded session; a running turn at the restart ends as failed. */
  const load = (sessionId: string): SessionEntry | null => {
    const directory = join(root, sessionId);
    if (!existsSync(join(directory, 'session.json'))) return null;
    try {
      const record = JSON.parse(readFileSync(join(directory, 'session.json'), 'utf8')) as SessionRecordV1;
      if (record.protocol !== ENVIRONMENT_CHAT_PROTOCOL || record.session_id !== sessionId || !isEnvironmentChatRuntimeId(record.runtime)
        || (record.model !== null && !isEnvironmentChatModel(record.runtime, record.model))
        || typeof record.native_session_id !== 'string' || record.native_session_id.length === 0) return null;
      const turnsPath = join(directory, 'turns.json');
      const stored = existsSync(turnsPath) ? JSON.parse(readFileSync(turnsPath, 'utf8')) as unknown[] : [];
      const ended = (Array.isArray(stored) ? stored : []).map(turn => ({ ...(turn as object), state: (turn as { state?: unknown }).state === 'running' ? 'failed' : (turn as { state?: unknown }).state }));
      const view = decodeEnvironmentChatView({ protocol: ENVIRONMENT_CHAT_PROTOCOL, kind: ENVIRONMENT_CHAT_VIEW_KIND, session_id: sessionId, runtime: record.runtime, active_turn: null, pending_seat_tiers_turn: null, turns: ended });
      const entry: SessionEntry = {
        session_id: sessionId, runtime: record.runtime, model: record.model, directory,
        turns: view.turns.map(turn => ({ ...turn, tools: [...turn.tools], controller: new AbortController(),
          recheck: turn.recheck?.state === 'running' ? { action_id: turn.recheck.action_id, state: 'unavailable', collected_at: null } : turn.recheck })),
        native: null, served: null, active: null, opening: false, last_used: Date.now(),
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
    turn.recheck = { action_id: actionId, state: 'running', collected_at: null };
    persistTurns(entry);
    const read = await options.tools.check(closing.signal).catch(() => ({ ok: false as const }));
    // A recheck that could not run is `unavailable`, never `passed`.
    const snapshot = read.ok ? read.snapshot : null;
    const state = environmentRecheckState(actionId, snapshot);
    turn.recheck = { action_id: actionId, state, collected_at: snapshot?.status === 'ready' ? snapshot.collected_at : null };
    persistTurns(entry);
    options.refresh_setup?.();
  };

  /** The model gets the text the user sent; the view keeps only its public form. */
  const runTurn = async (entry: SessionEntry, turn: TurnEntry, native: ClaudeSession, text: string) => {
    const run = await native.prompt(text, {
      inputId: turn.turn_id,
      timeoutMs: options.turn_timeout_ms ?? ENVIRONMENT_CHAT_TURN_TIMEOUT_MS,
      signal: turn.controller.signal,
    }).catch(() => null);
    if (run !== null) {
      const folded = projectTurn(run, home);
      turn.reply = folded.reply;
      turn.tools.push(...folded.tools);
    }
    if (native.closed) await detach(entry);
    turn.state = run?.state ?? 'failed';
    entry.active = null;
    entry.last_used = Date.now();
    persistTurns(entry);
    if (closed) return;
    const attempted = turn.tools.some(tool => (tool.category === 'write' || tool.category === 'repair') && (tool.state === 'ok' || tool.state === 'failed'));
    // A preview, question or refused write is not a failed repair. A real attempt
    // is checked even after an abort, because it may have changed the environment.
    if (turn.action_id !== null && attempted) await recheck(entry, turn, turn.action_id);
    else if (turn.action_id === null && turn.tools.some(tool => tool.name === 'apply_seat_tiers' && (tool.state === 'ok' || tool.state === 'failed'))) {
      const consumed = turn.consumedSeatTiersProposal;
      const previewIndex = entry.turns.findIndex(candidate => candidate.turn_id === consumed?.turn_id && isEnvironmentSeatTiersPreview(candidate));
      // Old proposals may only identify a repair directly attached to their own preview.
      const repairId = consumed?.repair_turn_id === undefined ? consumed?.turn_id : consumed.repair_turn_id;
      const requested = previewIndex >= 0 && repairId !== null && repairId !== undefined
        ? entry.turns.slice(0, previewIndex + 1).find(candidate => candidate.turn_id === repairId
          && candidate.action_id === ENVIRONMENT_SEAT_TIERS_ACTION && candidate.recheck === null && isEnvironmentSeatTiersPreview(candidate))
        : undefined;
      if (requested !== undefined) await recheck(entry, requested, ENVIRONMENT_SEAT_TIERS_ACTION);
      else options.refresh_setup?.();
    } else if (turn.tools.some(tool => tool.state === 'ok' && (tool.category === 'write' || tool.category === 'repair'))) options.refresh_setup?.();
  };

  return Object.freeze({
    async start(input: EnvironmentChatStart) {
      if (closed) throw new EnvironmentChatHostError('runtime_unavailable');
      let entry: SessionEntry;
      if (input.session_id !== null) {
        if (!isEnvironmentChatSessionId(input.session_id)) throw new EnvironmentChatHostError('session_not_found');
        const found = sessions.get(input.session_id) ?? load(input.session_id);
        if (found === null) throw new EnvironmentChatHostError('session_not_found');
        if (found.active !== null || found.opening) throw new EnvironmentChatHostError('turn_active');
        entry = found;
        if (entry.native === null || entry.native.closed) {
          const nativeId = nativeIdOf(entry);
          if (nativeId === null) throw new EnvironmentChatHostError('session_not_found');
          await attach(entry, nativeId);
        }
      } else {
        if (input.runtime === null) throw new EnvironmentChatHostError('runtime_not_restrictable');
        const sessionId = randomUUID();
        const directory = join(root, sessionId);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        entry = { session_id: sessionId, runtime: input.runtime, model: input.model, directory, turns: [], native: null, served: null, active: null, opening: false, last_used: Date.now() };
        await attach(entry, null);
        if (closed) {
          await detach(entry);
          throw new EnvironmentChatHostError('runtime_unavailable');
        }
        const record: SessionRecordV1 = { protocol: ENVIRONMENT_CHAT_PROTOCOL, session_id: sessionId, runtime: input.runtime, model: input.model, native_session_id: entry.native!.id };
        try {
          publishFileByRename(join(directory, 'session.json'), Buffer.from(JSON.stringify(record)), join(directory, `.session-${randomUUID()}.tmp`));
        } catch (error) {
          await detach(entry);
          throw error;
        }
        sessions.set(sessionId, entry);
      }
      if (closed) throw new EnvironmentChatHostError('runtime_unavailable');
      const native = entry.native!;
      const turn: TurnEntry = {
        turn_id: randomUUID(), source: input.source, action_id: input.action_id,
        prompt: localEnvironmentChatText(input.text, home), state: 'running', reply: '', tools: [], recheck: null,
        controller: new AbortController(),
      };
      entry.turns.push(turn);
      entry.active = turn;
      entry.last_used = Date.now();
      try {
        persistTurns(entry);
      } catch (error) {
        entry.active = null;
        entry.turns.pop();
        throw error;
      }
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
      await Promise.allSettled([...openings]);
      await Promise.all([...work]);
      await Promise.all([...sessions.values()].map(detach));
    },
  });
}
