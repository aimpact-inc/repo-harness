import {
  AGY_HELIUM_ENTRY,
  AGY_HELIUM_VARIANTS,
  AGY_NEON_VARIANTS,
  AGY_NEON_XHIGH_ENTRY,
  CATALOG_AGENT_TARGET_OVERRIDES,
  COUNCIL_ASTRA_PRESETS,
  catalogEntry,
  catalogModelIds,
  type AgentTargetOverride,
} from './model-catalog';
import { DEFAULT_SEATS_CONFIG, PI_CODEX_MODEL_PREFIX, RETIRED_SEAT_MODELS, SEAT_IDS, isBuiltinSeatId, isReviewSeat, type BuiltinSeatId, type SeatId, type SeatModelEntryV1 } from './seats-settings';

// Per-agent Codex target overrides — the only model/effort remaps in the fleet.
// Every role carries an explicit target so Codex model/effort never drift with
// the Claude-side family default.
export const AGENT_TARGET_OVERRIDES: Record<string, AgentTargetOverride> = { ...CATALOG_AGENT_TARGET_OVERRIDES };

const OPUS = catalogEntry('opus', 'native');
const SONNET = Object.freeze({ ...catalogEntry('sonnet', 'native'), effort: 'medium' });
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

export function agySeatStarter(seat: SeatId): SeatModelEntryV1 {
  if (seat === 'council') return AGY_COUNCIL_STARTER;
  if (seat === 'worker-neon-deep' || seat === 'worker-deep') return AGY_NEON_XHIGH_ENTRY;
  if (seat === 'worker-light' || (isReviewSeat(seat) && seat !== 'gatekeeper')) return AGY_HELIUM_ENTRY;
  return AGY_NEON_HIGH_ENTRY;
}

// The order is the fallback order of candidates without quota data (`rankWorkerPoolFallback`), so GLM stays last in each list.
const FLASH = [...AGY_HELIUM_VARIANTS, PI_HELIUM, DEEPSEEK_FLASH];
const CODING = [OPUS, catalogEntry('agy-opus', 'native'), ...AGY_NEON_VARIANTS, NEON];
const WORKER = Object.freeze([...CODING, ...FLASH, GLM_FLASH]);
const NATIVE_ASTRA_WORKER = Object.freeze({ ...ASTRA, effort: 'medium' });
const BACKEND_WORKER = Object.freeze([...CODING, NATIVE_ASTRA_WORKER, Object.freeze({ ...PI_ASTRA, effort: 'medium' }), ...FLASH, GLM_FLASH]);
const PI_NEON_DEEP = Object.freeze({ ...NEON, effort: 'xhigh' });
const DEEP_WORKER = Object.freeze([OPUS, AGY_NEON_XHIGH_ENTRY, PI_NEON_DEEP, ASTRA]);
const REVIEW_LEAD = [ASTRA, PI_ASTRA, OPUS];
const REVIEW = Object.freeze([...REVIEW_LEAD, ...FLASH, GLM_FLASH]);

const LIGHT_WORKER = Object.freeze([SONNET, ...WORKER, GLM_5_4]);
export const CUSTOM_WORKER_RECOMMENDED_MODELS: readonly SeatModelEntryV1[] = Object.freeze([SONNET, ...CODING, NATIVE_ASTRA_WORKER, ...FLASH, GLM_FLASH, GLM_5_4]);

/**
 * The models that rh recommends for each seat kind, derived from `model-catalog.ts` (ADR-0006 §1).
 * The settings page offers them; the user can set any other id (#3250). A release that moves a model
 * line changes its entry in `model-catalog.ts`; a stored value is never rewritten.
 */
export const SEAT_RECOMMENDED_MODELS: Readonly<Record<BuiltinSeatId, readonly SeatModelEntryV1[]>> = Object.freeze({
  orchestrator: Object.freeze([OPUS, NEON]),
  council: Object.freeze([FABLE, AGY_COUNCIL_STARTER, CARBON, ...COUNCIL_ASTRA_PRESETS.map(preset => catalogEntry('astra', preset))]),
  worker: BACKEND_WORKER,
  'worker-deep': DEEP_WORKER,
  'worker-opus': WORKER,
  'worker-neon': WORKER,
  'worker-neon-deep': WORKER,
  'worker-light': LIGHT_WORKER,
  gatekeeper: Object.freeze([...REVIEW_LEAD, AGY_COUNCIL_STARTER, ...FLASH, GLM_FLASH]),
  'gatekeeper-fallback': REVIEW,
  'gatekeeper-light': REVIEW,
  reviewer: Object.freeze([...REVIEW, GLM_5_4]),
});

export function recommendedModelsForSeat(id: SeatId): readonly SeatModelEntryV1[] {
  return isBuiltinSeatId(id) ? SEAT_RECOMMENDED_MODELS[id] : CUSTOM_WORKER_RECOMMENDED_MODELS;
}

const recommended = Object.values(SEAT_RECOMMENDED_MODELS).flat();
const defaults = [...SEAT_IDS.map(id => DEFAULT_SEATS_CONFIG[id]?.model), DEFAULT_SEATS_CONFIG.routing.low_quota_explorer.model]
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
