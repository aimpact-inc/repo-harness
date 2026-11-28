import { isRecord } from '../evidence/is-record';
import { PI_ANTIGRAVITY_ACP_MODELS, PI_ANTIGRAVITY_ACP_PREFIX } from './antigravity-acp-models';

export const SEATS_CONFIG_UPDATE_ACTION = 'rh update';
export const RETIRED_AGY_PI_PROVIDER = 'magpie/agy-cli';

export class SeatsConfigMigrationRequiredError extends Error {
  readonly code = 'seats_config_migration_required';
  readonly next_action = SEATS_CONFIG_UPDATE_ACTION;
  constructor(field?: string) {
    super(field === undefined
      ? `The stored seats section needs a one-shot migration. Run ${SEATS_CONFIG_UPDATE_ACTION}.`
      : `The stored route at ${field} needs a one-shot migration. Run ${SEATS_CONFIG_UPDATE_ACTION}.`);
  }
}

export function isRetiredAgyPiModel(model: unknown): model is `${typeof RETIRED_AGY_PI_PROVIDER}/${string}` {
  return typeof model === 'string' && model.startsWith(`${RETIRED_AGY_PI_PROVIDER}/`);
}

export function migrateAgyPiRoute(model: string, field: string): string {
  if (model === RETIRED_AGY_PI_PROVIDER) return PI_ANTIGRAVITY_ACP_PREFIX.slice(0, -1);
  const target = `${PI_ANTIGRAVITY_ACP_PREFIX}${model.slice(RETIRED_AGY_PI_PROVIDER.length + 1)}`;
  if (!Object.values(PI_ANTIGRAVITY_ACP_MODELS).some(id => id === target)) {
    throw new Error(`No Antigravity ACP model maps to ${field}. Select a supported model in that field, then retry ${SEATS_CONFIG_UPDATE_ACTION}.`);
  }
  return target;
}

export type ReplaceLegacyAgyRoute = (model: string, field: string) => string;

export const requireCurrentAgyRoute: ReplaceLegacyAgyRoute = (_model, field) => {
  throw new SeatsConfigMigrationRequiredError(field);
};

export function mapLegacyAgySeatModels(record: Record<string, unknown>, section: string, ids: readonly string[], replace: ReplaceLegacyAgyRoute): Record<string, unknown> {
  let next: Record<string, unknown> | undefined;
  for (const id of ids) {
    const seat = record[id];
    if (!isRecord(seat) || seat.runtime !== 'pi' || !isRetiredAgyPiModel(seat.model)) continue;
    next ??= { ...record };
    next[id] = { ...seat, model: replace(seat.model, `${section}.${id}.model`) };
  }
  return next ?? record;
}
