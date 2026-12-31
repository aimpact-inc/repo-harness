import { PM_CHAT_MAX_QUOTES, PM_CHAT_TEXT_MAX_CHARS } from "@rh/core/board/mailbox";
import { batch, signal, untracked, type Accessor } from "nsh";
import {
  decodePmChatAccepted,
  decodePmChatView,
  decodeWhiteboardGoal,
  pmChatPath,
  whiteboardGoalPath,
  type PmChatAcceptedV1,
  type PmChatViewV1,
  type WhiteboardGoalV1,
} from "@rh/core/operator/pm-chat";
import { getJson } from "../../api/client";
import { postDecodedWrite, type OperatorWriteAnswer, type OperatorWriteFailure } from "../../api/write-result";

const POLL_MS = 1000;
const RETRY_MS = 3000;
/** The PM can also answer in another window, so a quiet conversation is read now and then. */
const QUIET_MS = 15_000;

/** The calls of the chat; tests give their own. */
export interface PmChatPorts {
  /** Null when the conversation cannot be read now. */
  readonly read: (signal: AbortSignal) => Promise<PmChatViewV1 | null>;
  readonly send: (text: string, quotes: readonly string[]) => Promise<OperatorWriteAnswer<PmChatAcceptedV1>>;
  readonly stop: () => Promise<OperatorWriteAnswer<PmChatAcceptedV1>>;
  readonly changeGoal: (before: string, goal: string) => Promise<OperatorWriteAnswer<WhiteboardGoalV1>>;
}

export function pmChatPorts(origin: string, repositoryId: string): PmChatPorts {
  const path = pmChatPath(repositoryId);
  return {
    read: async (abort) => {
      const answer = await getJson(origin, path, decodePmChatView, abort);
      return answer.ok ? answer.data : null;
    },
    send: (text, quotes) => postDecodedWrite(`${path}/messages`, { text, quotes }, decodePmChatAccepted),
    stop: () => postDecodedWrite(`${path}/abort`, {}, decodePmChatAccepted),
    changeGoal: (before, goal) => postDecodedWrite(whiteboardGoalPath(repositoryId), { before, goal }, decodeWhiteboardGoal),
  };
}

export interface GoalDraft {
  readonly from: string;
  readonly text: string;
}

export interface PmChat {
  /** The last conversation that was read. */
  readonly view: Accessor<PmChatViewV1 | null>;
  readonly unread: Accessor<boolean>;
  readonly draft: Accessor<string>;
  /** The entries that the next message points at. */
  readonly quotes: Accessor<readonly string[]>;
  /** A message, a stop or a goal is on its way. */
  readonly busy: Accessor<boolean>;
  readonly failure: Accessor<OperatorWriteFailure | null>;
  /** The goal in work, with the text that it started from; null when nobody edits it. */
  readonly goalDraft: Accessor<GoalDraft | null>;
  readonly setDraft: (text: string) => void;
  /** An empty message points at the last pressed box. A begun message collects every pressed box. */
  readonly quote: (id: string) => void;
  readonly unquote: (id: string) => void;
  readonly clearQuotes: () => void;
  readonly send: () => Promise<boolean>;
  readonly stop: () => void;
  readonly editGoal: (draft: GoalDraft | null) => void;
  /** `shown` is the goal that the page shows, so the reader never replaces a text that they did not see. */
  readonly saveGoal: (shown: string) => Promise<boolean>;
  /** Reads the conversation until its end is called, often while the PM answers. */
  readonly start: () => () => void;
}

/** What the reader wrote stays when they look at another page and come back. */
const drafts = new Map<string, { readonly draft: string; readonly quotes: readonly string[]; readonly goal: GoalDraft | null }>();

const reportsOf = (view: PmChatViewV1) => view.turns.flatMap((turn) => turn.changes.map((change) => change.report));

export function createPmChat(key: string, ports: PmChatPorts, onBoardChanged: () => void): PmChat {
  const kept = drafts.get(key);
  const view = signal<PmChatViewV1 | null>(null);
  const unread = signal(false);
  const draft = signal(kept?.draft ?? "");
  const quotes = signal<readonly string[]>(kept?.quotes ?? []);
  const goalDraft = signal<GoalDraft | null>(kept?.goal ?? null);
  const busy = signal(false);
  const failure = signal<OperatorWriteFailure | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading: AbortController | null = null;
  let ended = false;

  const keep = () => drafts.set(key, untracked(() => ({ draft: draft(), quotes: quotes(), goal: goalDraft() })));

  const read = async () => {
    clearTimeout(timer);
    reading?.abort();
    const own = new AbortController();
    reading = own;
    const next = await ports.read(own.signal).catch(() => null);
    if (own.signal.aborted || ended) return;
    const last = untracked(() => view());
    batch(() => {
      unread.set(next === null);
      if (next !== null && JSON.stringify(next) !== JSON.stringify(last)) view.set(next);
    });
    if (next !== null && last !== null) {
      const known = new Set(reportsOf(last));
      if (reportsOf(next).some((report) => !known.has(report))) onBoardChanged();
    }
    timer = setTimeout(() => void read(), next === null ? RETRY_MS : next.active_turn !== null ? POLL_MS : QUIET_MS);
  };

  /** One write at a time. What the reader wrote goes only after the service took it. */
  const write = async <T,>(call: () => Promise<OperatorWriteAnswer<T>>, taken: () => void): Promise<boolean> => {
    if (untracked(() => busy())) return false;
    batch(() => {
      busy.set(true);
      failure.set(null);
    });
    const answer = await call().catch((): OperatorWriteAnswer<T> => ({ state: "unreachable" }));
    batch(() => {
      busy.set(false);
      if (answer.state === "ok") taken();
      else failure.set(answer);
    });
    keep();
    if (!ended) void read();
    return answer.state === "ok";
  };

  const set = (change: () => void) => {
    batch(change);
    keep();
  };

  return {
    view, unread, draft, quotes, busy, failure, goalDraft,
    setDraft: (text) => set(() => draft.set(text)),
    quote: (id) => set(() => {
      const [now, text] = untracked(() => [quotes(), draft()] as const);
      if (now.includes(id)) return;
      quotes.set(text.trim() === "" ? [id] : [...now, id].slice(-PM_CHAT_MAX_QUOTES));
    }),
    unquote: (id) => set(() => quotes.set(untracked(() => quotes()).filter((each) => each !== id))),
    clearQuotes: () => set(() => quotes.set([])),
    send: () => {
      const text = pmChatText(untracked(() => draft()));
      if (text === "" || pmChatTooLong(text)) return Promise.resolve(false);
      const pointed = untracked(() => quotes());
      return write(() => ports.send(text, pointed), () => {
        draft.set("");
        quotes.set([]);
      });
    },
    stop: () => void write(ports.stop, () => {}),
    editGoal: (next) => set(() => {
      goalDraft.set(next);
      if (next === null) failure.set(null);
    }),
    saveGoal: async (shown) => {
      const goal = pmChatText(untracked(() => goalDraft())?.text ?? "");
      if (goal === "") return false;
      const saved = await write(() => ports.changeGoal(shown, goal), () => goalDraft.set(null));
      // A refusal can mean that the page shows an old goal.
      onBoardChanged();
      return saved;
    },
    start: () => {
      ended = false;
      void read();
      return () => {
        ended = true;
        clearTimeout(timer);
        reading?.abort();
      };
    },
  };
}

export const pmChatText = (draft: string) => draft.replace(/\r\n?/gu, "\n").trim();
export const pmChatTooLong = (draft: string) => [...pmChatText(draft)].length > PM_CHAT_TEXT_MAX_CHARS;
