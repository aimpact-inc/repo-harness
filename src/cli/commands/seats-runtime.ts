import { execFile } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { join } from 'path';
import { isPiAntigravityAcpModel } from '../../core/board/antigravity-acp-models';
import {
  decodeEffectiveSeats,
  decodeEffectiveSeatsWithBase,
  effectiveSeatsInvalidMessage,
  type SeatOverridesV1,
} from '../../core/board/seat-overrides';
import {
  AGY_READONLY_SEAT_TOOLS,
  ALLOWED_SEAT_FLEET_ROLES,
  AgySeatSettingsError,
  COUNCIL_TOOLS,
  DEFAULT_SEATS_CONFIG,
  isCouncilSeat,
  isWorkerSeat,
  seatConfigField,
  seatHostId,
  withSeatConfig,
  type AgyCatalogModel,
  type LaunchSeatId,
  type SeatConfigV1,
  type SeatId,
  type SeatsConfigV1,
} from '../../core/board/seats-settings';
import { SeatsConfigMigrationRequiredError } from '../../core/board/seats-settings-migration';
import { resolveCatalogRoute } from '../../core/board/model-catalog';
import { AGY_MINIMUM_VERSION, EMPTY_UNAVAILABLE_DEFAULTS, MAGPIE_EXTENSION_PATH, resolveCatalogRouteFromProbes, resolveDefaultSeats, type SeatPoolProbe, type UnavailableDefaultSeats } from '../../core/board/seat-pool';
import { claudeReserved, effectiveGatekeeper, effectiveSeatConfig, seatAccount, seatAccountQuotas, seatState, type SeatAccountQuotas, type SeatRouteV1 } from '../../core/board/seat-routing';
import { type QuotaAccount } from '../../core/board/quota';
import { readQuotaReport } from '../../effects/board/quota';
import { readGlobalConfiguration } from '../../effects/configuration/global-configuration';
import { piAntigravityPackages } from '../../effects/pi-host-probe';
import { bunGlobalPackageRoot } from '../installer/skill-projection';
import { SEAT_ENV, SEAT_REPOSITORY_ENV } from '../../core/board/seat-reset';
import { isRecord } from '../../core/evidence/is-record';
import { type CouncilMember } from '../../core/board/planner-consult';
import { type AgyProbe } from '../../effects/board/seats-catalog';
import { collectSeatPoolSnapshot, enabledRuntimesOf, probeAgySeat, SeatsConfigurationError, type SeatsConfiguration } from '../../effects/board/seats-configuration';
import { checkAntigravityHooks } from '../installer/targets/antigravity';
import { resolveAntigravityRepository } from '../hook/host-adapter';
import { EDIT_GUARD_SCOPE_SECTION } from '../hook/session-context';
import { SeatsCommandError } from './seats-labels';

export function plannedGatekeeper(route: SeatRouteV1): Exclude<SeatRouteV1, { id: null }> {
  if (route.id === null) throw new SeatsCommandError('seat_quota_exhausted', `No gatekeeper seat can launch. Route ${route.line}`);
  return route;
}

/**
 * The seat config that launches for `id` under the current quota, or the quota refusal. `modeKnown` is false when the
 * account of the launched seat has no fresh weekly reading (missing, unreadable or stale capture), so its mode is unknown.
 */
export async function quotaCheckedSeat(id: LaunchSeatId, seats: SeatsConfigV1, configured: SeatConfigV1, env: NodeJS.ProcessEnv,
  ownerException: string | undefined, overrides?: SeatOverridesV1, prefetchedQuota?: SeatAccountQuotas, seatsConfiguration?: SeatsConfiguration, agyProbe?: AgyProbe): Promise<{
  readonly id: LaunchSeatId | 'gatekeeper-fallback'; readonly seat: SeatConfigV1; readonly modeKnown: boolean;
  /** The Claude mode that `effectiveSeatConfig` read for this launch (#3091). */
  readonly claudeSaving: boolean;
}> {
  let quota: SeatAccountQuotas;
  if (prefetchedQuota !== undefined) {
    quota = prefetchedQuota;
  } else {
    const own = seatAccount(configured);
    const fallback = id === 'gatekeeper' && seats['gatekeeper-fallback'] !== null ? seatAccount(seats['gatekeeper-fallback']) : null;
    const extraAccounts = [own, fallback].filter((account): account is QuotaAccount => account !== null);
    const report = await readQuotaReport(env, seats.routing.exhausted_at_or_above_used, {
      extraAccounts,
      ...(seatsConfiguration === undefined ? {} : { seatsConfiguration }),
      ...(agyProbe === undefined ? {} : { agyProbe }),
    });
    quota = seatAccountQuotas(report.accounts, seats.routing);
  }
  const gatekeeper = id === 'gatekeeper' ? effectiveGatekeeper(seats, quota, overrides) : null;
  const launchedId = gatekeeper?.id === 'gatekeeper-fallback' ? 'gatekeeper-fallback' : id;
  const seat = gatekeeper?.id === 'gatekeeper-fallback'
    ? gatekeeper.seat
    : isCouncilSeat(id) ? configured : effectiveSeatConfig(id, withSeatConfig(seats, id, configured), quota, overrides)!;
  const account = seatAccount(seat);
  if (account !== null && seatState(launchedId, seat, quota) === 'exhausted') {
    throw new SeatsCommandError('seat_quota_exhausted', `The ${account} account is exhausted. Wait for quota before launching ${id}.${gatekeeper === null ? '' : ` Route ${gatekeeper.line}`}`);
  }
  const reserved = account === 'claude' && id !== 'advisor' && id !== 'orchestrator' && claudeReserved(quota);
  if (reserved && ownerException === undefined) {
    throw new SeatsCommandError(
      'seat_quota_reserved',
      'Claude is reserved for the advisor and the orchestrator. Use the quota routes, or pass --owner-exception <owner decision URL> for one launch.',
    );
  }
  // The exception lifts only this refusal, so a launch without one has nothing to record.
  if (!reserved && ownerException !== undefined) {
    throw new SeatsCommandError('owner_exception_invalid', `The ${id} launch has no quota reservation to lift. Launch it without --owner-exception.`);
  }
  return { id: launchedId, seat, modeKnown: account === null || quota[account].remaining !== null, claudeSaving: !isCouncilSeat(id) && quota.claude.mode === 'saving' };
}

const runStartupProbe = promisify(execFile);
// Claude gives each startup hook up to 30 seconds, then still has to close the stream.
const STARTUP_PROBE_TIMEOUT_MS = 45_000;

function claudeStartupHookConfirmed(stdout: string): boolean {
  return stdout.split('\n').some(line => {
    try {
      const event: unknown = JSON.parse(line);
      if (!isRecord(event) || event.type !== 'system' || event.subtype !== 'hook_response' || event.hook_event !== 'SessionStart'
        || event.hook_name !== 'SessionStart:startup' || event.outcome !== 'success' || event.exit_code !== 0 || typeof event.stdout !== 'string') return false;
      const response: unknown = JSON.parse(event.stdout);
      if (!isRecord(response) || !isRecord(response.hookSpecificOutput)) return false;
      const { hookEventName, additionalContext } = response.hookSpecificOutput;
      return hookEventName === 'SessionStart' && typeof additionalContext === 'string'
        && additionalContext.split('\n').includes(EDIT_GUARD_SCOPE_SECTION.content);
    } catch { return false; }
  });
}

export async function probeClaudeResetStartup(argv: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<string[]> {
  // Use the same executable, CLI flags, settings roots, and tool PATH in the probe and replacement.
  const names = ['HOME', 'PATH',
    'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_SAFE_MODE', 'CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_PERSONAL_HOOKS_OFF',
    'CLAUDE_CODE_MANAGED_SETTINGS_PATH', 'CLAUDE_CODE_REMOTE_SETTINGS_PATH',
  ];
  const binding = [
    ...names.flatMap(name => ['-u', name]), '-u', 'CLAUDECODE',
    ...names.flatMap(name => env[name] === undefined ? [] : [`${name}=${env[name]}`]),
  ];
  const probe = [...argv.filter(arg => !arg.startsWith(`${SEAT_ENV}=`) && !arg.startsWith(`${SEAT_REPOSITORY_ENV}=`)),
    '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-hook-events', '--no-session-persistence'];
  const unavailable = new Error('claude did not confirm the repo-harness SessionStart integration');
  const execution = runStartupProbe('/usr/bin/env', [...binding, ...probe], {
    cwd, env, timeout: STARTUP_PROBE_TIMEOUT_MS, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL',
  });
  execution.child.stdin?.end();
  const { stdout } = await execution.catch(() => { throw unavailable; });
  if (!claudeStartupHookConfirmed(stdout)) throw unavailable;
  return ['/usr/bin/env', ...binding, ...argv];
}

/** The rh Pi extension of the installed package. A Pi review seat without it would run with no hook, so a missing file stops the launch. */
export function installedPiExtension(env: NodeJS.ProcessEnv): string {
  const root = bunGlobalPackageRoot(env);
  const extension = root === null ? null : join(root, 'src', 'pi', 'extension.ts');
  if (extension === null || !existsSync(extension)) {
    throw new SeatsCommandError('pi_extension_missing', 'The installed repo-harness package has no Pi extension (src/pi/extension.ts); a Pi review seat needs it for the hook. Install the package with bun add -g repo-harness.');
  }
  return extension;
}

/**
 * The installed Pi provider extension path for isolated `--no-extensions` review seats (#4031).
 * Magpie lives at `<agentDir>/extensions/magpie.ts`; `pi-antigravity-acp-provider` loads from its installed package path.
 */
export function installedPiProviderExtension(
  model: string | null,
  env: NodeJS.ProcessEnv,
  cachedAntigravityPath?: string | null,
): string | undefined {
  if (model === null) return undefined;
  if (model.startsWith('magpie/')) {
    const agentDirectory = env.PI_CODING_AGENT_DIR || join(env.HOME ?? homedir(), '.pi', 'agent');
    const extensionPath = join(agentDirectory, MAGPIE_EXTENSION_PATH);
    try {
      return lstatSync(extensionPath, { throwIfNoEntry: false })?.isFile() === true ? extensionPath : undefined;
    } catch {
      return undefined;
    }
  }
  if (isPiAntigravityAcpModel(model)) {
    if (cachedAntigravityPath !== undefined) return cachedAntigravityPath ?? undefined;
    const { HOME, USERPROFILE, PATH, Path, PATHEXT, PI_CODING_AGENT_DIR, LOCALAPPDATA, APPDATA } = env;
    try {
      return piAntigravityPackages({ HOME, USERPROFILE, PATH, Path, PATHEXT, PI_CODING_AGENT_DIR, LOCALAPPDATA, APPDATA })
        .find(entry => entry.installed)?.installedPath ?? undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Carbon uses native `agy` unless the stored council runtime is `pi`. Fable uses Claude.
 * Astra uses Codex unless the stored council runtime is `pi`.
 * When `seats.council` is unset and probes are supplied, resolve from the detected hosts and fail closed (#4031).
 */
function councilMemberRoute(
  member: CouncilMember,
  seats: SeatsConfigV1,
  options?: { readonly probes?: readonly SeatPoolProbe[]; readonly enabledRuntimes?: readonly string[] },
) {
  const runtime = seats.council?.runtime;
  const nativeRoute = resolveCatalogRoute(member, 'native');
  const piRoute = resolveCatalogRoute(member, 'antigravity-acp') ?? resolveCatalogRoute(member, 'magpie');
  if (runtime === 'pi' && piRoute?.runtime === 'pi') return piRoute;
  if (seats.council === null && options?.probes !== undefined) {
    const candidates = [nativeRoute, piRoute].filter((route): route is NonNullable<typeof route> => route !== null);
    const resolved = resolveCatalogRouteFromProbes(`council member ${member}`, candidates, options.probes, {
      enabledRuntimes: options.enabledRuntimes,
      routing: seats.routing,
    });
    if (resolved.status === 'resolved') return resolved.route;
    throw new SeatsCommandError('seat_provider_unavailable', resolved.reason);
  }
  return nativeRoute ?? piRoute!;
}

export function resolveCouncilMemberSeat(
  member: CouncilMember,
  seats: SeatsConfigV1,
  _env: NodeJS.ProcessEnv,
  options?: { readonly probes?: readonly SeatPoolProbe[]; readonly enabledRuntimes?: readonly string[] },
): SeatConfigV1 {
  const selected = councilMemberRoute(member, seats, options);
  const stored = seats.council;
  const matchesStored = stored !== null && stored.runtime === selected.runtime && stored.model === selected.model;
  return {
    runtime: selected.runtime,
    model: selected.model,
    advisor_model: null,
    effort: matchesStored ? stored.effort : (selected.effort ?? null),
    tools: selected.runtime === 'agy' ? AGY_READONLY_SEAT_TOOLS : (stored?.tools ?? COUNCIL_TOOLS),
    fleet: selected.runtime === 'agy' ? [] : (stored?.fleet ?? ALLOWED_SEAT_FLEET_ROLES.council),
  };
}

export function configuredSeats(
  env: NodeJS.ProcessEnv,
  providedProbes?: readonly SeatPoolProbe[],
  providedAgyProbe?: AgyProbe,
  providedPiAntigravityPath?: string | null,
): {
  revision: string;
  config: Record<string, unknown>;
  seats: SeatsConfigV1;
  base_seats: SeatsConfigV1;
  overrides: SeatOverridesV1;
  pool_overrides: SeatOverridesV1;
  enabled_runtimes: readonly string[];
  unavailable_defaults: UnavailableDefaultSeats;
  probes?: readonly SeatPoolProbe[];
  agy_probe?: AgyProbe;
  pi_antigravity_path?: string | null;
} {
  let config: Record<string, unknown>;
  let revision: string;
  try { ({ config, revision } = readGlobalConfiguration(env)); } catch (error) { throw new SeatsCommandError('config_invalid', (error as Error).message); }
  const enabled_runtimes = enabledRuntimesOf(config);
  try {
    if (config.seats !== undefined) {
      const resolved = decodeEffectiveSeats(config);
      return {
        revision, config, seats: resolved.seats, base_seats: resolved.base_seats, overrides: resolved.overrides,
        pool_overrides: resolved.pool_overrides, enabled_runtimes, unavailable_defaults: EMPTY_UNAVAILABLE_DEFAULTS,
        ...(providedProbes === undefined ? {} : { probes: providedProbes }),
        ...(providedAgyProbe === undefined ? {} : { agy_probe: providedAgyProbe }),
        ...(providedPiAntigravityPath === undefined ? {} : { pi_antigravity_path: providedPiAntigravityPath }),
      };
    }
    const { overrides: activeOverrides } = decodeEffectiveSeats(config);
    const snapshot = providedProbes === undefined
      ? collectSeatPoolSnapshot(env, enabled_runtimes.includes(seatHostId('agy')))
      : {
        probes: providedProbes,
        ...(providedAgyProbe === undefined ? {} : { agy_probe: providedAgyProbe }),
        ...(providedPiAntigravityPath === undefined ? {} : { pi_antigravity_path: providedPiAntigravityPath }),
      };
    const defaults = resolveDefaultSeats(snapshot.probes, { enabledRuntimes: enabled_runtimes, overrides: activeOverrides });
    const resolved = decodeEffectiveSeatsWithBase(config, defaults.seats, false, DEFAULT_SEATS_CONFIG);
    return {
      revision, config, seats: resolved.seats, base_seats: resolved.base_seats, overrides: resolved.overrides,
      pool_overrides: resolved.pool_overrides, enabled_runtimes, unavailable_defaults: defaults.unavailable,
      probes: snapshot.probes,
      ...(snapshot.agy_probe === undefined ? {} : { agy_probe: snapshot.agy_probe }),
      ...(snapshot.pi_antigravity_path === undefined ? {} : { pi_antigravity_path: snapshot.pi_antigravity_path }),
    };
  } catch (error) {
    if (error instanceof SeatsConfigMigrationRequiredError || error instanceof AgySeatSettingsError || error instanceof SeatsConfigurationError) throw error;
    throw new SeatsCommandError('config_invalid', effectiveSeatsInvalidMessage(error));
  }
}

export function checkAgySeatConfig(id: SeatId, config: Record<string, unknown>, seat: SeatConfigV1): void {
  if (isWorkerSeat(id) && !seat.tools.includes('edit')) {
    throw new SeatsConfigurationError(
      'seat_tool_not_allowed',
      `The ${id} agy worker seat is configured read-only (missing edit). Enable edit for ${seatConfigField(id, 'tools')} in Settings before launching it.`,
    );
  }
  if (!enabledRuntimesOf(config).includes(seatHostId('agy'))) {
    throw new SeatsConfigurationError('seat_runtime_not_enabled', `Enable Antigravity in Hosts before launching the ${id}.`);
  }
}

export function checkedAgyRuntime(
  id: SeatId,
  config: Record<string, unknown>,
  seat: SeatConfigV1,
  env: NodeJS.ProcessEnv,
  existingProbe?: AgyProbe,
) {
  checkAgySeatConfig(id, config, seat);
  const probe = existingProbe ?? probeAgySeat(env);
  const field = seatConfigField(id, 'model');
  switch (probe.kind) {
    case 'not_installed': throw new SeatsCommandError('seat_runtime_missing', `Install agy before launching the ${id}. See ${field}.`);
    case 'unsupported': throw new SeatsCommandError('seat_runtime_unsupported', `The ${id} requires stable agy ${AGY_MINIMUM_VERSION} or later. See ${field}.`);
    case 'signed_out': throw new SeatsCommandError('seat_runtime_signed_out', `Sign in through agy before launching the ${id}. See ${field}.`);
    case 'unknown':
    case 'catalog_unknown': throw new SeatsCommandError('seat_runtime_unknown', `The agy installation or model catalog could not be checked. Retry the launch. See ${field}.`);
    case 'available': return probe;
  }
}

export function checkAgyLaunchTarget(id: SeatId, seat: SeatConfigV1, models: readonly AgyCatalogModel[], env: NodeJS.ProcessEnv, cwd: string): void {
  const model = models.find(item => item.id === seat.model);
  if (model === undefined) {
    throw new SeatsCommandError('seat_model_unavailable', `agy does not list the selected ${id} model. See ${seatConfigField(id, 'model')}.`);
  }
  if (seat.effort !== null && !(model.efforts ?? []).includes(seat.effort)) {
    throw new AgySeatSettingsError('seat_effort_invalid', id, 'effort');
  }
  let optedIn = false;
  try { optedIn = resolveAntigravityRepository({ cwd }).status === 'opted-in'; } catch { /* refuse unresolved checkouts */ }
  if (!optedIn) throw new SeatsCommandError('seat_checkout_not_opted_in', `Start the agy ${id} in a repo-harness opt-in checkout.`);
  const [activation, direct] = checkAntigravityHooks(env);
  if (activation.status !== 'ok' || direct.status !== 'ok') {
    throw new SeatsCommandError('antigravity_guard_unready', `On-disk activation: ${activation.status}. Direct guard: ${direct.status}. Run rh doctor for details.`);
  }
}
