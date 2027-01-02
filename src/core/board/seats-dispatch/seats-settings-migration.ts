// Current route validation and explicit retirement markers; no stored-config conversion.
import { isRecord } from '../../evidence/is-record';
import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../google-ai-ultra-models';
import { RETIRED_SEAT_MODELS } from '../seat-model-ids';
export const SEATS_CONFIG_UPDATE_ACTION = 'rh install --clean-reinstall';
export const RETIRED_AGY_PI_PROVIDER = 'magpie/agy-cli';
const RETIRED_ANTIGRAVITY_ACP_PROVIDER = 'antigravity-acp';
const RETIRED_GEMINI_PI_PROVIDERS = [RETIRED_AGY_PI_PROVIDER, RETIRED_ANTIGRAVITY_ACP_PROVIDER] as const;
export class SeatsConfigMigrationRequiredError extends Error {
  readonly code = 'seats_config_migration_required';
  readonly next_action = SEATS_CONFIG_UPDATE_ACTION;
  readonly field: string | null;
  constructor(field?: string, reason?: string) {
    super(field === undefined
      ? `The stored seats section is obsolete. Run ${SEATS_CONFIG_UPDATE_ACTION}.`
      : `The stored route at ${field} is obsolete${reason === undefined ? '' : `: ${reason}`}. Run ${SEATS_CONFIG_UPDATE_ACTION}.`);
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

export const requireCurrentRoute= (model: string, field: string): string => {
  if (RETIRED_SEAT_MODELS.has(model)) throw new SeatsConfigMigrationRequiredError(field, `the model ${model} is retired`);
  if (isRetiredGeminiPiProvider(model)) throw new SeatsConfigMigrationRequiredError(field, retiredGeminiPiReason(model));
  return model;
};


export const HISTORICAL_CONTROL_SEAT_IDS = ['orchestrator', 'council', 'planner'] as const;
export const isHistoricalControlSeat = (id: string): boolean => (HISTORICAL_CONTROL_SEAT_IDS as readonly string[]).includes(id);
export const RETIRED_SECTION_KEYS: readonly string[] = ['worker', 'worker-deep', 'worker-opus', 'worker-neon', 'worker-neon-deep', 'worker-light', 'worker-important', 'worker-important-fast', 'planner', 'custom', 'gatekeeper-deep', 'advisor'];
export const RETIRED_ROUTING_KEYS: readonly string[] = ['mode', 'hyper', 'important_deep', 'simple_deep', 'important_fast', 'simple_fast', 'codex_hyper_at_or_above_remaining', 'agy_saving_below_remaining', 'low_quota_explorer'];
export function hasRetiredOverrideNote(override: unknown): override is Record<string, unknown> {
  return isRecord(override) && Object.hasOwn(override, 'instruction');
}
