import { localEnvironmentChatText } from '../../core/security/chat-text';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import {
  decodeEnvironmentChatView,
  decodeEnvironmentChatHistory,
  ENVIRONMENT_CHAT_DRAFT_SCOPE_KIND,
  type EnvironmentChatDraftScopeV1,
  ENVIRONMENT_CHAT_HISTORY_KIND,
  ENVIRONMENT_CHAT_HISTORY_LIMIT,
  type EnvironmentChatHistoryV1,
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
  type EnvironmentChatRuntimeId,
  type EnvironmentChatCleanupState,
  type EnvironmentChatLaunchState,
  type EnvironmentChatSource,
  type EnvironmentChatToolV1,
  type EnvironmentChatTurnState,
  type EnvironmentChatTurnV1,
  type EnvironmentChatViewV1,
} from '../../core/operator/environment-chat';
import { publishFileByRename } from '../atomic-append';
import { environmentChatTools, pendingSeatTiersTurn, type EnvironmentChatToolPorts, type EnvironmentChatTurnLedger, type SeatTiersProposalIdentity } from './environment-chat-tools';
import { serveHostTools } from './host-tools';
import { DEFAULT_CLAUDE_DISPOSE_TIMEOUT_MS, openRestrictedClaudeSession, restrictedClaudeAvailable, type ClaudeSession, type ClaudeSessionOptions } from './restricted-claude-session';
import { operatorStateDir } from './write-audit';

/**
 * The Environment page runs one turn at a time per Claude session and
 * reruns the setup check when a repair turn ends. The session record and the public turns
 * live in `~/.repo-harness/operator/environment-chat/<sid>/`, so a session
 * continues with `resume` after a restart.
 */

export type EnvironmentChatHostFailure = 'session_not_found' | 'turn_active' | 'no_active_turn' | 'runtime_unavailable' | 'runtime_not_restrictable' | 'cleanup_unverified';

export class EnvironmentChatHostError extends Error {
  constructor(readonly code: EnvironmentChatHostFailure) {
    super(code);
    this.name = 'EnvironmentChatHostError';
  }
}

export interface EnvironmentChatRuntimePort {
  /** Optional native executable discovery (not a RH config admission). */
  readonly available?: (runtime: EnvironmentChatRuntimeId, env: NodeJS.ProcessEnv, home: string) => Promise<boolean>;
  readonly open: (runtime: EnvironmentChatRuntimeId, options: ClaudeSessionOptions) => Promise<ClaudeSession>;
}

export const claudeEnvironmentChatRuntime: EnvironmentChatRuntimePort = {
  available: (runtime, env, home) => runtime === 'claude' ? restrictedClaudeAvailable(env, home) : Promise.resolve(false),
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
  'Only when the user explicitly requests a security scan, call read_security_findings and explain each RH-owned hook projection finding (not native-harness security) in plain words: the file, what runs, when it runs, and that a masked or missing command must be read in that file. Call preview_security_review with the entries you propose, list every proposed entry with its reason and ask for confirmation. For a part of the list, preview that part again. Call apply_security_review only after the user confirms that list in a later message. Never remove or change a hook to clear a finding.',
  'You never write code and never change a code repository.',
  'When a tool refuses with global_cli_outdated or global_cli_version_unknown, stop, tell the user why and give the command in the answer. Try no other tool.',
  'Credentials, login, permissions and deletion stay with the user: give the command, do not act.',
].join(' ');

export const ENVIRONMENT_CHAT_TURN_TIMEOUT_MS = 15 * 60_000;

interface SessionRecordV1 {
  readonly protocol: typeof ENVIRONMENT_CHAT_PROTOCOL;
  readonly session_id: string;
  readonly runtime: EnvironmentChatRuntimeId;
  readonly model: string | null;
  readonly native_session_id: string | null;
}

interface TurnEntry {
  readonly turn_id: string;
  readonly source: EnvironmentChatSource;
  readonly action_id: string | null;
  readonly prompt: string;
  state: EnvironmentChatTurnState;
  cleanup: EnvironmentChatCleanupState;
  launch:EnvironmentChatLaunchState;
  readonly toolCalls:Set<Promise<unknown>>;
  acceptingTools:boolean;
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
  served: Awaited<ReturnType<typeof serveHostTools>> | null;
  active: TurnEntry | null;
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
  /** The local session view; null when no session has this id. */
  readonly view: (sessionId: string) => EnvironmentChatViewV1 | null;
  readonly history: () => EnvironmentChatHistoryV1;
  readonly historyView: (sessionId: string) => EnvironmentChatViewV1 | null;
  readonly draftScope: (sessionId: string | null) => EnvironmentChatDraftScopeV1 | null;
  /** Resolves when every turn and recheck in flight has settled (tests). */
  readonly settled: () => Promise<void>;
  readonly close: () => Promise<void>;
}

// This read uses the existing account profile store, never a supplied path.
const HISTORY_RECORD_BYTES = 16 * 1024;
const HISTORY_TURNS_BYTES = 4 * 1024 * 1024;
const HISTORY_SCAN_LIMIT = 400;
const historyIdentity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.mode}`;
const historyFileIdentity = (stat: BigIntStats) => `${historyIdentity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

function historyDirectory(path: string): BigIntStats | null {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined) return null;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('environment_chat_history_unavailable');
  return stat;
}

function historyDirectories(root: string, sessionId?: string): readonly [string, BigIntStats][] | null {
  // The profile root is selected by the host; require real directories below it.
  const paths = [dirname(dirname(root)), dirname(root), root, ...(sessionId === undefined ? [] : [join(root, sessionId)])];
  const observed: [string, BigIntStats][] = [];
  for (const path of paths) {
    const stat = historyDirectory(path);
    if (stat === null) return null;
    if (observed.length > 0 && realpathSync(path) !== join(realpathSync(dirname(path)), basename(path))) throw new Error('environment_chat_history_unavailable');
    observed.push([path, stat]);
  }
  return observed;
}

function historyDirectoriesMatch(observed: readonly [string, BigIntStats][]): boolean {
  return observed.every(([path, prior]) => {
    const current = historyDirectory(path);
    return current !== null && historyIdentity(current) === historyIdentity(prior);
  });
}

function draftDirectoryIdentity(path: string, stat: BigIntStats): string {
  // A copied profile/session has a different path or filesystem object. Birth
  // time distinguishes inode reuse; if the filesystem cannot attest it, refuse.
  if (stat.ino === 0n || stat.birthtimeNs <= 0n) throw new Error('environment_chat_history_unavailable');
  return JSON.stringify([realpathSync(path), String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
}

function draftScope(root: string, sessionId: string | null): EnvironmentChatDraftScopeV1 | null {
  try {
    const profilePath = dirname(dirname(root));
    const directory = historyDirectory(profilePath);
    if (directory === null) return null;
    const identity = draftDirectoryIdentity(profilePath, directory);
    const profile = createHash('sha256').update('environment-draft-profile-v1\0').update(identity).digest('hex');
    let thread: string | null = null;
    if (sessionId !== null) {
      if (!isEnvironmentChatSessionId(sessionId)) return null;
      const observed = historyDirectories(root, sessionId);
      if (observed === null) return null;
      historyRecord(root, sessionId);
      historyFile(join(root, sessionId, 'turns.json'), HISTORY_TURNS_BYTES);
      const [path, stat] = observed.at(-1)!;
      thread = createHash('sha256').update('environment-draft-thread-v1\0').update(profile).update(draftDirectoryIdentity(path, stat)).digest('hex');
      if (!historyDirectoriesMatch(observed)) return null;
    }
    const current = historyDirectory(profilePath);
    if (current === null || draftDirectoryIdentity(profilePath, current) !== identity) return null;
    return { protocol: ENVIRONMENT_CHAT_PROTOCOL, kind: ENVIRONMENT_CHAT_DRAFT_SCOPE_KIND, profile, thread, session_id: sessionId };
  } catch { return null; }
}

function historyFile(path: string, limit: number): BigIntStats {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size < 1n || stat.size > BigInt(limit)) throw new Error('environment_chat_history_unavailable');
  return stat;
}

function historyJson(path: string, limit: number): unknown {
  const before = historyFile(path, limit);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (historyFileIdentity(opened) !== historyFileIdentity(before) || !opened.isFile() || opened.nlink !== 1n) throw new Error('environment_chat_history_unavailable');
    const bytes = Buffer.alloc(Number(opened.size));
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (count === 0) break;
      length += count;
    }
    if (length !== bytes.length || historyFileIdentity(fstatSync(fd, { bigint: true })) !== historyFileIdentity(before)
      || historyFileIdentity(historyFile(path, limit)) !== historyFileIdentity(before)) throw new Error('environment_chat_history_unavailable');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally { closeSync(fd); }
}

function historyRecord(root: string, sessionId: string): SessionRecordV1 {
  const raw = historyJson(join(root, sessionId, 'session.json'), HISTORY_RECORD_BYTES);
  if (raw === null || typeof raw !== 'object' || Object.keys(raw).sort().join() !== 'model,native_session_id,protocol,runtime,session_id') throw new Error('environment_chat_history_unavailable');
  const value = raw as SessionRecordV1;
  if (value.protocol !== ENVIRONMENT_CHAT_PROTOCOL || value.session_id !== sessionId || !isEnvironmentChatRuntimeId(value.runtime)
    || (value.model !== null && !isEnvironmentChatModel(value.runtime, value.model))
    || (value.native_session_id !== null && (typeof value.native_session_id !== 'string' || value.native_session_id.length === 0))) throw new Error('environment_chat_history_unavailable');
  return value;
}

function historyList(root: string): EnvironmentChatHistoryV1 {
  let complete = true;
  const sessions: EnvironmentChatHistoryV1['sessions'][number][] = [];
  try {
    const observed = historyDirectories(root);
    if (observed !== null) {
      const directory = opendirSync(root);
      try {
        let visited = 0;
        for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
          if (++visited > HISTORY_SCAN_LIMIT || sessions.length >= ENVIRONMENT_CHAT_HISTORY_LIMIT) { complete = false; break; }
          if (!isEnvironmentChatSessionId(entry.name)) continue;
          try {
            const scoped = historyDirectories(root, entry.name);
            if (scoped === null || !entry.isDirectory() || entry.isSymbolicLink()) throw new Error('environment_chat_history_unavailable');
            const record = historyRecord(root, entry.name);
            // The list does not read the transcript or expose the native session reference.
            historyFile(join(root, entry.name, 'turns.json'), HISTORY_TURNS_BYTES);
            if (!historyDirectoriesMatch(scoped)) throw new Error('environment_chat_history_unavailable');
            sessions.push({ session_id: record.session_id, runtime: record.runtime });
          } catch { complete = false; }
        }
      } finally { directory.closeSync(); }
      if (!historyDirectoriesMatch(observed)) { complete = false; sessions.length = 0; }
    }
  } catch { complete = false; sessions.length = 0; }
  return decodeEnvironmentChatHistory({ protocol: ENVIRONMENT_CHAT_PROTOCOL, kind: ENVIRONMENT_CHAT_HISTORY_KIND,
    complete, sessions: sessions.sort((a,b) => a.session_id.localeCompare(b.session_id)) });
}

function projectTurn(view: NonNullable<ReturnType<ClaudeSession['view']>>): { readonly reply: string; readonly tools: readonly EnvironmentChatToolV1[] } {
  // The served rh tools already report through the ledger.
  const tools = view.tools.flatMap(use => {
    const tool = environmentChatToolName(use.name);
    return tool.category === 'other' ? [{ name: tool.name, category: 'other' as const, state: use.state, file: null, refusal: null }] : [];
  });
  return { reply: localEnvironmentChatText(view.text.join('')), tools };
}

function publicTurn(turn: TurnEntry): EnvironmentChatTurnV1 {
  return Object.freeze({
    turn_id: turn.turn_id,
    source: turn.source,
    action_id: turn.action_id,
    prompt: turn.prompt,
    state: turn.state,
    cleanup: turn.cleanup,
    launch:turn.launch,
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
      active_turn: entry.active&&(entry.active.state==='running'||entry.active.cleanup==='pending')?entry.active.turn_id:null,
      pending_seat_tiers_turn: pendingTurn?.turn_id ?? null,
      turns: entry.turns.map((turn) => {
        const view = turn === entry.active && turn.state==='running' ? entry.native?.view() : null;
        if (!view) return publicTurn(turn === pendingTurn ? { ...turn, recheck: null } : turn);
        const live = projectTurn(view);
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

  /** Cleanup is proven separately from the model result. Never drop an
   * unverified resource reference or use a failed dispose to open another one. */
  const confirmed = async (close:()=>Promise<void>):Promise<boolean>=>{
    let timer:ReturnType<typeof setTimeout>|undefined;
    try {return await Promise.race([Promise.resolve().then(close).then(()=>true,()=>false),
      new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),DEFAULT_CLAUDE_DISPOSE_TIMEOUT_MS);})]);}
    finally {clearTimeout(timer);}
  };
  const detach=async(entry:SessionEntry):Promise<boolean>=>{
    const native=entry.native,served=entry.served;
    const nativeConfirmed=native===null||(await confirmed(()=>native.dispose())&&native.cleanupConfirmed===true);
    if(nativeConfirmed)entry.native=null;
    const toolsConfirmed=served===null||await confirmed(()=>served.close());
    if(toolsConfirmed)entry.served=null;
    return nativeConfirmed&&toolsConfirmed;
  };
  const persistSession=(entry:SessionEntry,nativeId:string|null)=>{
    const record:SessionRecordV1={protocol:ENVIRONMENT_CHAT_PROTOCOL,session_id:entry.session_id,runtime:entry.runtime,model:entry.model,native_session_id:nativeId};
    publishFileByRename(join(entry.directory,'session.json'),Buffer.from(JSON.stringify(record)),join(entry.directory,`.session-${randomUUID()}.tmp`));
  };

  /** Loads a recorded session; a running turn at the restart ends as failed. */
  const load = (sessionId: string): SessionEntry | null => {
    const directory = join(root, sessionId);
    if (!existsSync(join(directory, 'session.json'))) return null;
    try {
      const record = JSON.parse(readFileSync(join(directory, 'session.json'), 'utf8')) as SessionRecordV1;
      if (record.protocol !== ENVIRONMENT_CHAT_PROTOCOL || record.session_id !== sessionId || !isEnvironmentChatRuntimeId(record.runtime)
        || (record.model !== null && !isEnvironmentChatModel(record.runtime, record.model))
        || (record.native_session_id!==null&&(typeof record.native_session_id !== 'string' || record.native_session_id.length === 0))) return null;
      const turnsPath = join(directory, 'turns.json');
      const stored = existsSync(turnsPath) ? JSON.parse(readFileSync(turnsPath, 'utf8')) as unknown[] : [];
      if(!Array.isArray(stored))return null;
      const ended=stored.map(raw=>{const turn=raw as {state?:unknown;cleanup?:unknown;launch?:unknown};return {...(raw as object),state:turn.state==='running'?'failed':turn.state,cleanup:turn.state==='running'||turn.cleanup==='pending'||turn.cleanup===undefined?'unknown':turn.cleanup,launch:turn.launch===undefined||turn.launch==='pending'?'unknown':turn.launch};});
      const view = decodeEnvironmentChatView({ protocol: ENVIRONMENT_CHAT_PROTOCOL, kind: ENVIRONMENT_CHAT_VIEW_KIND, session_id: sessionId, runtime: record.runtime, active_turn: null, pending_seat_tiers_turn: null, turns: ended });
      if(record.native_session_id===null&&view.turns.some(turn=>turn.launch==='confirmed'))return null;
      const entry: SessionEntry = {
        session_id: sessionId, runtime: record.runtime, model: record.model, directory,
        turns: view.turns.map(turn => ({ ...turn, tools: [...turn.tools], controller: new AbortController(),toolCalls:new Set(),acceptingTools:false,
          recheck: turn.recheck?.state === 'running' ? { action_id: turn.recheck.action_id, state: 'unavailable', collected_at: null } : turn.recheck })),
        native: null, served: null, active: null,
      };
      sessions.set(sessionId, entry);
      return entry;
    } catch {
      return null;
    }
  };

  const nativeIdOf = (entry:SessionEntry):string|null => {
    const record=JSON.parse(readFileSync(join(entry.directory,'session.json'),'utf8')) as SessionRecordV1;
    if(record.protocol!==ENVIRONMENT_CHAT_PROTOCOL||record.session_id!==entry.session_id||record.runtime!==entry.runtime||record.model!==entry.model||record.native_session_id!==null&&(typeof record.native_session_id!=='string'||!record.native_session_id))throw new EnvironmentChatHostError('session_not_found');
    return record.native_session_id;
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
      const folded = projectTurn(run);
      turn.reply = folded.reply;
      turn.tools.push(...folded.tools);
    }
    turn.acceptingTools=false;
    const drained=await confirmed(async()=>{while(turn.toolCalls.size>0)await Promise.allSettled([...turn.toolCalls]);});
    turn.state = run?.state ?? 'failed';
    // Persist the real result before releasing resources. A crash here leaves
    // a pending receipt, never evidence of cleanup.
    try {persistTurns(entry);} finally {
      if(drained&&(run!==null||native.closed))turn.cleanup=await detach(entry)?'confirmed':'unknown';
      else turn.cleanup='unknown'; // Transport failed; a live process may still be active.
    }
    persistTurns(entry);
    if (closed||!drained) return;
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

  /** A persisted turn owns exactly one fresh activation. A completed
   * proposal may wait for the owner after its process is reclaimed. */
  const activate=async(entry:SessionEntry,turn:TurnEntry,resume:string|null,text:string)=>{
    let openingNative=false,openingTools=false;
    try {
      if(closed||turn.controller.signal.aborted){turn.state='aborted';turn.launch='not_started';turn.cleanup='confirmed';persistTurns(entry);return;}
      const workspace=join(entry.directory,'workspace');
      mkdirSync(workspace,{recursive:true,mode:0o700});
      openingTools=true;
      entry.served=await serveHostTools(ENVIRONMENT_CHAT_MCP_SERVER,environmentChatTools({
        home,backup_dir:join(entry.directory,'backups'),proposal_dir:entry.directory,ports:options.tools,turn:ledgerOf(entry),
      }).map(tool=>({...tool,handler(input,context){
        if(!turn.acceptingTools||context.signal.aborted)return {content:[{type:'text' as const,text:'Turn ended'}],isError:true};
        const call=Promise.resolve().then(()=>tool.handler(input,context));
        turn.toolCalls.add(call);void call.catch(()=>{}).finally(()=>turn.toolCalls.delete(call));return call;
      }})),SYSTEM_PROMPT);
      openingTools=false;
      if(closed||turn.controller.signal.aborted){
        turn.state='aborted';turn.launch='not_started';turn.cleanup=await detach(entry)?'confirmed':'unknown';persistTurns(entry);return;
      }
      openingNative=true;
      const native=await options.runtime.open(entry.runtime,{
        cwd:workspace,env,mcpServer:entry.served.server,launchArgs:environmentChatClaudeLaunchArgs(),excludeUserSettings:true,
        appendSystemPrompt:SYSTEM_PROMPT,...(entry.model===null?{}:{model:entry.model}),...(resume===null?{}:{resume}),
      });
      openingNative=false;entry.native=native;
      if(resume!==null&&native.id!==resume)throw new Error('Environment resume identity changed');
      if(resume===null)persistSession(entry,native.id);
      turn.launch='confirmed';persistTurns(entry);
      if(closed||turn.controller.signal.aborted){
        turn.state='aborted';turn.cleanup=await detach(entry)?'confirmed':'unknown';persistTurns(entry);return;
      }
      turn.acceptingTools=true;
      await runTurn(entry,turn,native,text);
    } catch {
      // Setup/open failure is not proof of non-submission or native cleanup.
      if(turn.state==='running'){
        turn.state=turn.controller.signal.aborted?'aborted':'failed';
        if(turn.launch==='pending')turn.launch=openingNative||entry.native!==null?'unknown':'not_started';
        const reclaimed=!turn.acceptingTools&&await detach(entry);
        turn.cleanup=!openingNative&&!openingTools&&reclaimed?'confirmed':'unknown';
      } else if(turn.cleanup==='pending') turn.cleanup='unknown';
      try {persistTurns(entry);} catch {turn.cleanup='unknown';}
    } finally {turn.acceptingTools=false;if(entry.active===turn)entry.active=null;}
  };

  return Object.freeze({
    async start(input:EnvironmentChatStart){
      if(closed)throw new EnvironmentChatHostError('runtime_unavailable');
      let entry:SessionEntry,resume:string|null=null;
      const verifyRuntime = async (runtime: EnvironmentChatRuntimeId) => {
        if (options.runtime.available && !(await options.runtime.available(runtime, env, home).catch(() => false)))
          throw new EnvironmentChatHostError('runtime_unavailable');
      };
      if(input.session_id!==null){
        if(!isEnvironmentChatSessionId(input.session_id))throw new EnvironmentChatHostError('session_not_found');
        const found=sessions.get(input.session_id)??load(input.session_id);
        if(found===null)throw new EnvironmentChatHostError('session_not_found');
        if(found.active!==null)throw new EnvironmentChatHostError('turn_active');
        if(found.turns.at(-1)?.cleanup!=='confirmed'||found.native!==null||found.served!==null)throw new EnvironmentChatHostError('cleanup_unverified');
        await verifyRuntime(found.runtime);
        if(closed)throw new EnvironmentChatHostError('runtime_unavailable');
        if(found.active!==null)throw new EnvironmentChatHostError('turn_active');
        resume=nativeIdOf(found);entry=found;
      } else {
        if(input.runtime===null)throw new EnvironmentChatHostError('runtime_not_restrictable');
        await verifyRuntime(input.runtime);
        if(closed)throw new EnvironmentChatHostError('runtime_unavailable');
        const sessionId=randomUUID(),directory=join(root,sessionId);
        mkdirSync(directory,{recursive:true,mode:0o700});
        entry={session_id:sessionId,runtime:input.runtime,model:input.model,directory,turns:[],native:null,served:null,active:null};
        persistSession(entry,null);
      }
      const turn:TurnEntry={turn_id:randomUUID(),source:input.source,action_id:input.action_id,
        prompt:localEnvironmentChatText(input.text),state:'running',launch:'pending',cleanup:'pending',reply:'',tools:[],recheck:null,controller:new AbortController(),toolCalls:new Set(),acceptingTools:false};
      entry.turns.push(turn);entry.active=turn;
      try {persistTurns(entry);} catch(error){entry.active=null;entry.turns.pop();throw error;}
      sessions.set(entry.session_id,entry);
      track(activate(entry,turn,resume,input.text));
      return {session_id:entry.session_id,turn_id:turn.turn_id};
    },
    abort(sessionId: string) {
      const entry = sessions.get(sessionId);
      if (entry === undefined) {
        if (load(sessionId) === null) throw new EnvironmentChatHostError('session_not_found');
        throw new EnvironmentChatHostError('no_active_turn');
      }
      const turn = entry.active;
      if (turn === null || turn.state!=='running') throw new EnvironmentChatHostError('no_active_turn');
      turn.controller.abort();
      return { session_id: entry.session_id, turn_id: turn.turn_id };
    },
    view(sessionId: string) {
      if (!isEnvironmentChatSessionId(sessionId)) return null;
      const entry = sessions.get(sessionId) ?? load(sessionId);
      return entry === null ? null : viewOf(entry);
    },
    history() { return historyList(root); },
    draftScope(sessionId: string | null) { return closed ? null : draftScope(root, sessionId); },
    historyView(sessionId: string) {
      if (!isEnvironmentChatSessionId(sessionId) || closed) return null;
      try {
        const observed = historyDirectories(root, sessionId);
        if (observed === null) return null;
        const record = historyRecord(root, sessionId);
        const stored = historyJson(join(root, sessionId, 'turns.json'), HISTORY_TURNS_BYTES);
        if (!Array.isArray(stored) || !historyDirectoriesMatch(observed)) return null;
        const local = sessions.get(sessionId);
        if (local && (local.runtime !== record.runtime || local.model !== record.model)) return null;
        const active = local?.active && (local.active.state === 'running' || local.active.cleanup === 'pending') ? local.active.turn_id : null;
        const ended = stored.map(raw => {
          const turn = raw as { state?: unknown; cleanup?: unknown; launch?: unknown; recheck?: EnvironmentChatTurnV1['recheck'] };
          return local?.active ? raw : { ...turn, state: turn.state === 'running' ? 'failed' : turn.state,
            cleanup: turn.state === 'running' || turn.cleanup === 'pending' || turn.cleanup === undefined ? 'unknown' : turn.cleanup,
            launch: turn.launch === undefined || turn.launch === 'pending' ? 'unknown' : turn.launch,
            recheck: turn.recheck?.state === 'running' ? { action_id: turn.recheck.action_id, state: 'unavailable', collected_at: null } : turn.recheck };
        });
        const view = decodeEnvironmentChatView({ protocol: ENVIRONMENT_CHAT_PROTOCOL, kind: ENVIRONMENT_CHAT_VIEW_KIND,
          session_id: sessionId, runtime: record.runtime, active_turn: active, pending_seat_tiers_turn: null, turns: ended });
        if (record.native_session_id === null && view.turns.some(turn => turn.launch === 'confirmed')) return null;
        return view;
      } catch { return null; }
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
      // Settled turns have already reclaimed their resources; unresolved
      // cleanup is not retroactively claimed by shutting this host down.
    },
  });
}
