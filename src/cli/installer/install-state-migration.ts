import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isRecord } from '../../core/evidence/is-record';
import { jsonFragment } from '../../core/host-config/json-fragment';
import { tomlFragment } from '../../core/host-config/toml-fragment';
import { CODEGRAPH_RETIREMENT_HOSTS, HostConfigError, type CodegraphRetirementHost, type FragmentRecord, type HostConfigLedger, type PathRecord } from '../../core/host-config/types';
import {
  antigravityGlobalRulesHostPath,
  antigravityHostPath,
  antigravityMcpConfigHostPath,
  antigravityMcpConfigPath,
  checkAntigravityPath,
  decode,
  openHostConfigGate,
} from '../../effects/host-config/gate';
import { hostConfigPaths, migrateLedgerSchema, observeFile, projectedLedgerPaths, readLedger, readProjectedLedger, repositoryLedgers, resolveHostPath, type HostConfigPaths } from '../../effects/host-config/store';
import { version as PACKAGE_VERSION } from '../../../package.json';
import { partitionPathRecords, pathRecordHost, pathRecordIsCurrent, pathRecordKey, writePathRecords, type PathRecords } from '../../effects/host-config/path-records';
import { adoptedIdentity } from '../../effects/host-config/whole-path';
import { isPathInside } from '../../effects/path-containment';
import { migrateCodexConfigRecords } from './codex-config-migration';
import { codegraphRetirementGateError, configurationReceiptPath, hostConfigurationRoot, readRawConfigurationReceipt, type CodegraphRecoveryHints } from './configuration-ownership';
import { agentFleetTargetPaths, fleetReceiptPath, isHistoricalRetiredAgentRecord, isHistoricalRetiredWazaRuleRecord, isLegacyOwnershipSurface, recoverRetiredAgentFleet, recoverRetiredWazaRules, retiredAgentFleetTargets, retiredAgentRecordCheck, retiredWazaRuleRecordCheck, validPiPackage, writeState, type InstallState } from './install-profile';
import { enabledPlugins, installProfileStatePath, InstallStateError, invalidOwnership, parseProtocol3InstallState, parseProtocol4InstallState, readRawInstallState, type InstallProfile, type Protocol3Snapshot, type RecordedInstallSnapshot } from '../../effects/host-config/install-state';
import { requireHome } from '../../effects/repo-harness-home';
import { adoptPiPackage, piPackageEntryPresent } from './pi-package';
import { migrateJsonConfigRecords } from './json-config-migration';

/**
 * The one-shot move of ownership to the host-config ledger, as one chained
 * step to protocol 5: the protocol 3 `ownership_manifest` and
 * `agent-fleet-user-managed.json` become path records, and the Pi package
 * claims of protocol 3 or 4 become `pi` fragment records of the Pi settings
 * entry (#2852). It runs at the lock-holding entry points before any other
 * state read; every other reader fails closed on protocols 3 and 4.
 */

/** True when the state still is protocol 3 or 4, so the next entry point migrates it. */
export function installStatePendingMigration(env: NodeJS.ProcessEnv): boolean {
  const raw = readRawInstallState(env);
  const path = installProfileStatePath(env);
  return parseProtocol3InstallState(raw, path) !== null || parseProtocol4InstallState(raw, path) !== null;
}

export type CodegraphRetirementGateTarget = CodegraphRetirementHost | 'both';
export type CodegraphRetirementGateScope = CodegraphRetirementGateTarget | readonly CodegraphRetirementHost[];

export interface HostCodegraphRetirementIssue {
  readonly host: CodegraphRetirementHost;
  readonly reason: 'missing_marker' | 'intact_record' | 'uninspectable_record';
  readonly detail: string;
}

/**
 * Actual host write set for full runtime operations (`rh install`, `rh update`,
 * candidate reconciliation). Full runtime setup installs/retires the agent
 * fleet on both Codex and Claude even when `--target codex|claude` is passed.
 */
export function runtimeCodegraphGateHosts(target: CodegraphRetirementGateTarget): readonly CodegraphRetirementHost[] {
  if (target === 'antigravity') return ['antigravity'];
  if (target === 'both') return CODEGRAPH_RETIREMENT_HOSTS;
  return ['codex', 'claude'];
}

/** Actual host write set for adapter-only operations (`rh install --location global`, targeted Antigravity). */
export function adapterCodegraphGateHosts(target: CodegraphRetirementGateTarget): readonly CodegraphRetirementHost[] {
  return target === 'both' ? ['codex', 'claude'] : [target];
}

function retirementScopeHosts(scope: CodegraphRetirementGateScope): readonly CodegraphRetirementHost[] {
  if (typeof scope !== 'string') return [...new Set(scope)];
  return scope === 'both' ? CODEGRAPH_RETIREMENT_HOSTS : [scope];
}

function isRetiredPre040CodegraphBinaryPath(path: string, env: NodeJS.ProcessEnv): boolean {
  const bunRoot = env.BUN_INSTALL ?? join(requireHome(env), '.bun');
  const binDir = join(bunRoot, 'bin');
  const pkgScopeDir = join(bunRoot, 'install', 'global', 'node_modules', '@colbymchenry');
  return (dirname(path) === binDir && basename(path) === 'codegraph')
    || (dirname(path) === pkgScopeDir && basename(path) === 'codegraph');
}

function resolveFileOrNull(paths: HostConfigPaths, rawPath: string): string | null {
  try { return resolveHostPath(paths, rawPath); } catch { return null; }
}

function matchesHostFile(file: string, rawPath: string, paths: HostConfigPaths): boolean {
  return file === rawPath || file === resolveFileOrNull(paths, rawPath);
}

/** Map a recorded `architecture` fragment to the host it belongs to, or null when unrelated. */
function codegraphFragmentHost(
  fragment: FragmentRecord,
  env: NodeJS.ProcessEnv,
  paths: HostConfigPaths,
  home: string,
): CodegraphRetirementHost | null {
  if (fragment.owner !== 'architecture') return null;
  const agyMcpHost = antigravityMcpConfigHostPath(env, paths);
  const agyMcpRaw = antigravityMcpConfigPath(env);
  if (fragment.file === agyMcpHost || fragment.file === agyMcpRaw) {
    return 'antigravity';
  }
  if (matchesHostFile(fragment.file, join(home, '.codex', 'config.toml'), paths)
    || (fragment.selector.startsWith('mcp_servers.') && fragment.selector !== 'mcp_servers.repo_harness')) {
    return 'codex';
  }
  if (matchesHostFile(fragment.file, join(home, '.claude.json'), paths)
    || matchesHostFile(fragment.file, join(home, '.claude', 'settings.json'), paths)
    || fragment.selector.startsWith('mcpServers.')
    || fragment.selector.startsWith('permissions.allow[')
    || fragment.selector.startsWith('allowedTools[')) {
    return 'claude';
  }
  return null;
}

function isRetirementHost(host: string | null): host is CodegraphRetirementHost {
  return host === 'codex' || host === 'claude' || host === 'antigravity';
}

/** Map a legacy host config or surface path to its retirement host, or null when unrelated. */
function legacyPathHost(
  surfacePath: string,
  env: NodeJS.ProcessEnv,
  paths: HostConfigPaths,
  home: string,
): CodegraphRetirementHost | null {
  const fromPathRoot = pathRecordHost(env, surfacePath);
  if (isRetirementHost(fromPathRoot)) return fromPathRoot;
  if (surfacePath === antigravityMcpConfigPath(env) || surfacePath === antigravityMcpConfigHostPath(env, paths)
    || surfacePath === antigravityHostPath(env, paths) || surfacePath === antigravityGlobalRulesHostPath(env, paths)) {
    return 'antigravity';
  }
  if (matchesHostFile(surfacePath, join(home, '.codex', 'config.toml'), paths)
    || matchesHostFile(surfacePath, join(home, '.codex', 'hooks.json'), paths)
    || matchesHostFile(surfacePath, join(home, '.codex', 'AGENTS.md'), paths)) {
    return 'codex';
  }
  if (matchesHostFile(surfacePath, join(home, '.claude.json'), paths)
    || matchesHostFile(surfacePath, join(home, '.claude', 'settings.json'), paths)
    || matchesHostFile(surfacePath, join(home, '.claude', 'CLAUDE.md'), paths)) {
    return 'claude';
  }
  const codexRoot = resolveFileOrNull(paths, join(home, '.codex'));
  if (codexRoot !== null && isPathInside(codexRoot, surfacePath)) return 'codex';
  const claudeRoot = resolveFileOrNull(paths, join(home, '.claude'));
  if (claudeRoot !== null && isPathInside(claudeRoot, surfacePath)) return 'claude';
  return null;
}

/**
 * Read-only host projection from validated legacy ownership stores (protocol-3
 * `install-state.json` manifest, `agent-fleet-user-managed.json`, and active
 * `configuration-restore.json` entries) so the gate sees legacy hosts before
 * any migration or write runs.
 */
function legacyRecordedCodegraphHosts(
  env: NodeJS.ProcessEnv,
  paths: HostConfigPaths,
): Set<CodegraphRetirementHost> {
  const hosts = new Set<CodegraphRetirementHost>();
  const home = requireHome(env);
  const statePath = installProfileStatePath(env);
  const rawState = readRawInstallState(env);
  const legacy = parseProtocol3InstallState(rawState, statePath);
  if (legacy !== null) {
    const surfaces = [
      ...checkedManifest(env, legacy.current, statePath),
      ...(legacy.previous ? checkedManifest(env, legacy.previous, statePath) : []),
    ];
    for (const surface of surfaces) {
      if (typeof surface.path !== 'string') continue;
      const host = legacyPathHost(surface.path, env, paths, home);
      if (host !== null) hosts.add(host);
    }
  }
  const fleet = readFleetReceipt(env);
  if (fleet !== null) {
    for (const filePath of fleet.keys()) {
      const host = legacyPathHost(filePath, env, paths, home);
      if (host !== null) hosts.add(host);
    }
  }
  const rawReceipt = readRawConfigurationReceipt(home);
  if (isRecord(rawReceipt) && rawReceipt.protocol === 1) {
    if (Array.isArray(rawReceipt.changes)) {
      for (const entry of rawReceipt.changes) {
        if (!isRecord(entry) || entry.active !== true || typeof entry.path !== 'string') continue;
        const host = legacyPathHost(entry.path, env, paths, home);
        if (host !== null) hosts.add(host);
      }
    }
    if (isRecord(rawReceipt.pending) && Array.isArray(rawReceipt.pending.before)) {
      for (const entry of rawReceipt.pending.before) {
        if (!isRecord(entry) || typeof entry.path !== 'string') continue;
        const host = legacyPathHost(entry.path, env, paths, home);
        if (host !== null) hosts.add(host);
      }
    }
  }
  return hosts;
}

/**
 * Hosts covered by this install from the host-config ledger, path records, and
 * validated legacy ownership stores (protocol-3 manifest, fleet receipt, active
 * configuration receipts), intersected with `scope`. Never probes unrecorded
 * host files on disk to guess whether a host is installed.
 */
export function recordedCodegraphRetirementHosts(
  env: NodeJS.ProcessEnv,
  paths: HostConfigPaths,
  ledger: HostConfigLedger,
  scope: CodegraphRetirementGateScope,
  options: { readonly includeLegacy?: boolean } = {},
): CodegraphRetirementHost[] {
  const allowed = retirementScopeHosts(scope);
  const home = requireHome(env);
  const recordedFiles = new Set<string>([
    ...Object.keys(ledger.files),
    ...ledger.fragments.map((fragment) => fragment.file),
  ]);
  const fragmentHosts = new Set<CodegraphRetirementHost>();
  for (const fragment of ledger.fragments) {
    const host = codegraphFragmentHost(fragment, env, paths, home);
    if (host !== null) fragmentHosts.add(host);
  }
  const legacyHosts = options.includeLegacy === false ? new Set<CodegraphRetirementHost>() : legacyRecordedCodegraphHosts(env, paths);
  const hasPathHost = (host: CodegraphRetirementHost) => Object.values(ledger.paths).some((record) => record.host === host);
  const hasAnyFile = (candidates: readonly string[]) => candidates.some((file) => recordedFiles.has(file));
  const hasFileUnder = (root: string | null) => root !== null && [...recordedFiles].some((file) => isPathInside(root, file));
  return allowed.filter((host) => {
    if (hasPathHost(host) || fragmentHosts.has(host) || legacyHosts.has(host)) return true;
    if (recordedFiles.size === 0) return false;
    if (host === 'codex') {
      const codexFiles = [
        join(home, '.codex', 'config.toml'),
        join(home, '.codex', 'hooks.json'),
        join(home, '.codex', 'AGENTS.md'),
      ].map((file) => resolveFileOrNull(paths, file)).filter((file): file is string => file !== null);
      return hasAnyFile(codexFiles) || hasFileUnder(resolveFileOrNull(paths, join(home, '.codex')));
    }
    if (host === 'claude') {
      const claudeFiles = [
        join(home, '.claude', 'settings.json'),
        join(home, '.claude.json'),
        join(home, '.claude', 'CLAUDE.md'),
      ].map((file) => resolveFileOrNull(paths, file)).filter((file): file is string => file !== null);
      return hasAnyFile(claudeFiles) || hasFileUnder(resolveFileOrNull(paths, join(home, '.claude')));
    }
    return hasAnyFile([
      antigravityHostPath(env, paths),
      antigravityGlobalRulesHostPath(env, paths),
      antigravityMcpConfigHostPath(env, paths),
    ]);
  });
}

function findDanglingRequestedLink(
  host: CodegraphRetirementHost,
  fragment: FragmentRecord,
  env: NodeJS.ProcessEnv,
  paths: HostConfigPaths,
  home: string,
): string | null {
  const candidates = host === 'codex'
    ? [join(home, '.codex', 'config.toml')]
    : host === 'claude'
      ? [join(home, '.claude.json'), join(home, '.claude', 'settings.json')]
      : [antigravityMcpConfigPath(env)];
  for (const candidate of candidates) {
    const stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat?.isSymbolicLink()) continue;
    if (resolveFileOrNull(paths, candidate) === fragment.file) return candidate;
  }
  return null;
}

/**
 * Inspect one recorded `architecture` CodeGraph fragment on disk.
 * - `absent` / `edited`: not intact (safe to pass when the host also holds its marker).
 * - `intact`: still holds the exact bytes rh recorded (fails closed).
 * - `uninspectable`: malformed file, ambiguous spelling, dangling link, or linked Antigravity path (fails closed).
 */
function inspectRecordedCodegraphFragment(
  env: NodeJS.ProcessEnv,
  paths: HostConfigPaths,
  home: string,
  host: CodegraphRetirementHost,
  fragment: FragmentRecord,
): { readonly state: 'absent' | 'edited' | 'intact' | 'uninspectable'; readonly reason?: string; readonly danglingLinkPath?: string } {
  if (fragment.inserted === '') return { state: 'edited' };
  if (host === 'antigravity') {
    try { checkAntigravityPath(fragment.file); }
    catch (error) { return { state: 'uninspectable', reason: error instanceof Error ? error.message : String(error) }; }
  }
  const { observation, bytes } = observeFile(fragment.file);
  if (!observation.existed) {
    const dangling = findDanglingRequestedLink(host, fragment, env, paths, home);
    return dangling !== null
      ? { state: 'uninspectable', reason: 'dangling symlink', danglingLinkPath: dangling }
      : { state: 'absent' };
  }
  if (observation.type !== 'file' || bytes === null) {
    return { state: 'uninspectable', reason: 'target is not a regular file' };
  }
  let content: string;
  try { content = decode(bytes, fragment.file); }
  catch (error) { return { state: 'uninspectable', reason: error instanceof Error ? error.message : String(error) }; }
  if (host === 'codex') {
    if (fragment.selector !== 'mcp_servers.codegraph') {
      return { state: 'uninspectable', reason: `unsupported Codex selector ${fragment.selector}` };
    }
    try {
      const range = tomlFragment.locate(content, fragment.selector);
      if (range === null) return { state: 'absent' };
      const actual = content.slice(range.start, range.end);
      return actual === fragment.inserted ? { state: 'intact' } : { state: 'edited' };
    } catch (error) {
      return { state: 'uninspectable', reason: error instanceof Error ? error.message : String(error) };
    }
  }
  try {
    const range = jsonFragment.locate(content, fragment.selector);
    if (range === null) return { state: 'absent' };
    const actual = content.slice(range.start, range.end);
    return actual === fragment.inserted ? { state: 'intact' } : { state: 'edited' };
  } catch (error) {
    return { state: 'uninspectable', reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Rejects protocol-3 manifests that still hold unmigrated CodeGraph records.
 * `install-state.json` is migrated as a single file, so any unmigrated
 * CodeGraph surface in the manifest blocks protocol-3 conversion until 0.40.2
 * retires it.
 */
function assertNoUnmigratedProtocol3CodegraphManifest(env: NodeJS.ProcessEnv): void {
  const statePath = installProfileStatePath(env);
  const rawState = readRawInstallState(env);
  const hasInstallState = rawState !== undefined;
  const home = hostConfigurationRoot(env);
  const paths = hostConfigPaths(env);
  const legacy = parseProtocol3InstallState(rawState, statePath);
  if (legacy === null) return;
  for (const surface of [...legacy.current.manifest, ...(legacy.previous?.manifest ?? [])]) {
    if (!isRecord(surface) || surface.owner !== 'architecture' || typeof surface.path !== 'string') continue;
    if (typeof surface.managed_marker === 'string' && surface.managed_marker.endsWith('-config-projection')) {
      const host = legacyPathHost(surface.path, env, paths, home);
      throw codegraphRetirementGateError(
        host ? [host] : CODEGRAPH_RETIREMENT_HOSTS,
        `unmigrated protocol-3 CodeGraph record (${surface.managed_marker} in ${surface.path})`,
        statePath,
        hasInstallState,
      );
    }
    if (isRetiredPre040CodegraphBinaryPath(surface.path, env)) {
      throw codegraphRetirementGateError(
        CODEGRAPH_RETIREMENT_HOSTS,
        `unmigrated protocol-3 CodeGraph surface (${surface.path})`,
        statePath,
        hasInstallState,
      );
    }
  }
}

/** Rejects active legacy CodeGraph entries in `configuration-restore.json` matching `scopeHosts` and (when provided) `onlyPaths`. */
function assertNoActiveLegacyCodegraphReceipts(
  env: NodeJS.ProcessEnv,
  scopeHosts: readonly CodegraphRetirementHost[],
  onlyPaths?: ReadonlySet<string>,
): void {
  const hasInstallState = readRawInstallState(env) !== undefined;
  const home = hostConfigurationRoot(env);
  const paths = hostConfigPaths(env);
  const receiptPath = configurationReceiptPath(home);
  const rawReceipt = readRawConfigurationReceipt(home);
  if (!isRecord(rawReceipt) || rawReceipt.protocol !== 1 || !Array.isArray(rawReceipt.changes)) return;
  const codexPath = join(home, '.codex', 'config.toml');
  const claudePaths = new Set([join(home, '.claude.json'), join(home, '.claude', 'settings.json')]);
  for (const entry of rawReceipt.changes) {
    if (!isRecord(entry) || entry.active !== true || typeof entry.selector !== 'string' || typeof entry.path !== 'string') continue;
    if (onlyPaths !== undefined) {
      const resolvedEntry = resolveFileOrNull(paths, entry.path) ?? entry.path;
      if (!onlyPaths.has(entry.path) && !onlyPaths.has(resolvedEntry)) continue;
    }
    if (scopeHosts.includes('codex') && entry.path === codexPath && entry.selector.startsWith('mcp_servers.') && entry.selector !== 'mcp_servers.repo_harness') {
      throw codegraphRetirementGateError(['codex'], `unmigrated CodeGraph receipt (${entry.selector} in ${entry.path})`, receiptPath, hasInstallState);
    }
    if (scopeHosts.includes('claude') && claudePaths.has(entry.path) && (entry.selector.startsWith('mcpServers.') || entry.selector.startsWith('allowedTools.'))) {
      throw codegraphRetirementGateError(['claude'], `unmigrated CodeGraph receipt (${entry.selector} in ${entry.path})`, receiptPath, hasInstallState);
    }
  }
}

/** Rejects active legacy CodeGraph receipts only for the specific resolved/raw paths that a restore targets. */
export function assertNoActiveLegacyCodegraphReceiptsForPaths(
  env: NodeJS.ProcessEnv,
  targets: readonly string[],
): void {
  assertNoActiveLegacyCodegraphReceipts(env, CODEGRAPH_RETIREMENT_HOSTS, new Set(targets));
}

/**
 * Evaluate the per-host CodeGraph retirement gate for every recorded host in
 * `scope`: a recorded host passes only when BOTH (a) `ledger.codegraph_retired.<host>`
 * is present, and (b) the ledger holds no intact (or uninspectable) rh-recorded
 * CodeGraph fragment for that host. Never inspects install-state or package versions.
 */
export function inspectHostCodegraphRetirement(
  env: NodeJS.ProcessEnv,
  paths: HostConfigPaths,
  ledger: HostConfigLedger,
  scope: CodegraphRetirementGateScope = 'both',
  options: { readonly allowMissingMarker?: boolean } = {},
): {
  readonly hosts: readonly CodegraphRetirementHost[];
  readonly issues: readonly HostCodegraphRetirementIssue[];
  readonly recoveryHints: CodegraphRecoveryHints;
} {
  const hosts = recordedCodegraphRetirementHosts(env, paths, ledger, scope);
  const home = requireHome(env);
  const issues: HostCodegraphRetirementIssue[] = [];
  const absentRestorePaths: string[] = [];
  const danglingLinkPaths: string[] = [];
  for (const host of hosts) {
    const hostFragments = ledger.fragments.filter((fragment) => codegraphFragmentHost(fragment, env, paths, home) === host);
    const waiveMissingMarker = options.allowMissingMarker === true && hostFragments.length === 0;
    if (!waiveMissingMarker && ledger.codegraph_retired?.[host] === undefined) {
      issues.push({
        host,
        reason: 'missing_marker',
        detail: `${host} is missing retirement marker codegraph_retired.${host}`,
      });
      // Inspect recorded architecture fragments even while unmarked so recovery guidance handles absent files, unlinked aliases, and dangling links that 0.40.2 owner-filtered revert cannot clear alone.
      for (const fragment of hostFragments) {
        const checked = inspectRecordedCodegraphFragment(env, paths, home, host, fragment);
        const claudeRootAliasMoved = host === 'claude'
          && (fragment.selector === 'mcpServers.codegraph' || fragment.selector === 'allowedTools.codegraph')
          && resolveFileOrNull(paths, join(home, '.claude.json')) !== fragment.file;
        if ((checked.state === 'absent' || claudeRootAliasMoved) && host !== 'antigravity') {
          absentRestorePaths.push(fragment.file);
        }
        if (checked.danglingLinkPath !== undefined) {
          danglingLinkPaths.push(checked.danglingLinkPath);
          if (host !== 'antigravity') absentRestorePaths.push(fragment.file);
        }
      }
      continue;
    }
    for (const fragment of hostFragments) {
      const checked = inspectRecordedCodegraphFragment(env, paths, home, host, fragment);
      if (checked.state === 'intact') {
        issues.push({
          host,
          reason: 'intact_record',
          detail: `${host} still holds an intact rh-recorded CodeGraph entry (${fragment.selector} in ${fragment.file})`,
        });
      } else if (checked.state === 'uninspectable') {
        if (checked.danglingLinkPath !== undefined) {
          danglingLinkPaths.push(checked.danglingLinkPath);
          if (host !== 'antigravity') absentRestorePaths.push(fragment.file);
        }
        issues.push({
          host,
          reason: 'uninspectable_record',
          detail: `${host} has an uninspectable rh-recorded CodeGraph entry (${fragment.selector} in ${fragment.file}${checked.reason ? `: ${checked.reason}` : ''})`,
        });
      }
    }
  }
  return {
    hosts,
    issues,
    recoveryHints: {
      ...(absentRestorePaths.length ? { absentRestorePaths: [...new Set(absentRestorePaths)] } : {}),
      ...(danglingLinkPaths.length ? { danglingLinkPaths: [...new Set(danglingLinkPaths)] } : {}),
    },
  };
}

/**
 * Read-only fail-closed gate for install, update, and candidate reconciliation
 * before any host or config write. Each recorded host in `scope` passes only
 * when the ledger has `codegraph_retired.<host>` AND holds no intact (or
 * uninspectable) rh-recorded CodeGraph record for that host.
 */
export function assertCodegraphRetirementGate(
  env: NodeJS.ProcessEnv,
  scope: CodegraphRetirementGateScope = 'both',
  options: { readonly profile?: InstallProfile } = {},
): void {
  const scopeHosts = retirementScopeHosts(scope);
  assertNoUnmigratedProtocol3CodegraphManifest(env);
  assertNoActiveLegacyCodegraphReceipts(env, scopeHosts);
  const ledgerPaths = hostConfigPaths(env);
  const ledger = readProjectedLedger(ledgerPaths, isLegacyIdentityExcluded);
  const hasInstallState = readRawInstallState(env) !== undefined;
  for (const [key, record] of Object.entries(ledger.paths)) {
    if (record.owner === 'architecture' && isRetiredPre040CodegraphBinaryPath(key, env)) {
      throw codegraphRetirementGateError(scopeHosts, `unmigrated CodeGraph path record (${key})`, ledgerPaths.ledger, hasInstallState);
    }
  }
  const { issues, recoveryHints } = inspectHostCodegraphRetirement(env, ledgerPaths, ledger, scopeHosts, {
    allowMissingMarker: options.profile === 'cloud',
  });
  if (issues.length === 0) return;
  const failingHosts = [...new Set(issues.map((issue) => issue.host))];
  const detail = issues.map((issue) => issue.detail).join('; ');
  throw codegraphRetirementGateError(failingHosts, detail, ledgerPaths.ledger, hasInstallState, recoveryHints);
}

/**
 * Record `codegraph_retired.<host>` for fresh hosts inside an active host
 * transaction. Only call after `assertCodegraphRetirementGate` passed before
 * any write: any host in `hosts` that now holds ledger records and carries no
 * existing marker is guaranteed to be a fresh host that had no prior ownership
 * before this run.
 */
export function recordFreshHostCodegraphMarkers(
  env: NodeJS.ProcessEnv,
  hosts: readonly CodegraphRetirementHost[],
): void {
  const paths = hostConfigPaths(env);
  const ledger = readLedger(paths);
  const gate = openHostConfigGate({ env });
  for (const host of hosts) {
    if (ledger.codegraph_retired?.[host] !== undefined) continue;
    if (!recordedCodegraphRetirementHosts(env, paths, ledger, [host], { includeLegacy: false }).includes(host)) continue;
    gate.recordCodegraphRetired(host, PACKAGE_VERSION);
  }
}

/** The fleet files that the user keeps, by path; null without a receipt. A malformed receipt stops: rh must not overwrite those files. */
function readFleetReceipt(env: NodeJS.ProcessEnv): ReadonlyMap<string, string> | null {
  const path = fleetReceiptPath(env);
  if (!existsSync(path)) return null;
  const allowed = new Set([...agentFleetTargetPaths(env), ...retiredAgentFleetTargets(env).map(({ path }) => path)]);
  const malformed = () => new InstallStateError('install_state_invalid', path, `the agent fleet receipt is malformed; fix or remove it, then run rh update: ${path}`);
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, 'utf-8')); } catch { throw malformed(); }
  if (!isRecord(parsed) || parsed.protocol !== 1 || parsed.authority !== 'user-managed-agent-fleet' || !Array.isArray(parsed.files)) throw malformed();
  const hashes = new Map<string, string>();
  for (const entry of parsed.files) {
    if (!isRecord(entry) || typeof entry.path !== 'string' || !allowed.has(entry.path) || typeof entry.sha256 !== 'string'
      || !/^sha256:[a-f0-9]{64}$/.test(entry.sha256) || hashes.has(entry.path)) throw malformed();
    hashes.set(entry.path, entry.sha256);
  }
  return hashes;
}

/** Retired records need identity measured at the original write, never adopted from live bytes during migration. */
function isLegacyIdentityExcluded(key: string, record: PathRecord): boolean {
  return isHistoricalRetiredAgentRecord(key, record) || isHistoricalRetiredWazaRuleRecord(key, record);
}

/** One manifest surface as a path record, or as a Pi package source; null for a section record or a marker that never proved currency. */
function convertSurface(env: NodeJS.ProcessEnv, surface: Record<string, unknown>, statePath: string):
  { readonly key: string; readonly record: PathRecord } | { readonly pi: string } | null {
  const path = surface.path as string;
  if (surface.type === 'pi-package') return { pi: path };
  const marker = surface.managed_marker;
  let committed: PathRecord['committed'];
  if (surface.type === 'symlink') committed = { type: 'symlink', target: surface.symlink_target as string };
  else if (surface.type === 'managed-file') {
    // The #2847 and #2848 migrations own the section records of the host files; no other marker made a file current.
    if (marker !== 'transaction-created-file') return null;
    committed = { type: 'file', sha256: surface.content_hash as string };
  } else if (marker === 'herdr-skill-marker') committed = { type: 'directory', proof: 'herdr-skill-marker' };
  else committed = { type: 'directory', sha256: surface.content_hash as string };
  const host = pathRecordHost(env, path);
  if (host === null) throw invalidOwnership(statePath);
  const key = pathRecordKey(env, path);
  const record: PathRecord = { owner: surface.owner as string, host, kind: 'created', baseline: { state: 'unknown' }, committed };
  // Retired records need identity measured at the original write. The manifest records only bytes.
  const identity = isLegacyIdentityExcluded(key, record) || 'proof' in committed ? null : adoptedIdentity(key, record);
  return { key, record: identity === null ? record : { ...record, identity } };
}

function checkedManifest(env: NodeJS.ProcessEnv, snapshot: Protocol3Snapshot, statePath: string): Record<string, unknown>[] {
  const plugins = enabledPlugins(snapshot.fields);
  if (!snapshot.manifest.every((surface) => isLegacyOwnershipSurface(surface, env, plugins))) throw invalidOwnership(statePath);
  return snapshot.manifest as Record<string, unknown>[];
}

/** A Pi claim of an older state must name the Bun global package root with the pi plugin of the same snapshot enabled; any other claim stops the move. */
function checkedPiSources(env: NodeJS.ProcessEnv, snapshot: RecordedInstallSnapshot, sources: readonly string[], statePath: string): readonly string[] {
  if (sources.some((source) => !validPiPackage(source, env, enabledPlugins(snapshot)))) throw invalidOwnership(statePath);
  return sources;
}

/**
 * Run the move once. While the state is protocol 3 its manifest is the only
 * authority for `created` records, so they are replaced, not merged: a released
 * parent's rollback restores the state but not the ledger, and the next run
 * then rebuilds the records from the restored manifest. `user_managed` records
 * stay. Order: ledger, receipt removal, protocol 4 state; a stop between them
 * leaves a state that the next run migrates again.
 */
export function migrateInstallState(env: NodeJS.ProcessEnv, parentTransaction?: string, profile?: InstallProfile): void {
  assertNoUnmigratedProtocol3CodegraphManifest(env);
  // The ledger gains its `paths` map before any gate or path-record write reads it; each repository ledger moves with it.
  migrateLedgerSchema(hostConfigPaths(env), isLegacyIdentityExcluded);
  recoverRetiredAgentFleet(env, parentTransaction);
  recoverRetiredWazaRules(env, parentTransaction);
  for (const ledger of repositoryLedgers(env)) migrateLedgerSchema(ledger);
  if (parseProtocol3InstallState(readRawInstallState(env), installProfileStatePath(env)) !== null) {
    // The section records of the host files leave with the manifest, so their migrations read it first.
    migrateCodexConfigRecords(env);
    migrateJsonConfigRecords(env, profile === 'cloud' ? [join(requireHome(env), '.claude.json')] : undefined);
  }
  const plan = planInstallStateMigration(env);
  if (plan === null) return;
  writePathRecords(env, plan.records);
  for (const source of plan.piPackages) adoptPiPackage(source, env);
  if (plan.receipt) rmSync(fleetReceiptPath(env), { force: true });
  if (plan.state) writeState(plan.state, env);
}

/** What the move writes: the path records, the Pi package entries to record, whether the receipt goes, and the protocol 5 state; null when nothing moves. It writes nothing, so a dry run uses it too. */
export interface InstallStateMigrationPlan {
  readonly records: PathRecords;
  /** The claimed Pi package sources whose entry is in the Pi settings now: only these get a record. */
  readonly piPackages: readonly string[];
  readonly receipt: boolean;
  readonly state: InstallState | null;
}

export function planInstallStateMigration(env: NodeJS.ProcessEnv): InstallStateMigrationPlan | null {
  assertNoUnmigratedProtocol3CodegraphManifest(env);
  const statePath = installProfileStatePath(env);
  const raw = readRawInstallState(env);
  const legacy = parseProtocol3InstallState(raw, statePath);
  const protocol4 = parseProtocol4InstallState(raw, statePath);
  const receipt = readFleetReceipt(env);
  if (legacy === null && protocol4 === null && receipt === null) return null;
  const isRetired = retiredAgentRecordCheck(env);
  const isRetiredWazaRule = retiredWazaRuleRecordCheck(env);
  const records: Record<string, PathRecord> = Object.fromEntries(Object.entries(partitionPathRecords(env, projectedLedgerPaths(hostConfigPaths(env), isLegacyIdentityExcluded)).records)
    .filter(([key, record]) => legacy === null || record.kind === 'user_managed' || (record.kind === 'replaced' && (isRetired(key, record) || isRetiredWazaRule(key, record)))));
  const pi: string[] = [];
  if (legacy) {
    for (const surface of checkedManifest(env, legacy.current, statePath)) {
      const converted = convertSurface(env, surface, statePath);
      if (converted === null) continue;
      if ('pi' in converted) { pi.push(converted.pi); continue; }
      const existing = records[converted.key];
      if (existing && (existing.kind !== 'created' || pathRecordIsCurrent(converted.key, existing))) continue;
      records[converted.key] = converted.record;
    }
  }
  for (const [path, sha256] of receipt ?? []) {
    const host = pathRecordHost(env, path);
    if (host === null) throw invalidOwnership(statePath);
    const key = pathRecordKey(env, path);
    const existing = records[key];
    if (existing?.kind === 'replaced' && isRetired(key, existing)) {
      // Honor the user's claim without discarding the ledger's only reference to their earlier file.
      const { identity: _identity, ...unproved } = existing;
      records[key] = unproved;
    } else {
      records[key] = { owner: 'core', host, kind: 'user_managed', baseline: { state: 'unknown' }, committed: { type: 'file', sha256 } };
    }
  }
  // Only the current snapshot claims an active entry: a previous snapshot is the state before a switch, and Pi may have been switched off since.
  // The previous snapshot is still checked, so an invalid one stops the move.
  if (legacy?.previous) checkedManifest(env, legacy.previous, statePath);
  if (protocol4?.previous) checkedPiSources(env, protocol4.previous.fields, protocol4.previous.pi_packages, statePath);
  if (protocol4) pi.push(...checkedPiSources(env, protocol4.current.fields, protocol4.current.pi_packages, statePath));
  const older = legacy ?? protocol4;
  return {
    records,
    piPackages: [...new Set(pi)].filter((source) => piPackageEntryPresent(source, env)),
    receipt: receipt !== null,
    state: older && { ...older.current.fields, previous: older.previous?.fields ?? null },
  };
}
