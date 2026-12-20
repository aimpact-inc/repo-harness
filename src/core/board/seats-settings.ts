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
import {
  isRetiredAdvisorTool,
  isRetiredGeminiPiModel,
  isRetiredGeminiPiProvider,
  mapLegacyAgySeatModels,
  migrateAdvisorTools,
  requireCurrentAgyRoute,
  RETIRED_AGY_PI_PROVIDER,
  SeatsConfigMigrationRequiredError,
  stripRetiredAdvisorTools,
  type ReplaceLegacyAgyRoute,
  type ReplaceRetiredAdvisorTools,
} from './seats-dispatch/seats-settings-migration';

export const WORKER_SEAT_IDS = ['worker', 'worker-deep', 'worker-opus', 'worker-neon', 'worker-neon-deep', 'worker-light'] as const;
export type BuiltinWorkerSeatId = typeof WORKER_SEAT_IDS[number];
export const CUSTOM_WORKER_SEAT_ID = /^worker-[a-z0-9][a-z0-9-]{0,30}$/u;
export type CustomWorkerSeatId = `worker-${string}`;
export type WorkerSeatId = BuiltinWorkerSeatId | CustomWorkerSeatId;
export const FRONTEND_SEAT_IDS = ['worker-opus', 'worker-neon'] as const;
export const ROUTING_CLASSES = ['important_deep', 'important_fast', 'simple_deep', 'simple_fast', 'frontend'] as const;
export type RoutingClass = typeof ROUTING_CLASSES[number];
export const SEAT_IDS = ['orchestrator', 'advisor', 'council', ...WORKER_SEAT_IDS, 'gatekeeper', 'gatekeeper-fallback', 'gatekeeper-light', 'reviewer'] as const;
export type BuiltinSeatId = typeof SEAT_IDS[number];
export type SeatId = BuiltinSeatId | CustomWorkerSeatId;
/** The gatekeeper-fallback seat launches only as the effective gatekeeper (#2253), under the gatekeeper label and brief. */
export type LaunchSeatId = Exclude<SeatId, 'gatekeeper-fallback'>;
export const LAUNCH_SEAT_IDS = SEAT_IDS.filter((id): id is Exclude<BuiltinSeatId, 'gatekeeper-fallback'> => id !== 'gatekeeper-fallback');
/** The seats that may be null in the section. */
export type OptionalSeatId = 'worker-deep' | 'worker-neon-deep' | 'worker-light' | 'gatekeeper-fallback' | 'council';
export const isBuiltinSeatId = (id: string): id is BuiltinSeatId => (SEAT_IDS as readonly string[]).includes(id);
export const isBuiltinWorkerSeatId = (id: string): id is BuiltinWorkerSeatId => (WORKER_SEAT_IDS as readonly string[]).includes(id);
export const isCustomWorkerSeatId = (id: string): id is CustomWorkerSeatId => CUSTOM_WORKER_SEAT_ID.test(id) && !isBuiltinSeatId(id);
export const isSeatId = (id: string): id is SeatId => isBuiltinSeatId(id) || isCustomWorkerSeatId(id);
export const isLaunchSeatId = (id: string): id is LaunchSeatId => id !== 'gatekeeper-fallback' && isSeatId(id);
export const isCouncilSeat = (id: string): id is 'council' => id === 'council';
export const isOptionalSeat = (id: string): id is OptionalSeatId =>
  id === 'worker-deep' || id === 'worker-neon-deep' || id === 'worker-light' || id === 'gatekeeper-fallback' || isCouncilSeat(id);
export const isReviewSeat = (id: string): id is 'gatekeeper' | 'gatekeeper-fallback' | 'gatekeeper-light' | 'reviewer' =>
  id === 'gatekeeper' || id === 'gatekeeper-fallback' || id === 'gatekeeper-light' || id === 'reviewer';
export const isWorkerSeat = (seat: string): seat is WorkerSeatId => isBuiltinWorkerSeatId(seat) || isCustomWorkerSeatId(seat);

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
/** Starter and preset tools for an Antigravity advisor; `gh` stays on for board protocol posts. */
export const AGY_ADVISOR_SEAT_TOOLS = ['edit', 'gh', 'mcp', 'net', 'read', 'shell'] as const satisfies readonly SeatTool[];
/** Allowed tools for an Antigravity advisor; `schedule` and `tasks` stay out. */
export const AGY_ADVISOR_ALLOWED_SEAT_TOOLS = ['edit', 'gh', 'mcp', 'net', 'read', 'shell'] as const satisfies readonly SeatTool[];
export const AGY_WORKER_SEAT_TOOLS = ['edit', 'gh', 'net', 'read', 'shell'] as const satisfies readonly SeatTool[];
const AGY_WORKER_REQUIRED_TOOLS = ['edit', 'net', 'read', 'shell'] as const satisfies readonly SeatTool[];
const ORCHESTRATOR_TOOLS = Object.freeze(['gh', 'mcp', 'net', 'read', 'shell', 'tasks'] as const satisfies readonly SeatTool[]);

export function agySeatTools(id: SeatId, _currentTools: readonly SeatTool[] = []): readonly SeatTool[] {
  if (id === 'orchestrator') return ORCHESTRATOR_TOOLS;
  if (id === 'advisor') return AGY_ADVISOR_SEAT_TOOLS;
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
  if (id === 'advisor') {
    return AGY_READONLY_SEAT_TOOLS.every(tool => tools.includes(tool))
      && tools.every(tool => (AGY_ADVISOR_ALLOWED_SEAT_TOOLS as readonly SeatTool[]).includes(tool));
  }
  return isReadonly;
}

const AGY_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export function agyEffortValid(model: string, effort: string | null): boolean {
  if (effort === null) return true;
  const embedded = model.slice(model.lastIndexOf('-') + 1);
  return AGY_EFFORT_LEVELS.includes(effort)
    && (!model.includes('-') || !AGY_EFFORT_LEVELS.includes(embedded) || effort === embedded);
}

const TOKEN = /^[a-z0-9][a-z0-9.-]{0,63}$/u;
const ROLE = /^[a-z][a-z0-9-]{0,63}$/u;
const REVISION = /^(?:absent|sha256:[0-9a-f]{64})$/u;

/** One seat. A null `model` or `effort` means the host default. */
export interface SeatConfigV1 {
  readonly runtime: SeatRuntime;
  readonly model: string | null;
  /** Optional Claude advisor tool model. Other runtimes require null. */
  readonly advisor_model: string | null;
  readonly effort: string | null;
  readonly tools: readonly SeatTool[];
  readonly fleet: readonly string[];
}

/** A Pi seat on this model prefix runs a Codex-range GPT model through magpie: it draws on the same ChatGPT account as a Codex seat. */
export const PI_CODEX_MODEL_PREFIX = 'magpie/codex/';
export const ASTRA_MODEL = 'gpt-6.3-astra';
export const PI_ASTRA_MODEL = `${PI_CODEX_MODEL_PREFIX}${ASTRA_MODEL}`;

const RETIRED_CODEX_MODEL = 'gpt-6.1-terra';
/** Saved and historical IDs retain their original routes. */
export const RETIRED_SEAT_MODELS = [
  { runtime: 'codex', model: RETIRED_CODEX_MODEL },
  { runtime: 'pi', model: `${PI_CODEX_MODEL_PREFIX}${RETIRED_CODEX_MODEL}` },
] as const satisfies readonly SeatModelEntryV1[];

export function isRetiredSeatModel(model: string | null | undefined): boolean {
  return RETIRED_SEAT_MODELS.some(entry => entry.model === model);
}

export const isPiCodexSeat = (seat: { readonly runtime: SeatRuntime; readonly model: string | null }): boolean =>
  seat.runtime === 'pi' && seat.model?.startsWith(PI_CODEX_MODEL_PREFIX) === true;

/** The shipped native Opus route for default seats, pool entries and the forced Claude control seats. The alias follows the Claude CLI. */
export const NATIVE_OPUS = Object.freeze({ model: 'opus', effort: 'xhigh' } as const);

export const AGY_OPUS_HIGH_MODEL = 'claude-opus-5-5-high';
const AGY_NEON_MODEL = 'gemini-4-neon';
export const AGY_NEON_XHIGH_MODEL = `${AGY_NEON_MODEL}-xhigh`;
export const AGY_HELIUM_XHIGH_MODEL = 'gemini-helium-xhigh';
export const PI_NEON_MODEL = PI_GOOGLE_AI_ULTRA_MODELS.neon;

export const isNeonSeat = (seat: Pick<SeatConfigV1, 'runtime' | 'model'>): boolean =>
  (seat.runtime === 'pi' && seat.model === PI_NEON_MODEL)
  || (seat.runtime === 'agy' && seat.model?.startsWith(AGY_NEON_MODEL) === true);

export const isClaudeOrNeonSeat = (seat: Pick<SeatConfigV1, 'runtime' | 'model'>): boolean =>
  seat.runtime === 'claude' || isNeonSeat(seat);

export function frontendSeatModelFamily(seat: Pick<SeatConfigV1, 'runtime' | 'model'>): 'claude' | 'neon' | 'agy opus' | null {
  if (seat.runtime === 'claude') return 'claude';
  if (isNeonSeat(seat)) return 'neon';
  return seat.runtime === 'agy' && seat.model === AGY_OPUS_HIGH_MODEL ? 'agy opus' : null;
}

export const isDeepRoutingClass = (task: RoutingClass): boolean =>
  task === 'important_deep' || task === 'simple_deep';

/** Tier-S model and effort eligibility for automatic pool substitutions on `*_deep` routes (#4181). */
export function isDeepSeatModelEligible(seat: Pick<SeatConfigV1, 'runtime' | 'model' | 'effort'>): boolean {
  if (seat.runtime === 'claude') {
    return (seat.model === 'opus' || seat.model?.startsWith('claude-opus-') === true)
      && (seat.effort === null || seat.effort === 'high' || seat.effort === 'xhigh');
  }
  if (seat.runtime === 'agy') {
    if (seat.model === AGY_OPUS_HIGH_MODEL) return seat.effort === null || seat.effort === 'high' || seat.effort === 'xhigh';
    if (seat.model === AGY_NEON_XHIGH_MODEL) return seat.effort === null || seat.effort === 'xhigh';
    return seat.model === AGY_NEON_MODEL && seat.effort === 'xhigh';
  }
  if (seat.runtime === 'pi') {
    return seat.model === PI_NEON_MODEL && seat.effort === 'xhigh';
  }
  if (seat.runtime === 'codex') {
    return seat.model === ASTRA_MODEL
      && (seat.effort === null || seat.effort === 'medium' || seat.effort === 'high' || seat.effort === 'xhigh');
  }
  return false;
}

/** Shared routing-class model and effort eligibility for automatic pool substitutions during dispatch and retry. */
export function isRoutingClassSubstitutionEligible(
  task: RoutingClass,
  seat: Pick<SeatConfigV1, 'runtime' | 'model' | 'effort'>,
): boolean {
  if (task === 'frontend') return frontendSeatModelFamily(seat) !== null;
  if (isDeepRoutingClass(task)) return isDeepSeatModelEligible(seat);
  return true;
}

/** Fleet access depends on the seat's role range, independent of the model that the runtime runs. */
export const seatTakesFleet = (seat: { readonly runtime: SeatRuntime }): boolean => seat.runtime !== 'agy';

export interface SeatModelV1 {
  readonly model: string | null;
  readonly effort: string | null;
}

/** The owner's choice of the seats that run on credits while the ChatGPT account is exhausted (#2630): none, the review seats, or every ChatGPT seat. */
export const CODEX_CREDIT_MODES = ['off', 'review', 'all'] as const;
export type CodexCreditMode = typeof CODEX_CREDIT_MODES[number];

export type SeatRoutingV1 = { readonly [task in RoutingClass]: readonly WorkerSeatId[] } & {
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
export type SeatsConfigV1 = { readonly [seat in Exclude<BuiltinSeatId, OptionalSeatId>]: SeatConfigV1 } & {
  readonly [seat in OptionalSeatId]: SeatConfigV1 | null;
} & {
  readonly routing: SeatRoutingV1;
  /** Custom worker seats keyed by `worker-<name>` (`^worker-[a-z0-9][a-z0-9-]{0,30}$`), never a built-in id. */
  readonly custom?: Readonly<Record<string, SeatConfigV1>>;
  /** Pi role model overrides. An omitted role uses its recommended model. */
  readonly pi_sub_agent_models?: PiSubAgentModels;
};

export function customSeatIds(seats: Pick<SeatsConfigV1, 'custom'>): readonly CustomWorkerSeatId[] {
  return seats.custom === undefined ? [] : (Object.keys(seats.custom) as CustomWorkerSeatId[]).sort();
}

export function allSeatIds(seats: Pick<SeatsConfigV1, 'custom'>): readonly SeatId[] {
  return [...SEAT_IDS, ...customSeatIds(seats)];
}

export function getSeatConfig<Id extends Exclude<BuiltinSeatId, OptionalSeatId>>(seats: SeatsConfigV1, id: Id): SeatConfigV1;
export function getSeatConfig(seats: SeatsConfigV1, id: SeatId): SeatConfigV1 | null;
export function getSeatConfig(seats: SeatsConfigV1, id: SeatId): SeatConfigV1 | null {
  if (isBuiltinSeatId(id)) return seats[id];
  return seats.custom?.[id] ?? null;
}

export function withSeatConfig(seats: SeatsConfigV1, id: SeatId, config: SeatConfigV1 | null): SeatsConfigV1 {
  if (isBuiltinSeatId(id)) {
    return { ...seats, [id]: config } as SeatsConfigV1;
  }
  const nextCustom: Record<string, SeatConfigV1> = { ...(seats.custom ?? {}) };
  if (config === null) {
    delete nextCustom[id];
  } else {
    nextCustom[id] = config;
  }
  const keys = Object.keys(nextCustom).sort();
  if (keys.length === 0) {
    const { custom: _removed, ...rest } = seats;
    return rest;
  }
  return {
    ...seats,
    custom: Object.fromEntries(keys.map(key => [key, nextCustom[key]!])),
  };
}

export function seatConfigField(id: SeatId, field?: string): string {
  const base = isBuiltinSeatId(id) ? `seats.${id}` : `seats.custom.${id}`;
  return field === undefined ? base : `${base}.${field}`;
}

export const SEAT_SCAFFOLD_SUB_AGENTS = Object.freeze(['deep-reasoner', 'explorer'] as const);
export type SeatScaffoldSubAgent = typeof SEAT_SCAFFOLD_SUB_AGENTS[number];
export type PiSubAgentModels = Readonly<Partial<Record<SeatScaffoldSubAgent, string>>>;

const WORKER_LIGHT_MODEL = 'zai/glm-5.3-flash';
export const PI_SUB_AGENT_DEFAULTS = Object.freeze({
  'deep-reasoner': Object.freeze({ model: PI_ASTRA_MODEL, thinking: 'high' }),
  explorer: Object.freeze({ model: WORKER_LIGHT_MODEL, thinking: 'high' }),
}) satisfies Readonly<Record<SeatScaffoldSubAgent, { model: string; thinking: string }>>;

export function piSubAgentModel(role: SeatScaffoldSubAgent, overrides?: PiSubAgentModels): string {
  return overrides?.[role] ?? PI_SUB_AGENT_DEFAULTS[role].model;
}

export function isSeatScaffoldSubAgent(role: string): role is SeatScaffoldSubAgent {
  return SEAT_SCAFFOLD_SUB_AGENTS.some(available => available === role);
}

const EXPLORER_ONLY_FLEET = Object.freeze(['explorer'] as const satisfies readonly SeatScaffoldSubAgent[]);
const EMPTY_FLEET = Object.freeze([] as const satisfies readonly SeatScaffoldSubAgent[]);

export const ALLOWED_SEAT_FLEET_ROLES: Readonly<Record<BuiltinSeatId, readonly SeatScaffoldSubAgent[]>> = Object.freeze({
  orchestrator: EXPLORER_ONLY_FLEET,
  advisor: SEAT_SCAFFOLD_SUB_AGENTS,
  council: EXPLORER_ONLY_FLEET,
  worker: EXPLORER_ONLY_FLEET,
  'worker-deep': EXPLORER_ONLY_FLEET,
  'worker-opus': EXPLORER_ONLY_FLEET,
  'worker-neon': EXPLORER_ONLY_FLEET,
  'worker-neon-deep': EXPLORER_ONLY_FLEET,
  'worker-light': EMPTY_FLEET,
  gatekeeper: EMPTY_FLEET,
  'gatekeeper-fallback': EMPTY_FLEET,
  'gatekeeper-light': EMPTY_FLEET,
  reviewer: EMPTY_FLEET,
});

export function allowedSeatFleetRoles(id: SeatId): readonly SeatScaffoldSubAgent[] {
  return isBuiltinSeatId(id) ? ALLOWED_SEAT_FLEET_ROLES[id] : EXPLORER_ONLY_FLEET;
}

export const WORKER_TOOLS: readonly SeatTool[] = Object.freeze(['edit', 'gh', 'net', 'read', 'shell'] as const);
export const RETIRED_SEAT_FLEET_ROLES = Object.freeze(['deep-worker', 'fast-worker', 'gatekeeper', 'root-cause-prover'] as const);
const isRetiredFleetRole = (id: SeatId, role: unknown): boolean =>
  RETIRED_SEAT_FLEET_ROLES.some(retired => retired === role)
  || (role === 'harness-evaluator' && isWorkerSeat(id))
  || (!isReviewSeat(id) && typeof role === 'string' && isSeatScaffoldSubAgent(role) && !(allowedSeatFleetRoles(id) as readonly string[]).includes(role));
export const REVIEW_TOOLS: readonly SeatTool[] = Object.freeze(['net', 'read', 'shell'] as const);
export const MAGPIE_DEEPSEEK_FLASH_MODEL = 'magpie/group/deepseek-v4.1-flash';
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

const isAstraModelEntry = (runtime: SeatRuntime, model: string | null): boolean =>
  (runtime === 'pi' && model === PI_ASTRA_MODEL) || (runtime === 'codex' && model === ASTRA_MODEL);

export const isAstraModelPermittedOnSeat = (id: SeatId, runtime: SeatRuntime): boolean =>
  isCouncilSeat(id) || isReviewSeat(id) || id === 'worker' || (runtime === 'codex' && (id === 'worker-deep' || isCustomWorkerSeatId(id)));

const DEFAULT_ROUTING: SeatRoutingV1 = Object.freeze({
  claude_saving_below_remaining: 20,
  claude_hyper_at_or_above_remaining: 50,
  exhausted_at_or_above_used: DEFAULT_EXHAUSTED_AT_OR_ABOVE_USED,
  codex_credit_mode: 'off',
  codex_credit_floor: 0,
  important_deep: Object.freeze(['worker-opus', 'worker-neon-deep'] as const),
  important_fast: Object.freeze(['worker', 'worker-neon', 'worker-opus'] as const),
  simple_deep: Object.freeze(['worker-neon-deep', 'worker-opus'] as const),
  simple_fast: Object.freeze(['worker-light', 'worker'] as const),
  frontend: Object.freeze(['worker-opus', 'worker-neon'] as const),
  low_quota_explorer: Object.freeze({ model: 'haiku', effort: 'high' }),
  unavailable_pi_providers: Object.freeze([]),
});

const NON_AGY_ADVISOR_TOOLS: readonly SeatTool[] = Object.freeze(['gh', 'mcp', 'net', 'read', 'shell'] as const);

const NEON_DEEP_STARTERS = Object.freeze({
  pi: Object.freeze({ runtime: 'pi', model: PI_NEON_MODEL, advisor_model: null, effort: 'xhigh', tools: WORKER_TOOLS, fleet: EXPLORER_ONLY_FLEET }),
  agy: Object.freeze({ runtime: 'agy', model: AGY_NEON_XHIGH_MODEL, advisor_model: null, effort: null, tools: AGY_WORKER_SEAT_TOOLS, fleet: EMPTY_FLEET }),
} as const satisfies Record<'pi' | 'agy', SeatConfigV1>);

/**
 * Native-first default route candidates per built-in seat (#3970, #4031).
 * Runtime default resolution selects the first candidate supported by the detected host probes and
 * fails closed when none is detected; Claude and Antigravity models never fall back to Magpie.
 */
export const DEFAULT_SEAT_CANDIDATES: Readonly<Record<BuiltinSeatId, readonly SeatConfigV1[]>> = Object.freeze({
  orchestrator: Object.freeze([
    Object.freeze({ runtime: 'claude', ...NATIVE_OPUS, advisor_model: null, tools: ORCHESTRATOR_TOOLS, fleet: EXPLORER_ONLY_FLEET }),
    Object.freeze({ runtime: 'pi', model: PI_NEON_MODEL, advisor_model: null, effort: 'high', tools: ORCHESTRATOR_TOOLS, fleet: EXPLORER_ONLY_FLEET }),
  ]),
  advisor: Object.freeze([
    Object.freeze({ runtime: 'agy', model: AGY_NEON_XHIGH_MODEL, advisor_model: null, effort: null, tools: AGY_ADVISOR_SEAT_TOOLS, fleet: EMPTY_FLEET }),
    Object.freeze({ runtime: 'claude', ...NATIVE_OPUS, advisor_model: null, tools: NON_AGY_ADVISOR_TOOLS, fleet: SEAT_SCAFFOLD_SUB_AGENTS }),
    Object.freeze({ runtime: 'pi', model: PI_NEON_MODEL, advisor_model: null, effort: 'xhigh', tools: NON_AGY_ADVISOR_TOOLS, fleet: SEAT_SCAFFOLD_SUB_AGENTS }),
  ]),
  council: Object.freeze([]),
  worker: Object.freeze([
    Object.freeze({ runtime: 'codex', model: ASTRA_MODEL, advisor_model: null, effort: 'medium', tools: WORKER_TOOLS, fleet: EXPLORER_ONLY_FLEET }),
    Object.freeze({ runtime: 'pi', model: PI_ASTRA_MODEL, advisor_model: null, effort: 'medium', tools: WORKER_TOOLS, fleet: EXPLORER_ONLY_FLEET }),
  ]),
  'worker-deep': Object.freeze([]),
  'worker-opus': Object.freeze([
    Object.freeze({ runtime: 'claude', ...NATIVE_OPUS, advisor_model: null, tools: WORKER_TOOLS, fleet: EXPLORER_ONLY_FLEET }),
    Object.freeze({ runtime: 'agy', model: AGY_OPUS_HIGH_MODEL, advisor_model: null, effort: null, tools: AGY_WORKER_SEAT_TOOLS, fleet: EMPTY_FLEET }),
  ]),
  'worker-neon': Object.freeze([
    Object.freeze({ runtime: 'agy', model: 'gemini-4-neon-high', advisor_model: null, effort: null, tools: AGY_WORKER_SEAT_TOOLS, fleet: EMPTY_FLEET }),
    Object.freeze({ runtime: 'pi', model: PI_NEON_MODEL, advisor_model: null, effort: 'high', tools: WORKER_TOOLS, fleet: EXPLORER_ONLY_FLEET }),
  ]),
  'worker-neon-deep': Object.freeze([
    NEON_DEEP_STARTERS.agy,
    NEON_DEEP_STARTERS.pi,
  ]),
  'worker-light': Object.freeze([
    Object.freeze({ runtime: 'agy', model: AGY_HELIUM_XHIGH_MODEL, advisor_model: null, effort: null, tools: AGY_WORKER_SEAT_TOOLS, fleet: EMPTY_FLEET }),
    Object.freeze({ runtime: 'pi', model: PI_GOOGLE_AI_ULTRA_MODELS.helium, advisor_model: null, effort: 'xhigh', tools: WORKER_TOOLS, fleet: EMPTY_FLEET }),
    Object.freeze({ runtime: 'pi', model: WORKER_LIGHT_MODEL, advisor_model: null, effort: null, tools: WORKER_TOOLS, fleet: EMPTY_FLEET }),
    Object.freeze({ runtime: 'pi', model: MAGPIE_DEEPSEEK_FLASH_MODEL, advisor_model: null, effort: 'high', tools: WORKER_TOOLS, fleet: EMPTY_FLEET }),
  ]),
  gatekeeper: Object.freeze([
    Object.freeze({ runtime: 'codex', model: ASTRA_MODEL, advisor_model: null, effort: 'high', tools: REVIEW_TOOLS, fleet: EMPTY_FLEET }),
    Object.freeze({ runtime: 'pi', model: PI_ASTRA_MODEL, advisor_model: null, effort: 'high', tools: REVIEW_TOOLS, fleet: EMPTY_FLEET }),
  ]),
  'gatekeeper-fallback': Object.freeze([]),
  'gatekeeper-light': Object.freeze([
    GATEKEEPER_LIGHT_DEFAULT,
    Object.freeze({ runtime: 'agy', model: AGY_HELIUM_XHIGH_MODEL, advisor_model: null, effort: null, tools: AGY_READONLY_SEAT_TOOLS, fleet: EMPTY_FLEET }),
    Object.freeze({ runtime: 'pi', model: PI_GOOGLE_AI_ULTRA_MODELS.helium, advisor_model: null, effort: 'xhigh', tools: REVIEW_TOOLS, fleet: EMPTY_FLEET }),
    Object.freeze({ runtime: 'pi', model: WORKER_LIGHT_MODEL, advisor_model: null, effort: null, tools: REVIEW_TOOLS, fleet: EMPTY_FLEET }),
  ]),
  reviewer: Object.freeze([
    Object.freeze({ runtime: 'claude', ...NATIVE_OPUS, advisor_model: null, tools: REVIEW_TOOLS, fleet: EMPTY_FLEET }),
  ]),
});

/** Prefer native agy when enabled unless the existing Neon worker explicitly runs on Pi. */
export function neonDeepSeatStarter(enabledHosts: readonly string[], preferredRuntime: unknown): SeatConfigV1 | null {
  const runtimes = preferredRuntime === 'pi' ? ['pi', 'agy'] as const : ['agy', 'pi'] as const;
  const runtime = runtimes.find(id => enabledHosts.includes(seatHostId(id)));
  return runtime === undefined ? null : NEON_DEEP_STARTERS[runtime];
}

export function defaultSeatsConfig(preset: 'native' | 'magpie' = 'native'): SeatsConfigV1 {
  if (preset === 'native') {
    return Object.freeze({
      orchestrator: DEFAULT_SEAT_CANDIDATES.orchestrator[0]!,
      advisor: DEFAULT_SEAT_CANDIDATES.advisor[0]!,
      council: null,
      worker: DEFAULT_SEAT_CANDIDATES.worker[0]!,
      'worker-deep': null,
      'worker-opus': DEFAULT_SEAT_CANDIDATES['worker-opus'][0]!,
      'worker-neon': DEFAULT_SEAT_CANDIDATES['worker-neon'][0]!,
      'worker-neon-deep': DEFAULT_SEAT_CANDIDATES['worker-neon-deep'][0]!,
      'worker-light': DEFAULT_SEAT_CANDIDATES['worker-light'][0]!,
      gatekeeper: DEFAULT_SEAT_CANDIDATES.gatekeeper[0]!,
      'gatekeeper-fallback': null,
      'gatekeeper-light': DEFAULT_SEAT_CANDIDATES['gatekeeper-light'][0]!,
      reviewer: DEFAULT_SEAT_CANDIDATES.reviewer[0]!,
      routing: DEFAULT_ROUTING,
    });
  }
  return Object.freeze({
    orchestrator: DEFAULT_SEAT_CANDIDATES.orchestrator[0]!,
    advisor: DEFAULT_SEAT_CANDIDATES.advisor[0]!,
    council: null,
    worker: DEFAULT_SEAT_CANDIDATES.worker[1]!,
    'worker-deep': null,
    'worker-opus': DEFAULT_SEAT_CANDIDATES['worker-opus'][0]!,
    'worker-neon': DEFAULT_SEAT_CANDIDATES['worker-neon'][0]!,
    'worker-neon-deep': DEFAULT_SEAT_CANDIDATES['worker-neon-deep'][0]!,
    'worker-light': DEFAULT_SEAT_CANDIDATES['worker-light'][2]!,
    gatekeeper: DEFAULT_SEAT_CANDIDATES.gatekeeper[1]!,
    'gatekeeper-fallback': null,
    'gatekeeper-light': DEFAULT_SEAT_CANDIDATES['gatekeeper-light'][0]!,
    reviewer: DEFAULT_SEAT_CANDIDATES.reviewer[0]!,
    routing: DEFAULT_ROUTING,
  });
}

/**
 * The static Native-First seat preset (#3970). Runtime callers resolve absent `seats` sections
 * from detected hosts via `resolveDefaultSeats` (#4031).
 */
export const DEFAULT_SEATS_CONFIG: SeatsConfigV1 = defaultSeatsConfig('native');
export const NATIVE_SEATS_PRESET: SeatsConfigV1 = defaultSeatsConfig('native');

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
  readonly seats: { readonly [seat in BuiltinSeatId]: SeatRangeV1 } & { readonly [seat: CustomWorkerSeatId]: SeatRangeV1 | undefined };
  readonly routing: {
    readonly classes: readonly RoutingClass[];
    readonly worker_seats: readonly WorkerSeatId[];
    readonly frontend_seats: readonly (typeof FRONTEND_SEAT_IDS[number] | CustomWorkerSeatId)[];
  };
}

/** GET /api/v1/settings/seats. An absent section reads as the defaults. `revision` is the revision of the whole file. */
export interface SeatsSettingsV1 {
  readonly protocol: 1;
  readonly kind: 'operator_seats_settings';
  readonly config: SeatsConfigV1 & { readonly revision: string };
  /** The section an absent `seats` key reads as; the form shows it as the recommendation. */
  readonly defaults: SeatsConfigV1;
  readonly ranges: SeatsRangesV1;
  readonly model_pool?: SeatPoolCacheV1;
}

/** POST /api/v1/settings/seats without `request_id`. `seats` replaces the whole section. */
export interface SeatsSettingsRequestV1 {
  readonly expected_revision: string;
  readonly seats: SeatsConfigV1;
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
export function unavailablePiSeat(seat: { readonly runtime: SeatRuntime; readonly model: string | null }, routing: SeatRoutingV1): string | null {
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
  const record = field(null, () => object(value, ['runtime', 'model', 'advisor_model', 'effort', 'tools', 'fleet'], code, ['runtime', 'model', 'effort', 'tools', 'fleet']));
  if (!SEAT_RUNTIMES.includes(record.runtime as SeatRuntime)) at('runtime');
  const runtime = record.runtime as SeatRuntime;
  const advisor = record.advisor_model === undefined ? null : field('advisor_model', () => nullableToken(record.advisor_model, code));
  if (advisor !== null && runtime !== 'agy' && (runtime !== 'claude' || !Object.hasOwn(MODEL_FAMILY_LABELS, advisor))) at('advisor_model');
  const tools = field('tools', () => ascending(record.tools, isTool, code));
  if (runtime !== 'agy' && !tools.includes('read')) at('tools');
  const fleet = field('fleet', () => ascending(record.fleet, isRole, code));
  if (runtime !== 'agy' && isReviewSeat(id) && tools.some(tool => !REVIEW_TOOLS.includes(tool))) at('tools');
  if (runtime !== 'agy' && isCouncilSeat(id) && tools.some(tool => !COUNCIL_TOOLS.includes(tool))) at('tools');
  if (runtime !== 'agy' && id === 'advisor' && !fromSettingsRequest && tools.some(tool => isRetiredAdvisorTool(tool))) at('tools');
  const model = record.model === null ? null
    : seatModelShapeValid(runtime, record.model, forEditing) ? record.model
      : runtime === 'agy' ? null : at('model');
  if (runtime !== 'agy') {
    if (isCouncilSeat(id) && !isCouncilModelEntry(runtime, model)) at('model');
    if (isAstraModelEntry(runtime, model) && !isAstraModelPermittedOnSeat(id, runtime)) at('model');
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
  };
  if (seat.runtime === 'agy') checkAgySeat(id, seat);
  return seat;
}

const REQUIRED_SECTION_KEYS = [...SEAT_IDS, 'routing'];
const SECTION_KEYS = [...REQUIRED_SECTION_KEYS, 'custom', 'pi_sub_agent_models'];
const LEGACY_SEAT_RENAMES = Object.freeze([
  ['planner', 'council'],
  ['worker-important', 'worker-opus'],
  ['worker-important-fast', 'worker-neon'],
] as const);
const LEGACY_SEAT_IDS = [...LEGACY_SEAT_RENAMES.map(([id]) => id), 'gatekeeper-deep'];
const LEGACY_SECTION_KEYS = [...SECTION_KEYS, ...LEGACY_SEAT_IDS];

export function mapLegacyAgySeats(
  stored: Record<string, unknown>,
  replace: ReplaceLegacyAgyRoute,
  replaceAdvisorTools: ReplaceRetiredAdvisorTools = migrateAdvisorTools,
): Record<string, unknown> {
  let next = mapLegacyAgySeatModels(stored, 'seats', [...SEAT_IDS, ...LEGACY_SEAT_IDS], replace);
  if (isRecord(stored.custom)) {
    const customIds = Object.keys(stored.custom).filter(isCustomWorkerSeatId);
    const updatedCustom = mapLegacyAgySeatModels(stored.custom, 'seats.custom', customIds, replace);
    if (updatedCustom !== stored.custom) next = { ...next, custom: updatedCustom };
  }
  const subAgents = stored.pi_sub_agent_models;
  if (isRecord(subAgents)) {
    let updated: Record<string, unknown> | undefined;
    for (const role of SEAT_SCAFFOLD_SUB_AGENTS) {
      const model = subAgents[role];
      if (typeof model !== 'string' || model === RETIRED_AGY_PI_PROVIDER) continue;
      const replacement = replace(model, `seats.pi_sub_agent_models.${role}`);
      if (model === replacement) continue;
      updated ??= { ...subAgents };
      updated[role] = replacement;
    }
    if (updated !== undefined) next = { ...next, pi_sub_agent_models: updated };
  }
  const routing = stored.routing;
  if (isRecord(routing) && Array.isArray(routing.unavailable_pi_providers) && routing.unavailable_pi_providers.some(isRetiredGeminiPiProvider)) {
    const field = 'seats.routing.unavailable_pi_providers';
    const providers = ascending(routing.unavailable_pi_providers, isPiProvider, `seats_config_invalid: ${field}`);
    const updated = providers.map(provider => isRetiredGeminiPiProvider(provider) ? replace(provider, field) : provider);
    next = { ...next, routing: { ...routing, unavailable_pi_providers: [...new Set(updated)].sort() } };
  }
  return stripRetiredAdvisorTools(next, 'seats.advisor.tools', replaceAdvisorTools);
}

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

function decodeCustomSeats(value: unknown, code: string, fromSettingsRequest: boolean, forEditing: boolean): Readonly<Record<string, SeatConfigV1>> {
  if (!isRecord(value)) invalid(code, 'seats.custom');
  const custom: Record<string, SeatConfigV1> = {};
  for (const id of Object.keys(value).sort()) {
    // Never echo an untrusted invalid key into `field` (I1).
    if (!isCustomWorkerSeatId(id)) invalid(code, 'seats.custom');
    custom[id] = decodeSeat(id, value[id], code, fromSettingsRequest, forEditing);
  }
  return custom;
}

function decodeRouting(value: unknown, code: string, customIds: readonly CustomWorkerSeatId[] = []): SeatRoutingV1 {
  const record = object(value, ROUTING_KEYS, code);
  const percent = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : invalid(code);
  // The exhaustion line has its own range (#2909); see EXHAUSTED_AT_OR_ABOVE_USED_RANGE.
  const exhaustedAtOrAboveUsed = typeof record.exhausted_at_or_above_used === 'number' && Number.isFinite(record.exhausted_at_or_above_used)
    && record.exhausted_at_or_above_used >= EXHAUSTED_AT_OR_ABOVE_USED_RANGE.min
    && record.exhausted_at_or_above_used <= EXHAUSTED_AT_OR_ABOVE_USED_RANGE.max ? record.exhausted_at_or_above_used : invalid(code);
  const routes = Object.fromEntries(ROUTING_CLASSES.map(task => {
    const seats = record[task];
    const allowed: readonly string[] = task === 'frontend' ? [...FRONTEND_SEAT_IDS, ...customIds] : [...WORKER_SEAT_IDS, ...customIds];
    if (!Array.isArray(seats) || seats.length === 0 || new Set(seats).size !== seats.length
      || seats.some(seat => typeof seat !== 'string' || !allowed.includes(seat))) invalid(code);
    return [task, seats as readonly WorkerSeatId[]];
  })) as Pick<SeatRoutingV1, RoutingClass>;
  return { ...routes, claude_saving_below_remaining: percent(record.claude_saving_below_remaining),
    claude_hyper_at_or_above_remaining: percent(record.claude_hyper_at_or_above_remaining),
    exhausted_at_or_above_used: exhaustedAtOrAboveUsed,
    codex_credit_mode: CODEX_CREDIT_MODES.includes(record.codex_credit_mode as CodexCreditMode) ? record.codex_credit_mode as CodexCreditMode : invalid(code),
    codex_credit_floor: typeof record.codex_credit_floor === 'number' && Number.isFinite(record.codex_credit_floor) && record.codex_credit_floor >= 0
      ? record.codex_credit_floor : invalid(code),
    low_quota_explorer: decodeModel(record.low_quota_explorer, code),
    unavailable_pi_providers: ascending(record.unavailable_pi_providers, (value): value is string => isPiProvider(value) && !isRetiredGeminiPiProvider(value), code) };
}

function decodeSeatsRecord(record: Record<string, unknown>, code: string, fromSettingsRequest = false, forEditing = false): SeatsConfigV1 {
  const seats = Object.fromEntries(SEAT_IDS.filter(id => id in record)
    .map(id => [id, isOptionalSeat(id) && record[id] === null ? null : decodeSeat(id, record[id], code, fromSettingsRequest, forEditing)])) as Partial<Pick<SeatsConfigV1, BuiltinSeatId>>;
  const custom = 'custom' in record ? decodeCustomSeats(record.custom, code, fromSettingsRequest, forEditing) : undefined;
  const customIds = custom === undefined ? [] : (Object.keys(custom) as CustomWorkerSeatId[]);
  const routing = 'routing' in record ? decodeRouting(record.routing, code, customIds) : undefined;
  if (routing !== undefined) {
    if (!fromSettingsRequest && routing.low_quota_explorer.model === null) invalid(code);
    if (ROUTING_CLASSES.some(task => routing[task].some(id => isBuiltinSeatId(id) ? seats[id] === null : custom?.[id] === undefined))) invalid(code);
  }
  if (REQUIRED_SECTION_KEYS.some(key => !(key in record))) throw new SeatsConfigMigrationRequiredError();
  const piModels = 'pi_sub_agent_models' in record ? decodePiSubAgentModels(record.pi_sub_agent_models, code, forEditing) : undefined;
  return {
    ...(seats as Pick<SeatsConfigV1, BuiltinSeatId>), routing: routing!,
    ...(custom === undefined || customIds.length === 0 ? {} : { custom }),
    ...(piModels === undefined || Object.keys(piModels).length === 0 ? {} : { pi_sub_agent_models: piModels }),
  };
}

function decodeSeats(value: unknown, code: string): SeatsConfigV1 {
  return decodeSeatsRecord(object(value, SECTION_KEYS, code, REQUIRED_SECTION_KEYS), code);
}

/** Find a retired model in a section submitted for save. */
export function retiredSeatModelField(seats: SeatsConfigV1): string | null {
  const id = allSeatIds(seats).find(seat => isRetiredSeatModel(getSeatConfig(seats, seat)?.model));
  if (id !== undefined) return seatConfigField(id, 'model');
  if (isRetiredSeatModel(seats.routing.low_quota_explorer.model)) return 'seats.routing.low_quota_explorer.model';
  const role = SEAT_SCAFFOLD_SUB_AGENTS.find(name => isRetiredSeatModel(seats.pi_sub_agent_models?.[name]));
  return role === undefined ? null : `seats.pi_sub_agent_models.${role}`;
}

function validateLegacyRetiredReviewSeat(fieldName: string, value: unknown, code: string): void {
  try {
    decodeSeat('gatekeeper', value, code, false);
  } catch (error) {
    if (error instanceof AgySeatSettingsError) throw new AgySeatSettingsError(error.code, 'gatekeeper', error.field?.replace('seats.gatekeeper.', '') ?? 'runtime');
    if (error instanceof SeatsDecodeError) invalid(code, error.field?.replace('seats.gatekeeper', `seats.${fieldName}`) ?? `seats.${fieldName}`);
    throw error;
  }
}

function migrateLegacyPlannerSeat(value: unknown, code: string): unknown {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) invalid(code, 'seats.planner');
  const candidate = value as Record<string, unknown>;
  const runtime = candidate.runtime as SeatRuntime;
  if (!SEAT_RUNTIMES.includes(runtime)) invalid(code, 'seats.planner.runtime');
  if (candidate.model !== null && !seatModelShapeValid(runtime, candidate.model)) invalid(code, 'seats.planner.model');
  if (isCouncilModelEntry(runtime, candidate.model as string | null)) return value;
  const councilDefault = COUNCIL_MODEL_ENTRIES.find(entry => entry.runtime === runtime)?.model ?? 'fable';
  return { ...candidate, model: councilDefault };
}

/** Migrate 12-seat keys (`planner`, `worker-important`, `worker-important-fast`, `gatekeeper-deep`) to 11-seat keys (#3366). */
export function migrateLegacySeatsRecord(record: Record<string, unknown>, code = 'seats_config_invalid'): { record: Record<string, unknown>; migrated: boolean } {
  let next: Record<string, unknown> | undefined;
  const copy = () => (next ??= { ...record });
  for (const [legacyKey, currentKey] of LEGACY_SEAT_RENAMES) {
    if (!(legacyKey in record)) continue;
    if (currentKey in record) invalid(code);
    const target = copy();
    const raw = target[legacyKey];
    delete target[legacyKey];
    target[currentKey] = legacyKey === 'planner' ? migrateLegacyPlannerSeat(raw, code) : raw;
  }
  if ('gatekeeper-deep' in record) {
    validateLegacyRetiredReviewSeat('gatekeeper-deep', record['gatekeeper-deep'], code);
    delete copy()['gatekeeper-deep'];
  }
  const routing = record.routing;
  const customKeys = isRecord(record.custom) ? record.custom : undefined;
  if (typeof routing === 'object' && routing !== null && !Array.isArray(routing)) {
    let nextRouting: Record<string, unknown> | undefined;
    const row = routing as Record<string, unknown>;
    for (const task of ROUTING_CLASSES) {
      const list = row[task];
      if (!Array.isArray(list)) continue;
      const mapped = list.map(entry =>
        entry === 'worker-important' && !(customKeys !== undefined && Object.hasOwn(customKeys, entry)) ? 'worker-opus'
          : entry === 'worker-important-fast' && !(customKeys !== undefined && Object.hasOwn(customKeys, entry)) ? 'worker-neon'
          : entry);
      if (mapped.some((entry, index) => entry !== list[index])) (nextRouting ??= { ...row })[task] = mapped;
    }
    if (nextRouting !== undefined) copy().routing = nextRouting;
  }
  return { record: next ?? record, migrated: next !== undefined };
}

/** Prepare the candidate for the update migration. The caller must decode it before use or write. */
export function stripRetiredSeatFleetRoles(record: Record<string, unknown>): Record<string, unknown> {
  let changed: Record<string, unknown> | undefined;
  for (const id of SEAT_IDS) {
    const value = record[id];
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const seat = value as Record<string, unknown>;
    if (!Array.isArray(seat.fleet)) continue;
    const fleet = seat.fleet.filter(role => !isRetiredFleetRole(id, role));
    if (fleet.length !== seat.fleet.length) (changed ??= { ...record })[id] = { ...seat, fleet };
  }
  if (isRecord(record.custom)) {
    let changedCustom: Record<string, unknown> | undefined;
    for (const id of Object.keys(record.custom)) {
      if (!isCustomWorkerSeatId(id)) continue;
      const value = record.custom[id];
      if (!isRecord(value) || !Array.isArray(value.fleet)) continue;
      const fleet = value.fleet.filter(role => !isRetiredFleetRole(id, role));
      if (fleet.length !== value.fleet.length) (changedCustom ??= { ...record.custom })[id] = { ...value, fleet };
    }
    if (changedCustom !== undefined) (changed ??= { ...record }).custom = changedCustom;
  }
  return changed ?? record;
}

/** The stored section defaults when absent. Only config editing may display blocked Pi routes. */
export function decodeSeatsConfig(value: unknown, forEditing = false): SeatsConfigV1 {
  if (value === undefined) return DEFAULT_SEATS_CONFIG;
  const code = 'seats_config_invalid';
  const stored = object(value, LEGACY_SECTION_KEYS, code, ['orchestrator', 'advisor', 'worker']);
  let stripped: Record<string, unknown>;
  try {
    stripped = mapLegacyAgySeats(stored, requireCurrentAgyRoute);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('seats_config_invalid: ')) {
      invalid(code, error.message.slice('seats_config_invalid: '.length));
    }
    throw error;
  }
  const { record: legacyMigrated, migrated: hadLegacySeats } = migrateLegacySeatsRecord(stripped, code);
  const current = stripRetiredSeatFleetRoles(legacyMigrated);
  // Stored sections may predate this seat. Supply the default in memory so a read never requires a file update.
  const record: Record<string, unknown> = { 'gatekeeper-light': GATEKEEPER_LIGHT_DEFAULT, ...current };
  const routing = record.routing;
  if (typeof routing === 'object' && routing !== null && !Array.isArray(routing)) {
    if ('mode' in routing || 'hyper' in routing) throw new SeatsConfigMigrationRequiredError();
    const row = routing as Record<string, unknown>;
    const retiredKeys = (['codex_hyper_at_or_above_remaining', 'agy_saving_below_remaining'] as const).filter(key => key in row);
    if (retiredKeys.length > 0) {
      const kept = { ...row };
      for (const key of retiredKeys) {
        const retired = kept[key];
        if (typeof retired !== 'number' || !Number.isFinite(retired) || retired < 0 || retired > 100) invalid(code);
        delete kept[key];
      }
      decodeSeatsRecord({ ...record, routing: { ...INTRODUCED_ROUTING_DEFAULTS, ...kept } }, code, false, forEditing);
      throw new SeatsConfigMigrationRequiredError();
    }
    // A section without an introduced routing key needs the update only when the values it has are valid.
    if (Object.keys(INTRODUCED_ROUTING_DEFAULTS).some(key => !(key in routing))) {
      decodeSeatsRecord({ ...record, routing: { ...INTRODUCED_ROUTING_DEFAULTS, ...routing } }, code, false, forEditing);
      throw new SeatsConfigMigrationRequiredError();
    }
  }
  const seats = decodeSeatsRecord(record, code, false, forEditing);
  if (hadLegacySeats || current !== legacyMigrated || stripped !== stored) throw new SeatsConfigMigrationRequiredError();
  return seats;
}

function decodeRoutingRanges(value: unknown, code: string, customIds: readonly CustomWorkerSeatId[] = []): SeatsRangesV1['routing'] {
  const record = object(value, ['classes', 'worker_seats', 'frontend_seats'], code);
  const ranges: SeatsRangesV1['routing'] = {
    classes: ROUTING_CLASSES,
    worker_seats: [...WORKER_SEAT_IDS, ...customIds],
    frontend_seats: [...FRONTEND_SEAT_IDS, ...customIds],
  };
  for (const key of Object.keys(ranges) as (keyof typeof ranges)[]) {
    if (JSON.stringify(record[key]) !== JSON.stringify(ranges[key])) invalid(code);
  }
  return ranges;
}

function decodeAgyModels(value: unknown, code: string): readonly AgyCatalogModel[] {
  if (!Array.isArray(value)) invalid(code);
  return value.map((item) => {
    const entry = object(item, ['id', 'efforts'], code);
    if (!seatModelShapeValid('agy', entry.id) || (entry.efforts !== null && !Array.isArray(entry.efforts))) invalid(code);
    return { id: entry.id, efforts: entry.efforts === null ? null : entry.efforts.map(effort => (seatModelShapeValid('agy', effort) ? effort : invalid(code))) };
  });
}

function decodeRanges(value: unknown, code: string, customIds: readonly CustomWorkerSeatId[] = []): SeatsRangesV1 {
  const record = object(value, ['runtimes', 'efforts', 'agy_models', 'roles', 'seats', 'routing'], code);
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
  const seatIds: readonly SeatId[] = [...SEAT_IDS, ...customIds];
  const seats = object(record.seats, seatIds, code);
  const seat = (id: SeatId): SeatRangeV1 => {
    const range = object(seats[id], ['models', 'fleet', 'tools'], code);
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
    seats: Object.fromEntries(seatIds.map(id => [id, seat(id)])) as SeatsRangesV1['seats'],
    routing: decodeRoutingRanges(record.routing, code, customIds),
  };
}

export function decodeSeatsSettings(value: unknown): SeatsSettingsV1 {
  const code = 'seats_settings_invalid';
  const record = object(value, ['protocol', 'kind', 'config', 'defaults', 'ranges'], code);
  if (record.protocol !== 1 || record.kind !== 'operator_seats_settings') invalid(code);
  const config = object(record.config, ['revision', ...SECTION_KEYS], code, ['revision', ...REQUIRED_SECTION_KEYS]);
  const revision = text(config.revision, code);
  if (!REVISION.test(revision)) invalid(code);
  const { revision: _revision, ...section } = config;
  const decodedConfig = decodeSeatsRecord(section, code, false, true);
  return {
    protocol: 1, kind: 'operator_seats_settings', config: { revision, ...decodedConfig },
    defaults: decodeSeats(record.defaults, code), ranges: decodeRanges(record.ranges, code, customSeatIds(decodedConfig)),
  };
}

/** The closed POST body without `request_id`. */
export function decodeSeatsSettingsRequest(fields: Readonly<Record<string, unknown>>): SeatsSettingsRequestV1 {
  const code = 'seats_settings_request_invalid';
  const record = object(fields, ['expected_revision', 'seats'], code);
  const expected = text(record.expected_revision, code);
  if (!REVISION.test(expected)) invalid(code);
  // The save checks fleet access and the explorer model so it can return structured 422 errors.
  return { expected_revision: expected, seats: decodeSeatsRecord(object(record.seats, SECTION_KEYS, code, REQUIRED_SECTION_KEYS), code, true) };
}

export function decodeSeatsSettingsResult(value: unknown): SeatsSettingsResultV1 {
  const code = 'seats_settings_result_invalid';
  const record = object(value, ['config_revision', 'changed_keys'], code);
  const revision = text(record.config_revision, code);
  if (!REVISION.test(revision) || !Array.isArray(record.changed_keys)) invalid(code);
  return { config_revision: revision, changed_keys: record.changed_keys.map(key => text(key, code)) };
}
