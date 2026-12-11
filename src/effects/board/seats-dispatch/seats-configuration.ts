import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeAgentsConfig } from '../../../core/board/seats-dispatch/agents-settings';
import { AGY_MINIMUM_VERSION, EMPTY_UNAVAILABLE_DEFAULTS, MAGPIE_EXTENSION_PATH, SEAT_POOL_REASONS, SEAT_POOL_STALE_MS, buildSeatPool, catalogProbeModelIds, decodeSeatPool, decodeSeatPoolProbe, emptySeatPoolProbe, piUltraSeatRestriction, resolveDefaultSeats, seatPoolSelection, unavailableDefaultSeatReason, type PiProviderStatus, type PiUltraSeatRestriction, type SeatPoolCacheV1, type SeatPoolProbe, type SeatPoolV1, type UnavailableDefaultSeats } from '../../../core/board/seats-dispatch/seat-pool';
import {
  SeatOverrideValidationError,
  applySeatOverrideToConfig,
  applySeatOverrides,
  decodeEffectiveSeats,
  decodeEffectiveSeatsWithBase,
  decodeSeatOverrideResult,
  decodeSeatOverrides,
  effectiveSeatsInvalidMessage,
  normalizeOverrideInstruction,
  overrideModelShapeValid,
  seatOverridesInvalidMessage,
  type SeatOverrideRevokeRequestV1,
  type SeatOverrideResultV1,
  type SeatOverrideSetRequestV1,
  type SeatOverridesV1,
  type SeatRouteOverrideV1,
} from '../../../core/board/seats-dispatch/seat-overrides';
import {
  AgySeatSettingsError, DEFAULT_SEATS_CONFIG, FRONTEND_SEAT_IDS, ROUTING_CLASSES, SEAT_RUNTIMES, SEAT_SCAFFOLD_SUB_AGENTS, WORKER_SEAT_IDS,
  agyEffortValid, allSeatIds, customSeatIds, decodeSeatsConfig, getSeatConfig, isCustomWorkerSeatId, isRetiredSeatModel, isSeatId,
  retiredSeatModelField, seatConfigField, seatHostId, seatModelShapeValid, seatRequiresEnabledHost, seatTakesFleet, seatsConfigInvalidMessage, withSeatConfig,
  type AgyCatalogModel, type CustomWorkerSeatId, type SeatConfigV1, type SeatId, type SeatModelV1, type SeatRoutingV1, type SeatRuntime,
  type SeatsConfigV1, type SeatsRangesV1, type SeatsSettingsResultV1,
} from '../../../core/board/seats-settings';
import { SeatsConfigMigrationRequiredError } from '../../../core/board/seats-dispatch/seats-settings-migration';
import { isRecord } from '../../../core/evidence/is-record';
import { renderJsonObjectUpdate } from '../../../core/evidence/json-object-update';
import { GlobalConfigurationError, mutateGlobalConfiguration, readGlobalConfiguration } from '../../configuration/global-configuration';
import { hasInheritedZaiKey, piProviderAuthStatus } from '../../pi-host-probe';
import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../../core/board/google-ai-ultra-models';
import { NATIVE_PI_AGENT_DIR_ENV, nativePiAgentEnv } from '../../pi-agent-dir';
import { hasStagedPiUltraBearer } from './pi-ultra-launcher';
import { runProcess } from '../../process-runner';
import { resolveWindowsPathCommand } from '../../process-windows-launcher.mjs';
import { HerdrCoreError, hcList } from '../../terminal/herdr-core';
import { RH_LABEL } from '../../terminal/herdr-labels';
import { EFFORT_LEVELS } from '../../terminal/task-role-profiles';
import {
  AGY_CATALOG_CHILD_ARG, AGY_CATALOG_CHILD_MS, CATALOG_RUNTIMES, SEAT_POOL_CHILD_MS, SEAT_POOL_MEMBER_MS,
  agyEnvironment, agyProbeEnv, collectSeatPoolSnapshotOffThread, isAgyCatalogModel, probeSeatCatalog, projectAgyCatalog, readAgyCatalogOffThread,
  type AgyProbe, type SeatPoolSnapshot,
} from '../seats-catalog';
import { checkPoolDirectories, readPoolFile, seatPoolPath, storeSeatPool } from './seats-pool-store';
import { RUNTIME_RANGES, SEAT_RANGES, changedKeys, seatRangeFor } from './seats-settings-ranges';

export type SeatsConfigurationErrorCode =
  | 'busy'
  | PiUltraSeatRestriction
  | 'config_invalid'
  | SeatsConfigMigrationRequiredError['code']
  | 'config_is_link'
  | 'revision_conflict'
  | AgySeatSettingsError['code']
  | 'owner_approval_required'
  | 'seat_override_instruction_invalid'
  | 'seat_not_configured'
  | 'seat_id_invalid'
  | 'seat_already_exists'
  | 'seat_not_found'
  | 'seat_builtin_protected'
  | 'seat_in_use'
  | 'seat_terminal_check_failed'
  | 'seat_pool_entry_invalid'
  | 'seat_override_not_found'
  | 'seat_override_active'
  | 'seat_runtime_not_allowed'
  | 'seat_runtime_not_enabled'
  | 'seat_model_invalid'
  | 'seat_model_retired'
  | 'seat_effort_invalid'
  | 'seat_effort_unverified'
  | 'seat_tool_not_allowed'
  | 'seat_fleet_not_allowed';

export class SeatsConfigurationError extends Error {
  constructor(readonly code: SeatsConfigurationErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SeatsConfigurationError';
  }
}

export function seatsRanges(
  enabledRuntimes: readonly string[],
  agyModels: readonly AgyCatalogModel[] | null,
  seats?: Pick<SeatsConfigV1, 'custom'>,
): SeatsRangesV1 {
  const customIds = seats === undefined ? [] : customSeatIds(seats);
  const seatRanges = customIds.length === 0
    ? SEAT_RANGES
    : { ...SEAT_RANGES, ...Object.fromEntries(customIds.map(id => [id, seatRangeFor(id)])) } as SeatsRangesV1['seats'];
  return {
    runtimes: SEAT_RUNTIMES.map(id => ({ id, enabled: enabledRuntimes.includes(seatHostId(id)), ...RUNTIME_RANGES[id] })),
    efforts: EFFORT_LEVELS,
    agy_models: agyModels,
    roles: SEAT_SCAFFOLD_SUB_AGENTS.map(name => ({ name, writable: false })),
    seats: seatRanges,
    routing: {
      classes: ROUTING_CLASSES,
      worker_seats: [...WORKER_SEAT_IDS, ...customIds],
      frontend_seats: [...FRONTEND_SEAT_IDS, ...customIds],
    },
  };
}

export interface SeatsConfiguration {
  readonly revision: string;
  /** Effective seats with active owner overrides overlaid. */
  readonly seats: SeatsConfigV1;
  /** Base catalog seats stored in `config.seats` before overrides (or resolved from detected hosts when absent). */
  readonly base_seats: SeatsConfigV1;
  /** Active owner-authorized route overrides stored in `config.seat_overrides`. */
  readonly overrides: SeatOverridesV1;
  readonly pool_overrides: SeatOverridesV1;
  readonly enabled_runtimes: readonly string[];
  /** Built-in seats that no detected host can serve when `config.seats` is absent (#4031). */
  readonly unavailable_defaults?: UnavailableDefaultSeats;
  /** Verified agy catalog probe from the same host-probe pass so launch and quota reuse it (#4031). */
  readonly agy_probe?: AgyProbe;
}

export interface ReadSeatsConfigurationOptions {
  /** Pre-collected probes from a caller that already probed the host environment (one probe, no duplicate). */
  readonly probes?: readonly SeatPoolProbe[];
}

const configInvalid = (section: string) =>
  new SeatsConfigurationError('config_invalid', `The ${section} section of the repo-harness configuration is not valid.`);

export function enabledRuntimesOf(config: Record<string, unknown>): readonly string[] {
  if (config.agents === undefined) return [];
  try { return decodeAgentsConfig(config.agents).enabled; } catch { throw configInvalid('agents'); }
}

/** Reads and saves enforce the section contract through this one decoder call; only saves enforce the runtime ranges that can change later. */
function decodeSeatsSection(value: unknown, forEditing = false): SeatsConfigV1 {
  try { return decodeSeatsConfig(value, forEditing); } catch (error) {
    if (error instanceof SeatsConfigMigrationRequiredError || error instanceof AgySeatSettingsError) throw new SeatsConfigurationError(error.code, error.message);
    throw new SeatsConfigurationError('config_invalid', seatsConfigInvalidMessage(error));
  }
}

function decodeSeatOverridesForEditing(value: unknown): SeatOverridesV1 {
  try { return decodeSeatOverrides(value, 'seat_overrides_invalid'); } catch (error) {
    if (error instanceof SeatsConfigMigrationRequiredError || error instanceof AgySeatSettingsError) throw new SeatsConfigurationError(error.code, error.message);
    throw new SeatsConfigurationError('config_invalid', seatOverridesInvalidMessage(error));
  }
}

function decodeEffectiveSeatsDocument(
  config: Record<string, unknown>,
  forEditing = false,
  baseSeats?: SeatsConfigV1,
  overrideBase?: SeatsConfigV1,
) {
  try {
    return baseSeats === undefined
      ? decodeEffectiveSeats(config, forEditing)
      : decodeEffectiveSeatsWithBase(config, baseSeats, overrideBase);
  } catch (error) {
    if (error instanceof SeatsConfigMigrationRequiredError || error instanceof AgySeatSettingsError || error instanceof SeatOverrideValidationError) {
      throw new SeatsConfigurationError(error.code, error.message, { cause: error });
    }
    throw new SeatsConfigurationError('config_invalid', effectiveSeatsInvalidMessage(error), { cause: error });
  }
}

function readSeatsDocument(env: NodeJS.ProcessEnv) {
  try {
    return readGlobalConfiguration(env);
  } catch {
    throw new SeatsConfigurationError('config_invalid', 'The repo-harness configuration file is not a valid JSON object.');
  }
}

/** Return stored routes for editing without exposing effective launch routes. */
export function readSeatsConfigurationForEditing(env: NodeJS.ProcessEnv = process.env) {
  const { config, revision } = readSeatsDocument(env);
  const { base_seats, overrides, pool_overrides } = decodeEffectiveSeatsDocument(config, true);
  return { revision, enabled_runtimes: enabledRuntimesOf(config), base_seats, overrides, pool_overrides, has_stored_seats: config.seats !== undefined };
}

function resolveSeatsConfiguration(
  document: { readonly config: Record<string, unknown>; readonly revision: string },
  env: NodeJS.ProcessEnv,
  providedSnapshot?: SeatPoolSnapshot,
): SeatsConfiguration {
  const enabled_runtimes = enabledRuntimesOf(document.config);
  if (document.config.seats !== undefined) {
    const resolved = decodeEffectiveSeatsDocument(document.config);
    return {
      revision: document.revision,
      seats: resolved.seats,
      base_seats: resolved.base_seats,
      overrides: resolved.overrides,
      pool_overrides: resolved.pool_overrides,
      enabled_runtimes,
      unavailable_defaults: EMPTY_UNAVAILABLE_DEFAULTS,
      ...(providedSnapshot?.agy_probe === undefined ? {} : { agy_probe: providedSnapshot.agy_probe }),
    };
  }
  const { overrides: activeOverrides } = decodeEffectiveSeatsDocument(document.config, false);
  const snapshot = providedSnapshot ?? collectSeatPoolSnapshot(env, enabled_runtimes.includes(seatHostId('agy')));
  const defaults = resolveDefaultSeats(snapshot.probes, { enabledRuntimes: enabled_runtimes, overrides: activeOverrides });
  const resolved = decodeEffectiveSeatsDocument(document.config, false, defaults.seats, DEFAULT_SEATS_CONFIG);
  return {
    revision: document.revision,
    seats: resolved.seats,
    base_seats: resolved.base_seats,
    overrides: resolved.overrides,
    pool_overrides: resolved.pool_overrides,
    enabled_runtimes,
    unavailable_defaults: defaults.unavailable,
    ...(snapshot.agy_probe === undefined ? {} : { agy_probe: snapshot.agy_probe }),
  };
}

export function readSeatsConfiguration(
  env: NodeJS.ProcessEnv = process.env,
  options: ReadSeatsConfigurationOptions = {},
): SeatsConfiguration {
  const document = readSeatsDocument(env);
  return resolveSeatsConfiguration(document, env, options.probes === undefined ? undefined : { probes: options.probes });
}

/** Async seats read for event-loop callers (Operator routes and collectors): probes hosts off-thread when `config.seats` is absent (#4031). */
export async function readSeatsConfigurationAsync(
  env: NodeJS.ProcessEnv = process.env,
  options: ReadSeatsConfigurationOptions = {},
): Promise<SeatsConfiguration> {
  const document = readSeatsDocument(env);
  if (document.config.seats !== undefined || options.probes !== undefined) {
    return resolveSeatsConfiguration(document, env, options.probes === undefined ? undefined : { probes: options.probes });
  }
  const enabled_runtimes = enabledRuntimesOf(document.config);
  const snapshot = await collectSeatPoolSnapshotOffThread(env, enabled_runtimes.includes(seatHostId('agy')));
  return resolveSeatsConfiguration(document, env, snapshot);
}

function seatsUseMagpieProvider(
  configuration: Pick<SeatsConfiguration, 'seats' | 'overrides' | 'unavailable_defaults'>,
  providerPrefix: string,
): boolean {
  return allSeatIds(configuration.seats).some(id => {
    if (unavailableDefaultSeatReason(id, configuration.unavailable_defaults, configuration.overrides) !== null) return false;
    const seat = getSeatConfig(configuration.seats, id);
    return seat !== null && seat.model?.startsWith(providerPrefix) === true
      && (configuration.overrides[id] !== undefined || seatRequiresEnabledHost(id, seat));
  });
}

/**
 * Report whether any active seat uses the Magpie provider without probing hosts when no default seat can resolve to it.
 * Still validates `config.json`, `agents`, `seats`, and `seat_overrides` so invalid config fails closed (#4031).
 */
export function configuredSeatsUseMagpie(providerPrefix: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const document = readSeatsDocument(env);
  const enabled_runtimes = enabledRuntimesOf(document.config);
  if (document.config.seats !== undefined) {
    return seatsUseMagpieProvider(resolveSeatsConfiguration(document, env), providerPrefix);
  }
  const validated = decodeEffectiveSeatsDocument(document.config);
  if (Object.values(validated.overrides).some(override => override?.model?.startsWith(providerPrefix) === true)) {
    return true;
  }
  const piEnabled = enabled_runtimes.length === 0 || enabled_runtimes.includes(seatHostId('pi'));
  if (!piEnabled || resolveSeatRuntimeCommand('pi', env) === null || magpiePiProvider(env) !== 'available') {
    return false;
  }
  return seatsUseMagpieProvider(resolveSeatsConfiguration(document, env), providerPrefix);
}

/** Read seats configuration and collect runtime probes once so callers never run a second probe (#4031). */
export function readSeatsConfigurationWithProbes(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    readonly includeAgy?: boolean;
    readonly probes?: readonly SeatPoolProbe[];
    readonly collectProbes?: (env: NodeJS.ProcessEnv, includeAgy: boolean) => readonly SeatPoolProbe[];
  } = {},
): { readonly configuration: SeatsConfiguration; readonly probes: readonly SeatPoolProbe[] } {
  const document = readSeatsDocument(env);
  const enabled_runtimes = enabledRuntimesOf(document.config);
  const includeAgy = options.includeAgy ?? enabled_runtimes.includes(seatHostId('agy'));
  const snapshot: SeatPoolSnapshot = options.probes !== undefined
    ? { probes: options.probes }
    : options.collectProbes !== undefined
      ? { probes: options.collectProbes(env, includeAgy) }
      : collectSeatPoolSnapshot(env, includeAgy);
  const configuration = resolveSeatsConfiguration(document, env, snapshot);
  return { configuration, probes: snapshot.probes };
}

/** The model id and effort are user text (#3250, #3641): name the field and allowed values, never echo the submitted value. */
function checkEffort(field: string, model: SeatModelV1, runtimeId: SeatRuntime): void {
  const runtime = RUNTIME_RANGES[runtimeId];
  if (model.effort !== null && (!runtime.effort || !EFFORT_LEVELS.includes(model.effort))) {
    const allowed = runtime.effort ? EFFORT_LEVELS.join(', ') : 'none';
    throw new SeatsConfigurationError(
      'seat_effort_invalid',
      `The effort at ${field} is not valid for ${runtimeId}. Allowed values: ${allowed}.`,
    );
  }
}

export function checkSeatRoutingModels(routing: SeatRoutingV1): void {
  if (routing.low_quota_explorer.model === null) {
    throw new SeatsConfigurationError('seat_model_invalid', 'The routing.low_quota_explorer model is required.');
  }
  checkEffort('seats.routing.low_quota_explorer.effort', routing.low_quota_explorer, 'claude');
}

function seatModelInCatalog(id: SeatId, seat: Pick<SeatConfigV1, 'runtime' | 'model'>): boolean {
  return seat.model !== null && seatRangeFor(id).models.some(entry => entry.runtime === seat.runtime && entry.model === seat.model);
}

function checkSeat(id: SeatId, seat: SeatConfigV1, enabledRuntimes: readonly string[], requireCatalog = false): void {
  const runtime = RUNTIME_RANGES[seat.runtime];
  const range = seatRangeFor(id);
  if (seatRequiresEnabledHost(id, seat) && !enabledRuntimes.includes(seatHostId(seat.runtime))) {
    throw new SeatsConfigurationError('seat_runtime_not_enabled', `Fix the ${id} seat before saving. Its runtime ${seat.runtime} is disabled under Hosts.`);
  }
  if (requireCatalog && !seatModelInCatalog(id, seat)) {
    throw new SeatsConfigurationError(
      'seat_model_invalid',
      `The model at ${seatConfigField(id, 'model')} is not in the ${id} model catalog for ${seat.runtime}.`,
    );
  }
  checkEffort(seatConfigField(id, 'effort'), seat, seat.runtime);
  if (seat.runtime === 'agy' && seat.model !== null && !agyEffortValid(seat.model, seat.effort)) {
    throw new SeatsConfigurationError('seat_effort_invalid', new AgySeatSettingsError('seat_effort_invalid', id, 'effort').message);
  }
  const tool = seat.tools.find(item => !range.tools.includes(item));
  if (tool !== undefined) throw new SeatsConfigurationError('seat_tool_not_allowed', `The ${id} seat cannot have the ${tool} tool group.`);
  if (seat.runtime !== 'agy' && !seat.tools.includes('read')) {
    throw new SeatsConfigurationError('seat_tool_not_allowed', `The ${id} seat must include the read tool group.`);
  }
  const role = seat.fleet.find(name => !runtime.fleet || !seatTakesFleet(seat) || !range.fleet.includes(name));
  if (role !== undefined) throw new SeatsConfigurationError('seat_fleet_not_allowed', `The ${id} seat on ${seat.runtime} cannot call the ${role} sub-agent.`);
}

/** Resolve the installation through OAR for both standalone quota reads and the seat catalog. */
export async function resolveAgyInstallation(env: NodeJS.ProcessEnv) {
  const { antigravityRuntime } = await import('@botiverse/oar/runtimes/antigravity');
  return antigravityRuntime.installation({ env: agyEnvironment(env) });
}

function encodeAgyProbeRow(probe: AgyProbe) {
  return probe.kind === 'available'
    ? { kind: probe.kind, executable: probe.installation.command, version: probe.installation.version, models: probe.models }
    : probe;
}

function decodeAgyProbeRow(row: unknown): AgyProbe {
  if (!isRecord(row)) return { kind: 'unknown' };
  switch (row.kind) {
    case 'not_installed': case 'unsupported': case 'signed_out': case 'catalog_unknown': return { kind: row.kind };
    case 'available':
      if (typeof row.executable === 'string' && isAbsolute(row.executable) && typeof row.version === 'string'
        && /^\d+\.\d+\.\d+$/u.test(row.version) && Array.isArray(row.models) && row.models.every(isAgyCatalogModel)) {
        return { kind: row.kind, installation: { kind: 'available', via: 'executable', command: row.executable, version: row.version }, models: row.models };
      }
  }
  return { kind: 'unknown' };
}

/** Read the native catalog in a child with a scratch cwd. Only its typed projection returns. */
export function probeAgySeat(env: NodeJS.ProcessEnv = process.env): AgyProbe {
  const cwd = mkdtempSync(join(tmpdir(), 'rh-agy-catalog-'));
  try {
    const result = runProcess(process.execPath, [fileURLToPath(import.meta.url), AGY_CATALOG_CHILD_ARG], {
      cwd, env: agyProbeEnv(env), inheritEnv: false, timeoutMs: AGY_CATALOG_CHILD_MS, processGroup: true,
    });
    if (!result.ok) return { kind: 'unknown' };
    return decodeAgyProbeRow(JSON.parse(result.stdout));
  } catch {
    return { kind: 'unknown' };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** The effort menus that the settings page offers: the launch catalog, read only while Antigravity is on in Hosts. */
export async function agyCatalogModels(enabledRuntimes: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<readonly AgyCatalogModel[] | null> {
  if (!enabledRuntimes.includes(seatHostId('agy'))) return null;
  const probe = await readAgyCatalogOffThread(env);
  return probe.kind === 'available' ? probe.models : null;
}

/**
 * An explicit agy effort needs the catalog menu only when its model or effort changes. A stored seat is not checked
 * again, so a signed-out agy does not block a save of another seat. The Default effort (null) needs no menu.
 */
function agyEffortChanged(stored: SeatConfigV1 | null, next: SeatConfigV1 | null): next is SeatConfigV1 & { readonly effort: string } {
  return next?.runtime === 'agy' && next.effort !== null
    && !(stored?.runtime === 'agy' && stored.model === next.model && stored.effort === next.effort);
}

/** The messages name the seat field only: a model id is user text and a refusal body goes into the operator audit. */
function checkAgyEffort(id: SeatId, seat: { readonly model: string | null; readonly effort: string }, catalog: AgyProbe, section: 'seats' | 'seat_overrides' = 'seats'): void {
  const modelField = section === 'seats' ? seatConfigField(id, 'model') : `${section}.${id}.model`;
  const effortField = section === 'seats' ? seatConfigField(id, 'effort') : `${section}.${id}.effort`;
  const listed = catalog.kind === 'available' ? catalog.models.find(model => model.id === seat.model) : undefined;
  if (catalog.kind !== 'available' || listed?.efforts === null) {
    throw new SeatsConfigurationError('seat_effort_unverified', `agy did not report the effort menu of the ${modelField}, so ${effortField} cannot be checked.`);
  }
  if (!listed?.efforts.includes(seat.effort)) {
    throw new SeatsConfigurationError('seat_effort_invalid', `The agy catalog does not offer ${effortField} for ${modelField}.`);
  }
}

async function readAgyCatalog(): Promise<AgyProbe> {
  const env = agyEnvironment(process.env);
  let stage: 'unknown' | 'catalog_unknown' = 'unknown';
  try {
    const installed = await resolveAgyInstallation(process.env);
    if (installed.kind === 'not_found') return { kind: 'not_installed' };
    if (installed.kind === 'unsupported' || installed.via !== 'executable') return { kind: 'unsupported' };
    if (installed.version === undefined || !/^\d+\.\d+\.\d+$/u.test(installed.version)
      || Bun.semver.order(installed.version, AGY_MINIMUM_VERSION) < 0) return { kind: 'unsupported' };
    if (!isAbsolute(installed.command)) return { kind: 'unknown' };
    stage = 'catalog_unknown';
    // The catalog reports sign-in directly. The auth endpoint also reads account identity.
    const { antigravityRuntime } = await import('@botiverse/oar/runtimes/antigravity');
    const catalog = await antigravityRuntime.listModels(installed, { env, timeoutMs: SEAT_POOL_MEMBER_MS });
    if (catalog.kind === 'unauthenticated') return { kind: 'signed_out' };
    if (catalog.kind !== 'ok') return { kind: 'catalog_unknown' };
    const models = projectAgyCatalog(catalog);
    return models.size === 0 ? { kind: 'catalog_unknown' } : { kind: 'available', installation: installed, models: [...models.values()] };
  } catch {
    return { kind: stage };
  }
}

function agyProbeToSeatPoolProbe(probe: AgyProbe): SeatPoolProbe {
  switch (probe.kind) {
    case 'available': return { id: 'agy', installation: 'available', sign_in: 'logged_in', models: 'ok',
      listed: [...catalogProbeModelIds('agy')].filter(id => probe.models.some(model => model.id === id)).map(id => ({ id, disabled: false })) };
    case 'signed_out': return { ...emptySeatPoolProbe('agy', 'available'), sign_in: 'logged_out', models: 'unauthenticated' };
    case 'catalog_unknown': return { ...emptySeatPoolProbe('agy', 'available'), sign_in: 'unknown', models: 'unknown' };
    case 'not_installed': return emptySeatPoolProbe('agy', 'not_installed');
    default: return emptySeatPoolProbe('agy', 'unknown');
  }
}

/** Resolve a seat runtime command on PATH, using the shared Windows launcher on win32 for case-insensitive Path/PATHEXT and .cmd shims. */
export function resolveSeatRuntimeCommand(
  id: SeatRuntime,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== 'win32') return Bun.which(id, { PATH: env.PATH ?? '' });
  const target = resolveWindowsPathCommand(id, { env, platform });
  if (target === null) return null;
  return target.launchError === null && target.args.length === 0 ? target.command : target.path;
}

export function collectSeatPoolSnapshot(env: NodeJS.ProcessEnv = process.env, includeAgy = false): SeatPoolSnapshot {
  const which = (id: SeatRuntime) => resolveSeatRuntimeCommand(id, env);
  const piCommand = which('pi');
  const hostCanCheckAuth = env[NATIVE_PI_AGENT_DIR_ENV] === undefined;
  const zaiEnvAuth = hasInheritedZaiKey(env);
  const pi: SeatPoolProbe = {
    ...emptySeatPoolProbe('pi', piCommand === null ? 'not_installed' : 'available'),
    platform: process.platform,
    zaiEnvAuth,
    ...(piCommand === null ? {} : { piProviders: {
      zai: hostCanCheckAuth ? zaiPiProvider(env) : (zaiEnvAuth ? 'available' : 'signed_out'),
      magpie: magpiePiProvider(nativePiAgentEnv(env)),
      [PI_GOOGLE_AI_ULTRA_PROVIDER]: hostCanCheckAuth ? googleAiUltraPiProvider(env) : (hasStagedPiUltraBearer(env) ? 'available' : 'unknown'),
    } }),
  };
  const commands = CATALOG_RUNTIMES.map(id => which(id) ?? '');
  const runtimes = includeAgy ? [...CATALOG_RUNTIMES, 'agy'] as const : CATALOG_RUNTIMES;
  if (!includeAgy && commands.every(command => command === '')) {
    return {
      probes: [...CATALOG_RUNTIMES.map(id => emptySeatPoolProbe(id, 'not_installed')), pi],
    };
  }
  const cwd = mkdtempSync(join(tmpdir(), 'rh-seat-pool-'));
  try {
    const answer = runProcess(process.execPath, [fileURLToPath(import.meta.url), ...commands, ...(includeAgy ? ['agy'] : [])], {
      cwd, timeoutMs: SEAT_POOL_CHILD_MS, processGroup: true,
      inheritEnv: false, env: { ...env, OAR_CHILD_STDERR: 'ignore' },
    });
    if (answer.ok) {
      const parsed: unknown = JSON.parse(answer.stdout);
      const rows = isRecord(parsed) ? parsed.probes : parsed;
      if (Array.isArray(rows) && rows.length === runtimes.length) {
        const agy_probe = includeAgy && isRecord(parsed) ? decodeAgyProbeRow(parsed.agy) : undefined;
        return {
          probes: [...runtimes.map((id, index) => decodeSeatPoolProbe(id, rows[index])), pi],
          ...(agy_probe === undefined ? {} : { agy_probe }),
        };
      }
    }
  } catch {
    // Process errors and raw child output stay private.
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  return {
    probes: [
      ...CATALOG_RUNTIMES.map((id, index) => emptySeatPoolProbe(id, commands[index] === '' ? 'not_installed' : 'unknown')),
      ...(includeAgy ? [emptySeatPoolProbe('agy', 'unknown')] : []),
      pi,
    ],
    ...(includeAgy ? { agy_probe: { kind: 'unknown' } as const } : {}),
  };
}

export function collectSeatPoolProbes(env: NodeJS.ProcessEnv = process.env, includeAgy = false): readonly SeatPoolProbe[] {
  return collectSeatPoolSnapshot(env, includeAgy).probes;
}

/** Check only the path of the extension that Magpie writes. Its contents can include a gateway key. */
function magpiePiProvider(env: NodeJS.ProcessEnv): PiProviderStatus {
  const agentDirectory = env.PI_CODING_AGENT_DIR || join(env.HOME ?? homedir(), '.pi', 'agent');
  try {
    return lstatSync(join(agentDirectory, MAGPIE_EXTENSION_PATH), { throwIfNoEntry: false })?.isFile() === true ? 'available' : 'provider_missing';
  } catch {
    return 'unknown';
  }
}

function zaiPiProvider(env: NodeJS.ProcessEnv): PiProviderStatus {
  const { HOME, USERPROFILE, PATH, Path, PATHEXT, PI_CODING_AGENT_DIR, LOCALAPPDATA, APPDATA, ZAI_API_KEY } = env;
  return piProviderAuthStatus('zai', { HOME, USERPROFILE, PATH, Path, PATHEXT, PI_CODING_AGENT_DIR, LOCALAPPDATA, APPDATA, ZAI_API_KEY });
}

function googleAiUltraPiProvider(env: NodeJS.ProcessEnv): PiProviderStatus {
  const { HOME, USERPROFILE, PATH, Path, PATHEXT, PI_CODING_AGENT_DIR, LOCALAPPDATA, APPDATA } = env;
  return piProviderAuthStatus(PI_GOOGLE_AI_ULTRA_PROVIDER, { HOME, USERPROFILE, PATH, Path, PATHEXT, PI_CODING_AGENT_DIR, LOCALAPPDATA, APPDATA });
}

export function readSeatPoolCache(env: NodeJS.ProcessEnv = process.env, now = Date.now()): SeatPoolCacheV1 | null {
  try {
    const path = seatPoolPath(env);
    checkPoolDirectories(path, false);
    const report = decodeSeatPool(readPoolFile(path));
    const age = now - Date.parse(report.collected_at);
    return { status: age < 0 || age >= SEAT_POOL_STALE_MS ? 'stale' : 'ready', report };
  } catch {
    return null;
  }
}

/** The cache only serves settings. A request for the pool always observes the environment again. */
export function refreshSeatPool(env: NodeJS.ProcessEnv = process.env): { readonly report: SeatPoolV1; readonly stored: boolean } {
  const { configuration: { seats, base_seats, pool_overrides, unavailable_defaults }, probes } = readSeatsConfigurationWithProbes(env, { includeAgy: true });
  const report = buildSeatPool(seats, probes, new Date().toISOString(), pool_overrides, unavailable_defaults, base_seats);
  try {
    storeSeatPool(report);
    return { report, stored: true };
  } catch {
    return { report, stored: false };
  }
}

if (import.meta.main) {
  if (process.argv[2] === AGY_CATALOG_CHILD_ARG) {
    const probe = await readAgyCatalog();
    process.stdout.write(`${JSON.stringify(encodeAgyProbeRow(probe))}\n`, () => process.exit(0));
  } else {
    const probes: SeatPoolProbe[] = [];
    for (const [index, id] of CATALOG_RUNTIMES.entries()) probes.push(await probeSeatCatalog(id, process.argv[index + 2] ?? ''));
    let agy: ReturnType<typeof encodeAgyProbeRow> | undefined;
    if (process.argv[2 + CATALOG_RUNTIMES.length] === 'agy') {
      const agyProbe = await readAgyCatalog();
      probes.push(agyProbeToSeatPoolProbe(agyProbe));
      agy = encodeAgyProbeRow(agyProbe);
    }
    process.stdout.write(`${JSON.stringify({ probes, ...(agy === undefined ? {} : { agy }) })}\n`, () => process.exit(0));
  }
}

function assertNoActiveOverrideCleared(next: SeatsConfigV1, overrides: SeatOverridesV1): void {
  const blocked = (Object.keys(overrides) as SeatId[]).find(
    id => getSeatConfig(next, id) === null && overrides[id] !== undefined && overrides[id]?.active !== false,
  );
  if (blocked !== undefined) {
    throw new SeatsConfigurationError('seat_override_active', `Revoke the active owner override on ${blocked} before turning the seat off.`);
  }
}

export interface ApplySeatsSettingsOptions {
  readonly dry_run?: boolean;
  readonly platform?: string;
  /** A CLI set edits one seat at a time and can leave other blocked routes for repair. */
  readonly edit_seat?: SeatId;
  /** Enforce seat model catalog membership on these seats (used by CLI add/set). */
  readonly require_catalog_models?: readonly SeatId[];
  /** Optional test override for live terminal lookup by seat id. */
  readonly live_seat_terminals?: (id: CustomWorkerSeatId) => readonly string[];
}

function liveSeatTerminalsFor(id: CustomWorkerSeatId, env: NodeJS.ProcessEnv): readonly string[] {
  try {
    return hcList({ [RH_LABEL.seat]: id }, { env })
      .filter(terminal => terminal.state === 'live')
      .map(terminal => terminal.address);
  } catch (error) {
    if (error instanceof HerdrCoreError && error.reason === 'missing') return [];
    throw new SeatsConfigurationError(
      'seat_terminal_check_failed',
      `Could not check live terminals for ${id}: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
}

function removedCustomSeats(previous: SeatsConfigV1, next: SeatsConfigV1): readonly CustomWorkerSeatId[] {
  return customSeatIds(previous).filter(id => getSeatConfig(next, id) === null);
}

function assertRemovedCustomSeatsUnusedInRouting(removed: readonly CustomWorkerSeatId[], routing: SeatRoutingV1): void {
  for (const id of removed) {
    const classes = ROUTING_CLASSES.filter(task => routing[task].includes(id));
    if (classes.length > 0) {
      throw new SeatsConfigurationError(
        'seat_in_use',
        `Cannot remove ${id}: seats.routing (${classes.join(', ')}) still uses it. Remove it from routing first.`,
      );
    }
  }
}

interface SeatPoolSelectionRequest {
  readonly seat: SeatId;
  readonly selector: string;
  readonly audit: (previous: SeatConfigV1, next: SeatConfigV1) => void;
}

function selectPoolSettings(selection: SeatPoolSelectionRequest, current: SeatsConfiguration, platform: string, zaiEnvAuth: boolean) {
  const { seat: id, selector } = selection;
  const entry = seatPoolSelection(id, selector, current.pool_overrides);
  if (entry === undefined) throw new SeatsConfigurationError('seat_pool_entry_invalid', `Choose a route in the ${id} seat pool.`);
  const base = getSeatConfig(current.base_seats, id);
  const previous = getSeatConfig(current.seats, id);
  if (base === null || previous === null) throw new SeatsConfigurationError('seat_not_configured', `Configure the ${id} seat before selecting a pool route.`);
  const restriction = piUltraSeatRestriction({ ...entry, fleet: base.fleet }, { platform, zaiEnvAuth, piSubAgentModels: current.seats.pi_sub_agent_models });
  if (restriction !== null) throw new SeatsConfigurationError(restriction, SEAT_POOL_REASONS[restriction]);
  const route = { runtime: entry.runtime, model: entry.model, effort: entry.effort ?? null };
  applySeatOverrideToConfig(id, previous, route);
  const next = applySeatOverrideToConfig(id, base, route);
  if (seatRequiresEnabledHost(id, next) && !current.enabled_runtimes.includes(seatHostId(next.runtime))) {
    throw new SeatsConfigurationError('seat_runtime_not_enabled', `Enable ${next.runtime} in Hosts before selecting it for ${id}.`);
  }
  const owner = current.pool_overrides[id];
  let overrides = current.pool_overrides;
  if (selector === 'owner' && owner !== undefined) {
    const { active: _inactive, ...selected } = owner;
    overrides = { ...overrides, [id]: selected };
  } else if (owner !== undefined) {
    overrides = { ...overrides, [id]: { ...owner, active: false } };
  }
  return { seats: selector === 'owner' ? current.base_seats : withSeatConfig(current.base_seats, id, next), overrides, previous, next };
}

/** Replaces the `seats` section or selects one owner-whitelisted route through the same revision-checked writer. */
export async function applySeatsSettings(
  request: { readonly expected_revision: string } & ({ readonly seats: SeatsConfigV1 } | { readonly selection: SeatPoolSelectionRequest }),
  env: NodeJS.ProcessEnv = process.env,
  options: ApplySeatsSettingsOptions = {},
): Promise<SeatsSettingsResultV1> {
  if ('seats' in request && request.seats.custom !== undefined) {
    if (!isRecord(request.seats.custom) || Object.keys(request.seats.custom).some(id => !isCustomWorkerSeatId(id))) {
      throw new SeatsConfigurationError(
        'seat_id_invalid',
        'Custom seat ids must match ^worker-[a-z0-9][a-z0-9-]{0,30}$ and cannot be built-in seat ids.',
      );
    }
  }
  const requireCatalog = new Set<SeatId>(options.require_catalog_models ?? []);
  try {
    const selection = 'selection' in request ? request.selection : undefined;
    const current = selection === undefined ? undefined : readSeatsConfiguration(env);
    const pool = selection === undefined ? undefined : selectPoolSettings(selection, current!, options.platform ?? process.platform, hasInheritedZaiKey(env));
    const requested = 'seats' in request ? request.seats : pool!.seats;
    const retired = retiredSeatModelField(requested);
    if (retired !== null) throw new SeatsConfigurationError('seat_model_retired', `The model at ${retired} is retired. Choose another model.`);
    // Pre-lock reads (agy catalog, live terminals) run only when the expected revision matches so a stale revision
    // fails fast with revision_conflict and never triggers external probes unnecessarily.
    const seatIds = allSeatIds(requested);
    const snapshot = readGlobalConfiguration(env);
    const stored = snapshot.revision === request.expected_revision ? decodeSeatsSection(snapshot.config.seats, true) : null;
    if (stored !== null && selection === undefined) {
      const removed = removedCustomSeats(stored, requested);
      assertRemovedCustomSeatsUnusedInRouting(removed, requested.routing);
      for (const id of removed) {
        const live = (options.live_seat_terminals ?? (seat => liveSeatTerminalsFor(seat, env)))(id);
        if (live.length > 0) {
          throw new SeatsConfigurationError(
            'seat_in_use',
            `Cannot remove ${id}: live terminal(s) still use it (${live.join(', ')}). Close them first.`,
          );
        }
      }
    }
    const agyChecks = stored === null ? [] : seatIds.flatMap((id) => {
      const seat = getSeatConfig(requested, id);
      if (!agyEffortChanged(getSeatConfig(stored, id), seat)) return [];
      if (requireCatalog.has(id) && !seatModelInCatalog(id, seat)) return [];
      if (seat.model === null || !agyEffortValid(seat.model, seat.effort)) return [];
      return [{ id, seat }];
    });
    const catalog = agyChecks.length === 0 ? null : (current?.agy_probe ?? await readAgyCatalogOffThread(env));
    const prepareWrite = (config: Record<string, unknown>): { readonly next: SeatsConfigV1; readonly changed: string[]; readonly overrides: SeatOverridesV1 } => {
      const previous = decodeSeatsSection(config.seats, true);
      assertRemovedCustomSeatsUnusedInRouting(removedCustomSeats(previous, requested), requested.routing);
      const enabled = enabledRuntimesOf(config);
      if (pool !== undefined && selection !== undefined) {
        checkSeat(selection.seat, pool.next, enabled);
      } else {
        for (const id of options.edit_seat === undefined ? seatIds : [options.edit_seat]) {
          const seat = getSeatConfig(requested, id);
          if (seat !== null) checkSeat(id, seat, enabled, requireCatalog.has(id));
        }
      }
      if (catalog !== null) for (const { id, seat } of agyChecks) checkAgyEffort(id, seat, catalog);
      checkSeatRoutingModels(requested.routing);
      let next: SeatsConfigV1;
      if (options.edit_seat !== undefined) {
        const id = options.edit_seat;
        const candidate = getSeatConfig(requested, id);
        if (candidate !== null && candidate.model !== null && !seatModelShapeValid(candidate.runtime, candidate.model)) {
          throw new SeatsConfigurationError('seat_model_invalid', `The model at ${seatConfigField(id, 'model')} is not valid for ${candidate.runtime}.`);
        }
        next = decodeSeatsSection(withSeatConfig(config.seats === undefined ? requested : previous, id, candidate), true);
      } else {
        next = decodeSeatsSection(requested);
      }
      const overrides = pool?.overrides ?? decodeSeatOverridesForEditing(config.seat_overrides);
      assertNoActiveOverrideCleared(next, overrides);
      applySeatOverrides(next, overrides);
      const changed = changedKeys(previous, next);
      return { next, changed, overrides };
    };
    if (options.dry_run === true) {
      if (snapshot.revision !== request.expected_revision) {
        throw new SeatsConfigurationError('revision_conflict', 'The configuration file changed since it was last read.');
      }
      const { changed } = prepareWrite(snapshot.config);
      return { config_revision: snapshot.revision, changed_keys: changed };
    }
    const result = mutateGlobalConfiguration(env, (config) => {
      const { next, changed, overrides } = prepareWrite(config);
      if (pool !== undefined && selection !== undefined) {
        selection.audit(pool.previous, pool.next);
        return { config: { ...config, seats: next, ...(pool.overrides === current?.pool_overrides ? {} : { seat_overrides: overrides }) }, value: changed };
      }
      return { config: { ...config, seats: next }, value: changed };
    }, { expectedRevision: request.expected_revision, ...(selection === undefined ? {} : { render: renderJsonObjectUpdate }) });
    return { config_revision: result.revision, changed_keys: result.value };
  } catch (error) {
    if (error instanceof GlobalConfigurationError || error instanceof SeatOverrideValidationError || error instanceof AgySeatSettingsError) {
      throw new SeatsConfigurationError(error.code, error.message);
    }
    throw error;
  }
}

function validateOverrideRouteInput(request: SeatOverrideSetRequestV1): string {
  if (!isSeatId(request.seat)) {
    throw new SeatsConfigurationError('config_invalid', 'The seat_overrides seat is not valid.');
  }
  if (!(SEAT_RUNTIMES as readonly string[]).includes(request.runtime)) {
    throw new SeatsConfigurationError(
      'seat_runtime_not_allowed',
      `The runtime at seat_overrides.${request.seat}.runtime is not valid. Allowed values: ${SEAT_RUNTIMES.join(', ')}.`,
    );
  }
  if (request.owner_approved !== true) {
    throw new SeatsConfigurationError('owner_approval_required', 'Explicit owner approval is required to authorize a seat route override.');
  }
  const instruction = normalizeOverrideInstruction(request.instruction);
  if (instruction === null) {
    throw new SeatsConfigurationError('seat_override_instruction_invalid', 'Provide a single-line owner instruction between 1 and 280 characters.');
  }
  const modelValid = request.runtime === 'agy'
    ? seatModelShapeValid('agy', request.model)
    : request.model === null || overrideModelShapeValid(request.runtime, request.model);
  if (!modelValid) {
    throw new SeatsConfigurationError('seat_model_invalid', `The model at seat_overrides.${request.seat}.model is not valid for ${request.runtime}.`);
  }
  if (isRetiredSeatModel(request.model)) {
    throw new SeatsConfigurationError('seat_model_retired', `The model at seat_overrides.${request.seat}.model is retired. Choose another model.`);
  }
  checkEffort(`seat_overrides.${request.seat}.effort`, { model: request.model, effort: request.effort }, request.runtime);
  if (request.runtime === 'agy' && request.model !== null && !agyEffortValid(request.model, request.effort)) {
    throw new SeatsConfigurationError(
      'seat_effort_invalid',
      `The effort at seat_overrides.${request.seat}.effort is not valid for agy. Allowed values: ${EFFORT_LEVELS.join(', ')}.`,
    );
  }
  return instruction;
}

/**
 * Authorize one owner seat route override in `~/.repo-harness/config.json#seat_overrides` (#3641).
 * Reuses the range-checked configuration write lock; base catalog routes stay untouched in `seats`.
 */
export async function applySeatOverride(
  request: SeatOverrideSetRequestV1,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): Promise<SeatOverrideResultV1> {
  const instruction = validateOverrideRouteInput(request);
  try {
    const needsAgyCatalog = request.runtime === 'agy' && request.effort !== null
      && readSeatsConfigurationForEditing(env).enabled_runtimes.includes(seatHostId('agy'));
    const catalog = needsAgyCatalog ? await readAgyCatalogOffThread(env) : null;
    const result = mutateGlobalConfiguration(env, (config) => {
      const enabled = enabledRuntimesOf(config);
      if (!enabled.includes(seatHostId(request.runtime))) {
        throw new SeatsConfigurationError('seat_runtime_not_enabled', `Enable ${request.runtime} under Hosts before authorizing a ${request.seat} override.`);
      }
      const base = decodeSeatsSection(config.seats, true);
      if (getSeatConfig(base, request.seat) === null) {
        throw new SeatsConfigurationError('seat_not_configured', `Configure the ${request.seat} seat before authorizing a route override.`);
      }
      if (request.runtime === 'agy' && request.effort !== null) {
        if (catalog === null) {
          throw new SeatsConfigurationError('seat_effort_unverified', `agy did not report the effort menu of the seat_overrides.${request.seat}.model, so seat_overrides.${request.seat}.effort cannot be checked.`);
        }
        checkAgyEffort(request.seat, { model: request.model, effort: request.effort }, catalog, 'seat_overrides');
      }
      const currentOverrides = decodeSeatOverridesForEditing(config.seat_overrides);
      const override: SeatRouteOverrideV1 = {
        runtime: request.runtime,
        model: request.model,
        effort: request.effort,
        authorized_at: now.toISOString(),
        instruction,
      };
      const nextOverrides = decodeSeatOverridesForEditing({ ...currentOverrides, [request.seat]: override });
      decodeEffectiveSeatsWithBase({ ...config, seat_overrides: nextOverrides }, base);
      return { config: { ...config, seat_overrides: nextOverrides }, value: override.authorized_at };
    }, { expectedRevision: request.expected_revision, render: renderJsonObjectUpdate });
    return decodeSeatOverrideResult({
      config_revision: result.revision,
      seat: request.seat,
      active: true,
      authorized_at: result.value,
      changed_keys: [`seat_overrides.${request.seat}`],
    });
  } catch (error) {
    if (error instanceof GlobalConfigurationError) throw new SeatsConfigurationError(error.code, error.message);
    if (error instanceof SeatOverrideValidationError) throw new SeatsConfigurationError(error.code, error.message);
    throw error;
  }
}

/** Revoke one active owner seat route override, restoring the stored base catalog route in `seats`. */
export function revokeSeatOverride(
  request: SeatOverrideRevokeRequestV1,
  env: NodeJS.ProcessEnv = process.env,
): SeatOverrideResultV1 {
  if (!isSeatId(request.seat)) {
    throw new SeatsConfigurationError('config_invalid', 'The seat_overrides seat is not valid.');
  }
  if (request.owner_approved !== true) {
    throw new SeatsConfigurationError('owner_approval_required', 'Explicit owner approval is required to revoke a seat route override.');
  }
  try {
    const result = mutateGlobalConfiguration(env, (config) => {
      decodeSeatsSection(config.seats, true);
      const currentOverrides = decodeSeatOverridesForEditing(config.seat_overrides);
      if (currentOverrides[request.seat] === undefined) {
        throw new SeatsConfigurationError('seat_override_not_found', `No active owner override exists for the ${request.seat} seat.`);
      }
      const remainingEntries = Object.entries(currentOverrides).filter(([id]) => id !== request.seat);
      if (remainingEntries.length === 0) {
        const { seat_overrides: _removed, ...rest } = config;
        return { config: rest, value: true };
      }
      return { config: { ...config, seat_overrides: Object.fromEntries(remainingEntries) }, value: true };
    }, { expectedRevision: request.expected_revision, render: renderJsonObjectUpdate });
    return decodeSeatOverrideResult({
      config_revision: result.revision,
      seat: request.seat,
      active: false,
      authorized_at: null,
      changed_keys: [`seat_overrides.${request.seat}`],
    });
  } catch (error) {
    if (error instanceof GlobalConfigurationError) throw new SeatsConfigurationError(error.code, error.message);
    throw error;
  }
}
