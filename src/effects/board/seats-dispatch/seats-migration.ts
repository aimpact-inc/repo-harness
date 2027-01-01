import { decodeEffectiveSeats } from '../../../core/board/seats-dispatch/seat-overrides';
import { DEFAULT_SEATS_CONFIG, decodeSeatsConfig, seatModelShapeValid, type SeatsConfigV1 } from '../../../core/board/seats-settings';
import { SEATS_CONFIG_UPDATE_ACTION, SeatsConfigMigrationBlockedError, isWorkerKey, migrateRoute, migrateStoredOverrides, migrateStoredSeats, type ReplaceRoute, type WorkerSeatRename } from '../../../core/board/seats-dispatch/seats-settings-migration';
import { isRecord } from '../../../core/evidence/is-record';
import { renderJsonObjectUpdate } from '../../../core/evidence/json-object-update';
import { mutateGlobalConfiguration } from '../../configuration/global-configuration';
import type { RuntimeTransactionContext } from '../../locking/runtime-transaction-lock';
import { checkSeatRoutingModels, liveSeatTerminals } from './seats-configuration';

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

/** Run only from update, under the global configuration transaction. */
export function migrateSeatsConfiguration(env: NodeJS.ProcessEnv, runtimeLock?: RuntimeTransactionContext, beforeWrite?: (path: string, text: string) => void,
  live: (id: string) => readonly string[] = id => liveSeatTerminals(id, env),
  onReplace: (change: string) => void = () => {}, platform: string = process.platform): boolean {
  const replace: ReplaceRoute = (model, field, replacement) => {
    const current = migrateRoute(model, field, replacement);
    if (current !== model) onReplace(`${field}: ${model} is now ${current}.`);
    return current;
  };
  return mutateGlobalConfiguration(env, config => {
    const stored = isRecord(config.seat_overrides) ? config.seat_overrides : {};
    const { section, renames } = isRecord(config.seats)
      ? migrateStoredSeats(config.seats, stored, DEFAULT_SEATS_CONFIG, replace, onReplace) : { section: config.seats, renames: [] };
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
