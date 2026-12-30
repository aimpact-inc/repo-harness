import { batch, computed, effect, signal, untracked, type Accessor } from "nsh";
import {
  beginConversationRequest,
  createConversationView,
  selectConversationRepository,
  settleConversationRequest,
  type ConversationRequestV1,
  type ConversationViewV1,
  type OperatorConversationV1,
} from "@rh/core/operator/conversation";
import type { ThreadPick } from "../../api/client";
import {
  closeConversation,
  feedbackProblem,
  focusPane,
  readConversation,
  sendFeedback,
  type ConversationActionResult,
  type ConversationRead,
  type ConversationReadMode,
  type ConversationTarget,
} from "./conversation-api";

/** The wait between an answer and the next read. Reads never overlap. */
const REFRESH_MS = 1_000;
/** A read that still runs after this time marks the shown content as old. Only its answer can keep the content. */
const READ_LAG_MS = 5_000;

export type ActionState =
  | { readonly state: "idle" }
  | { readonly state: "running" }
  | ConversationActionResult;

/** A refused or uncertain worker focus outcome retained after refresh removes that worker thread. */
export interface DepartedWorkerFocus {
  readonly issue: number | null;
  readonly result: Exclude<ConversationActionResult, { readonly state: "done" }>;
}

/** The message that the user writes to one repository's orchestrator. */
export interface Composer {
  /** The binding that the orchestrator had when the text was started. Null: no orchestrator showed then. */
  readonly binding: string | null;
  /** The message that the text answers. It goes out as the first line. */
  readonly quote: { readonly who: string; readonly text: string } | null;
  readonly text: string;
  readonly send: ActionState;
}

const QUOTE_CHARS = 200;

/** The start of a text on one line. */
export function opening(text: string, max: number): string {
  const line = [...text.trim().replace(/\s+/gu, " ")];
  return line.length > max ? `${line.slice(0, max).join("")}…` : line.join("");
}

/** What the orchestrator gets. */
export const messageText = ({ quote, text }: Pick<Composer, "quote" | "text">): string =>
  quote === null ? text : `> ${quote.who}: ${opening(quote.text, QUOTE_CHARS)}\n\n${text}`;

const IDLE: ActionState = { state: "idle" };
const RUNNING: ActionState = { state: "running" };
const EMPTY: Composer = { binding: null, quote: null, text: "", send: IDLE };

/**
 * Kept for the life of the app, so a page change during a send cannot lose an unknown result and offer the same text
 * again.
 */
const composers = signal<Readonly<Record<string, Composer>>>({});

const writeComposer = (repositoryId: string, next: Composer) =>
  composers.update((all) => ({ ...all, [repositoryId]: next }));

/**
 * Puts text into a repository's draft without sending it, for example an office boss command. The text has no binding,
 * so the user confirms the orchestrator that gets it, then presses Send. Text already in the draft stays, above it.
 * A draft whose send is running or unknown does not change. Returns whether the draft took the text.
 */
export function addToDraft(repositoryId: string, text: string): boolean {
  const draft = composers()[repositoryId] ?? EMPTY;
  if (draft.send.state === "running" || draft.send.state === "unknown") return false;
  writeComposer(repositoryId, { ...draft, binding: null, text: draft.text === "" ? text : `${draft.text}\n\n${text}`, send: IDLE });
  return true;
}

export type ConversationProblem = Exclude<ConversationRead, { readonly state: "ok" }>;

/**
 * The service has no grant after this answer. A timed read can never get a new one, so it would only answer that the
 * access ended and hide the real cause. Only the user can connect again.
 */
export const conversationStopped = (answer: ConversationRead): boolean =>
  answer.state === "ended" || (answer.state === "refused" && answer.refusal.code === "conversation_unavailable");

export interface ConversationController {
  readonly conversation: Accessor<OperatorConversationV1 | null>;
  readonly problem: Accessor<ConversationProblem | null>;
  /** A read runs for too long. Nothing can be sent until it answers. */
  readonly stale: Accessor<boolean>;
  readonly workerId: Accessor<string | null>;
  readonly pickWorker: (threadId: string | null) => void;
  readonly reconnect: () => void;
  readonly composer: Accessor<Composer>;
  /** The text was written under an earlier binding: a new session, or the same session in a conversation opened again. */
  readonly draftMoved: Accessor<boolean>;
  readonly canSend: Accessor<boolean>;
  readonly setDraft: (text: string) => void;
  readonly setQuote: (quote: Composer["quote"]) => void;
  readonly adoptDraft: () => void;
  readonly clearDraft: () => void;
  readonly send: () => void;
  readonly focus: Accessor<ActionState>;
  readonly canFocus: Accessor<boolean>;
  readonly openPane: () => void;
  readonly workerFocus: Accessor<ActionState>;
  readonly canFocusWorker: Accessor<boolean>;
  readonly openWorkerPane: () => void;
  readonly departedWorkerFocus: Accessor<DepartedWorkerFocus | null>;
  readonly dismissDepartedWorkerFocus: () => void;
}

/** The opened thread, kept by the shell: the sidebar opens a thread too, before its conversation is read. */
export interface OpenThread {
  readonly current: Accessor<ThreadPick | null>;
  readonly pick: (pick: ThreadPick | null) => void;
}

const threadOf = (conversation: OperatorConversationV1 | null, pick: ThreadPick | null) =>
  pick === null ? null : conversation?.workers.find((worker) =>
    pick.thread_id === null ? worker.seat_ref === pick.seat_ref : worker.thread_id === pick.thread_id) ?? null;

export function createConversation(selected: Accessor<string | null>, open: OpenThread): ConversationController {
  // A refresh of the repository list gives new objects. Only a new id may end the lease.
  const repositoryId = computed(selected);
  const view = signal<ConversationViewV1 | null>(null);
  const problem = signal<ConversationProblem | null>(null);
  const stale = signal(false);
  const connection = signal(0);
  const focused = signal<{ readonly target: ConversationTarget; readonly action: ActionState } | null>(null);
  const workerFocused = signal<Readonly<Record<string, { readonly target: ConversationTarget; readonly action: ActionState }>>>({});
  const workerNotice = signal<{
    readonly repository_id: string;
    readonly binding: string;
    readonly issue: number | null;
    readonly result: Exclude<ConversationActionResult, { readonly state: "done" }>;
  } | null>(null);
  let latestFocus: object = {};

  /** Takes the page away after a failed action. The page that the user acted on is the only one that it can touch. */
  let actionFailed: (result: ConversationActionResult) => void = () => {};
  let registrationMissing = false;

  effect(() => {
    const id = repositoryId();
    void connection();
    // A registry refresh can restore the missing selection without a user action.
    const restored = registrationMissing && id !== null;
    registrationMissing = id === null;
    let live = true;
    let next: ReturnType<typeof setTimeout> | undefined;
    let lag: ReturnType<typeof setTimeout> | undefined;

    const settle = (request: ConversationRequestV1, answer: ConversationRead) => {
      // Only a valid page confirms the access, so every other answer takes the earlier page away.
      view.set(settleConversationRequest(view()!, request, answer.state === "ok" ? answer.conversation : null));
      problem.set(answer.state === "ok" ? null : answer);
      stale.set(false);
      // The id keeps the thread open when its terminal ends and the seat goes away.
      const pick = open.current();
      if (pick?.thread_id === null && answer.state === "ok") {
        const thread = threadOf(answer.conversation, pick);
        if (thread !== null) open.pick(thread);
      }
    };

    const read = (repository: string, mode: ConversationReadMode) => {
      const started = beginConversationRequest(view()!);
      view.set(started.view);
      lag = setTimeout(() => stale.set(true), READ_LAG_MS);
      void readConversation(repository, mode).then((answer) => {
        if (!live) return;
        clearTimeout(lag);
        if (conversationStopped(answer)) live = false;
        batch(() => settle(started.request, answer));
        if (live) next = setTimeout(() => read(repository, "refresh"), REFRESH_MS);
      });
    };

    actionFailed = (result) => {
      if (!live || id === null || result.state === "done") return;
      const ended = result.state === "refused" && result.access_ended;
      if (ended) {
        live = false;
        clearTimeout(next);
        clearTimeout(lag);
      }
      batch(() => {
        view.set(selectConversationRepository(view()!, id));
        problem.set(ended ? { state: "ended", refusal: result.refusal } : null);
        stale.set(false);
      });
    };

    untracked(() =>
      batch(() => {
        problem.set(restored ? { state: "ended", refusal: null } : null);
        stale.set(false);
        workerFocused.set({});
        workerNotice.set(null);
        latestFocus = {};
        const shown = view();
        view.set(
          id === null ? null : shown === null ? createConversationView(id) : selectConversationRepository(shown, id),
        );
        if (id !== null && !restored) read(id, "open");
      }),
    );

    return () => {
      live = false;
      clearTimeout(next);
      clearTimeout(lag);
      if (id !== null) void closeConversation(id);
    };
  });

  // A repository change reaches this accessor before the effect above runs, so old content cannot show under the new one.
  const conversation = computed(() => {
    const shown = view();
    return shown !== null && shown.repository_id === repositoryId() ? shown.conversation : null;
  });
  const target = computed<ConversationTarget | null>(() => {
    const id = repositoryId();
    const orchestrator = conversation()?.orchestrator ?? null;
    return id === null || orchestrator === null ? null : { repository_id: id, binding: orchestrator.binding };
  });

  const composer = computed(() => composers()[repositoryId() ?? ""] ?? EMPTY);
  const locked = () => composer().send.state === "running" || composer().send.state === "unknown";
  const draftMoved = computed(
    () =>
      !locked() &&
      composer().text !== "" &&
      target() !== null &&
      composer().binding !== target()!.binding,
  );
  const canSend = computed(
    () =>
      target() !== null &&
      !stale() &&
      !locked() &&
      !draftMoved() &&
      feedbackProblem(composer().text) === null &&
      feedbackProblem(messageText(composer())) === null,
  );

  const focus = computed<ActionState>(() => {
    const last = focused();
    if (last === null || last.target.repository_id !== repositoryId()) return IDLE;
    // A failure takes the page away, so its note does not depend on the binding that shows next.
    const failed = last.action.state === "refused" || last.action.state === "unknown";
    return failed || last.target.binding === target()?.binding ? last.action : IDLE;
  });
  const canFocus = computed(() => target() !== null && !stale() && focus().state !== "running");

  const openWorker = computed(() => threadOf(conversation(), open.current()));
  const workerTarget = computed<ConversationTarget | null>(() => {
    const id = repositoryId();
    const worker = openWorker();
    if (id === null || worker === null || worker.seat_ref === null) return null;
    if (worker.availability.state === "unavailable" && worker.availability.reason === "session_unbound") return null;
    return { repository_id: id, binding: worker.binding };
  });
  const workerFocusKey = (item: ConversationTarget) => `${item.repository_id}:${item.binding}`;
  const workerFocus = computed<ActionState>(() => {
    const id = repositoryId();
    const worker = openWorker();
    if (id === null || worker === null) return IDLE;
    return workerFocused()[`${id}:${worker.binding}`]?.action ?? IDLE;
  });
  const canFocusWorker = computed(() => workerTarget() !== null && !stale() && workerFocus().state !== "running");
  const departedWorkerFocus = computed<DepartedWorkerFocus | null>(() => {
    const notice = workerNotice();
    const page = conversation();
    if (notice === null || page === null || notice.repository_id !== repositoryId()) return null;
    return page.workers.some((worker) => worker.binding === notice.binding)
      ? null
      : { issue: notice.issue, result: notice.result };
  });

  return {
    conversation,
    problem,
    stale,
    workerId: computed(() => openWorker()?.thread_id ?? null),
    pickWorker: (threadId) =>
      open.pick(conversation()?.workers.find((worker) => worker.thread_id === threadId) ?? null),
    reconnect: () => connection.update((n) => n + 1),
    composer,
    draftMoved,
    canSend,
    setDraft: (text) => {
      const id = repositoryId();
      if (id === null || locked()) return;
      const draft = composer();
      // Text keeps the binding that it was started under. More typing does not move it to a new one.
      // Text that was started while no orchestrator showed has none, so the user must confirm its recipient.
      const binding = draft.text === "" ? (target()?.binding ?? null) : draft.binding;
      writeComposer(id, { ...draft, binding, text, send: IDLE });
    },
    setQuote: (quote) => {
      const id = repositoryId();
      if (id !== null && !locked()) writeComposer(id, { ...composer(), quote, send: IDLE });
    },
    adoptDraft: () => {
      const now = target();
      if (now !== null && draftMoved()) {
        writeComposer(now.repository_id, { ...composer(), binding: now.binding, send: IDLE });
      }
    },
    clearDraft: () => {
      const id = repositoryId();
      if (id !== null && composer().send.state !== "running") writeComposer(id, EMPTY);
    },
    send: () => {
      const now = target();
      if (now === null || !canSend()) return;
      const draft: Composer = { ...composer(), binding: now.binding, send: RUNNING };
      const failed = actionFailed;
      writeComposer(now.repository_id, draft);
      void sendFeedback(now, messageText(draft)).then((result) => {
        writeComposer(now.repository_id, { ...(result.state === "done" ? { ...EMPTY, binding: now.binding } : draft), send: result });
        failed(result);
      });
    },
    focus,
    canFocus,
    openPane: () => {
      const now = target();
      if (now === null || !canFocus()) return;
      const failed = actionFailed;
      const request = { target: now, action: RUNNING };
      latestFocus = request;
      workerNotice.set(null);
      focused.set(request);
      void focusPane(now).then((action) => {
        if (focused() === request) focused.set({ target: now, action });
        failed(action);
      });
    },
    workerFocus,
    canFocusWorker,
    openWorkerPane: () => {
      const now = workerTarget();
      const worker = openWorker();
      if (now === null || worker === null || !canFocusWorker()) return;
      const failed = actionFailed;
      const key = workerFocusKey(now);
      const issue = worker.issue;
      const request = { target: now, action: RUNNING };
      latestFocus = request;
      workerNotice.set(null);
      workerFocused.update((all) => ({ ...all, [key]: request }));
      void focusPane(now).then((action) => {
        if (workerFocused()[key] === request) {
          workerFocused.update((all) => ({ ...all, [key]: { target: now, action } }));
        }
        if (action.state === "refused" && action.access_ended) {
          failed(action);
          return;
        }
        if (latestFocus === request && (action.state === "refused" || action.state === "unknown")) {
          workerNotice.set({ repository_id: now.repository_id, binding: now.binding, issue, result: action });
        }
      });
    },
    departedWorkerFocus,
    dismissDepartedWorkerFocus: () => workerNotice.set(null),
  };
}
