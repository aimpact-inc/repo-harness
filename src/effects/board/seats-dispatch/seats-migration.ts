import { applySeatOverrideToConfig, decodeEffectiveSeats, SeatOverrideValidationError, type SeatRouteOverrideV1 } from '../../../core/board/seats-dispatch/seat-overrides';
import { DEFAULT_SEAT_CANDIDATES, DEFAULT_SEATS_CONFIG, decodeSeatsConfig, seatHostId, seatModelShapeValid, unavailablePiSeat, type PiSubAgentModels, type SeatConfigV1, type SeatsConfigV1 } from '../../../core/board/seats-settings';
import { SEATS_CONFIG_UPDATE_ACTION, SeatsConfigMigrationBlockedError, isRetiredFleetRole, isRetiredGeminiPiProvider, isWorkerKey, migrateRoute, migrateStoredOverrides, migrateStoredSeats, type NoteChange, type ReplaceRoute, type WorkerSeatRename } from '../../../core/board/seats-dispatch/seats-settings-migration';
import { SEAT_POOL_REASONS, piUltraSeatRestriction } from '../../../core/board/seats-dispatch/seat-pool';
import { isRetiredSeatModel } from '../../../core/board/seat-model-ids';
import { isRecord } from '../../../core/evidence/is-record';
import { renderJsonObjectUpdate } from '../../../core/evidence/json-object-update';
import { mutateGlobalConfiguration } from '../../configuration/global-configuration';
import type { RuntimeTransactionContext } from '../../locking/runtime-transaction-lock';
import { hasInheritedZaiKey } from '../../pi-host-probe';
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

/** The seat that a launch uses: with the active owner route of the orchestrator, or null when that route does not fit the seat. */
function withOwnerRoute(seat: SeatConfigV1, override: unknown): SeatConfigV1 | null {
  if (!isRecord(override) || override.active === false) return seat;
  try {
    return applySeatOverrideToConfig('orchestrator', seat, override as unknown as SeatRouteOverrideV1);
  } catch (error) {
    if (error instanceof SeatOverrideValidationError) return null;
    throw error;
  }
}

interface OrchestratorMove {
  readonly seat: SeatConfigV1;
  readonly fits: boolean;
  /** The sub-agents that the new route can start. */
  readonly fleet?: SeatConfigV1['fleet'];
}

/** The default route for a retired orchestrator model: a host that is on, and one that can hold the owner route and start here where possible. */
function orchestratorDefault(config: Record<string, unknown>, section: Record<string, unknown>, stored: Record<string, unknown>, override: unknown, host: { readonly zaiEnvAuth: boolean; readonly platform: string }, note: NoteChange): OrchestratorMove {
  // A later update step removes the retired docs settings from this section, so the full decoder can still refuse it here.
  const enabled: readonly unknown[] = isRecord(config.agents) && Array.isArray(config.agents.enabled) ? config.agents.enabled : enabledRuntimesOf({});
  const isOn = ({ runtime }: SeatConfigV1): boolean => enabled.includes(seatHostId(runtime));
  const all = DEFAULT_SEAT_CANDIDATES.orchestrator;
  const candidates = all.some(isOn) ? all.filter(isOn) : all;
  // A malformed seat gets its error from the decoder.
  if (!Array.isArray(stored.tools) || !Array.isArray(stored.fleet)) return { seat: candidates[0]!, fits: true };
  const { tools, fleet } = { ...stored, fleet: stored.fleet.filter(role => !isRetiredFleetRole('orchestrator', role)) } as unknown as SeatConfigV1;
  const piSubAgentModels = isRecord(section.pi_sub_agent_models) ? section.pi_sub_agent_models as PiSubAgentModels : undefined;
  const off = isRecord(section.routing) && Array.isArray(section.routing.unavailable_pi_providers) ? section.routing.unavailable_pi_providers : [];
  const unavailable_pi_providers = off.filter((provider): provider is string => typeof provider === 'string')
    .map(provider => isRetiredGeminiPiProvider(provider) ? migrateRoute(provider, 'seats.routing.unavailable_pi_providers') : provider);
  const routes = candidates.map(seat => {
    const launched = withOwnerRoute({ ...seat, tools, fleet }, override);
    const launch = launched ?? { ...seat, fleet };
    const restriction = piUltraSeatRestriction(launch, { ...host, piSubAgentModels });
    // Another sub-agent list does not help a seat that is blocked.
    const blocked = restriction === 'pi_ultra_sandbox_required' ? SEAT_POOL_REASONS[restriction] : unavailablePiSeat(launch, { unavailable_pi_providers });
    return { seat, fits: launched !== null, restriction, blocked };
  });
  const { seat, fits, restriction, blocked } = routes.find(route => route.fits && route.blocked === null) ?? routes.find(route => route.fits) ?? routes[0]!;
  if (!isOn(seat)) note(`No host that is on has a default route for the orchestrator seat. Its saved route now uses ${seat.runtime}, which is off. Turn that host on, or select another route.`);
  if (blocked !== null) note(`The orchestrator seat cannot start: ${blocked}. Select another route.`);
  if (blocked !== null || restriction === null) return { seat, fits };
  note(`seats.orchestrator.fleet: ${fleet.join(', ')} is removed. ${SEAT_POOL_REASONS[restriction]}.`);
  return { seat, fits, fleet: [] };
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
    const saved = isRecord(config.seat_overrides) ? config.seat_overrides : {};
    const lead = isRecord(config.seats) && isRecord(config.seats.orchestrator) ? config.seats.orchestrator : undefined;
    const move: OrchestratorMove = isRecord(config.seats) && lead !== undefined && isRetiredSeatModel(lead.model as string)
      ? orchestratorDefault(config, config.seats, lead, saved.orchestrator, { zaiEnvAuth: hasInheritedZaiKey(env), platform }, onReplace) : { seat: DEFAULT_SEATS_CONFIG.orchestrator, fits: true };
    const stored = move.fits ? saved : Object.fromEntries(Object.entries(saved).filter(([id]) => id !== 'orchestrator'));
    if (!move.fits) onReplace('seat_overrides.orchestrator is removed, because the new route of the orchestrator seat cannot enforce its limits there.');
    const seatsIn = move.fleet === undefined ? config.seats : { ...config.seats as Record<string, unknown>, orchestrator: { ...lead, fleet: move.fleet } };
    const { section, renames } = isRecord(seatsIn)
      ? migrateStoredSeats(seatsIn, stored, { ...DEFAULT_SEATS_CONFIG, orchestrator: move.seat }, replace, onReplace) : { section: config.seats, renames: [] };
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
