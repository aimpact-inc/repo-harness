import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { parseJsonText } from '../../core/evidence/file-syntax';
import { CLAUDE_BUILTIN_AGENT_TYPES, buildSeatLaunch, type SeatLaunchV1 } from '../../core/board/seats-dispatch/seat-launch';
import { PI_GOOGLE_AI_ULTRA_PREFIX } from '../../core/board/google-ai-ultra-models';
import { AGY_GATEWAY_ENV_PREFIX, usesExplicitPiExtensions } from '../../core/board/seats-dispatch/seat-launch-runtimes';
import type { SeatLaunchOverrideV1 } from '../../core/board/seats-dispatch/seat-overrides';
import { SeatPaneNameError, seatPaneName, seatTabName } from '../../core/board/seats-dispatch/seat-pane-name';
import {
  AgySeatSettingsError,
  allSeatIds,
  getSeatConfig,
  isCouncilSeat,
  isReviewSeat,
  isWorkerSeat,
  seatConfigField,
  seatHostId,
  unavailablePiSeat,
  type RoutingClass,
  type SeatConfigV1,
  type SeatId,
} from '../../core/board/seats-settings';
import { RETIRED_SEAT_FLEET_ROLES, SeatsConfigMigrationRequiredError } from '../../core/board/seats-dispatch/seats-settings-migration';
import { shownModel, type SeatAccountQuotas, type SeatRouteV1 } from '../../core/board/seats-dispatch/seat-routing';
import { ClaudeAgentTypesError, claudeHostAgentTypes } from '../../effects/board/seats-dispatch/claude-agent-types';
import { resolveGitCommonDirectory } from '../../effects/git/common-directory';
import { pageStoreDirectory } from '../../effects/git/repository-identity';
import { NATIVE_PI_AGENT_DIR_ENV, nativePiAgentEnv, piAgentDir } from '../../effects/pi-agent-dir';
import { hasInheritedZaiKey, runPiAsync } from '../../effects/pi-host-probe';
import { mailboxServicePaths } from '../../effects/board/mailbox-paths';
import { SupervisorStartError, ensureSupervisor } from '../../effects/board/supervisor-start';
import { repoHarnessHome } from '../../effects/repo-harness-home';
import { RepoHarnessRegistryStrictError, repoCheckoutProbeEnv } from '../../effects/repo-registry';
import {
  SeatSandboxError,
  discoverLinuxGhConfigReadOnlyPath,
  discoverLinuxHerdrSocketPath,
  discoverLinuxHomeReadOnlyPaths,
  discoverOptionalHostWritableDirs,
  isSeatSandboxSupportedPlatform,
  prepareSeatSandboxWrapper,
  repoHarnessSandboxWritableDirs,
  resolveCanonicalSandboxPath,
  resolveHostConfigDirOverride,
  type SeatSandboxEditScope,
  type SeatSandboxHost,
  type PrepareSeatSandboxWrapperInput,
} from '../../effects/runtime/seat-sandbox';
import { HERDR_APP_NOT_SENT, HerdrSpaceMissingError, buildHerdrSeatPlacement, executeHerdrSeatPlacement, recordPendingTabPlacement, resolveRepositorySpace, seatLoginShell, withPendingTabPlacements, type HerdrAppTab } from '../../effects/terminal/herdr-app';
import { boardHostPorts } from '../../effects/terminal/herdr-board-ports';
import { HerdrCoreError, hcLabelPairs } from '../../effects/terminal/herdr-core';
import { jsonlReviewLaunchArgv, matchingWorkerTerminals } from '../../effects/board/acceptance-gate/review';
import { PiFleetRolesError, writePiFleetRoles } from '../../effects/board/seats-dispatch/pi-fleet-roles';
import { PiShellError, assertPiShell } from '../../effects/board/seats-dispatch/pi-shell';
import { piUltraLaunchArgv } from '../../effects/board/seats-dispatch/pi-ultra-launcher';
import { MANAGED_AGENTS } from '../../effects/terminal/task-role-profiles';
import { CouncilConsultError } from '../../core/board/seats-dispatch/planner-consult';
import { piSeatStartupFailedMessage } from '../../core/board/seats-dispatch/pi-seat-startup';
import { SEAT_POOL_REASONS, piUltraSeatRestriction, seatModelBlock, seatPoolHint, seatRuntimeBlock, unavailableDefaultSeatReason, type SeatPoolProbe } from '../../core/board/seats-dispatch/seat-pool';
import { waitForPiSeatStartup, type PiSeatStartupOptions } from '../../effects/board/seats-dispatch/pi-seat-startup';
import { type AgyProbe } from '../../effects/board/seats-catalog';
import { collectSeatPoolSnapshot, enabledRuntimesOf, SeatsConfigurationError } from '../../effects/board/seats-dispatch/seats-configuration';
import { AntigravityHooksPathError } from '../../effects/host-config/gate';
import { SeatsCommandError, checkOwnerException, launchMailboxAddress, panePrefix, seatCliArgv, seatCosignMode, seatId, seatLabels, selfLabelingArgv, type SeatLabelInput } from './seats-labels';
import { checkAgyLaunchTarget, checkAgySeatConfig, checkedAgyRuntime, configuredSeats, installedPiExtension, installedPiProviderExtension, plannedGatekeeper, quotaCheckedSeat } from './seats-runtime';
import { confirmCodexRestrictedFolderStartup, type CodexSeatStartupOptions } from '../../effects/board/seats-dispatch/codex-seat-startup';

/** A seat connects to the mailbox service without receiving write access to its directory. */
export function discoverMailboxSocketPath(env: NodeJS.ProcessEnv): string | null {
  const socketPath = mailboxServicePaths(env).socketPath;
  if (!isAbsolute(socketPath) || socketPath.includes('\0') || socketPath.includes('\n') || socketPath.includes('\r')) return null;
  const stat = lstatSync(socketPath, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isSocket()) return null;
  try {
    return join(realpathSync(dirname(socketPath)), basename(socketPath));
  } catch {
    return null;
  }
}

async function requireLaunchSupervisor(env: NodeJS.ProcessEnv): Promise<void> {
  try {
    await ensureSupervisor(env, { cliArgv: seatCliArgv() });
  } catch (error) {
    if (!(error instanceof SupervisorStartError)) throw error;
    throw new SeatsCommandError('seat_mailbox_unavailable', `${error.code}: ${error.message} No seat started.`);
  }
}

export type { SeatLaunchOverrideV1 };

export type SeatLaunchResult = SeatLaunchV1 & {
  readonly labels: readonly string[];
  readonly name: string | null;
  readonly tab: string | null;
  /** The owner decision URL that lifted the quota reservation for this launch (#2769). */
  readonly ownerException: string | null;
  /** Active owner route override applied to this launch (#3641); omitted when running the catalog route. */
  readonly ownerOverride?: SeatLaunchOverrideV1;
};

/** Pool probes and account quotas already read once by a batch caller such as `board dispatch`. */
export interface SeatLaunchPreflight {
  readonly probes?: readonly SeatPoolProbe[];
  readonly agyProbe?: AgyProbe;
  readonly quota?: SeatAccountQuotas;
  readonly routeClass?: RoutingClass;
}

function sandboxHostForRuntime(runtime: SeatConfigV1['runtime']): SeatSandboxHost {
  return runtime === 'agy' ? 'antigravity' : runtime;
}

function sandboxEditScopeForSeat(seat: SeatId, config: SeatConfigV1): SeatSandboxEditScope {
  return isWorkerSeat(seat) && config.tools.includes('edit') ? 'workspace' : 'tmp_only';
}

function canonicalPosixTmp(): string | null {
  try {
    return realpathSync('/tmp');
  } catch {
    return null;
  }
}

async function installedPiSubagentsExtension(env: NodeJS.ProcessEnv, cwd: string): Promise<string | undefined> {
  // Pi resolves npm, git and local sources, including trusted project packages.
  const packages = await runPiAsync(['list'], { ...env, PI_OFFLINE: '1' }, { cwd }).catch(() => '');
  // Installed paths are indented by four spaces. Pi lists project packages last.
  for (const line of packages.split(/\r?\n/).reverse()) {
    if (!line.startsWith('    ')) continue;
    const path = line.slice(4);
    if (!isAbsolute(path) || !existsSync(path)) continue;
    const manifest = join(path, 'package.json');
    try {
      const pkg = parseJsonText(readFileSync(manifest, 'utf8'), manifest) as { name?: unknown } | null;
      if (pkg?.name === 'pi-subagents') return path;
    } catch {
      // A listing without a readable package manifest proves no package identity.
    }
  }
  return undefined;
}

/** The launch and the effective seat config that it starts. */
export async function effectiveSeatLaunch(seat: string, labels: SeatLabelInput, env: NodeJS.ProcessEnv, cwd: string,
  { planned, preflight, terminal = 'new', prepareFleet = true, checkAvailability = false, configuredOverride, providerUnavailable, platform = process.platform, extraWritableDirs, startedAtMs }: {
    readonly planned?: SeatRouteV1; readonly preflight?: SeatLaunchPreflight; readonly terminal?: 'new' | 'existing';
    readonly prepareFleet?: boolean; readonly checkAvailability?: boolean;
    readonly configuredOverride?: SeatConfigV1; readonly providerUnavailable: (message: string) => Error;
    readonly platform?: string; readonly extraWritableDirs?: readonly string[]; readonly startedAtMs?: number;
  }): Promise<{
  readonly launch: SeatLaunchResult; readonly agentArgv: readonly string[];
  readonly sandboxWrap: (innerArgv: readonly string[]) => readonly string[];
  readonly effective: SeatConfigV1; readonly effectiveId: SeatId; readonly modeKnown: boolean;
}> {
  const id = seatId(seat);
  const resolvedSeats = configuredSeats(env, preflight?.probes, preflight?.agyProbe);
  const { config, seats, overrides, unavailable_defaults, probes: resolvedProbes, agy_probe: resolvedAgyProbe } = resolvedSeats;
  const configured = configuredOverride ?? getSeatConfig(seats, id);
  if (configured === null) throw new SeatsCommandError('seat_not_configured', `The ${id} seat is not configured. Configure it in the seats section before launch.`);
  // The board review passes the gatekeeper route that its plan checked: the launched seat is the planned one, with no second quota read.
  // The config is still read for the source of the brief and for the migration error.
  if (labels.ownerException !== undefined) {
    if (planned !== undefined) throw new SeatsCommandError('owner_exception_invalid', 'A planned gatekeeper launch takes no owner exception.');
    checkOwnerException(labels.ownerException, cwd, env);
  }
  const labelSet = seatLabels(id, labels);
  const plannedSeat = planned === undefined ? null : id === 'gatekeeper' ? plannedGatekeeper(planned)
    : planned.id === id ? planned : null;
  const runtimeSeat = plannedSeat?.id ?? id;
  if (plannedSeat === null && configuredOverride === undefined) {
    const unavailableReason = unavailableDefaultSeatReason(id, unavailable_defaults, overrides);
    if (unavailableReason !== null) throw providerUnavailable(unavailableReason);
  }
  const initialCandidate = plannedSeat?.seat ?? configured;
  const launchOverrides = plannedSeat?.substitution === undefined ? overrides : undefined;
  if (runtimeSeat === 'gatekeeper-light' && initialCandidate.runtime !== 'agy' && !enabledRuntimesOf(config).includes(seatHostId(initialCandidate.runtime))) {
    throw new SeatsConfigurationError('seat_runtime_not_enabled', `Enable ${initialCandidate.runtime} in Hosts before launching gatekeeper-light.`);
  }
  let agyProbe: ReturnType<typeof checkedAgyRuntime> | undefined;
  if (initialCandidate.runtime === 'agy') {
    if (prepareFleet) agyProbe = checkedAgyRuntime(runtimeSeat, config, initialCandidate, env, resolvedAgyProbe);
    else checkAgySeatConfig(runtimeSeat, config, initialCandidate);
  }
  const checkPool = checkAvailability && agyProbe === undefined;
  let poolAgyProbe = resolvedAgyProbe;
  let probes: readonly SeatPoolProbe[] = [];
  if (checkPool) {
    if (resolvedProbes !== undefined) {
      probes = resolvedProbes;
    } else {
      const collected = collectSeatPoolSnapshot(env, allSeatIds(seats).some(seatId => getSeatConfig(seats, seatId)?.runtime === 'agy'));
      probes = collected.probes;
      poolAgyProbe ??= collected.agy_probe;
    }
  }
  const unavailable = (modelSeat: SeatId, reason: string) => {
    throw providerUnavailable(`The ${id} seat cannot launch. ${reason} ${seatPoolHint(modelSeat, seats, probes)}`);
  };
  if (checkPool) {
    const reason = seatRuntimeBlock(runtimeSeat, initialCandidate.runtime, probes);
    if (reason !== null) unavailable(runtimeSeat, reason);
  }
  // The gatekeeper plan already checked the quota for its selected seat, including any fallback.
  const effectiveAgyProbe = agyProbe ?? poolAgyProbe;
  const { id: effectiveId, seat: effective, modeKnown, claudeSaving } = id === 'gatekeeper' && plannedSeat !== null
    ? { id: runtimeSeat, seat: plannedSeat.seat, modeKnown: true, claudeSaving: false }
    : await quotaCheckedSeat(id, seats, initialCandidate, env, labels.ownerException, launchOverrides, preflight?.quota, resolvedSeats, effectiveAgyProbe);
  if (effective.runtime === 'agy') {
    if (isReviewSeat(effectiveId) && effectiveId !== 'gatekeeper-fallback' && (labels.agyReview === undefined || labelSet === undefined)) {
      throw new SeatsCommandError('seat_runtime_unsupported', 'Use rh board review to launch this agy review seat with a bound review session.');
    }
    if (prepareFleet) {
      agyProbe ??= checkedAgyRuntime(effectiveId, config, effective, env, poolAgyProbe);
      checkAgyLaunchTarget(effectiveId, effective, agyProbe.models, env, cwd);
    } else {
      checkAgySeatConfig(effectiveId, config, effective);
    }
  }
  const restriction = piUltraSeatRestriction(effective, { platform, zaiEnvAuth: hasInheritedZaiKey(env), piSubAgentModels: seats.pi_sub_agent_models });
  if (restriction !== null) throw new SeatsConfigurationError(restriction, SEAT_POOL_REASONS[restriction]);
  if (checkPool && effective.runtime !== 'agy') {
    const reason = seatModelBlock(effectiveId, effective, seats, probes);
    if (reason !== null) unavailable(effectiveId, reason);
  } else if (effective.runtime !== 'agy') {
    const reason = unavailablePiSeat(effective, seats.routing);
    if (reason !== null) throw new SeatsCommandError('seat_provider_unavailable', `The ${id} seat cannot launch: ${reason}. See the quota routes.`);
  }
  const explicitPiExtensions = effective.runtime === 'pi' && usesExplicitPiExtensions(id);
  const piUltra = effective.runtime === 'pi' && effective.model?.startsWith(PI_GOOGLE_AI_ULTRA_PREFIX) === true;
  const nativeEnv = nativePiAgentEnv(env);
  const piEnv = explicitPiExtensions
    ? { ...nativeEnv, PI_CODING_AGENT_DIR: piAgentDir(env.HOME ?? env.USERPROFILE ?? homedir(), nativeEnv) }
    : nativeEnv;
  if (effective.runtime === 'pi') await assertPiShell(piEnv, cwd, { trustProject: !isReviewSeat(effectiveId) });
  // The pane name needs the registry prefix, so it comes only with the seat labels; the base tab name does not.
  const name = labels.repositoryId === undefined ? null : seatPaneName({
    prefix: panePrefix(cwd, env), seat: id, issue: isWorkerSeat(id) || isCouncilSeat(id) ? labels.issue : undefined,
    pr: isReviewSeat(id) ? labels.pr : undefined, release: labels.release, qualifier: labels.qualifier,
  });
  const tab = seatTabName(id, { issue: labels.issue, pr: labels.pr });
  const agentTypes = effective.runtime === 'claude' && effective.fleet.length > 0
    ? [...MANAGED_AGENTS, ...RETIRED_SEAT_FLEET_ROLES, ...CLAUDE_BUILTIN_AGENT_TYPES, ...claudeHostAgentTypes(env)]
    : [];
  const piRoleDirectory = prepareFleet && effective.runtime === 'pi' && effective.fleet.length > 0 ? writePiFleetRoles(effective.fleet, env, seats.pi_sub_agent_models) : undefined;
  const piHookExtension = explicitPiExtensions ? installedPiExtension(env) : undefined;
  const piProviderExtension = explicitPiExtensions ? installedPiProviderExtension(effective.model, piEnv) : undefined;
  const piSubagentsExtension = explicitPiExtensions && piRoleDirectory !== undefined
    ? await installedPiSubagentsExtension(piEnv, cwd)
    : undefined;
  const agy = effective.runtime === 'agy'
    ? { executable: prepareFleet ? agyProbe!.installation.command : 'agy', cwd }
    : undefined;
  const extraUnsetEnv = Object.keys(env).filter(key => key.startsWith(AGY_GATEWAY_ENV_PREFIX)).sort();
  let sandboxWrap: (innerArgv: readonly string[]) => readonly string[] = innerArgv => innerArgv;
  let outerSeatbelt = false;
  let sandboxEnv: readonly string[] | undefined;
  let sandboxRepoRoot: string | null = null;
  // Only a live launch may start the service. `seats argv` and dry runs inspect.
  const liveLaunch = checkAvailability && prepareFleet;
  const needsMailbox = launchMailboxAddress(id, labels) !== null;
  let mailboxSocketMissing = false;
  if (liveLaunch && needsMailbox) await requireLaunchSupervisor(env);
  if (isSeatSandboxSupportedPlatform(platform)) {
    const host = sandboxHostForRuntime(effective.runtime);
    const editScope = sandboxEditScopeForSeat(id, effective);
    const homeDir = env.HOME && env.HOME.length > 0 ? env.HOME : homedir();
    const canonicalHome = resolveCanonicalSandboxPath(homeDir, 'homeDir');
    const tmpDir = env.TMPDIR && env.TMPDIR.length > 0 ? env.TMPDIR : tmpdir();
    const canonicalTmp = resolveCanonicalSandboxPath(tmpDir, 'tmpDir');
    const rhHomeDir = repoHarnessHome(env);
    let gitCommonDir: string | null = null;
    try {
      gitCommonDir = resolveGitCommonDirectory(cwd, undefined, undefined, repoCheckoutProbeEnv(env));
    } catch {
      gitCommonDir = null;
    }
    const needsWritableGitCommonDir = editScope === 'workspace' || id === 'orchestrator';
    const posixTmp = canonicalPosixTmp();
    const explicitWorktreeRoot = env.REPO_HARNESS_WORKTREE_ROOT && env.REPO_HARNESS_WORKTREE_ROOT.length > 0
      ? env.REPO_HARNESS_WORKTREE_ROOT
      : null;
    const managedWorktreeRoot = explicitWorktreeRoot ?? posixTmp;
    const pageStore = needsWritableGitCommonDir && gitCommonDir !== null ? pageStoreDirectory(rhHomeDir, gitCommonDir) : null;
    // Seatbelt cannot create the parents of a granted directory, so the store exists before the policy that grants it.
    if (prepareFleet && pageStore !== null) mkdirSync(pageStore, { recursive: true, mode: 0o700 });
    const seatExtraWritableDirs: string[] = [
      ...repoHarnessSandboxWritableDirs(rhHomeDir),
      ...(pageStore === null ? [] : [pageStore]),
      ...discoverOptionalHostWritableDirs(host, canonicalHome, platform),
      ...(needsWritableGitCommonDir && gitCommonDir !== null ? [gitCommonDir] : []),
      ...(id === 'orchestrator' && managedWorktreeRoot !== null ? [managedWorktreeRoot] : []),
      ...(extraWritableDirs ?? []),
    ];
    const hostConfigDir = resolveHostConfigDirOverride(host, canonicalHome, nativeEnv);
    const linuxGhConfigDir = platform === 'linux' ? discoverLinuxGhConfigReadOnlyPath(canonicalHome, env) : null;
    const linuxHerdrSocket = platform === 'linux' ? discoverLinuxHerdrSocketPath(canonicalHome, env) : null;
    const mailboxSocket = platform === 'linux' ? discoverMailboxSocketPath(env) : null;
    mailboxSocketMissing = platform === 'linux' && needsMailbox && mailboxSocket === null;
    if (liveLaunch && mailboxSocketMissing) {
      throw new SeatsCommandError('seat_mailbox_unavailable', 'The seat sandbox cannot mount the mailbox socket: its path is not a regular UNIX socket. No seat started.');
    }
    const runtimeSocketPaths = [...new Set([linuxHerdrSocket, mailboxSocket].filter((path): path is string => path !== null))];
    const linuxPiRolePaths = platform === 'linux' && piRoleDirectory !== undefined ? [piRoleDirectory] : [];
    const protectedDirs = [
      ...(!needsWritableGitCommonDir && gitCommonDir !== null ? [gitCommonDir] : []),
      ...(linuxGhConfigDir === null ? [] : [linuxGhConfigDir]),
      ...linuxPiRolePaths,
    ];
    const extraProtectedWriteDirs = protectedDirs.length > 0 ? protectedDirs : undefined;
    const extraReadOnlyPaths = platform === 'linux'
      ? [
        ...discoverLinuxHomeReadOnlyPaths(canonicalHome, env, {
          executables: [effective.runtime, ...(agy ? [agy.executable] : []), process.execPath],
        }),
        ...(linuxGhConfigDir === null ? [] : [linuxGhConfigDir]),
        ...linuxPiRolePaths,
        ...(!needsWritableGitCommonDir && gitCommonDir !== null ? [gitCommonDir] : []),
      ]
      : undefined;
    const sandbox: Omit<PrepareSeatSandboxWrapperInput, 'env'> = {
      host,
      editScope,
      homeDir: canonicalHome,
      tmpDir: canonicalTmp,
      repoRoot: cwd,
      managedWorktreeRoot: editScope === 'workspace'
        ? (platform === 'linux' ? explicitWorktreeRoot : managedWorktreeRoot)
        : null,
      extraWritableDirs: seatExtraWritableDirs,
      extraProtectedWriteDirs,
      extraReadOnlyPaths,
      runtimeSocketPaths: runtimeSocketPaths.length === 0 ? undefined : runtimeSocketPaths,
      repoHarnessHomeDir: rhHomeDir,
      hostConfigDir,
      platform,
      dryRun: !prepareFleet,
    };
    if (piUltra) {
      const agentDirectory = piAgentDir(canonicalHome, nativeEnv);
      sandboxWrap = argv => piUltraLaunchArgv({ sandbox, agentDirectory, piIndex: argv.indexOf('--provider') - 1,
        requiresZaiEnvAuth: effective.fleet.length > 0 }, argv);
    } else {
      const wrapper = prepareSeatSandboxWrapper({ ...sandbox, env });
      outerSeatbelt = wrapper.platform === 'darwin';
      sandboxEnv = wrapper.sandboxEnv;
      sandboxWrap = wrapper.wrapArgv;
      sandboxRepoRoot = wrapper.profile.repoRoot;
    }
  }
  if (nativeEnv !== env && !piUltra) sandboxEnv = [...(sandboxEnv ?? []), `PI_CODING_AGENT_DIR=${nativeEnv.PI_CODING_AGENT_DIR}`];
  const codexReviewCwd = effective.runtime === 'codex' && isReviewSeat(id)
    ? sandboxRepoRoot ?? realpathSync(cwd)
    : undefined;
  // Live launches (seatTabLaunch and board dispatch's seatLaunch) check availability and stamp worker start time;
  // `rh seats argv` leaves checkAvailability false so its printed argv stays deterministic.
  const effectiveStartedAtMs = startedAtMs ?? (checkAvailability ? Date.now() : undefined);
  const launch = buildSeatLaunch(id, effective, config.seats === undefined ? 'defaults' : 'seats', agentTypes, {
    paneName: name ?? undefined, repositoryId: labels.repositoryId, piRoleDirectory, piHookExtension, piProviderExtension, piSubagentsExtension, claudeSaving, agy, extraUnsetEnv,
    outerSeatbelt, sandboxEnv, codexReviewCwd, startedAtMs: effectiveStartedAtMs, routeClass: preflight?.routeClass, unsetMailboxKey: labelSet === undefined, mailboxCliArgv: seatCliArgv(),
    cosign: seatCosignMode(id, labels),
  });
  const argv = [...launch.argv];
  if (nativeEnv !== env) argv.splice(1, 0, '-u', NATIVE_PI_AGENT_DIR_ENV);
  if (terminal === 'existing' && effective.runtime !== 'agy' && effective.runtime !== 'codex') {
    const executable = Bun.which(effective.runtime, { PATH: env.PATH ?? '' });
    if (executable === null) throw new SeatsCommandError('seat_runtime_missing', `${effective.runtime} is missing from the launch PATH.`);
    // Run the checked executable even when the requester's parent shell has a different PATH.
    argv[argv.indexOf(effective.runtime)] = executable;
  }
  const sandboxedArgv = [...sandboxWrap(argv)];
  const labeledArgv = labelSet === undefined ? sandboxedArgv : selfLabelingArgv(id, labels, sandboxedArgv, env, mailboxSocketMissing);
  const activeOverride = configuredOverride === undefined ? launchOverrides?.[effectiveId] : undefined;
  const ownerOverride: SeatLaunchOverrideV1 | undefined = activeOverride === undefined ? undefined : {
    seat: effectiveId,
    runtime: activeOverride.runtime,
    model: shownModel(seatConfigField(effectiveId, 'model'), activeOverride.model),
    effort: activeOverride.effort,
    authorized_at: activeOverride.authorized_at,
  };
  return { effective, effectiveId, modeKnown, agentArgv: argv, sandboxWrap, launch: {
    ...launch,
    argv: labelSet === undefined ? sandboxedArgv : (terminal === 'new' ? seatLoginShell(labeledArgv) : labeledArgv),
    labels: labelSet === undefined ? [] : hcLabelPairs(labelSet), name, tab, ownerException: labels.ownerException ?? null,
    ...(ownerOverride === undefined ? {} : { ownerOverride }),
  } };
}

export interface SeatTabInput {
  readonly cwd: string;
  readonly task: string;
  readonly focus: boolean;
}

function reviewPreferredWorkers(labels: SeatLabelInput, cwd: string, env: NodeJS.ProcessEnv): readonly string[] {
  if (labels.repositoryId === undefined) return [];
  const read = boardHostPorts({ env }).seatTerminals(labels.repositoryId);
  if (read.status !== 'observed') return [];
  return matchingWorkerTerminals({
    terminals: read.terminals,
    issues: labels.issue === undefined ? [] : [labels.issue],
    pr: labels.pr,
    cwd,
  });
}

/**
 * `seats launch` (#3166): place the `seats argv` launch in a Herdr.app pane (explicit-ID `pane.split` up to 3 panes
 * per tab, else `tab.new`). A seat that no pane shows is invisible to the person, so a refused placement fails the
 * launch and no headless terminal starts in its place.
 */
export async function seatTabLaunch(
  seat: string,
  labels: SeatLabelInput,
  input: SeatTabInput,
  providerUnavailable: (message: string) => Error,
  env: NodeJS.ProcessEnv = process.env,
  startupOptions?: PiSeatStartupOptions,
  codexStartupOptions?: CodexSeatStartupOptions,
): Promise<{
  readonly launch: Omit<SeatLaunchResult, 'argv'> & { readonly argv?: readonly string[] }; readonly model: string | null;
  readonly modelField: string | null; readonly space: string; readonly placement: Record<string, unknown>;
}> {
  const { launch, effective, effectiveId } = await effectiveSeatLaunch(seat, labels, env, input.cwd, { checkAvailability: true, providerUnavailable, startedAtMs: Date.now() });
  const field = seatConfigField(effectiveId, 'model');
  const modelField = shownModel(field, effective.model) === field ? field : null;
  const agy = launch.runtime === 'agy';
  const review = isReviewSeat(launch.seat);
  const preferredTerminals = review && labels.repositoryId !== undefined
    ? reviewPreferredWorkers(labels, input.cwd, env)
    : undefined;
  const launchedArgv = agy ? [...launch.argv, '-i', input.task]
    : review ? jsonlReviewLaunchArgv(launch.argv, input.task)
    : launch.argv;
  const { placement, tabName, space } = openSeatTab({
    ...(launch.tab === null ? {} : { name: launch.tab }),
    folder: input.cwd,
    focus: input.focus,
    ...(labels.repositoryId === undefined ? {} : { repositoryId: labels.repositoryId }),
    ...(preferredTerminals === undefined ? {} : { preferredTerminals }),
    ...(agy || review ? { argv: launchedArgv } : { argv: launchedArgv, task: input.task }),
  }, env, modelField, agy);
  if (launch.runtime === 'pi' && labels.repositoryId !== undefined) {
    const startup = await waitForPiSeatStartup({
      placement,
      expected: {
        repository: labels.repositoryId,
        seat: launch.seat,
        ...(labels.issue === undefined ? {} : { issue: labels.issue }),
        ...(labels.pr === undefined ? {} : { pr: labels.pr }),
      },
    }, { env, ...startupOptions });
    if (startup.status === 'exited') {
      throw new SeatsCommandError('seat_startup_failed', piSeatStartupFailedMessage({
        seat: launch.seat,
        modelSeat: effectiveId,
        terminal: startup.terminal!,
      }));
    }
  }
  if (launch.runtime === 'codex' && review && labels.repositoryId !== undefined) {
    await confirmCodexRestrictedFolderStartup({
      placement,
      argv: launchedArgv,
      expected: {
        repository: labels.repositoryId,
        seat: launch.seat,
        ...(labels.pr === undefined ? {} : { pr: labels.pr }),
      },
    }, { env, ...codexStartupOptions });
  }
  const updatedLaunch = { ...launch, tab: tabName };
  const { argv: _argv, ...summary } = updatedLaunch;
  return { launch: modelField === null ? updatedLaunch : summary, model: modelField ?? effective.model, modelField, space, placement };
}

interface SeatPlacementRequest {
  /** The seat cwd; its repository selects the Herdr.app space (#4067). */
  readonly folder: string;
  readonly argv: readonly string[];
  readonly name?: string;
  readonly task?: string;
  readonly focus?: boolean;
  readonly preferredTerminals?: readonly string[];
  /** Optional GitHub numeric repository ID (`repo-harness.repository`) for live-seat space cross-checking (#4174). */
  readonly repositoryId?: string;
}

const sanitizePlacement = (raw: Record<string, unknown>, privateTask: boolean): Record<string, unknown> => (
  !privateTask
    ? raw
    : Object.fromEntries(Object.entries(raw).filter(([key, value]) =>
      ['tab', 'pane', 'terminal', 'space'].includes(key) && typeof value === 'string' && /^[a-z0-9/_-]+$/iu.test(value)))
);

export function openSeatTab(
  request: SeatPlacementRequest,
  env: NodeJS.ProcessEnv,
  modelField: string | null = null,
  privateTask = false,
  pendingByTab?: Map<string, Set<string>>,
): { readonly placement: Record<string, unknown>; readonly tabName: string | null; readonly space: string } {
  const formatDetail = (error: HerdrCoreError) =>
    modelField !== null ? `${error.reason}. See ${modelField}` : privateTask ? error.reason : error.message;
  let space: string;
  let tabs: readonly HerdrAppTab[];
  try {
    ({ id: space, tabs } = resolveRepositorySpace(request.folder, {
      env,
      ...(request.repositoryId === undefined ? {} : { repositoryId: request.repositoryId }),
    }));
  } catch (error) {
    if (!(error instanceof HerdrCoreError)) throw error;
    // `herdr-app ls` is read-only: no tab or split request was sent yet.
    throw new SeatsCommandError('seat_tab_failed', `Herdr.app opened no tab: ${formatDetail(error)}. No seat started. Run the launch on the machine that shows the Herdr.app window.`);
  }
  const effectiveTabs = pendingByTab === undefined ? tabs : withPendingTabPlacements(tabs, pendingByTab);
  try {
    const planned = buildHerdrSeatPlacement({
      space,
      folder: request.folder,
      argv: request.argv,
      ...(request.task === undefined ? {} : { task: request.task }),
      ...(request.focus === undefined ? {} : { focus: request.focus }),
      baseTabName: request.name ?? null,
      tabs: effectiveTabs,
      preferredTerminals: request.preferredTerminals,
    });
    const raw = executeHerdrSeatPlacement(planned, { env });
    if (pendingByTab !== undefined) recordPendingTabPlacement(pendingByTab, planned, raw);
    return { placement: sanitizePlacement(raw, privateTask), tabName: planned.tabName, space };
  } catch (error) {
    if (!(error instanceof HerdrCoreError)) throw error;
    const detail = formatDetail(error);
    if (HERDR_APP_NOT_SENT.has(error.reason)) {
      throw new SeatsCommandError('seat_tab_failed', `Herdr.app opened no tab in space ${space}: ${detail}. No seat started. Run the launch on the machine that shows the Herdr.app window.`);
    }
    throw new SeatsCommandError('seat_tab_unknown', `Herdr.app did not confirm the tab in space ${space}: ${detail}. The tab may exist: check hc ls before a retry. No headless seat was started.`);
  }
}

/** The structured error line of the seat launch commands. */
export function writeLaunchError(error: unknown): void {
  const code = error instanceof SeatsCommandError || error instanceof ClaudeAgentTypesError || error instanceof PiFleetRolesError || error instanceof PiShellError || error instanceof SeatPaneNameError
    || error instanceof RepoHarnessRegistryStrictError || error instanceof SeatsConfigMigrationRequiredError || error instanceof CouncilConsultError
    || error instanceof SeatsConfigurationError || error instanceof AgySeatSettingsError
    || error instanceof AntigravityHooksPathError || error instanceof HerdrSpaceMissingError || error instanceof SeatSandboxError ? error.code : 'seat_launch_failed';
  process.stderr.write(`${JSON.stringify({ ok: false, error: code, message: (error as Error).message,
    ...(error instanceof SeatsConfigMigrationRequiredError ? { next_action: error.next_action } : {}) })}\n`);
  process.exitCode = 1;
}
