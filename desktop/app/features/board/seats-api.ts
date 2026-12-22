import { batch, effect, signal, type Accessor } from "nsh";
import { OperatorHost } from "repo-harness-native";
import { isRecord } from "@rh/core/evidence/is-record";
import { decodeSeatPool } from "@rh/core/board/seats-dispatch/seat-pool";
import {
  decodeSeatOverrideResult,
  decodeSeatOverridesResponse,
  seatOverrideIds,
  type SeatOverrideResultV1,
  type SeatOverrideRevokeRequestV1,
  type SeatOverrideSetRequestV1,
  type SeatOverridesResponseV1,
  type SeatOverridesV1,
} from "@rh/core/board/seats-dispatch/seat-overrides";
import {
  AGY_READONLY_SEAT_TOOLS,
  AGY_WORKER_SEAT_TOOLS,
  COUNCIL_TOOLS,
  DEFAULT_SEATS_CONFIG,
  ROUTING_CLASSES,
  ROUTING_KEYS,
  SEAT_SCAFFOLD_SUB_AGENTS,
  WORKER_TOOLS,
  agyEffortValid,
  agySeatTools,
  allSeatIds,
  decodeSeatsSettings,
  decodeSeatsSettingsResult,
  getSeatConfig,
  isAgyToolsValid,
  isWorkerSeat,
  seatTakesFleet,
  withSeatConfig,
  type CustomWorkerSeatId,
  type OptionalSeatId,
  type RoutingClass,
  type SeatConfigV1,
  type SeatId,
  type SeatModelV1,
  type SeatRoutingV1,
  type SeatRuntime,
  type SeatScaffoldSubAgent,
  type SeatTool,
  type SeatsConfigV1,
  type SeatsSettingsRequestV1,
  type SeatsSettingsV1,
  type WorkerSeatId,
} from "@rh/core/board/seats-settings";
import { agySeatStarter } from "@rh/core/board/recommended-models";
import { postDecodedWrite, type OperatorWriteAnswer } from "../../api/write-result";
import {
  createSettingsForm,
  fetchSettings,
  postSettings,
  type SettingsForm,
  type SettingsReason,
  type SettingsSection,
  type SettingsWriter,
} from "../settings/settings-api";

const SEATS_SETTINGS_PATH = "/api/v1/settings/seats";
const SEAT_OVERRIDES_PATH = "/api/v1/settings/seats/overrides";
const SEAT_OVERRIDES_REVOKE_PATH = "/api/v1/settings/seats/overrides/revoke";

export type SeatsSettingsForm = SettingsForm<
  SeatsSettingsV1,
  SeatsSettingsV1["config"],
  SeatsConfigV1,
  SeatsSettingsRequestV1
>;

export type SeatOverrideWrite = OperatorWriteAnswer<SeatOverrideResultV1>;
export type SeatOverridesView =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable"; readonly reason: SettingsReason }
  | {
      readonly kind: "ready";
      readonly response: SeatOverridesResponseV1;
      readonly refreshFailed: boolean;
    };

export interface SeatOverridesController {
  readonly view: Accessor<SeatOverridesView>;
  readonly saves: Accessor<number>;
  readonly needsReload: Accessor<boolean>;
  readonly authorize: (request: SeatOverrideSetRequestV1) => Promise<SeatOverrideWrite>;
  readonly revoke: (request: SeatOverrideRevokeRequestV1) => Promise<SeatOverrideWrite>;
  readonly reload: () => void;
}

function decodeSeatsSettingsWithPool(value: unknown): SeatsSettingsV1 {
  if (!isRecord(value)) throw new Error("seats_settings_invalid");
  const { model_pool, ...settings } = value;
  const decoded = decodeSeatsSettings(settings);
  if (model_pool === undefined) return decoded;
  if (
    !isRecord(model_pool) ||
    (model_pool.status !== "ready" && model_pool.status !== "stale")
  ) {
    throw new Error("seats_settings_invalid");
  }
  return {
    ...decoded,
    model_pool: { status: model_pool.status, report: decodeSeatPool(model_pool.report) },
  };
}

export function fetchSeatsSettings(
  origin: string | null,
  sig?: AbortSignal,
) {
  return fetchSettings(origin, SEATS_SETTINGS_PATH, decodeSeatsSettingsWithPool, sig);
}

export const postSeatsSettings: SettingsWriter<SeatsSettingsRequestV1> = (body) =>
  postSettings(SEATS_SETTINGS_PATH, decodeSeatsSettingsResult, body);

export function fetchSeatOverrides(
  origin: string | null,
  sig?: AbortSignal,
) {
  return fetchSettings(origin, SEAT_OVERRIDES_PATH, decodeSeatOverridesResponse, sig);
}

export const postSeatOverride = (
  body: SeatOverrideSetRequestV1 & { readonly request_id: string },
): Promise<SeatOverrideWrite> =>
  postDecodedWrite(
    SEAT_OVERRIDES_PATH,
    body as unknown as Record<string, unknown>,
    decodeSeatOverrideResult,
    body.request_id,
  );

export const postSeatOverrideRevoke = (
  body: SeatOverrideRevokeRequestV1 & { readonly request_id: string },
): Promise<SeatOverrideWrite> =>
  postDecodedWrite(
    SEAT_OVERRIDES_REVOKE_PATH,
    body as unknown as Record<string, unknown>,
    decodeSeatOverrideResult,
    body.request_id,
  );

const OVERRIDE_RETRY_SAME_REQUEST = new Set(["busy", "audit_unavailable"]);

function withoutOverride(overrides: SeatOverridesV1, seat: SeatId): SeatOverridesV1 {
  const next: Partial<Record<SeatId, NonNullable<SeatOverridesV1[SeatId]>>> = {};
  for (const id of seatOverrideIds(overrides)) {
    if (id !== seat && overrides[id] !== undefined) next[id] = overrides[id];
  }
  return next;
}

export function createSeatOverridesController(
  origin: Accessor<string | null>,
  refreshTick: Accessor<number>,
  sharedSaves: Accessor<number>,
  enabled: Accessor<boolean>,
  initialOverrides?: SeatOverridesResponseV1,
): SeatOverridesController {
  const view = signal<SeatOverridesView>(
    initialOverrides
      ? { kind: "ready", response: initialOverrides, refreshFailed: false }
      : { kind: "loading" },
  );
  const saves = signal(0);
  const needsReload = signal(false);
  const reloadTick = signal(0);

  let pending: { readonly key: string; readonly id: string } | null = null;
  let readsStarted = 0;
  let staleReadsThrough = 0;
  let activeCtrl: AbortController | null = null;

  const runRead = async (sig: AbortSignal) => {
    const started = ++readsStarted;
    const result = await fetchSeatOverrides(origin(), sig);
    if (sig.aborted) return;
    if (started <= staleReadsThrough) return;
    if (result.state !== "ok") {
      const cur = view();
      view.set(
        cur.kind === "ready"
          ? { ...cur, refreshFailed: true }
          : { kind: "unavailable", reason: result.reason },
      );
      return;
    }
    view.set({ kind: "ready", response: result.settings, refreshFailed: false });
  };

  effect(() => {
    const en = enabled();
    const o = origin();
    const _k = `${refreshTick()}:${sharedSaves()}:${reloadTick()}`;
    if (initialOverrides && reloadTick() === 0) return;
    if (!en || !o) return;
    activeCtrl?.abort();
    const ctrl = new AbortController();
    activeCtrl = ctrl;
    void runRead(ctrl.signal);
    return () => ctrl.abort();
  });

  const runWrite = async (
    key: string,
    send: (requestId: string) => Promise<SeatOverrideWrite>,
    apply: (previous: SeatOverridesV1, value: SeatOverrideResultV1) => SeatOverridesV1,
  ): Promise<SeatOverrideWrite> => {
    const id = pending?.key === key ? pending.id : OperatorHost.randomUuid();
    pending = { key, id };
    const outcome = await send(id);
    if (outcome.state === "ok") {
      pending = null;
      staleReadsThrough = readsStarted;
      const cur = view();
      const prev = cur.kind === "ready" ? cur.response.overrides : {};
      batch(() => {
        view.set({
          kind: "ready",
          response: {
            protocol: 1,
            kind: "operator_seat_overrides",
            config_revision: outcome.value.config_revision,
            overrides: apply(prev, outcome.value),
          },
          refreshFailed: false,
        });
        saves.update((n) => n + 1);
      });
      reloadTick.update((n) => n + 1);
      return outcome;
    }
    if (outcome.state === "reload_required") {
      pending = null;
      needsReload.set(true);
    } else if (
      outcome.state === "refused" &&
      !OVERRIDE_RETRY_SAME_REQUEST.has(outcome.error.code)
    ) {
      pending = null;
    }
    return outcome;
  };

  const authorize = (request: SeatOverrideSetRequestV1) =>
    runWrite(
      `set:${JSON.stringify(request)}`,
      (request_id) => postSeatOverride({ request_id, ...request }),
      (previous, value) => ({
        ...previous,
        [request.seat]: {
          runtime: request.runtime,
          model: request.model,
          effort: request.effort,
          authorized_at: value.authorized_at ?? new Date().toISOString(),
        },
      }),
    );

  const revoke = (request: SeatOverrideRevokeRequestV1) =>
    runWrite(
      `revoke:${JSON.stringify(request)}`,
      (request_id) => postSeatOverrideRevoke({ request_id, ...request }),
      (previous) => withoutOverride(previous, request.seat),
    );

  const reload = () => {
    pending = null;
    reloadTick.update((n) => n + 1);
  };

  return { view, saves, needsReload, authorize, revoke, reload };
}

export function seatsDraftOf(config: SeatsSettingsV1["config"]): SeatsConfigV1 {
  const { revision: _revision, ...seats } = config;
  return seats;
}

const sameSeat = (left: SeatConfigV1 | null, right: SeatConfigV1 | null): boolean =>
  left === null || right === null
    ? left === right
    : left.runtime === right.runtime &&
      left.model === right.model &&
      left.effort === right.effort &&
      left.advisor_model === right.advisor_model &&
      left.tools.join() === right.tools.join() &&
      left.fleet.join() === right.fleet.join();

const changedSectionFields = (base: SeatsConfigV1, draft: SeatsConfigV1): number =>
  ROUTING_KEYS.filter(
    (field) => JSON.stringify(base.routing[field]) !== JSON.stringify(draft.routing[field]),
  ).length +
  SEAT_SCAFFOLD_SUB_AGENTS.filter(
    (role) => base.pi_sub_agent_models?.[role] !== draft.pi_sub_agent_models?.[role],
  ).length;

/** The seats of both sections, so a custom seat that only one side has counts as a change. */
export const seatIdsOf = (left: SeatsConfigV1, right: SeatsConfigV1): readonly SeatId[] => [
  ...new Set([...allSeatIds(left), ...allSeatIds(right)]),
];

export const sameSeats = (left: SeatsConfigV1, right: SeatsConfigV1): boolean =>
  seatIdsOf(left, right).every((id) => sameSeat(getSeatConfig(left, id), getSeatConfig(right, id))) &&
  changedSectionFields(left, right) === 0;

export function seatChanges(base: SeatsConfigV1, draft: SeatsConfigV1): number {
  return seatIdsOf(base, draft).reduce((count, id) => {
    const before = getSeatConfig(base, id);
    const after = getSeatConfig(draft, id);
    return (
      count +
      (before === null || after === null
        ? Number(before !== after)
        : (["runtime", "model", "advisor_model", "effort", "tools", "fleet"] as const).filter(
            (field) => String(before[field]) !== String(after[field]),
          ).length)
    );
  }, changedSectionFields(base, draft));
}

const SEATS_SECTION: SettingsSection<
  SeatsSettingsV1,
  SeatsSettingsV1["config"],
  SeatsConfigV1,
  SeatsSettingsRequestV1
> = {
  config: (settings) => settings.config,
  draftOf: seatsDraftOf,
  request: (base, draft) =>
    sameSeats(seatsDraftOf(base), draft)
      ? null
      : { expected_revision: base.revision, seats: draft },
  sameDraft: sameSeats,
  applied: (revision, draft) => ({ revision, ...draft }),
};

export function createSeatsSettingsForm(
  origin: Accessor<string | null>,
  refreshTick: Accessor<number>,
  agentsSaves: Accessor<number>,
  enabled: Accessor<boolean>,
  initialSettings?: SeatsSettingsV1,
): SeatsSettingsForm {
  return createSettingsForm(
    SEATS_SECTION,
    (sig) => fetchSeatsSettings(origin(), sig),
    postSeatsSettings,
    { origin, refreshTick, sharedSaves: agentsSaves, enabled, initialSettings },
  );
}

const toggled = <T extends string>(items: readonly T[], item: T, on: boolean): readonly T[] =>
  on ? (items.includes(item) ? items : [...items, item].sort()) : items.filter((v) => v !== item);

const patch = (
  draft: SeatsConfigV1,
  seat: SeatId,
  change: Partial<SeatConfigV1>,
): SeatsConfigV1 => withSeatConfig(draft, seat, { ...getSeatConfig(draft, seat)!, ...change });

export function setSeatRuntime(
  draft: SeatsConfigV1,
  seat: SeatId,
  runtime: SeatRuntime,
  ranges: SeatsSettingsV1["ranges"],
): SeatsConfigV1 {
  const range = ranges.runtimes.find((entry) => entry.id === runtime)!;
  const current = getSeatConfig(draft, seat)!;
  if (current.runtime === runtime) return draft;
  if (runtime === "agy") {
    return patch(draft, seat, {
      ...agySeatStarter(seat),
      advisor_model: null,
      effort: null,
      fleet: [],
      tools: agySeatTools(seat),
    });
  }
  const model = ranges.seats[seat]!.models.some(
    (entry) => entry.runtime === runtime && entry.model === current.model,
  )
    ? current.model
    : seat === "council"
      ? (ranges.seats.council.models.find((entry) => entry.runtime === runtime)?.model ?? null)
      : null;
  return patch(draft, seat, {
    runtime,
    model,
    advisor_model: runtime === "claude" ? current.advisor_model : null,
    effort: range.effort ? current.effort : null,
    fleet: range.fleet
      ? current.fleet.filter((role) => ranges.seats[seat]!.fleet.includes(role))
      : [],
    tools: runtime === "codex" ? toggled(current.tools, "shell", true) : current.tools,
  });
}

export function agyEffortMenu(
  model: string | null,
  agyModels: SeatsSettingsV1["ranges"]["agy_models"],
): readonly string[] | null {
  if (agyModels === null || model === null) return null;
  const listed = agyModels.find((entry) => entry.id === model);
  if (listed === undefined) return [];
  return listed.efforts === null
    ? null
    : listed.efforts.filter((effort) => agyEffortValid(model, effort));
}

export function setSeatModel(
  draft: SeatsConfigV1,
  seat: SeatId,
  model: string | null,
  agyModels: SeatsSettingsV1["ranges"]["agy_models"],
  recommendedEffort?: string,
): SeatsConfigV1 {
  if (recommendedEffort !== undefined) return patch(draft, seat, { model, effort: recommendedEffort });
  const current = getSeatConfig(draft, seat)!;
  if (current.runtime !== "agy" || current.effort === null || current.model === model) {
    return patch(draft, seat, { model });
  }
  return patch(draft, seat, {
    model,
    effort: agyEffortMenu(model, agyModels)?.includes(current.effort) ? current.effort : null,
  });
}

export const setSeatAdvisorModel = (
  draft: SeatsConfigV1,
  seat: SeatId,
  advisor_model: string | null,
): SeatsConfigV1 => patch(draft, seat, { advisor_model });

export const setSeatEffort = (
  draft: SeatsConfigV1,
  seat: SeatId,
  effort: string | null,
): SeatsConfigV1 => patch(draft, seat, { effort });

export const setSeatTool = (
  draft: SeatsConfigV1,
  seat: SeatId,
  tool: SeatTool,
  on: boolean,
): SeatsConfigV1 => patch(draft, seat, { tools: toggled(getSeatConfig(draft, seat)!.tools, tool, on) });

export function agyToolLocked(
  seat: SeatId,
  tools: readonly SeatTool[],
  tool: SeatTool,
): boolean {
  if (isWorkerSeat(seat) && tool === "edit" && tools.includes("edit")) return true;
  return !isAgyToolsValid(seat, toggled(tools, tool, !tools.includes(tool)));
}

export const setSeatRole = (
  draft: SeatsConfigV1,
  seat: SeatId,
  role: string,
  on: boolean,
): SeatsConfigV1 => patch(draft, seat, { fleet: toggled(getSeatConfig(draft, seat)!.fleet, role, on) });

export function setPiSubAgentModel(
  draft: SeatsConfigV1,
  role: SeatScaffoldSubAgent,
  model: string,
): SeatsConfigV1 {
  const { pi_sub_agent_models, ...seats } = draft;
  const models = { ...pi_sub_agent_models };
  if (model === "") delete models[role];
  else models[role] = model;
  return Object.keys(models).length === 0 ? seats : { ...seats, pi_sub_agent_models: models };
}

export const GATEKEEPER_FALLBACK_STARTER: SeatConfigV1 = DEFAULT_SEATS_CONFIG["gatekeeper-light"];

export function councilStarter(ranges: SeatsSettingsV1["ranges"]): SeatConfigV1 | null {
  const recommended = ranges.seats.council.models.find((entry) =>
    ranges.runtimes.some((runtime) => runtime.id === entry.runtime && runtime.enabled),
  );
  if (recommended === undefined) return null;
  return {
    ...recommended,
    advisor_model: null,
    effort: null,
    tools: recommended.runtime === "agy" ? AGY_READONLY_SEAT_TOOLS : COUNCIL_TOOLS,
    fleet: seatTakesFleet(recommended) ? ["explorer"] : [],
  };
}

/** The shipped route when its host is enabled, else the first recommended route of an enabled host. */
export function workerDeepStarter(ranges: SeatsSettingsV1["ranges"]): SeatConfigV1 | null {
  const enabled = (id: SeatRuntime) =>
    ranges.runtimes.some((runtime) => runtime.id === id && runtime.enabled);
  const shipped = DEFAULT_SEATS_CONFIG["worker-deep"];
  if (shipped !== null && enabled(shipped.runtime)) return shipped;
  const recommended = ranges.seats["worker-deep"].models.find((entry) => enabled(entry.runtime));
  if (recommended === undefined) return null;
  return {
    runtime: recommended.runtime,
    model: recommended.model,
    advisor_model: null,
    effort: recommended.effort ?? null,
    tools: recommended.runtime === "agy" ? AGY_WORKER_SEAT_TOOLS : WORKER_TOOLS,
    fleet: seatTakesFleet(recommended) ? ["explorer"] : [],
  };
}

/** Turn an optional or custom seat on or off. A seat that is off leaves each route. */
export function setOptionalSeat(
  draft: SeatsConfigV1,
  id: OptionalSeatId | CustomWorkerSeatId,
  seat: SeatConfigV1 | null,
): SeatsConfigV1 {
  if (seat !== null) return withSeatConfig(draft, id, seat);
  const routes = Object.fromEntries(
    ROUTING_CLASSES.map((task) => [task, draft.routing[task].filter((route) => route !== id)]),
  );
  return { ...withSeatConfig(draft, id, null), routing: { ...draft.routing, ...routes } };
}

export const setRoute = (
  draft: SeatsConfigV1,
  task: RoutingClass,
  seats: readonly WorkerSeatId[],
): SeatsConfigV1 => ({
  ...draft,
  routing: { ...draft.routing, [task]: seats },
});

type RoutingValueField =
  | "claude_saving_below_remaining"
  | "claude_hyper_at_or_above_remaining"
  | "exhausted_at_or_above_used"
  | "codex_credit_mode"
  | "codex_credit_floor";

export const setRoutingValue = <Field extends RoutingValueField>(
  draft: SeatsConfigV1,
  field: Field,
  value: SeatRoutingV1[Field],
): SeatsConfigV1 => ({
  ...draft,
  routing: { ...draft.routing, [field]: value },
});

export const setExplorer = (
  draft: SeatsConfigV1,
  change: Partial<SeatModelV1>,
): SeatsConfigV1 => ({
  ...draft,
  routing: {
    ...draft.routing,
    low_quota_explorer: { ...draft.routing.low_quota_explorer, ...change },
  },
});
