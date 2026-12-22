import { isRecord } from '../../evidence/is-record';
import { PI_GOOGLE_AI_ULTRA_LOGIN_COMMAND, PI_GOOGLE_AI_ULTRA_PREFIX, PI_GOOGLE_AI_ULTRA_PROVIDER } from '../google-ai-ultra-models';
import { modelFamily } from '../../review/model-family';
import { isSeatSandboxSupportedPlatform } from '../../security/seat-sandbox';
import { SEAT_RECOMMENDED_MODELS, WORKER_MODELS, checkedModelsForSeat, isWorkerModel } from '../recommended-models';
import { EFFORT_LEVELS, splitAgyModel } from '../seat-model-ids';
import { applySeatOverrideToConfig, SeatOverrideValidationError, type SeatOverridesV1 } from './seat-overrides';
import { disabledAgySeat, EMPTY_UNAVAILABLE_DEFAULTS, seatAccount, seatRoutingBlocked, unavailableDefaultSeatReason, type SeatAccountQuotas, type UnavailableDefaultSeats } from './seat-routing';
import { DEFAULT_SEAT_CANDIDATES, DEFAULT_SEATS_CONFIG, PI_SUB_AGENT_DEFAULTS, RETIRED_SEAT_MODELS, ROLE_SEAT_IDS, SEAT_RUNTIMES, getSeatConfig, isSeatScaffoldSubAgent, isWorkerSeat, piSubAgentModel, seatConfigField, seatHostId, seatModelShapeValid, unavailablePiSeat, workerSeatIds, type PiSubAgentModels, type RoleSeatId, type SeatConfigV1, type SeatId, type SeatModelEntryV1, type SeatRoutingV1, type SeatRuntime, type SeatsConfigV1, type WorkerSeatId } from '../seats-settings';

export { EMPTY_UNAVAILABLE_DEFAULTS, unavailableDefaultSeatReason, type UnavailableDefaultSeats };

export const AGY_MINIMUM_VERSION = '1.5.8';
export const SEAT_POOL_STALE_MS = 15 * 60_000;
export const SEAT_POOL_KIND = 'seat_pool' as const;
export const SEAT_POOL_QUOTA_HINT = 'Run rh quota for account and route state.';

export const SEAT_POOL_REASONS = {
  available: 'Listed by the runtime or verified Pi provider',
  pi_on_path: 'pi on PATH; provider not checked',
  provider_missing: 'Pi provider is not installed',
  not_installed: 'Runtime not found on PATH',
  signed_out: 'Runtime signed out',
  not_listed: 'Model missing from the runtime catalog',
  disabled: 'Model disabled by the runtime',
  provider_unavailable: 'Provider marked unavailable in seats.routing.unavailable_pi_providers',
  pi_ultra_sandbox_required: 'Google AI Ultra Pi seats require a macOS or Linux OS seat sandbox',
  pi_ultra_fleet_unsupported: 'Google AI Ultra Pi fleets require the built-in Z.ai explorer model and an inherited ZAI_API_KEY',
  unknown: 'Runtime or catalog check failed',
  outside_recommendations: 'Configured model is outside this seat’s recommendations',
  no_model: 'No explicit model is configured',
} as const;

type SeatPoolReason = keyof typeof SEAT_POOL_REASONS;
export type PiUltraSeatRestriction = 'pi_ultra_sandbox_required' | 'pi_ultra_fleet_unsupported';
type ModelStatus = Exclude<SeatPoolReason, 'outside_recommendations' | 'no_model'>;
const available = (status: SeatPoolReason): boolean => status === 'available';

type SeatModelRoute = Pick<SeatConfigV1, 'runtime' | 'model'> & Partial<Pick<SeatConfigV1, 'fleet'>>;

interface PiUltraEligibility {
  readonly platform?: string;
  readonly zaiEnvAuth?: boolean;
  readonly piSubAgentModels?: PiSubAgentModels;
}

export function piUltraSeatRestriction(route: SeatModelRoute, { platform, zaiEnvAuth, piSubAgentModels }: PiUltraEligibility = {}): PiUltraSeatRestriction | null {
  if (route.runtime !== 'pi' || route.model?.startsWith(PI_GOOGLE_AI_ULTRA_PREFIX) !== true) return null;
  if (platform !== undefined && !isSeatSandboxSupportedPlatform(platform)) return 'pi_ultra_sandbox_required';
  const unsupported = route.fleet?.some(role => !zaiEnvAuth || !isSeatScaffoldSubAgent(role)
    || piSubAgentModel(role, piSubAgentModels) !== PI_SUB_AGENT_DEFAULTS.explorer.model);
  return unsupported ? 'pi_ultra_fleet_unsupported' : null;
}

const installHints = { claude: 'Install Claude Code and add claude to PATH.', codex: 'Install Codex and add codex to PATH.', pi: 'Install Pi and add pi to PATH.', agy: `Install a stable agy release of ${AGY_MINIMUM_VERSION} or later.` };
const loginHints = { claude: 'Run claude auth login.', codex: 'Run codex login.', pi: 'Set ZAI_API_KEY for Pi.', agy: 'Sign in through agy.' };

const GOOGLE_AI_ULTRA_LOGIN_HINT = `Run ${PI_GOOGLE_AI_ULTRA_LOGIN_COMMAND} (or /login ${PI_GOOGLE_AI_ULTRA_PROVIDER} in pi); sign-in expires every 7 days and is per machine.`;

function entryHint(runtime: SeatRuntime, status: ModelStatus, model?: string | null): string | null {
  switch (status) {
    case 'not_installed': return installHints[runtime];
    case 'signed_out': return runtime === 'pi' && model?.startsWith(PI_GOOGLE_AI_ULTRA_PREFIX) ? GOOGLE_AI_ULTRA_LOGIN_HINT : loginHints[runtime];
    case 'unknown': return 'Run rh seats pool again.';
    case 'not_listed':
    case 'disabled': return 'Choose another recommended model.';
    default: return null;
  }
}

const INSTALLATIONS = ['available', 'not_installed', 'unknown'] as const;
const SIGN_IN_STATES = ['logged_in', 'logged_out', 'unknown', 'not_checked'] as const;
const CATALOG_STATES = ['ok', 'unauthenticated', 'unknown', 'not_checked'] as const;

export interface SeatPoolRuntimeV1 {
  readonly id: SeatRuntime;
  readonly installation: typeof INSTALLATIONS[number];
  readonly sign_in: typeof SIGN_IN_STATES[number];
  readonly models: typeof CATALOG_STATES[number];
}

/** Child projection. Catalog detail is limited to the model ids and the disabled bit. */
export type PiProviderStatus = 'available' | 'signed_out' | 'provider_missing' | 'unknown';

export interface SeatPoolProbe extends SeatPoolRuntimeV1 {
  readonly platform?: string;
  readonly zaiEnvAuth?: boolean;
  readonly piProviders?: Readonly<Partial<Record<string, PiProviderStatus>>>;
  readonly listed: readonly { readonly id: string; readonly disabled: boolean }[];
}

interface PoolEntry extends SeatModelEntryV1 {
  readonly status: ModelStatus;
  readonly reason: string;
  readonly hint: string | null;
  readonly account: ReturnType<typeof seatAccount>;
  readonly family: ReturnType<typeof modelFamily>;
  readonly selector?: 'owner';
}

interface ConfiguredModel {
  readonly field: string;
  readonly table_entry: boolean;
  readonly in_pool: boolean;
  readonly reason: SeatPoolReason;
}

interface SeatPoolRow {
  readonly seat: RoleSeatId;
  readonly configured: ConfiguredModel;
  readonly pool: readonly PoolEntry[];
  readonly excluded: readonly PoolEntry[];
}

/** One model that a worker seat can run. `known` is false for a model that a runtime lists and the catalog does not have. */
export interface WorkerModelV1 extends Omit<PoolEntry, 'effort' | 'selector'> {
  readonly known: boolean;
  /** Empty when the runtime did not report an effort for the model. */
  readonly efforts: readonly string[];
}

interface WorkerRow {
  readonly seat: WorkerSeatId;
  readonly configured: ConfiguredModel;
}

export interface SeatPoolV1 {
  readonly protocol: 2;
  readonly kind: typeof SEAT_POOL_KIND;
  readonly collected_at: string;
  readonly runtimes: readonly SeatPoolRuntimeV1[];
  /** One list for all worker seats. The setup sorts it into the tiers. */
  readonly models: readonly WorkerModelV1[];
  readonly seats: readonly SeatPoolRow[];
  readonly workers: readonly WorkerRow[];
  readonly quota_hint: typeof SEAT_POOL_QUOTA_HINT;
}

export type SeatPoolCacheV1 = { readonly status: 'ready' | 'stale'; readonly report: SeatPoolV1 };

function publicRuntime(probe: SeatPoolRuntimeV1): SeatPoolRuntimeV1 {
  return { id: probe.id, installation: probe.installation, sign_in: probe.sign_in, models: probe.models };
}

export function emptySeatPoolProbe(id: SeatRuntime, installation: SeatPoolRuntimeV1['installation']): SeatPoolProbe {
  return { id, installation, sign_in: 'not_checked', models: 'not_checked', listed: [] };
}

export function catalogProbeModelIds(runtime: SeatRuntime): ReadonlySet<string> {
  return new Set([...Object.values(SEAT_RECOMMENDED_MODELS).flat(), ...WORKER_MODELS, ...RETIRED_SEAT_MODELS]
    .filter(entry => entry.runtime === runtime).map(entry => entry.model));
}

export const MAGPIE_EXTENSION_PATH = 'extensions/magpie.ts';
const MAGPIE_MISSING = `Magpie extension missing. Checked ${MAGPIE_EXTENSION_PATH} under PI_CODING_AGENT_DIR when set, otherwise under the default Pi agent directory. Set seats.routing.unavailable_pi_providers to mark this provider unavailable.`;

function runtimeStatus(probe: SeatPoolProbe): ModelStatus {
  if (probe.installation !== 'available') return probe.installation;
  if (probe.id === 'pi') return 'pi_on_path';
  if (probe.sign_in === 'logged_out' || probe.models === 'unauthenticated') return 'signed_out';
  return probe.sign_in === 'logged_in' ? 'available' : 'unknown';
}

function modelStatus(entry: SeatModelRoute, probe: SeatPoolProbe, routing: SeatsConfigV1['routing'], checkCatalog: boolean, piSubAgentModels?: PiSubAgentModels): ModelStatus {
  const status = runtimeStatus(probe);
  if (status === 'pi_on_path') {
    const restriction = piUltraSeatRestriction(entry, { platform: probe.platform, zaiEnvAuth: probe.zaiEnvAuth, piSubAgentModels });
    if (restriction !== null) return restriction;
    if (unavailablePiSeat(entry, routing) !== null) return 'provider_unavailable';
    const provider = entry.model?.split('/', 1)[0];
    const providers = probe.piProviders;
    return providers !== undefined && provider !== undefined && Object.hasOwn(providers, provider) ? providers[provider]! : 'unknown';
  }
  if (status !== 'available') return status;
  if (!checkCatalog) return status;
  if (probe.models !== 'ok') return 'unknown';
  const model = probe.listed.find(item => item.id === entry.model);
  if (model === undefined) return 'not_listed';
  return model.disabled ? 'disabled' : 'available';
}

function runtimeProbe(probes: readonly SeatPoolProbe[], id: SeatRuntime): SeatPoolProbe {
  return probes.find(probe => probe.id === id) ?? emptySeatPoolProbe(id, 'unknown');
}

function availabilityBlock(id: SeatId, runtime: SeatRuntime, status: ModelStatus, model?: string | null): string | null {
  if (available(status)) return null;
  const hint = entryHint(runtime, status, model);
  return `${runtime}: ${SEAT_POOL_REASONS[status]}. See ${seatConfigField(id, 'model')}.${hint === null ? '' : ` ${hint}`}`;
}

export function seatRuntimeBlock(id: SeatId, runtime: SeatRuntime, probes: readonly SeatPoolProbe[]): string | null {
  const status = runtimeStatus(runtimeProbe(probes, runtime));
  return status === 'pi_on_path' ? null : availabilityBlock(id, runtime, status);
}

/** Launch and dispatch share the live status. Free ids get the runtime check and stay out of the result. */
export function seatModelBlock(id: SeatId, seat: SeatConfigV1, seats: SeatsConfigV1, probes: readonly SeatPoolProbe[]): string | null {
  const probe = runtimeProbe(probes, seat.runtime);
  const checked = checkedModelsForSeat(id).some(entry => entry.model === seat.model && entry.runtime === seat.runtime);
  const retired = RETIRED_SEAT_MODELS.some(entry => entry.runtime === seat.runtime && entry.model === seat.model);
  const status = modelStatus(seat, probe, seats.routing, checked || retired, seats.pi_sub_agent_models);
  if (seat.runtime === 'pi') {
    if (status === 'provider_missing' && seat.model?.startsWith('magpie/')) return `${MAGPIE_MISSING} See ${seatConfigField(id, 'model')}.`;
    // An unverified configured Pi route can still start. It is never a pool candidate.
    if (status === 'unknown' && probe.installation === 'available') return null;
  }
  return availabilityBlock(id, seat.runtime, status, seat.model);
}

function checkedEntries(id: SeatId, base: SeatConfigV1 | null, seats: SeatsConfigV1, probes: readonly SeatPoolProbe[]): PoolEntry[] {
  return checkedModelsForSeat(id).map(entry => poolEntry(entry, modelStatus({ ...entry, fleet: base?.fleet }, runtimeProbe(probes, entry.runtime), seats.routing, true, seats.pi_sub_agent_models)));
}

export function seatPoolSelection(id: RoleSeatId, selector: string, overrides: SeatOverridesV1) {
  return selector === 'owner' ? overrides[id]
    : checkedModelsForSeat(id).find(entry => `${entry.runtime}/${entry.model}` === selector);
}

export function seatPoolRoutes(id: RoleSeatId, configured: SeatConfigV1, { seats, base_seats, pool_overrides, enabled_runtimes }: {
  readonly seats: SeatsConfigV1; readonly base_seats: SeatsConfigV1; readonly pool_overrides: SeatOverridesV1;
  readonly enabled_runtimes: readonly string[];
}, probes: readonly SeatPoolProbe[], quota: SeatAccountQuotas): SeatConfigV1[] {
  const owner = pool_overrides[id];
  const recommended = checkedModelsForSeat(id);
  const entries = owner === undefined ? recommended : [...recommended, owner];
  const base = getSeatConfig(base_seats, id) ?? configured;
  return entries.flatMap(entry => {
    if (entry.runtime === configured.runtime && entry.model === configured.model) return [];
    if (!available(modelStatus({ ...entry, fleet: base.fleet }, runtimeProbe(probes, entry.runtime), seats.routing, true, seats.pi_sub_agent_models))) return [];
    try {
      const route = { ...entry, effort: entry.effort ?? null };
      const seat = applySeatOverrideToConfig(id, base, route);
      applySeatOverrideToConfig(id, configured, route);
      return disabledAgySeat(seat, enabled_runtimes) === null && !seatRoutingBlocked(id, seat, quota, seats.routing) ? [seat] : [];
    } catch (error) {
      if (error instanceof SeatOverrideValidationError) return [];
      throw error;
    }
  });
}

export function availableSeatPoolEntries(id: SeatId, seats: SeatsConfigV1, probes: readonly SeatPoolProbe[]): readonly SeatModelEntryV1[] {
  return checkedEntries(id, getSeatConfig(seats, id), seats, probes).filter(entry => available(entry.status));
}

export function seatPoolHint(id: SeatId, seats: SeatsConfigV1, probes: readonly SeatPoolProbe[]): string {
  const pool = availableSeatPoolEntries(id, seats, probes);
  return `Available pool for ${id}: ${pool.map(entry => `${entry.runtime} ${entry.model}`).join(', ') || 'empty'}.`;
}

function poolEntry(entry: SeatModelEntryV1, status: ModelStatus): PoolEntry {
  return { ...entry, status, reason: SEAT_POOL_REASONS[status], hint: entryHint(entry.runtime, status, entry.model), account: seatAccount(entry), family: modelFamily(entry.model) };
}

function configuredModel(seat: SeatId, reason: SeatPoolReason): ConfiguredModel {
  return { field: seatConfigField(seat, 'model'), table_entry: reason !== 'outside_recommendations' && reason !== 'no_model', in_pool: available(reason), reason };
}

function poolRow(seat: RoleSeatId, reason: SeatPoolReason, entries: readonly PoolEntry[]): SeatPoolRow {
  return {
    seat,
    configured: configuredModel(seat, reason),
    pool: entries.filter(entry => available(entry.status)),
    excluded: entries.filter(entry => !available(entry.status)),
  };
}

function workerModel(entry: SeatModelEntryV1, status: ModelStatus, known: boolean): WorkerModelV1 {
  const { effort: _effort, selector: _selector, ...row } = poolEntry(entry, status);
  const embedded = entry.runtime === 'agy' ? splitAgyModel(entry.model).effort : null;
  return { ...row, known, efforts: embedded !== null ? [embedded] : entry.runtime === 'agy' ? [] : EFFORT_LEVELS };
}

export interface DefaultSeatResolutionOptions {
  /** Enabled hosts from `config.agents.enabled` (when known). Native `agy` requires `'antigravity'` to be enabled. */
  readonly enabledRuntimes?: readonly string[];
  readonly routing?: SeatRoutingV1;
}

export type DefaultSeatResolution =
  | { readonly status: 'resolved'; readonly seat: SeatConfigV1 }
  | { readonly status: 'optional_off'; readonly seat: null }
  | { readonly status: 'unavailable'; readonly seat: null; readonly reason: string };

export interface ResolvedDefaultSeatsV1 {
  readonly resolved: Readonly<Record<RoleSeatId, DefaultSeatResolution>>;
  readonly seats: SeatsConfigV1;
  readonly unavailable: UnavailableDefaultSeats;
}

export type CatalogRouteProbeResolution<T extends { readonly runtime: SeatRuntime; readonly model: string | null }> =
  | { readonly status: 'resolved'; readonly route: T }
  | { readonly status: 'unavailable'; readonly reason: string };

function candidateProbeFailure(
  candidate: { readonly runtime: SeatRuntime; readonly model: string | null },
  probes: readonly SeatPoolProbe[],
  routing: SeatRoutingV1,
  enabledRuntimes: readonly string[] | undefined,
  piSubAgentModels?: PiSubAgentModels,
): string | null {
  if (candidate.runtime === 'agy' && disabledAgySeat(candidate, enabledRuntimes) !== null) {
    return `${candidate.runtime} ${candidate.model}: Antigravity is disabled in Hosts`;
  }
  if (enabledRuntimes !== undefined && enabledRuntimes.length > 0 && !enabledRuntimes.includes(seatHostId(candidate.runtime))) {
    return `${candidate.runtime} ${candidate.model}: ${seatHostId(candidate.runtime)} is disabled in Hosts`;
  }
  const status = modelStatus(candidate, runtimeProbe(probes, candidate.runtime), routing, true, piSubAgentModels);
  if (available(status)) return null;
  const hint = entryHint(candidate.runtime, status, candidate.model);
  return `${candidate.runtime} ${candidate.model}: ${SEAT_POOL_REASONS[status]}${hint === null ? '' : `. ${hint}`}`;
}

/**
 * Resolve one ordered candidate route list against the shared seat-pool probes (#4031).
 * Uses the exact same `modelStatus` authority as pool fallback and fails closed when no candidate is detected.
 */
export function resolveCatalogRouteFromProbes<T extends { readonly runtime: SeatRuntime; readonly model: string | null }>(
  subject: string,
  candidates: readonly T[],
  probes: readonly SeatPoolProbe[],
  options: DefaultSeatResolutionOptions & { readonly field?: string; readonly piSubAgentModels?: PiSubAgentModels } = {},
): CatalogRouteProbeResolution<T> {
  const routing = options.routing ?? DEFAULT_SEATS_CONFIG.routing;
  const checked: string[] = [];
  for (const candidate of candidates) {
    const failure = candidateProbeFailure(candidate, probes, routing, options.enabledRuntimes, options.piSubAgentModels);
    if (failure === null) return { status: 'resolved', route: candidate };
    checked.push(failure);
  }
  const suffix = options.field === undefined ? '' : `, or configure ${options.field} explicitly`;
  const reason = `No detected host can serve ${subject} (${checked.join('; ')}). Install and sign in to a supported host${suffix}.`;
  return { status: 'unavailable', reason };
}

function resolveDefaultCandidates(
  id: SeatId,
  candidates: readonly SeatConfigV1[],
  probes: readonly SeatPoolProbe[],
  options: DefaultSeatResolutionOptions,
): DefaultSeatResolution {
  if (candidates.length === 0) return { status: 'optional_off', seat: null };
  const result = resolveCatalogRouteFromProbes(`the default ${id} seat`, candidates, probes, {
    ...options,
    field: seatConfigField(id),
  });
  return result.status === 'resolved'
    ? { status: 'resolved', seat: result.route }
    : { status: 'unavailable', seat: null, reason: result.reason };
}

/** Resolve the native-first default route of one role seat from the detected host probes (#4031). */
export function resolveDefaultSeatRoute(
  id: RoleSeatId,
  probes: readonly SeatPoolProbe[],
  options: DefaultSeatResolutionOptions = {},
): DefaultSeatResolution {
  return resolveDefaultCandidates(id, DEFAULT_SEAT_CANDIDATES[id], probes, options);
}

/** Assemble the default section from the outcome of each role seat: one rule for live probes and for the cached pool. */
function assembleDefaultSeats(resolve: (id: RoleSeatId, candidates: readonly SeatConfigV1[]) => DefaultSeatResolution, routing: SeatRoutingV1): ResolvedDefaultSeatsV1 {
  const unavailable: Partial<Record<RoleSeatId, string>> = {};
  const resolved = Object.freeze(Object.fromEntries(
    ROLE_SEAT_IDS.map(id => [id, resolve(id, DEFAULT_SEAT_CANDIDATES[id])]),
  ) as Record<RoleSeatId, DefaultSeatResolution>);
  const roles = Object.fromEntries(ROLE_SEAT_IDS.map(id => {
    const outcome = resolved[id];
    if (outcome.status !== 'unavailable') return [id, outcome.seat];
    unavailable[id] = outcome.reason;
    // Preserve structural shape for SeatsConfigV1; every consumer checks `unavailable` first and fails closed.
    return [id, DEFAULT_SEATS_CONFIG[id]];
  })) as Pick<SeatsConfigV1, RoleSeatId>;
  return Object.freeze({ resolved, seats: Object.freeze({ ...DEFAULT_SEATS_CONFIG, ...roles, routing }), unavailable: Object.freeze(unavailable) });
}

/** The usable worker models as `runtime model`. The setup compares two of these lists. */
export function usableWorkerModels(report: Pick<SeatPoolV1, 'models'>): readonly string[] {
  return report.models.filter(entry => available(entry.status)).map(entry => `${entry.runtime} ${entry.model}`).sort();
}

/** Resolve all default seats from the detected host probes without inventing unavailable hosts (#4031). */
export function resolveDefaultSeats(
  probes: readonly SeatPoolProbe[],
  options: DefaultSeatResolutionOptions = {},
): ResolvedDefaultSeatsV1 {
  const routing = options.routing ?? DEFAULT_SEATS_CONFIG.routing;
  return assembleDefaultSeats(
    (id, candidates) => resolveDefaultCandidates(id, candidates, probes, { ...options, routing }),
    routing,
  );
}

/** Resolve detected-host default routes from a cached `SeatPoolV1` report without re-probing (Settings GET). */
export function resolveDefaultSeatsFromPool(
  pool: SeatPoolV1,
  options: DefaultSeatResolutionOptions & Pick<PiUltraEligibility, 'platform' | 'zaiEnvAuth'> = {},
): ResolvedDefaultSeatsV1 {
  const resolve = (id: RoleSeatId, candidates: readonly SeatConfigV1[]): DefaultSeatResolution => {
    if (candidates.length === 0) return { status: 'optional_off', seat: null };
    const row = pool.seats.find(entry => entry.seat === id);
    const checked: string[] = [];
    for (const candidate of candidates) {
      const matches = (entry: { readonly runtime: SeatRuntime; readonly model: string }): boolean =>
        entry.runtime === candidate.runtime && entry.model === candidate.model;
      const restriction = piUltraSeatRestriction(candidate, options);
      if (restriction !== null) {
        checked.push(`${candidate.runtime} ${candidate.model}: ${SEAT_POOL_REASONS[restriction]}`);
        continue;
      }
      if (candidate.runtime === 'agy' && disabledAgySeat(candidate, options.enabledRuntimes) !== null) {
        checked.push(`${candidate.runtime} ${candidate.model}: Antigravity is disabled in Hosts`);
        continue;
      }
      if (options.enabledRuntimes !== undefined && options.enabledRuntimes.length > 0
        && !options.enabledRuntimes.includes(seatHostId(candidate.runtime))) {
        checked.push(`${candidate.runtime} ${candidate.model}: ${seatHostId(candidate.runtime)} is disabled in Hosts`);
        continue;
      }
      if (row?.pool.some(matches) === true) return { status: 'resolved', seat: candidate };
      const excluded = row?.excluded.find(matches);
      checked.push(`${candidate.runtime} ${candidate.model}: ${excluded?.reason ?? SEAT_POOL_REASONS.unknown}`);
    }
    return {
      status: 'unavailable',
      seat: null,
      reason: `No detected host can serve the default ${id} seat (${checked.join('; ')}). Install and sign in to a supported host, or configure ${seatConfigField(id)} explicitly.`,
    };
  };
  return assembleDefaultSeats(resolve, options.routing ?? DEFAULT_SEATS_CONFIG.routing);
}

export function buildSeatPool(
  seats: SeatsConfigV1,
  probes: readonly SeatPoolProbe[],
  collectedAt: string,
  overrides: SeatOverridesV1 = {},
  unavailable: UnavailableDefaultSeats = EMPTY_UNAVAILABLE_DEFAULTS,
  baseSeats: SeatsConfigV1 = seats,
): SeatPoolV1 {
  const known = WORKER_MODELS.map(entry => workerModel(entry, modelStatus(entry, runtimeProbe(probes, entry.runtime), seats.routing, true, seats.pi_sub_agent_models), true));
  const checkedIds = new Map(SEAT_RUNTIMES.map(id => [id, catalogProbeModelIds(id)]));
  const unknown = probes.flatMap(probe => probe.listed.filter(item => !item.disabled && !checkedIds.get(probe.id)!.has(item.id))
    .map(item => workerModel({ runtime: probe.id, model: item.id }, 'available', false)));
  return {
    protocol: 2, kind: SEAT_POOL_KIND, collected_at: collectedAt, runtimes: SEAT_RUNTIMES.map(id => publicRuntime(runtimeProbe(probes, id))),
    models: [...known, ...unknown],
    seats: ROLE_SEAT_IDS.map(id => {
      const seat = unavailableDefaultSeatReason(id, unavailable, overrides) !== null ? null : getSeatConfig(seats, id);
      const base = getSeatConfig(baseSeats, id);
      const entries = checkedEntries(id, base, seats, probes);
      const owner = overrides[id];
      if (owner !== undefined) entries.push(ownerPoolEntry(id, owner.runtime, modelStatus({ ...owner, fleet: base?.fleet }, runtimeProbe(probes, owner.runtime), seats.routing, true, seats.pi_sub_agent_models)));
      const match = entries.find(entry => entry.selector === 'owner' ? seat?.runtime === owner?.runtime && seat?.model === owner?.model
        : entry.runtime === seat?.runtime && entry.model === seat.model);
      return poolRow(id, match?.status ?? (seat?.model == null ? 'no_model' : 'outside_recommendations'), entries);
    }),
    workers: workerSeatIds(seats).map(id => {
      const seat = seats.workers[id]!;
      const checked = isWorkerModel(seat);
      return { seat: id, configured: configuredModel(id, seat.model === null ? 'no_model' : !checked ? 'outside_recommendations'
        : modelStatus(seat, runtimeProbe(probes, seat.runtime), seats.routing, true, seats.pi_sub_agent_models)) };
    }),
    quota_hint: SEAT_POOL_QUOTA_HINT,
  };
}

function ownerPoolEntry(id: RoleSeatId, runtime: SeatRuntime, status: ModelStatus): PoolEntry {
  return { ...poolEntry({ runtime, model: seatConfigField(id, 'model') }, status), selector: 'owner' };
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return values.includes(value as T);
}

function decodeRuntime(id: SeatRuntime, value: unknown): SeatPoolRuntimeV1 {
  if (!isRecord(value) || value.id !== id || !oneOf(INSTALLATIONS, value.installation)
    || !oneOf(SIGN_IN_STATES, value.sign_in) || !oneOf(CATALOG_STATES, value.models)
    || id === 'pi' && (value.sign_in !== 'not_checked' || value.models !== 'not_checked')) throw new Error('seat_pool_invalid');
  return { id, installation: value.installation, sign_in: value.sign_in, models: value.models };
}

export function decodeSeatPoolProbe(id: SeatRuntime, value: unknown): SeatPoolProbe {
  const runtime = decodeRuntime(id, value);
  if (!isRecord(value) || !Array.isArray(value.listed)) throw new Error('seat_pool_invalid');
  const listed = value.listed.map((item: unknown) => {
    if (!isRecord(item) || !seatModelShapeValid(id, item.id) || typeof item.disabled !== 'boolean') throw new Error('seat_pool_invalid');
    return { id: item.id, disabled: item.disabled };
  });
  return { ...runtime, listed };
}

const PI_ONLY_STATUSES = ['pi_on_path', 'provider_unavailable', 'provider_missing', 'pi_ultra_sandbox_required', 'pi_ultra_fleet_unsupported'] as const;
const MODEL_STATUSES = ['available', 'not_installed', 'signed_out', 'not_listed', 'disabled', 'unknown', ...PI_ONLY_STATUSES] as const satisfies readonly ModelStatus[];

const configuredReason = (value: unknown): unknown => value === 'pi_on_path' ? 'unknown' : value;

function decodeWorkerModels(value: unknown): readonly WorkerModelV1[] {
  if (!Array.isArray(value)) throw new Error('seat_pool_invalid');
  return value.map((row, index) => {
    if (!isRecord(row) || !oneOf(SEAT_RUNTIMES, row.runtime) || !seatModelShapeValid(row.runtime, row.model) || !oneOf(MODEL_STATUSES, row.status)
      || row.known !== (index < WORKER_MODELS.length)) throw new Error('seat_pool_invalid');
    const checked = WORKER_MODELS[index];
    if (checked !== undefined && (checked.runtime !== row.runtime || checked.model !== row.model)) throw new Error('seat_pool_invalid');
    return workerModel({ runtime: row.runtime, model: row.model }, row.status, row.known);
  });
}

function decodeWorkerRow(value: unknown): WorkerRow {
  if (!isRecord(value) || typeof value.seat !== 'string' || !isWorkerSeat(value.seat) || !isRecord(value.configured)) throw new Error('seat_pool_invalid');
  const reason = configuredReason(value.configured.reason);
  if (!oneOf([...MODEL_STATUSES, 'no_model', 'outside_recommendations'], reason)) throw new Error('seat_pool_invalid');
  return { seat: value.seat, configured: configuredModel(value.seat, reason) };
}

function decodePoolRow(seat: RoleSeatId, value: unknown): SeatPoolRow {
  if (!isRecord(value) || value.seat !== seat || !isRecord(value.configured)
    || !Array.isArray(value.pool) || !Array.isArray(value.excluded)) throw new Error('seat_pool_invalid');
  const candidates: unknown[] = [...value.pool, ...value.excluded];
  const table = checkedModelsForSeat(seat);
  const owner = candidates.find(item => isRecord(item) && item.selector === 'owner');
  if (candidates.length !== table.length + (owner === undefined ? 0 : 1)) throw new Error('seat_pool_invalid');
  const entries = table.map(entry => {
    const row = candidates.find(item => isRecord(item) && item.runtime === entry.runtime && item.model === entry.model);
    if (!isRecord(row) || !oneOf(MODEL_STATUSES, row.status)) throw new Error('seat_pool_invalid');
    if (entry.runtime === 'pi' ? !oneOf(['available', 'signed_out', 'not_installed', 'unknown', ...PI_ONLY_STATUSES], row.status)
      : oneOf(PI_ONLY_STATUSES, row.status)) throw new Error('seat_pool_invalid');
    return poolEntry(entry, row.status === 'pi_on_path' ? 'unknown' : row.status);
  });
  if (owner !== undefined) {
    if (!isRecord(owner) || !oneOf(SEAT_RUNTIMES, owner.runtime) || !oneOf(MODEL_STATUSES, owner.status) || owner.status === 'pi_on_path') throw new Error('seat_pool_invalid');
    entries.push(ownerPoolEntry(seat, owner.runtime, owner.status));
  }
  const reason = configuredReason(value.configured.reason);
  if (reason !== 'no_model' && reason !== 'outside_recommendations' && !entries.some(entry => entry.status === reason)) throw new Error('seat_pool_invalid');
  return poolRow(seat, reason as SeatPoolReason, entries);
}

/** Rebuild output from the shipped tables and closed statuses. The only saved strings are model and worker ids of the closed shape. */
export function decodeSeatPool(value: unknown): SeatPoolV1 {
  if (!isRecord(value) || value.protocol !== 2 || value.kind !== SEAT_POOL_KIND || typeof value.collected_at !== 'string'
    || !Array.isArray(value.runtimes) || value.runtimes.length !== SEAT_RUNTIMES.length
    || !Array.isArray(value.seats) || value.seats.length !== ROLE_SEAT_IDS.length || !Array.isArray(value.workers)) throw new Error('seat_pool_invalid');
  const stamp = new Date(value.collected_at);
  if (Number.isNaN(stamp.getTime()) || stamp.toISOString() !== value.collected_at) throw new Error('seat_pool_invalid');
  const { runtimes, seats } = value;
  return {
    protocol: 2, kind: SEAT_POOL_KIND, collected_at: value.collected_at, runtimes: SEAT_RUNTIMES.map((id, index) => decodeRuntime(id, runtimes[index])),
    models: decodeWorkerModels(value.models), seats: ROLE_SEAT_IDS.map((id, index) => decodePoolRow(id, seats[index])),
    workers: value.workers.map(decodeWorkerRow), quota_hint: SEAT_POOL_QUOTA_HINT,
  };
}

export function formatSeatPool(value: SeatPoolV1): string {
  const model = (entry: PoolEntry) => `${entry.runtime} ${entry.selector ?? entry.model} (${entry.reason}${entry.account === null ? '' : `, ${entry.account}`}${entry.hint === null ? '' : `. ${entry.hint}`})`;
  const worker = (entry: WorkerModelV1) => `model ${entry.runtime} ${entry.model}: ${entry.reason}${entry.known ? '' : ', not in the catalog'}${entry.account === null ? '' : `, ${entry.account}`}${entry.hint === null ? '' : `. ${entry.hint}`}`;
  return [
    `Collected at ${value.collected_at}`,
    ...value.models.map(worker),
    ...value.workers.map(row => `worker ${row.seat}: ${SEAT_POOL_REASONS[row.configured.reason]}`),
    ...value.seats.map(row => `pool ${row.seat}: ${row.pool.map(model).join(', ') || 'empty'}; ${row.configured.field} (${SEAT_POOL_REASONS[row.configured.reason]})${row.excluded.length === 0 ? '' : `; excluded: ${row.excluded.map(model).join(', ')}`}`),
    value.quota_hint,
  ].join('\n');
}
