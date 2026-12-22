import { AGY_HELIUM_XHIGH_MODEL, AGY_NEON_XHIGH_MODEL, AGY_OPUS_HIGH_MODEL, ASTRA_MODEL, GLM_FLASH_MODEL, MAGPIE_DEEPSEEK_FLASH_MODEL, PI_ASTRA_MODEL, PI_CODEX_MODEL_PREFIX } from './seat-model-ids';
import type { SeatModelEntryV1, SeatRuntime } from './seats-settings';
import type { QuotaAccount } from './seats-dispatch/quota';
import { PI_GOOGLE_AI_ULTRA_MODELS, PI_GOOGLE_AI_ULTRA_PREFIX } from './google-ai-ultra-models';

export const LOGICAL_MODEL_IDS = [
  'opus',
  'agy-opus',
  'sonnet',
  'fable',
  'haiku',
  'carbon',
  'neon',
  'helium',
  'astra',
  'glm-5.3-flash',
  'glm-5.4',
  'deepseek-v4.1-flash',
] as const;

export type LogicalModelId = typeof LOGICAL_MODEL_IDS[number];

export type ModelVendorFamily = 'anthropic' | 'google' | 'openai' | 'zhipu' | 'deepseek';

export type ModelCatalogAccount = QuotaAccount | 'flash_api';

export interface LogicalModelRoute extends Omit<SeatModelEntryV1, 'effort'> {
  readonly effort?: string | null;
}

export interface LogicalModelEntry {
  readonly id: LogicalModelId;
  readonly family: ModelVendorFamily;
  readonly account: ModelCatalogAccount;
  readonly native: LogicalModelRoute | null;
  readonly 'google-ai-ultra': LogicalModelRoute | null;
  readonly magpie: LogicalModelRoute | null;
}

const route = (runtime: SeatRuntime, model: string, effort?: string | null): LogicalModelRoute =>
  Object.freeze(effort === undefined ? { runtime, model } : { runtime, model, effort });

const defineModel = (entry: LogicalModelEntry): LogicalModelEntry => Object.freeze(entry);

export const MODEL_CATALOG: Readonly<Record<LogicalModelId, LogicalModelEntry>> = Object.freeze({
  opus: defineModel({
    id: 'opus',
    family: 'anthropic',
    account: 'claude',
    native: route('claude', 'opus', 'high'),
    'google-ai-ultra': null,
    magpie: null,
  }),
  'agy-opus': defineModel({
    id: 'agy-opus',
    family: 'anthropic',
    account: 'agy_other',
    native: route('agy', AGY_OPUS_HIGH_MODEL, null),
    'google-ai-ultra': null,
    magpie: null,
  }),
  sonnet: defineModel({
    id: 'sonnet',
    family: 'anthropic',
    account: 'claude',
    native: route('claude', 'sonnet', 'medium'),
    'google-ai-ultra': null,
    magpie: null,
  }),
  fable: defineModel({
    id: 'fable',
    family: 'anthropic',
    account: 'claude',
    native: route('claude', 'fable', 'high'),
    'google-ai-ultra': null,
    magpie: null,
  }),
  haiku: defineModel({
    id: 'haiku',
    family: 'anthropic',
    account: 'claude',
    native: route('claude', 'haiku', 'high'),
    'google-ai-ultra': null,
    magpie: null,
  }),
  carbon: defineModel({
    id: 'carbon',
    family: 'google',
    account: 'agy_gemini',
    native: route('agy', 'gemini-4-carbon-high', null),
    'google-ai-ultra': route('pi', PI_GOOGLE_AI_ULTRA_MODELS.carbon, 'high'),
    magpie: null,
  }),
  neon: defineModel({
    id: 'neon',
    family: 'google',
    account: 'agy_gemini',
    native: route('agy', 'gemini-4-neon-high', null),
    'google-ai-ultra': route('pi', PI_GOOGLE_AI_ULTRA_MODELS.neon, 'xhigh'),
    magpie: null,
  }),
  helium: defineModel({
    id: 'helium',
    family: 'google',
    account: 'agy_gemini',
    native: route('agy', AGY_HELIUM_XHIGH_MODEL, null),
    'google-ai-ultra': route('pi', PI_GOOGLE_AI_ULTRA_MODELS.helium, 'xhigh'),
    magpie: null,
  }),
  astra: defineModel({
    id: 'astra',
    family: 'openai',
    account: 'chatgpt',
    native: route('codex', ASTRA_MODEL, 'high'),
    'google-ai-ultra': null,
    magpie: route('pi', PI_ASTRA_MODEL, 'high'),
  }),
  'glm-5.3-flash': defineModel({
    id: 'glm-5.3-flash',
    family: 'zhipu',
    account: 'flash_api',
    native: null,
    'google-ai-ultra': null,
    magpie: route('pi', GLM_FLASH_MODEL, null),
  }),
  'glm-5.4': defineModel({
    id: 'glm-5.4',
    family: 'zhipu',
    account: 'flash_api',
    native: null,
    'google-ai-ultra': null,
    magpie: route('pi', 'magpie/zcode/GLM-5.4', null),
  }),
  'deepseek-v4.1-flash': defineModel({
    id: 'deepseek-v4.1-flash',
    family: 'deepseek',
    account: 'flash_api',
    native: null,
    'google-ai-ultra': null,
    magpie: route('pi', MAGPIE_DEEPSEEK_FLASH_MODEL, 'high'),
  }),
});

export type TransportPreset = 'native' | 'google-ai-ultra' | 'magpie';

/** Council launch and its Settings pool must offer the same Astra preference order. */
export const COUNCIL_ASTRA_PRESETS = ['magpie', 'native'] as const;

export function resolveCatalogRoute(id: LogicalModelId, preset: TransportPreset): LogicalModelRoute | null {
  return MODEL_CATALOG[id][preset];
}

export function catalogEntry(id: LogicalModelId, routeKind: TransportPreset): SeatModelEntryV1 {
  const resolved = resolveCatalogRoute(id, routeKind);
  if (resolved === null) throw new Error(`Logical model ${id} has no ${routeKind} route.`);
  return Object.freeze({ runtime: resolved.runtime, model: resolved.model });
}

const AGY_NEON_XHIGH_ENTRY: SeatModelEntryV1 = Object.freeze({ runtime: 'agy', model: AGY_NEON_XHIGH_MODEL });

export const AGY_NEON_VARIANTS: readonly SeatModelEntryV1[] = Object.freeze([
  Object.freeze({ runtime: 'agy', model: 'gemini-4-neon-low' }),
  Object.freeze({ runtime: 'agy', model: 'gemini-4-neon-medium' }),
  catalogEntry('neon', 'native'),
  AGY_NEON_XHIGH_ENTRY,
]);

export const AGY_HELIUM_ENTRY: SeatModelEntryV1 = catalogEntry('helium', 'native');
export const AGY_HELIUM_VARIANTS: readonly SeatModelEntryV1[] = Object.freeze([
  Object.freeze({ runtime: 'agy', model: 'gemini-helium-low' }),
  Object.freeze({ runtime: 'agy', model: 'gemini-helium-medium' }),
  Object.freeze({ runtime: 'agy', model: 'gemini-helium-high' }),
  AGY_HELIUM_ENTRY,
]);

const OPENAI_CODEX_TARGET_LABELS = Object.freeze({
  astra: 'GPT-6.3 Astra',
});

export interface AgentTargetOverride {
  readonly model: string;
  readonly effort: string;
  readonly targetDescription: string;
}

function codexTargetOverride(id: keyof typeof OPENAI_CODEX_TARGET_LABELS, effort: string): AgentTargetOverride {
  const native = resolveCatalogRoute(id, 'native');
  if (native === null || native.runtime !== 'codex') throw new Error(`Missing native codex route for ${id}`);
  return Object.freeze({
    model: native.model,
    effort,
    targetDescription: `${OPENAI_CODEX_TARGET_LABELS[id]} at ${effort} reasoning`,
  });
}

// Per-agent Codex target overrides — the only model/effort remaps in the fleet.
// Every role carries an explicit target so Codex model/effort never drift with
// the Claude-side family default.
export const CATALOG_AGENT_TARGET_OVERRIDES: Readonly<Record<string, AgentTargetOverride>> = Object.freeze({
  explorer: codexTargetOverride('astra', 'medium'),
  'deep-reasoner': codexTargetOverride('astra', 'high'),
  'harness-evaluator': codexTargetOverride('astra', 'medium'),
});

/** Each runtime and model id that the catalog can launch. */
export function catalogRoutes(): readonly SeatModelEntryV1[] {
  return Object.values(MODEL_CATALOG).flatMap(entry => [entry.native, entry['google-ai-ultra'], entry.magpie])
    .flatMap(entry => entry === null ? [] : [Object.freeze({ runtime: entry.runtime, model: entry.model })]);
}

/** Check whether a model ID matches a known logical model entry in the catalog. */
export function catalogModelIds(): ReadonlySet<string> {
  const ids = new Set<string>(Object.values(PI_GOOGLE_AI_ULTRA_MODELS));
  for (const entry of Object.values(MODEL_CATALOG)) {
    if (entry.native !== null) ids.add(entry.native.model);
    if (entry['google-ai-ultra'] !== null) ids.add(entry['google-ai-ultra'].model);
    if (entry.magpie !== null) ids.add(entry.magpie.model);
  }
  for (const entry of [...AGY_NEON_VARIANTS, ...AGY_HELIUM_VARIANTS]) ids.add(entry.model);
  return ids;
}

/**
 * Resolve quota account from a configured runtime and model ID using the catalog rules.
 * Keeps free-form model IDs working (`gemini-*` on `agy` -> `agy_gemini`, `magpie/codex/*` -> `chatgpt`).
 */
export function catalogSeatAccount(seat: { readonly runtime: SeatRuntime; readonly model: string | null }): QuotaAccount | null {
  if (seat.runtime === 'claude') return 'claude';
  if (seat.runtime === 'codex' || (seat.runtime === 'pi' && seat.model?.startsWith(PI_CODEX_MODEL_PREFIX) === true)) {
    return 'chatgpt';
  }
  if (seat.runtime === 'agy' && seat.model !== null) {
    return seat.model.startsWith('gemini-') ? 'agy_gemini' : 'agy_other';
  }
  if (seat.runtime === 'pi' && seat.model?.startsWith(PI_GOOGLE_AI_ULTRA_PREFIX)) return 'google_ai_ultra';
  if (seat.model !== null) {
    for (const entry of Object.values(MODEL_CATALOG)) {
      if (entry.account === 'flash_api') continue;
      if ((entry.native?.runtime === seat.runtime && entry.native.model === seat.model)
        || (entry.magpie?.runtime === seat.runtime && entry.magpie.model === seat.model)) {
        return entry.account;
      }
    }
  }
  return null;
}
