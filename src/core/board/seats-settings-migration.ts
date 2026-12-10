import { isRecord } from '../evidence/is-record';
import { PI_GOOGLE_AI_ULTRA_MODELS, PI_GOOGLE_AI_ULTRA_PREFIX, PI_GOOGLE_AI_ULTRA_PROVIDER } from './google-ai-ultra-models';

export const SEATS_CONFIG_UPDATE_ACTION = 'rh update';
export const RETIRED_AGY_PI_PROVIDER = 'magpie/agy-cli';
/** Retired by the owner on 2026-12-11: the provider puts the Google account at risk of a ban. */
export const RETIRED_ANTIGRAVITY_ACP_PROVIDER = 'antigravity-acp';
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

export const RETIRED_ADVISOR_TOOLS = ['schedule', 'tasks'] as const;
export type RetiredAdvisorTool = typeof RETIRED_ADVISOR_TOOLS[number];

export function isRetiredAdvisorTool(tool: unknown): tool is RetiredAdvisorTool {
  return typeof tool === 'string' && (RETIRED_ADVISOR_TOOLS as readonly string[]).includes(tool);
}

export type ReplaceRetiredAdvisorTools = (tools: readonly unknown[], field: string) => readonly string[];

export const requireCurrentAdvisorTools: ReplaceRetiredAdvisorTools = (_tools, field) => {
  throw new SeatsConfigMigrationRequiredError(field);
};

/**
 * Strip retired advisor tool grants (`schedule`, `tasks`) during `rh update`.
 * Fails closed when the stored list is malformed, unsorted, or becomes empty.
 */
export function migrateAdvisorTools(tools: readonly unknown[], field: string): readonly string[] {
  const items = tools.map((tool) => {
    if (typeof tool !== 'string' || tool.length === 0) {
      throw new Error(`seats_config_invalid: ${field}`);
    }
    return tool;
  });
  if (items.some((tool, index) => index > 0 && items[index - 1]! >= tool)) {
    throw new Error(`seats_config_invalid: ${field}`);
  }
  const kept = items.filter(tool => !isRetiredAdvisorTool(tool));
  if (kept.length === 0) {
    throw new Error(`seats_config_invalid: ${field}`);
  }
  return kept;
}

export function stripRetiredAdvisorTools(
  record: Record<string, unknown>,
  field = 'seats.advisor.tools',
  replace: ReplaceRetiredAdvisorTools = migrateAdvisorTools,
): Record<string, unknown> {
  const advisor = record.advisor;
  if (!isRecord(advisor) || !Array.isArray(advisor.tools) || !advisor.tools.some(isRetiredAdvisorTool)) {
    return record;
  }
  return { ...record, advisor: { ...advisor, tools: replace(advisor.tools, field) } };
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
