import { globalConfigurationPath, mutateGlobalConfiguration, restoreGlobalConfiguration } from '../../effects/configuration/global-configuration';
import { retryWindowsSharingRace } from '../../effects/atomic-append';
import { bunGlobalPackageRoot, expectedSkillProjections } from './skill-projection';
import { configurationReceiptPath } from './configuration-ownership';
import { expectedOf, hostConfigPaths, hostConfigPathsAt, hostPathKey, observeFile, putVault, readLedger, readProjectedLedger, removeTarget, replaceTarget, resolveHostPath, writeLedger, type HostConfigPaths } from '../../effects/host-config/store';
import { ensureSelfIgnoringDirectory, isSelfIgnoreGuard, SELF_IGNORE_NAME } from '../../effects/self-ignoring-directory';
import { antigravityAgentsDirHostPath, antigravityMcpConfigHostPath, antigravitySkillsDirHostPath, canAdoptHostSymlink, openHostConfigGate, ownsPathEntry, piGlobalRulesHostPath, planFileRevert, planPathRevert, planPathRevertEntry, recordReleasedPathClaims, recoverRetiredPathWrites, rollbackHostConfigTransaction, type HostConfigAdoption, type HostConfigRevertEntry } from '../../effects/host-config/gate';
import { snapshotHostConfigWrite, withHostConfigFileTransaction } from '../../effects/host-config/transaction-files';
import { AGY_SEAT_AGENT_DIR_PATTERN } from '../../core/board/seat-launch';
import { FileSyntaxError } from '../../core/evidence/file-syntax';
import { namingTomlFile } from '../../core/host-config/toml-fragment';
import { migrateCodexConfigRecords, planCodexConfigMigration } from './codex-config-migration';
import { migrateJsonConfigRecords, planJsonConfigMigration } from './json-config-migration';
import { antigravityDirMatches, pathRecordIsCurrent, pathRecordKey, pathRecordsDigest, readPathRecords, readPathRecordSet, registerSupportedPathRecords, writePathRecords, type PathRecords } from '../../effects/host-config/path-records';
import { fragmentHasOwnershipProof, HostConfigError, type CodegraphRetirementHost, type FileRecord, type FragmentRecord, type HostPath, type PathCommitted, type PathRecord, type PathRecordHost, type PathRecordKind, type RetiredMaterial, type Sha256 } from '../../core/host-config/types';
import type { TargetId } from './types';
import { globalContextBackupEligible, globalContextPath } from './global-context';
import { acquireRuntimeTransactionLock, assertRuntimeTransactionContext, globalRuntimeScope, runtimeTransactionLockRelativePath, runtimeTransactionRoot, withRuntimeTransactionContext, type RuntimeTransactionContext, type RuntimeTransactionLock, type RuntimeTransactionScope } from '../../effects/locking/runtime-transaction-lock';
import { exclusiveDirectoryLockOwnerLiveness, readExclusiveDirectoryLockOwner } from '../../effects/locking/exclusive-directory-lock';
import { currentProcessStartTime } from '../../effects/locking/process-start-time';
import { randomUUID } from 'crypto';
import { windowsProtectedHelperConfigPath } from '../../effects/runtime/protected-helper-platform';
import { isRecord } from '../../core/evidence/is-record';
import {
  cpSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { requireHome } from '../../effects/repo-harness-home';
import { basename, dirname, join, posix, resolve, win32 } from 'path';
import {
  compareManagedHookProjection,
  type HookHost,
} from './managed-entries';
import {
  mutationPathSkillNames as catalogMutationPathSkillNames,
  packageEnabledOnProfile,
  requiredExplicitExternalDependencyInstallGroups,
  selectionOwnedSkillNames,
  facadesForSelection,
  hostSkillPlacements,
  type SkillSurfaceCatalog,
} from '../../core/skill-surface/catalog';
import {
  HOST_PROGRAM_PLUGINS,
  hardDependencyPluginIds,
  installSelectionCommand,
  UPDATE_COMMAND,
  isCommandPlugin,
  isHostProgramPlugin,
  isSurfaceOwner,
  ownerEnabled,
  PLUGIN_IDS,
  type PluginId,
  type PluginSelection,
  type SurfaceOwner,
} from '../../core/skill-surface/plugin-manifest';
import { antigravitySkillRoot, hostSkillRoot, providerSkillLock, stagedSkillRoot, syncSkillRoots, type SkillHost } from '../../effects/host-skill-roots';
import { MANAGED_AGENTS } from '../../effects/terminal/task-role-profiles';
import { hashManagedTree } from '../../effects/managed-tree';
import { readWorkflowPolicyDocument } from '../../effects/state/resolve-effective-state';
import { POLICY_PATH } from '../../core/workflow/policy-schema';
import { capabilitySourceModeOf } from '../../effects/architecture/capability-resolver';
import { ownedPiPackages, piPackagePresent, piPackageRemoval, planPiAntigravityPackage, planPiPackage, recordedPiPackages, removePiPackage, type PiPackageStep } from './pi-package';
import { piExecutable } from '../../effects/pi-executable';
import { loadSkillSurfaceCatalog } from '../../core/skill-surface/bundled-catalog';
import { version as PACKAGE_VERSION } from '../../../package.json';
import { pluginRepair } from './architecture-selection';
import type { KeptPlugin, SkippedPlugin } from './selection-lines';
import { RETIRED_CLI_NAME } from '../../core/skill-surface/cli-name';
import {
  keepMovedRepositoryLedgers, keepOlderParentCopy, lstatExists, movedLedgersKept, readOlderParentCopy,
  restoreMovedRepositoryLedgers, restoreOlderParentFiles,
} from './install-transaction-files';
import {
  enabledPlugins,
  INSTALL_STATE_PROTOCOL,
  installProfileStatePath,
  InstallStateError,
  readRecordedInstallState,
  type InstallProfile,
  type RecordedInstallSnapshot,
  type RecordedInstallState,
} from '../../effects/host-config/install-state';

export const INSTALL_HOSTS = ['claude', 'codex', 'pi'] as const;
const AGENT_FLEET_FILE = new RegExp(
  `/(?:\\.claude/agents/(?:${MANAGED_AGENTS.join('|')})\\.md|\\.codex/agents/(?:${MANAGED_AGENTS.join('|')})\\.toml)$`,
);

/** The recorded state after the source check of each Pi package. Host path ownership lives in the ledger's path records. */
export type InstallState = RecordedInstallState;

export type InstallStateSnapshot = RecordedInstallSnapshot;

/** One ledger path record as `rh install --state` shows it. */
export interface OwnershipEntry {
  readonly path: string;
  readonly owner: string;
  readonly host: PathRecordHost;
  readonly kind: PathRecordKind;
  readonly type: PathCommitted['type'];
  readonly current: boolean;
}

export interface OwnerProbe {
  readonly status: 'present' | 'missing';
  readonly evidence: readonly string[];
  /** The named checks that found no evidence. */
  readonly missing: readonly string[];
}

export interface InstallStateStatus extends InstallState {
  /** A projection of the ledger's path records. */
  readonly ownership: readonly OwnershipEntry[];
  /** Record keys outside the root of their host: rh does not act on them, and the next record write drops them. */
  readonly ownership_outside_root: readonly string[];
  /** Record keys that name no install surface (path, owner or kind): rh does not act on them, and the next record write drops them. */
  readonly ownership_unsupported: readonly string[];
  /** `core` and each enabled plugin. */
  readonly probes: Readonly<Partial<Record<SurfaceOwner, OwnerProbe>>>;
  readonly drift: {
    readonly status: 'consistent' | 'drift';
    readonly missing_owners: readonly SurfaceOwner[];
    readonly surface_drift: readonly string[];
  };
}

/**
 * The plugin set of a selection on this host. `run` drives the setup steps;
 * `record` is the set that the install state stores. They differ only by the
 * `kept` plugins, whose ledger surfaces stay untouched.
 */
export interface SelectionResolution {
  readonly run: readonly PluginId[];
  readonly record: readonly PluginId[];
  readonly skipped: readonly SkippedPlugin[];
  readonly kept: readonly KeptPlugin[];
  /** Plugins that a complete refresh would add; a partial refresh never grows the recorded set. */
  readonly notAdded: readonly PluginId[];
}

interface HostSurfaceSnapshot {
  readonly path: string;
  readonly existed: boolean;
  readonly backup_path: string | null;
}

export interface InstallHostTransaction {
  readonly protocol: 1;
  readonly backup_root: string;
  readonly snapshots: readonly HostSurfaceSnapshot[];
}

export interface InstallPlan {
  readonly hosts: typeof INSTALL_HOSTS;
  readonly pi_package: PiPackageStep;
  readonly pi_antigravity_package: PiPackageStep;
  readonly skill_projections: ReturnType<typeof expectedSkillProjections>;
  readonly protocol: typeof INSTALL_STATE_PROTOCOL;
  readonly selection: PluginSelection;
  readonly requested_plugins: readonly PluginId[];
  readonly current_plugins: readonly PluginId[] | null;
  readonly install: readonly PluginId[];
  readonly keep: readonly PluginId[];
  readonly remove: readonly PluginId[];
  readonly skipped: readonly SkippedPlugin[];
  readonly state_path: string;
}

export const CODEGRAPH_CONFIG_MARKER = 'codegraph-config-projection';

function adapterHasRequiredProjection(path: string, host: HookHost, env: NodeJS.ProcessEnv): boolean {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as { hooks?: unknown };
    const projection = compareManagedHookProjection(parsed.hooks ?? {}, host, env);
    // A selection transition may probe still-present managed routes before the
    // installer rewrites the adapter. Extra routes are tolerated by this
    // presence probe, but any required route field drift, duplicate, or
    // missing route is not.
    return projection.error === undefined && projection.mismatches.every((mismatch) => mismatch.kind === 'unexpected');
  } catch {
    return false;
  }
}

const FACADE_NAME_PREFIX = 'repo-harness-';

const SKILL_HOSTS: readonly SkillHost[] = ['codex', 'claude', 'pi'];

function hostSkillRoots(home: string, env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return [...new Set([...SKILL_HOSTS.map(host => hostSkillRoot(home, host, env)), ...effectiveSkillRoots(PLUGIN_IDS, env)])];
}

/**
 * The skill hosts that a selection manages. The Pi root is the `pi` plugin's
 * surface, so discovery and probes never read it without `pi`: a copy left
 * there is not evidence and not a record.
 */
function selectedSkillHosts(plugins: readonly PluginId[]): readonly SkillHost[] {
  return SKILL_HOSTS.filter((host) => host !== 'pi' || plugins.includes('pi'));
}

/**
 * Discovery records every owner-marked repo-harness-* directory, including a
 * name that later leaves the catalog. The state reader accepts the same
 * bounded set, so a committed receipt stays readable until removal.
 */
function isDiscoveredFacadePath(path: string, home: string, env: NodeJS.ProcessEnv): boolean {
  const name = basename(path);
  return name.startsWith(FACADE_NAME_PREFIX) && hostSkillRoots(home, env).some((root) => join(root, name) === path);
}

/**
 * The plugin manifest's surface map for paths outside the skill catalog, and
 * the catalog owner for skill paths. The Pi skill root is the `pi` plugin's
 * surface, whatever package it holds. Null means that no selection owns the path.
 */
export function ownerForInstallPath(path: string, env: NodeJS.ProcessEnv = process.env, suppliedCatalog?: SkillSurfaceCatalog): SurfaceOwner | null {
  const normalized = path.replaceAll('\\', '/');
  const name = normalized.split('/').at(-1) ?? '';
  const home = requireHome(env);
  const inAntigravity = dirname(path) === antigravitySkillRoot(home);
  const inSkills = inAntigravity || [...hostSkillRoots(home, env), stagedSkillRoot(home)].includes(dirname(path));
  if (inSkills && normalized.startsWith(`${hostSkillRoot(home, 'pi', env).replaceAll('\\', '/')}/`)) return 'pi';
  if (name === 'repo-harness' && inSkills) return 'core';
  if (inSkills) {
    const catalog = suppliedCatalog ?? loadSkillSurfaceCatalog();
    const pkg = catalog.packages.find(entry => entry.name === name);
    if (inAntigravity) return pkg?.hosts.includes('antigravity') ? pkg.owner : null;
    if (pkg?.kind === 'facade' || pkg?.kind === 'provider-skill') return pkg.owner;
    // The installer writes the Herdr skill itself (configureRequiredHerdrSkill), outside the selection projection.
    if (pkg?.name === 'herdr') return pkg.owner;
    if (selectionOwnedSkillNames(catalog).includes(name)) return pkg!.owner;
    const obsidianSelection = requiredExplicitExternalDependencyInstallGroups(catalog, 'obsidian-memory', ['claude', 'codex']);
    if (obsidianSelection.status !== 'selected') {
      throw new Error(`invalid Obsidian dependency selection: ${obsidianSelection.status}:${obsidianSelection.name}`);
    }
    if (obsidianSelection.groups.some(({ skills }) => skills.includes(name))) return pkg!.owner;
  }
  if (AGENT_FLEET_FILE.test(normalized)) return 'core';
  if (normalized.endsWith('/bin/archctx')) return 'architecture';
  if (normalized.endsWith('/bin/rh')) return 'core';
  // The retired 0.32 CLI link; `rh update` removes it inside the host transaction.
  if (normalized.endsWith('/bin/repo-harness')) return 'core';
  return null;
}

function fleetTargets(home: string, roles: readonly string[]) {
  return roles.flatMap((agent) => [
    { host: 'codex' as const, path: join(home, '.codex', 'agents', `${agent}.toml`) },
    { host: 'claude' as const, path: join(home, '.claude', 'agents', `${agent}.md`) },
  ]);
}

/** Generated agent fleet targets written by scripts/install-agent-fleet.sh. */
export function agentFleetTargetPaths(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return fleetTargets(requireHome(env), MANAGED_AGENTS).map(({ path }) => path);
}

const RETIRED_AGENT_ROLES = ['fast-worker', 'deep-worker', 'root-cause-prover', 'gatekeeper'];

// #3306 keeps these exact historical paths readable while older installs or their vault copies can still name them.
export function retiredAgentFleetTargets(env: NodeJS.ProcessEnv) {
  return fleetTargets(requireHome(env), RETIRED_AGENT_ROLES);
}

/** Exclude legacy adoption by recorded host and filename even after the user moves the host root. */
export function isHistoricalRetiredAgentRecord(key: string, record: PathRecord): boolean {
  if (record.owner !== 'core' || record.committed.type !== 'file' || (record.host !== 'claude' && record.host !== 'codex')) return false;
  const filename = basename(key);
  const extension = record.host === 'claude' ? '.md' : '.toml';
  return RETIRED_AGENT_ROLES.some(role => filename === `${role}${extension}`);
}

function recordKeyOrNull(env: NodeJS.ProcessEnv, path: string): string | null {
  try { return pathRecordKey(env, path); } catch { return null; }
}

function retiredAgentKeys(env: NodeJS.ProcessEnv): ReadonlyMap<string, 'codex' | 'claude'> {
  const keys = new Map<string, 'codex' | 'claude'>();
  for (const { path, host } of retiredAgentFleetTargets(env)) {
    const key = recordKeyOrNull(env, path);
    if (key !== null) keys.set(key, host);
  }
  return keys;
}

export function retiredAgentRecordCheck(env: NodeJS.ProcessEnv): (key: string, record: PathRecord) => boolean {
  const hosts = retiredAgentKeys(env);
  return (key, record) => hosts.get(key) === record.host && isHistoricalRetiredAgentRecord(key, record);
}

/** Called under the global runtime lock before rebuilding the ledger or taking a new snapshot. */
export function recoverRetiredAgentFleet(env: NodeJS.ProcessEnv, transaction?: string): void {
  recoverRetiredPathWrites(hostConfigPaths(env), retiredAgentKeys(env), transaction);
}

/** Retire recorded agents inside the install/update transaction. */
export function retireAgentFleet(env: NodeJS.ProcessEnv, transaction: string) {
  const isRetired = retiredAgentRecordCheck(env);
  const retired = Object.entries(readPathRecords(env)).filter(([key, record]) => isRetired(key, record)).map(([key]) => key);
  if (!retired.length) return [];
  return openHostConfigGate({ env }).revertPaths(retired, { transaction, retire: true });
}

export const RETIRED_WAZA_RULE_FILES = ['anti-patterns.md', 'chinese.md', 'durable-context.md', 'english.md'] as const;
export const RETIRED_WAZA_SKILL_NAMES = ['think', 'hunt', 'check', 'health'] as const;

type RetiredWazaRuleHost = 'claude' | 'codex' | 'staged';
export type WazaRetirementTarget = TargetId | 'both';

function retiredWazaRuleHostRoots(
  env: NodeJS.ProcessEnv,
  target: WazaRetirementTarget = 'both',
): readonly { readonly host: RetiredWazaRuleHost; readonly root: string }[] {
  const home = requireHome(env);
  if (target === 'antigravity') return [];
  if (target === 'claude') return [{ host: 'claude', root: join(home, '.claude') }];
  if (target === 'codex') return [{ host: 'codex', root: join(home, '.codex') }];
  return [
    { host: 'claude', root: join(home, '.claude') },
    { host: 'codex', root: join(home, '.codex') },
    { host: 'staged', root: join(home, '.agents') },
  ];
}

function retiredWazaRuleKeys(
  env: NodeJS.ProcessEnv,
  target: WazaRetirementTarget = 'both',
): ReadonlyMap<string, RetiredWazaRuleHost> {
  const paths = hostConfigPaths(env);
  const keys = new Map<string, RetiredWazaRuleHost>();
  for (const { host, root } of retiredWazaRuleHostRoots(env, target)) {
    let resolvedRoot: string;
    try { resolvedRoot = resolveHostPath(paths, root); } catch { continue; }
    for (const file of RETIRED_WAZA_RULE_FILES) {
      keys.set(join(resolvedRoot, 'rules', file), host);
    }
  }
  return keys;
}

/** Historical Waza shared-rule path records kept readable so pre-upgrade ledgers migrate, update, and uninstall cleanly. */
export function isHistoricalRetiredWazaRuleRecord(key: string, record: PathRecord): boolean {
  if (record.owner !== 'core' || record.committed.type !== 'file' || record.kind === 'user_managed') return false;
  if (record.host !== 'claude' && record.host !== 'codex' && record.host !== 'staged') return false;
  return basename(dirname(key)) === 'rules'
    && (RETIRED_WAZA_RULE_FILES as readonly string[]).includes(basename(key));
}

export function retiredWazaRuleRecordCheck(
  env: NodeJS.ProcessEnv,
  target: WazaRetirementTarget = 'both',
): (key: string, record: PathRecord) => boolean {
  const hosts = retiredWazaRuleKeys(env, target);
  return (key, record) => hosts.get(key) === record.host && isHistoricalRetiredWazaRuleRecord(key, record);
}

/** Historical Waza skill path records kept readable so pre-upgrade ledgers remain valid until `rh update` releases them. */
export function isHistoricalRetiredWazaSkillRecord(key: string, record: PathRecord): boolean {
  if (record.kind !== 'created') return false;
  if (record.committed.type !== 'symlink' && record.committed.type !== 'directory') return false;
  if (record.host !== 'claude' && record.host !== 'codex' && record.host !== 'pi'
    && record.host !== 'antigravity' && record.host !== 'staged') return false;
  if (record.owner !== (record.host === 'pi' ? 'pi' : 'core')) return false;
  return (RETIRED_WAZA_SKILL_NAMES as readonly string[]).includes(basename(key));
}

export function retiredWazaSkillRecordCheck(
  env: NodeJS.ProcessEnv,
  target: WazaRetirementTarget = 'both',
): (key: string, record: PathRecord) => boolean {
  const home = requireHome(env);
  const keys = new Map<string, 'claude' | 'codex' | 'pi' | 'staged'>();
  const addRoots = (host: 'claude' | 'codex' | 'pi' | 'staged', roots: readonly string[]) => {
    for (const root of new Set(roots)) {
      for (const name of RETIRED_WAZA_SKILL_NAMES) {
        const key = recordKeyOrNull(env, join(root, name));
        if (key !== null) keys.set(key, host);
      }
    }
  };
  if (target === 'claude' || target === 'both') addRoots('claude', [hostSkillRoot(home, 'claude', env), join(home, '.claude', 'skills')]);
  if (target === 'codex' || target === 'both') addRoots('codex', [hostSkillRoot(home, 'codex', env), join(home, '.codex', 'skills')]);
  if (target === 'both') {
    addRoots('pi', [hostSkillRoot(home, 'pi', env)]);
    addRoots('staged', [stagedSkillRoot(home)]);
  }
  const includeAntigravity = target === 'antigravity' || target === 'both';
  let antigravitySkillsDir: string | null = null;
  return (key, record) => {
    if (!isHistoricalRetiredWazaSkillRecord(key, record)) return false;
    if (record.host === 'antigravity') {
      if (!includeAntigravity) return false;
      antigravitySkillsDir ??= antigravitySkillsDirHostPath(env);
      return antigravityDirMatches(antigravitySkillsDir, dirname(key));
    }
    return keys.get(key) === record.host;
  };
}

/** Called under the global runtime lock before rebuilding the ledger or taking a new snapshot. */
export function recoverRetiredWazaRules(env: NodeJS.ProcessEnv, transaction?: string): void {
  recoverRetiredPathWrites(hostConfigPaths(env), retiredWazaRuleKeys(env, 'both'), transaction);
}

const FLEET_RECEIPT = 'agent-fleet-user-managed.json';

/** The fleet receipt of a release before #2896, which the one-shot migration moves into the ledger. */
export function fleetReceiptPath(env: NodeJS.ProcessEnv): string {
  return join(requireHome(env), '.repo-harness', FLEET_RECEIPT);
}

/** The path records that a producer edits, by key. */
type RecordMap = Map<string, PathRecord>;

function ownerSelected(record: PathRecord, plugins: readonly PluginId[]): boolean {
  return record.kind === 'user_managed' || (isSurfaceOwner(record.owner) && ownerEnabled(record.owner, plugins));
}

/** The records that a selection commits: no record of a plugin outside `plugins`. */
function selectionRecords(records: RecordMap, plugins: readonly PluginId[]): Record<string, PathRecord> {
  return Object.fromEntries([...records].filter(([, record]) => ownerSelected(record, plugins)));
}

/**
 * The current records that a rebuilt set carries: each path still on disk
 * unchanged, each `user_managed` record, each `replaced` record (it holds the
 * vault reference of a user file), and every record of a kept plugin.
 */
function carriedRecords(prior: PathRecords, kept: readonly PluginId[] = []): RecordMap {
  return new Map(Object.entries(prior).filter(([key, record]) => (
    record.kind === 'user_managed' || record.kind === 'replaced' || (kept as readonly string[]).includes(record.owner) || pathRecordIsCurrent(key, record)
  )));
}

/** A Pi package source that an install may own: the Bun global package root, with the `pi` plugin enabled. */
export function validPiPackage(source: string, env: NodeJS.ProcessEnv, plugins: readonly PluginId[]): boolean {
  return plugins.includes('pi') && source === bunGlobalPackageRoot(env);
}

/**
 * The mandatory runtime dependencies that repo-harness pins in its package
 * dependencies. Bun hoists them beside the CLI package, so a CLI install
 * rewrites them and a host transaction must restore them with the CLI.
 */
export const ARCHCTX_PACKAGES = ['archctx', 'archctx-contracts'] as const;

export function installProfileHostMutationPaths(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const home = requireHome(env);
  const bunRoot = env.BUN_INSTALL ?? join(home, '.bun');
  const { repoHarnessSkills: skills, externalSkills } = catalogMutationPathSkillNames(loadSkillSurfaceCatalog());
  const paths = [
    join(bunRoot, 'bin', 'rh'),
    join(bunRoot, 'bin', RETIRED_CLI_NAME),
    join(bunRoot, 'bin', 'archctx'),
    join(bunRoot, 'install', 'global', 'package.json'),
    join(bunRoot, 'install', 'global', 'bun.lock'),
    join(bunRoot, 'install', 'global', 'bun.lockb'),
    join(bunRoot, 'install', 'global', 'node_modules', 'repo-harness'),
    ...ARCHCTX_PACKAGES.map(name => join(bunRoot, 'install', 'global', 'node_modules', name)),
    join(home, '.codex', 'hooks.json'),
    join(home, '.codex', 'config.toml'),
    // The gate writes the file that a dotfile link names, so the snapshot holds that file as well as the link.
    resolveHostPath(hostConfigPaths(env), join(home, '.codex', 'config.toml')),
    join(home, '.claude', 'settings.json'),
    join(home, '.claude.json'),
    join(home, '.repo-harness', 'config.json'),
    installProfileStatePath(env),
    configurationReceiptPath(home),
    // A rollback that restores `~/.codex/config.toml` restores its ledger records with it.
    hostConfigPaths(env).ledger,
    providerSkillLock(home, env).path,
  ];
  for (const root of hostSkillRoots(home, env)) {
    for (const skill of [...skills, ...externalSkills]) paths.push(join(root, skill));
  }
  for (const skill of externalSkills) {
    paths.push(join(stagedSkillRoot(home), skill));
  }
  paths.push(...agentFleetTargetPaths(env));
  // Install and update rewrite the managed Global Working Rules block. A path
  // whose copy would fail (unreadable or special file) stays out of the
  // backup; the rules plan skips that file and never writes it.
  for (const host of ['codex', 'claude'] as const) {
    const path = globalContextPath(home, host);
    if (globalContextBackupEligible(path)) paths.push(path);
  }
  return [...new Set(paths)];
}

function isAntigravitySeatAgentRecord(agentsDir: string, key: string, record: PathRecord): boolean {
  const agentDir = dirname(key);
  return record.host === 'antigravity' && record.owner === 'core' && record.kind === 'created'
    && record.committed.type === 'file' && record.link_target === undefined
    && basename(key) === 'agent.md' && AGY_SEAT_AGENT_DIR_PATTERN.test(basename(agentDir))
    && antigravityDirMatches(agentsDir, dirname(agentDir));
}

export function antigravitySeatAgentRecords(agentsDir: string, records: PathRecords): PathRecords {
  return Object.fromEntries(Object.entries(records).filter(([key, record]) => isAntigravitySeatAgentRecord(agentsDir, key, record)));
}

/** List legacy-looking agents without removal authority. Call after checking the agents root. */
export function unrecordedAntigravitySeatAgents(agentsDir: string, records: PathRecords): string[] {
  if (!lstatSync(agentsDir, { throwIfNoEntry: false })) return [];
  const recorded = new Set(Object.keys(records).map(key => basename(dirname(key))));
  const kept: string[] = [];
  for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
    if (!AGY_SEAT_AGENT_DIR_PATTERN.test(entry.name) || recorded.has(entry.name)) continue;
    const dir = join(agentsDir, entry.name);
    const file = join(dir, 'agent.md');
    if (entry.isSymbolicLink()) kept.push(dir);
    else if (entry.isDirectory() && lstatSync(file, { throwIfNoEntry: false })) kept.push(file);
  }
  return kept;
}

/**
 * The install surfaces that a path record may name: the host mutation paths,
 * a repo-harness-* facade in a host skill root, and the exact retired fleet
 * paths for retirement and vault recovery. A record outside this set never
 * grants a write or a removal.
 */
export function supportedPathRecord(env: NodeJS.ProcessEnv): (key: string, record: PathRecord) => boolean {
  const keys = (paths: readonly string[]) => new Set(paths.map(path => recordKeyOrNull(env, path)).filter((key): key is string => key !== null));
  const isRetired = retiredAgentRecordCheck(env);
  const isRetiredWazaRule = retiredWazaRuleRecordCheck(env);
  const isRetiredWazaSkill = retiredWazaSkillRecordCheck(env);
  const catalog = loadSkillSurfaceCatalog();
  const { repoHarnessSkills } = catalogMutationPathSkillNames(catalog);
  const antigravitySkillNames = new Set(
    catalog.packages
      .filter((pkg) => (pkg.source !== null && !pkg.explicitOnly && (pkg.kind === 'router' || pkg.kind === 'facade' || pkg.kind === 'provider-skill'))
      || (pkg.kind === 'external' && pkg.hosts.includes('antigravity')))
      .map((pkg) => pkg.name),
  );
  let antigravityRoots: { readonly skills: string; readonly agents: string } | null = null;
  const getAntigravityRoots = () => (antigravityRoots ??= {
    skills: antigravitySkillsDirHostPath(env),
    agents: antigravityAgentsDirHostPath(env),
  });
  const allowed = keys([...installProfileHostMutationPaths(env), ...effectiveSkillRoots(PLUGIN_IDS, env).flatMap(root => repoHarnessSkills.map(name => join(root, name)))]);
  const fleet = keys(agentFleetTargetPaths(env));
  const facadeRoots = new Set([...keys(hostSkillRoots(requireHome(env), env).map((root) => join(root, FACADE_NAME_PREFIX)))].map((key) => dirname(key)));
  return (key, record) => {
    if (isRetired(key, record) || isRetiredWazaRule(key, record) || isRetiredWazaSkill(key, record)) return true;
    if (!isSurfaceOwner(record.owner)) return false;
    if (record.host === 'antigravity') {
      const { skills, agents } = getAntigravityRoots();
      const name = basename(key);
      if (record.kind !== 'created') return false;
      if (antigravityDirMatches(skills, dirname(key))) {
        return antigravitySkillNames.has(name) || name.startsWith(FACADE_NAME_PREFIX);
      }
      return isAntigravitySeatAgentRecord(agents, key, record);
    }
    return record.kind === 'user_managed'
      ? fleet.has(key)
      : allowed.has(key) || (basename(key).startsWith(FACADE_NAME_PREFIX) && facadeRoots.has(dirname(key)));
  };
}

registerSupportedPathRecords(supportedPathRecord);

function skippedOwnership(env: NodeJS.ProcessEnv): Pick<InstallStateStatus, 'ownership_outside_root' | 'ownership_unsupported'> {
  const { outside, unsupported } = readPathRecordSet(env);
  return { ownership_outside_root: outside, ownership_unsupported: unsupported };
}

/**
 * The skill roots that scripts/sync-codex-installed-copies.sh writes for a
 * selection. The shell reads the same syncSkillRoots result from
 * skill-surface-select.ts.
 */
export function effectiveSkillRoots(plugins: readonly PluginId[], env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const roots = syncSkillRoots(env, requireHome(env), plugins);
  return [roots.codex, roots.claude, roots.pi].filter((root): root is string => root !== null);
}

/** Only rh runtime files and the Bun package have whole-file snapshots. */
export function installProfileTransactionPaths(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const home = requireHome(env);
  const bunRoot = env.BUN_INSTALL ?? join(home, '.bun');
  return [
    ...['rh', RETIRED_CLI_NAME, 'archctx'].map(name => join(bunRoot, 'bin', name)),
    ...['package.json', 'bun.lock', 'bun.lockb'].map(name => join(bunRoot, 'install/global', name)),
    ...['repo-harness', ...ARCHCTX_PACKAGES].map(name => join(bunRoot, 'install/global/node_modules', name)),
    globalConfigurationPath(env), installProfileStatePath(env), configurationReceiptPath(home), hostConfigPaths(env).ledger,
    ...(process.platform === 'win32' ? [windowsProtectedHelperConfigPath()] : []),
  ];
}

/**
 * The script receives only absent paths, current paths of the selected owner,
 * and links that the gate can adopt. 0.34.0 linked some facades into every
 * root but recorded one.
 * `sourceRoot` is the exact root string that the writer gets: the targets are
 * built as the writer builds them (`$SOURCE_ROOT/$source`).
 */
export function planSkillSync(
  plugins: readonly PluginId[],
  env: NodeJS.ProcessEnv = process.env,
  catalog = loadSkillSurfaceCatalog(),
  sourceRoot?: string,
  profile: InstallProfile = 'local',
) {
  const { repoHarnessSkills } = catalogMutationPathSkillNames(catalog);
  const prior = readPathRecords(env);
  const selected = new Set(facadesForSelection(catalog, plugins, profile));
  const pkgByName = new Map(catalog.packages.map(pkg => [pkg.name, pkg]));
  const selectedForHost = (host: SkillHost, name: string): boolean => {
    if (!selected.has(name)) return false;
    const pkg = pkgByName.get(name);
    return pkg === undefined || pkg.hosts.includes(host);
  };
  const linkSources = new Map<string, string>();
  if (sourceRoot !== undefined) {
    linkSources.set('repo-harness', sourceRoot);
    for (const pkg of catalog.packages) {
      if (pkg.kind !== 'facade' || pkg.source === null || !selected.has(pkg.name)) continue;
      const target = join(sourceRoot, pkg.source);
      if (existsSync(join(target, 'SKILL.md'))) linkSources.set(pkg.name, target);
    }
  }
  const declared = new Map<string, { path: string; owner: SurfaceOwner; adopt?: string }>();
  const roots = syncSkillRoots(env, requireHome(env), plugins);
  for (const root of effectiveSkillRoots(plugins, env)) {
    const host: SkillHost = root === roots.codex ? 'codex' : root === roots.claude ? 'claude' : 'pi';
    const names = new Set(repoHarnessSkills);
    if (statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      for (const name of readdirSync(root)) {
        const path = join(root, name);
        if (name.startsWith(FACADE_NAME_PREFIX) || (lstatSync(path).isSymbolicLink() && !existsSync(path))) names.add(name);
      }
    }
    for (const name of names) {
      const path = join(root, name);
      const key = pathRecordKey(env, path);
      const record = prior[key];
      const owner = ownerForInstallPath(path, env, catalog) ?? (record && isSurfaceOwner(record.owner) ? record.owner : null);
      if (owner === null || (!ownerEnabled(owner, plugins) && !record)) continue;
      const entry = lstatSync(path, { throwIfNoEntry: false });
      const projects = name === 'repo-harness' || selectedForHost(host, name);
      // An unrecorded entry can be declared for projection only. Retirement needs a ledger record.
      if ((!entry || !record) && !projects) continue;
      const target = entry?.isSymbolicLink() ? readlinkSync(path) : undefined;
      const adopt = projects ? linkSources.get(name) : undefined;
      if (!record && adopt !== undefined && target === adopt) {
        declared.set(key, { path, owner, adopt });
        continue;
      }
      if (entry && !ownsPathEntry(record, owner, key, projects ? 'refresh' : 'exact')
        && !(target !== undefined && canAdoptHostSymlink(env, key, host, owner, record, target))) continue;
      declared.set(key, { path, owner });
    }
  }
  const providers = hostSkillPlacements(catalog, undefined, profile);
  const integrations = new Set(catalog.packages.filter(pkg => pkg.kind === 'integration').map(pkg => pkg.name));
  const retired = [...declared.values()].filter(({ path }) => {
    const name = basename(path), root = dirname(path);
    const host: SkillHost = root === roots.codex ? 'codex' : root === roots.claude ? 'claude' : 'pi';
    return lstatExists(path) && name.startsWith(FACADE_NAME_PREFIX) && !selectedForHost(host, name) && !providers[host].includes(name) && !integrations.has(name);
  }).map(entry => entry.path);
  return { declared: [...declared.values()], retired };
}

/** Config adoption commits before the runtime snapshot, including a protocol 5 state with an older adapter. */
export function migrateRuntimeHostConfig(env: NodeJS.ProcessEnv): void {
  requireHome(env);
  migrateCodexConfigRecords(env);
  migrateJsonConfigRecords(env);
}

export function hostPathReplacementRefused(error: unknown): error is HostConfigError {
  return error instanceof HostConfigError && error.code === 'host_config_replacement_refused';
}

/** Standalone writers use the same runtime lock and transaction as install. */
export function withHostConfigTransaction<T>(env: NodeJS.ProcessEnv, transaction: string | undefined,
  run: (root: string, runtimeLock?: RuntimeTransactionContext) => T, beforeSnapshot?: () => void,
  held?: { readonly runtimeLock: RuntimeTransactionContext; readonly snapshotPaths: readonly string[] }): T {
  requireHome(env);
  if (transaction !== undefined) return withHostConfigFileTransaction(transaction, () => run(transaction));
  return withRuntimeTransactionContext(globalRuntimeScope(env), held?.runtimeLock, runtimeLock => {
    beforeSnapshot?.();
    const paths = held?.snapshotPaths ?? installProfileTransactionPaths(env);
    const current = beginInstallHostTransaction(paths, env, { runtimeLock });
    try {
      const result = withHostConfigFileTransaction(current.backup_root, () => run(current.backup_root, runtimeLock));
      commitInstallHostTransaction(current);
      return result;
    } catch (error) {
      try { rollbackInstallHostTransaction(current); }
      catch (restore) { throw new AggregateError([error, restore], `host writer rollback failed: ${String(restore)}`); }
      throw error;
    }
  });
}

const transactionLocks = new WeakMap<InstallHostTransaction, { context: RuntimeTransactionContext; owned: RuntimeTransactionLock | undefined; piRules: HostPath }>();

const TRANSACTION_PREFIX = 'install-';
/** The process that runs a transaction, in the lock owner's shape (PID and start time), and the paths that it snapshots by index. */
const TRANSACTION_OWNER = 'owner.json';

interface TransactionOwner {
  readonly pid: number;
  readonly startTime: string | null;
  readonly paths: readonly string[];
}

/** `none`: an earlier rh version wrote no record. `invalid`: the record proves nothing, so the directory stays. */
function readTransactionOwner(directory: string): TransactionOwner | 'none' | 'invalid' {
  const path = join(directory, TRANSACTION_OWNER);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return 'none';
  if (!stat.isFile()) return 'invalid';
  let record: { pid?: unknown; start_time?: unknown; paths?: unknown };
  try { record = JSON.parse(readFileSync(path, 'utf-8')); } catch { return 'invalid'; }
  if (!Number.isSafeInteger(record?.pid) || (record.pid as number) <= 0
    || !Array.isArray(record.paths) || !record.paths.every((entry) => typeof entry === 'string')) return 'invalid';
  const startTime = typeof record.start_time === 'string' && record.start_time !== '' ? record.start_time : null;
  return { pid: record.pid as number, startTime, paths: record.paths as string[] };
}

/**
 * Settle one copy against its host path. A copy equal to the host bytes goes.
 * A file copy that differs, or whose host file is gone, can be the only
 * preimage of that file, so it moves to the private vault. A link or directory
 * copy that differs stays where it is.
 */
function settleTransactionCopy(copy: string, host: string, env: NodeJS.ProcessEnv): void {
  const copied = lstatSync(copy);
  const current = lstatSync(host, { throwIfNoEntry: false });
  if (copied.isFile()) {
    const bytes = readFileSync(copy);
    if (!current?.isFile() || !readFileSync(host).equals(bytes)) {
      const paths = hostConfigPaths(env);
      const vaulted = join(paths.vault, putVault(paths, bytes).slice('sha256:'.length));
      process.stderr.write(`[install] ${host} is not as a killed install found it; its earlier bytes are in ${vaulted}\n`);
    }
    rmSync(copy);
    return;
  }
  const same = copied.isSymbolicLink()
    ? current?.isSymbolicLink() === true && readlinkSync(host) === readlinkSync(copy)
    : copied.isDirectory() && current?.isDirectory() === true && hashManagedTree(host) === hashManagedTree(copy);
  if (same) rmSync(copy, { recursive: true, force: true });
  else process.stderr.write(`[install] kept ${copy}: it differs from ${host}\n`);
}

/**
 * The lock holder settles only runtime copies whose owner ended. Retired host
 * snapshots and gate preimages stay for recovery. Nothing is restored to a
 * host path. A directory without an owner record and a retained legacy backup
 * (`manifest.json`) stay; a link is never followed.
 */
function settleOrphanedTransactions(transactionRoot: string, env: NodeJS.ProcessEnv): void {
  for (const name of readdirSync(transactionRoot)) {
    const directory = join(transactionRoot, name);
    // A run killed before its rename leaves a staging directory with at most its owner record and no copies.
    const staging = name.startsWith('.staging-');
    // An unlocked transaction (`rh init`) may remove its own directory while the sweep reads it.
    if (!(staging || name.startsWith(TRANSACTION_PREFIX)) || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() || lstatExists(join(directory, 'manifest.json'))) continue;
    const owner = readTransactionOwner(directory);
    if (owner === 'none') {
      if (!staging && lstatExists(directory)) process.stderr.write(`[install] kept the install transaction of an earlier rh version: ${directory}\n`);
      continue;
    }
    if (owner === 'invalid' || exclusiveDirectoryLockOwnerLiveness({ lockPath: directory, pid: owner.pid, startTime: owner.startTime, token: '' }) !== 'dead') continue;
    for (const entry of readdirSync(directory)) {
      const host = /^\d+$/.test(entry) ? owner.paths[Number(entry)] : undefined;
      if (host !== undefined && installProfileTransactionPaths(env).includes(host)) settleTransactionCopy(join(directory, entry), host, env);
    }
    if (readdirSync(directory).every((entry) => entry === TRANSACTION_OWNER || entry === RETIRED_STAGED_SKILLS || (entry === SELF_IGNORE_NAME && isSelfIgnoreGuard(join(directory, entry))))) rmSync(directory, { recursive: true, force: true });
    else process.stderr.write(`[install] kept incomplete transaction for recovery: ${directory}\n`);
  }
}

/** A candidate runs under its parent's lock, so only the process that holds the lock removes orphans. */
function holdsRuntimeLock(scope: RuntimeTransactionScope): boolean {
  return readExclusiveDirectoryLockOwner(realpathSync(scope.root), runtimeTransactionLockRelativePath(scope))?.pid === process.pid;
}

/** The staged-skill observations that an rh before #2852 kept in its transaction: an orphan that holds only them has nothing to recover. */
const RETIRED_STAGED_SKILLS = 'staged-skills.json';

/** The owner record goes in before the directory gets its `install-` name, so no live directory is ever without one. */
function createTransactionDirectory(transactionRoot: string, paths: readonly string[]): string {
  const staging = mkdtempSync(join(transactionRoot, '.staging-'));
  const directory = join(transactionRoot, `${TRANSACTION_PREFIX}${randomUUID()}`);
  try {
    // The guard goes in first: the directory holds copies of host files (#2854 P7).
    ensureSelfIgnoringDirectory(staging);
    writeFileSync(join(staging, TRANSACTION_OWNER), `${JSON.stringify({ pid: process.pid, start_time: currentProcessStartTime(), paths })}\n`, { mode: 0o600 });
    renameSync(staging, directory);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return directory;
}

/** Retained backups belong only to legacy cleanup, apart from runtime commits. */
export function beginLegacyCleanupBackup(paths: readonly string[], env: NodeJS.ProcessEnv, runtimeLock: RuntimeTransactionContext): InstallHostTransaction {
  return snapshotPaths(paths, env, { retainBackup: true, runtimeLock });
}

export function beginInstallHostTransaction(paths: readonly string[], env: NodeJS.ProcessEnv = process.env, options: { readonly runtimeLock?: RuntimeTransactionContext } = {}): InstallHostTransaction {
  const allowed = new Set(installProfileTransactionPaths(env));
  if (paths.some(path => !allowed.has(path))) throw new Error('runtime transaction contains a host path');
  return snapshotPaths(paths, env, options);
}

function snapshotPaths(
  paths: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly retainBackup?: boolean; readonly runtimeLock?: RuntimeTransactionContext } = {},
): InstallHostTransaction {
  const scope = globalRuntimeScope(env);
  const containsConfig = paths.includes(globalConfigurationPath(env)) || paths.includes(join(scope.root, '.repo-harness', 'config.json'));
  let owned: RuntimeTransactionLock | undefined;
  const context = containsConfig ? options.runtimeLock ?? (owned = acquireRuntimeTransactionLock(scope)) : options.runtimeLock;
  try {
    if (context) assertRuntimeTransactionContext(context, scope);
    if (containsConfig) mutateGlobalConfiguration(env, () => ({ value: undefined }), { runtimeLock: context });
    const transactionRoot = runtimeTransactionRoot(scope);
    mkdirSync(transactionRoot, { recursive: true });
    ensureSelfIgnoringDirectory(transactionRoot);
    if (context && holdsRuntimeLock(scope)) settleOrphanedTransactions(transactionRoot, env);
    const unique = [...new Set(paths)];
    const backupRoot = createTransactionDirectory(transactionRoot, unique);
    try {
      const snapshots = unique.map((path, index): HostSurfaceSnapshot => {
        if (!existsSync(path) && !lstatExists(path)) return { path, existed: false, backup_path: null };
        const backupPath = join(backupRoot, String(index));
        cpSync(path, backupPath, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
        return { path, existed: true, backup_path: backupPath };
      });
      const transaction: InstallHostTransaction = { protocol: 1, backup_root: backupRoot, snapshots };
      if (context) transactionLocks.set(transaction, { context, owned, piRules: piGlobalRulesHostPath(env) });
      if (options.retainBackup === true) {
        writeFileSync(join(backupRoot, 'manifest.json'), `${JSON.stringify(transaction, null, 2)}\n`, { mode: 0o600 });
      }
      return transaction;
    } catch (error) {
      rmSync(backupRoot, { recursive: true, force: true });
      throw error;
    }
  } catch (error) {
    owned?.release();
    throw error;
  }
}

function isGlobalConfigurationSnapshot(path: string): boolean {
  return path.replaceAll('\\', '/').endsWith('/.repo-harness/config.json');
}

function assertTransactionLock(transaction: InstallHostTransaction, context?: RuntimeTransactionContext): void {
  const held = transactionLocks.get(transaction)?.context ?? context;
  if (held) {
    assertRuntimeTransactionContext(held, held.scope);
    for (const snapshot of transaction.snapshots) {
      if (isGlobalConfigurationSnapshot(snapshot.path)) assertRuntimeTransactionContext(held, globalRuntimeScope({ HOME: dirname(dirname(snapshot.path)) }));
    }
    return;
  }
  if (transaction.snapshots.some(snapshot => isGlobalConfigurationSnapshot(snapshot.path))) {
    throw new Error('configuration rollback requires its original runtime transaction context');
  }
}

function restoreSnapshot(transaction: InstallHostTransaction, snapshot: HostSurfaceSnapshot, runtimeLock?: RuntimeTransactionContext): void {
  if (isGlobalConfigurationSnapshot(snapshot.path)) {
    const context = transactionLocks.get(transaction)?.context ?? runtimeLock;
    if (!context) throw new Error('configuration rollback lost its runtime transaction context');
    restoreGlobalConfiguration(snapshot.path, snapshot.existed && snapshot.backup_path !== null ? readFileSync(snapshot.backup_path) : null, context);
    return;
  }
  if (!snapshot.existed && lstatSync(dirname(snapshot.path), { throwIfNoEntry: false })?.isFile()) return;
  if (snapshot.existed && snapshot.backup_path !== null && !lstatExists(snapshot.backup_path)) throw new Error('its backup ' + snapshot.backup_path + ' is missing, so the path stays as it is');
  const backup = snapshot.backup_path === null ? null : lstatSync(snapshot.backup_path);
  if (snapshot.backup_path !== null && backup?.isFile()) {
    const bytes = readFileSync(snapshot.backup_path);
    const current = observeFile(snapshot.path);
    const expected = expectedOf(current.observation, snapshot.path);
    if (current.bytes?.equals(bytes) && (lstatSync(snapshot.path).mode & 0o777) === (backup.mode & 0o777)) return;
    mkdirSync(dirname(snapshot.path), { recursive: true });
    replaceTarget(snapshot.path as HostPath, bytes, expected, undefined, staged => chmodSync(staged, backup.mode & 0o777));
    return;
  }
  rmSync(snapshot.path, { recursive: true, force: true });
  if (snapshot.existed && snapshot.backup_path !== null) {
    mkdirSync(dirname(snapshot.path), { recursive: true });
    cpSync(snapshot.backup_path, snapshot.path, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
  }
}

/** Legacy cleanup keeps its retained snapshots and restores only its own mutations. */
export function rollbackLegacyCleanupBackup(transaction: InstallHostTransaction, runtimeLock: RuntimeTransactionContext): void {
  assertTransactionLock(transaction, runtimeLock);
  const failures: unknown[] = [];
  for (const snapshot of [...transaction.snapshots].reverse()) {
    try { restoreSnapshot(transaction, snapshot, runtimeLock); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, 'legacy cleanup rollback failed');
}

/** Refresh state versions after the gate refreshed the recorded paths. */
export function refreshInstallStateVersions(env: NodeJS.ProcessEnv): void {
  const current = readInstallState(env);
  if (current) writeState({ ...current, ...versions(enabledPlugins(current)) }, env);
}

export function rollbackInstallHostTransaction(
  transaction: InstallHostTransaction,
  options: { readonly runtimeLock?: RuntimeTransactionContext } = {},
): void {
  assertTransactionLock(transaction, options.runtimeLock);
  try {
    const failures: string[] = [];
    const ledger = transaction.snapshots.find(snapshot => basename(snapshot.path) === 'ledger.json' && basename(dirname(snapshot.path)) === 'config');
    if (ledger) {
      try {
        const result = rollbackHostConfigTransaction(hostConfigPathsAt(dirname(dirname(ledger.path))),
          ledger.existed && ledger.backup_path !== null ? readFileSync(ledger.backup_path) : null, transaction.backup_root,
          { piRules: transactionLocks.get(transaction)?.piRules });
        failures.push(...result.unresolved);
      } catch (error) { failures.push('host configuration rollback: ' + String((error as Error).message ?? error)); }
    }
    for (const snapshot of [...transaction.snapshots].reverse()) {
      if (snapshot === ledger) continue;
      try {
        restoreSnapshot(transaction, snapshot, options.runtimeLock);
      } catch (error) {
        failures.push(`${snapshot.path}: ${String((error as Error).message ?? error)}${snapshot.backup_path === null ? '' : ` (backup: ${snapshot.backup_path})`}`);
      }
    }
    if (failures.length === 0) {
      rmSync(transaction.backup_root, { recursive: true, force: true });
    }
    if (failures.length > 0) throw new Error(`install transaction compensation failed (backup: ${transaction.backup_root}):\n${failures.join('\n')}`);
  } finally {
    transactionLocks.get(transaction)?.owned?.release();
    transactionLocks.delete(transaction);
  }
}

export function commitInstallHostTransaction(transaction: InstallHostTransaction): void {
  assertTransactionLock(transaction);
  rmSync(transaction.backup_root, { recursive: true, force: true });
  transactionLocks.get(transaction)?.owned?.release();
  transactionLocks.delete(transaction);
}

/**
 * A parent of rh 0.34.0 writes no owner record and does not snapshot the
 * ledger, and it reads only the protocol 1 ledger that it left. Under such a
 * parent the candidate keeps the ledger before its migrations, which the
 * parent can read, and after them, which its rollback starts from: a rollback
 * to the earlier one would take out the records that the migration converted
 * from current entries, and remove those entries. The migration also moves
 * the fleet receipt into the ledger, and that parent does not snapshot the
 * receipt either, so it goes back with the earlier ledger.
 */
function olderParentFiles(env: NodeJS.ProcessEnv): { readonly ledger: string; readonly 'fleet-receipt': string } {
  return { ledger: hostConfigPaths(env).ledger, 'fleet-receipt': fleetReceiptPath(env) };
}

/** The candidate's one-shot migrations in its parent's transaction. A failed move must leave a ledger the parent can read. */
export function migrateInParentTransaction(backupRoot: string, env: NodeJS.ProcessEnv, migrate: () => void): void {
  if (readTransactionOwner(backupRoot) !== 'none') {
    const ledger = hostConfigPaths(env).ledger as HostPath;
    const before = observeFile(ledger);
    expectedOf(before.observation, ledger);
    try { keepMovedRepositoryLedgers(backupRoot, env, migrate); } catch (error) {
      // These migrations adopt records without writing the entries they describe. Put the ledger bytes back directly.
      try {
        const after = observeFile(ledger);
        const expected = expectedOf(after.observation, ledger);
        if (before.bytes === null) {
          if (expected.existed) removeTarget(ledger, expected);
        } else if (!after.bytes?.equals(before.bytes)) replaceTarget(ledger, before.bytes, expected);
      } catch (restore) {
        const errors = [error, restore];
        throw new AggregateError(errors, `restore after a failed migration failed: ${errors.map(item => item instanceof Error ? item.message : String(item)).join('; ')}`);
      }
      throw error;
    }
    return;
  }
  for (const [name, path] of Object.entries(olderParentFiles(env))) keepOlderParentCopy(backupRoot, `${name}-before-migration`, path);
  try { keepMovedRepositoryLedgers(backupRoot, env, migrate); } catch (error) {
    try { restoreOlderParentFiles(backupRoot, olderParentFiles(env)); } catch (restore) { throw new AggregateError([error, restore], 'restore after a failed migration failed'); }
    throw error;
  }
  keepOlderParentCopy(backupRoot, 'ledger-after-migration', hostConfigPaths(env).ledger);
}

/** Undo candidate host writes with the parent transaction's ledger snapshot. */
export function rollbackRuntimeHostConfig(backupRoot: string, env: NodeJS.ProcessEnv): void {
  const owner = readTransactionOwner(backupRoot);
  if (owner === 'invalid') throw new Error('runtime transaction has no valid owner; run rh update');
  const ledger = hostConfigPaths(env).ledger;
  let snapshot: Buffer | null;
  if (owner === 'none') snapshot = readOlderParentCopy(backupRoot, 'ledger-after-migration');
  else {
    const index = owner.paths.indexOf(ledger);
    if (index < 0) throw new Error('runtime transaction has no ledger snapshot; run rh update');
    const backup = join(backupRoot, String(index));
    snapshot = lstatExists(backup) ? readFileSync(backup) : null;
  }
  let result: ReturnType<typeof rollbackHostConfigTransaction>;
  try {
    result = rollbackHostConfigTransaction(hostConfigPathsAt(dirname(dirname(ledger))), snapshot, backupRoot, { piRules: piGlobalRulesHostPath(env) });
  } catch (error) {
    throw new Error(`host configuration rollback failed (backup: ${backupRoot}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const kept = restoreMovedRepositoryLedgers(backupRoot, env);
  if (result.unresolved.length) throw new Error([`host configuration rollback unresolved (backup: ${backupRoot}): ${result.unresolved.join('; ')}`, ...(kept.length ? [movedLedgersKept(kept)] : [])].join('; '));
  if (owner === 'none') restoreOlderParentFiles(backupRoot, olderParentFiles(env));
  if (kept.length) throw new Error(movedLedgersKept(kept));
}

/** The lock entries of the removed staged skills go by the ledger's per-fragment rule: only an entry that rh recorded and that is intact. */
function removeOwnedSkillLockEntries(env: NodeJS.ProcessEnv, skillNames: ReadonlySet<string>): void {
  if (skillNames.size === 0) return;
  const lockPath = providerSkillLock(requireHome(env), env).path;
  for (const entry of openHostConfigGate({ env }).revert([lockPath], { selectors: [...skillNames].map((name) => `skills.${name}`) })) {
    if (entry.action !== 'kept_edited') continue;
    process.stderr.write(`[install] kept_edited ${entry.path}: rh cannot take out the lock entries ${entry.kept?.join(', ') ?? ''} as they are now; their bytes stay\n`);
  }
}

/**
 * Remove the owned paths and Pi packages of each plugin that the target
 * selection drops. A changed path stops the switch. The gate undoes each path
 * and drops its record, and keeps its entry in `transaction` for a rollback.
 */
function removeRetiredOwnedSurfaces(
  plugins: readonly PluginId[],
  env: NodeJS.ProcessEnv,
  transaction: string,
): readonly string[] {
  const records = readPathRecords(env);
  const retired = Object.keys(records).filter((key) => !ownerSelected(records[key]!, plugins));
  const planned = retired.find((key) => planPathRevert(key, records[key]!) === 'kept_edited');
  if (planned) throw new Error(`refusing plugin switch because managed surface drifted: ${planned}`);
  const ownedSkills = new Set(selectionOwnedSkillNames(loadSkillSurfaceCatalog()));
  const removedSkills = new Set(retired.filter((key) => records[key]!.host === 'staged' && ownedSkills.has(basename(key))).map((key) => basename(key)));
  // Only an entry that the ledger records under owner `pi`, as rh wrote it, is rh's to remove.
  const piPackages: ReadonlyMap<string, string> = plugins.includes('pi') ? new Map() : recordedPiPackages(env);
  const editedPi = [...piPackages].find(([source, recorded]) => piPackageRemoval(source, recorded, env) === 'edited');
  if (editedPi) throw new Error(`refusing plugin switch because managed surface drifted: ${editedPi[0]}`);
  for (const [source, recorded] of piPackages) removePiPackage(source, recorded, env);
  const changed = openHostConfigGate({ env }).revertPaths(retired, { transaction }).find((entry) => entry.action === 'kept_edited');
  if (changed) throw new Error(`refusing plugin switch because managed surface drifted: ${changed.path}`);
  removeOwnedSkillLockEntries(env, removedSkills);
  return [...piPackages.keys(), ...retired];
}

/**
 * The architecture plugin's fragments in the host files (the CodeGraph table
 * and server, and its tool rule) go with the plugin, through the gate's
 * per-fragment rule: a fragment that the user changed stays, and an override
 * is never restored here, so only a whole-file revert gives a user's value back.
 * One rule for a fragment that the switch cannot take out (edited, an
 * unsupported spelling, or a file that does not parse): its bytes stay, the
 * switch names the file, and it goes on with the other files. Each file is
 * its own revert, so a failure in one leaves the records of the others right.
 */
export type CodegraphRetirementTarget = TargetId | 'both';

export interface RetiredCodegraphHostConfigEntry {
  readonly path: string;
  readonly action: HostConfigRevertEntry['action'];
  readonly kept?: readonly string[];
  readonly uninspected?: readonly string[];
  readonly detail?: string;
}

export interface CodegraphRetirementPreviewItem {
  readonly path: string;
  readonly selector: string;
  readonly action: 'remove' | 'record' | 'host_config_user_value_kept';
}

export interface CodegraphRetirementPreview {
  readonly items: readonly CodegraphRetirementPreviewItem[];
  readonly unplanned: readonly { readonly target: TargetId; readonly reason: string }[];
}

export function formatRetiredCodegraphHostConfigEntry(entry: RetiredCodegraphHostConfigEntry): string {
  if (entry.action === 'kept_edited') {
    if (entry.detail) {
      const kept = entry.kept?.length ? ` (${entry.kept.join(', ')})` : '';
      return `kept_edited ${entry.path}${kept}: ${entry.detail}`;
    }
    if (entry.uninspected?.length) {
      return `kept_edited ${entry.path}: rh could not inspect ${entry.uninspected.join(', ')}; fix the file and run rh update`;
    }
    const kept = entry.kept?.length ? ` (${entry.kept.join(', ')})` : '';
    return `kept_edited ${entry.path}${kept}: rh kept user-edited CodeGraph bytes untouched`;
  }
  if (entry.action === 'failed') {
    return `failed ${entry.path}: revert could not verify baseline; no bytes changed and the marker was not recorded`;
  }
  return `${entry.action} ${entry.path}`;
}

function codegraphRetirementScope(env: NodeJS.ProcessEnv, target: CodegraphRetirementTarget): {
  readonly codexPath: string | null;
  readonly claudePaths: readonly string[];
  readonly includeAntigravity: boolean;
} {
  const home = requireHome(env);
  const includeCodex = target === 'codex' || target === 'both';
  const includeClaude = target === 'claude' || target === 'both';
  const includeAntigravity = target === 'antigravity' || target === 'both';
  return {
    codexPath: includeCodex ? join(home, '.codex', 'config.toml') : null,
    claudePaths: includeClaude ? [join(home, '.claude.json'), join(home, '.claude', 'settings.json')] : [],
    includeAntigravity,
  };
}

function retirementPreviewItems(
  entry: HostConfigRevertEntry,
  own: readonly FragmentRecord[],
): CodegraphRetirementPreviewItem[] {
  const keptSet = new Set(entry.kept ?? []);
  if (entry.action === 'kept_edited') {
    const selectors = keptSet.size ? [...keptSet] : own.map((fragment) => fragment.selector);
    return [
      ...selectors.map((selector) => ({ path: entry.path, selector, action: 'host_config_user_value_kept' as const })),
      ...(entry.changed ?? []).map((selector) => ({ path: entry.path, selector, action: 'remove' as const })),
    ];
  }
  if (entry.action === 'text_removed' || entry.action === 'removed') {
    return own.map((fragment) => ({
      path: entry.path,
      selector: fragment.selector,
      action: keptSet.has(fragment.selector) ? 'host_config_user_value_kept' as const : 'remove' as const,
    }));
  }
  if (entry.action === 'released' || entry.action === 'already_absent') {
    return own.map((fragment) => ({ path: entry.path, selector: fragment.selector, action: 'record' as const }));
  }
  return [];
}

function isOwnedClaudeAdapter(record: FragmentRecord): boolean {
  return record.owner === 'core' && (record.selector.startsWith('hooks.') || record.selector === 'statusLine')
    && fragmentHasOwnershipProof(record);
}

/** Revert Claude adapters with a gate write or an exact configuration receipt as proof of ownership. */
export function retireClaudeHookAdapters(env: NodeJS.ProcessEnv, preview = false) {
  const path = join(requireHome(env), '.claude', 'settings.json');
  const migrationOptions = { adoptHooks: 'receipt-only' } as const;
  if (!preview) migrateJsonConfigRecords(env, [path], migrationOptions);
  const gate = openHostConfigGate({ env, preview });
  const own = gate.recorded(path).filter(isOwnedClaudeAdapter);
  const entries = gate.revert([path], { owner: 'core', selectors: own.map(entry => entry.selector), requireJsonObject: true });
  const items = entries.flatMap(entry => retirementPreviewItems(entry, own));
  const adoption = preview ? planJsonConfigMigration(env, [path], migrationOptions)?.files[0]?.adoption : undefined;
  if (adoption) {
    const adopted = previewAdoptedRetirement(env, path, adoption, isOwnedClaudeAdapter);
    if (adopted) items.push(...adopted.items);
  }
  return { entries, items };
}

function retirementCompleted(entry: HostConfigRevertEntry): boolean {
  return entry.action !== 'failed' && !entry.uninspected?.length;
}

function previewAdoptedRetirement(
  env: NodeJS.ProcessEnv,
  path: string,
  adopted: HostConfigAdoption,
  select: (fragment: FragmentRecord) => boolean,
): { readonly entry: HostConfigRevertEntry; readonly items: readonly CodegraphRetirementPreviewItem[] } | null {
  const resolved = resolveHostPath(hostConfigPaths(env), path);
  const all: FragmentRecord[] = adopted.fragments.map((fragment) => ({ file: resolved, ...fragment }));
  const own = all.filter(select);
  if (!own.length) return null;
  const { observation, bytes } = observeFile(resolved);
  const requestedPresent = lstatSync(resolve(path), { throwIfNoEntry: false }) !== undefined;
  const plan = planFileRevert({
    path: resolved,
    kind: adopted.kind ?? (adopted.backup === null ? 'created' : 'text_block'),
    hasBackup: adopted.backup !== null,
    externalChange: adopted.externalChange,
    committed: true,
    existed: observation.existed,
    requestedPresent,
    bytes,
    backup: () => adopted.backup!,
    own,
    all,
    filtered: true,
  });
  return { entry: plan.entry, items: retirementPreviewItems(plan.entry, own) };
}

/**
 * Read-only dry-run plan for the one-shot CodeGraph host-config retirement in
 * `rh update --dry-run`. Uses the same host scoping, projected ledger, and
 * gate revert planner as `retireCodegraphHostConfig` without writing to disk.
 */
export function previewCodegraphHostConfigRetirement(
  env: NodeJS.ProcessEnv,
  target: CodegraphRetirementTarget = 'both',
): CodegraphRetirementPreview {
  const { codexPath, claudePaths, includeAntigravity } = codegraphRetirementScope(env, target);
  const ledgerPaths = hostConfigPaths(env);
  const gate = openHostConfigGate({ env, preview: true });
  const items: CodegraphRetirementPreviewItem[] = [];
  const unplanned: { target: TargetId; reason: string }[] = [];
  const previewMarker = (host: CodegraphRetirementHost): void => {
    if (readProjectedLedger(ledgerPaths).codegraph_retired?.[host] === undefined) {
      items.push({ path: ledgerPaths.ledger, selector: `codegraph_retired.${host}`, action: 'record' });
    }
  };

  if (codexPath !== null) {
    try {
      const own = gate.recorded(codexPath).filter((fragment) => fragment.owner === 'architecture');
      let completed = true;
      if (own.length) {
        try {
          for (const entry of gate.revert([codexPath], { owner: 'architecture' })) {
            if (!retirementCompleted(entry)) completed = false;
            items.push(...retirementPreviewItems(entry, own));
          }
        } catch (error) {
          if (!(error instanceof FileSyntaxError && error.syntax === 'TOML')) throw error;
          completed = false;
          const resolved = resolveHostPath(ledgerPaths, codexPath);
          items.push(...own.map((fragment) => ({ path: resolved, selector: fragment.selector, action: 'host_config_user_value_kept' as const })));
        }
      } else {
        const migration = planCodexConfigMigration(env);
        if (migration?.adoption) {
          const adopted = previewAdoptedRetirement(env, codexPath, migration.adoption, fragment => fragment.owner === 'architecture');
          if (adopted) {
            if (!retirementCompleted(adopted.entry)) completed = false;
            items.push(...adopted.items);
          }
        }
      }
      if (completed) previewMarker('codex');
    } catch (error) {
      unplanned.push({ target: 'codex', reason: error instanceof Error ? error.message : String(error) });
    }
  }

  if (claudePaths.length) {
    try {
      const unrecordedClaude: string[] = [];
      let completed = true;
      for (const path of claudePaths) {
        const own = gate.recorded(path).filter((fragment) => fragment.owner === 'architecture');
        if (own.length) {
          for (const entry of gate.revert([path], { owner: 'architecture' })) {
            if (!retirementCompleted(entry)) completed = false;
            items.push(...retirementPreviewItems(entry, own));
          }
        } else {
          unrecordedClaude.push(path);
        }
      }
      if (unrecordedClaude.length) {
        const migration = planJsonConfigMigration(env, unrecordedClaude, { adoptHooks: false });
        for (const file of migration?.files ?? []) {
          const adopted = previewAdoptedRetirement(env, file.path, file.adoption, fragment => fragment.owner === 'architecture');
          if (adopted) {
            if (!retirementCompleted(adopted.entry)) completed = false;
            items.push(...adopted.items);
          }
        }
      }
      if (completed) previewMarker('claude');
    } catch (error) {
      unplanned.push({ target: 'claude', reason: error instanceof Error ? error.message : String(error) });
    }
  }

  if (includeAntigravity) {
    try {
      const mcp = antigravityMcpConfigHostPath(env, ledgerPaths);
      let completed = true;
      if (readProjectedLedger(ledgerPaths).files[mcp]) {
        const own = gate.recorded(mcp).filter((fragment) => fragment.owner === 'architecture');
        if (own.length) {
          for (const entry of gate.revert([mcp], { owner: 'architecture' })) {
            if (!retirementCompleted(entry)) completed = false;
            items.push(...retirementPreviewItems(entry, own));
          }
        }
      }
      if (completed) previewMarker('antigravity');
    } catch (error) {
      unplanned.push({ target: 'antigravity', reason: error instanceof Error ? error.message : String(error) });
    }
  }

  return { items, unplanned };
}

/**
 * One-shot migration strictly for `rh update` (0.39.2 -> 0.40.0; delete in the
 * release after 0.40.0): removes unchanged rh-recorded CodeGraph MCP and
 * permission entries for the selected target inside the active file
 * transaction so rollback restores exact pre-update bytes and ledger state.
 * User-edited and unrecorded entries stay untouched; corrupt/unsafe ledger or
 * linked Antigravity path state fails closed.
 */
export function retireCodegraphHostConfig(
  env: NodeJS.ProcessEnv,
  transaction: string,
  target: CodegraphRetirementTarget = 'both',
): readonly RetiredCodegraphHostConfigEntry[] {
  return withHostConfigFileTransaction(transaction, () => {
    const { codexPath, claudePaths, includeAntigravity } = codegraphRetirementScope(env, target);
    const ledgerPaths = hostConfigPaths(env);
    const gate = openHostConfigGate({ env });
    const results: RetiredCodegraphHostConfigEntry[] = [];
    const pushEntries = (entries: readonly HostConfigRevertEntry[]) => {
      for (const entry of entries) {
        results.push({
          path: entry.path,
          action: entry.action,
          ...(entry.kept ? { kept: entry.kept } : {}),
          ...(entry.uninspected ? { uninspected: entry.uninspected } : {}),
        });
      }
    };

    if (codexPath !== null) {
      migrateCodexConfigRecords(env);
      let entries: readonly HostConfigRevertEntry[] | null = null;
      try {
        entries = gate.revert([codexPath], { owner: 'architecture' });
      } catch (error) {
        // Only config.toml goes through Bun's TOML parser (FileSyntaxError with syntax 'TOML');
        // a corrupt transaction file snapshot or JSON parse error fails closed.
        if (!(error instanceof FileSyntaxError && error.syntax === 'TOML')) throw error;
        const resolved = resolveHostPath(ledgerPaths, codexPath);
        const kept = gate.recorded(codexPath).filter((fragment) => fragment.owner === 'architecture').map((fragment) => fragment.selector);
        results.push({
          path: resolved,
          action: 'kept_edited',
          ...(kept.length ? { kept } : {}),
          detail: (namingTomlFile(codexPath, error) as Error).message,
        });
      }
      if (entries !== null) {
        pushEntries(entries);
        if (entries.every(retirementCompleted)) {
          gate.recordCodegraphRetired('codex', PACKAGE_VERSION);
        }
      }
    }

    if (claudePaths.length) {
      migrateJsonConfigRecords(env, claudePaths, { adoptHooks: false });
      const claudeEntries: HostConfigRevertEntry[] = [];
      for (const path of claudePaths) {
        claudeEntries.push(...gate.revert([path], { owner: 'architecture' }));
      }
      pushEntries(claudeEntries);
      if (claudeEntries.every(retirementCompleted)) {
        gate.recordCodegraphRetired('claude', PACKAGE_VERSION);
      }
    }

    if (includeAntigravity) {
      const mcp = antigravityMcpConfigHostPath(env, ledgerPaths);
      let antigravityEntries: readonly HostConfigRevertEntry[] = [];
      if (readLedger(ledgerPaths).files[mcp]) {
        antigravityEntries = gate.revert([mcp], { owner: 'architecture' });
        pushEntries(antigravityEntries);
      }
      if (antigravityEntries.every(retirementCompleted)) {
        gate.recordCodegraphRetired('antigravity', PACKAGE_VERSION);
      }
    }

    return results;
  });
}

const RETIRED_WAZA_LOCK_SELECTORS: ReadonlySet<string> = new Set(RETIRED_WAZA_SKILL_NAMES.map((name) => `skills.${name}`));

export interface RetiredWazaHostSurfaceEntry {
  readonly path: string;
  readonly action: HostConfigRevertEntry['action'];
  readonly code?: HostConfigRevertEntry['code'];
  readonly vault?: string;
  readonly selectors?: readonly string[];
}

export interface WazaRetirementPreviewItem {
  readonly path: string;
  readonly selector: string;
  readonly action: 'remove' | 'record' | 'host_config_user_value_kept';
}

export interface WazaRetirementPreview {
  readonly items: readonly WazaRetirementPreviewItem[];
  readonly unplanned: readonly { readonly target: TargetId; readonly reason: string }[];
}

export function formatRetiredWazaHostSurfaceEntry(entry: RetiredWazaHostSurfaceEntry): string {
  if (entry.action === 'kept_edited') {
    const suffix = entry.vault
      ? `: rh kept user-edited Waza rule bytes untouched (vault: ${entry.vault})`
      : ': rh kept user-edited Waza rule bytes untouched; ownership record released';
    return `kept_edited ${entry.path}${suffix}`;
  }
  if (entry.selectors?.length) {
    return `${entry.action} ${entry.path} (${entry.selectors.join(', ')})`;
  }
  return `${entry.action} ${entry.path}`;
}

function assertSafeRetiredWazaRulePath(paths: HostConfigPaths, key: string, record: PathRecord): void {
  if (record.link_target !== undefined) {
    throw new HostConfigError('host_config_invalid_path', `refusing to retire linked Waza rule record: ${key}`);
  }
  const rulesDir = dirname(key);
  if (lstatSync(rulesDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new HostConfigError('host_config_invalid_path', `refusing to retire Waza rule through symlinked rules directory: ${rulesDir}`);
  }
  if (lstatSync(key, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new HostConfigError('host_config_invalid_path', `refusing to retire symlinked Waza rule path: ${key}`);
  }
  if (hostPathKey(paths, key) !== key) {
    throw new HostConfigError('host_config_invalid_path', `Waza rule path resolved outside its recorded key: ${key}`);
  }
}

function fileRecordVaultMaterial(record: FileRecord | undefined): readonly Sha256[] {
  return record ? [record.backup, record.external_backup].filter((sha): sha is Sha256 => typeof sha === 'string') : [];
}

function appendRetiredMaterial(existing: readonly RetiredMaterial[], added: readonly Sha256[]): readonly RetiredMaterial[] {
  const seen = new Set(existing.map((entry) => entry.sha256));
  const next = added.filter((sha) => !seen.has(sha)).map((sha256) => ({ sha256, at: new Date().toISOString() }));
  return next.length ? [...existing, ...next] : existing;
}

function wazaUnplannedTargets(target: WazaRetirementTarget): readonly TargetId[] {
  return target === 'both' ? ['codex', 'claude'] : [target];
}

/**
 * Read-only dry-run plan for the one-shot Waza host-surface retirement in
 * `rh update --dry-run`. Uses the same host scoping, projected ledger, and
 * path-revert planner as `retireWazaHostSurfaces` without mutating disk.
 */
export function previewWazaHostConfigRetirement(
  env: NodeJS.ProcessEnv,
  target: WazaRetirementTarget = 'both',
): WazaRetirementPreview {
  const ledgerPaths = hostConfigPaths(env);
  const items: WazaRetirementPreviewItem[] = [];
  const unplanned: { target: TargetId; reason: string }[] = [];
  let ledger: ReturnType<typeof readProjectedLedger>;
  try {
    ledger = readProjectedLedger(ledgerPaths, isHistoricalRetiredWazaRuleRecord);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    for (const entry of wazaUnplannedTargets(target)) unplanned.push({ target: entry, reason });
    return { items, unplanned };
  }

  for (const { host, root } of retiredWazaRuleHostRoots(env, target)) {
    const hasRecordedForHost = Object.entries(ledger.paths)
      .some(([key, record]) => record.host === host && isHistoricalRetiredWazaRuleRecord(key, record));
    if (!hasRecordedForHost) continue;
    const unplannedTarget: TargetId = host === 'claude' ? 'claude' : 'codex';
    try {
      const resolvedRoot = resolveHostPath(ledgerPaths, root);
      for (const file of RETIRED_WAZA_RULE_FILES) {
        const key = join(resolvedRoot, 'rules', file);
        const record = ledger.paths[key];
        if (!record || record.host !== host || !isHistoricalRetiredWazaRuleRecord(key, record)) continue;
        assertSafeRetiredWazaRulePath(ledgerPaths, key, record);
        const planned = planPathRevertEntry(ledgerPaths, key, record, true);
        if (planned.action === 'removed' || planned.action === 'restored') {
          items.push({ path: key, selector: 'waza-rule', action: 'remove' });
        } else if (planned.action === 'released' || planned.action === 'already_absent') {
          items.push({ path: key, selector: 'waza-rule', action: 'record' });
        } else if (planned.action === 'kept_edited') {
          items.push({ path: key, selector: 'waza-rule', action: 'host_config_user_value_kept' });
        }
      }
    } catch (error) {
      unplanned.push({ target: unplannedTarget, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  const isTargetWazaSkill = retiredWazaSkillRecordCheck(env, target);
  for (const [key, record] of Object.entries(ledger.paths).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
    if (isTargetWazaSkill(key, record)) {
      items.push({ path: key, selector: 'waza-skill', action: 'record' });
    }
  }

  if (target === 'both' && ledger.fragments.some((fragment) => fragment.owner === 'core' && RETIRED_WAZA_LOCK_SELECTORS.has(fragment.selector))) {
    try {
      const lockKey = resolveHostPath(ledgerPaths, providerSkillLock(requireHome(env), env).path);
      const matching = ledger.fragments.filter((fragment) => fragment.file === lockKey && fragment.owner === 'core' && RETIRED_WAZA_LOCK_SELECTORS.has(fragment.selector));
      if (matching.length > 0) {
        expectedOf(observeFile(lockKey).observation, lockKey);
        for (const fragment of matching) {
          items.push({ path: lockKey, selector: fragment.selector, action: 'record' });
        }
      }
    } catch (error) {
      unplanned.push({ target: 'codex', reason: error instanceof Error ? error.message : String(error) });
    }
  }

  return { items, unplanned };
}

/**
 * One-shot migration strictly for `rh update`: removes unchanged rh-recorded
 * Waza shared-rule files for the selected target through the host-config gate
 * (preserving user-edited and unrecorded files) and releases rh ledger
 * ownership of recorded Waza skill paths and `.skill-lock.json` fragments
 * without modifying or deleting any user skills or `.skill-lock.json` bytes on
 * disk. Runs inside the active file transaction so rollback restores deleted
 * rule files and pre-update ledger claims byte-for-byte.
 */
export function retireWazaHostSurfaces(
  env: NodeJS.ProcessEnv,
  transaction: string,
  target: WazaRetirementTarget = 'both',
): readonly RetiredWazaHostSurfaceEntry[] {
  const ledgerPaths = hostConfigPaths(env);
  const initialLedger = readLedger(ledgerPaths);

  const ruleKeys: string[] = [];
  for (const { host, root } of retiredWazaRuleHostRoots(env, target)) {
    const hasRecordedForHost = Object.entries(initialLedger.paths)
      .some(([key, record]) => record.host === host && isHistoricalRetiredWazaRuleRecord(key, record));
    if (!hasRecordedForHost) continue;
    const resolvedRoot = resolveHostPath(ledgerPaths, root);
    for (const file of RETIRED_WAZA_RULE_FILES) {
      const key = join(resolvedRoot, 'rules', file);
      const record = initialLedger.paths[key];
      if (!record || record.host !== host || !isHistoricalRetiredWazaRuleRecord(key, record)) continue;
      assertSafeRetiredWazaRulePath(ledgerPaths, key, record);
      ruleKeys.push(key);
    }
  }

  let lockKey: HostPath | null = null;
  let lockObservation: ReturnType<typeof observeFile> | null = null;
  let lockExpected: ReturnType<typeof expectedOf> | null = null;
  if (target === 'both' && initialLedger.fragments.some((fragment) => fragment.owner === 'core' && RETIRED_WAZA_LOCK_SELECTORS.has(fragment.selector))) {
    const candidateLockKey = resolveHostPath(ledgerPaths, providerSkillLock(requireHome(env), env).path);
    if (initialLedger.fragments.some((fragment) => fragment.file === candidateLockKey && fragment.owner === 'core' && RETIRED_WAZA_LOCK_SELECTORS.has(fragment.selector))) {
      lockKey = candidateLockKey;
      lockObservation = observeFile(lockKey);
      lockExpected = expectedOf(lockObservation.observation, lockKey);
    }
  }

  return withHostConfigFileTransaction(transaction, () => {
    const results: RetiredWazaHostSurfaceEntry[] = [];
    if (ruleKeys.length > 0) {
      // Record ledger-only created rule releases before revert so rollback restores snapshot claims even if cleanup throws.
      const plannedLedgerOnlyRules = ruleKeys.filter((key) => {
        const record = initialLedger.paths[key];
        if (!record || record.kind !== 'created') return false;
        const planned = planPathRevertEntry(ledgerPaths, key, record, true);
        return planned.action === 'released' || planned.action === 'kept_edited';
      });
      if (plannedLedgerOnlyRules.length > 0) recordReleasedPathClaims(transaction, plannedLedgerOnlyRules);
      const reverted = openHostConfigGate({ env }).revertPaths(ruleKeys, { transaction, retire: true });
      const postRuleLedger = readLedger(ledgerPaths);
      const actualLedgerOnlyRules = reverted
        .filter((entry) => (entry.action === 'released' || entry.action === 'kept_edited')
          && initialLedger.paths[entry.path]?.kind === 'created'
          && postRuleLedger.paths[entry.path] === undefined)
        .map((entry) => entry.path);
      if (actualLedgerOnlyRules.length > 0) recordReleasedPathClaims(transaction, actualLedgerOnlyRules);
      for (const entry of reverted) {
        results.push({
          path: entry.path,
          action: entry.action,
          ...(entry.code ? { code: entry.code } : {}),
          ...(entry.vault ? { vault: entry.vault } : {}),
        });
      }
    }

    const currentLedger = readLedger(ledgerPaths);
    const isTargetWazaSkill = retiredWazaSkillRecordCheck(env, target);
    const releasedSkillKeys = Object.entries(currentLedger.paths)
      .filter(([key, record]) => isTargetWazaSkill(key, record))
      .map(([key]) => key)
      .sort();
    const releasedLockFragments = lockKey === null
      ? []
      : currentLedger.fragments.filter((fragment) => fragment.file === lockKey && fragment.owner === 'core' && RETIRED_WAZA_LOCK_SELECTORS.has(fragment.selector));

    if (releasedSkillKeys.length > 0 || releasedLockFragments.length > 0) {
      if (releasedSkillKeys.length > 0) {
        recordReleasedPathClaims(transaction, releasedSkillKeys);
      }
      if (releasedLockFragments.length > 0 && lockKey !== null && lockObservation !== null && lockExpected !== null) {
        // Record a ledger-only snapshot (before === from === to) so rollback restores
        // dropped `.skill-lock.json` claims without touching file bytes on disk.
        snapshotHostConfigWrite(lockKey, lockExpected, lockObservation.bytes, lockObservation.bytes);
      }
      const releasedSkillSet = new Set(releasedSkillKeys);
      const nextPaths = Object.fromEntries(Object.entries(currentLedger.paths).filter(([key]) => !releasedSkillSet.has(key)));
      const nextFragments = releasedLockFragments.length > 0 && lockKey !== null
        ? currentLedger.fragments.filter((fragment) => !(fragment.file === lockKey && fragment.owner === 'core' && RETIRED_WAZA_LOCK_SELECTORS.has(fragment.selector)))
        : currentLedger.fragments;
      let nextFiles = currentLedger.files;
      let nextRetired = currentLedger.retired;
      if (releasedLockFragments.length > 0 && lockKey !== null && !nextFragments.some((fragment) => fragment.file === lockKey)) {
        const { [lockKey]: removedFile, ...remainingFiles } = currentLedger.files;
        nextFiles = remainingFiles;
        nextRetired = appendRetiredMaterial(currentLedger.retired, fileRecordVaultMaterial(removedFile));
      }
      writeLedger(ledgerPaths, {
        ...currentLedger,
        files: nextFiles,
        fragments: nextFragments,
        paths: nextPaths,
        retired: nextRetired,
      });
      for (const key of releasedSkillKeys) {
        results.push({ path: key, action: 'released' });
      }
      if (releasedLockFragments.length > 0 && lockKey !== null) {
        results.push({
          path: lockKey,
          action: 'released',
          selectors: releasedLockFragments.map((fragment) => fragment.selector),
        });
      }
    }

    return results;
  });
}

export function prepareInstallSelectionSwitch(
  plugins: readonly PluginId[],
  env: NodeJS.ProcessEnv,
  transaction: string,
  profile: InstallProfile,
): readonly string[] {
  migrateCodexConfigRecords(env);
  // Cloud hook retirement uses only ownership already in the ledger.
  migrateJsonConfigRecords(env, profile === 'cloud' ? [join(requireHome(env), '.claude.json')] : undefined);
  if (!readInstallState(env)) return [];
  return removeRetiredOwnedSurfaces(plugins, env, transaction);
}

/**
 * Retired protocol 3 architecture manifest surfaces (`~/.bun/bin/codegraph` and
 * `@colbymchenry/codegraph`), recognized only so protocol 3 migration validates
 * and discards them without adopting or deleting the user's binary.
 */
export function isRetiredLegacyCodegraphSurface(raw: Record<string, unknown>, env: NodeJS.ProcessEnv): boolean {
  if (raw.owner !== 'architecture' || typeof raw.path !== 'string') return false;
  const bunRoot = env.BUN_INSTALL ?? join(requireHome(env), '.bun');
  const launcher = join(bunRoot, 'bin', 'codegraph');
  const pkgDir = join(bunRoot, 'install', 'global', 'node_modules', '@colbymchenry', 'codegraph');
  const isSymlink = raw.type === 'symlink' && typeof raw.symlink_target === 'string'
    && raw.content_hash === null && raw.managed_marker === null;
  if (raw.path === launcher) {
    return isSymlink || (raw.type === 'managed-file' && raw.managed_marker === 'transaction-created-file'
      && typeof raw.content_hash === 'string' && /^sha256:[a-f0-9]{64}$/.test(raw.content_hash) && raw.symlink_target === null);
  }
  if (raw.path === pkgDir) {
    return isSymlink || (raw.type === 'directory-copy' && raw.managed_marker === 'transaction-created-directory'
      && typeof raw.content_hash === 'string' && /^sha256:[a-f0-9]{64}$/.test(raw.content_hash) && raw.symlink_target === null);
  }
  return false;
}

function historicalRetiredWazaSurfaceMatch(raw: Record<string, unknown>, env: NodeJS.ProcessEnv): 'valid' | 'invalid' | 'none' {
  if (typeof raw.path !== 'string') return 'none';
  const home = requireHome(env);
  const rulePaths = RETIRED_WAZA_RULE_FILES.flatMap((file) => [
    join(home, '.claude', 'rules', file),
    join(home, '.codex', 'rules', file),
    join(home, '.agents', 'rules', file),
  ]);
  if (rulePaths.includes(raw.path)) {
    return raw.owner === 'core' && raw.type === 'managed-file' && raw.managed_marker === 'transaction-created-file'
      && typeof raw.content_hash === 'string' && /^sha256:[a-f0-9]{64}$/.test(raw.content_hash) && raw.symlink_target === null
      ? 'valid' : 'invalid';
  }
  const stagedSkillPaths = RETIRED_WAZA_SKILL_NAMES.map((name) => join(stagedSkillRoot(home), name));
  if (stagedSkillPaths.includes(raw.path)) {
    return raw.owner === 'core' && (raw.type === 'symlink' || raw.type === 'directory-copy') ? 'valid' : 'invalid';
  }
  const piSkillPaths = RETIRED_WAZA_SKILL_NAMES.map((name) => join(hostSkillRoot(home, 'pi', env), name));
  if (piSkillPaths.includes(raw.path)) {
    return raw.owner === 'pi' && (raw.type === 'symlink' || raw.type === 'directory-copy') ? 'valid' : 'invalid';
  }
  const coreSkillRoots = new Set([
    hostSkillRoot(home, 'claude', env),
    join(home, '.claude', 'skills'),
    hostSkillRoot(home, 'codex', env),
    join(home, '.codex', 'skills'),
    antigravitySkillRoot(home),
  ]);
  for (const root of coreSkillRoots) {
    if (RETIRED_WAZA_SKILL_NAMES.some((name) => join(root, name) === raw.path)) {
      return raw.owner === 'core' && (raw.type === 'symlink' || raw.type === 'directory-copy') ? 'valid' : 'invalid';
    }
  }
  return 'none';
}

/** The path allowlist, type and hash shape of a protocol 3 ownership surface. */
function validSurfaceShape(raw: Record<string, unknown>, env: NodeJS.ProcessEnv): boolean {
  if (raw.type === 'pi-package') {
    return raw.authority === 'repo-harness-install-transaction' && raw.removal === 'managed-surfaces-only'
      && raw.path === bunGlobalPackageRoot(env) && raw.managed_marker === 'pi-package-source'
      && raw.content_hash === null && raw.symlink_target === null;
  }
  const allowedPaths = new Set(installProfileHostMutationPaths(env));
  const retired = retiredAgentFleetTargets(env).some(({ path }) => path === raw.path);
  if (retired && !(raw.owner === 'core' && raw.type === 'managed-file' && raw.managed_marker === 'transaction-created-file'
    && typeof raw.content_hash === 'string' && /^sha256:[a-f0-9]{64}$/.test(raw.content_hash))) return false;
  const retiredWaza = historicalRetiredWazaSurfaceMatch(raw, env);
  if (retiredWaza === 'invalid') return false;
  const retiredCodegraph = isRetiredLegacyCodegraphSurface(raw, env);
  return (
    raw.authority === 'repo-harness-install-transaction'
    && raw.removal === 'managed-surfaces-only'
    && typeof raw.path === 'string'
    && (retired || retiredWaza === 'valid' || retiredCodegraph || allowedPaths.has(raw.path) || isDiscoveredFacadePath(raw.path, requireHome(env), env))
    && ['directory-copy', 'symlink', 'managed-file'].includes(String(raw.type))
    && (raw.content_hash === null || typeof raw.content_hash === 'string')
    && (raw.managed_marker === null || typeof raw.managed_marker === 'string')
    && (raw.symlink_target === null || typeof raw.symlink_target === 'string')
    && (raw.type === 'symlink'
      ? raw.symlink_target !== null && raw.content_hash === null && raw.managed_marker === null
      : raw.symlink_target === null && typeof raw.content_hash === 'string' && typeof raw.managed_marker === 'string')
  );
}

const SURFACE_KEYS = ['authority', 'content_hash', 'managed_marker', 'owner', 'path', 'removal', 'symlink_target', 'type'].join(',');

/** The check of one protocol 3 `ownership_manifest` surface, for the one-shot migration (install-state-migration.ts) only. */
export function isLegacyOwnershipSurface(raw: unknown, env: NodeJS.ProcessEnv, plugins: readonly PluginId[]): boolean {
  if (!isRecord(raw) || Object.keys(raw).sort().join(',') !== SURFACE_KEYS) return false;
  if (!isSurfaceOwner(raw.owner) || !ownerEnabled(raw.owner, plugins)) return false;
  if (raw.type === 'pi-package' && raw.owner !== 'pi') return false;
  return validSurfaceShape(raw, env);
}

export function readInstallState(env: NodeJS.ProcessEnv = process.env): InstallState | null {
  return readRecordedInstallState(env);
}

/** `update` resolves the recorded selection; without a state it has none. */
export function requireInstallState(env: NodeJS.ProcessEnv = process.env): InstallState {
  const state = readInstallState(env);
  if (state === null) {
    const path = installProfileStatePath(env);
    throw new InstallStateError('install_state_missing', path, `no install state at ${path}; run: rh install`);
  }
  return state;
}

function existing(paths: readonly string[]): string[] {
  return paths.filter((path) => existsSync(path));
}

function canonicalEvidence(home: string, hosts: readonly SkillHost[], relativePaths: readonly string[], env: NodeJS.ProcessEnv): string[] {
  return existing(hosts.flatMap((host) => relativePaths.map((relative) => join(hostSkillRoot(home, host, env), 'repo-harness', relative))));
}

export function executableCandidatePaths(
  name: string,
  home: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const pathApi = platform === 'win32' ? win32 : posix;
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const bunRoot = env.BUN_INSTALL ?? pathApi.join(home, '.bun');
  const extensions = platform === 'win32'
    ? (env.PATHEXT || process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').map((ext) => ext.trim()).filter(Boolean)
    : [''];
  const pathDirs = (env.PATH ?? '')
    .split(pathDelimiter)
    .map((dir) => (platform === 'win32' ? dir.replace(/^"(.*)"$/, '$1') : dir))
    .filter(Boolean);
  const directories = [pathApi.join(bunRoot, 'bin'), ...pathDirs];
  return [...new Set(directories.flatMap((directory) => extensions.map((extension) => pathApi.join(directory, `${name}${extension}`))))];
}

function executableEvidence(name: string, env: NodeJS.ProcessEnv): string[] {
  return existing(executableCandidatePaths(name, requireHome(env), env));
}

/** The facades and provider skills that an owner's probe requires on `profile`. */
function ownedProbeSkills(catalog: SkillSurfaceCatalog, owner: SurfaceOwner, profile: InstallProfile = 'local') {
  return catalog.packages.filter(pkg => (pkg.kind === 'facade' || pkg.kind === 'provider-skill') && pkg.owner === owner && !pkg.explicitOnly && packageEnabledOnProfile(pkg, profile));
}

/**
 * Each host root requires the owned skills that list its host. The set is
 * present when one root holds the owner's complete required set (every package
 * in `packages` must be supported and present on that host, so a host that
 * omits a Claude-only skill such as `repo-harness-cloud-bridge` cannot satisfy
 * the cloud profile probe).
 */
function completeHostSkillSetEvidence(home: string, hosts: readonly SkillHost[], packages: ReturnType<typeof ownedProbeSkills>,
  env: NodeJS.ProcessEnv, refused: readonly string[]): string[] {
  for (const host of hosts) {
    const root = hostSkillRoot(home, host, env);
    // A skill entry that the gate refused to replace is present evidence: it holds the user's copy, a dangling link included.
    const supported = packages.filter(pkg => pkg.hosts.includes(host));
    if (supported.length !== packages.length || supported.length === 0) continue;
    const paths = supported
      .map(pkg => join(root, pkg.name)).map(skill => refused.includes(skill) ? skill : join(skill, 'SKILL.md'));
    if (paths.every(path => refused.includes(path) ? lstatExists(path) : existsSync(path))) return paths;
  }
  return [];
}

function completeAgentFleetEvidence(home: string): string[] {
  for (const [root, extension] of [[join(home, '.codex', 'agents'), '.toml'], [join(home, '.claude', 'agents'), '.md']] as const) {
    const paths = MANAGED_AGENTS.map((agent) => join(root, `${agent}${extension}`));
    if (paths.every(existsSync)) return paths;
  }
  return [];
}

function probe(checks: Readonly<Record<string, readonly string[]>>): OwnerProbe {
  const missing = Object.entries(checks).filter(([, evidence]) => evidence.length === 0).map(([name]) => name);
  return { status: missing.length === 0 ? 'present' : 'missing', evidence: Object.values(checks).flat(), missing };
}

export function canonicalEvidenceMatchesAll(evidence: readonly string[], relativePaths: readonly string[]): boolean {
  return relativePaths.every((relative) => {
    const suffix = `/${relative.replaceAll('\\', '/')}`;
    return evidence.some((path) => path.replaceAll('\\', '/').endsWith(suffix));
  });
}

function allOrNone(home: string, hosts: readonly SkillHost[], relativePaths: readonly string[], env: NodeJS.ProcessEnv): string[] {
  const evidence = canonicalEvidence(home, hosts, relativePaths, env);
  return canonicalEvidenceMatchesAll(evidence, relativePaths) ? evidence : [];
}

function probeCore(env: NodeJS.ProcessEnv, catalog: SkillSurfaceCatalog, hosts: readonly SkillHost[], refused: readonly string[], profile: InstallProfile): OwnerProbe {
  const home = requireHome(env);
  const adapters = ([
    { path: join(home, '.codex', 'hooks.json'), host: 'codex' },
    { path: join(home, '.claude', 'settings.json'), host: 'claude' },
  ] as const).filter(({ path, host }) =>
    (profile === 'local' || host === 'codex') && existsSync(path) && adapterHasRequiredProjection(path, host, env)).map(({ path }) => path);
  const fleet = completeAgentFleetEvidence(home);
  const coreFacades = ownedProbeSkills(catalog, 'core', profile).filter(pkg => pkg.kind === 'facade');
  return probe({
    'cli': executableEvidence('rh', env),
    'effective-state': canonicalEvidence(home, hosts, ['src/cli/commands/state.ts'], env),
    // The mutation guard is an in-process handler bundled in the canonical copy.
    'guards': allOrNone(home, hosts, ['src/cli/hook/mutation-guard.ts', 'scripts/contract-worktree.sh'], env),
    'handoff': canonicalEvidence(home, hosts, ['references/handoff.md'], env),
    ...(profile === 'local' || adapters.length > 0 ? { 'host-adapters': adapters } : {}),
    'workflow': canonicalEvidence(home, hosts, ['src/core/workflow/profile.ts'], env),
    'core-skills': completeHostSkillSetEvidence(home, hosts, coreFacades, env, refused),
    'agent-fleet': fleet,
    'verifier': canonicalEvidence(home, hosts, ['src/effects/review-runner/task-oar-host.ts'], env),
    'release-gates': allOrNone(home, hosts, ['scripts/verify-sprint.sh', 'scripts/ship-worktrees.sh'], env),
  });
}

/** The Pi plugin's real state: the `pi` executable and its user package entry for this package. A failed `pi list` throws. */
function probePi(env: NodeJS.ProcessEnv): OwnerProbe {
  const source = bunGlobalPackageRoot(env);
  if (piExecutable(env) === null || source === null) return { status: 'missing', evidence: [], missing: ['pi-executable'] };
  return probe({ 'pi-package': piPackagePresent(source, env) ? [source] : [] });
}

function probeOwners(plugins: readonly PluginId[], env: NodeJS.ProcessEnv, refused: readonly string[], profile: InstallProfile = 'local'): Partial<Record<SurfaceOwner, OwnerProbe>> {
  const home = requireHome(env);
  const catalog = loadSkillSurfaceCatalog();
  const hosts = selectedSkillHosts(plugins);
  const probes: Partial<Record<SurfaceOwner, OwnerProbe>> = { core: probeCore(env, catalog, hosts, refused, profile) };
  for (const id of plugins) {
    if (isCommandPlugin(id)) continue;
    if (id === 'pi') probes.pi = probePi(env);
    else probes[id] = probe({ skills: completeHostSkillSetEvidence(home, hosts, ownedProbeSkills(catalog, id, profile), env, refused) });
  }
  return probes;
}

/** `refused`: host skill paths that the gate refused to replace in the current run. Only a selection commit passes them. */
export function installStateStatus(
  state: InstallState,
  env: NodeJS.ProcessEnv = process.env,
  records: PathRecords = readPathRecords(env),
  refused: readonly string[] = [],
): InstallStateStatus {
  const probes = probeOwners(enabledPlugins(state), env, refused, state.profile);
  const missing = (Object.entries(probes) as [SurfaceOwner, OwnerProbe][])
    .filter(([, result]) => result.status === 'missing')
    .map(([owner]) => owner);
  // A valid selection may consume a pre-existing user-managed CLI, skill, or
  // CodeGraph installation. Ownership is required before removal, not before
  // truthful presence can be reported.
  const ownership = Object.entries(records).map(([path, record]): OwnershipEntry => ({
    path, owner: record.owner, host: record.host, kind: record.kind, type: record.committed.type, current: pathRecordIsCurrent(path, record),
  }));
  const piDrift = piExecutable(env) === null || !enabledPlugins(state).includes('pi') ? [] : ownedPiPackages(env).filter((source) => {
    try { return !piPackagePresent(source, env); } catch { return true; }
  });
  // A file that the user keeps is not rh's to keep current.
  const surfaceDrift = [...ownership.filter((entry) => entry.kind === 'created' && !entry.current).map((entry) => entry.path), ...piDrift];
  return {
    ...state,
    ownership,
    ...skippedOwnership(env),
    probes,
    drift: {
      status: missing.length === 0 && surfaceDrift.length === 0 ? 'consistent' : 'drift',
      missing_owners: missing,
      surface_drift: surfaceDrift,
    },
  };
}

/** Why a host plugin cannot be selected now, or null when its host program is present. Other read errors throw. */
function hostPluginAbsence(_id: (typeof HOST_PROGRAM_PLUGINS)[number], env: NodeJS.ProcessEnv): string | null {
  return piExecutable(env) === null ? 'pi is not on PATH' : null;
}

type InstallTarget = 'claude' | 'codex' | 'both';

const TARGET_HOSTS: Readonly<Record<InstallTarget, readonly SkillHost[]>> = { claude: ['claude'], codex: ['codex'], both: ['claude', 'codex', 'pi'] };
const TARGET_BOTH_COMMAND = 'rh install --target both';

/**
 * Why this target cannot run a plugin now, and the command that adds it, or
 * null. A command plugin is always available. A skill plugin needs a target
 * host for one of its skills. The Pi plugin needs the Pi host, and a host
 * plugin needs its program. A read error other than a definite absence throws.
 */
function pluginUnavailable(id: PluginId, target: InstallTarget, env: NodeJS.ProcessEnv): { readonly reason: string; readonly command: string } | null {
  if (isCommandPlugin(id)) return null;
  if (id === 'pi' && target !== 'both') return { reason: `--target ${target} does not include the Pi host`, command: TARGET_BOTH_COMMAND };
  const skills = ownedProbeSkills(loadSkillSurfaceCatalog(), id);
  if (skills.length > 0 && !skills.some(pkg => pkg.hosts.some(host => (TARGET_HOSTS[target] as readonly string[]).includes(host)))) {
    return { reason: `--target ${target} has no host for its skills`, command: TARGET_BOTH_COMMAND };
  }
  const absence = isHostProgramPlugin(id) ? hostPluginAbsence(id, env) : null;
  return absence === null ? null : { reason: absence, command: UPDATE_COMMAND };
}

/** An explicit plugin fails closed before any write when its host program or a host of its skills is absent. */
export function assertExplicitSelectionRunnable(plugins: readonly PluginId[], target: InstallTarget, env: NodeJS.ProcessEnv = process.env): void {
  const unavailable = plugins.flatMap((id) => {
    const absent = pluginUnavailable(id, target, env);
    return absent === null ? [] : [`${id} (${absent.reason})`];
  });
  if (unavailable.length > 0) {
    throw new InstallStateError('install_plugin_unavailable', installProfileStatePath(env),
      `cannot select ${unavailable.join(', ')}; install the host program or choose a target with its host, or drop the plugin from --plugins`);
  }
}

/**
 * The one resolver of a selection on this host, for install, update and the
 * candidate process. An explicit list runs and records exactly its ids or
 * fails closed. `all` considers only hard dependencies. An unavailable hard
 * dependency is skipped, or kept in the record when it was already selected.
 */
export function resolveRecordedSelection(
  state: Pick<InstallState, 'selection' | 'plugins'>,
  target: InstallTarget,
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly partial?: boolean } = {},
): SelectionResolution {
  if (state.selection !== 'all') {
    assertExplicitSelectionRunnable(state.selection, target, env);
    return { run: state.selection, record: state.selection, skipped: [], kept: [], notAdded: [] };
  }
  const recorded = enabledPlugins(state);
  const run: PluginId[] = [];
  const keptReasons = new Map<PluginId, string>();
  const skipped: SkippedPlugin[] = [];
  const defaults = hardDependencyPluginIds();
  for (const id of defaults) {
    const absent = pluginUnavailable(id, target, env);
    if (absent === null) run.push(id);
    else if (recorded.includes(id)) keptReasons.set(id, absent.reason);
    else skipped.push({ id, ...absent });
  }
  const grown = defaults.filter(id => run.includes(id) || keptReasons.has(id));
  // A partial refresh (--no-sync-skill or --no-hooks) runs and records only the recorded set.
  const record = options.partial === true ? grown.filter(id => recorded.includes(id)) : grown;
  const kept = [...keptReasons].map(([id, reason]) => ({ id, reason, command: installSelectionCommand(record.filter(other => other !== id)) }));
  return {
    run: run.filter(id => record.includes(id)), record, skipped, kept,
    notAdded: grown.filter(id => !record.includes(id)),
  };
}

/** A fresh `all` selection: hard-dependency plugins that the host can run. */
export function defaultPluginSelection(target: InstallTarget, env: NodeJS.ProcessEnv = process.env): { readonly plugins: readonly PluginId[]; readonly skipped: readonly SkippedPlugin[] } {
  const { run, skipped } = resolveRecordedSelection({ selection: 'all', plugins: [] }, target, env);
  return { plugins: run, skipped };
}

/**
 * A repository whose policy sets `context.capability_source: archcontext`
 * needs the architecture plugin. update, install and init stop here before
 * any write when the selection lacks it.
 */
export function assertArchitecturePolicySelection(cwd: string, plugins: readonly PluginId[], env: NodeJS.ProcessEnv = process.env): void {
  if (plugins.includes('architecture')) return;
  const policy = readWorkflowPolicyDocument(cwd);
  if (!policy.present) return;
  if (capabilitySourceModeOf(policy) !== 'archcontext') return;
  throw new InstallStateError('install_plugin_unavailable', installProfileStatePath(env),
    `${join(cwd, POLICY_PATH)} sets context.capability_source: archcontext, which needs the architecture plugin; run: ${pluginRepair('architecture', plugins)}`);
}

/** `run` drives the Pi package and skill projections; `record` is the plugin set that the plan installs, keeps and removes. */
export function planInstallSelection(
  selection: PluginSelection,
  resolved: Pick<SelectionResolution, 'run' | 'record'> & { readonly skipped?: readonly SkippedPlugin[] },
  current: InstallState | null,
  env: NodeJS.ProcessEnv = process.env,
  profile: InstallProfile = current?.profile ?? 'local',
): InstallPlan {
  const packageRoot = bunGlobalPackageRoot(env);
  if (packageRoot === null) throw new Error('Bun global package root unavailable: set HOME, USERPROFILE or BUN_INSTALL');
  const installed = current === null ? [] : enabledPlugins(current);
  const plugins = resolved.record;
  return {
    hosts: INSTALL_HOSTS,
    pi_package: planPiPackage(packageRoot, resolved.run.includes('pi'), env),
    pi_antigravity_package: planPiAntigravityPackage(resolved.run.includes('pi'), env),
    skill_projections: expectedSkillProjections(loadSkillSurfaceCatalog(), packageRoot, requireHome(env), resolved.run, env, profile),
    protocol: INSTALL_STATE_PROTOCOL,
    selection,
    requested_plugins: plugins,
    current_plugins: current === null ? null : installed,
    install: plugins.filter((id) => !installed.includes(id)),
    keep: plugins.filter((id) => installed.includes(id)),
    remove: installed.filter((id) => !plugins.includes(id)),
    skipped: resolved.skipped ?? [],
    state_path: installProfileStatePath(env),
  };
}

export function writeState(state: InstallState, env: NodeJS.ProcessEnv): void {
  const target = installProfileStatePath(env);
  mkdirSync(dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  retryWindowsSharingRace(() => renameSync(temp, target));
}

/** Core and enabled plugins record the running CLI version. */
export function versions(plugins: readonly PluginId[]): Pick<InstallState, 'core' | 'plugins'> {
  return { core: { version: PACKAGE_VERSION }, plugins: plugins.map(id => ({ id, version: PACKAGE_VERSION })) };
}

function snapshot(state: InstallState): InstallStateSnapshot {
  const { previous: _previous, ...rest } = state;
  return rest;
}

/**
 * Commit a selection. `plugins` is the recorded set (`record` of the resolver).
 * A `kept` plugin is recorded but did not run: its ledger surfaces stay as
 * they are, and neither its probe nor its surfaces gate this commit. A
 * `refused` skill path holds a user copy that the gate kept: it counts as
 * present here, and status reports the missing skill until the user moves it.
 */
export function applyInstallSelection(
  selection: PluginSelection,
  plugins: readonly PluginId[],
  env: NodeJS.ProcessEnv = process.env,
  now = new Date(),
  transaction?: Pick<InstallHostTransaction, 'backup_root'>,
  options: {
    readonly kept?: readonly PluginId[];
    readonly refused?: readonly string[];
    /** Absent keeps the recorded profile; a host with no state records `local`. */
    readonly profile?: InstallProfile;
  } = {},
): { readonly plan: InstallPlan; readonly state: InstallState } {
  if (selection !== 'all' && selection.join(',') !== plugins.join(',')) {
    throw new Error(`explicit selection ${selection.join(',')} does not equal the recorded plugins ${plugins.join(',')}`);
  }
  const kept = options.kept ?? [];
  const ran = plugins.filter(id => !kept.includes(id));
  const current = readInstallState(env);
  const profile = options.profile ?? current?.profile ?? 'local';
  const plan = planInstallSelection(selection, { run: ran, record: plugins }, current, env, profile);
  const { records: prior, outside, unsupported } = readPathRecordSet(env);
  const records = carriedRecords(prior, kept);
  const committed = selectionRecords(records, plugins);
  const recordedVersions = versions(plugins);
  const unchanged = current !== null
    && JSON.stringify({ core: current.core, plugins: current.plugins }) === JSON.stringify(recordedVersions)
    && JSON.stringify(current.selection) === JSON.stringify(selection)
    && current.profile === profile
    && pathRecordsDigest(prior) === pathRecordsDigest(committed)
    // A record outside its host root goes with the next write, so it never stays unacted forever.
    && outside.length === 0 && unsupported.length === 0;
  const state: InstallState = {
    protocol: INSTALL_STATE_PROTOCOL,
    ...recordedVersions,
    selection,
    profile,
    transaction_id: randomUUID(),
    applied_at: now.toISOString(),
    previous: current === null ? null : snapshot(current),
  };
  const status = installStateStatus({ ...state, plugins: state.plugins.filter(plugin => !kept.includes(plugin.id)) }, env,
    Object.fromEntries(Object.entries(committed).filter(([, record]) => !(kept as readonly string[]).includes(record.owner))), options.refused);
  if (status.drift.status !== 'consistent') {
    throw new Error(
      `install projection is incomplete: missing=${status.drift.missing_owners.map(owner => `${owner}(${status.probes[owner]?.missing.join('+')})`).join(',') || '(none)'}; surface_drift=${status.drift.surface_drift.join(',') || '(none)'}`,
    );
  }
  // A no-change apply writes nothing, so `previous` keeps the last real change for a rollback.
  if (unchanged) return { plan, state: current };
  writePathRecords(env, committed);
  writeState(state, env);
  return { plan, state };
}

export function rollbackInstallSelection(
  env: NodeJS.ProcessEnv = process.env,
  transaction?: Pick<InstallHostTransaction, 'backup_root'>,
): InstallState {
  const current = readInstallState(env);
  if (!current?.previous) throw new Error('no previous install transaction to roll back');
  const plugins = enabledPlugins(current.previous);
  const prior = readPathRecords(env);
  const records = carriedRecords(prior);
  const committed = selectionRecords(records, plugins);
  const restored: InstallState = {
    ...current.previous,
    ...versions(plugins),
    transaction_id: randomUUID(),
    applied_at: new Date().toISOString(),
    previous: null,
  };
  const status = installStateStatus(restored, env, committed);
  if (status.drift.status !== 'consistent') {
    throw new Error(
      `rollback projection is incomplete: missing=${status.drift.missing_owners.map(owner => `${owner}(${status.probes[owner]?.missing.join('+')})`).join(',') || '(none)'}; surface_drift=${status.drift.surface_drift.join(',') || '(none)'}`,
    );
  }
  writePathRecords(env, committed);
  writeState(restored, env);
  return restored;
}
