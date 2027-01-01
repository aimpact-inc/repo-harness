import { batch, computed, effect, signal, type Accessor } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { getJson } from "../../api/client";
import {
  postDecodedWrite,
  type OperatorApiErrorV1,
  type OperatorWriteFailure,
} from "../../api/write-result";
import {
  decodeAgentsSettings,
  decodeAgentsSettingsResult,
  type AgentRuntimeSettingsEntryV1,
  type AgentsConfigV1,
  type AgentsSettingsChangeV1,
  type AgentsSettingsRequestV1,
  type AgentsSettingsV2,
} from "@rh/core/board/seats-dispatch/agents-settings";

const AGENTS_SETTINGS_PATH = "/api/v1/settings/agents";

export type SettingsReason = "config_invalid" | "settings_invalid" | "unreachable";
type SettingsRead<S> =
  | { readonly state: "ok"; readonly settings: S }
  | { readonly state: "unavailable"; readonly reason: SettingsReason };
type SettingsReader<S> = (signal?: AbortSignal) => Promise<SettingsRead<S>>;

export async function fetchSettings<S>(
  origin: string | null,
  path: string,
  decode: (value: unknown) => S,
  signalAbort?: AbortSignal,
): Promise<SettingsRead<S>> {
  if (!origin) return { state: "unavailable", reason: "unreachable" };
  const answer = await getJson<unknown>(origin, path, undefined, signalAbort);
  if (!answer.ok) {
    return {
      state: "unavailable",
      reason: answer.code === "config_invalid" ? "config_invalid" : "unreachable",
    };
  }
  try {
    return { state: "ok", settings: decode(answer.data) };
  } catch {
    return { state: "unavailable", reason: "settings_invalid" };
  }
}

interface SettingsResult {
  readonly config_revision: string;
  readonly changed_keys: readonly string[];
}

type SettingsWrite =
  | { readonly state: "saved"; readonly result: SettingsResult }
  | OperatorWriteFailure;
export type SettingsWriter<R> = (
  body: R & { readonly request_id: string },
) => Promise<SettingsWrite>;

export async function postSettings<R>(
  path: string,
  decodeResult: (value: unknown) => SettingsResult,
  body: R & { readonly request_id: string },
): Promise<SettingsWrite> {
  const answer = await postDecodedWrite(
    path,
    body as unknown as Record<string, unknown>,
    decodeResult,
    body.request_id,
  );
  return answer.state === "ok" ? { state: "saved", result: answer.value } : answer;
}

export interface AgentsDraft {
  readonly enabled: readonly string[];
  readonly review: readonly string[];
}

function draftOf(config: AgentsConfigV1): AgentsDraft {
  return {
    enabled: config.enabled,
    review: config.uses.review,
  };
}

const toggled = (ids: readonly string[], id: string, on: boolean): readonly string[] =>
  on ? (ids.includes(id) ? ids : [...ids, id].sort()) : ids.filter((item) => item !== id);

export function setEnabled(draft: AgentsDraft, runtime: string, on: boolean): AgentsDraft {
  if (on) return { ...draft, enabled: toggled(draft.enabled, runtime, true) };
  return {
    enabled: toggled(draft.enabled, runtime, false),
    review: toggled(draft.review, runtime, false),
  };
}

export function setReview(draft: AgentsDraft, runtime: string, on: boolean): AgentsDraft {
  return { ...draft, review: toggled(draft.review, runtime, on) };
}

function runtimeState(draft: AgentsDraft, runtime: string): AgentsSettingsChangeV1 {
  return {
    runtime,
    enabled: draft.enabled.includes(runtime),
    uses: draft.review.includes(runtime) ? ["review"] : [],
  };
}

function draftRequest(
  base: AgentsSettingsV2["config"],
  draft: AgentsDraft,
): AgentsSettingsRequestV1 | null {
  const before = draftOf(base);
  const runtimes = [...new Set([...before.enabled, ...draft.enabled])].sort();
  const changes = runtimes
    .map((runtime) => ({ old: runtimeState(before, runtime), next: runtimeState(draft, runtime) }))
    .filter(
      ({ old, next }) =>
        old.enabled !== next.enabled || old.uses.join() !== next.uses.join(),
    )
    .map(({ next }) => next);
  return changes.length === 0 ? null : { expected_revision: base.revision, changes };
}

const RETRY_SAME_REQUEST = new Set(["busy", "audit_unavailable", "body_timeout"]);
const RELOAD_REQUIRED = new Set(["revision_conflict", "reconcile_required"]);

export type SettingsSaveState =
  | { readonly kind: "idle" }
  | { readonly kind: "saving" }
  | { readonly kind: "saved"; readonly changed: number }
  | { readonly kind: "refused"; readonly status: number; readonly error: OperatorApiErrorV1 }
  | { readonly kind: "reload_required" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "unreadable" };

export function saveNeedsReload(save: SettingsSaveState): boolean {
  return (
    save.kind === "unreadable" ||
    save.kind === "reload_required" ||
    (save.kind === "refused" && RELOAD_REQUIRED.has(save.error.code))
  );
}

type SettingsView<S> =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable"; readonly reason: SettingsReason }
  | { readonly kind: "ready"; readonly settings: S };

export interface SettingsForm<S, C, D, R> {
  readonly view: Accessor<SettingsView<S>>;
  readonly base: Accessor<C | null>;
  readonly draft: Accessor<D | null>;
  readonly request: Accessor<R | null>;
  readonly changedElsewhere: Accessor<boolean>;
  readonly save: Accessor<SettingsSaveState>;
  readonly saves: Accessor<number>;
  readonly edit: (change: (draft: D) => D) => void;
  readonly discard: () => void;
  readonly submit: () => void;
  readonly reload: () => void;
}

export type AgentsSettingsForm = SettingsForm<
  AgentsSettingsV2,
  AgentsSettingsV2["config"],
  AgentsDraft,
  AgentsSettingsRequestV1
>;

export interface SettingsSection<S, C extends { readonly revision: string }, D, R> {
  readonly config: (settings: S) => C;
  readonly draftOf: (config: C) => D;
  readonly request: (base: C, draft: D) => R | null;
  readonly sameDraft: (left: D, right: D) => boolean;
  readonly applied: (revision: string, draft: D) => C;
}

export const formLocked = (form: { readonly save: Accessor<SettingsSaveState> }): boolean => {
  const s = form.save();
  return saveNeedsReload(s) || s.kind === "saving";
};

export interface Row {
  readonly id: string;
  readonly entry: AgentRuntimeSettingsEntryV1 | null;
}

export function runtimeRowOf(form: AgentsSettingsForm, id: string): Row | null {
  const v = form.view();
  const d = form.draft();
  if (v.kind !== "ready" || v.settings.runtimes.status === "unavailable" || d === null) {
    return null;
  }
  const entry = v.settings.runtimes.entries.find((item) => item.id === id);
  return entry === undefined ? null : { id, entry };
}

export function createSettingsForm<S, C extends { readonly revision: string }, D, R>(
  section: SettingsSection<S, C, D, R>,
  read: SettingsReader<S>,
  write: SettingsWriter<R>,
  deps: {
    readonly origin: Accessor<string | null>;
    readonly refreshTick: Accessor<number>;
    readonly sharedSaves: Accessor<number>;
    readonly enabled: Accessor<boolean>;
    readonly initialSettings?: S;
  },
): SettingsForm<S, C, D, R> {
  const initialBase = deps.initialSettings ? section.config(deps.initialSettings) : null;
  const view = signal<SettingsView<S>>(
    deps.initialSettings
      ? { kind: "ready", settings: deps.initialSettings }
      : { kind: "loading" },
  );
  const base = signal<C | null>(initialBase);
  const draft = signal<D | null>(initialBase ? section.draftOf(initialBase) : null);
  const save = signal<SettingsSaveState>({ kind: "idle" });
  const saves = signal(0);
  const localReloadTick = signal(0);

  let adoptNextRead = false;
  let readsStarted = 0;
  let staleReadsThrough = 0;
  let pending: { readonly body: string; readonly id: string } | null = null;
  let activeCtrl: AbortController | null = null;

  const runRead = async (sig: AbortSignal) => {
    const started = ++readsStarted;
    const result = await read(sig);
    if (sig.aborted) return;
    if (started <= staleReadsThrough) return;
    if (result.state !== "ok") {
      if (view().kind !== "ready") view.set({ kind: "unavailable", reason: result.reason });
      return;
    }
    const forced = adoptNextRead;
    adoptNextRead = false;
    const latest = section.config(result.settings);
    const curBase = base();
    const curDraft = draft();
    const curSave = save();
    batch(() => {
      view.set({ kind: "ready", settings: result.settings });
      if (forced || curBase === null || curDraft === null) {
        base.set(latest);
        draft.set(section.draftOf(latest));
        if (forced) save.set({ kind: "idle" });
        return;
      }
      const open = !saveNeedsReload(curSave) && curSave.kind !== "saving";
      if (open && section.sameDraft(curDraft, section.draftOf(curBase))) {
        base.set(latest);
        draft.set(section.draftOf(latest));
        return;
      }
      if (open && section.sameDraft(section.draftOf(latest), section.draftOf(curBase))) {
        base.set(latest);
      }
    });
  };

  effect(() => {
    const enabled = deps.enabled();
    const o = deps.origin();
    const _key = `${deps.refreshTick()}:${deps.sharedSaves()}:${localReloadTick()}`;
    if (deps.initialSettings && localReloadTick() === 0) return;
    if (!enabled || !o) return;
    activeCtrl?.abort();
    const ctrl = new AbortController();
    activeCtrl = ctrl;
    void runRead(ctrl.signal);
    return () => ctrl.abort();
  });

  const request = computed(() => {
    const b = base();
    const d = draft();
    return b && d ? section.request(b, d) : null;
  });

  const changedElsewhere = computed(() => {
    const current = view();
    const original = base();
    return current.kind === "ready" && original !== null && request() !== null &&
      save().kind !== "saving" && section.config(current.settings).revision !== original.revision;
  });

  const edit = (change: (draft: D) => D) => {
    const d = draft();
    const s = save();
    if (d === null || saveNeedsReload(s) || s.kind === "saving") return;
    batch(() => {
      draft.set(change(d));
      save.set({ kind: "idle" });
    });
  };

  const discard = () => {
    const b = base();
    if (b === null) return;
    batch(() => {
      draft.set(section.draftOf(b));
      save.set({ kind: "idle" });
    });
  };

  const reload = () => {
    adoptNextRead = true;
    pending = null;
    localReloadTick.update((n) => n + 1);
  };

  const submit = () => {
    const req = request();
    const s = save();
    const d = draft();
    if (req === null || d === null || s.kind === "saving" || saveNeedsReload(s)) return;
    const body = JSON.stringify(req);
    const id = pending?.body === body ? pending.id : OperatorHost.randomUuid();
    pending = { body, id };
    save.set({ kind: "saving" });
    void write({ request_id: id, ...req }).then((outcome) => {
      if (outcome.state === "saved") {
        pending = null;
        staleReadsThrough = readsStarted;
        const appliedBase = section.applied(outcome.result.config_revision, d);
        batch(() => {
          base.set(appliedBase);
          draft.set(section.draftOf(appliedBase));
          save.set({ kind: "saved", changed: outcome.result.changed_keys.length });
          saves.update((n) => n + 1);
        });
        localReloadTick.update((n) => n + 1);
        return;
      }
      if (outcome.state === "refused" && !RETRY_SAME_REQUEST.has(outcome.error.code)) {
        pending = null;
      }
      save.set(
        outcome.state === "refused"
          ? { kind: "refused", status: outcome.status, error: outcome.error }
          : { kind: outcome.state },
      );
    });
  };

  return { view, base, draft, request, changedElsewhere, save, saves, edit, discard, submit, reload };
}

const sameAgentsDraft = (left: AgentsDraft, right: AgentsDraft): boolean =>
  left.enabled.join() === right.enabled.join() &&
  left.review.join() === right.review.join();

const AGENTS_SECTION: SettingsSection<
  AgentsSettingsV2,
  AgentsSettingsV2["config"],
  AgentsDraft,
  AgentsSettingsRequestV1
> = {
  config: (settings) => settings.config,
  draftOf,
  request: draftRequest,
  sameDraft: sameAgentsDraft,
  applied: (revision, draft) => ({
    revision,
    enabled: draft.enabled,
    uses: { review: draft.review },
  }),
};

export function createAgentsSettingsForm(
  origin: Accessor<string | null>,
  refreshTick: Accessor<number>,
  seatsSaves: Accessor<number>,
  enabled: Accessor<boolean>,
  initialSettings?: AgentsSettingsV2,
): AgentsSettingsForm {
  return createSettingsForm(
    AGENTS_SECTION,
    (sig) => fetchSettings(origin(), AGENTS_SETTINGS_PATH, decodeAgentsSettings, sig),
    (body) => postSettings(AGENTS_SETTINGS_PATH, decodeAgentsSettingsResult, body),
    { origin, refreshTick, sharedSaves: seatsSaves, enabled, initialSettings },
  );
}

export type ReportView<R> =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable"; readonly reason: SettingsReason }
  | { readonly kind: "ready"; readonly report: R };

/** One report of the service that the page only reads: the last answer stays in view while a new one is read. */
export interface ReportController<R> {
  readonly view: Accessor<ReportView<R>>;
  readonly reading: Accessor<boolean>;
  readonly refresh: () => void;
}

/** Reads when `triggerKey` gets a new value, and on `refresh`. A null key reads nothing. */
export function createReportController<R>(
  path: string,
  decode: (value: unknown) => R,
  origin: Accessor<string | null>,
  triggerKey: Accessor<string | null>,
  initialReport?: R,
): ReportController<R> {
  const view = signal<ReportView<R>>(
    initialReport ? { kind: "ready", report: initialReport } : { kind: "loading" },
  );
  const reading = signal(false);
  let activeCtrl: AbortController | null = null;

  const refresh = () => {
    const o = origin();
    if (!o || activeCtrl !== null) return;
    const ctrl = new AbortController();
    activeCtrl = ctrl;
    reading.set(true);
    void fetchSettings(o, path, decode, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted) return;
        activeCtrl = null;
        reading.set(false);
        view.set(
          res.state === "ok"
            ? { kind: "ready", report: res.settings }
            : { kind: "unavailable", reason: res.reason },
        );
      })
      .catch(() => {
        if (ctrl.signal.aborted) return;
        activeCtrl = null;
        reading.set(false);
        view.set({ kind: "unavailable", reason: "unreachable" });
      });
  };

  effect(() => {
    const key = triggerKey();
    const o = origin();
    if (initialReport) return;
    if (key !== null && o !== null) {
      refresh();
    }
    return () => {
      activeCtrl?.abort();
      activeCtrl = null;
      reading.set(false);
    };
  });

  return { view, reading, refresh };
}
