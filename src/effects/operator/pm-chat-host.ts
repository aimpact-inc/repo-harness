import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { publicPmText } from '../../core/security/public-board-text';
import {
  decodePmChatView,
  noteAnswered,
  PM_CHAT_MCP_SERVER,
  PM_CHAT_PROTOCOL,
  PM_CHAT_VIEW_KIND,
  PM_CHAT_VIEW_TURNS,
  pmChatClaudeLaunchArgs,
  type PmChatAction,
  type PmChatChange,
  type PmChatSource,
  type PmChatTurnV1,
  type PmChatViewV1,
} from '../../core/operator/pm-chat';
import { untold } from '../../core/operator/pm-dispatch';
import { publishFileByRename } from '../atomic-append';
import type { DevActivityProcessRunner } from '../dev-activity/collector';
import { exclusiveDirectoryLockOwnerLiveness, ExclusiveLockContentionError, readExclusiveDirectoryLockOwner, withCallerLock } from '../locking/exclusive-directory-lock';
import type { DocsRepositoryCache } from './docs-collector';
import type { FeatureTreeCache } from './feature-tree-collector';
import { serveHostTools } from './host-tools';
import { pmChatTools } from './pm-chat-tools';
import { readPmToolEffects } from './pm-tool-audit';
import type { PmWorkPorts } from './pm-dispatch-tools';
import { openRestrictedClaudeSession, type ClaudeSession, type ClaudeSessionOptions } from './restricted-claude-session';
import { type WhiteboardStore } from './whiteboard-store';
import { pmSystemPrompt, readPmTurnContext, PmChatError } from './pm-turn-context';
import { operatorStateDir } from './write-audit';

/**
 * One conversation with the PM for each repository. The turns live in
 * `~/.repo-harness/operator/pm-chat/<registration>/<GitHub repository>/turns.json`,
 * so another project in the same folder gets its own conversation. The process
 * stays open between turns; after a restart, a failure or an abort the next
 * message opens a new session, which gets the board and the last turns. The
 * operators of one account share the record: a turn holds the lock of its
 * conversation, and each operator reads the record again when it changed.
 */

export { PmChatError, type PmChatFailure } from './pm-turn-context';

export const PM_CHAT_TURN_TIMEOUT_MS = 15 * 60_000;
/** Open sessions beyond this close, oldest idle first. */
const LIVE_SESSIONS = 4;

interface Turn {
  readonly turn_id: string;
  readonly at: string;
  readonly source: PmChatSource;
  readonly quotes: PmChatTurnV1['quotes'];
  readonly prompt: string;
  state: PmChatTurnV1['state'];
  reply: string;
  readonly changes: PmChatChange[];
  readonly actions: PmChatAction[];
  /** The writes that the tools of this turn have begun. */
  readonly writes: Set<Promise<unknown>>;
  effect_unknown: boolean;
  effect_audited: boolean;
  readonly controller: AbortController;
}

interface Conversation {
  readonly repository_id: string;
  readonly github: string;
  readonly directory: string;
  turns: Turn[];
  /** The modification time and the size of the record that `turns` holds; null without a record. */
  record: string | null;
  /** Another operator added turns that the open session has not seen. */
  behind: boolean;
  session: { readonly native: ClaudeSession; readonly served: { readonly close: () => Promise<void> } } | null;
  /** The board text that the open session saw last. */
  seen: string | null;
  active: Turn | null;
  starting: boolean;
  last_used: number;
}

export interface PmChatHostOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly open_session?: (options: ClaudeSessionOptions) => Promise<ClaudeSession>;
  readonly store: WhiteboardStore;
  readonly read_github: (repositoryId: string) => string | null | undefined;
  readonly read_docs: (repositoryId: string) => DocsRepositoryCache;
  readonly read_features: (repositoryId: string) => FeatureTreeCache;
  /** The open issues, the pull requests and the branches of the repository, as text for the PM. */
  readonly read_work: (repositoryId: string, signal: AbortSignal) => Promise<string>;
  readonly run_process?: DevActivityProcessRunner;
  readonly work_ports: (repositoryId: string) => PmWorkPorts;
}

export interface PmChatHost {
  /** `seen`: the number of turns that news of the work follow from. */
  readonly start: (repositoryId: string, input: { readonly source: PmChatSource; readonly text: string; readonly quotes: readonly string[]; readonly seen?: number }) => Promise<{ readonly turn_id: string }>;
  readonly abort: (repositoryId: string) => { readonly turn_id: string };
  readonly view: (repositoryId: string) => PmChatViewV1;
  /** Every turn, where the view serves the newest ones. */
  readonly turns: (repositoryId: string) => readonly PmChatTurnV1[];
  /** Resolves when every turn in flight has settled (tests). */
  readonly settled: () => Promise<void>;
  readonly close: () => Promise<void>;
}

const SERVED_PREFIX = `mcp__${PM_CHAT_MCP_SERVER}__`;

export function createPmChatHost(options: PmChatHostOptions): PmChatHost {
  const env = options.env ?? process.env;
  const open = options.open_session ?? openRestrictedClaudeSession;
  const conversations = new Map<string, Conversation>();
  const work = new Set<Promise<void>>();
  const closing = new AbortController();

  const publicTurn = (turn: Turn, live: ReturnType<ClaudeSession['view']>): PmChatTurnV1 => {
    const running = live?.tools.filter(tool => tool.state === 'running').at(-1)?.name;
    return {
      turn_id: turn.turn_id, at: turn.at, source: turn.source, quotes: turn.quotes, prompt: turn.prompt, state: turn.state,
      reply: live ? publicPmText(live.text.join('\n\n')) : turn.reply,
      tool: running?.startsWith(SERVED_PREFIX) ? running.slice(SERVED_PREFIX.length) : null,
      changes: [...turn.changes],
      ...(turn.effect_unknown ? { effect_status: 'unknown' as const } : {}),
      ...(turn.actions.length === 0 ? {} : { actions: [...turn.actions] }),
    };
  };
  const decoded = (id: string, turns: readonly PmChatTurnV1[]): PmChatViewV1 => decodePmChatView({
    protocol: PM_CHAT_PROTOCOL, kind: PM_CHAT_VIEW_KIND, repository_id: id, active_turn: turns.find(turn => turn.state === 'running')?.turn_id ?? null, turns,
  });
  // The board that the last turn saw outlives the session, so the PM can say what changed since then.
  const boardPath = (own: Conversation) => join(own.directory, 'board.md');
  const recordPath = (own: Conversation) => join(own.directory, 'turns.json');
  const recordOf = (own: Conversation): string | null => {
    const stat = statSync(recordPath(own), { throwIfNoEntry: false });
    return stat === undefined ? null : `${stat.mtimeMs} ${stat.size} ${stat.ino}`;
  };
  const write = (own: Conversation, path: string, text: string) => publishFileByRename(path, Buffer.from(text), join(own.directory, `.${randomUUID()}.tmp`));
  const persist = (own: Conversation) => {
    // A record that the reader refuses must not replace a good one.
    const { turns } = decoded(own.repository_id, own.turns.map(turn => publicTurn(turn, null)));
    write(own, recordPath(own), JSON.stringify(turns));
    own.record = recordOf(own);
    if (own.seen !== null) write(own, boardPath(own), own.seen);
  };

  /** True while an operator, this one or another, runs a turn of this conversation. */
  const held = (own: Conversation): boolean => {
    const directory = realpathSync(own.directory);
    const owner = readExclusiveDirectoryLockOwner(directory, 'caller.lock');
    return owner !== null && exclusiveDirectoryLockOwnerLiveness(owner) !== 'dead';
  };

  /** Reads the record again when another operator wrote it. */
  const refresh = (own: Conversation, running: boolean): void => {
    const record = recordOf(own);
    if (record !== own.record) own.behind = true;
    if (record === null) own.turns = [];
    else if (record !== own.record) {
      // An unreadable record is a failure, never an empty conversation: the next write would replace it.
      try {
        own.turns = decoded(own.repository_id, JSON.parse(readFileSync(recordPath(own), 'utf8')) as PmChatTurnV1[]).turns
          .map(turn => ({ ...turn, changes: [...turn.changes], actions: [...turn.actions ?? []], writes: new Set(), effect_unknown: turn.effect_status === 'unknown', effect_audited: false, controller: new AbortController() }));
      } catch {
        throw new PmChatError('history_unreadable');
      }
    }
    own.record = record;
    // The operator of a running turn holds the lock. Without it, the turn ended with its process.
    if (!running) for (const turn of own.turns) if (turn.state === 'running') {
      turn.state = 'failed';
      if (readPmToolEffects(own.repository_id, turn.turn_id, env).kind !== 'none') turn.effect_unknown = true;
    }
  };

  const conversation = (id: string): Conversation => {
    const github = options.read_github(id);
    if (typeof github !== 'string' || !GITHUB_REPOSITORY.test(github)) throw new PmChatError(github === undefined ? 'direction_pending' : 'github_unknown');
    const key = join(id, github.toLowerCase().replace('/', '__'));
    let own = conversations.get(key);
    if (own === undefined) {
      own = {
        repository_id: id, github, directory: join(operatorStateDir(env), 'pm-chat', key), turns: [], record: null, behind: false, session: null, seen: null, active: null, starting: false, last_used: Date.now(),
      };
      conversations.set(key, own);
    }
    return own;
  };

  /** The conversation with the turns of every operator. */
  const current = (id: string): Conversation => {
    const own = conversation(id);
    if (own.active === null && !own.starting) refresh(own, recordOf(own) !== null && held(own));
    return own;
  };

  const detach = async (own: Conversation) => {
    const { session } = own;
    own.session = null;
    own.seen = null;
    await session?.native.dispose().catch(() => {});
    await session?.served.close().catch(() => {});
  };

  const attach = async (own: Conversation) => {
    const live = [...conversations.values()].filter(each => each.session !== null);
    if (live.length >= LIVE_SESSIONS) {
      const idle = live.filter(each => each.active === null && !each.starting).sort((left, right) => left.last_used - right.last_used)[0];
      if (idle === undefined) throw new PmChatError('runtime_unavailable');
      await detach(idle);
    }
    const workspace = join(own.directory, 'workspace');
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    const id = own.repository_id;
    const prompt = pmSystemPrompt();
    const served = await serveHostTools(PM_CHAT_MCP_SERVER, pmChatTools({
      repository_id: id, env: options.env, store: options.store, run_process: options.run_process,
      // Another project can take the folder while the session is open. The session keeps to its own.
      github: () => (options.read_github(id)?.toLowerCase() === own.github.toLowerCase() ? own.github : null), docs: () => options.read_docs(id),
      seen: () => own.seen, saw: (text) => { own.seen = text; },
      source: () => own.active?.source ?? null,
      attempt_id: () => own.active?.turn_id ?? null,
      effect_unknown: attempt => { if (own.active?.turn_id === attempt) own.active.effect_unknown = true; },
      effect_audited: attempt => { if (own.active?.turn_id === attempt) own.active.effect_audited = true; },
      changed: (change) => { own.active?.changes.push(change); },
      home: env.HOME ?? homedir(), ports: options.work_ports(id), turns: () => own.turns.map(turn => publicTurn(turn, null)),
      acted: (action) => { own.active?.actions.push({ ...action, text: publicPmText(action.text) }); },
      settle: (run) => {
        const running = run(AbortSignal.any([closing.signal, AbortSignal.timeout(PM_CHAT_TURN_TIMEOUT_MS)]));
        const turn = own.active;
        turn?.writes.add(running);
        void running.catch(() => {}).finally(() => turn?.writes.delete(running));
        return running;
      },
    }), 'The whiteboard and the sources of one project.');
    try {
      const native = await open({
        cwd: workspace, mcpServer: served.server, launchArgs: pmChatClaudeLaunchArgs(), excludeUserSettings: true, appendSystemPrompt: prompt, env: options.env,
      });
      own.session = { native, served };
    } catch {
      await served.close().catch(() => {});
      throw new PmChatError('runtime_unavailable');
    }
  };

  const runTurn = async (own: Conversation, turn: Turn, native: ClaudeSession, prompt: string) => {
    const run = await native.prompt(prompt, { inputId: turn.turn_id, timeoutMs: PM_CHAT_TURN_TIMEOUT_MS, signal: turn.controller.signal }).catch(() => null);
    if (run !== null) turn.reply = publicPmText(run.text.join('\n\n'));
    // A stopped turn keeps its record until its last write has ended.
    while (turn.writes.size > 0) await Promise.allSettled([...turn.writes]);
    if (native.closed) await detach(own);
    turn.state = run?.state ?? 'failed';
    const effects = turn.effect_audited ? readPmToolEffects(own.repository_id, turn.turn_id, env) : { kind: 'none' as const };
    if (turn.effect_unknown || effects.kind === 'unknown' || (turn.state === 'failed' && effects.kind === 'resolved')) {
      turn.effect_unknown = true;
      if (turn.state === 'completed') turn.state = 'failed';
      turn.reply = publicPmText(`${turn.reply}

An operation's outcome is not fully verified. Check its actual state before repeating it.`.trim());
    }
    own.active = null;
    own.last_used = Date.now();
    persist(own);
  };

  /** One turn, under the lock of its conversation. `started` answers the owner; the turn goes on. */
  const begin = async (own: Conversation, input: Parameters<PmChatHost['start']>[1], started: (turn: { readonly turn_id: string }) => void): Promise<void> => {
    const id = own.repository_id;
    // Another operator can have gone on with the conversation. A new session then reads its turns.
    refresh(own, false);
    if (own.behind) await detach(own);
    own.behind = false;
    const context = await readPmTurnContext(options, id, input, closing.signal);
    const { board_text: text, quotes } = context;
    // Only the watch starts such a turn. Another operator can have given the note its turn since the watch looked.
    if (input.source === 'note' && quotes.some(note => noteAnswered(own.turns, note))) throw new Error('the note had its turn');
    // The watch judged the turns that it saw: after a new dispatch, the same words are news again.
    if (input.source === 'work' && untold(own.turns.map(turn => publicTurn(turn, null)), input.text.split('\n'), input.seen).length === 0) throw new Error('the news had their turn');
    if (own.session === null || own.session.native.closed) {
      await detach(own);
      await attach(own);
    }
    if (closing.signal.aborted) {
      await detach(own);
      throw new PmChatError('runtime_unavailable');
    }
    const last = own.seen ?? (own.turns.length > 0 && existsSync(boardPath(own)) ? readFileSync(boardPath(own), 'utf8') : null);
    const at = new Date().toISOString();
    const prompt = context.compile(last, at, own.turns.map(turn => publicTurn(turn, null)));
    const turn: Turn = {
      turn_id: randomUUID(), at, source: input.source, quotes, prompt: publicPmText(input.text),
      state: 'running', reply: '', changes: [], actions: [], writes: new Set(), effect_unknown: false, effect_audited: false, controller: new AbortController(),
    };
    own.turns.push(turn);
    own.active = turn;
    try {
      persist(own);
    } catch (error) {
      own.active = null;
      own.turns.pop();
      throw error;
    }
    own.seen = text;
    own.starting = false;
    const { native } = own.session!;
    started({ turn_id: turn.turn_id });
    try {
      await runTurn(own, turn, native, prompt);
    } catch {
      turn.state = 'failed';
      own.active = null;
    }
  };

  return Object.freeze({
    async start(id, input) {
      if (closing.signal.aborted) throw new PmChatError('runtime_unavailable');
      const own = conversation(id);
      if (own.active !== null || own.starting) throw new PmChatError('turn_active');
      own.starting = true;
      const begun = Promise.withResolvers<{ readonly turn_id: string }>();
      const running = (async () => {
        mkdirSync(own.directory, { recursive: true, mode: 0o700 });
        const directory = realpathSync(own.directory);
        await withCallerLock(directory, directory, () => begin(own, input, begun.resolve), undefined, 1);
      })().catch((error: unknown) => {
        begun.reject(error instanceof ExclusiveLockContentionError ? new PmChatError('turn_active') : error);
      }).finally(() => {
        own.starting = false;
        work.delete(running);
      });
      work.add(running);
      return begun.promise;
    },
    abort(id) {
      const turn = conversation(id).active;
      if (turn === null) throw new PmChatError('no_active_turn');
      turn.controller.abort();
      return { turn_id: turn.turn_id };
    },
    turns: id => current(id).turns.map(turn => publicTurn(turn, null)),
    view(id) {
      const own = current(id);
      return decoded(id, own.turns.slice(-PM_CHAT_VIEW_TURNS).map(turn => publicTurn(turn, turn === own.active ? own.session?.native.view() ?? null : null)));
    },
    async settled() {
      while (work.size > 0) await Promise.all([...work]);
    },
    async close() {
      closing.abort();
      for (const own of conversations.values()) own.active?.controller.abort();
      await Promise.all([...work]);
      await Promise.all([...conversations.values()].map(detach));
    },
  } satisfies PmChatHost);
}
