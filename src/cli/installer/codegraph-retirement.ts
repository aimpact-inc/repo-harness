import { lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { jsonFragment } from '../../core/host-config/json-fragment';
import { tomlFragment } from '../../core/host-config/toml-fragment';
import { CODEGRAPH_RETIREMENT_HOSTS, type CodegraphRetirementHost, type FragmentRecord, type HostConfigLedger } from '../../core/host-config/types';
import {
  antigravityGlobalRulesHostPath,
  antigravityHostPath,
  antigravityMcpConfigHostPath,
  antigravityMcpConfigPath,
  checkAntigravityPath,
  decode,
  openHostConfigGate,
} from '../../effects/host-config/gate';
import { hostConfigPaths, observeFile, readLedger, resolveHostPath, type HostConfigPaths } from '../../effects/host-config/store';
import { version as PACKAGE_VERSION } from '../../../package.json';
import { assertDirectUpgrade } from './host-state';
import { isPathInside } from '../../effects/path-containment';
import { codegraphRetirementGateError, type CodegraphRecoveryHints } from './configuration-ownership';
import { readRawInstallState, type InstallProfile } from '../../effects/host-config/install-state';
import { requireHome } from '../../effects/repo-harness-home';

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

/**
 * Hosts covered by this install from the host-config ledger and its path
 * records, intersected with `scope`. Never probes unrecorded host files on
 * disk to guess whether a host is installed.
 */
export function recordedCodegraphRetirementHosts(
  env: NodeJS.ProcessEnv,
  paths: HostConfigPaths,
  ledger: HostConfigLedger,
  scope: CodegraphRetirementGateScope,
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
  const hasPathHost = (host: CodegraphRetirementHost) => Object.values(ledger.paths).some((record) => record.host === host);
  const hasAnyFile = (candidates: readonly string[]) => candidates.some((file) => recordedFiles.has(file));
  const hasFileUnder = (root: string | null) => root !== null && [...recordedFiles].some((file) => isPathInside(root, file));
  return allowed.filter((host) => {
    if (hasPathHost(host) || fragmentHosts.has(host)) return true;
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
  assertDirectUpgrade(env);
  const ledgerPaths = hostConfigPaths(env);
  const ledger = readLedger(ledgerPaths);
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
    if (!recordedCodegraphRetirementHosts(env, paths, ledger, [host]).includes(host)) continue;
    gate.recordCodegraphRetired(host, PACKAGE_VERSION);
  }
}

/** The hosts in `hosts` that rh owns nothing on: no ledger record and no marker. Read before the first write of a run. */
export function freshCodegraphHosts(env: NodeJS.ProcessEnv, hosts: readonly CodegraphRetirementHost[]): CodegraphRetirementHost[] {
  const paths = hostConfigPaths(env);
  const ledger = readLedger(paths);
  const recorded = new Set(recordedCodegraphRetirementHosts(env, paths, ledger, hosts));
  return hosts.filter((host) => !recorded.has(host) && ledger.codegraph_retired?.[host] === undefined);
}

/**
 * Record the markers of the `freshCodegraphHosts` that the runtime setup writes, inside its transaction and before its
 * first ledger record. A failed run restores the ledger; a killed run keeps its records with their markers, so the gate
 * lets the next run finish. The setup writes Antigravity only on a recorded host, so that host is never fresh here.
 */
export function recordMarkersBeforeSetup(env: NodeJS.ProcessEnv, freshHosts: readonly CodegraphRetirementHost[]): void {
  const gate = openHostConfigGate({ env });
  for (const host of freshHosts) if (host !== 'antigravity') gate.recordCodegraphRetired(host, PACKAGE_VERSION);
}
