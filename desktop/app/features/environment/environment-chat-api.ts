import { batch, Clipboard, signal, Storage, type Accessor } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { SEAT_RUNTIMES, seatHostId } from "@rh/core/board/seats-settings";
import { t } from "../../i18n";
import { getJson } from "../../api/client";
import type { BadgeVariant } from "../../ui";
import {
  postDecodedWrite,
  type OperatorApiErrorV1,
  type OperatorWriteAnswer,
  type OperatorWriteFailure,
} from "../../api/write-result";
import {
  decodeEnvironmentChatAccepted,
  decodeEnvironmentChatView,
  decodeEnvironmentChatHistory,
  decodeEnvironmentChatDraftScope,
  type EnvironmentChatDraftScopeV1,
  type EnvironmentChatHistoryV1,
  ENVIRONMENT_CHAT_RUNTIME_IDS,
  ENVIRONMENT_CHAT_TEXT_MAX_CHARS,
  isEnvironmentChatModel,
  isEnvironmentChatRuntimeId,
  type EnvironmentChatAcceptedV1,
  type EnvironmentChatRecheckState,
  type EnvironmentChatRecheckV1,
  type EnvironmentChatRuntimeId,
  type EnvironmentChatSource,
  type EnvironmentChatViewV1,
} from "@rh/core/operator/environment-chat";
import { createEnvironmentDraftStore, sameDraftScope, type DraftStorage, type StoredEnvironmentDraft } from "./environment-draft-store";
import type { AgentsSettingsForm } from "../settings/settings-api";

const MESSAGES_PATH = "/api/v1/environment/chat/messages";
const SESSION_PATH = "/api/v1/environment/chat";
const HISTORY_PATH = SESSION_PATH + "/history";
/** The view poll interval while a turn or its recheck runs. */
export const ENVIRONMENT_CHAT_POLL_MS = 1000;
/** The delay before the next read after the operator server could not be reached. */
export const ENVIRONMENT_CHAT_RETRY_MS = 3000;

export interface EnvironmentChatMessagePost {
  readonly request_id: string;
  readonly session_id?: string;
  readonly runtime?: string;
  readonly model?: string;
  readonly text: string;
  readonly source: EnvironmentChatSource;
  readonly action_id?: string;
}

export type EnvironmentChatWrite = OperatorWriteAnswer<EnvironmentChatAcceptedV1>;
export type EnvironmentChatViewRead =
  | { readonly state: "ok"; readonly view: EnvironmentChatViewV1 }
  | { readonly state: "refused"; readonly error: OperatorApiErrorV1 }
  | { readonly state: "unreachable" }
  | { readonly state: "unreadable" };

/** The three calls of the chat; tests inject them. */
export interface EnvironmentChatPorts {
  readonly send: (body: EnvironmentChatMessagePost) => Promise<EnvironmentChatWrite>;
  readonly abort: (sessionId: string, requestId: string) => Promise<EnvironmentChatWrite>;
  readonly read: (sessionId: string, signalAbort?: AbortSignal) => Promise<EnvironmentChatViewRead>;
  readonly history: () => Promise<EnvironmentChatHistoryV1 | null>;
  readonly draftScope?: (sessionId: string | null) => Promise<EnvironmentChatDraftScopeV1 | null>;
  readonly historyView: (sessionId: string) => Promise<EnvironmentChatViewV1 | null>;
}

export function environmentChatPorts(origin: Accessor<string | null>): EnvironmentChatPorts {
  async function readHistory(fields: Record<string, unknown>): Promise<unknown> {
    const expected = origin();
    if (!expected) return null;
    try {
      const seq = OperatorHost.statusSeq();
      const reply = await OperatorHost.postWrite(HISTORY_PATH, JSON.stringify(fields));
      return reply.status === 200 && origin() === expected && OperatorHost.statusSeq() === seq ? JSON.parse(reply.body) : null;
    } catch { return null; }
  }
  return {
    draftScope: async (sessionId) => {
      try {
        const scope = decodeEnvironmentChatDraftScope(await readHistory({draft_scope:true,session_id:sessionId}));
        return scope.session_id === sessionId ? scope : null;
      } catch { return null; }
    },
    history: async () => {
      try { return decodeEnvironmentChatHistory(await readHistory({})); }
      catch { return null; }
    },
    historyView: async (sessionId) => {
      try {
        const view = decodeEnvironmentChatView(await readHistory({session_id: sessionId}));
        return view.session_id === sessionId && view.pending_seat_tiers_turn === null ? view : null;
      } catch { return null; }
    },
    send: (body) =>
      postDecodedWrite(
        MESSAGES_PATH,
        body as unknown as Record<string, unknown>,
        decodeEnvironmentChatAccepted,
        body.request_id,
      ),
    abort: (sessionId, requestId) =>
      postDecodedWrite(
        `${SESSION_PATH}/${sessionId}/abort`,
        { request_id: requestId },
        decodeEnvironmentChatAccepted,
        requestId,
      ),
    read: async (sessionId, signalAbort) => {
      const o = origin();
      if (!o) return { state: "unreachable" };
      const res = await getJson<unknown>(o, `${SESSION_PATH}/${sessionId}`, undefined, signalAbort);
      if (!res.ok) {
        if (res.status === 0 || res.code === "network_error") return { state: "unreachable" };
        return {
          state: "refused",
          error: { code: res.code, message: res.message, next_action: res.nextAction ?? "" },
        };
      }
      try {
        return { state: "ok", view: decodeEnvironmentChatView(res.data) };
      } catch {
        return { state: "unreadable" };
      }
    },
  };
}

/** One entry of the runtime menu; `blocked` is the reason why the chat cannot open it. */
export type EnvironmentChatRuntimeChoice =
  | { readonly id: EnvironmentChatRuntimeId; readonly blocked: "not_enabled" | null }
  | { readonly id: string; readonly blocked: "not_restrictable" };

/**
 * The runtime menu: the runtimes that the chat can restrict to rh tools, then
 * every other runtime that the setup probe finds on this machine, in its order.
 */
export function environmentChatRuntimes(form: AgentsSettingsForm): readonly EnvironmentChatRuntimeChoice[] {
  const view = form.view();
  const saved = form.base();
  if (view.kind !== "ready" || saved === null) return [];
  return [
    ...ENVIRONMENT_CHAT_RUNTIME_IDS.map((id) => ({
      id,
      blocked: saved.enabled.includes(id) ? null : ("not_enabled" as const),
    })),
    ...view.settings.runtimes.entries
      .filter((entry) => entry.installation.kind === "available" && !isEnvironmentChatRuntimeId(entry.id))
      .map((entry) => ({ id: entry.id, blocked: "not_restrictable" as const })),
  ];
}

/** The display name of a runtime host id; an unknown id keeps its id. */
export function runtimeName(id: string): string {
  const runtime = SEAT_RUNTIMES.find((seat) => seatHostId(seat) === id);
  return runtime === undefined ? id : t(`seats.runtime.${runtime}`);
}

/** The text that Send posts: one line break form, no outer blank space. */
export function environmentChatOutgoingText(draft: string): string {
  return draft.replace(/\r\n?/gu, "\n").trim();
}

export function environmentChatTextTooLongForSend(draft: string): boolean {
  return [...environmentChatOutgoingText(draft)].length > ENVIRONMENT_CHAT_TEXT_MAX_CHARS;
}

/** The newest recheck state of each setup check in the view. */
export function environmentChatRechecks(
  view: EnvironmentChatViewV1 | null,
): ReadonlyMap<string, EnvironmentChatRecheckV1> {
  const out = new Map<string, EnvironmentChatRecheckV1>();
  if (view === null) return out;
  for (const turn of view.turns) {
    if (turn.recheck !== null) out.set(turn.recheck.action_id, turn.recheck);
  }
  return out;
}

/** The badge of a recheck. A recheck that did not pass never takes the success variant. */
export const RECHECK_BADGE: Readonly<Record<EnvironmentChatRecheckState, BadgeVariant>> = {
  running: "info",
  passed: "success",
  still_failing: "danger",
  unavailable: "warning",
};

function viewRunning(view: EnvironmentChatViewV1): boolean {
  return (
    view.active_turn !== null || view.turns.some((turn) => turn.recheck?.state === "running" || turn.cleanup === "pending")
  );
}

export interface EnvironmentChatRepair {
  readonly action_id: string;
  readonly title: string;
}

/** Why the input holds its text: a repair filled it, or a repair left the owner's own text alone. */
export type EnvironmentChatDraftNote = "prefilled" | "kept";

export interface EnvironmentChatController {
  readonly runtimes: Accessor<readonly EnvironmentChatRuntimeChoice[]>;
  readonly open: Accessor<boolean>;
  readonly draft: Accessor<string>;
  /** The setup check of the prefill; Send carries its `action_id` while it is set. */
  readonly repair: Accessor<EnvironmentChatRepair | null>;
  readonly runtime: Accessor<EnvironmentChatRuntimeId | null>;
  /** The model that the next new session names; null uses the runtime default. */
  readonly model: Accessor<string | null>;
  readonly sessionId: Accessor<string | null>;
  readonly history: Accessor<EnvironmentChatHistoryV1 | null>;
  readonly historyBusy: Accessor<boolean>;
  readonly historyFailed: Accessor<boolean>;
  readonly historyMode: Accessor<boolean>;
  readonly refreshHistory: () => void;
  readonly openHistory: (id: string) => void;
  readonly view: Accessor<EnvironmentChatViewRead | null>;
  readonly sending: Accessor<boolean>;
  readonly aborting: Accessor<boolean>;
  readonly failure: Accessor<OperatorWriteFailure | null>;
  readonly rechecks: Accessor<ReadonlyMap<string, EnvironmentChatRecheckV1>>;
  readonly setOpen: (open: boolean) => void;
  readonly setDraft: (text: string, userAuthored?: boolean) => void;
  readonly recoveredDraft: Accessor<StoredEnvironmentDraft | null>;
  readonly draftRecoveryMessage: Accessor<"unavailable" | "none" | "saved" | "copied" | null>;
  readonly discardDraft: () => void;
  readonly inspectDraft: () => void;
  readonly restoreDraft: () => void;
  readonly copyDraft: () => void;
  readonly setRuntime: (runtime: string) => void;
  readonly setModel: (model: string | null) => void;
  readonly draftNote: Accessor<EnvironmentChatDraftNote | null>;
  /** Opens the drawer with the repair message in the input. A text that the owner wrote stays. Nothing is sent. */
  readonly prefill: (text: string, repair: EnvironmentChatRepair) => void;
  readonly send: () => void;
  readonly abort: () => void;
  /** Starts a new session on the next Send; the old session stays on the server. */
  readonly restart: () => void;
  readonly dispose: () => void;
}

/**
 * The chat state of the Environment page. `runtimes` is the menu list; the
 * chosen runtime falls back to the first one that the chat can open.
 */
export function createEnvironmentChat(
  ports: EnvironmentChatPorts,
  runtimes: Accessor<readonly EnvironmentChatRuntimeChoice[]>,
  storage: DraftStorage = Storage,
): EnvironmentChatController {
  const open = signal(false);
  const draft = signal("");
  const repair = signal<EnvironmentChatRepair | null>(null);
  const draftNote = signal<EnvironmentChatDraftNote | null>(null);
  let ownText = false;
  let generatedDraft = false;
  const recoveredDraft = signal<StoredEnvironmentDraft | null>(null);
  const draftRecoveryMessage = signal<"unavailable" | "none" | "saved" | "copied" | null>(null);
  const durable = createEnvironmentDraftStore(storage);
  let knownScope: EnvironmentChatDraftScopeV1 | null = null;
  let persistence: Promise<unknown> = Promise.resolve();
  const picked = signal<EnvironmentChatRuntimeId | null>(null);
  const runtime = (): EnvironmentChatRuntimeId | null => {
    const list = runtimes().flatMap((entry) => (entry.blocked === null ? [entry.id] : []));
    const choice = picked();
    return choice !== null && list.includes(choice) ? choice : (list[0] ?? null);
  };
  const pickedModel = signal<string | null>(null);
  const model = (): string | null => {
    const rt = runtime();
    const choice = pickedModel();
    return rt !== null && isEnvironmentChatModel(rt, choice) ? choice : null;
  };
  const sessionId = signal<string | null>(null);
  const history = signal<EnvironmentChatHistoryV1 | null>(null);
  const historyBusy = signal(false);
  const historyFailed = signal(false);
  const historyMode = signal(false);
  const view = signal<EnvironmentChatViewRead | null>(null);
  const sending = signal(false);
  const aborting = signal(false);
  const failure = signal<OperatorWriteFailure | null>(null);
  const rechecks = signal<ReadonlyMap<string, EnvironmentChatRecheckV1>>(new Map());

  let inFlight = false;
  let disposed = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let readCtrl: AbortController | null = null;
  let generation = 0;

  const stopPolling = () => {
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = null;
    readCtrl?.abort();
    readCtrl = null;
  };

  const readNow = (sid: string) => {
    if (disposed) return;
    stopPolling();
    const gen = generation;
    const ctrl = new AbortController();
    readCtrl = ctrl;
    void ports.read(sid, ctrl.signal).then(
      (answer) => {
        if (ctrl.signal.aborted || gen !== generation) return;
        if (answer.state === "unreachable") {
          unreachable(sid);
          return;
        }
        batch(() => {
          view.set(answer);
          if (answer.state === "ok") rechecks.set(environmentChatRechecks(answer.view));
        });
        if (answer.state === "ok" && viewRunning(answer.view)) {
          pollTimer = setTimeout(() => readNow(sid), ENVIRONMENT_CHAT_POLL_MS);
        }
      },
      () => {
        if (!ctrl.signal.aborted && gen === generation) unreachable(sid);
      },
    );
  };

  // A read that could not reach the server is a pause, not an end: the last
  // transcript stays in view, with its Abort button, and the read runs again.
  // A refused or unreadable answer replaces the view and ends the polling.
  const unreachable = (sid: string) => {
    if (view()?.state !== "ok") view.set({ state: "unreachable" });
    pollTimer = setTimeout(() => readNow(sid), ENVIRONMENT_CHAT_RETRY_MS);
  };

  const currentScope = async (id: string | null, gen: number) => {
    const scope = await ports.draftScope?.(id) ?? null;
    return disposed || generation !== gen || sessionId() !== id || scope?.session_id !== id ? null : scope;
  };
  const pendingConfirmation = () => {
    const current = view();
    return sessionId() !== null && (current?.state !== "ok" || current.view.pending_seat_tiers_turn !== null
      || current.view.turns.some(turn => turn.tools.some(tool => tool.name === "preview_security_review")));
  };
  const setDraft = (text: string, userAuthored = true) => {
    ownText = text.trim() !== "";
    if (!userAuthored) generatedDraft = true;
    const persist = userAuthored && !generatedDraft && repair() === null && !pendingConfirmation()
      && !historyMode() && !inFlight && (failure() === null || text !== draft());
    batch(() => {
      draft.set(text);
      draftNote.set(null);
      recoveredDraft.set(null);
      if (text.trim() === "") { repair.set(null); generatedDraft = false; }
    });
    if (persist && ports.draftScope) {
      const id = sessionId(), gen = generation;
      persistence = persistence.catch(() => undefined).then(async () => {
        const scope = await currentScope(id, gen);
        if (!scope || draft() !== text || generatedDraft || pendingConfirmation()) return;
        if (await durable.retain(scope, text)) {
          if (generation === gen && sessionId() === id) {
            knownScope = text.trim() ? scope : null;
            draftRecoveryMessage.set(text.trim() ? "saved" : null);
          }
        } else if (generation === gen && sessionId() === id) draftRecoveryMessage.set("unavailable");
      }).catch(() => { if (generation === gen) draftRecoveryMessage.set("unavailable"); });
    }
  };
  const inspectDraft = () => {
    const id = sessionId(), gen = generation;
    recoveredDraft.set(null); draftRecoveryMessage.set(null);
    void currentScope(id, gen).then(async scope => {
      if (!scope) { if (!disposed && generation === gen && sessionId() === id) draftRecoveryMessage.set("unavailable"); return; }
      await persistence.catch(() => undefined);
      const stored = await durable.inspect(scope);
      const checked = await currentScope(id, gen);
      if (!checked || !sameDraftScope(checked, scope)) return;
      if (stored) { knownScope = scope; recoveredDraft.set(stored); }
      else draftRecoveryMessage.set("none");
    }).catch(() => { if (!disposed && generation === gen && sessionId() === id) draftRecoveryMessage.set("unavailable"); });
  };
  const useRecoveredDraft = (copy: boolean) => {
    const stored = recoveredDraft(), id = sessionId(), gen = generation;
    if (!stored || (!copy && (historyMode() || draft().trim() || repair() || pendingConfirmation()))) return;
    void currentScope(id, gen).then(async scope => {
      if (!scope || !sameDraftScope(scope, stored)) return;
      const actual = await durable.inspect(scope);
      const checked = await currentScope(id, gen);
      if (!checked || !sameDraftScope(checked, scope) || actual?.text !== stored.text) return;
      if (copy) {
        await Clipboard.writeText(stored.text);
        if (!disposed && generation === gen && sessionId() === id) draftRecoveryMessage.set("copied");
      } else if (!historyMode() && !draft().trim() && !repair() && !pendingConfirmation()) {
        ownText = true; generatedDraft = false; knownScope = scope;
        draft.set(stored.text); recoveredDraft.set(null);
      }
    }).catch(() => { if (!disposed && generation === gen && sessionId() === id) draftRecoveryMessage.set("unavailable"); });
  };
  const discardDraft = () => {
    const stored = recoveredDraft(), id = sessionId(), gen = generation;
    if (!stored || inFlight) return;
    void currentScope(id, gen).then(async scope => {
      if (!scope || !sameDraftScope(scope, stored)) return;
      if (!await durable.clear(scope)) { if (generation === gen) draftRecoveryMessage.set("unavailable"); return; }
      if (!disposed && gen === generation && sessionId() === id) {
        recoveredDraft.set(null); knownScope = null; draftRecoveryMessage.set("none");
      }
    }).catch(() => { if (!disposed && generation === gen && sessionId() === id) draftRecoveryMessage.set("unavailable"); });
  };

  const canOpenHistory = () => !disposed && !inFlight && !aborting() && !historyBusy()
    && sessionId() === null && draft().trim() === "" && repair() === null;
  const refreshHistory = () => {
    if (!canOpenHistory()) return;
    const gen = generation;
    batch(() => { historyBusy.set(true); historyFailed.set(false); history.set(null); });
    const done = (result: EnvironmentChatHistoryV1 | null) => {
      if (disposed || gen !== generation) return;
      batch(() => { historyBusy.set(false); history.set(result); historyFailed.set(result === null); });
    };
    void ports.history().then(done, () => done(null));
  };
  const openHistory = (id: string) => {
    if (!canOpenHistory()) return;
    const selected = history()?.sessions.find(row => row.session_id === id);
    if (!selected) return;
    const gen = generation;
    historyBusy.set(true);
    const done = (result: EnvironmentChatViewV1 | null) => {
      if (disposed || gen !== generation) return;
      batch(() => {
        historyBusy.set(false);
        if (result === null || result.session_id !== id || result.runtime !== selected.runtime
          || result.pending_seat_tiers_turn !== null || sessionId() !== null || draft().trim() !== "" || repair() !== null) {
          historyFailed.set(true); return;
        }
        historyMode.set(true); sessionId.set(id); view.set({ state: "ok", view: result });
        historyFailed.set(false); failure.set(null);
      });
    };
    void ports.historyView(id).then(done, () => done(null));
  };

  const send = () => {
    const text = environmentChatOutgoingText(draft());
    const sid = sessionId();
    const rt = runtime();
    const chosen = model();
    if (disposed || inFlight || historyMode() || historyBusy() || text === "" || environmentChatTextTooLongForSend(text)) return;
    if (sid === null && rt === null) return;
    const action = repair();
    inFlight = true;
    batch(() => {
      sending.set(true);
      failure.set(null);
    });
    const body: EnvironmentChatMessagePost = {
      request_id: OperatorHost.randomUuid(),
      ...(sid === null
        ? { runtime: rt as string, ...(chosen === null ? {} : { model: chosen }) }
        : { session_id: sid }),
      text,
      source: action === null ? "typed" : "repair_prefill",
      ...(action === null ? {} : { action_id: action.action_id }),
    };
    const gen = generation;
    const sendAfterRemoval = async () => {
      await persistence.catch(() => undefined);
      const scope = await currentScope(sid, gen);
      if ((ports.draftScope && !scope) || (knownScope && (!scope || !sameDraftScope(scope, knownScope)))) {
        if (!disposed && generation === gen && sessionId() === sid) draftRecoveryMessage.set("unavailable");
        return null;
      }
      if (scope) {
        try {
          if (!await durable.clear(scope)) { draftRecoveryMessage.set("unavailable"); return null; }
        } catch {
          if (!disposed && generation === gen) draftRecoveryMessage.set("unavailable");
          return null; // No provider request was submitted.
        }
        // Storage awaited a real disk operation. Re-read the same current scope
        // immediately before the original explicit send; a host/profile switch
        // during the await never sends against a different identity.
        const checked = await currentScope(sid, gen);
        if (!checked || !sameDraftScope(scope, checked)) { if (generation === gen) draftRecoveryMessage.set("unavailable"); return null; }
      }
      knownScope = null;
      if (disposed || generation !== gen || sessionId() !== sid) return null;
      return ports.send(body);
    };
    void sendAfterRemoval().then(
      (answer) => {
        inFlight = false;
        if (disposed) return;
        batch(() => {
          sending.set(false);
          if (answer === null) return;
          if (answer.state === "ok") {
            ownText = false; generatedDraft = false;
            draft.set("");
            draftNote.set(null);
            repair.set(null);
            sessionId.set(answer.value.session_id);
          } else {
            // The message stays in the input; nothing is sent again by itself.
            failure.set(answer);
          }
        });
        if (answer?.state === "ok") readNow(answer.value.session_id);
      },
      () => {
        inFlight = false;
        if (disposed) return;
        batch(() => {
          sending.set(false);
          failure.set({ state: "unreachable" });
        });
      },
    );
  };

  const abort = () => {
    const sid = sessionId();
    if (disposed || sid === null || aborting() || historyMode()) return;
    aborting.set(true);
    void ports.abort(sid, OperatorHost.randomUuid()).then(
      (answer) => {
        if (disposed) return;
        batch(() => {
          aborting.set(false);
          if (answer.state !== "ok") failure.set(answer);
        });
        readNow(sid);
      },
      () => {
        if (disposed) return;
        batch(() => {
          aborting.set(false);
          failure.set({ state: "unreachable" });
        });
      },
    );
  };

  return {
    runtimes,
    open,
    draft,
    draftNote,
    recoveredDraft, draftRecoveryMessage, inspectDraft,
    restoreDraft: () => useRecoveredDraft(false), copyDraft: () => useRecoveredDraft(true), discardDraft,
    repair,
    runtime,
    model,
    sessionId,
    history, historyBusy, historyFailed, historyMode, refreshHistory, openHistory,
    view,
    sending,
    aborting,
    failure,
    rechecks,
    setOpen: (next) => open.set(next),
    setDraft,
    setRuntime: (next) => {
      if (sessionId() === null && isEnvironmentChatRuntimeId(next)) picked.set(next);
    },
    setModel: (next) => {
      if (sessionId() === null) pickedModel.set(next);
    },
    prefill: (text, next) => {
      batch(() => {
        open.set(true);
        // An explicit Ask agent to fix exits the recorded snapshot into a
        // fresh draft. It never continues the historical session or sends.
        if (historyMode() || historyBusy()) {
          generation += 1;
          stopPolling();
          sessionId.set(null); view.set(null);
          recoveredDraft.set(null); knownScope = null; draftRecoveryMessage.set(null);
          historyMode.set(false); historyBusy.set(false); history.set(null); historyFailed.set(false);
        }
        if (ownText) {
          draftNote.set("kept");
          return;
        }
        generatedDraft = true;
        draft.set(text);
        draftNote.set("prefilled");
        repair.set(next);
        failure.set(null);
      });
    },
    send,
    abort,
    restart: () => {
      if (inFlight) return;
      generation += 1;
      stopPolling();
      batch(() => {
        sessionId.set(null);
        recoveredDraft.set(null); draftRecoveryMessage.set(null); knownScope = null;
        historyMode.set(false); historyBusy.set(false); history.set(null); historyFailed.set(false);
        view.set(null);
        failure.set(null);
      });
    },
    dispose: () => {
      disposed = true;
      generation += 1;
      stopPolling();
    },
  };
}
