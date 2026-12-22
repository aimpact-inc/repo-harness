import { decodeEffectiveSeats } from '../../../core/board/seats-dispatch/seat-overrides';
import {
  DEFAULT_SEATS_CONFIG, INTRODUCED_ROUTING_DEFAULTS, ROUTING_CLASSES, decodeSeatsConfig, isBuiltinSeatId, isSeatId,
  mapLegacyAgySeats, migrateLegacySeatsRecord, seatModelShapeValid, stripRetiredSeatFleetRoles,
} from '../../../core/board/seats-settings';
import { mapLegacyAgySeatModels, migrateAgyPiRoute, SeatsConfigMigrationRequiredError, stripRetiredAdvisorSeat, stripRetiredOverrideNotes } from '../../../core/board/seats-dispatch/seats-settings-migration';
import { isRecord } from '../../../core/evidence/is-record';
import { renderJsonObjectUpdate } from '../../../core/evidence/json-object-update';
import { mutateGlobalConfiguration } from '../../configuration/global-configuration';
import type { RuntimeTransactionContext } from '../../locking/runtime-transaction-lock';
import { EFFORT_LEVELS } from '../../terminal/task-role-profiles';
import { checkSeatRoutingModels } from './seats-configuration';

function migrateSeatLayout(value: unknown): Record<string, unknown> | undefined {
  try {
    decodeSeatsConfig(value, true);
    return isRecord(value) ? value : undefined;
  } catch (error) {
    if (!(error instanceof SeatsConfigMigrationRequiredError) || !isRecord(value)) throw error;
  }
  const { orchestrator: _orchestrator, worker: _worker, custom: _custom, ...introduced } = DEFAULT_SEATS_CONFIG;
  const { record: legacyMigrated } = migrateLegacySeatsRecord(value);
  const stored = stripRetiredSeatFleetRoles(legacyMigrated);
  let routing = stored.routing;
  if (typeof routing === 'object' && routing !== null && ('mode' in routing || 'hyper' in routing)) {
    const row = routing as Record<string, unknown>;
    const keys = [...ROUTING_CLASSES, 'mode', 'low_quota_explorer', 'hyper'];
    const invalid = (): never => { throw new Error('seats_config_invalid'); };
    if (keys.some(key => !Object.hasOwn(row, key)) || Object.keys(row).some(key => !keys.includes(key))
      || (row.mode !== 'standard' && row.mode !== 'hyper')) invalid();
    const hyper = row.hyper as Record<string, unknown> | null;
    const targets = ['claude', 'advisor', 'codex'];
    if (typeof hyper !== 'object' || hyper === null || Array.isArray(hyper)
      || Object.keys(hyper).length !== targets.length || targets.some(key => !Object.hasOwn(hyper, key))) invalid();
    for (const target of targets) {
      const value = hyper![target] as Record<string, unknown> | null;
      if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length !== 2
        || !Object.hasOwn(value, 'model') || !Object.hasOwn(value, 'effort')
        || value.model !== null && !seatModelShapeValid(target === 'codex' ? 'codex' : 'claude', value.model)
        || value.effort !== null && !EFFORT_LEVELS.includes(value.effort as string)) invalid();
    }
    const { mode: _mode, hyper: _hyper, ...kept } = row;
    routing = { ...kept, claude_saving_below_remaining: DEFAULT_SEATS_CONFIG.routing.claude_saving_below_remaining };
  }
  if (typeof routing === 'object' && routing !== null && !Array.isArray(routing)) {
    const {
      codex_hyper_at_or_above_remaining: _codexHyper,
      agy_saving_below_remaining: _agySaving,
      ...kept
    } = routing as Record<string, unknown>;
    routing = { ...INTRODUCED_ROUTING_DEFAULTS, ...kept };
  }
  const base: Record<string, unknown> = { ...introduced, 'worker-deep': null, 'worker-neon-deep': null, 'worker-light': null, ...stored };
  // Sections without routing use the current default chains without the optional and custom seats that they do not configure.
  const legacyRoutingDefaults = {
    ...introduced.routing,
    ...Object.fromEntries(ROUTING_CLASSES.map(task => [
      task,
      introduced.routing[task].filter(id => isBuiltinSeatId(id) && base[id] !== null),
    ])),
  };
  const effectiveRouting = routing ?? legacyRoutingDefaults;
  return { ...base, routing: effectiveRouting };
}

/** Run only from update, under the global configuration transaction. */
export function migrateSeatsConfiguration(env: NodeJS.ProcessEnv, runtimeLock?: RuntimeTransactionContext, beforeWrite?: (path: string, text: string) => void): boolean {
  return mutateGlobalConfiguration(env, config => {
    const mappedSeats = isRecord(config.seats) ? mapLegacyAgySeats(config.seats, migrateAgyPiRoute) : config.seats;
    const overrides = isRecord(config.seat_overrides) ? stripRetiredOverrideNotes(stripRetiredAdvisorSeat(config.seat_overrides)) : config.seat_overrides;
    const mappedOverrides = isRecord(overrides)
      ? mapLegacyAgySeatModels(overrides, 'seat_overrides', Object.keys(overrides).filter(isSeatId), migrateAgyPiRoute)
      : overrides;
    const seats = migrateSeatLayout(mappedSeats);
    if (seats === config.seats && mappedOverrides === config.seat_overrides) return { value: false };
    const next = { ...config, ...(seats === undefined ? {} : { seats }),
      ...(mappedOverrides === undefined ? {} : { seat_overrides: mappedOverrides }) };
    const resolved = decodeEffectiveSeats(next, true);
    checkSeatRoutingModels(resolved.seats.routing);
    return { config: seats === mappedSeats ? next : { ...next, seats: resolved.base_seats }, value: true };
  }, { runtimeLock, beforeWrite, render: renderJsonObjectUpdate }).value;
}
