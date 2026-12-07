import { isRecord } from '../evidence/is-record';
import { PI_ANTIGRAVITY_ACP_MODELS, PI_ANTIGRAVITY_ACP_PREFIX } from './antigravity-acp-models';

export const SEATS_CONFIG_UPDATE_ACTION = 'rh update';
export const RETIRED_AGY_PI_PROVIDER = 'magpie/agy-cli';

export class SeatsConfigMigrationRequiredError extends Error {
  readonly code = 'seats_config_migration_required';
  readonly next_action = SEATS_CONFIG_UPDATE_ACTION;
  readonly field: string | null;
  constructor(field?: string) {
    super(field === undefined
      ? `The stored seats section needs a one-shot migration. Run ${SEATS_CONFIG_UPDATE_ACTION}.`
      : `The stored route at ${field} needs a one-shot migration. Run ${SEATS_CONFIG_UPDATE_ACTION}.`);
    this.field = field ?? null;
  }
}

export function isRetiredAgyPiModel(model: unknown): model is `${typeof RETIRED_AGY_PI_PROVIDER}/${string}` {
  return typeof model === 'string' && model.startsWith(`${RETIRED_AGY_PI_PROVIDER}/`);
}

export function migrateAgyPiRoute(model: string, field: string): string {
  if (model === RETIRED_AGY_PI_PROVIDER) return PI_ANTIGRAVITY_ACP_PREFIX.slice(0, -1);
  if (model === 'gemini-app/gemini-neon' || model === 'magpie/google/gemini-4-neon') return PI_ANTIGRAVITY_ACP_MODELS.neon;
  if (!isRetiredAgyPiModel(model)) return model;
  const target = `${PI_ANTIGRAVITY_ACP_PREFIX}${model.slice(RETIRED_AGY_PI_PROVIDER.length + 1)}`;
  if (!Object.values(PI_ANTIGRAVITY_ACP_MODELS).some(id => id === target)) {
    throw new Error(`No Antigravity ACP model maps to ${field}. Select a supported model in that field, then retry ${SEATS_CONFIG_UPDATE_ACTION}.`);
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
  if (model === RETIRED_AGY_PI_PROVIDER || isRetiredAgyPiModel(model)) throw new SeatsConfigMigrationRequiredError(field);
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
