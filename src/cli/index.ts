#!/usr/bin/env bun
/**
 * repo-harness CLI entry.
 *
 * Wires commander.js to the global runtime bootstrap, repo-local update,
 * hook adapter, status, doctor, migrate, security, and tool command bodies.
 */

import { Command, CommanderError } from 'commander';
import { resolve } from 'path';
import { CLI_NAME } from '../core/skill-surface/cli-name';
import type { RuntimeTransactionContext } from '../effects/locking/runtime-transaction-lock';
import type { InstallCommandOptions, InstallCommandResult } from './commands/install';
import type { PluginId } from '../core/skill-surface/plugin-manifest';
import type { DoctorPorts } from './commands/doctor';
import type { RetentionPorts } from './commands/retention';
import type { ReportLanguageFlag } from './installer/global-context';
import type { InstallProfile } from '../effects/host-config/install-state';
import type { GlobalRuntimeCommandOptions } from './runtime-transaction';

function createCliDeps() {
  const { buildStrategyCommand } = require('./commands/strategy') as typeof import('./commands/strategy');
  const { globalRuntimeScope, withRuntimeTransactionLock } = require('../effects/locking/runtime-transaction-lock') as typeof import('../effects/locking/runtime-transaction-lock');
  const { hostConfigPaths } = require('../effects/host-config/store') as typeof import('../effects/host-config/store');
  const { assertOverridesCarried, formatHostConfigPreview, hasRecordedAntigravityState, previewHostConfig, resolveOverrides, runInstall, runUninstall } = require('./commands/install') as typeof import('./commands/install');
  const { adapterCodegraphGateHosts, assertCodegraphRetirementGate, migrateInstallState, recordFreshHostCodegraphMarkers, runtimeCodegraphGateHosts } = require('./installer/install-state-migration') as typeof import('./installer/install-state-migration');
  const { PLUGIN_IDS } = require('../core/skill-surface/plugin-manifest') as typeof import('../core/skill-surface/plugin-manifest');
  const { writeAllSync } = require('../effects/write-all-sync') as typeof import('../effects/write-all-sync');
  const { runInit } = require('./commands/init') as typeof import('./commands/init');
  const { CLI_VERSION, formatStatus, runStatus } = require('./commands/status') as typeof import('./commands/status');
  const { formatDoctor, runDoctor } = require('./commands/doctor') as typeof import('./commands/doctor');
  const { buildSetupCommand } = require('./commands/setup-check') as typeof import('./commands/setup-check');
  const { buildReviewCommand } = require('./commands/review') as typeof import('./commands/review');
  const { buildUpgradeCommand } = require('./commands/upgrade-command') as typeof import('./commands/upgrade-command');
  const { assertPluginCommandSelected, declareArchitectureSelection, pluginSelected, readRecordedSelection, recordedPlugins, recordedProfile } = require('./installer/architecture-selection') as typeof import('./installer/architecture-selection');
  const { assertCommandRunsInEnvironment, declareCommandEnvironment, localOnlyCommandPaths } = require('./installer/command-environment') as typeof import('./installer/command-environment');
  const { buildHerdrCommand } = require('./commands/herdr') as typeof import('./commands/herdr');
  const { buildEventsCommand } = require('./commands/events') as typeof import('./commands/events');
  const { buildCapabilityCommand } = require('./commands/capability') as typeof import('./commands/capability');
  const { buildDocsCommand } = require('./commands/docs') as typeof import('./commands/docs');
  const { buildConfigCommand } = require('./commands/config') as typeof import('./commands/config');
  const { buildMcpCommand } = require('./commands/mcp') as typeof import('./commands/mcp');
  const { buildRunCommand } = require('./commands/run') as typeof import('./commands/run');
  const { buildVerifyCommand } = require('./commands/verify') as typeof import('./commands/verify');
  const { buildStateCommand } = require('./commands/state') as typeof import('./commands/state');
  const { buildPublicationCommand } = require('./commands/publication') as typeof import('./commands/publication');
  const { buildAutopilotCommand, buildOwnerCommand } = require('./commands/autopilot') as typeof import('./commands/autopilot');
  const { buildBoardCommand } = require('./commands/board') as typeof import('./commands/board');
  const { advisorTimerDoctorCheck } = require('../effects/board/advisor-timer') as typeof import('../effects/board/advisor-timer');
  const { ADVISOR_TIMER_START_TIMEOUT_MS } = require('../effects/board/advisor-timer-shared') as typeof import('../effects/board/advisor-timer-shared');
  const { attentionWatchDoctorCheck } = require('../effects/board/attention-watch') as typeof import('../effects/board/attention-watch');
  const { readLocalRepositoryId } = require('../effects/board/collect-github') as typeof import('../effects/board/collect-github');
  const { isOwnerNotifyConfigured } = require('../effects/board/owner-inbox') as typeof import('../effects/board/owner-inbox');
  const { githubRemoteRepository } = require('../core/board/source') as typeof import('../core/board/source');
  const { advisorTimerHostPorts, attentionHostPorts, boardHostPorts } = require('../effects/terminal/herdr-board-ports') as typeof import('../effects/terminal/herdr-board-ports');
  const { buildFleetCommand } = require('./commands/fleet') as typeof import('./commands/fleet');
  const { buildBotsCommand } = require('./commands/bots') as typeof import('./commands/bots');
  const { buildOperatorCommand } = require('./commands/operator') as typeof import('./commands/operator');
  const { buildWorktreesCommand } = require('./commands/worktrees') as typeof import('./commands/worktrees');
  const { buildSeatsCommand } = require('./commands/seats') as typeof import('./commands/seats');
  const { buildCatchUpCommand } = require('./commands/catch-up') as typeof import('./commands/catch-up');
  const { buildQuotaCommand } = require('./commands/quota') as typeof import('./commands/quota');
  const { buildCapacityCommand } = require('./commands/capacity') as typeof import('./commands/capacity');
  const { buildRulesCommand } = require('./commands/rules') as typeof import('./commands/rules');
  const { buildArchCommand } = require('./commands/arch') as typeof import('./commands/arch');
  const { buildArchitectureDebtCommand } = require('./commands/architecture-debt') as typeof import('./commands/architecture-debt');
  const { buildArchitectureFitnessCommand, buildArchitectureSnapshotDiffCommand } = require('./commands/architecture-fitness') as typeof import('./commands/architecture-fitness');
  const { buildArchitectureProjectionCommand } = require('./commands/architecture-projection') as typeof import('./commands/architecture-projection');
  const { buildArchitectureSliceCommand } = require('./commands/architecture-slice') as typeof import('./commands/architecture-slice');
  const { buildModuleCommand } = require('./commands/module') as typeof import('./commands/module');
  const { buildRefactorCommand } = require('./commands/refactor') as typeof import('./commands/refactor');
  const { buildRetentionCommand } = require('./commands/retention') as typeof import('./commands/retention');
  const { MCP_AUDIT_LOG_RELATIVE_PATH } = require('../core/public-projections/mcp-audit-log') as typeof import('../core/public-projections/mcp-audit-log');
  const { TASK_INBOX_V2_RELATIVE_PATH } = require('../core/fleet/task-inbox-layout') as typeof import('../core/fleet/task-inbox-layout');
  const { formatSecurityScan, runSecurityScan } = require('./commands/security') as typeof import('./commands/security');
  const { MIN_BUN_VERSION, bunVersionIsSupported, installAntigravityRuntime, updateLeftoverSummary, updateRegisteredUpgradeSummary } = require('./commands/global-runtime') as typeof import('./commands/global-runtime');
  const { parseReportLanguageFlag, REPORT_LANGUAGE_FLAG_VALUES } = require('./installer/global-context') as typeof import('./installer/global-context');
  const { formatRetiredWazaHostSurfaceEntry, installStateStatus, previewWazaHostConfigRetirement, readInstallState, retireClaudeHookAdapters, retireWazaHostSurfaces, rollbackInstallSelection, withHostConfigTransaction } = require('./installer/install-profile') as typeof import('./installer/install-profile');
  const { CLOUD_PROFILE_PLUGINS, enabledPlugins, INSTALL_PROFILES } = require('../effects/host-config/install-state') as typeof import('../effects/host-config/install-state');
  const { antigravitySeatAgentUpdateItems, applyAntigravitySeatAgentRetirement, planAntigravitySeatAgentUpdate } = require('./installer/targets/antigravity') as typeof import('./installer/targets/antigravity');
  const { runAdoptionPlan } = require('./commands/adoption-plan') as typeof import('./commands/adoption-plan');
  const { buildCommandsCommand, recordCommandPlugin } = require('./commands/commands') as typeof import('./commands/commands');
  const { assertAdapterTarget, assertTarget, assertLocation, assertAdoptionMode } = require('./commands/validators') as typeof import('./commands/validators');
  const { installStateForPlanning, registerArchitecturePlugin, runGlobalRuntimeBootstrap, runTransactionalRuntimeRefresh, runTransactionalSelectionProjection } = require('./runtime-transaction') as typeof import('./runtime-transaction');
  const { runCandidateRuntimeReconciliation } = require('./candidate-runtime-reconciliation') as typeof import('./candidate-runtime-reconciliation');

  // The recorded selection, read once per process. Core reaches the architecture code only through the ports.
  const recordedSelection = readRecordedSelection();
  if (pluginSelected(recordedSelection, 'architecture')) registerArchitecturePlugin();
  else declareArchitectureSelection(recordedSelection);

  return {
    buildStrategyCommand, globalRuntimeScope, withRuntimeTransactionLock, hostConfigPaths,
    assertOverridesCarried, formatHostConfigPreview, hasRecordedAntigravityState, previewHostConfig, resolveOverrides, runInstall, runUninstall,
    adapterCodegraphGateHosts, assertCodegraphRetirementGate, migrateInstallState, recordFreshHostCodegraphMarkers, runtimeCodegraphGateHosts,
    PLUGIN_IDS, writeAllSync, runInit, CLI_VERSION, formatStatus, runStatus, formatDoctor, runDoctor,
    buildSetupCommand, buildReviewCommand, buildUpgradeCommand,
    assertPluginCommandSelected, declareArchitectureSelection, pluginSelected, readRecordedSelection, recordedPlugins, recordedProfile,
    assertCommandRunsInEnvironment, declareCommandEnvironment, localOnlyCommandPaths,
    buildHerdrCommand, buildEventsCommand, buildCapabilityCommand, buildDocsCommand, buildConfigCommand, buildMcpCommand,
    buildRunCommand, buildVerifyCommand, buildStateCommand, buildPublicationCommand, buildAutopilotCommand, buildOwnerCommand, buildBoardCommand,
    advisorTimerDoctorCheck, ADVISOR_TIMER_START_TIMEOUT_MS, attentionWatchDoctorCheck, readLocalRepositoryId, isOwnerNotifyConfigured,
    githubRemoteRepository, advisorTimerHostPorts, attentionHostPorts, boardHostPorts,
    buildFleetCommand, buildBotsCommand, buildOperatorCommand, buildWorktreesCommand, buildSeatsCommand, buildCatchUpCommand,
    buildQuotaCommand, buildCapacityCommand, buildRulesCommand, buildArchCommand, buildArchitectureDebtCommand,
    buildArchitectureFitnessCommand, buildArchitectureSnapshotDiffCommand, buildArchitectureProjectionCommand, buildArchitectureSliceCommand,
    buildModuleCommand, buildRefactorCommand, buildRetentionCommand, MCP_AUDIT_LOG_RELATIVE_PATH, TASK_INBOX_V2_RELATIVE_PATH,
    formatSecurityScan, runSecurityScan, MIN_BUN_VERSION, bunVersionIsSupported, installAntigravityRuntime,
    updateLeftoverSummary, updateRegisteredUpgradeSummary, parseReportLanguageFlag, REPORT_LANGUAGE_FLAG_VALUES,
    formatRetiredWazaHostSurfaceEntry, installStateStatus, previewWazaHostConfigRetirement, readInstallState,
    retireClaudeHookAdapters, retireWazaHostSurfaces, rollbackInstallSelection, withHostConfigTransaction,
    CLOUD_PROFILE_PLUGINS, enabledPlugins, INSTALL_PROFILES,
    antigravitySeatAgentUpdateItems, applyAntigravitySeatAgentRetirement, planAntigravitySeatAgentUpdate,
    runAdoptionPlan, buildCommandsCommand, recordCommandPlugin,
    assertAdapterTarget, assertTarget, assertLocation, assertAdoptionMode,
    installStateForPlanning, registerArchitecturePlugin, runGlobalRuntimeBootstrap, runTransactionalRuntimeRefresh, runTransactionalSelectionProjection,
    runCandidateRuntimeReconciliation, recordedSelection,
  };
}

let cachedCliDeps: ReturnType<typeof createCliDeps> | null = null;
function cliDeps(): ReturnType<typeof createCliDeps> {
  return (cachedCliDeps ??= createCliDeps());
}

/** A plugin command stays in help; its handler checks the selection before any probe or write, then loads the plugin code. */
function pluginCommand(command: Command, id: PluginId, name: string = command.name()): Command {
  const { recordCommandPlugin, assertPluginCommandSelected, recordedSelection } = cliDeps();
  recordCommandPlugin(command, id);
  return command.hook('preAction', () => assertPluginCommandSelected(recordedSelection, id, name));
}

/** The MCP sidecar logs, for a selected plugin only: the lazy load keeps every other process free of MCP code. */
function selectedMcpLogs(): readonly string[] {
  const { pluginSelected, recordedSelection, MCP_AUDIT_LOG_RELATIVE_PATH } = cliDeps();
  if (!pluginSelected(recordedSelection, 'mcp')) return [];
  const { MCP_METRICS_RELATIVE_PATH, MCP_TRACE_RELATIVE_PATH } = require('./mcp/log-paths') as typeof import('./mcp/log-paths');
  return [MCP_METRICS_RELATIVE_PATH, MCP_TRACE_RELATIVE_PATH, MCP_AUDIT_LOG_RELATIVE_PATH];
}

/**
 * The plugin checks, setup steps and storage roots that core commands take as
 * parameters. This root is the only importer of their implementations. Tests
 * and the setup check child pass the same value.
 */
export const CLI_PORTS: {
  readonly doctor: DoctorPorts;
  readonly retention: RetentionPorts;
} = {
  get doctor(): DoctorPorts {
    const { attentionWatchDoctorCheck, attentionHostPorts, advisorTimerDoctorCheck, advisorTimerHostPorts, readLocalRepositoryId, githubRemoteRepository, localOnlyCommandPaths } = cliDeps();
    return {
      attentionWatchCheck: (cwd) => attentionWatchDoctorCheck(attentionHostPorts(), () => readLocalRepositoryId({ repo_root: cwd }, url => githubRemoteRepository(url) !== null)),
      advisorTimerCheck: (cwd) => advisorTimerDoctorCheck(advisorTimerHostPorts(), () => readLocalRepositoryId({ repo_root: cwd }, url => githubRemoteRepository(url) !== null)),
      localOnlyCommands: () => localOnlyCommandPaths(buildProgram()),
    };
  },
  get retention(): RetentionPorts {
    const { TASK_INBOX_V2_RELATIVE_PATH } = cliDeps();
    return {
      rotatingLogs: selectedMcpLogs(),
      commonProtocolRoots: [TASK_INBOX_V2_RELATIVE_PATH],
    };
  },
};

const TARGET_HELP = 'codex|claude|both';
const ADAPTER_TARGET_HELP = `${TARGET_HELP}|antigravity`;
const LOCATION_HELP = 'global';

const OVERRIDE_HELP = 'Let rh write the fragment at <path>#<selector> over a value that rh did not write (repeatable)';

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

class TargetedAdapterFailure extends Error {
  constructor(readonly result: InstallCommandResult) { super(result.lines.join('\n')); }
}

function assertAdapterInstallProfile(env: NodeJS.ProcessEnv): void {
  if (cliDeps().installStateForPlanning(env)?.profile === 'cloud') {
    throw new Error('The cloud profile has no hook adapters. Run rh install --profile local to install hooks.');
  }
}

function runTargetedAntigravityUpdate(
  env: NodeJS.ProcessEnv,
  runtimeLock: RuntimeTransactionContext,
  runAdapters: (transaction: string) => InstallCommandResult,
  profile: InstallProfile,
): InstallCommandResult {
  const {
    assertCodegraphRetirementGate, migrateInstallState, planAntigravitySeatAgentUpdate,
    withHostConfigTransaction, applyAntigravitySeatAgentRetirement, retireWazaHostSurfaces,
    recordFreshHostCodegraphMarkers, hostConfigPaths, formatHostConfigPreview,
    antigravitySeatAgentUpdateItems, formatRetiredWazaHostSurfaceEntry,
  } = cliDeps();
  assertCodegraphRetirementGate(env, 'antigravity', { profile });
  migrateInstallState(env, undefined, profile);
  const retirement = planAntigravitySeatAgentUpdate('antigravity', env, false);
  try {
    const { adapters, cleanup, waza } = withHostConfigTransaction(env, undefined, transaction => {
      const cleanup = retirement && applyAntigravitySeatAgentRetirement(retirement, env, transaction);
      const waza = retireWazaHostSurfaces(env, transaction, 'antigravity');
      const adapters = runAdapters(transaction);
      if (adapters.exitCode !== 0) throw new TargetedAdapterFailure(adapters);
      recordFreshHostCodegraphMarkers(env, ['antigravity']);
      return { adapters, cleanup, waza };
    }, undefined, { runtimeLock, snapshotPaths: [hostConfigPaths(env).ledger] });
    cleanup?.();
    const retirementLines = formatHostConfigPreview({ items: antigravitySeatAgentUpdateItems(retirement), unplanned: [], notListed: [] });
    const wazaLines = waza.map((entry) => `[antigravity] ${formatRetiredWazaHostSurfaceEntry(entry)}`);
    return { exitCode: 0, lines: [...adapters.lines, ...retirementLines, ...wazaLines] };
  } catch (error) {
    if (error instanceof TargetedAdapterFailure) return error.result;
    throw error;
  }
}

export function buildProgram(): Command {
  const {
    buildStrategyCommand, globalRuntimeScope, withRuntimeTransactionLock, hostConfigPaths,
    assertOverridesCarried, formatHostConfigPreview, hasRecordedAntigravityState, previewHostConfig, resolveOverrides, runInstall, runUninstall,
    adapterCodegraphGateHosts, assertCodegraphRetirementGate, migrateInstallState, recordFreshHostCodegraphMarkers, runtimeCodegraphGateHosts,
    PLUGIN_IDS, writeAllSync, runInit, formatStatus, runStatus, formatDoctor, runDoctor,
    buildSetupCommand, buildReviewCommand, buildUpgradeCommand,
    pluginSelected, recordedPlugins, recordedProfile,
    assertCommandRunsInEnvironment, declareCommandEnvironment,
    buildHerdrCommand, buildEventsCommand, buildCapabilityCommand, buildDocsCommand, buildConfigCommand, buildMcpCommand,
    buildRunCommand, buildVerifyCommand, buildStateCommand, buildPublicationCommand, buildAutopilotCommand, buildOwnerCommand, buildBoardCommand,
    ADVISOR_TIMER_START_TIMEOUT_MS, isOwnerNotifyConfigured,
    advisorTimerHostPorts, attentionHostPorts, boardHostPorts,
    buildFleetCommand, buildBotsCommand, buildOperatorCommand, buildWorktreesCommand, buildSeatsCommand, buildCatchUpCommand,
    buildQuotaCommand, buildCapacityCommand, buildRulesCommand, buildArchCommand, buildArchitectureDebtCommand,
    buildArchitectureFitnessCommand, buildArchitectureSnapshotDiffCommand, buildArchitectureProjectionCommand, buildArchitectureSliceCommand,
    buildModuleCommand, buildRefactorCommand, buildRetentionCommand,
    formatSecurityScan, runSecurityScan, installAntigravityRuntime,
    updateLeftoverSummary, updateRegisteredUpgradeSummary, parseReportLanguageFlag, REPORT_LANGUAGE_FLAG_VALUES,
    installStateStatus, previewWazaHostConfigRetirement, readInstallState,
    retireClaudeHookAdapters, rollbackInstallSelection, withHostConfigTransaction,
    CLOUD_PROFILE_PLUGINS, enabledPlugins, INSTALL_PROFILES,
    antigravitySeatAgentUpdateItems, planAntigravitySeatAgentUpdate,
    runAdoptionPlan, buildCommandsCommand,
    assertAdapterTarget, assertTarget, assertLocation, assertAdoptionMode,
    installStateForPlanning, runGlobalRuntimeBootstrap, runTransactionalRuntimeRefresh, runTransactionalSelectionProjection,
    runCandidateRuntimeReconciliation, recordedSelection,
  } = cliDeps();
  const program = new Command();
  program
    .name(CLI_NAME)
    .description('Make Claude/Codex work resumable, reviewable, and repo-local')
    .addHelpText('after', '\nGlobal shortcuts:\n  -V, --version  output the version number')
    .exitOverride()
    // An ancestor hook runs before the hooks of the command, so an environment refusal stops before any plugin guard.
    .hook('preAction', (_program, action) => assertCommandRunsInEnvironment(recordedProfile(recordedSelection), action));

  declareCommandEnvironment(program.command('install'), 'both')
    .description('Install the global runtime or, for --location global or --target antigravity, only hook adapters')
    .option('--target <target>', `Target host: ${ADAPTER_TARGET_HELP}`, 'both')
    .option('--plugins <ids>', `Enable exactly these comma-separated plugins (${PLUGIN_IDS.join('|')}). By default, enable runnable hard-dependency plugins`)
    .option('--no-plugins', 'Enable core only')
    .option('--profile <profile>', `Host profile: ${INSTALL_PROFILES.join('|')}. cloud: --target claude, plugins ${CLOUD_PROFILE_PLUGINS.join(',')}, no Herdr. Default: the recorded profile, else local`)
    .option('--dry-run', 'Print the install/keep/remove plugin plan without writing')
    .option('--state', 'Print the effective install state without writing')
    .option('--rollback', 'Restore the previous install state')
    .option('--location <location>', `Adapter-only install location: ${LOCATION_HELP}`)
    .option('--no-cli', 'Skip installing the repo-harness CLI globally')
    .option('--no-sync-skill', 'Skip refreshing repo-harness skill aliases under host skill roots')
    .option('--no-hooks', 'Skip global hook adapter installation during full runtime install')
    .option('--no-external-skills', 'Skip mutable third-party Mermaid skill bootstrap')
    .option('--with-obsidian-skills', 'Explicitly install the pinned obsidian-markdown and obsidian-cli companion Skills')
    .option('--report-language <language>', `Reporting language for Global Working Rules that record none: ${REPORT_LANGUAGE_FLAG_VALUES.join('|')}`)
    .option('--override <path#selector>', OVERRIDE_HELP, collectOption, [])
    .option('--json', 'Output JSON instead of human-readable text')
    .action(async (rawOpts: GlobalRuntimeCommandOptions & { location?: string; state?: boolean; rollback?: boolean }, cmd: Command) => {
      const target = assertAdapterTarget(rawOpts.target, 'install');
      const location = rawOpts.location === undefined ? undefined : assertLocation(rawOpts.location, 'install');
      const env = process.env;
      // Adapter-only installs validate the install-state protocol under the runtime lock.
      const installAdapters = (adapterOptions: Pick<InstallCommandOptions, 'reportLanguage' | 'syncSkill' | 'hooks' | 'updateMode'> = {}) =>
        withRuntimeTransactionLock(globalRuntimeScope(env), runtimeLock => {
          const installAntigravity = () => installAntigravityRuntime(env, runtimeLock, adapterOptions);
          assertAdapterInstallProfile(env);
          assertCodegraphRetirementGate(env, adapterCodegraphGateHosts(target));
          migrateInstallState(env);
          readInstallState(env);
          if (target === 'antigravity') return installAntigravity();
          return withHostConfigTransaction(env, undefined, () => {
            const installed = runInstall({ target, location: location ?? 'global' });
            recordFreshHostCodegraphMarkers(env, adapterCodegraphGateHosts(target));
            return installed;
          }, undefined, { runtimeLock, snapshotPaths: [hostConfigPaths(env).ledger] });
        });
      if (target === 'antigravity') {
        if (rawOpts.state || rawOpts.rollback || rawOpts.plugins !== undefined || rawOpts.profile !== undefined || rawOpts.override?.length || rawOpts.withObsidianSkills) {
          throw new Error('rh install --target antigravity only installs Antigravity hooks, global rules, and skills');
        }
        if (rawOpts.hooks === false) throw new Error('rh install --target antigravity requires hooks');
        const reportLanguage = rawOpts.reportLanguage === undefined ? undefined : parseReportLanguageFlag(rawOpts.reportLanguage);
        const adapterOptions = { reportLanguage, syncSkill: rawOpts.syncSkill, hooks: true, updateMode: false };
        if (rawOpts.dryRun) {
          assertAdapterInstallProfile(env);
          assertCodegraphRetirementGate(env, target);
          const hostConfig = previewHostConfig(target, [], env, adapterOptions);
          if (rawOpts.json) console.log(JSON.stringify({ host_config: hostConfig }, null, 2));
          else for (const line of formatHostConfigPreview(hostConfig)) console.log(line);
          process.exit(hostConfig.unplanned.length ? 1 : 0);
        }
        const result = installAdapters(adapterOptions);
        if (rawOpts.json) console.log(JSON.stringify(result, null, 2));
        else for (const line of result.lines) console.log(line);
        process.exit(result.exitCode);
      }
      if (rawOpts.reportLanguage !== undefined && rawOpts.location !== undefined) {
        throw new Error('--report-language cannot be combined with --location');
      }
      if (rawOpts.plugins !== undefined && (rawOpts.state === true || rawOpts.rollback === true || rawOpts.location !== undefined)) {
        throw new Error('--plugins and --no-plugins cannot be combined with --state, --rollback, or --location');
      }
      if (rawOpts.profile !== undefined && (rawOpts.state === true || rawOpts.rollback === true || rawOpts.location !== undefined)) {
        throw new Error('--profile cannot be combined with --state, --rollback, or --location');
      }
      if (rawOpts.dryRun === true && rawOpts.location !== undefined) {
        throw new Error('--dry-run cannot be combined with --location');
      }
      if (rawOpts.override?.length && (rawOpts.state === true || rawOpts.rollback === true || rawOpts.location !== undefined)) {
        throw new Error('--override cannot be combined with --state, --rollback, or --location');
      }
      if (rawOpts.state === true) {
        const state = readInstallState();
        console.log(JSON.stringify(state ? installStateStatus(state) : null, null, 2));
        process.exit(state ? 0 : 1);
      }
      if (rawOpts.rollback === true) {
        const current = installStateForPlanning(process.env);
        if (!current?.previous) throw new Error('no previous install transaction to roll back');
        const plugins = enabledPlugins(current.previous);
        const transaction = runTransactionalSelectionProjection({ selection: current.previous.selection, run: plugins, record: plugins }, {
          target,
          profile: current.previous.profile,
          installCli: false,
          syncSkill: true,
          hostAdapters: true,
          externalSkills: true,
        }, (transaction) => rollbackInstallSelection(process.env, transaction));
        const result = transaction.result;
        const restored = transaction.state;
        if (rawOpts.json === true) {
          console.log(JSON.stringify({ ...result, restored_state: restored }, null, 2));
        } else {
          for (const line of result.lines) console.log(line);
          if (restored) console.log(`[plugins] restored=${enabledPlugins(restored).join(',') || '(core only)'}`);
        }
        process.exit(result.exitCode);
      }
      if (location === undefined) {
        await runGlobalRuntimeBootstrap(rawOpts, cmd);
        return;
      }
      const result = installAdapters();
      for (const line of result.lines) console.log(line);
      process.exit(result.exitCode);
    });

  declareCommandEnvironment(program.command('init'), 'both')
    .description('Install or refresh the repo-local harness workflow in an existing repo')
    .option('--repo <path>', 'Target repository path (defaults to cwd)')
    .option('--dry-run', 'Plan repo harness changes without applying them')
    .option('--target <target>', `Host target for readiness checks: ${TARGET_HELP}`, 'both')
    .option('--no-verify', 'Skip repo workflow verification after apply')
    .option('--mode <mode>', 'Adoption mode: minimal|standard|self-host', 'standard')
    .option('--json', 'Output JSON instead of human-readable text')
    .action(async (rawOpts: {
      repo?: string;
      dryRun?: boolean;
      target: string;
      verify?: boolean;
      mode?: string;
      json?: boolean;
    }) => {
      const target = assertTarget(rawOpts.target, 'init');
      const mode = assertAdoptionMode(rawOpts.mode ?? 'standard', 'init');
      // The planner reads documentation authoring env only from its options,
      // so the public command boundary supplies the real process environment.
      const env = process.env;
      if (rawOpts.dryRun === true) {
        const plan = runAdoptionPlan({
          repo: rawOpts.repo,
          mode,
          json: rawOpts.json === true,
          explicitRepo: rawOpts.repo !== undefined,
          env,
        });
        writeAllSync(1, plan.output);
        process.exit(plan.exitCode);
      }
      const common = {
        repo: rawOpts.repo,
        apply: true,
        target,
        verify: rawOpts.verify !== false,
        mode,
        env,
      };
      const result = runInit({ ...common, plugins: recordedPlugins(recordedSelection), profile: recordedProfile(recordedSelection) ?? undefined });
      if (rawOpts.json === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        for (const line of result.lines) console.log(line);
      }
      process.exit(result.exitCode);
    });

  declareCommandEnvironment(program.command('update'), 'both')
    .description('Update the global repo-harness CLI and user-level managed runtime')
    .option('--target <target>', `Host target: ${ADAPTER_TARGET_HELP}. Antigravity refreshes its recorded hook locally`, 'both')
    .option('--version <version>', 'Install a specific repo-harness package version')
    .option('--channel <channel>', 'Install package channel: latest|next')
    .option('--no-cli', 'Skip installing the repo-harness CLI globally')
    .option('--no-sync-skill', 'Skip refreshing repo-harness skill aliases under host skill roots')
    .option('--no-hooks', 'Skip global hook adapter installation')
    .option('--with-external-skills', 'Also refresh mutable third-party Mermaid provider')
    .option('--with-obsidian-skills', 'Explicitly install or verify the pinned obsidian-markdown and obsidian-cli companion Skills')
    .option('--no-external-skills', 'Do not refresh third-party Mermaid provider (default)')
    .option('--report-language <language>', `Reporting language for Global Working Rules that record none: ${REPORT_LANGUAGE_FLAG_VALUES.join('|')}`)
    .option('--override <path#selector>', OVERRIDE_HELP, collectOption, [])
    .option('--dry-run', 'Print the local host-config plan; start no package install')
    .option('--json', 'Output JSON instead of human-readable text')
    .action((rawOpts: {
      target: string;
      version?: string;
      channel?: string;
      cli?: boolean;
      syncSkill?: boolean;
      hooks?: string | false;
      withExternalSkills?: boolean;
      withObsidianSkills?: boolean;
      externalSkills?: boolean;
      reportLanguage?: string;
      override: string[];
      dryRun?: boolean;
      json?: boolean;
    }) => {
      const target = assertAdapterTarget(rawOpts.target, 'update');
      if (target === 'antigravity') {
        if (rawOpts.version || rawOpts.channel || rawOpts.override.length || rawOpts.withObsidianSkills || rawOpts.withExternalSkills) {
          throw new Error('rh update --target antigravity refreshes recorded Antigravity hooks, global rules, and skills');
        }
        const reportLanguage = rawOpts.reportLanguage === undefined ? undefined : parseReportLanguageFlag(rawOpts.reportLanguage);
        const env = process.env;
        const adapterOptions = { reportLanguage, syncSkill: rawOpts.syncSkill, updateMode: true, hooks: rawOpts.hooks !== false };
        if (rawOpts.dryRun) {
          const planningProfile = installStateForPlanning(env)?.profile ?? 'local';
          assertCodegraphRetirementGate(env, target, { profile: planningProfile });
          const selected = hasRecordedAntigravityState(env, true);
          const hooks = adapterOptions.hooks && planningProfile !== 'cloud';
          const adapters = previewHostConfig(selected ? target : null, [], env, { ...adapterOptions, hooks });
          const retirement = planAntigravitySeatAgentUpdate(target, env, true);
          const waza = previewWazaHostConfigRetirement(env, target);
          const hostConfig = {
            ...adapters,
            items: [...adapters.items, ...antigravitySeatAgentUpdateItems(retirement), ...waza.items],
            unplanned: [...adapters.unplanned, ...waza.unplanned],
          };
          if (rawOpts.json) console.log(JSON.stringify({ host_config: hostConfig, candidate_changes: 'unavailable' }, null, 2));
          else for (const line of formatHostConfigPreview(hostConfig)) console.log(line);
          process.exit(hostConfig.unplanned.length ? 1 : 0);
        }
        const result = withRuntimeTransactionLock(globalRuntimeScope(env), runtimeLock => {
          const profile = installStateForPlanning(env)?.profile ?? 'local';
          const hooks = adapterOptions.hooks && profile === 'local';
          const refreshAdapters = (transaction: string) => hasRecordedAntigravityState(env, false)
            ? runInstall({ target, location: 'global', ...adapterOptions, hooks, transaction })
            : { exitCode: 0, lines: ['[antigravity] no recorded hook member; run rh install --target antigravity to install it'] };
          return runTargetedAntigravityUpdate(env, runtimeLock, refreshAdapters, profile);
        });
        if (rawOpts.json) console.log(JSON.stringify(result, null, 2));
        else for (const line of result.lines) console.log(line);
        process.exit(result.exitCode);
      }
      if (rawOpts.channel !== undefined && !['latest', 'next'].includes(rawOpts.channel)) {
        console.error('rh update: invalid --channel (expected: latest, next)');
        process.exit(2);
      }
      if (rawOpts.reportLanguage !== undefined && !REPORT_LANGUAGE_FLAG_VALUES.includes(rawOpts.reportLanguage as ReportLanguageFlag)) {
        console.error(`rh update: invalid --report-language (expected: ${REPORT_LANGUAGE_FLAG_VALUES.join(', ')})`);
        process.exit(2);
      }
      const cloud = installStateForPlanning(process.env)?.profile === 'cloud';
      const hostAdapters = cloud || rawOpts.hooks === false ? null : target;
      const overrides = resolveOverrides(rawOpts.override, process.env);
      assertOverridesCarried(hostAdapters, overrides, process.env);
      if (rawOpts.dryRun === true) {
        assertCodegraphRetirementGate(process.env, runtimeCodegraphGateHosts(target), { profile: cloud ? 'cloud' : 'local' });
        const adapters = previewHostConfig(hostAdapters, overrides, process.env);
        const retirement = planAntigravitySeatAgentUpdate(target, process.env, true);
        const waza = previewWazaHostConfigRetirement(process.env, target);
        const hostConfig = {
          ...adapters,
          items: [...adapters.items, ...antigravitySeatAgentUpdateItems(retirement), ...waza.items,
            ...(cloud ? retireClaudeHookAdapters(process.env, true).items : [])],
          unplanned: [...adapters.unplanned, ...waza.unplanned],
        };
        if (rawOpts.json === true) console.log(JSON.stringify({ host_config: hostConfig, candidate_changes: 'unavailable' }, null, 2));
        else {
          for (const line of formatHostConfigPreview(hostConfig)) console.log(line);
          console.log('[update] dry run: the current local host changes only; candidate-version changes are unavailable in a dry run');
        }
        process.exit(0);
      }
      const installSpec = rawOpts.version
        ? `repo-harness@${rawOpts.version}`
        : rawOpts.channel
          ? `repo-harness@${rawOpts.channel}`
          : 'repo-harness@latest';
      const result = runTransactionalRuntimeRefresh({
        target,
        installCli: rawOpts.cli !== false,
        installSpec,
        updateMode: true,
        syncSkill: rawOpts.syncSkill !== false,
        hostAdapters: rawOpts.hooks !== false,
        externalSkills: rawOpts.externalSkills === false ? false : rawOpts.withExternalSkills === true ? true : undefined,
        obsidianSkills: rawOpts.withObsidianSkills === true,
        reportLanguage: rawOpts.reportLanguage as ReportLanguageFlag | undefined,
        overrides,
      });
      if (result.exitCode === 0) {
        result.lines.push(updateLeftoverSummary(process.cwd(), rawOpts.cli !== false));
        result.lines.push(updateRegisteredUpgradeSummary(process.cwd(), rawOpts.cli !== false));
      }
      if (rawOpts.json === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        for (const line of result.lines) console.log(line);
      }
      process.exit(result.exitCode);
    });

  declareCommandEnvironment(program.command('uninstall'), 'both')
    .description('Remove owned user-level configuration; preserve user changes and static history')
    .option('--target <target>', `Target host: ${ADAPTER_TARGET_HELP}`, 'both')
    .option('--location <location>', `Install location: ${LOCATION_HELP}`, 'global')
    .option('--dry-run', 'Preview cleanup without filesystem writes')
    .option('--remove-edited-block <path>', 'Also remove the rules block in this file when you edited it; the whole file goes to the vault first (repeatable)', (value: string, previous: string[]) => [...previous, resolve(value)], [] as string[])
    .option('--with-tools', 'Also remove herdr-core, its hc link and the user PATH entry that rh installed, where they still hold what rh wrote')
    .option('--json', 'Output the cleanup result as JSON')
    .action((rawOpts: { target: string; location: string; dryRun?: boolean; json?: boolean; removeEditedBlock: string[]; withTools?: boolean }) => {
      const target = assertAdapterTarget(rawOpts.target, 'uninstall');
      const location = assertLocation(rawOpts.location, 'uninstall');
      if (rawOpts.withTools && target !== 'both') {
        console.error('rh uninstall: --with-tools needs --target both; the shared tools serve both hosts');
        process.exit(2);
      }
      const uninstallAdapters = () => runUninstall({ target, location, dryRun: rawOpts.dryRun, removeEditedBlocks: rawOpts.removeEditedBlock, withTools: rawOpts.withTools });
      const result = uninstallAdapters();
      if (rawOpts.json) console.log(JSON.stringify(result, null, 2));
      else for (const line of result.lines) console.log(line);
      process.exit(result.exitCode);
    });

  declareCommandEnvironment(program.command('status'), 'both')
    .description('Show CLI version, host install status, route coverage, and repo opt-in state')
    .option('--json', 'Output JSON instead of human-readable text')
    .action((rawOpts: { json?: boolean }) => {
      const report = runStatus();
      console.log(formatStatus(report, rawOpts.json === true));
      process.exit(0);
    });

  declareCommandEnvironment(program.command('doctor'), 'both')
    .description('Run read-only readiness diagnostics (PATH, version, hosts, trust state)')
    .option('--json', 'Output JSON instead of human-readable text')
    .action((rawOpts: { json?: boolean }) => {
      const report = runDoctor(CLI_PORTS.doctor);
      console.log(formatDoctor(report, rawOpts.json === true));
      process.exit(report.summary.fail > 0 ? 1 : 0);
    });

  const loadReviewRunner = async () => (await import('../effects/review-runner/task-review-runner')).taskReviewRunner;
  const review = buildReviewCommand(loadReviewRunner);
  for (const name of ['round', 'status', 'close', 'cancel']) {
    const command = review.commands.find(candidate => candidate.name() === name);
    if (!command) throw new Error(`review ${name} is not defined`);
    pluginCommand(command, 'peer-runtime', `review ${name}`);
  }
  program.addCommand(review);
  program.addCommand(buildSetupCommand(CLI_PORTS.doctor));
  program.addCommand(buildUpgradeCommand());

  const security = declareCommandEnvironment(program.command('security'), 'both')
    .description('Read-only security checks for local hook and editor task configs');
  security
    .command('scan')
    .description('Scan Claude/Codex hook configs and VS Code folder-open tasks')
    .option('--json', 'Output JSON instead of human-readable text')
    .option('--strict', 'Exit non-zero when high-risk or failed findings are present')
    .action((rawOpts: { json?: boolean; strict?: boolean }) => {
      const report = runSecurityScan();
      console.log(formatSecurityScan(report, rawOpts.json === true));
      const strictFailure = report.findings.some((finding) => finding.severity === 'high' || finding.severity === 'fail');
      process.exit(rawOpts.strict === true && strictFailure ? 1 : 0);
    });

  program.addCommand(pluginCommand(buildHerdrCommand(), 'peer-runtime'));
  program.addCommand(pluginCommand(buildEventsCommand(), 'peer-runtime'));
  program.addCommand(buildCapabilityCommand());
  program.addCommand(buildDocsCommand());
  program.addCommand(buildConfigCommand());
  const mcp = buildMcpCommand();
  for (const name of ['serve', 'doctor']) {
    const command = mcp.commands.find(candidate => candidate.name() === name);
    if (!command) throw new Error(`mcp ${name} is not defined`);
    pluginCommand(command, 'mcp', `mcp ${name}`);
  }
  program.addCommand(mcp);
  program.addCommand(buildRunCommand());
  program.addCommand(buildVerifyCommand());
  program.addCommand(buildStateCommand());
  const peerRuntimeNotify = pluginSelected(recordedSelection, 'peer-runtime')
    ? async (
        env: NodeJS.ProcessEnv,
        event: {
          readonly repository: string | null;
          readonly kind: string;
          readonly data: Record<string, unknown>;
          readonly text: string;
          readonly skip_channels?: readonly ('webhook' | 'slack' | 'discord' | 'telegram')[];
          readonly skip_chunks?: Readonly<Partial<Record<'webhook' | 'slack' | 'discord' | 'telegram', number>>>;
          readonly skip_channel_targets?: Readonly<Partial<Record<'webhook' | 'slack' | 'discord' | 'telegram', string>>>;
          readonly skip_chunks_sha256?: Readonly<Partial<Record<'webhook' | 'slack' | 'discord' | 'telegram', string>>>;
        },
      ) => (await import('../effects/terminal/notify-relay')).postNotifyEventDetailed(env, event)
    : undefined;
  program.addCommand(buildPublicationCommand(peerRuntimeNotify));
  program.addCommand(buildAutopilotCommand());
  program.addCommand(buildOwnerCommand({
    host: boardHostPorts(),
    notify: peerRuntimeNotify,
    isNotifyConfigured: peerRuntimeNotify === undefined ? undefined : isOwnerNotifyConfigured,
  }));
  program.addCommand(buildBoardCommand(
    boardHostPorts(),
    attentionHostPorts(),
    advisorTimerHostPorts({ startTimeoutMs: ADVISOR_TIMER_START_TIMEOUT_MS }),
    undefined,
    undefined,
    undefined,
    peerRuntimeNotify,
  ));
  program.addCommand(buildFleetCommand());
  program.addCommand(buildBotsCommand());
  program.addCommand(pluginCommand(buildOperatorCommand(), 'operator'));
  const worktrees = buildWorktreesCommand();
  for (const name of ['list', 'clean', 'path']) {
    const command = worktrees.commands.find(candidate => candidate.name() === name);
    if (!command) throw new Error(`worktrees ${name} is not defined`);
    pluginCommand(command, 'operator', `worktrees ${name}`);
  }
  program.addCommand(worktrees);
  program.addCommand(pluginCommand(buildCatchUpCommand(), 'operator'));
  program.addCommand(buildQuotaCommand());
  program.addCommand(buildCapacityCommand());
  const loadTierCheckAuthority = async () => (await import('../effects/architecture/architecture-read')).resolveTierCheckAuthority;
  program.addCommand(buildRulesCommand(boardHostPorts(), loadTierCheckAuthority));
  const arch = buildArchCommand();
  // addCommand, not command(): a child made by command() copies the settings of `rh arch` and would lose its help and strict options.
  for (const child of [
    buildArchitectureProjectionCommand(),
    buildArchitectureDebtCommand(),
    buildArchitectureSliceCommand(),
    buildArchitectureFitnessCommand(),
    buildArchitectureSnapshotDiffCommand(),
    buildModuleCommand(),
    buildRefactorCommand(),
  ]) arch.addCommand(child);
  program.addCommand(pluginCommand(arch, 'architecture'));
  program.addCommand(pluginCommand(buildStrategyCommand(), 'strategy-memory'));
  program.addCommand(buildCommandsCommand(() => program));
  program.addCommand(buildRetentionCommand(CLI_PORTS.retention));
  // The seat reset posts notices through the notify relay only when peer-runtime is selected.
  program.addCommand(buildSeatsCommand(pluginSelected(recordedSelection, 'peer-runtime')
    ? async () => (await import('../effects/terminal/notify-relay')).postNotifyEvent : undefined));
  declareCommandEnvironment(program.command('__reconcile-installed-runtime', { hidden: true }), 'both')
    .description('Internal candidate-owned managed runtime reconciliation')
    .requiredOption('--request <base64url>', 'Parent transaction capability payload')
    .action((rawOpts: { request: string }) => {
      try {
        console.log(JSON.stringify(runCandidateRuntimeReconciliation(rawOpts.request)));
        process.exit(0);
      } catch (error) {
        console.error(`candidate reconciliation: ${(error as Error).message}`);
        process.exit(1);
      }
    });

  return program;
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  const bunVersion = process.versions.bun;
  const args = argv.slice(2);
  if (args[0] === 'rules' && args[1] === 'check') {
    if (!bunVersion || !Bun.semver.satisfies(bunVersion, '>=1.4.0')) {
      throw new Error(
        `repo-harness requires Bun >= 1.4.0; found ${bunVersion ?? 'unknown'}. Upgrade Bun and retry.`,
      );
    }
    const { buildRulesCommand } = await import('./commands/rules');
    const { boardHostPorts } = await import('../effects/terminal/herdr-board-ports');
    const loadTierCheckAuthority = async () => (await import('../effects/architecture/architecture-read')).resolveTierCheckAuthority;
    const fastProgram = new Command().name(CLI_NAME).exitOverride();
    fastProgram.addCommand(buildRulesCommand(boardHostPorts(), loadTierCheckAuthority));
    await fastProgram.parseAsync(argv);
    return;
  }
  const { bunVersionIsSupported, MIN_BUN_VERSION, CLI_VERSION } = cliDeps();
  if (!bunVersionIsSupported(bunVersion)) {
    throw new Error(
      `repo-harness requires Bun >= ${MIN_BUN_VERSION}; found ${bunVersion ?? 'unknown'}. Upgrade Bun and retry.`,
    );
  }
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-V')) {
    console.log(CLI_VERSION);
    return;
  }
  await buildProgram().parseAsync(argv);
}

if (import.meta.main) {
  try {
    await runCli(process.argv);
  } catch (err) {
    const e = err as { exitCode?: number; message?: string };
    // Commander already printed its own parse and help messages. Every other error prints here, also one with an exitCode.
    if (!(err instanceof CommanderError) && e.message) console.error(e.message);
    process.exit(typeof e.exitCode === 'number' ? e.exitCode : 1);
  }
}
