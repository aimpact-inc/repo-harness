import { applySeatOverrideToConfig, decodeEffectiveSeats, SeatOverrideValidationError, type SeatRouteOverrideV1 } from '../../../core/board/seats-dispatch/seat-overrides';
import { DEFAULT_SEAT_CANDIDATES, DEFAULT_SEATS_CONFIG, decodeSeatsConfig, seatHostId, seatModelShapeValid, type SeatConfigV1, type SeatsConfigV1 } from '../../../core/board/seats-settings';
import { SEATS_CONFIG_UPDATE_ACTION, SeatsConfigMigrationBlockedError, isWorkerKey, migrateRoute, migrateStoredOverrides, migrateStoredSeats, type ReplaceRoute, type WorkerSeatRename } from '../../../core/board/seats-dispatch/seats-settings-migration';
import { isRetiredSeatModel } from '../../../core/board/seat-model-ids';
import { isRecord } from '../../../core/evidence/is-record';
import { renderJsonObjectUpdate } from '../../../core/evidence/json-object-update';
import { mutateGlobalConfiguration } from '../../configuration/global-configuration';
import type { RuntimeTransactionContext } from '../../locking/runtime-transaction-lock';
import { checkSeatRoutingModels, enabledRuntimesOf, liveSeatTerminals } from './seats-configuration';

/** The board reads a worker by its seat label, so a rename under a live terminal would hide that worker. */
function assertNoLiveRenamedWorker(renames: readonly WorkerSeatRename[], live: (id: string) => readonly string[]): void {
  const terminals = renames.flatMap(({ from }) => live(from).map(address => `${from} (${address})`));
  if (terminals.length > 0) {
    throw new SeatsConfigMigrationBlockedError(`The worker seats get new ids, and these worker terminals still use an old id: ${terminals.join(', ')}. Let them finish or close them, then run ${SEATS_CONFIG_UPDATE_ACTION} again.`);
  }
}

/** A worker seat has no owner route any more, so a model that only an owner route may use has no place in the new section. */
function assertWorkerRoutesMove(overrides: Record<string, unknown>, workers: SeatsConfigV1['workers'], renames: readonly WorkerSeatRename[]): void {
  for (const [id, override] of Object.entries(overrides)) {
    if (!isWorkerKey(id) || !isRecord(override) || override.active === false) continue;
    const seat = workers[renames.find(({ from }) => from === id)?.to ?? id];
    if (seat === undefined || seat.model === null || seatModelShapeValid(seat.runtime, seat.model)) continue;
    throw new SeatsConfigMigrationBlockedError(`The owner route of the stored worker seat ${id} uses a model that a worker seat cannot have. Remove seat_overrides.${id} from ~/.repo-harness/config.json, then run ${SEATS_CONFIG_UPDATE_ACTION} again.`);
  }
}

/** An active owner route of the orchestrator must fit the seat that replaces a retired one. */
function ownerRouteFits(seat: SeatConfigV1, override: unknown): boolean {
  if (!isRecord(override) || override.active === false) return true;
  try {
    applySeatOverrideToConfig('orchestrator', seat, override as unknown as SeatRouteOverrideV1);
    return true;
  } catch (error) {
    if (error instanceof SeatOverrideValidationError) return false;
    throw error;
  }
}

/** The default route for a retired orchestrator model: a host that is on, and one that can hold the owner route where possible. */
function orchestratorDefault(config: Record<string, unknown>, stored: unknown, override: unknown): { readonly seat: SeatConfigV1; readonly fits: boolean } {
  // A later update step removes the retired docs settings from this section, so the full decoder can still refuse it here.
  const enabled: readonly unknown[] = isRecord(config.agents) && Array.isArray(config.agents.enabled) ? config.agents.enabled : enabledRuntimesOf({});
  const all = DEFAULT_SEAT_CANDIDATES.orchestrator;
  const on = all.filter(({ runtime }) => enabled.includes(seatHostId(runtime)));
  const candidates = on.length > 0 ? on : all;
  // A malformed seat gets its error from the decoder.
  if (!isRecord(stored) || !Array.isArray(stored.tools) || !Array.isArray(stored.fleet)) return { seat: candidates[0]!, fits: true };
  const { tools, fleet } = stored as unknown as SeatConfigV1;
  const seat = candidates.find(candidate => ownerRouteFits({ ...candidate, tools, fleet }, override));
  return { seat: seat ?? candidates[0]!, fits: seat !== undefined };
}

/** Run only from update, under the global configuration transaction. */
export function migrateSeatsConfiguration(env: NodeJS.ProcessEnv, runtimeLock?: RuntimeTransactionContext, beforeWrite?: (path: string, text: string) => void,
  live: (id: string) => readonly string[] = id => liveSeatTerminals(id, env),
  onReplace: (change: string) => void = () => {}): boolean {
  const replace: ReplaceRoute = (model, field, replacement) => {
    const current = migrateRoute(model, field, replacement);
    if (current !== model) onReplace(`${field}: ${model} is now ${current}.`);
    return current;
  };
  return mutateGlobalConfiguration(env, config => {
    const saved = isRecord(config.seat_overrides) ? config.seat_overrides : {};
    const lead = isRecord(config.seats) && isRecord(config.seats.orchestrator) ? config.seats.orchestrator : undefined;
    const orchestrator = isRetiredSeatModel(lead?.model as string) ? orchestratorDefault(config, lead, saved.orchestrator) : { seat: DEFAULT_SEATS_CONFIG.orchestrator, fits: true };
    const stored = orchestrator.fits ? saved : Object.fromEntries(Object.entries(saved).filter(([id]) => id !== 'orchestrator'));
    if (!orchestrator.fits) onReplace('seat_overrides.orchestrator is removed, because the new route of the orchestrator seat cannot enforce its limits there.');
    const { section, renames } = isRecord(config.seats)
      ? migrateStoredSeats(config.seats, stored, { ...DEFAULT_SEATS_CONFIG, orchestrator: orchestrator.seat }, replace, onReplace) : { section: config.seats, renames: [] };
    const overrides = isRecord(config.seat_overrides) ? migrateStoredOverrides(stored, replace) : config.seat_overrides;
    const next = { ...config, ...(section === undefined ? {} : { seats: section }), ...(overrides === undefined ? {} : { seat_overrides: overrides }) };
    if (section === config.seats && overrides === config.seat_overrides) {
      // An unchanged override is not checked here: a cloud host keeps one that its runtimes refuse.
      decodeSeatsConfig(section, true);
      return { value: false };
    }
    const { seats } = decodeEffectiveSeats(next, true);
    checkSeatRoutingModels(seats.routing);
    assertWorkerRoutesMove(stored, seats.workers, renames);
    assertNoLiveRenamedWorker(renames, live);
    for (const { from, to } of renames) onReplace(`Worker seat ${from} is now ${to}, also in its routes.`);
    return { config: next, value: true };
  }, { runtimeLock, beforeWrite, render: renderJsonObjectUpdate }).value;
}
