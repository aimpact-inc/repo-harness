import { randomUUID } from 'crypto';
import { chmodSync, closeSync, constants, cpSync, fstatSync, openSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync } from 'fs';
import { requireHome } from '../../effects/repo-harness-home';
import { dirname, join, resolve } from 'path';
import { PACKAGE_ROOT } from '../installer/package-root';
import {
  formatLegacyLeftoverSummary,
  isLegacyPathSafe,
  hashUpgradeSource,
  legacyPathSnapshot,
  planLegacyLeftovers,
  rootContextRemovals,
  type LeftoverItem,
} from '../../effects/upgrade/legacy-inventory';
import {
  applyUpgradeDecisions,
  decisionSnapshot,
  isRepoRelativeDecisionPath,
  mergeUpgradeDecisions,
  readUpgradeDecisions,
  repoRelativeDecisionPath,
  upgradeDecisionRejection,
  UPGRADE_DECISIONS_PATH,
  type DecidedUpgradePlan,
  type UpgradeDecision,
  type UpgradeDecisionKind,
} from '../../effects/upgrade/operator-decisions';
import {
  formatLegacyWorktreeOutcome,
  runLegacyWorktreeCleanup,
  type LegacyWorktreeCandidate,
  type LegacyWorktreeOutcome,
} from '../../effects/upgrade/legacy-worktree-cleanup';
import { ensureCheckoutBackupDirectory, FS_TRANSACTION_BACKUP_ROOT } from '../../effects/checkout-filesystem';
import { isRepoHarnessSourceCheckout } from '../../effects/source-checkout';
import { planProjectIgnore } from '../../effects/adoption/standard-plan';
import type { AdoptionPlan } from '../../core/adoption/operations';
import { summarizeOperations } from '../../core/adoption/summary';
import { applyAdoptionPlan, withTargetLock } from '../../effects/fs-transaction';
import {
  beginLegacyCleanupBackup,
  beginInstallHostTransaction,
  commitInstallHostTransaction,
  rollbackInstallHostTransaction,
  ownerForInstallPath,
  rollbackLegacyCleanupBackup,
  refreshInstallStateVersions,
  type InstallHostTransaction,
} from '../installer/install-profile';
import { assertDirectUpgrade } from '../installer/host-state';
import { coverMovedIgnoreRules } from '../installer/repository-excludes';
import { ownedPath, pathRecordIsCurrent, pathRecordKey, readPathRecords } from '../../effects/host-config/path-records';
import { stageInstalledSkillCopy } from '../installer/skill-sync';
import { selectCodexContext } from '../../effects/host-config/gate/host-paths';
import { decode, openHostConfigGate, piGlobalRulesHostPath, piRulesPrecedenceConflict, resolveUserConfigFile, sameApartFromIdentity } from '../../effects/host-config/gate';
import { hostConfigPaths, observeFile, readLedger, readVault, removeTarget, replaceTarget, resolveHostPath, vaultPath } from '../../effects/host-config/store';
import type { OwnedPathLookup } from '../../effects/upgrade/legacy-inventory';
import { HostConfigError } from '../../core/host-config/types';
import { installProfileStatePath, readRecordedInstallState } from '../../effects/host-config/install-state';
import { globalRuntimeScope, withRuntimeTransactionLock, type RuntimeTransactionContext } from '../../effects/locking/runtime-transaction-lock';
import { atomicWriteFileSync, formatJson } from '../installer/shared';
import { redactProcessOutput } from '../../effects/process-runner';
import { gitExecFileSync, withoutRepositorySelectingGitEnv } from '../../effects/git/runner';
import { HOST_RULES_SELECTORS, markedBlockLayout } from '../../core/host-config/marked-block';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { recordBlockRecovery } from '../../effects/host-config/block-recovery';
import { repositoryConfigPaths, repositoryTargetRefusal, resolveHostConfigRepository } from '../../effects/host-config/repository';
import { withoutReleasedRootRules } from '../../effects/upgrade/released-values';
import { recordedCodegraphRetirementHosts } from '../installer/codegraph-retirement';
import { globalContextPath, globalRuntimeContextHosts, type GlobalContextHost } from '../installer/global-context';
import { observeEntryIdentity } from '../../effects/host-config/whole-path';

/** The audit file is rewritten whole on each cleanup, so it keeps the newest records only. */
export const UPGRADE_AUDIT_MAX_RECORDS = 100;

export interface UpgradeOptions {
  /** Selects the repository. */
  readonly cwd?: string;
  /** The caller's checkout; legacy worktree cleanup never removes it. Defaults to the process cwd. */
  readonly callerCwd?: string;
  readonly home?: string;
  readonly packageRoot?: string;
  readonly scope?: 'project' | 'global' | 'all';
  readonly apply?: boolean;
  /** False skips the legacy sibling worktree check and removal. Default true. */
  readonly legacyWorktreeCleanup?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export interface UpgradeDependencies {
  /** Runs after backup and before the final ownership check. */
  readonly beforeRemove?: (item: LeftoverItem) => void;
  /** Runs after the real copy, before staging and source fences. */
  readonly afterStage?: (item: LeftoverItem, staging: string) => void;
  /** Runs before each legacy worktree removal. */
  readonly beforeLegacyWorktreeRemove?: (candidate: LegacyWorktreeCandidate) => void;
}

export interface UpgradeResult {
  readonly ignoreNotice?: string;
  readonly status?: 'partial';
  readonly next?: string;
  readonly items: readonly LeftoverItem[];
  readonly apply: boolean;
  readonly exitCode: 0 | 1;
  readonly removedPaths: readonly string[];
  readonly refreshedPaths: readonly string[];
  readonly keptPaths: readonly string[];
  /** Project report items that a current operator keep decision covers. They do not count as leftovers. */
  readonly operatorKept: readonly LeftoverItem[];
  readonly transactionId?: string;
  readonly backupPath?: string;
  readonly legacyWorktrees?: LegacyWorktreeOutcome;
  readonly error?: string;
}

type PlannerOptions = Parameters<typeof planLegacyLeftovers>[0];

/**
 * The ledger's path records classify leftovers; without an install state there is no install to own them.
 * A path inside `~/.repo-harness` has no record key, so no record owns it.
 */
export function installOwnershipReader(env: NodeJS.ProcessEnv): () => OwnedPathLookup {
  return () => {
    assertDirectUpgrade(env);
    const records = readPathRecords(env);
    return (path) => {
      try { return ownedPath(env, path, records); } catch (error) {
        if (error instanceof HostConfigError && error.code === 'host_config_invalid_path') return null;
        throw error;
      }
    };
  };
}

function removable(item: LeftoverItem): boolean {
  return item.action !== 'report' && (item.ownership === 'owned-clean' || item.operatorDecision?.status === 'applied');
}

function itemKey(item: LeftoverItem): string {
  return JSON.stringify([item.location, item.surface, item.path]);
}

function supportedItems(items: readonly LeftoverItem[]): LeftoverItem[] {
  return items.map((item) => item.location === 'project' && removable(item)
    && legacyPathSnapshot(item.path)?.kind !== 'file'
    ? { ...item, action: 'report', reason: 'Project rollback supports regular files only.' }
    : item);
}

export function planUpgrade(options: PlannerOptions, decisions: readonly UpgradeDecision[]): DecidedUpgradePlan {
  const owned = options.installOwnership();
  const items = planLegacyLeftovers(options).items.map(item => {
    if (item.location !== 'global' || item.action !== 'refresh') return item;
    const record = owned(item.path);
    if (!record) return { ...item, action: 'report' as const, reason: 'No ledger record. Run rh update first. If the path stays unrecorded, move it to a backup directory before running rh install.' };
    return record.kind !== 'user_managed' && pathRecordIsCurrent(item.path, record, 'refresh') ? item
      : { ...item, action: 'report' as const, reason: 'The skill changed since rh recorded it. Preserve this path or move it to a backup directory before running rh update.' };
  });
  return applyUpgradeDecisions(supportedItems(items), decisions, options.cwd);
}

function unchanged(item: LeftoverItem, options: PlannerOptions): boolean {
  const root = item.location === 'global' ? options.home : options.cwd;
  if (!isLegacyPathSafe(root, item.path)) return false;
  const current = legacyPathSnapshot(item.path);
  if (!current) return false;
  if (item.expectedSymlinkTarget !== undefined) return current.symlinkTarget === item.expectedSymlinkTarget;
  return item.expectedContentHash !== undefined && current.contentHash === item.expectedContentHash;
}

function backupMatches(item: LeftoverItem, backup: InstallHostTransaction | undefined): boolean {
  const path = backup?.snapshots.find((snapshot) => snapshot.path === item.path)?.backup_path;
  if (!path) return false;
  const snapshot = legacyPathSnapshot(path);
  return item.expectedSymlinkTarget !== undefined
    ? snapshot?.symlinkTarget === item.expectedSymlinkTarget
    : item.expectedContentHash !== undefined && snapshot?.contentHash === item.expectedContentHash;
}

function sourceUnchanged(item: LeftoverItem, options: PlannerOptions): boolean {
  return item.sourcePath !== undefined && item.expectedSourceHash !== undefined
    && (resolve(item.sourcePath) === resolve(options.packageRoot)
      || isLegacyPathSafe(options.packageRoot, item.sourcePath, false))
    && hashUpgradeSource(item.sourcePath, options.packageRoot, item.sourceSurface) === item.expectedSourceHash;
}

/**
 * An owned link stays a link and points at the current source. The install
 * receipt then keeps its symlink type. Other targets become verified copies.
 */
function refreshedTargetMatches(item: LeftoverItem, path: string): boolean {
  const snapshot = legacyPathSnapshot(path);
  return item.expectedSymlinkTarget !== undefined
    ? snapshot?.symlinkTarget === item.sourcePath
    : snapshot?.contentHash === item.expectedSourceHash;
}

function refreshDirectory(
  item: LeftoverItem, options: PlannerOptions, env: NodeJS.ProcessEnv,
  onMutation: () => void, dependencies: UpgradeDependencies, transaction: string,
): boolean {
  const stagingRoot = mkdtempSync(join(transaction, 'upgrade-'));
  const staging = join(stagingRoot, 'replacement');
  try {
    if (!sourceUnchanged(item, options)) return false;
    if (item.expectedSymlinkTarget !== undefined) {
      symlinkSync(item.sourcePath!, staging, process.platform === 'win32' ? 'junction' : 'dir');
    } else {
      const contract = JSON.parse(readFileSync(join(options.packageRoot, 'assets', 'workflow-contract.v1.json'), 'utf8'));
      renameSync(stageInstalledSkillCopy(item.sourcePath!, item.sourceSurface!, transaction, contract), staging);
    }
    dependencies.afterStage?.(item, staging);
    if (!refreshedTargetMatches(item, staging)
      || !sourceUnchanged(item, options) || !unchanged(item, options)
      || !planLegacyLeftovers(options).items.some(current => itemKey(current) === itemKey(item)
        && current.action === 'refresh' && removable(current))) return false;
    const record = options.installOwnership()(item.path);
    if (!record || !pathRecordIsCurrent(item.path, record, 'refresh')) return false;
    const owner = ownerForInstallPath(item.path, env);
    if (owner === null) throw new Error('no owner for refresh: ' + item.path);
    onMutation();
    openHostConfigGate({ env }).writePaths([{ path: item.path, owner,
      entry: item.expectedSymlinkTarget !== undefined ? { type: 'symlink', target: item.sourcePath! } : { type: 'directory', source: staging } }], { transaction });
    return true;
  } finally { rmSync(stagingRoot, { recursive: true, force: true }); }
}

function withProjectLocks<T>(paths: readonly string[], run: () => T): T {
  const [first, ...rest] = paths;
  return first === undefined ? run() : withTargetLock(first, () => withProjectLocks(rest, run));
}

/**
 * The in-run copies of the project files that the cleanup removes or
 * refreshes, in a guarded directory of the checkout. The run's rollback reads
 * them; the run deletes them at its end, and keeps them only after a failure
 * (#2903). Each file holds proved rh bytes (the legacy inventory).
 */
function backupProject(cwd: string, paths: readonly string[], id: string): InstallHostTransaction | undefined {
  if (paths.length === 0) return undefined;
  const backupRoot = join(cwd, FS_TRANSACTION_BACKUP_ROOT, `upgrade-${id}`);
  if (!isLegacyPathSafe(cwd, backupRoot, false)) throw new Error(`unsafe project backup path: ${backupRoot}`);
  ensureCheckoutBackupDirectory(cwd, `${FS_TRANSACTION_BACKUP_ROOT}/upgrade-${id}`);
  const snapshots = paths.map((path, index) => {
    if (!isLegacyPathSafe(cwd, path, false) || legacyPathSnapshot(path)?.kind !== 'file') {
      throw new Error(`unsafe project cleanup target: ${path}`);
    }
    const backupPath = join(backupRoot, String(index));
    cpSync(path, backupPath, { force: false, errorOnExist: true });
    return { path, existed: true, backup_path: backupPath };
  });
  return { protocol: 1, backup_root: backupRoot, snapshots };
}

/** Check the requested Codex directory before resolving a link could move the precedence check elsewhere. */
function readCodexContext(home: string, path: string): string | null {
  if (!isLegacyPathSafe(home, path, false)) throw new Error(`unsafe Codex context path: ${path}`);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile() || entry.nlink !== 1) throw new Error(`unsafe Codex context file: ${path}`);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== entry.dev || opened.ino !== entry.ino) throw new Error(`Codex context changed: ${path}`);
    return decode(readFileSync(fd), path);
  } finally { closeSync(fd); }
}

/** Registered refresh writes init files first. Check its actual checkout before that write too. */
export function requireRootRuleHosts(root: string, env: NodeJS.ProcessEnv, items = rootContextRemovals(root)): boolean {
  if (!items.some(item => item.proof === 'released-root' && item.action !== 'report')) return false;
  const missing: string[] = [];
  try {
    const state = readRecordedInstallState(env);
    if (!state) throw new Error('no recorded installation');
    const paths = hostConfigPaths(env);
    const ledger = readLedger(paths);
    const pi = state.plugins.some(plugin => plugin.id === 'pi') || Boolean(ledger.files[piGlobalRulesHostPath(env, paths)]);
    const hosts = new Set<GlobalContextHost>(globalRuntimeContextHosts(state.profile === 'cloud' ? 'claude' : 'both', pi));
    for (const host of recordedCodegraphRetirementHosts(env, paths, ledger, 'both')) hosts.add(host);
    const home = requireHome(env);
    for (const host of hosts) {
      const requested = globalContextPath(home, host);
      const file = resolveUserConfigFile(env, requested, paths);
      const text = decode(observeFile(file).bytes, file);
      // The installer writes AGENTS.md through a user's link. An override link stays refused.
      const selected = host === 'codex'
        ? selectCodexContext(dirname(requested), path => path === requested ? text : readCodexContext(home, path)) : null;
      if (selected && selected.path !== requested) {
        missing.push(`codex (${selected.path} takes precedence over ${requested})`);
        continue;
      }
      if ((host === 'pi' && piRulesPrecedenceConflict(file)) ||
        HOST_RULES_SELECTORS.some(selector => markedBlockLayout(text, selector).kind !== 'balanced')) missing.push(host);
    }
  } catch (error) {
    missing.push((error as Error).message);
  }
  if (missing.length) throw new Error(`global_rules_missing: ${missing.join(', ')}. Check both blocks and run rh update --report-language <follow|zh-CN|en>.`);
  return true;
}

interface RootRecovery {
  readonly copy: string;
  readonly identity: string;
  readonly apply: () => void;
  readonly restore: () => void;
}

/** Keep whole user documents out of the checkout's temporary cleanup snapshots. */
function backUpRootContext(root: string, env: NodeJS.ProcessEnv, item: LeftoverItem): RootRecovery {
  const repository = resolveHostConfigRepository(root);
  const paths = repositoryConfigPaths(env, repository);
  const path = resolveHostPath(paths, item.path);
  const checkBoundary = () => {
    if (path !== item.path || repositoryTargetRefusal(repository.worktree, path) || !isLegacyPathSafe(paths.harness, paths.vault, false)) {
      throw new Error(`unsafe root context or vault path: ${item.path}`);
    }
  };
  checkBoundary();
  const { bytes } = observeFile(path);
  if (!bytes || sha256Prefixed(bytes) !== item.expectedContentHash) throw new Error(`root context changed: ${path}`);
  const hash = item.expectedContentHash;
  const identity = observeEntryIdentity(path);
  if (!identity) throw new Error(`missing root context: ${path}`);
  const mode = lstatSync(path).mode & 0o777;
  const remaining = withoutReleasedRootRules(bytes);
  if (remaining === undefined) throw new Error(`root context has no released rules: ${path}`);
  recordBlockRecovery(paths, path, bytes);
  const expected = { existed: true, sha256: hash } as const;
  return {
    copy: vaultPath(paths, hash),
    identity,
    apply() {
      checkBoundary();
      readVault(paths, hash);
      if (remaining === null) removeTarget(path, expected);
      else replaceTarget(path, Buffer.from(remaining), expected);
    },
    restore() {
      checkBoundary();
      const after = remaining === null ? { existed: false } as const : { existed: true, sha256: sha256Prefixed(remaining) } as const;
      replaceTarget(path, readVault(paths, hash), after, undefined, staged => chmodSync(staged, mode));
    },
  };
}

function applyLocked(
  options: PlannerOptions,
  env: NodeJS.ProcessEnv,
  dependencies: UpgradeDependencies,
  assertHostLock: () => void,
  lockedProjectPaths: ReadonlySet<string>,
  runtimeLock: RuntimeTransactionContext,
  decisions: readonly UpgradeDecision[],
): UpgradeResult {
  const planned = planUpgrade(options, decisions);
  const operatorKept = planned.operatorKept;
  const items = planned.items.map((item): LeftoverItem => (
    item.location === 'project' && removable(item) && !lockedProjectPaths.has(item.path)
      ? { ...item, action: 'report', reason: 'Target appeared after project locks were taken.' }
      : item
  ));
  const candidates = items.filter(removable);
  requireRootRuleHosts(options.cwd, env, candidates);
  const removedPaths: string[] = [];
  const refreshedPaths: string[] = [];
  const keptPaths = [...new Set(items.filter((item) => !removable(item)).map((item) => item.path))];
  if (candidates.length === 0) return { items, apply: true, exitCode: 0, removedPaths, refreshedPaths, keptPaths, operatorKept };
  const transactionId = randomUUID();
  const globalPaths = [...new Set(candidates.filter((item) => item.location === 'global').map((item) => item.path))];
  const projectPaths = [...new Set(candidates.filter((item) => item.location === 'project').map((item) => item.path))];
  const gateRefreshPaths = new Set(candidates.filter(item => item.location === 'global' && item.action === 'refresh').map(item => item.path));
  const earlierRecords = options.installOwnership();
  const statePath = installProfileStatePath(env);
  // The gate writes path records during each refresh.
  const ledgerPath = hostConfigPaths(env).ledger;
  const stateBefore = legacyPathSnapshot(statePath)?.contentHash ?? null;
  let hostBackup: InstallHostTransaction | undefined;
  let gateTransaction: InstallHostTransaction | undefined;
  let projectBackup: InstallHostTransaction | undefined;
  const roots = new Map<string, RootRecovery>();
  const mutatedPaths = new Set<string>();
  const rolledBackPaths: string[] = [];
  const auditPath = join(options.home, '.repo-harness', 'upgrade-cleanup.log.jsonl');
  let error: string | undefined;
  const audit = () => {
    if (!isLegacyPathSafe(options.home, auditPath, false)) throw new Error(`unsafe audit path: ${auditPath}`);
    // The host transaction lock also serializes project-only cleanup audits.
    const prior = legacyPathSnapshot(auditPath) ? readFileSync(auditPath, 'utf-8').split('\n').filter(Boolean) : [];
    const record = { transaction_id: transactionId, removed_paths: removedPaths, refreshed_paths: refreshedPaths, kept_paths: keptPaths,
      attempted_paths: [...mutatedPaths], rolled_back_paths: rolledBackPaths,
      backup_path: hostBackup?.backup_root ?? (error ? projectBackup?.backup_root : undefined), ...(error ? { error } : {}) };
    const kept = [...prior, JSON.stringify(record)].slice(-UPGRADE_AUDIT_MAX_RECORDS);
    atomicWriteFileSync(auditPath, `${kept.join('\n')}\n`, { mode: 0o600 });
  };
  try {
    assertHostLock();
    for (const item of candidates) {
      const root = item.location === 'global' ? options.home : options.cwd;
      if (!isLegacyPathSafe(root, item.path)) throw new Error(`unsafe cleanup target: ${item.path}`);
    }
    if (!isLegacyPathSafe(options.home, auditPath, false)) throw new Error(`unsafe audit path: ${auditPath}`);
    const hostPaths = globalPaths.filter(path => !gateRefreshPaths.has(path));
    if (gateRefreshPaths.size) gateTransaction = beginInstallHostTransaction([statePath, ledgerPath], env, { runtimeLock });
    if (hostPaths.length > 0) hostBackup = beginLegacyCleanupBackup(hostPaths, env, runtimeLock);
    for (const item of candidates) {
      if (item.proof === 'released-root') roots.set(item.path, backUpRootContext(options.cwd, env, item));
    }
    projectBackup = backupProject(options.cwd, projectPaths.filter(path => !roots.has(path)), transactionId);
    for (const path of [...globalPaths, ...projectPaths]) {
      const targetItems = candidates.filter((item) => item.path === path);
      for (const item of targetItems) dependencies.beforeRemove?.(item);
      assertHostLock();
      const recovery = roots.get(path);
      const fresh = planUpgrade(recovery ? options : { ...options, skipRootContext: true }, decisions).items;
      const eligible = targetItems.filter((item) => unchanged(item, options)
        && (recovery ? observeEntryIdentity(path) === recovery.identity
          : gateRefreshPaths.has(path) || backupMatches(item, item.location === 'global' ? hostBackup : projectBackup))
        && fresh.some((current) => itemKey(current) === itemKey(item) && current.action === item.action && removable(current)));
      if (eligible.length !== targetItems.length) {
        if (!keptPaths.includes(path)) keptPaths.push(path);
        for (const item of targetItems) {
          const index = items.indexOf(item);
          items[index] = { ...item, action: 'report', reason: 'Target changed after backup.' };
        }
        continue;
      }
      if (recovery) {
        const item = targetItems[0]!;
        requireRootRuleHosts(options.cwd, env, targetItems);
        recovery.apply();
        mutatedPaths.add(path);
        items[items.indexOf(item)] = { ...item, reason: `${item.reason} Vault copy: ${recovery.copy}` };
        (item.action === 'remove' ? removedPaths : refreshedPaths).push(path);
        continue;
      }
      const root = targetItems[0]!.location === 'global' ? options.home : options.cwd;
      if (!isLegacyPathSafe(root, path)) throw new Error(`unsafe cleanup target: ${path}`);
      let nextContent: string | undefined;
      const refreshing = targetItems[0]!.action === 'refresh';
      let directoryRefresh = false;
      if (refreshing) {
        if (!sourceUnchanged(targetItems[0]!, options)) {
          keptPaths.push(path);
          for (const item of targetItems) items[items.indexOf(item)] = { ...item, action: 'report', reason: 'Refresh source changed or is unsafe.' };
          continue;
        }
        directoryRefresh = lstatSync(targetItems[0]!.sourcePath!).isDirectory();
        if (!directoryRefresh) nextContent = readFileSync(targetItems[0]!.sourcePath!, 'utf-8');
      }
      // Check the full target snapshot immediately before the destructive write.
      if (!targetItems.every((item) => unchanged(item, options))
        || (refreshing && !sourceUnchanged(targetItems[0]!, options))) {
        if (!keptPaths.includes(path)) keptPaths.push(path);
        for (const item of targetItems) {
          items[items.indexOf(item)] = { ...item, action: 'report', reason: 'Target changed before mutation.' };
        }
        continue;
      }
      if (directoryRefresh) {
        if (!targetItems[0]!.sourceSurface
          || !refreshDirectory(targetItems[0]!, options, env, () => { mutatedPaths.add(path); mutatedPaths.add(ledgerPath); }, dependencies, gateTransaction!.backup_root)) {
          keptPaths.push(path);
          for (const item of targetItems) items[items.indexOf(item)] = { ...item, action: 'report', reason: 'Source or target changed during staging.' };
          continue;
        }
      } else {
        mutatedPaths.add(path);
        if (nextContent === undefined) rmSync(path, { recursive: true });
        else atomicWriteFileSync(path, nextContent, { mode: lstatSync(path).mode & 0o777 });
      }
      if (refreshing) refreshedPaths.push(path);
      else removedPaths.push(path);
    }
    if ([...gateRefreshPaths].some(path => refreshedPaths.includes(path))) {
      if ((legacyPathSnapshot(statePath)?.contentHash ?? null) !== stateBefore) throw new Error('install ownership state changed before refresh: ' + statePath);
      mutatedPaths.add(statePath);
      refreshInstallStateVersions(env);
    }
    audit();
    if (gateTransaction) commitInstallHostTransaction(gateTransaction);
    if (projectBackup) rmSync(projectBackup.backup_root, { recursive: true, force: true });
  } catch (failure) {
    error = failure instanceof Error ? failure.message : String(failure);
    const rollBack = (backup: InstallHostTransaction, snapshot: InstallHostTransaction['snapshots'][number]): void => {
      const root = projectBackup === backup ? options.cwd : options.home;
      try {
        if (!isLegacyPathSafe(root, snapshot.path)
          || !isLegacyPathSafe(root, backup.backup_root, false)
          || !snapshot.backup_path || !isLegacyPathSafe(backup.backup_root, snapshot.backup_path)) {
          throw new Error(`unsafe rollback target or backup: ${snapshot.path}`);
        }
        rollbackLegacyCleanupBackup({ ...backup, snapshots: [snapshot] }, runtimeLock);
        rolledBackPaths.push(snapshot.path);
        const removedIndex = removedPaths.indexOf(snapshot.path);
        if (removedIndex >= 0) removedPaths.splice(removedIndex, 1);
        const refreshedIndex = refreshedPaths.indexOf(snapshot.path);
        if (refreshedIndex >= 0) refreshedPaths.splice(refreshedIndex, 1);
      } catch (rollbackError) {
        error += `; ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`;
      }
    };
    if (gateTransaction) {
      try {
        // A state changed by another writer stays when this refresh never wrote it.
        rollbackInstallHostTransaction({ ...gateTransaction,
          snapshots: gateTransaction.snapshots.filter(snapshot => snapshot.path !== statePath || mutatedPaths.has(statePath)) }, { runtimeLock });
      } catch (rollbackError) { error += '; ' + String((rollbackError as Error).message ?? rollbackError); }
      try {
        const restored = readPathRecords(env);
        for (const path of [...refreshedPaths]) {
          const record = restored[pathRecordKey(env, path)];
          const earlier = earlierRecords(path);
          if (!record || !earlier || !sameApartFromIdentity(record, earlier) || !pathRecordIsCurrent(path, record)) continue;
          rolledBackPaths.push(path);
          refreshedPaths.splice(refreshedPaths.indexOf(path), 1);
        }
      } catch (recordError) { error += '; rollback records: ' + String((recordError as Error).message ?? recordError); }
    }
    for (const [path, recovery] of roots) {
      if (!mutatedPaths.has(path)) continue;
      try {
        recovery.restore();
        rolledBackPaths.push(path);
        const changed = removedPaths.includes(path) ? removedPaths : refreshedPaths;
        changed.splice(changed.indexOf(path), 1);
      } catch (rollbackError) { error += `; root rollback: ${(rollbackError as Error).message}`; }
    }
    for (const backup of [projectBackup, hostBackup]) {
      if (!backup) continue;
      for (const snapshot of [...backup.snapshots].reverse()) {
        if (mutatedPaths.has(snapshot.path)) rollBack(backup, snapshot);
      }
    }
    for (const item of candidates) {
      if (!removedPaths.includes(item.path) && !refreshedPaths.includes(item.path) && !keptPaths.includes(item.path)) keptPaths.push(item.path);
    }
    try { audit(); } catch (auditError) { error += `; audit failed: ${String(auditError)}`; }
  }
  return { items, apply: true, exitCode: error ? 1 : 0, removedPaths, refreshedPaths, keptPaths, operatorKept, transactionId,
    backupPath: hostBackup?.backup_root ?? (error ? projectBackup?.backup_root : undefined), ...(error ? { error } : {}) };
}

function withLegacyWorktrees(result: UpgradeResult, outcome: LegacyWorktreeOutcome | undefined): UpgradeResult {
  if (!outcome || (outcome.candidates.length === 0 && !outcome.error)) return result;
  const pending = !result.apply && outcome.candidates.some((candidate) => candidate.verdict === 'remove' || candidate.verdict === 'deferred');
  const error = result.error ?? outcome.error;
  return { ...result, legacyWorktrees: outcome, exitCode: result.exitCode === 1 || pending || outcome.error ? 1 : 0, ...(error ? { error } : {}) };
}

export function runUpgrade(opts: UpgradeOptions = {}, dependencies: UpgradeDependencies = {}): UpgradeResult {
  const apply = opts.apply === true;
  try {
    let scope = opts.scope ?? 'all';
    if (!['project', 'global', 'all'].includes(scope)) throw new Error(`invalid upgrade scope: ${scope}`);
    let cwd = resolve(opts.cwd ?? process.cwd());
    if (scope !== 'global') {
      try { cwd = gitExecFileSync(['-C', cwd, 'rev-parse', '--show-toplevel'], { env: withoutRepositorySelectingGitEnv(), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
      catch { if (scope === 'project') throw new Error('project upgrade needs a git repository'); scope = 'global'; }
    }
    const home = resolve(opts.home ?? requireHome(opts.env ?? process.env));
    const packageRoot = resolve(opts.packageRoot ?? PACKAGE_ROOT);
    const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env, HOME: home };
    const options: PlannerOptions = { scope, cwd, home, packageRoot, installOwnership: installOwnershipReader(env) };
    // Read once: every later plan in this run uses the same decisions. An invalid file fails the run.
    const decisions = scope === 'global' ? [] : readUpgradeDecisions(cwd);
    const { items, operatorKept } = planUpgrade(options, decisions);
    if (apply) requireRootRuleHosts(cwd, env, items);
    const ignore = scope !== 'global' && !isRepoHarnessSourceCheckout(cwd) && lstatSync(join(cwd, '.gitignore'), { throwIfNoEntry: false })?.isFile()
      ? planProjectIgnore(cwd, true) : undefined;
    if (ignore && !ignore.update.ok) throw new Error(ignore.update.error);
    const emptyResult: UpgradeResult = { items, apply, exitCode: apply ? 0 : items.some((item) => item.advisory !== true || item.action !== 'report') ? 1 : 0,
      removedPaths: [], refreshedPaths: [], keptPaths: [...new Set(items.filter((item) => !removable(item)).map((item) => item.path))], operatorKept };
    const callerCwd = resolve(opts.callerCwd ?? process.cwd());
    // A failed leftover apply leaves the legacy worktrees in place and reports them.
    const finish = (result: UpgradeResult): UpgradeResult => {
      if (ignore?.update.changed && !result.error) {
        const path = join(cwd, '.gitignore');
        if (apply) {
          const operations = [ignore.operation];
          const plan: AdoptionPlan = { protocol: 1, command: 'init', repoRoot: cwd, mode: 'minimal', apply,
            operations, summary: summarizeOperations(operations), warnings: ignore.warnings };
          let covered: readonly string[];
          try { covered = coverMovedIgnoreRules(plan, cwd, env); }
          catch (error) { return { ...result, exitCode: 1, error: error instanceof Error ? error.message : String(error) }; }
          const refreshed = applyAdoptionPlan(plan, { record: 'ledger', env });
          if (!refreshed.ok) return { ...result, exitCode: 1, error: refreshed.results.find(entry => entry.error)?.error };
          const notice = [...covered, ...(refreshed.results[0]?.notice ? [refreshed.results[0].notice] : [])].join('\n');
          result = { ...result, refreshedPaths: [...result.refreshedPaths, path], ...(notice && { ignoreNotice: notice }) };
        } else {
          result = { ...result, exitCode: 1, ignoreNotice: ignore.warnings[0]?.message ?? `would refresh ${ignore.operation.marker} in ${path}` };
        }
      }
      const owned = installOwnershipReader(env)();
      const unrecorded = result.items.some(item => item.location === 'global' && item.action === 'report' && item.sourcePath !== undefined && !owned(item.path));
      const outcome = withLegacyWorktrees(result, scope === 'global' || opts.legacyWorktreeCleanup === false ? undefined
        : runLegacyWorktreeCleanup(cwd, callerCwd, env, apply && !result.error, { beforeRemove: dependencies.beforeLegacyWorktreeRemove }));
      return unrecorded ? { ...outcome, status: 'partial', next: 'Run rh update. Back up any skill path that stays unrecorded before running rh install.' } : outcome;
    };
    if (!apply || !items.some(removable)) return finish(emptyResult);
    return finish(withRuntimeTransactionLock(globalRuntimeScope(env), (lock) => {
      const underHostLock = planUpgrade(options, decisions).items;
      const paths = [...new Set(underHostLock.filter((item) => item.location === 'project' && removable(item)).map((item) => item.path))].sort();
      return withProjectLocks(paths, () => applyLocked(options, env, dependencies, () => lock.assertOwned(), new Set(paths), lock, decisions));
    }));
  } catch (error) {
    return { items: [], apply, exitCode: 1, removedPaths: [], refreshedPaths: [], keptPaths: [], operatorKept: [], error: error instanceof Error ? error.message : String(error) };
  }
}

export function formatUpgradeResult(result: UpgradeResult, asJson = false): string {
  if (asJson) return formatJson(result);
  const lines = [result.apply ? 'Upgrade cleanup apply.' : 'Upgrade cleanup check.'];
  const groups = new Map<string, LeftoverItem[]>();
  for (const item of result.items) {
    const key = `${item.location} ${item.surface}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  for (const [group, items] of groups) {
    lines.push(`${group}:`);
    for (const item of items) lines.push(`  ${item.path}: ${item.ownership}; proof=${item.proof ?? 'none'}; ${item.action}${item.reason ? `; ${item.reason}` : ''}`);
  }
  if (result.items.length === 0) lines.push('No leftovers.');
  if (result.ignoreNotice) lines.push(result.ignoreNotice);
  if (result.operatorKept.length > 0) {
    lines.push(`Operator kept (${UPGRADE_DECISIONS_PATH}):`);
    for (const item of result.operatorKept) lines.push(`  ${item.path}`);
  }
  if (result.legacyWorktrees) lines.push(...formatLegacyWorktreeOutcome(result.legacyWorktrees));
  if (result.backupPath) lines.push(`Backup: ${result.backupPath}`);
  if (result.status === 'partial') lines.push('Partial: unrecorded skill paths were kept. ' + result.next);
  if (result.error) lines.push(`Failed: ${result.error}`);
  return `${lines.join('\n')}\n`;
}

export function leftoverCheckWarning(reason: string): string {
  return `Leftover check failed: ${reason}. Run: rh upgrade`;
}

/**
 * The one line that `rh update` prints after an install. The package
 * that ran the check writes it, so an updater from an older release never
 * parses this release's result shape. Keep paths and raw notices out of the line.
 */
export function formatUpgradeSummaryLine(result: UpgradeResult): string {
  if (result.error) return leftoverCheckWarning(redactProcessOutput(result.error.trim()));
  const ignorePending = !result.apply && result.ignoreNotice !== undefined;
  const parts = ignorePending && !result.items.length ? [] : [formatLegacyLeftoverSummary(result.items)];
  if (ignorePending) parts.push('Managed .gitignore block refresh pending');
  const candidates = result.legacyWorktrees?.candidates ?? [];
  const deferred = candidates.filter((candidate) => candidate.verdict === 'deferred').length;
  const total = candidates.filter((candidate) => candidate.verdict === 'remove').length + deferred;
  if (total > 0) {
    const proof = deferred > 0 ? ` (${deferred} need${deferred === 1 ? 's' : ''} provider proof)` : '';
    parts.push(`${total} legacy sibling worktree${total === 1 ? '' : 's'} can be removed${proof}`);
  }
  if (ignorePending || total > 0) parts.push('run rh upgrade --scope project --apply');
  return parts.join('; ');
}

export interface UpgradeDecideOptions {
  readonly cwd?: string;
  readonly home?: string;
  readonly packageRoot?: string;
  readonly decision: UpgradeDecisionKind;
  readonly paths: readonly string[];
}

export interface UpgradeDecideResult {
  readonly exitCode: 0 | 1;
  readonly decisionsPath?: string;
  readonly recorded: readonly UpgradeDecision[];
  readonly rejected: readonly { readonly path: string; readonly reason: string }[];
  readonly error?: string;
}

/**
 * Record decisions for current project report items. The decision binds the
 * current content hash. Each path is judged alone: one atomic write records
 * every valid path, and any rejected path makes the exit code 1. Nothing is
 * deleted here.
 */
export function runUpgradeDecide(opts: UpgradeDecideOptions): UpgradeDecideResult {
  try {
    const start = resolve(opts.cwd ?? process.cwd());
    let cwd: string;
    try { cwd = gitExecFileSync(['-C', start, 'rev-parse', '--show-toplevel'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
    catch { throw new Error('upgrade decide needs a git repository'); }
    if (opts.paths.length === 0) throw new Error('upgrade decide needs at least one path');
    const home = resolve(opts.home ?? requireHome(process.env));
    const packageRoot = resolve(opts.packageRoot ?? PACKAGE_ROOT);
    const existing = readUpgradeDecisions(cwd);
    // Decide against the raw report list, so an operator can replace a stale or earlier decision.
    const reportItems = supportedItems(planLegacyLeftovers({ scope: 'project', cwd, home, packageRoot, installOwnership: installOwnershipReader({ ...process.env, HOME: home }) }).items)
      .filter((item) => item.location === 'project' && item.action === 'report');
    const recorded: UpgradeDecision[] = [];
    const rejected: { path: string; reason: string }[] = [];
    for (const input of opts.paths) {
      const path = repoRelativeDecisionPath(cwd, resolve(start, input));
      if (!isRepoRelativeDecisionPath(path)) { rejected.push({ path: input, reason: 'Path is outside the repository.' }); continue; }
      const item = reportItems.find((candidate) => repoRelativeDecisionPath(cwd, candidate.path) === path);
      const snapshot = item ? decisionSnapshot(cwd, item) : null;
      const reason = item ? upgradeDecisionRejection(item, opts.decision, snapshot) : 'Path is not a current project upgrade report item.';
      if (reason) rejected.push({ path, reason });
      else recorded.push({ path, decision: opts.decision, contentHash: snapshot!.contentHash! });
    }
    const exitCode = rejected.length > 0 ? 1 : 0;
    if (recorded.length === 0) return { exitCode, recorded, rejected };
    const target = join(cwd, UPGRADE_DECISIONS_PATH);
    if (!isLegacyPathSafe(cwd, target, false)) throw new Error(`unsafe upgrade decision path: ${target}`);
    mkdirSync(dirname(target), { recursive: true });
    if (!isLegacyPathSafe(cwd, target, false)) throw new Error(`unsafe upgrade decision path: ${target}`);
    atomicWriteFileSync(target, formatJson({ version: 1, decisions: mergeUpgradeDecisions(existing, recorded) }));
    return { exitCode, decisionsPath: target, recorded, rejected };
  } catch (error) {
    return { exitCode: 1, recorded: [], rejected: [], error: error instanceof Error ? error.message : String(error) };
  }
}

export function formatUpgradeDecideResult(result: UpgradeDecideResult, asJson = false): string {
  if (asJson) return formatJson(result);
  const lines = result.recorded.map((decision) => `Recorded ${decision.decision}: ${decision.path}`);
  if (result.decisionsPath) lines.push(`Decisions: ${result.decisionsPath}`);
  for (const rejection of result.rejected) lines.push(`Rejected ${rejection.path}: ${rejection.reason}`);
  if (result.rejected.length > 0 && result.recorded.length === 0) lines.push('No decisions were written.');
  if (result.error) lines.push(`Failed: ${result.error}`);
  return `${lines.join('\n')}\n`;
}
