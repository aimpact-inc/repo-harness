import { batch, signal, untracked, type Accessor } from "nsh";
import { OperatorHost } from "repo-harness-native";
import {
  decodePmChatAccepted,
  decodePmChatView,
  decodeWhiteboardGoal,
  PM_CHAT_MAX_QUOTES,
  PM_CHAT_TEXT_MAX_CHARS,
  pmChatPath,
  whiteboardGoalPath,
  type PmChatAcceptedV1,
  type PmChatViewV1,
  type WhiteboardGoalV1,
} from "@rh/core/operator/pm-chat";
import { getJson } from "../../api/client";
import { postDecodedWrite, type OperatorWriteAnswer, type OperatorWriteFailure } from "../../api/write-result";
import { pmSubmissionObserved, pmSubmissionResult, type PmSubmission } from "./pm-chat-submission";

const POLL_MS = 1000;
const RETRY_MS = 3000;
/** The PM can also answer in another window, so a quiet conversation is read now and then. */
const QUIET_MS = 15_000;

/** The calls of the chat; tests give their own. */
export interface PmChatPorts {
  /** Null when the conversation cannot be read now. */
  readonly read: (signal: AbortSignal) => Promise<PmChatViewV1 | null>;
  readonly newRequestId: () => string;
  readonly send: (text: string, quotes: readonly string[], requestId: string) => Promise<OperatorWriteAnswer<PmChatAcceptedV1>>;
  readonly stop: () => Promise<OperatorWriteAnswer<PmChatAcceptedV1>>;
  readonly changeGoal: (before: string, goal: string) => Promise<OperatorWriteAnswer<WhiteboardGoalV1>>;
}

export function pmChatPorts(origin: string, repositoryId: string): PmChatPorts {
  const path = pmChatPath(repositoryId);
  return {
    read: async (abort) => {
      const answer = await getJson(origin, path, decodePmChatView, abort);
      return answer.ok && answer.data.repository_id === repositoryId ? answer.data : null;
    },
    newRequestId: () => OperatorHost.randomUuid(),
    send: (text, quotes, requestId) => postDecodedWrite(`${path}/messages`, { text, quotes }, decodePmChatAccepted, requestId),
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
  /** An exact typed intent still awaits a definitive receipt. */
  readonly pending: Accessor<boolean>;
  readonly conflicted: Accessor<boolean>;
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

/** What the reader wrote stays when they look at another page and come back.
 * Shared signals keep an in-flight reply from an unmounted page from restoring
 * an older draft or creating a second identity on the next page.
 */
function newDraft() {
  return {
    draft: signal(""),
    quotes: signal<readonly string[]>([]),
    goalDraft: signal<GoalDraft | null>(null),
    busy: signal(false),
    failure: signal<OperatorWriteFailure | null>(null),
    pending: signal<PmSubmission | null>(null),
  };
}
const drafts = new Map<string, ReturnType<typeof newDraft>>();

const reportsOf = (view: PmChatViewV1) => view.turns.flatMap((turn) => turn.changes.map((change) => change.report));

export function createPmChat(key: string, ports: PmChatPorts, onBoardChanged: () => void): PmChat {
  const kept = drafts.get(key) ?? newDraft();
  drafts.set(key, kept);
  const { draft, quotes, goalDraft, busy, failure, pending } = kept;
  const view = signal<PmChatViewV1 | null>(null);
  const unread = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading: AbortController | null = null;
  let ended = false;

  const accepted = (own: PmSubmission) => {
    if (untracked(() => pending()) !== own) return;
    pending.set(null);
    draft.set("");
    quotes.set([]);
    failure.set(null);
  };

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
      const own = untracked(() => pending());
      if (next !== null && own !== null && !untracked(() => busy()) && pmSubmissionObserved(own, next)) accepted(own);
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
    if (!ended) void read();
    return answer.state === "ok";
  };

  const set = (change: () => void) => batch(change);
  const editMessage = (change: () => void) => {
    if (untracked(() => pending()) === null) set(change);
  };

  return {
    view, unread, draft, quotes, busy, pending: () => pending() !== null, conflicted: () => pending()?.conflicted === true, failure, goalDraft,
    setDraft: (text) => editMessage(() => draft.set(text)),
    quote: (id) => editMessage(() => {
      const [now, text] = untracked(() => [quotes(), draft()] as const);
      if (now.includes(id)) return;
      quotes.set(text.trim() === "" ? [id] : [...now, id].slice(-PM_CHAT_MAX_QUOTES));
    }),
    unquote: (id) => editMessage(() => quotes.set(untracked(() => quotes()).filter((each) => each !== id))),
    clearQuotes: () => editMessage(() => quotes.set([])),
    send: async () => {
      if (untracked(() => busy())) return false;
      const prior = untracked(() => pending());
      if (prior?.conflicted) return false;
      const text = pmChatText(untracked(() => draft()));
      if (prior === null && (text === "" || pmChatTooLong(text))) return false;
      // Allocate once, before crossing the write boundary. The original
      // normalized payload belongs to this ID until there is definitive evidence.
      const own = prior ?? { requestId: ports.newRequestId(), text, quotes: [...untracked(() => quotes())] };
      batch(() => {
        pending.set(own);
        busy.set(true);
        failure.set(null);
      });
      const answer = await ports.send(own.text, own.quotes, own.requestId)
        .catch((): OperatorWriteAnswer<PmChatAcceptedV1> => ({ state: "unreachable" }));
      let taken = false;
      batch(() => {
        busy.set(false);
        // Only the current intent can be settled; a stale callback cannot
        // mutate the next draft. Reads wait for the write response first.
        if (untracked(() => pending()) !== own) {
          taken = true;
          return;
        }
        const result = pmSubmissionResult(own, answer);
        if (result === "accepted") {
          accepted(own);
          taken = true;
        } else {
          if (result === "not_sent") pending.set(null);
          else if (result === "conflict") pending.set({ ...own, conflicted: true });
          failure.set(answer.state === "ok" ? { state: "unreadable" } : answer);
        }
      });
      if (!ended) void read();
      return taken;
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
