import { isRecord } from '../../evidence/is-record';
import { PI_GOOGLE_AI_ULTRA_MODELS, PI_GOOGLE_AI_ULTRA_PREFIX, PI_GOOGLE_AI_ULTRA_PROVIDER } from '../google-ai-ultra-models';

export const SEATS_CONFIG_UPDATE_ACTION = 'rh update';
export const RETIRED_AGY_PI_PROVIDER = 'magpie/agy-cli';
/** Retired by the owner on 2026-12-11: the provider puts the Google account at risk of a ban. */
const RETIRED_ANTIGRAVITY_ACP_PROVIDER = 'antigravity-acp';
const RETIRED_GEMINI_PI_PROVIDERS = [RETIRED_AGY_PI_PROVIDER, RETIRED_ANTIGRAVITY_ACP_PROVIDER] as const;

export class SeatsConfigMigrationRequiredError extends Error {
  readonly code = 'seats_config_migration_required';
  readonly next_action = SEATS_CONFIG_UPDATE_ACTION;
  readonly field: string | null;
  constructor(field?: string, reason?: string) {
    super(field === undefined
      ? `The stored seats section needs a one-shot migration. Run ${SEATS_CONFIG_UPDATE_ACTION}.`
      : `The stored route at ${field} needs a one-shot migration${reason === undefined ? '' : `: ${reason}`}. Run ${SEATS_CONFIG_UPDATE_ACTION}.`);
    this.field = field ?? null;
  }
}

/** A Pi model of a retired Gemini provider: `magpie/agy-cli/<model>` or `antigravity-acp/<model>`. */
export function isRetiredGeminiPiModel(model: unknown): boolean {
  return typeof model === 'string' && RETIRED_GEMINI_PI_PROVIDERS.some(provider => model.startsWith(`${provider}/`));
}

/** A retired Gemini Pi provider or one of its models, as `seats.routing.unavailable_pi_providers` can hold it. */
export function isRetiredGeminiPiProvider(value: unknown): boolean {
  return RETIRED_GEMINI_PI_PROVIDERS.some(provider => value === provider) || isRetiredGeminiPiModel(value);
}

function retiredGeminiPiReason(model: string): string | undefined {
  return model === RETIRED_ANTIGRAVITY_ACP_PROVIDER || model.startsWith(`${RETIRED_ANTIGRAVITY_ACP_PROVIDER}/`)
    ? `${model} uses the retired ${RETIRED_ANTIGRAVITY_ACP_PROVIDER} Pi provider; Pi reaches Gemini only through ${PI_GOOGLE_AI_ULTRA_PROVIDER}`
    : undefined;
}

export function migrateAgyPiRoute(model: string, field: string): string {
  if (RETIRED_GEMINI_PI_PROVIDERS.some(provider => model === provider)) return PI_GOOGLE_AI_ULTRA_PROVIDER;
  if (model === 'gemini-app/gemini-neon' || model === 'magpie/google/gemini-4-neon') return PI_GOOGLE_AI_ULTRA_MODELS.neon;
  const provider = RETIRED_GEMINI_PI_PROVIDERS.find(retired => model.startsWith(`${retired}/`));
  if (provider === undefined) return model;
  const target = `${PI_GOOGLE_AI_ULTRA_PREFIX}${model.slice(provider.length + 1)}`;
  if (!Object.values(PI_GOOGLE_AI_ULTRA_MODELS).some(id => id === target)) {
    throw new Error(`No ${PI_GOOGLE_AI_ULTRA_PROVIDER} model maps to ${field} (${model}). Select a supported model in that field, then retry ${SEATS_CONFIG_UPDATE_ACTION}.`);
  }
  return target;
}

export type ReplaceLegacyAgyRoute = (model: string, field: string) => string;

/** The product has no advisor seat. `rh update` drops a stored one from `seats` and `seat_overrides`; a read refuses it. */
export function stripRetiredAdvisorSeat(record: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(record, 'advisor')) return record;
  const { advisor: _advisor, ...kept } = record;
  return kept;
}

/** A route change needs no note. `rh update` drops a stored one from each `seat_overrides` entry; a read refuses it. */
export function hasRetiredOverrideNote(override: unknown): override is Record<string, unknown> {
  return isRecord(override) && Object.hasOwn(override, 'instruction');
}

export function stripRetiredOverrideNotes(overrides: Record<string, unknown>): Record<string, unknown> {
  if (!Object.values(overrides).some(hasRetiredOverrideNote)) return overrides;
  return Object.fromEntries(Object.entries(overrides).map(([id, override]) => {
    if (!hasRetiredOverrideNote(override)) return [id, override];
    const { instruction: _instruction, ...kept } = override;
    return [id, kept];
  }));
}

export const requireCurrentAgyRoute: ReplaceLegacyAgyRoute = (model, field) => {
  if (isRetiredGeminiPiProvider(model)) throw new SeatsConfigMigrationRequiredError(field, retiredGeminiPiReason(model));
  return model;
};

export function mapLegacyAgySeatModels(record: Record<string, unknown>, section: string, ids: readonly string[], replace: ReplaceLegacyAgyRoute): Record<string, unknown> {
  let next: Record<string, unknown> | undefined;
  for (const id of ids) {
    const seat = record[id];
    if (!isRecord(seat) || seat.runtime !== 'pi' || typeof seat.model !== 'string' || seat.model === RETIRED_AGY_PI_PROVIDER) continue;
    const model = replace(seat.model, `${section}.${id}.model`);
    if (model === seat.model) continue;
    next ??= { ...record };
    next[id] = { ...seat, model };
  }
  return next ?? record;
}
