import {
  AGY_HELIUM_ENTRY,
  AGY_HELIUM_VARIANTS,
  AGY_NEON_VARIANTS,
  CATALOG_AGENT_TARGET_OVERRIDES,
  COUNCIL_ASTRA_PRESETS,
  catalogEntry,
  catalogModelIds,
  catalogRoutes,
  type AgentTargetOverride,
} from './model-catalog';
import { PI_CODEX_MODEL_PREFIX } from './seat-model-ids';
import { DEFAULT_SEATS_CONFIG, RETIRED_SEAT_MODELS, ROLE_SEAT_IDS, isRoleSeatId, type RoleSeatId, type SeatConfigV1, type SeatId, type SeatModelEntryV1 } from './seats-settings';

// Per-agent Codex target overrides — the only model/effort remaps in the fleet.
// Every role carries an explicit target so Codex model/effort never drift with
// the Claude-side family default.
export const AGENT_TARGET_OVERRIDES: Record<string, AgentTargetOverride> = { ...CATALOG_AGENT_TARGET_OVERRIDES };

const OPUS = catalogEntry('opus', 'native');
const FABLE = catalogEntry('fable', 'native');
const NEON = catalogEntry('neon', 'google-ai-ultra');
const CARBON = catalogEntry('carbon', 'google-ai-ultra');
const PI_HELIUM = catalogEntry('helium', 'google-ai-ultra');
const ASTRA = catalogEntry('astra', 'native');
const PI_ASTRA = catalogEntry('astra', 'magpie');
const AGY_NEON_HIGH_ENTRY = catalogEntry('neon', 'native');
export const AGY_COUNCIL_STARTER = catalogEntry('carbon', 'native');
const GLM_FLASH = catalogEntry('glm-5.3-flash', 'magpie');
const GLM_5_4 = catalogEntry('glm-5.4', 'magpie');
const DEEPSEEK_FLASH = catalogEntry('deepseek-v4.1-flash', 'magpie');

export function agySeatStarter(seat: RoleSeatId): SeatModelEntryV1 {
  if (seat === 'council') return AGY_COUNCIL_STARTER;
  return seat === 'orchestrator' || seat === 'gatekeeper' ? AGY_NEON_HIGH_ENTRY : AGY_HELIUM_ENTRY;
}

// The order is the order in which a blocked review seat tries the pool (`seatPoolRoutes`), so GLM stays last in each list.
const FLASH = [...AGY_HELIUM_VARIANTS, PI_HELIUM, DEEPSEEK_FLASH];
const REVIEW_LEAD = [ASTRA, PI_ASTRA, OPUS];
const REVIEW = Object.freeze([...REVIEW_LEAD, ...FLASH, GLM_FLASH]);

/**
 * The models that rh recommends for each role seat, derived from `model-catalog.ts` (ADR-0006 §1).
 * The settings page offers them; the user can set any other id (#3250). A release that moves a model
 * line changes its entry in `model-catalog.ts`; a stored value is never rewritten.
 */
export const SEAT_RECOMMENDED_MODELS: Readonly<Record<RoleSeatId, readonly SeatModelEntryV1[]>> = Object.freeze({
  orchestrator: Object.freeze([OPUS, NEON]),
  council: Object.freeze([FABLE, AGY_COUNCIL_STARTER, CARBON, ...COUNCIL_ASTRA_PRESETS.map(preset => catalogEntry('astra', preset))]),
  gatekeeper: Object.freeze([...REVIEW_LEAD, AGY_COUNCIL_STARTER, ...FLASH, GLM_FLASH]),
  'gatekeeper-fallback': REVIEW,
  'gatekeeper-light': REVIEW,
  reviewer: Object.freeze([...REVIEW, GLM_5_4]),
});

/**
 * Every route of the catalog, as a fact without a preference: the setup agent sorts the usable ones into the tiers. The
 * order is the runtime and the model id.
 */
export const WORKER_MODELS: readonly SeatModelEntryV1[] = Object.freeze([...new Map([...catalogRoutes(), ...AGY_NEON_VARIANTS, ...AGY_HELIUM_VARIANTS]
  .map(entry => [`${entry.runtime}/${entry.model}`, entry] as const)).entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([, entry]) => entry));

/** Whether the catalog has this route. */
export const isWorkerModel = (seat: Pick<SeatConfigV1, 'runtime' | 'model'>): boolean =>
  WORKER_MODELS.some(entry => entry.runtime === seat.runtime && entry.model === seat.model);

/** The models whose status the host probes check for this seat. */
export function checkedModelsForSeat(id: SeatId): readonly SeatModelEntryV1[] {
  return isRoleSeatId(id) ? SEAT_RECOMMENDED_MODELS[id] : WORKER_MODELS;
}

const recommended = Object.values(SEAT_RECOMMENDED_MODELS).flat();
const defaults = [...ROLE_SEAT_IDS.map(id => DEFAULT_SEATS_CONFIG[id]?.model), DEFAULT_SEATS_CONFIG.routing.low_quota_explorer.model]
  .filter((model): model is string => typeof model === 'string');
// Claims can show both former Sol routes. Explicit user choices still follow the custom model rules.
const HISTORICAL_SOL_MODEL = 'gpt-6.2-sol';

/**
 * The model ids that may appear outside the launch argv (#3250): every catalog id, every recommended id,
 * every default id, each recommended Codex id on the Pi Codex route, and historical IDs kept in saved seats and claims.
 */
export const SHIPPED_MODEL_IDS: ReadonlySet<string> = new Set([
  ...catalogModelIds(),
  HISTORICAL_SOL_MODEL,
  `${PI_CODEX_MODEL_PREFIX}${HISTORICAL_SOL_MODEL}`,
  ...RETIRED_SEAT_MODELS.map(item => item.model),
  ...recommended.map(item => item.model),
  ...defaults,
  ...recommended.filter(item => item.runtime === 'codex').map(item => `${PI_CODEX_MODEL_PREFIX}${item.model}`),
]);
