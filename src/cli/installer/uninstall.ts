import { globalConfigurationPath, mutateGlobalConfiguration } from '../../effects/configuration/global-configuration';
import { globalRuntimeScope, withRuntimeTransactionContext, type RuntimeTransactionContext } from '../../effects/locking/runtime-transaction-lock';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, rmdirSync, unlinkSync } from 'fs';
import { basename, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { shellQuote } from '../../core/shell-quote';
import { createHash } from 'crypto';
import { hostSkillRoot, providerSkillLock, type ProviderSkillLock } from '../../effects/host-skill-roots';
import { piPackageEntry, piPackageRemoval, recordedPiPackages, removePiPackage } from './pi-package';
import { globalContextPath, globalRuntimeContextHosts, inspectUnrecordedGlobalRules, previewGlobalRulesAdoptedRevert, type GlobalContextHost } from './global-context';
import { legacyRepositoryExcludesPath } from './repository-excludes';
import { isHistoricalRetiredAgentRecord, readInstallState, retiredAgentRecordCheck, withHostConfigTransaction } from './install-profile';
import { applyAntigravitySeatAgentRetirement, planAntigravitySeatAgentRetirement } from './targets/antigravity';
import { installStatePendingMigration, migrateInstallState, planInstallStateMigration } from './install-state-migration';
import type { PathRecord } from '../../core/host-config/types';
import { antigravityDirMatches, partitionPathRecords, pathRecordRoot, pathRecordsDigest, readPathRecords, writePathRecords, type PathRecords } from '../../effects/host-config/path-records';
import { InstallStateError, installProfileStatePath } from '../../effects/host-config/install-state';
import { assertConfigurationPath, codegraphRetirementRecoveryCommand, configurationReceiptPath, hostConfigurationRoot, writePrivateConfiguration } from './configuration-ownership';
import { migrateCodexConfigRecords, planCodexConfigMigration, previewAdoptedRevert } from './codex-config-migration';
import { migrateJsonConfigRecords, planJsonConfigMigration, previewJsonAdoptedRevert } from './json-config-migration';
import { UNVERIFIED_INSTALLER_RANGES } from '../../effects/host-config/delegated';
import {
  antigravityAgentsDirHostPath,
  antigravityGlobalRulesHostPath,
  antigravityHooksPath,
  antigravityHostPath,
  antigravityMcpConfigHostPath,
  antigravityMcpConfigPath,
  antigravitySkillsDirHostPath,
  checkAntigravityPath,
  checkAntigravityRecordPath,
  openHostConfigGate,
  openRepositoryFileGate,
  planPathRevertEntry,
  piGlobalRulesHostPath,
  resolveUserConfigFile,
  userPathLabel,
  type HostConfigAdoption,
  type HostConfigGate,
  type HostConfigRepositoryFileGate,
  type HostConfigRevertEntry,
  type HostConfigToolRevertEntry,
} from '../../effects/host-config/gate';
import { hostConfigPaths, projectedLedgerPaths, readLedger, readProjectedLedger, repositoryLedgers } from '../../effects/host-config/store';
import { isPathInside } from '../../effects/path-containment';
import { recordedRepositories, repositoryRestorePlan, revertRepositoryPaths, type HostConfigRepository, type RepositoryRestorePlan } from '../../effects/host-config/repository';
import { planToolRemoval, removeTools, windowsPowershellPath, windowsUserPathPort, type ToolRemovalEntry } from '../../effects/host-config/tools';
import { HostConfigError, type ToolId, type ToolRecord } from '../../core/host-config/types';
import { FileSyntaxError, parseJsonText, parseTomlText } from '../../core/evidence/file-syntax';
import type { TargetId } from './types';

export interface UninstallOptions {
  target: TargetId | 'both';
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  runtimeLock?: RuntimeTransactionContext;
  /** Rules files whose recorded block goes also when the user edited it (`--remove-edited-block`); the whole file goes to the vault first. */
  removeEditedBlocks?: readonly string[];
  /** `--with-tools`: also remove the removable shared tools that still hold what rh wrote. */
  withTools?: boolean;
  /** `--with-repositories`: also take back the files that rh wrote in each repository; without it they are only named. */
  withRepositories?: boolean;
}
/**
 * `restored`: the result was checked equal to the state before rh.
 * `reverted`: rh's changes went, with no such proof. `kept`: rh leaves it.
 * `note`: nothing to do. `unresolved`: preserved because it changed. `failed`:
 * the check before the write failed; nothing was written.
 */
export type UninstallAction = 'restored' | 'reverted' | 'kept' | 'note' | 'unresolved' | 'failed';
export interface UninstallItem { path: string; action: UninstallAction; reason: string }
export interface UninstallResult { exitCode: number; status: 'complete' | 'partial' | 'failed'; dryRun: boolean; items: UninstallItem[]; lines: string[] }

/** The running CLI's package root: its rules template proves which global rules block install wrote. */
const SOURCE_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function selected(path: string, target: UninstallOptions['target'], home: string): boolean {
  if (target === 'both') return true;
  return path.startsWith(join(home, `.${target}`) + '/') || (target === 'claude' && path === join(home, '.claude.json'));
}
function fileExists(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
function fingerprint(path: string): string | null {
  if (!fileExists(path)) return null;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return `link:${readlinkSync(path)}`;
  if (stat.isDirectory()) return `dir:${readdirSync(path).sort().map((name) => `${name}:${fingerprint(join(path, name))}`).join('|')}`;
  if (!stat.isFile()) throw new Error(`unsupported installed surface: ${path}`);
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
/** The uninstall item names the file, so a syntax failure gives the path-free text. */
function object(raw: string): Record<string, any> {
  const parsed = parseJsonText(raw, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected JSON object');
  return parsed as Record<string, any>;
}

/** The item of a failed read before planning: the file that failed, and a reason that does not repeat its path. */
function failedRead(error: unknown, fallback: string): UninstallItem {
  const cause = error instanceof Error ? error.cause : undefined;
  const syntax = error instanceof FileSyntaxError ? error : cause instanceof FileSyntaxError ? cause : null;
  if (syntax?.path) return { path: syntax.path, action: 'unresolved', reason: syntax.detail };
  if (error instanceof InstallStateError) return { path: error.path, action: 'unresolved', reason: error.message };
  return { path: fallback, action: 'unresolved', reason: String((error as Error).message) };
}

/** Plan completely before writing; dry-run neither takes a filesystem lock nor creates receipts. */
export function runUserUninstall(opts: UninstallOptions): UninstallResult {
  if (opts.dryRun) return runUserUninstallLocked(opts);
  // Reject invalid authority without creating a lock directory. Read it again
  // under the lock before planning any mutation, since another writer can run here.
  // A protocol 3 state is read after its migration under the lock; an older
  // ledger is read as its schema move under the lock will leave it.
  try { if (!installStatePendingMigration(opts.env ?? process.env)) readUninstallState({ ...opts, dryRun: true }); }
  catch (error) {
    return uninstallResult([failedRead(error, configurationReceiptPath(hostConfigurationRoot(opts.env)))], false);
  }
  return withRuntimeTransactionContext(globalRuntimeScope(opts.env), opts.runtimeLock, (runtimeLock) => runUserUninstallLocked({ ...opts, runtimeLock }));
}

/** The host files that the host-config ledger owns, by uninstall target. */
function hostConfigFiles(home: string, target: UninstallOptions['target']): { codex: string | null; json: string[] } {
  const codex = join(home, '.codex/config.toml');
  const json = [join(home, '.codex/hooks.json'), join(home, '.claude/settings.json'), join(home, '.claude.json')];
  return { codex: selected(codex, target, home) ? codex : null, json: json.filter((path) => selected(path, target, home)) };
}

/** Without an install-state file, only opt-in Antigravity path records can exist. */
function selectUninstallRecords(state: ReturnType<typeof readInstallState>, raw: PathRecords): PathRecords {
  return state ? raw : Object.fromEntries(Object.entries(raw).filter(([, record]) => record.host === 'antigravity'));
}

/**
 * Before the migrations run (a dry run, or the check before the lock), they
 * are planned in memory. A target leaves the files of the other host and their
 * old records as they are, also when a migration would reject such a file.
 */
function readUninstallState(opts: UninstallOptions) {
  const env = opts.env ?? process.env;
  const home = hostConfigurationRoot(env);
  assertConfigurationPath(installProfileStatePath(env), home);
  const lock = providerSkillLock(home, env);
  const files = hostConfigFiles(home, opts.target);
  const codexMigration = files.codex ? planCodexConfigMigration(env, { allowUnmigratedCodegraph: true }) : null;
  const jsonMigration = files.json.length ? planJsonConfigMigration(env, files.json, { allowUnmigratedCodegraph: true }) : null;
  // A dry run sees both legacy state and a standalone fleet receipt as the migration would leave them.
  const projected = opts.dryRun ? planInstallStateMigration(env) : null;
  const state = projected?.state ?? readInstallState(env);
  const rawRecords = projected ? projected.records : opts.dryRun
    ? partitionPathRecords(env, projectedLedgerPaths(hostConfigPaths(env), isHistoricalRetiredAgentRecord)).records
    : readPathRecords(env);
  const records = selectUninstallRecords(state, rawRecords);
  // Only an install-state migration supplies Pi package claims. A fleet receipt leaves the Pi ledger in force.
  const piPackages: ReadonlyMap<string, string> = opts.target !== 'both' ? new Map()
    : projected?.state ? new Map(projected.piPackages.flatMap((source) => { const text = piPackageEntry(source, env); return text === null ? [] : [[source, text] as const]; }))
    : recordedPiPackages(env, openHostConfigGate({ env, preview: opts.dryRun === true }));
  return { state, records, piPackages, lock, files, codexMigration, jsonMigration };
}

const REVERT_REASONS: Readonly<Record<HostConfigRevertEntry['action'], string>> = {
  removed: 'host-config ledger: rh created this file',
  restored: 'host-config ledger: the file before rh',
  text_removed: 'host-config ledger: rh text removed',
  released: 'host-config ledger: rh text already gone',
  already_absent: 'file already absent',
  kept_edited: 'changed since rh wrote it; preserved',
  failed: 'host_config_restore_mismatch: the reverted file would not equal the file before rh; nothing written, the ledger record and its vault copy kept',
};

const BASELINE_UNKNOWN = 'baseline unknown: equality with the file before install cannot be proved';

const KEPT_CODES: Readonly<Partial<Record<NonNullable<HostConfigRevertEntry['code']>, string>>> = {
  host_config_entry_replaced: 'holds the bytes that rh wrote, but it is another file-system entry (a copy or a restore); preserved',
  host_config_identity_missing: 'rh recorded no identity for it, so nothing proves that rh wrote it; preserved',
  host_config_entry_absent: 'this retired agent is absent; its recovery record stays',
  host_config_retired_link: 'this retired agent uses a link to another file; preserved',
};

/** The report item of one gate revert entry; `rh config restore` uses the same mapping. */
export function revertItem(entry: HostConfigRevertEntry): UninstallItem {
  const action: UninstallAction = entry.action === 'kept_edited' ? 'unresolved' : entry.action === 'already_absent' ? 'note'
    : entry.action === 'failed' ? 'failed' : entry.baseline === 'proved' ? 'restored' : 'reverted';
  const reason = [(entry.code && KEPT_CODES[entry.code]) || REVERT_REASONS[entry.action], ...(entry.baseline === 'unknown' && action === 'reverted' ? [BASELINE_UNKNOWN] : []),
    ...(entry.vault ? [`the file before rh is in ${entry.vault}`] : [])].join('; ');
  return { path: entry.path, action, reason: entry.kept?.length ? `${reason}: ${entry.kept.join(', ')}` : reason };
}

/** A `failed` item blocks like an `unresolved` one and takes exit code 2 over 1. */
function blocking(items: readonly UninstallItem[]): boolean {
  return items.some((item) => item.action === 'unresolved' || item.action === 'failed');
}

export function exitCodeOf(items: readonly UninstallItem[]): 0 | 1 | 2 {
  return items.some((item) => item.action === 'failed') ? 2 : items.some((item) => item.action === 'unresolved') ? 1 : 0;
}

function sameRevert(left: readonly HostConfigRevertEntry[], right: readonly HostConfigRevertEntry[]): boolean {
  const key = (entries: readonly HostConfigRevertEntry[]) => entries.map((entry) => `${entry.action}:${entry.kept?.join(',') ?? ''}`).join();
  return key(left) === key(right);
}

function toolSummary(tool: string, record: ToolRecord): string {
  const where = Object.keys(record.paths).map((path) => path.split(/[\\/]/u).at(-1)).join(', ');
  return `${tool} ${record.version}${where ? ` (${where})` : ''}${record.path_entry ? ' and its user PATH entry' : ''}`;
}

/**
 * The tool items. An uninstall keeps every tool record and prints one `kept`
 * line (#2853); it releases the entries that are gone, so a target that comes
 * back is not rh's. `--with-tools` also removes each entry of a removable
 * tool that still holds what rh wrote, and keeps an entry that changed. The
 * release or removal plans as a dry run, and the apply must equal it.
 */
interface ToolPlan {
  readonly items: UninstallItem[];
  readonly released: readonly HostConfigToolRevertEntry[];
  readonly removal: readonly ToolRemovalEntry[];
}

const TOOL_REMOVAL_ITEMS: Readonly<Record<ToolRemovalEntry['action'], { readonly action: UninstallAction; readonly reason: string }>> = {
  removed: { action: 'restored', reason: 'rh installed it; removed' },
  already_absent: { action: 'note', reason: 'already absent; the tool record goes' },
  kept_edited: { action: 'unresolved', reason: 'changed since rh installed it; preserved' },
  kept_released: { action: 'kept', reason: 'a directory tree that rh installed; rh does not remove a tree and no longer records it; remove it by hand' },
};

function planTools(env: NodeJS.ProcessEnv, gate: HostConfigGate, opts: UninstallOptions): ToolPlan {
  const paths = hostConfigPaths(env);
  const ledger = (opts.dryRun ? readProjectedLedger : readLedger)(paths);
  const tools = Object.entries(ledger.tools) as [ToolId, ToolRecord][];
  if (!tools.length) return { items: [], released: [], removal: [] };
  if (opts.withTools) {
    const removal = planToolRemoval(ledger, userPathPort(env, paths.harness));
    const items: UninstallItem[] = removal.map((entry) => {
      const item = TOOL_REMOVAL_ITEMS[entry.action];
      // Other entries of the user PATH value can differ from the value before rh, so its removal proves no equality.
      const action = entry.action === 'removed' && entry.kind === 'user_path' ? 'reverted' : item.action;
      return { path: entry.path, action, reason: `${entry.tool}: ${item.reason}` };
    });
    const gone = new Set(removal.filter((entry) => entry.action === 'already_absent').map((entry) => entry.path));
    const left = tools.filter(([, record]) => !record.removable && (Object.keys(record.paths).some((key) => !gone.has(key))
      || (record.path_entry !== undefined && !gone.has(userPathLabel(record.path_entry.entry)))));
    if (left.length) items.push({ path: paths.ledger, action: 'kept', reason: `shared tools that rh installed stay: ${left.map(([tool, record]) => toolSummary(tool, record)).join('; ')}` });
    return { items, released: [], removal };
  }
  const released = gate.releaseAbsentTools(userPathPort(env, paths.harness), { dryRun: true });
  const gone = new Set(released.map((entry) => entry.path));
  const left = tools.map(([tool, record]) => [tool, { ...record, paths: Object.fromEntries(Object.entries(record.paths).filter(([key]) => !gone.has(key))),
    ...(record.path_entry && gone.has(userPathLabel(record.path_entry.entry)) ? { path_entry: undefined } : {}) }] as const)
    .filter(([, record]) => Object.keys(record.paths).length || record.path_entry);
  const items: UninstallItem[] = released.map((entry) => ({ path: entry.path, action: 'note', reason: `${entry.tool}: already absent; the tool record goes` }));
  if (left.length) items.push({ path: paths.ledger, action: 'kept', reason: `shared tools that rh installed stay: ${left.map(([tool, record]) => toolSummary(tool, record)).join('; ')}` });
  return { items, released, removal: [] };
}

interface RepositoryPlan {
  readonly items: UninstallItem[];
  readonly restores: readonly { readonly repository: HostConfigRepository; readonly plan: RepositoryRestorePlan }[];
}

/** The files that `rh init` and repository settings wrote in each worktree: the restore of `rh config restore --repo`. */
function planRepositories(env: NodeJS.ProcessEnv, opts: UninstallOptions): RepositoryPlan {
  if (opts.target !== 'both') return { items: [], restores: [] };
  const items: UninstallItem[] = [];
  const restores: { repository: HostConfigRepository; plan: RepositoryRestorePlan }[] = [];
  const refused = (path: string, error: unknown) => { items.push({ path, action: opts.withRepositories ? 'unresolved' : 'kept', reason: `${(error as Error).message}; the files that rh wrote there stay` }); };
  const repositories = recordedRepositories(env, refused);
  for (const repository of repositories) {
    let plan: RepositoryRestorePlan;
    try { plan = repositoryRestorePlan(env, repository); } catch (error) { refused(repository.worktree, error); continue; }
    restores.push({ repository, plan });
    // A worktree below this one gives its own lines.
    const refusedHere = plan.refused.filter(({ path }) => !repositories.some(({ worktree }) => worktree !== repository.worktree && isPathInside(repository.worktree, worktree) && isPathInside(worktree, path)));
    const present = plan.entries.filter((entry) => entry.action !== 'released' && entry.action !== 'already_absent').length + refusedHere.length;
    if (opts.withRepositories) items.push(...plan.entries.map(revertItem), ...refusedHere.map((entry): UninstallItem => ({ path: entry.path, action: 'kept', reason: entry.reason })));
    else items.push({ path: repository.worktree, action: 'kept', reason: `rh wrote ${present} files in this repository; to take them back, run rh uninstall --with-repositories or rh config restore --repo ${shellQuote(repository.worktree)}` });
  }
  return { items, restores: opts.withRepositories ? restores : [] };
}

function userPathPort(env: NodeJS.ProcessEnv, cwd: string) {
  return () => {
    const powershell = windowsPowershellPath(env);
    if (powershell === null) throw new HostConfigError('host_config_invalid_state', 'SystemRoot is not set, so rh cannot read the user PATH');
    return windowsUserPathPort(powershell, cwd, env);
  };
}

function uninstallResult(items: UninstallItem[], dryRun: boolean): UninstallResult {
  const exitCode = exitCodeOf(items);
  const status = exitCode === 2 ? 'failed' : exitCode === 1 ? 'partial' : 'complete';
  return { exitCode, status, dryRun, items,
    lines: [...items.map((item) => `[${item.action}] ${item.path}: ${item.reason}`), `[uninstall] ${status}${dryRun ? ' (dry-run)' : ''}`] };
}

function seatAgentUninstallItems(
  plan: ReturnType<typeof planAntigravitySeatAgentRetirement>,
  committed: boolean,
  directoriesSettled: boolean,
): UninstallItem[] {
  const items: UninstallItem[] = [];
  if (committed) {
    for (const { path, action } of plan.files) {
      if (action === 'released') items.push({ path, action: 'note', reason: 'seat agent already absent; its ownership record goes' });
      if (action === 'removed') {
        const baseline = plan.records[path]!.baseline;
        items.push({ path, action: baseline.state === 'known' && !baseline.existed ? 'restored' : 'reverted', reason: 'unchanged transaction-owned seat agent' });
      }
    }
  }
  const actions = { prune: 'restored', release_absent: 'note', release_changed: 'kept', kept: 'kept' } as const;
  for (const { path, action, reason } of plan.directories) {
    if (directoriesSettled || action === 'kept') items.push({ path, action: actions[action], reason });
  }
  return items;
}

function runUserUninstallLocked(opts: UninstallOptions): UninstallResult {
  const env = opts.env ?? process.env;
  const home = hostConfigurationRoot(env);
  const items: UninstallItem[] = [];
  const writes = new Map<string, string | null>();
  const originals = new Map<string, string | null>();
  const surfaceRemovals: string[] = [];
  const piRemovals: (readonly [source: string, recorded: string])[] = [];
  const piSkills = hostSkillRoot(home, 'pi', env);
  let lock: ProviderSkillLock;
  // The dry-run revert of each repository ledger's file records; the apply must match it.
  const repositoryReverts: { gate: HostConfigRepositoryFileGate; preview: readonly HostConfigRevertEntry[]; ledger: string }[] = [];
  // A path record's key has its parent links followed, so it is checked under the root with links followed.
  const recordRoots = new Map<string, string>();
  const surfaceRoot = (path: string) => recordRoots.get(path) ?? (path === lock.path ? lock.root : path.startsWith(piSkills + '/') ? dirname(piSkills) : home);
  const removedSurfaces = new Set<string>();
  // The gate's dry-run revert of each path record in removedSurfaces; the apply must match it.
  const pathReverts = new Map<string, HostConfigRevertEntry>();
  const removedPi = new Set<string>();
  const remember = (path: string): void => { if (!originals.has(path)) originals.set(path, fingerprint(path)); };
  const read = (path: string): string => writes.has(path) ? writes.get(path) ?? '' : existsSync(path) ? readFileSync(path, 'utf8') : '';
  const change = (path: string, value: string | null, reason: string, action: UninstallAction = 'reverted'): void => {
    remember(path); writes.set(path, value); items.push({ path, action, reason });
  };
  const unresolved = (path: string, reason: string): void => { items.push({ path, action: 'unresolved', reason }); };
  let state: ReturnType<typeof readInstallState> = null;
  let records: PathRecords = {};
  let piPackages: ReadonlyMap<string, string> = new Map();
  let files: ReturnType<typeof hostConfigFiles>;
  let codexMigration: ReturnType<typeof planCodexConfigMigration>;
  let jsonMigration: ReturnType<typeof planJsonConfigMigration>;
  try {
    if (!opts.dryRun) migrateInstallState(env);
    const targets = hostConfigFiles(home, opts.target);
    if (!opts.dryRun && targets.codex) migrateCodexConfigRecords(env, { allowUnmigratedCodegraph: true });
    if (!opts.dryRun && targets.json.length) migrateJsonConfigRecords(env, targets.json, { allowUnmigratedCodegraph: true });
    ({ state, records, piPackages, lock, files, codexMigration, jsonMigration } = readUninstallState(opts));
  } catch (error) { items.push(failedRead(error, configurationReceiptPath(home))); return result(); }
  for (const entry of [...(codexMigration?.unmigratedCodegraph ?? []), ...(jsonMigration?.unmigratedCodegraph ?? [])]) {
    unresolved(
      entry.path,
      `unmigrated legacy CodeGraph receipt (${entry.selector}) kept untouched; run: ${codegraphRetirementRecoveryCommand([entry.host], state !== null)} to clean it up, then rerun rh uninstall`,
    );
  }

  const gate = openHostConfigGate({ env, preview: opts.dryRun === true });
  // The Skills CLI lock is a staging file: its recorded entries go with a full uninstall only.
  const hostPaths = [...(files.codex ? [files.codex] : []), ...files.json, ...(opts.target === 'both' && gate.recorded(lock.path).length ? [lock.path] : [])];
  const paths = hostConfigPaths(env);
  const currentLedger = (opts.dryRun ? readProjectedLedger : readLedger)(paths);
  const antigravityMcp = antigravityMcpConfigHostPath(env, paths);
  const includeAntigravityMcp = (opts.target === 'antigravity' || opts.target === 'both') && Boolean(currentLedger.files[antigravityMcp]);
  const antigravityChecks: [string, 'regular file' | 'directory'][] = [];
  if (includeAntigravityMcp) antigravityChecks.push([antigravityMcp, 'regular file']);
  const includesAntigravity = opts.target === 'antigravity' || opts.target === 'both';
  if (opts.target === 'antigravity') {
    antigravityChecks.push(
      [antigravityHostPath(env), 'regular file'],
      [antigravityGlobalRulesHostPath(env), 'regular file'],
      [antigravitySkillsDirHostPath(env, paths), 'directory'],
    );
    hostPaths.push(antigravityHooksPath(env));
  } else if (includesAntigravity && currentLedger.files[antigravityHostPath(env)]) {
    hostPaths.push(antigravityHooksPath(env));
  }
  for (const [entry, kind] of antigravityChecks) {
    try { checkAntigravityPath(entry, kind); }
    catch (error) {
      unresolved(entry, String((error as Error).message));
      return result();
    }
  }
  let seatAgents: ReturnType<typeof planAntigravitySeatAgentRetirement> | undefined;
  if (includesAntigravity) {
    try { seatAgents = planAntigravitySeatAgentRetirement(env, currentLedger, records); }
    catch (error) {
      unresolved(antigravityAgentsDirHostPath(env, paths), (error as Error).message);
      return result();
    }
    for (const { path, reason, blocked } of seatAgents.preserved) {
      items.push({ path, action: blocked ? 'unresolved' : 'kept', reason });
    }
    if (seatAgents.rootBlocked) return result();
  }
  if (includeAntigravityMcp) hostPaths.push(antigravityMcpConfigPath(env));
  // The Global Working Rules files go by the ledger too. Two host paths that name one file are one revert.
  const rulesAdoptions = new Map<string, HostConfigAdoption>();
  const resolvedHostPaths = new Set<string>();
  const globalContextPaths = new Set<string>();
  const includeAntigravityRules = opts.target === 'antigravity'
    || (opts.target === 'both' && Boolean(currentLedger.files[antigravityGlobalRulesHostPath(env)]));
  const includePiRules = opts.target === 'both' && Boolean(currentLedger.files[piGlobalRulesHostPath(env, paths)]);
  const rulesHosts: readonly GlobalContextHost[] = [
    ...(opts.target === 'antigravity' ? [] : globalRuntimeContextHosts(opts.target, includePiRules)),
    ...(includeAntigravityRules ? ['antigravity' as const] : []),
  ];
  for (const host of rulesHosts) {
    const contextPath = globalContextPath(home, host);
    globalContextPaths.add(contextPath);
    try {
      const resolved = resolveUserConfigFile(env, contextPath);
      if (resolvedHostPaths.has(resolved)) continue;
      resolvedHostPaths.add(resolved);
      if (!gate.recorded(contextPath).length) {
        const unrecorded = inspectUnrecordedGlobalRules(contextPath, SOURCE_ROOT);
        if (unrecorded.kind === 'none') continue;
        if (unrecorded.kind === 'preserved') { unresolved(contextPath, unrecorded.reason); continue; }
        // The one-shot migration: a dry run plans it in memory.
        if (opts.dryRun) rulesAdoptions.set(contextPath, unrecorded.adoption);
        else gate.adopt(contextPath, unrecorded.adoption);
      }
      hostPaths.push(contextPath);
    } catch (error) { unresolved(contextPath, String((error as Error).message)); }
  }
  for (const named of opts.removeEditedBlocks ?? []) {
    try {
      const target = resolveUserConfigFile(env, named);
      const rulesPath = [...globalContextPaths].find((path) => hostPaths.includes(path) && resolveUserConfigFile(env, path) === target);
      if (!rulesPath) throw new Error('not a recorded rules file of this target; nothing removed');
      const removal = gate.removeEditedBlock(rulesPath);
      // The dry run cannot plan the revert of the file after the removal, so it leaves the file out.
      if (opts.dryRun) hostPaths.splice(hostPaths.indexOf(rulesPath), 1);
      items.push({ path: removal.path, action: 'reverted', reason: removal.recovery === null
        ? `the ${removal.selector} block goes on your word; the whole file goes to the vault first`
        : `the ${removal.selector} block went on your word; whole-file copy: ${removal.recovery}` });
    } catch (error) { unresolved(named, String((error as Error).message)); }
  }
  const previewOf = (path: string): readonly HostConfigRevertEntry[] => {
    const rules = rulesAdoptions.get(path);
    if (rules) return [previewGlobalRulesAdoptedRevert(path, rules)];
    if (path === files.codex && codexMigration?.adoption) return previewAdoptedRevert(env, codexMigration);
    const planned = jsonMigration?.files.find((file) => file.path === path);
    return planned ? previewJsonAdoptedRevert({ ...jsonMigration!, files: [planned] }) : gate.revert([path], { dryRun: true });
  };
  let hostRevert: readonly HostConfigRevertEntry[] = [];
  for (const path of hostPaths) {
    try {
      const preview = previewOf(path);
      hostRevert = [...hostRevert, ...preview];
      for (const entry of preview) if (entry.action !== 'released') items.push(revertItem(entry));
    } catch (error) { unresolved(path, String((error as Error).message)); }
  }
  if (files.codex && existsSync(files.codex)) {
    try {
      const parsed = parseTomlText(readFileSync(files.codex, 'utf8'), null) as Record<string, any>;
      // Codex writes these after the user trusts the hooks; they never block completion.
      if (parsed.hooks?.state && Object.keys(parsed.hooks.state).length) items.push({ path: files.codex, action: 'note', reason: 'Codex keeps its hook trust entries in [hooks.state]; rh does not remove them.' });
    } catch (error) { unresolved(files.codex, String((error as Error).message)); }
  }

  for (const [source, recorded] of piPackages) {
    try {
      // An entry that is gone from the Pi settings releases its record, so a later hand registration is never rh's.
      const removal = piPackageRemoval(source, recorded, env);
      if (removal === 'edited') { unresolved(source, REVERT_REASONS.kept_edited); continue; }
      items.push({ path: source, action: 'reverted', reason: removal === 'remove'
        ? 'recorded Pi package entry taken out; other entries of the package stay'
        : 'recorded Pi package entry is already absent; its record is released' });
      piRemovals.push([source, recorded]);
      removedPi.add(source);
    } catch (error) { unresolved(source, (error as Error).message); }
  }
  const isRetiredAgent = retiredAgentRecordCheck(env);
  for (const [key, record] of Object.entries(records) as [string, PathRecord][]) {
    // The host comes from the path as the install named it, so a linked ~/.claude still is `claude`.
    if ((opts.target !== 'both' && record.host !== opts.target) || seatAgents?.records[key]) continue;
    // The user keeps the file; the uninstall only releases the record.
    if (record.kind === 'user_managed') {
      if (opts.target === 'both') { removedSurfaces.add(key); pathReverts.set(key, { path: key, action: 'released' }); }
      continue;
    }
    if (record.host === 'bin') {
      items.push({ path: key, action: 'kept', reason: 'package-manager installation retained; remove separately after configuration cleanup' });
      continue;
    }
    try {
      if (record.host === 'antigravity') checkAntigravityRecordPath(key, env, paths);
      // The record is checked beneath its own host root, which a link can put outside HOME.
      const root = pathRecordRoot(env, key, record);
      if (root === null) throw new Error(`the record is outside the root of its host: ${key}`);
      recordRoots.set(key, root);
      // A record may own the final symlink, but never a symlinked parent directory.
      assertConfigurationPath(dirname(key), surfaceRoot(key));
      // The records of a dry-run migration are not in the ledger yet, so the plan reads them from `records`.
      const entry = planPathRevertEntry(hostConfigPaths(env), key, record, isRetiredAgent(key, record));
      const { action } = entry;
      if (action === 'kept_edited') { items.push(revertItem(entry)); continue; }
      pathReverts.set(key, entry);
      removedSurfaces.add(key);
      if (action === 'released') continue;
      remember(key); surfaceRemovals.push(key);
      items.push(action === 'restored'
        ? { path: key, action: 'restored', reason: 'unchanged transaction-owned file; the user file it replaced comes back from the vault' }
        : { path: key, action: record.baseline.state === 'known' && !record.baseline.existed ? 'restored' : 'reverted', reason: 'unchanged transaction-owned surface' });
    } catch (error) { unresolved(key, String((error as Error).message)); }
  }

  const revertsSeatAgents = seatAgents?.files.some(entry => entry.action !== 'kept_edited') === true;

  if (opts.target === 'both') {
    const path = join(home, '.repo-harness/config.json');
    try {
      assertConfigurationPath(path, home);
      if (existsSync(path)) {
        const data = object(read(path));
        if ('protectedHelperRuntime' in data || 'architecture' in data || 'refactor_recommendations' in data) {
          delete data.protectedHelperRuntime; delete data.architecture; delete data.refactor_recommendations;
          change(path, Object.keys(data).length ? `${JSON.stringify(data, null, 2)}\n` : null, 'rh helper/architecture configuration; data directories retained');
        }
      }
    } catch (error) { unresolved(path, String((error as Error).message)); }
    // Every repository ledger, also of a repository that left the registry: its exclude block goes by the ledger (#3080).
    const legacy = legacyRepositoryExcludesPath(env);
    if (lstatSync(legacy, { throwIfNoEntry: false })) unresolved(legacy, 'the repository exclude blocks of an earlier release are not imported yet; every block stays. Run rh update, then rh uninstall');
    else for (const ledger of repositoryLedgers(env)) {
      let files: string[] = [ledger.ledger];
      try {
        files = Object.keys((opts.dryRun ? readProjectedLedger : readLedger)(ledger).files);
        if (!files.length) continue;
        const gate = openRepositoryFileGate(env, ledger);
        const preview = gate.revert({ dryRun: true });
        for (const entry of preview) if (entry.action !== 'released') items.push(revertItem(entry));
        repositoryReverts.push({ gate, preview, ledger: ledger.ledger });
      } catch (error) { unresolved(files.join(', '), `${String((error as Error).message)}; the block and its record stay`); }
    }
  }

  for (const entry of seatAgents?.files ?? []) {
    if (entry.action === 'kept_edited') items.push(revertItem(entry));
  }

  const statePath = installProfileStatePath(env);
  // A retired state drops every path record that the gate revert leaves (the preserved `bin` entries); a partial run keeps them for a retry or the other host.
  let retireRecords = false;
  const recordsDigest = pathRecordsDigest(records);
  if (state) {
    const pendingPi = [...piPackages.keys()].filter((source) => !removedPi.has(source));
    if (opts.target === 'both' && !pendingPi.length && !blocking(items)) {
      // The state and remaining claims go after the seat-agent file operations.
      remember(statePath);
      retireRecords = true;
    }
  }
  // After the retirement check: a tool that stays does not keep the install state; a failed tool read sets the exit code.
  let tools: ToolPlan = { items: [], released: [], removal: [] };
  try { tools = planTools(env, gate, opts); } catch (error) { unresolved(hostConfigPaths(env).ledger, String((error as Error).message)); }
  items.push(...tools.items);
  const repositories = planRepositories(env, opts);
  items.push(...repositories.items);
  const unfinished = [...repositories.restores];
  /** After a failure the plan of a repository proves nothing: only a file that is gone is certain. */
  const withdrawPlanned = (plan: RepositoryRestorePlan): void => {
    for (const { path, action } of plan.entries) {
      const index = items.findIndex((item) => item.path === path && (item.action === 'reverted' || item.action === 'restored'));
      if (index !== -1 && (action !== 'removed' || existsSync(path))) items[index] = { path, action: 'unresolved', reason: 'rh stopped before it finished this repository; check this file' };
    }
  };
  items.push({ path: join(home, '.repo-harness'), action: 'kept', reason: 'archives, runtime history and the MCP config retained; third-party packages/plugins retained' });
  // The records of another tool's installer cover only what its measurement proved (#2852).
  if (piPackages.size || hostPaths.includes(lock.path)) {
    items.push({ path: hostConfigPaths(env).ledger, action: 'note', reason: `installer writes outside the declared sets are not verified, and rh claims nothing there: ${UNVERIFIED_INSTALLER_RANGES.join('; ')}` });
  }

  let committed = opts.dryRun === true;
  let directoriesSettled = committed;
  if (!opts.dryRun) {
    try {
      for (const [path, expected] of originals) {
        assertConfigurationPath(dirname(path), surfaceRoot(path));
        if (fingerprint(path) !== expected) throw new Error(`configuration changed after preview: ${path}`);
      }
      // A failed Pi entry removal stops before the ownership ledger is written.
      for (const [source, recorded] of piRemovals) removePiPackage(source, recorded, env);
      const surfaces = [...removedSurfaces];
      if ((surfaces.length || revertsSeatAgents || retireRecords) && pathRecordsDigest(selectUninstallRecords(state, readPathRecords(env))) !== recordsDigest) throw new Error(`configuration changed after preview: ${paths.ledger}`);
      // Hold retired recovery records even if a target disappears between preview and apply.
      const retired = surfaces.filter(key => isRetiredAgent(key, records[key]!));
      const active = surfaces.filter(key => !isRetiredAgent(key, records[key]!));
      if ((active.length && !sameRevert(gate.revertPaths(active), active.map(key => pathReverts.get(key)!)))
        || (retired.length && !sameRevert(gate.revertPaths(retired, { retire: true }), retired.map(key => pathReverts.get(key)!)))) {
        throw new Error(`configuration changed after preview: ${surfaces.join(', ')}`);
      }
      for (const [path, content] of writes) {
        assertConfigurationPath(path, surfaceRoot(path));
        if (path === globalConfigurationPath(env)) {
          mutateGlobalConfiguration(env, () => ({ config: content === null ? null : object(content), value: undefined }), { runtimeLock: opts.runtimeLock });
        } else if (content === null) { if (existsSync(path)) unlinkSync(path); }
        else writePrivateConfiguration(path, content, surfaceRoot(path));
      }
      if (hostPaths.length && !sameRevert(gate.revert(hostPaths), hostRevert)) throw new Error(`configuration changed after preview: ${hostPaths.join(', ')}`);
      for (const { gate: repository, preview, ledger } of repositoryReverts) if (!sameRevert(repository.revert(), preview)) throw new Error(`configuration changed after preview: ${ledger}`);
      if (tools.released.length && JSON.stringify(gate.releaseAbsentTools(userPathPort(env, hostConfigPaths(env).harness))) !== JSON.stringify(tools.released)) {
        throw new Error(`configuration changed after preview: ${hostConfigPaths(env).ledger}`);
      }
      if (tools.removal.length) {
        // A failed removal replaces the planned `removed` item of its entry; a created directory has no planned item.
        for (const failure of removeTools(env, userPathPort(env, hostConfigPaths(env).harness), tools.removal)) {
          const item: UninstallItem = { path: failure.path, action: 'unresolved', reason: `${failure.tool}: ${failure.reason}` };
          const index = items.findIndex((planned) => planned.path === failure.path && planned.reason.startsWith(`${failure.tool}: `));
          if (index === -1) items.push(item); else items[index] = item;
        }
      }
      while (unfinished.length) {
        const { repository, plan } = unfinished[0]!;
        // One repository that changed keeps its own records; it stops no other one.
        try { if (!sameRevert(revertRepositoryPaths(env, repository, plan), plan.entries)) throw new Error('the repository changed after the preview'); }
        catch (error) { withdrawPlanned(plan); unresolved(repository.worktree, (error as Error).message); }
        unfinished.shift();
      }
      let antigravityRoots: { readonly skills: string; readonly agents: string } | null = null;
      const isAntigravityManagedParent = (parent: string): boolean => {
        if (opts.target !== 'antigravity' && opts.target !== 'both') return false;
        const leaf = basename(parent).toLowerCase();
        if (leaf !== 'skills' && leaf !== 'agents') return false;
        antigravityRoots ??= {
          skills: antigravitySkillsDirHostPath(env, paths),
          agents: antigravityAgentsDirHostPath(env, paths),
        };
        return antigravityDirMatches(antigravityRoots.skills, parent) || antigravityDirMatches(antigravityRoots.agents, parent);
      };
      for (const path of [...originals.keys()]) {
        const parent = dirname(path);
        // Antigravity skills and agents directories are managed only through gate.revertPaths + ledger.directories,
        // so pre-existing user ~/.gemini/config/{skills,agents} directories stay even when empty.
        if (isAntigravityManagedParent(parent)) continue;
        // Never remove a host root or history tree; only now-empty managed leaf containers.
        if (['skills', 'rules', 'agents'].includes(parent.split('/').at(-1) ?? '') && lstatSync(parent, { throwIfNoEntry: false })?.isDirectory() && readdirSync(parent).length === 0) rmdirSync(parent);
      }
      const finishUninstall = () => {
        if (!retireRecords) return;
        writePathRecords(env, {});
        assertConfigurationPath(statePath, home);
        if (existsSync(statePath)) unlinkSync(statePath);
      };
      if (seatAgents && revertsSeatAgents) {
        const plan = seatAgents;
        const cleanup = withHostConfigTransaction(env, undefined, transaction => {
          const cleanup = applyAntigravitySeatAgentRetirement(plan, env, transaction);
          finishUninstall();
          return cleanup;
        }, undefined, { runtimeLock: opts.runtimeLock!, snapshotPaths: retireRecords ? [paths.ledger, statePath] : [paths.ledger] });
        committed = true;
        cleanup();
        directoriesSettled = true;
      } else {
        finishUninstall();
        committed = true;
      }
    } catch (error) { for (const { plan } of unfinished) withdrawPlanned(plan); unresolved(home, `uninstall incomplete: ${String((error as Error).message)}`); }
  }
  if (seatAgents) items.push(...seatAgentUninstallItems(seatAgents, committed, directoriesSettled));
  if (committed && retireRecords) items.push({ path: statePath, action: 'reverted', reason: 'install state retired' });
  return result();
  function result(): UninstallResult { return uninstallResult(items, opts.dryRun === true); }
}
