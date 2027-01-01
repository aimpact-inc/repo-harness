// Public contracts for the seat settings (G33): the `seats` section of
// `~/.repo-harness/config.json` and GET/POST /api/v1/settings/seats. The
// decoders check shape, seat invariants and the shared Claude advisor model range.
// The configuration effect checks the other model, effort and fleet ranges;
// the GET body carries them as `ranges`, and the browser renders only that.
import { DEFAULT_EXHAUSTED_AT_OR_ABOVE_USED, EXHAUSTED_AT_OR_ABOVE_USED_RANGE } from './seats-dispatch/quota';
import type { SeatPoolCacheV1 } from './seats-dispatch/seat-pool';
import { isRecord } from '../evidence/is-record';
import { PI_GOOGLE_AI_ULTRA_MODELS, PI_GOOGLE_AI_ULTRA_PREFIX } from './google-ai-ultra-models';
import { modelFamily } from '../review/model-family';
import { EFFORT_LEVELS, AGY_HELIUM_XHIGH_MODEL, ASTRA_MODEL, GLM_FLASH_MODEL, MAGPIE_DEEPSEEK_FLASH_MODEL, PI_ASTRA_MODEL, PI_CODEX_MODEL_PREFIX, isRetiredSeatModel, splitAgyModel } from './seat-model-ids';
import {
  isRetiredGeminiPiModel,
  isRetiredGeminiPiProvider,
  migrateStoredSeats,
  isRetiredFleetRole,
  isHistoricalControlSeat,
  requireCurrentRoute,
  RETIRED_SECTION_KEYS,
  SeatsConfigMigrationBlockedError,
  SeatsConfigMigrationRequiredError,
} from './seats-dispatch/seats-settings-migration';
import { workerSeatId } from './worker-seat-id';

/** The three difficulty tiers of the work, and the specialty list for UI work. */
export const ROUTING_CLASSES = ['deep', 'normal', 'fast', 'frontend'] as const;
export type RoutingClass = typeof ROUTING_CLASSES[number];
/** The seats with a fixed role. A worker seat has a derived id instead; see `workerSeatId`. */
export const ROLE_SEAT_IDS = ['orchestrator', 'council', 'gatekeeper', 'gatekeeper-fallback', 'gatekeeper-light', 'reviewer'] as const;
export type RoleSeatId = typeof ROLE_SEAT_IDS[number];
/** Only these roles participate in current configuration, routing and operator settings. */
export const CURRENT_ROLE_SEAT_IDS = ['gatekeeper', 'gatekeeper-fallback', 'gatekeeper-light', 'reviewer'] as const;
export type CurrentRoleSeatId = typeof CURRENT_ROLE_SEAT_IDS[number];
export const isCurrentRoleSeatId = (id: string): id is CurrentRoleSeatId => (CURRENT_ROLE_SEAT_IDS as readonly string[]).includes(id);

export const WORKER_SEAT_ID = /^worker-[a-z0-9][a-z0-9-]{0,87}$/u;
export type WorkerSeatId = `worker-${string}`;
export type SeatId = RoleSeatId | WorkerSeatId;
export type CurrentSeatId = CurrentRoleSeatId | WorkerSeatId;
export const isCurrentSeatId = (id: string): id is CurrentSeatId => isCurrentRoleSeatId(id) || isWorkerSeat(id);
/** Retired role IDs remain readable in historical configuration, but cannot launch. The fallback launches as gatekeeper. */
export const LAUNCH_ROLE_SEAT_IDS = ['gatekeeper','gatekeeper-light','reviewer'] as const;
export type LaunchSeatId = typeof LAUNCH_ROLE_SEAT_IDS[number] | WorkerSeatId;
export const ORCHESTRATOR_SEAT_RETIRED_MESSAGE = 'The orchestrator seat is retired and cannot be launched. Use the project PM Bot instead; for existing projects with historical orchestrator state, run rh operator pm cutover.';
export const COUNCIL_SEAT_RETIRED_MESSAGE = 'The council seat is retired and cannot be launched. Use the configured project PM to coordinate independent judgment.';
/** The seats that may be null in the section. */
export type OptionalSeatId = 'gatekeeper-fallback' | 'council';
export const isRoleSeatId = (id: string): id is RoleSeatId => (ROLE_SEAT_IDS as readonly string[]).includes(id);
export const isWorkerSeat = (id: string): id is WorkerSeatId => WORKER_SEAT_ID.test(id);
export const isSeatId = (id: string): id is SeatId => isRoleSeatId(id) || isWorkerSeat(id);
export const isLaunchSeatId = (id: string): id is LaunchSeatId => isWorkerSeat(id) || (LAUNCH_ROLE_SEAT_IDS as readonly string[]).includes(id);
export const isCouncilSeat = (id: string): id is 'council' => id === 'council';
export const isOptionalSeat = (id: string): id is OptionalSeatId => id === 'gatekeeper-fallback' || isCouncilSeat(id);
export const isReviewSeat = (id: string): id is 'gatekeeper' | 'gatekeeper-fallback' | 'gatekeeper-light' | 'reviewer' =>
  id === 'gatekeeper' || id === 'gatekeeper-fallback' || id === 'gatekeeper-light' || id === 'reviewer';

/** The runtimes that run in a Herdr pane. */
export const SEAT_RUNTIMES = ['claude', 'codex', 'pi', 'agy'] as const;
export type SeatRuntime = typeof SEAT_RUNTIMES[number];

export const seatHostId = (runtime: SeatRuntime): string => runtime === 'agy' ? 'antigravity' : runtime;

/** The Claude runtime model range and the labels used by fleet role profiles. */
export const MODEL_FAMILY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  fable: 'Fable',
});

/** Tool groups. `read` is always on. */
export const SEAT_TOOLS = ['read', 'edit', 'shell', 'net', 'tasks', 'schedule', 'mcp', 'gh'] as const;
export type SeatTool = typeof SEAT_TOOLS[number];
export const AGY_READONLY_SEAT_TOOLS = ['net', 'read', 'shell'] as const satisfies readonly SeatTool[];
export const AGY_WORKER_SEAT_TOOLS = ['edit', 'gh', 'net', 'read', 'shell'] as const satisfies readonly SeatTool[];
const AGY_WORKER_REQUIRED_TOOLS = ['edit', 'net', 'read', 'shell'] as const satisfies readonly SeatTool[];
const ORCHESTRATOR_TOOLS = Object.freeze(['gh', 'mcp', 'net', 'read', 'shell', 'tasks'] as const satisfies readonly SeatTool[]);

export function agySeatTools(id: SeatId): readonly SeatTool[] {
  if (id === 'orchestrator') return ORCHESTRATOR_TOOLS;
  return isWorkerSeat(id) ? AGY_WORKER_SEAT_TOOLS : AGY_READONLY_SEAT_TOOLS;
}

export function isAgyToolsValid(id: SeatId, tools: readonly SeatTool[]): boolean {
  if (id === 'orchestrator') {
    return tools.length === ORCHESTRATOR_TOOLS.length && ORCHESTRATOR_TOOLS.every(tool => tools.includes(tool));
  }
  const isReadonly = tools.length === AGY_READONLY_SEAT_TOOLS.length
    && AGY_READONLY_SEAT_TOOLS.every(tool => tools.includes(tool));
  if (isWorkerSeat(id)) {
    return isReadonly || (AGY_WORKER_REQUIRED_TOOLS.every(tool => tools.includes(tool))
      && tools.every(tool => (AGY_WORKER_SEAT_TOOLS as readonly SeatTool[]).includes(tool)));
  }
  return isReadonly;
}

export function agyEffortValid(model: string, effort: string | null): boolean {
  if (effort === null) return true;
  const embedded = splitAgyModel(model).effort;
  return EFFORT_LEVELS.includes(effort) && (embedded === null || effort === embedded);
}

const TOKEN = /^[a-z0-9][a-z0-9.-]{0,63}$/u;
const ROLE = /^[a-z][a-z0-9-]{0,63}$/u;
const REVISION = /^(?:absent|sha256:[0-9a-f]{64})$/u;

export const WORKER_HARNESSES = ['lean', 'guided'] as const;
export type WorkerHarness = typeof WORKER_HARNESSES[number];
export const isWorkerHarness = (value: unknown): value is WorkerHarness => WORKER_HARNESSES.some(item => item === value);

/** One seat. A null `model` or `effort` means the host default. */
export interface SeatConfigV1 {
  readonly runtime: SeatRuntime;
  readonly model: string | null;
  /** Optional Claude advisor tool model. Other runtimes require null. */
  readonly advisor_model: string | null;
  readonly effort: string | null;
  readonly tools: readonly SeatTool[];
  readonly fleet: readonly string[];
  /** Only workers can set this. An unset value stays absent until the owner chooses one. */
  readonly harness?: WorkerHarness;
}

const SEAT_FIELDS = ['runtime', 'model', 'advisor_model', 'effort', 'tools', 'fleet', 'harness'] as const;
export const changedSeatFields = (before: SeatConfigV1, after: SeatConfigV1): readonly (keyof SeatConfigV1)[] =>
  SEAT_FIELDS.filter(field => JSON.stringify(before[field]) !== JSON.stringify(after[field]));

export const workerHarness = (seat: SeatConfigV1): WorkerHarness => seat.harness ?? 'guided';

export function withWorkerHarness(seat: SeatConfigV1, harness: WorkerHarness | null): SeatConfigV1 {
  const { harness: _previous, ...rest } = seat;
  return harness === null ? rest : { ...rest, harness };
}

export const isPiCodexSeat = (seat: { readonly runtime: SeatRuntime; readonly model: string | null }): boolean =>
  seat.runtime === 'pi' && seat.model?.startsWith(PI_CODEX_MODEL_PREFIX) === true;

/** Fleet access depends on the seat's role range, independent of the model that the runtime runs. */
export const seatTakesFleet = (seat: { readonly runtime: SeatRuntime }): boolean => seat.runtime !== 'agy';

export interface SeatModelV1 {
  readonly model: string | null;
  readonly effort: string | null;
}

/** The owner's choice of the seats that run on credits while the ChatGPT account is exhausted (#2630): none, the review seats, or every ChatGPT seat. */
export const CODEX_CREDIT_MODES = ['off', 'review', 'all'] as const;
export type CodexCreditMode = typeof CODEX_CREDIT_MODES[number];

/** One worker seat of a route list. `1` is the first priority, and equal priorities are allowed. */
export interface RouteEntryV1 {
  readonly seat: WorkerSeatId;
  readonly priority: number;
}

export type SeatRoutingV1 = { readonly [task in RoutingClass]: readonly RouteEntryV1[] } & {
  readonly claude_saving_below_remaining: number;
  /** Claude hyper mode (#2633): weekly remaining at or above this percent. Saving wins below its own threshold. */
  readonly claude_hyper_at_or_above_remaining: number;
  /**
   * A window at or above this percent used is `exhausted` (#2909). The default is the reading's own
   * `DEFAULT_EXHAUSTED_AT_OR_ABOVE_USED`, so the quota classifier and the section keep one value. A
   * provider-reported limit is exhausted at any value.
   */
  readonly exhausted_at_or_above_used: number;
  readonly codex_credit_mode: CodexCreditMode;
  /** Below this credit balance the credit mode acts as `off`. */
  readonly codex_credit_floor: number;
  readonly low_quota_explorer: SeatModelV1;
  /**
   * The owner's list of Pi model prefixes that routing does not pick (#2769), such as `magpie/zcode` for an API key
   * that has no budget left. The quota reader sees only the subscription windows, not this spend.
   */
  readonly unavailable_pi_providers: readonly string[];
};
export const ROUTING_KEYS = [...ROUTING_CLASSES, 'claude_saving_below_remaining', 'claude_hyper_at_or_above_remaining',
  'exhausted_at_or_above_used', 'codex_credit_mode', 'codex_credit_floor', 'low_quota_explorer', 'unavailable_pi_providers'] as const satisfies readonly (keyof SeatRoutingV1)[];
export type SeatsConfigV1 = { readonly [seat in Exclude<RoleSeatId, OptionalSeatId>]: SeatConfigV1 } & {
  readonly [seat in OptionalSeatId]: SeatConfigV1 | null;
} & {
  /** Every worker seat, keyed by `workerSeatId`. The setup writes them, and the product ships none. */
  readonly workers: Readonly<Record<string, SeatConfigV1>>;
  readonly routing: SeatRoutingV1;
  /** Pi role model overrides. An omitted role uses its recommended model. */
  readonly pi_sub_agent_models?: PiSubAgentModels;
};

export type CurrentSeatsConfigV1 = Omit<SeatsConfigV1, 'orchestrator' | 'council'>;

/** The only current settings projection. Historical values stay on disk until explicit cutover. */
export function currentSeatsConfig(seats: SeatsConfigV1): CurrentSeatsConfigV1 {
  const { orchestrator: _orchestrator, council: _council, ...current } = seats;
  return current;
}

export function workerSeatIds(seats: Pick<SeatsConfigV1, 'workers'>): readonly WorkerSeatId[] {
  return (Object.keys(seats.workers) as WorkerSeatId[]).sort();
}

export function allSeatIds(seats: Pick<SeatsConfigV1, 'workers'>): readonly CurrentSeatId[] {
  return [...CURRENT_ROLE_SEAT_IDS, ...workerSeatIds(seats)];
}

export function getSeatConfig<Id extends Exclude<CurrentRoleSeatId, OptionalSeatId>>(seats: CurrentSeatsConfigV1, id: Id): SeatConfigV1;
export function getSeatConfig(seats: CurrentSeatsConfigV1, id: CurrentSeatId): SeatConfigV1 | null;
export function getSeatConfig<Id extends Exclude<RoleSeatId, OptionalSeatId>>(seats: SeatsConfigV1, id: Id): SeatConfigV1;
export function getSeatConfig(seats: SeatsConfigV1, id: SeatId): SeatConfigV1 | null;
export function getSeatConfig(seats: CurrentSeatsConfigV1 | SeatsConfigV1, id: SeatId): SeatConfigV1 | null {
  if (isCurrentRoleSeatId(id)) return seats[id];
  if (isRoleSeatId(id)) return (seats as Partial<SeatsConfigV1>)[id] ?? null;
  return Object.hasOwn(seats.workers, id) ? seats.workers[id]! : null;
}

/** The same section with this seat. A null worker seat leaves the map. */
export function withSeatConfig<S extends CurrentSeatsConfigV1>(seats: S, id: CurrentSeatId, seat: SeatConfigV1 | null): S;
export function withSeatConfig(seats: SeatsConfigV1, id: SeatId, seat: SeatConfigV1 | null): SeatsConfigV1;
export function withSeatConfig(seats: CurrentSeatsConfigV1 | SeatsConfigV1, id: SeatId, seat: SeatConfigV1 | null): CurrentSeatsConfigV1 {
  if (isRoleSeatId(id)) return { ...seats, [id]: seat };
  const { [id]: _previous, ...others } = seats.workers;
  return { ...seats, workers: seat === null ? others : { ...others, [id]: seat } };
}

/** The lists that name the worker seat. */
export function routesOfSeat(routing: SeatRoutingV1, id: string): readonly RoutingClass[] {
  return ROUTING_CLASSES.filter(task => routing[task].some(entry => entry.seat === id));
}

export function seatConfigField(id: SeatId, field?: string): string {
  const base = isRoleSeatId(id) ? `seats.${id}` : `seats.workers.${id}`;
  return field === undefined ? base : `${base}.${field}`;
}

export const SEAT_SCAFFOLD_SUB_AGENTS = Object.freeze(['deep-reasoner', 'explorer'] as const);
export type SeatScaffoldSubAgent = typeof SEAT_SCAFFOLD_SUB_AGENTS[number];
export type PiSubAgentModels = Readonly<Partial<Record<SeatScaffoldSubAgent, string>>>;

export const PI_SUB_AGENT_DEFAULTS = Object.freeze({
  'deep-reasoner': Object.freeze({ model: PI_ASTRA_MODEL, thinking: 'high' }),
  // The Google AI Ultra sandbox passes only the Z.ai key to a sub-agent, so a Magpie model cannot be this default.
  explorer: Object.freeze({ model: GLM_FLASH_MODEL, thinking: 'high' }),
}) satisfies Readonly<Record<SeatScaffoldSubAgent, { model: string; thinking: string }>>;

export function piSubAgentModel(role: SeatScaffoldSubAgent, overrides?: PiSubAgentModels): string {
  return overrides?.[role] ?? PI_SUB_AGENT_DEFAULTS[role].model;
}

export function isSeatScaffoldSubAgent(role: string): role is SeatScaffoldSubAgent {
  return SEAT_SCAFFOLD_SUB_AGENTS.some(available => available === role);
}

const EXPLORER_ONLY_FLEET = Object.freeze(['explorer'] as const satisfies readonly SeatScaffoldSubAgent[]);
const EMPTY_FLEET = Object.freeze([] as const satisfies readonly SeatScaffoldSubAgent[]);

export const ALLOWED_SEAT_FLEET_ROLES: Readonly<Record<RoleSeatId, readonly SeatScaffoldSubAgent[]>> = Object.freeze({
  orchestrator: EXPLORER_ONLY_FLEET,
  council: EXPLORER_ONLY_FLEET,
  gatekeeper: EMPTY_FLEET,
  'gatekeeper-fallback': EMPTY_FLEET,
  'gatekeeper-light': EMPTY_FLEET,
  reviewer: EMPTY_FLEET,
});

export const WORKER_FLEET: readonly SeatScaffoldSubAgent[] = EXPLORER_ONLY_FLEET;

export function allowedSeatFleetRoles(id: SeatId): readonly SeatScaffoldSubAgent[] {
  return isRoleSeatId(id) ? ALLOWED_SEAT_FLEET_ROLES[id] : WORKER_FLEET;
}

export const WORKER_TOOLS: readonly SeatTool[] = Object.freeze(['edit', 'gh', 'net', 'read', 'shell'] as const);

/**
 * A worker seat on this route with the tools and sub-agents that a worker gets at setup. A Google AI Ultra seat gets no
 * sub-agent: that needs an inherited Z.ai key, and without the key the seat could not start.
 */
export function newWorkerSeat(route: Pick<SeatConfigV1, 'runtime' | 'model' | 'effort'>): SeatConfigV1 {
  const alone = route.runtime === 'agy' || route.model?.startsWith(PI_GOOGLE_AI_ULTRA_PREFIX) === true;
  return Object.freeze({ runtime: route.runtime, model: route.model, advisor_model: null, effort: route.effort,
    tools: route.runtime === 'agy' ? AGY_WORKER_SEAT_TOOLS : WORKER_TOOLS, fleet: alone ? EMPTY_FLEET : WORKER_FLEET });
}

export const REVIEW_TOOLS: readonly SeatTool[] = Object.freeze(['net', 'read', 'shell'] as const);
const GATEKEEPER_LIGHT_DEFAULT = Object.freeze({
  runtime: 'pi', model: MAGPIE_DEEPSEEK_FLASH_MODEL, advisor_model: null, effort: 'high', tools: REVIEW_TOOLS, fleet: EMPTY_FLEET,
} as const satisfies SeatConfigV1);

/** The light seat is only used when selected for a launch. The shipped choice does not reserve a host. */
export function seatRequiresEnabledHost(id: SeatId, seat: SeatConfigV1): boolean {
  const starter = GATEKEEPER_LIGHT_DEFAULT;
  return id !== 'gatekeeper-light' || seat.runtime !== starter.runtime || seat.model !== starter.model
    || seat.effort !== starter.effort || seat.advisor_model !== null || seat.fleet.length !== 0
    || seat.tools.length !== starter.tools.length || !starter.tools.every(tool => seat.tools.includes(tool));
}

export const COUNCIL_TOOLS: readonly SeatTool[] = Object.freeze(['net', 'read', 'shell'] as const);

const COUNCIL_MODEL_ENTRIES = Object.freeze([
  Object.freeze({ runtime: 'claude' as const, model: 'fable' }),
  Object.freeze({ runtime: 'pi' as const, model: PI_GOOGLE_AI_ULTRA_MODELS.carbon }),
  Object.freeze({ runtime: 'agy' as const, model: 'gemini-4-carbon-high' }),
  Object.freeze({ runtime: 'pi' as const, model: PI_ASTRA_MODEL }),
  Object.freeze({ runtime: 'codex' as const, model: ASTRA_MODEL }),
]);

export const isCouncilModelEntry = (runtime: SeatRuntime, model: string | null): boolean =>
  model !== null && COUNCIL_MODEL_ENTRIES.some(entry => entry.runtime === runtime && entry.model === model);

/** The limits of a section that the setup has not filled: the product prefers no model, so the lists are empty. */
const UNFILLED_ROUTING: SeatRoutingV1 = Object.freeze({
  claude_saving_below_remaining: 20,
  claude_hyper_at_or_above_remaining: 50,
  exhausted_at_or_above_used: DEFAULT_EXHAUSTED_AT_OR_ABOVE_USED,
  codex_credit_mode: 'off',
  codex_credit_floor: 0,
  deep: Object.freeze([]),
  normal: Object.freeze([]),
  fast: Object.freeze([]),
  frontend: Object.freeze([]),
  low_quota_explorer: Object.freeze({ model: 'haiku', effort: 'high' }),
  unavailable_pi_providers: Object.freeze([]),
});

/**
 * Native-first default route candidates per role seat (#3970, #4031).
 * Runtime default resolution selects the first candidate supported by the detected host probes and
 * fails closed when none is detected; Claude and Antigravity models never fall back to Magpie.
 */
export const DEFAULT_SEAT_CANDIDATES: Readonly<Record<RoleSeatId, readonly SeatConfigV1[]>> = Object.freeze({
  orchestrator: Object.freeze([
    Object.freeze({ runtime: 'claude', model: 'opus', advisor_model: null, effort: 'high', tools: ORCHESTRATOR_TOOLS, fleet: EXPLORER_ONLY_FLEET }),
    Object.freeze({ runtime: 'pi', model: PI_GOOGLE_AI_ULTRA_MODELS.neon, advisor_model: null, effort: 'high', tools: ORCHESTRATOR_TOOLS, fleet: EXPLORER_ONLY_FLEET }),
  ]),
  council: Object.freeze([]),
  gatekeeper: Object.freeze([
    Object.freeze({ runtime: 'codex', model: ASTRA_MODEL, advisor_model: null, effort: 'high', tools: REVIEW_TOOLS, fleet: EMPTY_FLEET }),
    Object.freeze({ runtime: 'pi', model: PI_ASTRA_MODEL, advisor_model: null, effort: 'high', tools: REVIEW_TOOLS, fleet: EMPTY_FLEET }),
  ]),
  'gatekeeper-fallback': Object.freeze([]),
  'gatekeeper-light': Object.freeze([
    GATEKEEPER_LIGHT_DEFAULT,
    Object.freeze({ runtime: 'agy', model: AGY_HELIUM_XHIGH_MODEL, advisor_model: null, effort: null, tools: AGY_READONLY_SEAT_TOOLS, fleet: EMPTY_FLEET }),
    Object.freeze({ runtime: 'pi', model: PI_GOOGLE_AI_ULTRA_MODELS.helium, advisor_model: null, effort: 'xhigh', tools: REVIEW_TOOLS, fleet: EMPTY_FLEET }),
    Object.freeze({ runtime: 'pi', model: GLM_FLASH_MODEL, advisor_model: null, effort: null, tools: REVIEW_TOOLS, fleet: EMPTY_FLEET }),
  ]),
  reviewer: Object.freeze([
    Object.freeze({ runtime: 'claude', model: 'opus', advisor_model: null, effort: 'high', tools: REVIEW_TOOLS, fleet: EMPTY_FLEET }),
  ]),
});

/** `native` takes the first candidate of each seat. `magpie` prefers the Magpie candidate of a seat that has one. */
export function defaultSeatsConfig(preset: 'native' | 'magpie' = 'native'): SeatsConfigV1 {
  const starter = (candidates: readonly SeatConfigV1[]): SeatConfigV1 | null =>
    (preset === 'magpie' ? candidates.find(candidate => candidate.model?.startsWith('magpie/')) : undefined) ?? candidates[0] ?? null;
  // SAFETY: only the optional seats have an empty candidate list, so each required seat gets a starter.
  const roles = Object.fromEntries(ROLE_SEAT_IDS.map(id => [id, starter(DEFAULT_SEAT_CANDIDATES[id])])) as Pick<SeatsConfigV1, RoleSeatId>;
  return Object.freeze({ ...roles, workers: Object.freeze({}), routing: UNFILLED_ROUTING });
}

/**
 * The static Native-First seat preset (#3970). Runtime callers resolve absent `seats` sections
 * from detected hosts via `resolveDefaultSeats` (#4031).
 */
export const DEFAULT_SEATS_CONFIG: SeatsConfigV1 = defaultSeatsConfig('native');

/** The routing keys that came after the first stored sections (#2630, #2633, #2769, #3366): `rh update` adds each with its default. */
export const INTRODUCED_ROUTING_DEFAULTS = Object.freeze({
  codex_credit_mode: DEFAULT_SEATS_CONFIG.routing.codex_credit_mode,
  codex_credit_floor: DEFAULT_SEATS_CONFIG.routing.codex_credit_floor,
  claude_hyper_at_or_above_remaining: DEFAULT_SEATS_CONFIG.routing.claude_hyper_at_or_above_remaining,
  exhausted_at_or_above_used: DEFAULT_SEATS_CONFIG.routing.exhausted_at_or_above_used,
  unavailable_pi_providers: DEFAULT_SEATS_CONFIG.routing.unavailable_pi_providers,
}) satisfies Partial<SeatRoutingV1>;

/** One pane runtime as the seat form may offer it. */
export interface SeatRuntimeRangeV1 {
  readonly id: SeatRuntime;
  /** In `agents.enabled`. A seat can be saved only on an enabled runtime. */
  readonly enabled: boolean;
  readonly effort: boolean;
  readonly fleet: boolean;
}

export interface SeatRoleV1 {
  readonly name: string;
  readonly writable: boolean;
}

/** One recommended model and any effort to apply when selected. */
export interface SeatModelEntryV1 {
  readonly runtime: SeatRuntime;
  readonly model: string;
  readonly effort?: string;
}

/** What one seat may select: the fleet roles and the tool groups. `models` only recommends (#3252); the model id is the user's. */
export interface SeatRangeV1 {
  readonly models: readonly SeatModelEntryV1[];
  readonly fleet: readonly string[];
  readonly tools: readonly SeatTool[];
}

/** One model of the native agy catalog and its effort menu: the catalog that launch checks. A null menu: agy could not report it. */
export interface AgyCatalogModel {
  readonly id: string;
  readonly efforts: readonly string[] | null;
}

export interface SeatsRangesV1 {
  readonly runtimes: readonly SeatRuntimeRangeV1[];
  readonly efforts: readonly string[];
  /** The agy catalog with each model's effort menu, or null when Antigravity is off or its catalog cannot be read. */
  readonly agy_models: readonly AgyCatalogModel[] | null;
  readonly roles: readonly SeatRoleV1[];
  readonly seats: { readonly [seat in CurrentRoleSeatId]: SeatRangeV1 };
  /** The range of each worker seat. */
  readonly worker: SeatRangeV1;
}

/** GET /api/v1/settings/seats. An absent section reads as the defaults. `revision` is the revision of the whole file. */
export interface SeatsSettingsV1 {
  readonly protocol: 1;
  readonly kind: 'operator_seats_settings';
  readonly config: CurrentSeatsConfigV1 & { readonly revision: string };
  /** The section an absent `seats` key reads as; the form shows it as the recommendation. */
  readonly defaults: CurrentSeatsConfigV1;
  readonly ranges: SeatsRangesV1;
  readonly model_pool?: SeatPoolCacheV1;
}

/** POST /api/v1/settings/seats without `request_id`. `seats` replaces the whole section. */
export interface SeatsSettingsRequestV1 {
  readonly expected_revision: string;
  readonly seats: CurrentSeatsConfigV1;
}

/** POST success. `changed_keys` names the seat fields whose value changed, such as `seats.worker.fleet`. */
export interface SeatsSettingsResultV1 {
  readonly config_revision: string;
  readonly changed_keys: readonly string[];
}

/** A decoder refusal. `field` names the seat field, never its value, so a report cannot carry a secret (#3244). */
export class SeatsDecodeError extends Error {
  constructor(readonly code: string, readonly field: string | null) {
    super(field === null ? code : `${code}: ${field}`);
  }
}

type AgySeatErrorCode = 'seat_model_invalid' | 'seat_effort_invalid' | 'seat_tool_not_allowed' | 'seat_fleet_not_allowed';

export class AgySeatSettingsError extends SeatsDecodeError {
  readonly section: 'seats' | 'seat_overrides';
  constructor(
    override readonly code: AgySeatErrorCode,
    id: SeatId,
    field: string,
    section: 'seats' | 'seat_overrides' = 'seats',
  ) {
    super(code, section === 'seat_overrides' ? `seat_overrides.${id}.${field}` : seatConfigField(id, field));
    this.section = section;
  }
}

function checkAgySeat(id: SeatId, seat: SeatConfigV1): void {
  if (!seatModelShapeValid('agy', seat.model)) throw new AgySeatSettingsError('seat_model_invalid', id, 'model');
  if (isCouncilSeat(id) && !isCouncilModelEntry('agy', seat.model)) throw new AgySeatSettingsError('seat_model_invalid', id, 'model');
  if (!agyEffortValid(seat.model, seat.effort)) throw new AgySeatSettingsError('seat_effort_invalid', id, 'effort');
  if (seat.advisor_model !== null) throw new AgySeatSettingsError('seat_model_invalid', id, 'advisor_model');
  if (seat.fleet.length !== 0) throw new AgySeatSettingsError('seat_fleet_not_allowed', id, 'fleet');
  if (!isAgyToolsValid(id, seat.tools)) {
    throw new AgySeatSettingsError('seat_tool_not_allowed', id, 'tools');
  }
}

function invalid(code: string, field: string | null = null): never {
  throw new SeatsDecodeError(code, field);
}

/** The one message for an invalid stored seats section; it names the refused seat field when the decoder knows it. */
export function seatsConfigInvalidMessage(error: unknown): string {
  const field = error instanceof SeatsDecodeError ? error.field : null;
  return `The seats section of the repo-harness configuration is not valid${field === null ? '' : ` at ${field}`}.`;
}

function object(value: unknown, keys: readonly string[], code: string, required = keys): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(code);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!keys.includes(key)) invalid(code);
  for (const key of required) if (!(key in record)) invalid(code);
  return record;
}

function text(value: unknown, code: string): string {
  return typeof value === 'string' ? value : invalid(code);
}

function nullableToken(value: unknown, code: string): string | null {
  return value === null ? null : (typeof value === 'string' && TOKEN.test(value) ? value : invalid(code));
}

/** A strictly ascending list, so the config bytes, and so the revision, stay stable. */
function ascending<T extends string>(value: unknown, accept: (item: unknown) => item is T, code: string): readonly T[] {
  if (!Array.isArray(value)) invalid(code);
  const items = value.map(item => (accept(item) ? item : invalid(code)));
  if (items.some((item, index) => index > 0 && items[index - 1]! >= item)) invalid(code);
  return items;
}

const isTool = (value: unknown): value is SeatTool => SEAT_TOOLS.includes(value as SeatTool);
const isRole = (value: unknown): value is string => typeof value === 'string' && ROLE.test(value);
const PI_PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}(?:\/[a-z0-9][a-z0-9._-]{0,63})*$/u;
const isPiProvider = (value: unknown): value is string => typeof value === 'string' && PI_PROVIDER.test(value);

/**
 * Why a Pi seat may start a provider that the owner lists as unavailable, or null (#2769). A listed prefix matches the
 * seat model at a `/` boundary. While the list is non-empty, a Pi seat without a model is unavailable too: Pi then picks
 * its own host default provider, and routing does not read Pi settings as a second authority for that provider.
 */
export function unavailablePiSeat(seat: { readonly runtime: SeatRuntime; readonly model: string | null }, routing: Pick<SeatRoutingV1, 'unavailable_pi_providers'>): string | null {
  if (seat.runtime !== 'pi' || routing.unavailable_pi_providers.length === 0) return null;
  const model = seat.model;
  if (model === null) return 'pi default provider unknown: give the seat an explicit model or empty seats.routing.unavailable_pi_providers';
  const provider = routing.unavailable_pi_providers.find(prefix => model.startsWith(`${prefix}/`));
  return provider === undefined ? null : `pi provider ${provider} unavailable`;
}

const FORBIDDEN_PI_PROVIDER_TOKENS = ['anthropic', 'claude', 'google', 'gemini', 'agy', 'antigravity'] as const;

/**
 * Native-route rule (#3970): Claude and Google/Antigravity models never run through Magpie or
 * another third-party Pi provider. Pi's own `google-ai-ultra/<model>` stays allowed.
 */
function isAllowedPiModel(model: string): boolean {
  if (model.startsWith(PI_GOOGLE_AI_ULTRA_PREFIX)) {
    const rest = model.slice(PI_GOOGLE_AI_ULTRA_PREFIX.length);
    return rest.length > 0 && !rest.includes('/');
  }
  const family = modelFamily(model);
  if (family === 'anthropic' || family === 'google') return false;
  const prefixSegments = model.slice(0, model.lastIndexOf('/')).toLowerCase().split('/');
  return !prefixSegments.some(segment => FORBIDDEN_PI_PROVIDER_TOKENS.some(token => segment.includes(token)));
}

/**
 * The one model rule of a seat (#3250, #3970): the id has the shape that its launcher can pass. A Pi id is `<provider>/<model>`
 * and refuses Claude/Google models through Magpie or other third-party providers (allowing Pi's own `google-ai-ultra/*`);
 * any other id is a lowercase token. The recommended lists in the ranges do not limit it; a wrong id fails at launch.
 */
export function seatModelShapeValid(runtime: SeatRuntime, model: unknown, forEditing = false): model is string {
  return typeof model === 'string' && (runtime === 'pi'
    ? /^[^/]+\/.+$/u.test(model) && !isRetiredGeminiPiModel(model) && (forEditing || isAllowedPiModel(model))
    : TOKEN.test(model));
}

function decodeSeat(id: SeatId, value: unknown, code: string, fromSettingsRequest: boolean, forEditing = false): SeatConfigV1 {
  const at = (name: string | null): never => invalid(code, seatConfigField(id, name ?? undefined));
  // A helper refusal carries no field, so each call names the field it decodes.
  const field = <T>(name: string | null, decode: () => T): T => { try { return decode(); } catch { return at(name); } };
  const record = field(null, () => object(value, SEAT_FIELDS, code, ['runtime', 'model', 'effort', 'tools', 'fleet']));
  const harness = !Object.hasOwn(record, 'harness') ? undefined
    : isWorkerSeat(id) && isWorkerHarness(record.harness) ? record.harness : at('harness');
  if (!SEAT_RUNTIMES.includes(record.runtime as SeatRuntime)) at('runtime');
  const runtime = record.runtime as SeatRuntime;
  const advisor = record.advisor_model === undefined ? null : field('advisor_model', () => nullableToken(record.advisor_model, code));
  if (advisor !== null && runtime !== 'agy' && (runtime !== 'claude' || !Object.hasOwn(MODEL_FAMILY_LABELS, advisor))) at('advisor_model');
  const tools = field('tools', () => ascending(record.tools, isTool, code));
  if (runtime !== 'agy' && !tools.includes('read')) at('tools');
  const fleet = field('fleet', () => ascending(record.fleet, isRole, code));
  if (runtime !== 'agy' && isReviewSeat(id) && tools.some(tool => !REVIEW_TOOLS.includes(tool))) at('tools');
  if (runtime !== 'agy' && isCouncilSeat(id) && tools.some(tool => !COUNCIL_TOOLS.includes(tool))) at('tools');
  const model = record.model === null ? null
    : seatModelShapeValid(runtime, record.model, forEditing) ? record.model
      : runtime === 'agy' ? null : at('model');
  if (runtime !== 'agy') {
    if (isCouncilSeat(id) && !isCouncilModelEntry(runtime, model)) at('model');
    if (id === 'orchestrator' && (model === ASTRA_MODEL || model === PI_ASTRA_MODEL)) at('model');
  }
  // Let the Settings save return its typed fleet refusal when the request contains a retired role.
  const retiredFleetRequest = fromSettingsRequest && fleet.some(role => isRetiredFleetRole(id, role));
  if (fleet.length > 0 && !retiredFleetRequest && isReviewSeat(id)) at('fleet');
  if (runtime !== 'agy' && !fromSettingsRequest && fleet.some(role => !(allowedSeatFleetRoles(id) as readonly string[]).includes(role))) at('fleet');
  const seat: SeatConfigV1 = {
    runtime,
    model,
    advisor_model: advisor,
    effort: field('effort', () => nullableToken(record.effort, code)),
    tools,
    fleet,
    ...(harness === undefined ? {} : { harness }),
  };
  if (seat.runtime === 'agy') checkAgySeat(id, seat);
  return seat;
}

const REQUIRED_SECTION_KEYS = [...ROLE_SEAT_IDS, 'workers', 'routing'];
const SECTION_KEYS = [...REQUIRED_SECTION_KEYS, 'pi_sub_agent_models'];
const CURRENT_REQUIRED_SECTION_KEYS = [...CURRENT_ROLE_SEAT_IDS, 'workers', 'routing'];
const CURRENT_SECTION_KEYS = [...CURRENT_REQUIRED_SECTION_KEYS, 'pi_sub_agent_models'];

function decodePiSubAgentModels(value: unknown, code: string, forEditing: boolean): PiSubAgentModels {
  const record = object(value, SEAT_SCAFFOLD_SUB_AGENTS, code, []);
  const models: Partial<Record<SeatScaffoldSubAgent, string>> = {};
  for (const role of SEAT_SCAFFOLD_SUB_AGENTS) {
    if (!Object.hasOwn(record, role)) continue;
    const model = record[role];
    if (!seatModelShapeValid('pi', model, forEditing)) invalid(code, `seats.pi_sub_agent_models.${role}`);
    models[role] = model;
  }
  return models;
}

function decodeModel(value: unknown, code: string): SeatModelV1 {
  const record = object(value, ['model', 'effort'], code);
  return { model: nullableToken(record.model, code), effort: nullableToken(record.effort, code) };
}

/** The id must be the one that the seat gives, so that a name never disagrees with its model. */
function decodeWorkers(value: unknown, code: string, fromSettingsRequest: boolean, forEditing: boolean): Readonly<Record<string, SeatConfigV1>> {
  if (!isRecord(value)) invalid(code, 'seats.workers');
  const workers: Record<string, SeatConfigV1> = {};
  for (const id of Object.keys(value).sort()) {
    // Never echo an untrusted invalid key into `field` (I1).
    if (!isWorkerSeat(id)) invalid(code, 'seats.workers');
    const seat = decodeSeat(id, value[id], code, fromSettingsRequest, forEditing);
    if (workerSeatId(seat) !== id) invalid(code, seatConfigField(id));
    workers[id] = seat;
  }
  return workers;
}

function decodeRoute(value: unknown, workers: Readonly<Record<string, SeatConfigV1>>, code: string, field: string): readonly RouteEntryV1[] {
  if (!Array.isArray(value)) invalid(code, field);
  const entries = value.map((item): RouteEntryV1 => {
    const entry = isRecord(item) && Object.keys(item).sort().join() === 'priority,seat' ? item : invalid(code, field);
    if (typeof entry.seat !== 'string' || !Object.hasOwn(workers, entry.seat) || !Number.isInteger(entry.priority) || (entry.priority as number) < 1) invalid(code, field);
    return { seat: entry.seat as WorkerSeatId, priority: entry.priority as number };
  });
  if (new Set(entries.map(entry => entry.seat)).size !== entries.length) invalid(code, field);
  return entries;
}

function decodeRouting(value: unknown, code: string, workers: Readonly<Record<string, SeatConfigV1>>): SeatRoutingV1 {
  const record = object(value, ROUTING_KEYS, code);
  const percent = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : invalid(code);
  // The exhaustion line has its own range (#2909); see EXHAUSTED_AT_OR_ABOVE_USED_RANGE.
  const exhaustedAtOrAboveUsed = typeof record.exhausted_at_or_above_used === 'number' && Number.isFinite(record.exhausted_at_or_above_used)
    && record.exhausted_at_or_above_used >= EXHAUSTED_AT_OR_ABOVE_USED_RANGE.min
    && record.exhausted_at_or_above_used <= EXHAUSTED_AT_OR_ABOVE_USED_RANGE.max ? record.exhausted_at_or_above_used : invalid(code);
  const routes = Object.fromEntries(ROUTING_CLASSES.map(task => [task, decodeRoute(record[task], workers, code, `seats.routing.${task}`)])) as Pick<SeatRoutingV1, RoutingClass>;
  return { ...routes, claude_saving_below_remaining: percent(record.claude_saving_below_remaining),
    claude_hyper_at_or_above_remaining: percent(record.claude_hyper_at_or_above_remaining),
    exhausted_at_or_above_used: exhaustedAtOrAboveUsed,
    codex_credit_mode: CODEX_CREDIT_MODES.includes(record.codex_credit_mode as CodexCreditMode) ? record.codex_credit_mode as CodexCreditMode : invalid(code),
    codex_credit_floor: typeof record.codex_credit_floor === 'number' && Number.isFinite(record.codex_credit_floor) && record.codex_credit_floor >= 0
      ? record.codex_credit_floor : invalid(code),
    low_quota_explorer: decodeModel(record.low_quota_explorer, code),
    unavailable_pi_providers: ascending(record.unavailable_pi_providers, (value): value is string => isPiProvider(value) && !isRetiredGeminiPiProvider(value), code) };
}

function decodeCurrentSeatsRecord(record: Record<string, unknown>, code: string, fromSettingsRequest = false, forEditing = false): CurrentSeatsConfigV1 {
  const roles = Object.fromEntries(CURRENT_ROLE_SEAT_IDS.map(id => [id, isOptionalSeat(id) && record[id] === null ? null
    : decodeSeat(id, record[id], code, fromSettingsRequest, forEditing)])) as Pick<CurrentSeatsConfigV1, CurrentRoleSeatId>;
  const workers = decodeWorkers(record.workers, code, fromSettingsRequest, forEditing);
  const routing = decodeRouting(record.routing, code, workers);
  if (!fromSettingsRequest && routing.low_quota_explorer.model === null) invalid(code);
  const piModels = 'pi_sub_agent_models' in record ? decodePiSubAgentModels(record.pi_sub_agent_models, code, forEditing) : undefined;
  return { ...roles, workers, routing, ...(piModels === undefined || Object.keys(piModels).length === 0 ? {} : { pi_sub_agent_models: piModels }) };
}

/** Read the active configuration independently of retired control values. Their raw records are
 * preserved by settings and update until the Owner/PM explicitly archives them. */
function decodeSeatsRecord(record: Record<string, unknown>, code: string, forEditing = false): SeatsConfigV1 {
  const active = Object.fromEntries(Object.entries(record).filter(([id]) => !isHistoricalControlSeat(id)));
  // Historical typed readers can still inspect a valid stored seat. Invalid historical records
  // remain available verbatim in the underlying config, never as a selectable route.
  const retiredSeat = (id: 'orchestrator' | 'council') => {
    if (record[id] === undefined || record[id] === null) return DEFAULT_SEATS_CONFIG[id];
    try { return decodeSeat(id, record[id], code, false, forEditing); }
    catch { return DEFAULT_SEATS_CONFIG[id]; }
  };
  return { ...decodeCurrentSeatsRecord(object(active, CURRENT_SECTION_KEYS, code, CURRENT_REQUIRED_SECTION_KEYS), code, false, forEditing),
    orchestrator: retiredSeat('orchestrator') ?? DEFAULT_SEATS_CONFIG.orchestrator, council: retiredSeat('council') };
}

/** Find a retired model in a section submitted for save. */
export function retiredSeatModelField(seats: SeatsConfigV1): string | null {
  const id = allSeatIds(seats).find(seat => isRetiredSeatModel(getSeatConfig(seats, seat)?.model));
  if (id !== undefined) return seatConfigField(id, 'model');
  if (isRetiredSeatModel(seats.routing.low_quota_explorer.model)) return 'seats.routing.low_quota_explorer.model';
  const role = SEAT_SCAFFOLD_SUB_AGENTS.find(name => isRetiredSeatModel(seats.pi_sub_agent_models?.[name]));
  return role === undefined ? null : `seats.pi_sub_agent_models.${role}`;
}

/** The stored section defaults when absent. Only config editing may display blocked Pi routes. */
export function decodeSeatsConfig(value: unknown, forEditing = false): SeatsConfigV1 {
  if (value === undefined) return DEFAULT_SEATS_CONFIG;
  const code = 'seats_config_invalid';
  const stored = object(value, [...SECTION_KEYS, ...RETIRED_SECTION_KEYS], code, []);
  let section: Record<string, unknown>;
  try {
    ({ section } = migrateStoredSeats(stored, {}, DEFAULT_SEATS_CONFIG, requireCurrentRoute));
  } catch (error) {
    if (error instanceof SeatsConfigMigrationBlockedError) throw new SeatsConfigMigrationRequiredError();
    if (error instanceof Error && error.message.startsWith(`${code}: `)) invalid(code, error.message.slice(code.length + 2));
    throw error;
  }
  const seats = decodeSeatsRecord(section, code, forEditing);
  if (section !== stored) throw new SeatsConfigMigrationRequiredError();
  return seats;
}

function decodeAgyModels(value: unknown, code: string): readonly AgyCatalogModel[] {
  if (!Array.isArray(value)) invalid(code);
  return value.map((item) => {
    const entry = object(item, ['id', 'efforts'], code);
    if (!seatModelShapeValid('agy', entry.id) || (entry.efforts !== null && !Array.isArray(entry.efforts))) invalid(code);
    return { id: entry.id, efforts: entry.efforts === null ? null : entry.efforts.map(effort => (seatModelShapeValid('agy', effort) ? effort : invalid(code))) };
  });
}

function decodeRanges(value: unknown, code: string): SeatsRangesV1 {
  const record = object(value, ['runtimes', 'efforts', 'agy_models', 'roles', 'seats', 'worker'], code);
  if (!Array.isArray(record.runtimes) || !Array.isArray(record.efforts) || !Array.isArray(record.roles)) invalid(code);
  const runtimes = record.runtimes.map((entry) => {
    const runtime = object(entry, ['id', 'enabled', 'effort', 'fleet'], code);
    if (!SEAT_RUNTIMES.includes(runtime.id as SeatRuntime)) invalid(code);
    if (typeof runtime.enabled !== 'boolean' || typeof runtime.effort !== 'boolean' || typeof runtime.fleet !== 'boolean') invalid(code);
    return { id: runtime.id as SeatRuntime, enabled: runtime.enabled, effort: runtime.effort, fleet: runtime.fleet };
  });
  if (runtimes.map(runtime => runtime.id).join() !== SEAT_RUNTIMES.join()) invalid(code);
  const roles = record.roles.map((entry) => {
    const role = object(entry, ['name', 'writable'], code);
    if (!isRole(role.name) || typeof role.writable !== 'boolean') invalid(code);
    return { name: role.name, writable: role.writable };
  });
  const seats = object(record.seats, CURRENT_ROLE_SEAT_IDS, code);
  const seat = (value: unknown): SeatRangeV1 => {
    const range = object(value, ['models', 'fleet', 'tools'], code);
    if (!Array.isArray(range.models) || !Array.isArray(range.fleet) || !Array.isArray(range.tools)) invalid(code);
    const models = range.models.map((item) => {
      const entry = object(item, ['runtime', 'model', 'effort'], code, ['runtime', 'model']);
      const runtime = entry.runtime as SeatRuntime;
      if (!SEAT_RUNTIMES.includes(runtime)) invalid(code);
      const model = text(entry.model, code);
      return entry.effort === undefined ? { runtime, model } : { runtime, model, effort: text(entry.effort, code) };
    });
    return { models, fleet: range.fleet.map(name => (isRole(name) ? name : invalid(code))), tools: range.tools.map(tool => (isTool(tool) ? tool : invalid(code))) };
  };
  return {
    runtimes,
    efforts: record.efforts.map(effort => text(effort, code)),
    agy_models: record.agy_models === null ? null : decodeAgyModels(record.agy_models, code),
    roles,
    seats: Object.fromEntries(CURRENT_ROLE_SEAT_IDS.map(id => [id, seat(seats[id])])) as SeatsRangesV1['seats'],
    worker: seat(record.worker),
  };
}

export function decodeSeatsSettings(value: unknown): SeatsSettingsV1 {
  const code = 'seats_settings_invalid';
  const record = object(value, ['protocol', 'kind', 'config', 'defaults', 'ranges'], code);
  if (record.protocol !== 1 || record.kind !== 'operator_seats_settings') invalid(code);
  const config = object(record.config, ['revision', ...CURRENT_SECTION_KEYS], code, ['revision', ...CURRENT_REQUIRED_SECTION_KEYS]);
  const revision = text(config.revision, code);
  if (!REVISION.test(revision)) invalid(code);
  const { revision: _revision, ...section } = config;
  return {
    protocol: 1, kind: 'operator_seats_settings', config: { revision, ...decodeCurrentSeatsRecord(section, code, false, true) },
    defaults: decodeCurrentSeatsRecord(object(record.defaults, CURRENT_SECTION_KEYS, code, CURRENT_REQUIRED_SECTION_KEYS), code), ranges: decodeRanges(record.ranges, code),
  };
}

/** The closed POST body without `request_id`. */
export function decodeSeatsSettingsRequest(fields: Readonly<Record<string, unknown>>): SeatsSettingsRequestV1 {
  const code = 'seats_settings_request_invalid';
  const record = object(fields, ['expected_revision', 'seats'], code);
  const expected = text(record.expected_revision, code);
  if (!REVISION.test(expected)) invalid(code);
  // The save checks fleet access and the explorer model so it can return structured 422 errors.
  return { expected_revision: expected, seats: decodeCurrentSeatsRecord(object(record.seats, CURRENT_SECTION_KEYS, code, CURRENT_REQUIRED_SECTION_KEYS), code, true) };
}

export function decodeSeatsSettingsResult(value: unknown): SeatsSettingsResultV1 {
  const code = 'seats_settings_result_invalid';
  const record = object(value, ['config_revision', 'changed_keys'], code);
  const revision = text(record.config_revision, code);
  if (!REVISION.test(revision) || !Array.isArray(record.changed_keys)) invalid(code);
  return { config_revision: revision, changed_keys: record.changed_keys.map(key => text(key, code)) };
}
