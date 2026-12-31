/**
 * The global runtime host transactions: install bootstrap, selection
 * projection, update refresh and their rollback. They load the architecture
 * plugin code lazily, so this module stays with the composition root.
 */
import { randomBytes } from 'crypto';
import { existsSync, lstatSync } from 'fs';
import { createInterface } from 'readline/promises';
import { assertOverridesCarried, formatHostConfigPreview, previewHostConfig, previewRuntimeBlocks, resolveOverrides } from './commands/install';
import { formatRetiredPiProviderPreview, planPiPackage, planRetiredPiProvider } from './installer/pi-package';
import { retireClaudeHookAdapters } from './installer/install-profile';
import { assertCodegraphRetirementGate, freshCodegraphHosts, recordFreshHostCodegraphMarkers, recordMarkersBeforeSetup, recordedCodegraphRetirementHosts, runtimeCodegraphGateHosts } from './installer/codegraph-retirement';
import { prepareHostState, withHostStateLock } from './installer/host-state';
import { adoptReleasedHooks } from './installer/released-hook-adoption';
import { requireHome } from '../effects/repo-harness-home';
import { parsePluginList, selectionLabel, type PluginId, type PluginSelection } from '../core/skill-surface/plugin-manifest';
import { registerArchitecturePorts } from '../core/architecture/contracts';
import { reconciledByCandidate, runGlobalRuntimeSetup, type GlobalRuntimeOptions, type GlobalRuntimeResult } from './commands/global-runtime';
import { parseReportLanguageFlag } from './installer/global-context';
import { publishCandidateReconciliationCapability } from './commands/candidate-reconciliation';
import { sha256Prefixed } from '../core/evidence/sha256';
import { windowsProtectedHelperConfigPath } from '../effects/runtime/protected-helper-platform';
import { providerSkillLock } from '../effects/host-skill-roots';
import { withHostConfigFileTransaction } from '../effects/host-config/transaction-files';
import type { CodegraphRetirementHost } from '../core/host-config/types';
import { hostConfigPaths, readLedger } from '../effects/host-config/store';
import { applyInstallSelection, assertArchitecturePolicySelection, beginInstallHostTransaction, commitInstallHostTransaction, formatPiPackageSwitchPreview, formatRetiredPluginSkillPreview, planPiPackageSwitch, planSkillSync, previewRetiredPluginSkills, installProfileTransactionPaths, planInstallSelection, prepareInstallSelectionSwitch, readInstallState, requireInstallState, resolveRecordedSelection, rollbackInstallHostTransaction, withHostConfigTransaction, type InstallState, type SelectionResolution } from './installer/install-profile';
import { commandPluginRepairLines, keptPluginLine, notAddedPluginLine, skippedPluginLine } from './installer/selection-lines';
import { CLOUD_PROFILE_PLUGINS, enabledPlugins, parseInstallProfile, type InstallProfile } from '../effects/host-config/install-state';
import { antigravitySeatAgentUpdateItems, applyAntigravitySeatAgentRetirement, planAntigravitySeatAgentUpdate } from './installer/targets/antigravity';
import { type ExclusiveDirectoryLockHandle } from '../effects/locking/exclusive-directory-lock';
import type { RuntimeTransactionContext } from '../effects/locking/runtime-transaction-lock';
import { assertTarget } from './commands/validators';
import type { InstallTargetSpec } from './commands/install';

let architectureRegistered = false;

/**
 * Loads and registers the architecture providers, once. The root calls it
 * only for a selected plugin: at start for the recorded selection, and in
 * install, update and candidate reconciliation when their plugin set adds
 * it. In-process tests of a selected plugin call it too.
 */
export function registerArchitecturePlugin(): void {
  if (architectureRegistered) return;
  const { ARCHITECTURE_PROVIDERS } = require('../effects/architecture/providers') as typeof import('../effects/architecture/providers');
  const { ARCHITECTURE_SETUP_PROVIDER } = require('./commands/architecture-setup') as typeof import('./commands/architecture-setup');
  registerArchitecturePorts({ ...ARCHITECTURE_PROVIDERS, setup: ARCHITECTURE_SETUP_PROVIDER });
  architectureRegistered = true;
}

export interface GlobalRuntimeCommandOptions {
  target: string;
  cli?: boolean;
  syncSkill?: boolean;
  hooks?: string | false;
  externalSkills?: boolean;
  reportLanguage?: string;
  json?: boolean;
  /** `--plugins a,b` gives a string; `--no-plugins` gives false; neither gives undefined. */
  plugins?: string | false;
  /** `--profile local|cloud`; undefined keeps the recorded profile. */
  profile?: string;
  dryRun?: boolean;
  /** Each `--override <path>#<selector>`, in order. */
  override?: string[];
}

/** Minimal duck-typed slice of `Command` so tests can fake option-value sourcing without constructing a real commander `Command`. */
export interface OptionSourceLookup {
  getOptionValueSource(key: string): string | undefined;
}

export interface ResolveOptionalRuntimeDepsOptions {
  interactive: boolean;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

/**
 * Resolve the user-selectable optional dependency (external skills) for the
 * `install` global runtime bootstrap.
 *
 * Non-interactive (non-TTY, or `--json`): mutable external skills follow the
 * command's explicit/default option value.
 *
 * Interactive: when not explicitly passed on the CLI (i.e. its option value
 * source isn't `'cli'`), prompt; Enter/`n` skips it, `y` installs it. Explicit
 * flags are honored without prompting.
 */
export async function resolveOptionalRuntimeDeps(
  rawOpts: GlobalRuntimeCommandOptions,
  cmd: OptionSourceLookup | undefined,
  opts: ResolveOptionalRuntimeDepsOptions,
): Promise<{ externalSkills: boolean }> {
  let externalSkills = rawOpts.externalSkills === true;
  if (!opts.interactive) return { externalSkills };

  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const rl = createInterface({ input, output, terminal: false });
  try {
    if (cmd?.getOptionValueSource('externalSkills') !== 'cli') {
      const answer = (await rl.question('Install external skills (Mermaid, cross-review)? [y/N]: ')).trim().toLowerCase();
      output.write('\n');
      externalSkills = answer === 'y' || answer === 'yes';
    }
  } finally {
    rl.close();
  }
  return { externalSkills };
}

/** A selection on its way into a host transaction: its kind, the setup set (`run`) and the recorded set (`record`). */
interface TransactionSelection {
  readonly selection: PluginSelection;
  readonly run: readonly PluginId[];
  readonly record: readonly PluginId[];
}

/**
 * The hook adoption commits on its own, so its records stay after a rollback. Commit the CodeGraph markers of the fresh
 * hosts that it recorded: the gate of the next run refuses a recorded host without a marker.
 */
function adoptHooksOfFreshHosts(env: NodeJS.ProcessEnv, freshHosts: readonly CodegraphRetirementHost[], runtimeLock: RuntimeTransactionContext): void {
  adoptReleasedHooks(env);
  const paths = hostConfigPaths(env);
  if (recordedCodegraphRetirementHosts(env, paths, readLedger(paths), freshHosts).length === 0) return;
  withHostConfigTransaction(env, undefined, () => recordFreshHostCodegraphMarkers(env, freshHosts), undefined, { runtimeLock, snapshotPaths: [paths.ledger] });
}

export function runTransactionalSelectionProjection(
  selected: TransactionSelection,
  options: GlobalRuntimeOptions,
  commitState: (transaction: ReturnType<typeof beginInstallHostTransaction>, result: GlobalRuntimeResult) => InstallState,
): { result: GlobalRuntimeResult; state: InstallState | null } {
  const plugins = selected.run;
  const transactionEnv = runtimeHostTransactionEnv(options.env);
  // An invalid XDG_STATE_HOME must fail before the lock creates transaction state.
  providerSkillLock(transactionEnv.HOME!, transactionEnv);
  return withHostStateLock(transactionEnv, (lock) => {
    const profile = options.profile ?? readInstallState(transactionEnv)?.profile ?? 'local';
    if (profile === 'cloud') retireClaudeHookAdapters(transactionEnv, true);
    // The preparation and the hook adoption commit on their own before the snapshot, so a rollback keeps them.
    const gateHosts = runtimeCodegraphGateHosts(options.target ?? 'both');
    assertCodegraphRetirementGate(transactionEnv, gateHosts, { profile });
    const freshHosts = freshCodegraphHosts(transactionEnv, gateHosts);
    prepareHostState(transactionEnv);
    if (profile === 'local' && options.hostAdapters !== false) adoptHooksOfFreshHosts(transactionEnv, freshHosts, lock);
    const transaction = beginInstallHostTransaction(runtimeHostMutationPaths(transactionEnv), transactionEnv, { runtimeLock: lock });
    const rollback = (cause: unknown) => rollbackRuntimeTransaction(transaction, cause);
    let result: GlobalRuntimeResult;
    try {
      withHostConfigFileTransaction(transaction.backup_root, () => {
        recordMarkersBeforeSetup(transactionEnv, freshHosts);
        prepareInstallSelectionSwitch(selected.record, transactionEnv, transaction.backup_root, profile);
      });
      if (plugins.includes('architecture')) registerArchitecturePlugin();
      result = runGlobalRuntimeSetup({ ...options, profile, plugins, runtimeLock: lock, transaction: transaction.backup_root });
    } catch (error) {
      rollback(error);
      throw error;
    }
    if (result.exitCode !== 0) {
      rollback(new Error(`install failed: ${result.stderr || result.lines.join('; ') || `exit ${result.exitCode}`}`));
      return { result, state: null };
    }
    try {
      commitState(transaction, result);
      const state = requireInstallState(transactionEnv);
      commitInstallHostTransaction(transaction);
      return { result, state };
    } catch (error) {
      rollback(error);
      throw error;
    }
  });
}

export function refusedPaths(result: GlobalRuntimeResult): string[] {
  return result.steps.flatMap(step => step.refused_path ? [step.refused_path] : []);
}

/** Restore the snapshot bytes only. A failed restore keeps both errors. */
function restoreTransactionBytes(transaction: ReturnType<typeof beginInstallHostTransaction>, cause: unknown): void {
  try { rollbackInstallHostTransaction(transaction); } catch (restoreError) {
    throw new AggregateError([cause, restoreError], `runtime transaction failed and its restore failed: ${[cause, restoreError].map(item => (item instanceof Error ? item.message : String(item))).join('; ')}`);
  }
}

/** The ledger rollback also takes out a Pi package entry that the transaction recorded. */
function rollbackRuntimeTransaction(transaction: ReturnType<typeof beginInstallHostTransaction>, cause: unknown): void {
  const failures: unknown[] = [];
  try { rollbackInstallHostTransaction(transaction); } catch (error) { failures.push(error); }
  if (failures.length) {
    const errors = [cause, ...failures];
    throw new AggregateError(errors, `runtime transaction failed and compensation was incomplete: ${errors.map(error => error instanceof Error ? error.message : String(error)).join('; ')}`);
  }
}

function runtimeHostTransactionEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const home = requireHome(env ?? process.env);
  return {
    ...process.env,
    ...env,
    HOME: home,
  };
}

function runtimeHostMutationPaths(env: NodeJS.ProcessEnv): readonly string[] {
  const paths = [...installProfileTransactionPaths(env)];
  if (process.platform === 'win32') paths.push(windowsProtectedHelperConfigPath());
  return [...new Set(paths)];
}

function candidateHandoffContext(
  transaction: ReturnType<typeof beginInstallHostTransaction>,
  lock: ExclusiveDirectoryLockHandle,
): NonNullable<GlobalRuntimeOptions['candidateHandoff']> {
  const context = {
    transactionId: sha256Prefixed(transaction.backup_root),
    transactionBackupRoot: transaction.backup_root,
    parentToken: randomBytes(32).toString('hex'),
  };
  publishCandidateReconciliationCapability({
    transactionId: context.transactionId,
    transactionBackupRoot: context.transactionBackupRoot,
    parentToken: context.parentToken,
    parentPid: process.pid,
    lockPath: lock.lockPath,
    lockOwnerToken: lock.ownerToken,
  });
  return context;
}

export function runTransactionalRuntimeRefresh(
  options: GlobalRuntimeOptions,
  setup: (options: GlobalRuntimeOptions) => GlobalRuntimeResult = (setupOptions) => runGlobalRuntimeSetup(setupOptions),
  preflight?: (env: NodeJS.ProcessEnv, plugins: readonly PluginId[]) => void,
): GlobalRuntimeResult {
  const transactionEnv = runtimeHostTransactionEnv(options.env);
  // An invalid XDG_STATE_HOME must fail before the lock creates transaction state.
  providerSkillLock(transactionEnv.HOME!, transactionEnv);
  return withHostStateLock(transactionEnv, (lock) => {
    const profile = options.profile ?? readInstallState(transactionEnv)?.profile ?? 'local';
    if (profile === 'cloud') retireClaudeHookAdapters(transactionEnv, true);
    // The preparation and the hook adoption commit on their own before the snapshot, so a rollback keeps them.
    const gateHosts = runtimeCodegraphGateHosts(options.target ?? 'both');
    assertCodegraphRetirementGate(transactionEnv, gateHosts, { profile });
    const freshHosts = freshCodegraphHosts(transactionEnv, gateHosts);
    prepareHostState(transactionEnv);
    let plugins: readonly PluginId[];
    // Null when the caller passes its own plugin set; then the recorded state does not change.
    let recordedSelection: { readonly state: InstallState; readonly resolved: SelectionResolution } | null = null;
    if (options.plugins !== undefined) plugins = options.plugins;
    else {
      const state = requireInstallState(transactionEnv);
      const resolved = resolveRecordedSelection(state, options.target ?? 'both', transactionEnv, {
        partial: options.syncSkill === false || options.hostAdapters === false,
      });
      recordedSelection = { state, resolved };
      plugins = resolved.run;
    }
    assertArchitecturePolicySelection(options.cwd ?? process.cwd(), plugins, transactionEnv);
    preflight?.(transactionEnv, plugins);
    if (profile === 'local' && options.hostAdapters !== false) adoptHooksOfFreshHosts(transactionEnv, freshHosts, lock);
    if (plugins.includes('architecture')) registerArchitecturePlugin();
    const retirement = options.updateMode ? planAntigravitySeatAgentUpdate(options.target ?? 'both', transactionEnv) : undefined;
    const transaction = beginInstallHostTransaction(runtimeHostMutationPaths(transactionEnv), transactionEnv, { runtimeLock: lock });
    let result: GlobalRuntimeResult;
    let cleanup: (() => void) | undefined;
    try {
      cleanup = retirement && applyAntigravitySeatAgentRetirement(retirement, transactionEnv, transaction.backup_root);
      result = withHostConfigFileTransaction(transaction.backup_root, () => {
        recordMarkersBeforeSetup(transactionEnv, freshHosts);
        return setup({ ...options, profile, plugins, runtimeLock: lock, transaction: transaction.backup_root, candidateHandoff: candidateHandoffContext(transaction, lock) });
      });
    } catch (error) {
      rollbackRuntimeTransaction(transaction, error);
      throw error;
    }
    // After a candidate handoff the parent reads and writes no install state: the candidate
    // version may record plugins that this version does not know. A failure restores bytes only.
    const byCandidate = reconciledByCandidate(result);
    if (result.exitCode !== 0) {
      const cause = new Error(`runtime refresh failed: ${result.stderr || result.lines.join('; ') || `exit ${result.exitCode}`}`);
      if (byCandidate) restoreTransactionBytes(transaction, cause);
      else rollbackRuntimeTransaction(transaction, cause);
      return result;
    }
    try {
      if (!byCandidate) {
        if (recordedSelection !== null) {
          const { state, resolved } = recordedSelection;
          if (selectionChanged(state, resolved)) {
            applyInstallSelection(state.selection, resolved.record, transactionEnv, new Date(), transaction, {
              kept: resolved.kept.map(entry => entry.id), refused: refusedPaths(result),
            });
          }
          result = { ...result, lines: [...selectionLines(resolved), ...commandPluginRepairLines(state.selection), ...result.lines] };
        }
      }
      commitInstallHostTransaction(transaction);
    } catch (error) {
      if (byCandidate) restoreTransactionBytes(transaction, error);
      else rollbackRuntimeTransaction(transaction, error);
      throw error;
    }
    cleanup?.();
    const lines = formatHostConfigPreview({ items: antigravitySeatAgentUpdateItems(retirement), unplanned: [], notListed: [] });
    return lines.length === 0 ? result : {
      ...result,
      lines: [...result.lines, ...lines],
      stdout: [result.stdout, ...lines].filter(Boolean).join('\n'),
    };
  });
}

/** True when the resolved record set differs from the recorded plugin ids, so the state must commit it. */
function selectionChanged(state: InstallState, resolved: SelectionResolution): boolean {
  return resolved.record.join(',') !== enabledPlugins(state).join(',');
}

export function selectionLines(resolved: Pick<SelectionResolution, 'skipped' | 'kept'> & { readonly notAdded?: readonly PluginId[] }): string[] {
  return [
    ...resolved.skipped.map(skippedPluginLine),
    ...resolved.kept.map(keptPluginLine),
    ...(resolved.notAdded ?? []).map(notAddedPluginLine),
  ].map(line => `[plugins] ${line}`);
}

/**
 * The selection that an install records. `--plugins` selects exactly its ids,
 * `--no-plugins` core only, and neither `all`. The cloud profile records its
 * fixed plugin set for the Claude host only, and refuses a plugin flag.
 */
export function installSelection(profile: InstallProfile, target: InstallTargetSpec, plugins: string | false | undefined): PluginSelection {
  if (profile === 'cloud') {
    if (target !== 'claude') throw new Error(`--profile cloud requires --target claude, not --target ${target}`);
    if (plugins !== undefined) throw new Error(`--profile cloud selects the plugins ${CLOUD_PROFILE_PLUGINS.join(',')}; remove --plugins or --no-plugins`);
    return CLOUD_PROFILE_PLUGINS;
  }
  return plugins === false ? [] : plugins === undefined ? 'all' : parsePluginList(plugins);
}

export async function runGlobalRuntimeBootstrap(
  rawOpts: GlobalRuntimeCommandOptions,
  cmd?: OptionSourceLookup,
): Promise<never> {
  const target = assertTarget(rawOpts.target, 'install');
  const current = readInstallState(process.env);
  const profile = rawOpts.profile === undefined ? current?.profile ?? 'local' : parseInstallProfile(rawOpts.profile);
  assertCodegraphRetirementGate(process.env, runtimeCodegraphGateHosts(target), { profile });
  const hostAdapters = profile === 'cloud' || rawOpts.hooks === false ? null : target;
  const overrides = resolveOverrides(rawOpts.override ?? [], process.env);
  assertOverridesCarried(hostAdapters, overrides, process.env);
  const selection = installSelection(profile, target, rawOpts.plugins);
  const cloudRetirement = profile === 'cloud' ? retireClaudeHookAdapters(process.env, true) : undefined;
  const resolved = resolveRecordedSelection({ selection, plugins: current?.plugins ?? [] }, target);
  const { run: plugins, record } = resolved;
  assertArchitecturePolicySelection(process.cwd(), plugins);
  const basePlan = planInstallSelection(selection, resolved, current, process.env, profile);
  const plan = { ...basePlan,
    pi_package: planPiPackage(basePlan.pi_package.source, plugins.includes('pi') && target === 'both' && rawOpts.hooks !== false),
    skill_projections: rawOpts.syncSkill === false ? [] : basePlan.skill_projections.filter(projection => projection.host !== 'pi' || target === 'both'),
  };
  if (rawOpts.dryRun === true) {
    const fromSync = rawOpts.syncSkill === false ? [] : planSkillSync(plugins, process.env, undefined, undefined, profile).retired;
    const retiredPluginSkills = previewRetiredPluginSkills(process.env);
    // On an installed host the plugin switch runs first, so it decides on the recorded Pi entries, not the retirement.
    const piSwitch = current === null ? [] : planPiPackageSwitch(record, process.env);
    const retiredPiProvider = piSwitch.length ? [] : planRetiredPiProvider(process.env);
    const removedDanglingSkillLinks = [...new Set([...fromSync, ...retiredPluginSkills])]
      .filter(path => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() && !existsSync(path));
    const adapters = previewHostConfig(hostAdapters, overrides, process.env);
    const blocks = previewRuntimeBlocks(target, plugins.includes('pi'), process.env, false,
      rawOpts.reportLanguage === undefined ? undefined : parseReportLanguageFlag(rawOpts.reportLanguage));
    const hostConfig = { ...adapters, items: [...(cloudRetirement?.items ?? adapters.items), ...blocks] };
    if (rawOpts.json === true) console.log(JSON.stringify({ ...plan, profile, removedDanglingSkillLinks, removed_plugin_skills: retiredPluginSkills, released_pi_packages: retiredPiProvider, switched_pi_packages: piSwitch.map(({ source, action }) => ({ source, action })), host_config: hostConfig }, null, 2));
    else {
      console.log(`[profile] ${profile}`);
      console.log(`[plugins] selection=${selectionLabel(selection)}`);
      console.log(`[plugins] requested=${record.join(',') || '(core only)'} current=${plan.current_plugins === null ? 'none' : plan.current_plugins.join(',') || '(core only)'}`);
      console.log(`[plugins] install=${plan.install.join(',') || '(none)'}`);
      console.log(`[plugins] keep=${plan.keep.join(',') || '(none)'}`);
      console.log(`[plugins] remove=${plan.remove.join(',') || '(none)'}`);
      for (const line of selectionLines(resolved)) console.log(line);
      for (const link of removedDanglingSkillLinks) console.log(`[sync-installed] would remove dangling skill symlink: ${link}`);
      for (const line of formatRetiredPluginSkillPreview(retiredPluginSkills.filter(path => !removedDanglingSkillLinks.includes(path)))) console.log(line);
      for (const line of [...formatPiPackageSwitchPreview(piSwitch), ...formatRetiredPiProviderPreview(retiredPiProvider)]) console.log(line);
      for (const line of formatHostConfigPreview(hostConfig)) console.log(line);
    }
    process.exit(0);
  }
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true && rawOpts.json !== true;
  // Mermaid is core and fetched by default.
  const selectedDefaults = {
    externalSkills: cmd?.getOptionValueSource('externalSkills') === 'cli'
      ? rawOpts.externalSkills !== false
      : true,
  };
  const { externalSkills } = interactive
    ? await resolveOptionalRuntimeDeps({
        ...rawOpts,
        externalSkills: selectedDefaults.externalSkills,
      }, cmd, { interactive })
    : selectedDefaults;
  const transaction = runTransactionalSelectionProjection({ selection, run: plugins, record }, {
    target,
    profile,
    installCli: rawOpts.cli !== false,
    syncSkill: rawOpts.syncSkill !== false,
    hostAdapters: rawOpts.hooks !== false,
    externalSkills,
    reportLanguage: rawOpts.reportLanguage === undefined ? undefined : parseReportLanguageFlag(rawOpts.reportLanguage),
    overrides,
  }, (transaction, result) => (
    applyInstallSelection(
      selection,
      record,
      process.env,
      new Date(),
      transaction,
      { kept: resolved.kept.map(entry => entry.id), refused: refusedPaths(result), profile },
    ).state
  ));
  const result = transaction.result;
  const installed = transaction.state;
  if (rawOpts.json === true) {
    console.log(JSON.stringify({ ...result, install_plan: plan, installed_state: installed }, null, 2));
  } else {
    console.log(`[profile] ${profile}`);
    console.log(`[plugins] ${record.join(',') || '(core only)'}`);
    for (const line of selectionLines(resolved)) console.log(line);
    for (const line of result.lines) console.log(line);
  }
  process.exit(result.exitCode);
}
