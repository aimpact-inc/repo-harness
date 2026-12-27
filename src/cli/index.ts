#!/usr/bin/env bun
/**
 * repo-harness CLI entry.
 *
 * Wires commander.js to the global runtime bootstrap, repo-local update,
 * hook adapter, status, doctor, migrate, security, and tool command bodies.
 */

import { buildStrategyCommand } from './commands/strategy';
import { seatMailboxKey, takeSeatMailboxKey } from '../effects/seat-mailbox-key';
import { mailboxClientRequest } from '../effects/board/mailbox-client';
import { CLI_NAME } from '../core/skill-surface/cli-name';
import type { RuntimeTransactionContext } from '../effects/locking/runtime-transaction-lock';
import { hostConfigPaths } from '../effects/host-config/store';
import { Command, CommanderError } from 'commander';
import { resolve } from 'path';
import { assertOverridesCarried, formatHostConfigPreview, hasRecordedAntigravityState, previewHostConfig, previewRuntimeBlocks, resolveOverrides, runInstall, runUninstall, type InstallCommandOptions, type InstallCommandResult } from './commands/install';
import { adapterCodegraphGateHosts, assertCodegraphRetirementGate, recordFreshHostCodegraphMarkers, runtimeCodegraphGateHosts } from './installer/codegraph-retirement';
import { prepareHostState, withHostStateLock } from './installer/host-state';
import { PLUGIN_IDS, type PluginId } from '../core/skill-surface/plugin-manifest';
import { writeAllSync } from '../effects/write-all-sync';
import { runInit } from './commands/init';
import { CLI_VERSION, formatStatus, runStatus } from './commands/status';
import { formatDoctor, runDoctor, type DoctorPorts } from './commands/doctor';
import { buildSetupCommand } from './commands/setup-check';
import { buildReviewCommand } from './commands/review';
import { buildUpgradeCommand } from './commands/upgrade-command';
import { assertPluginCommandSelected, declareArchitectureSelection, pluginSelected, readRecordedSelection, recordedPlugins, recordedProfile } from './installer/architecture-selection';
import { assertCommandRunsInEnvironment, declareCommandEnvironment, localOnlyCommandPaths } from './installer/command-environment';
import { buildHerdrCommand } from './commands/herdr';
import { buildEventsCommand } from './commands/events';
import { buildCapabilityCommand } from './commands/capability';
import { buildDocsCommand } from './commands/docs';
import { buildConfigCommand } from './commands/config';
import { buildMcpCommand } from './commands/mcp';
import { buildMailCommand } from './commands/board/mail';
import { buildRunCommand } from './commands/run';
import { buildVerifyCommand } from './commands/verify';
import { buildStateCommand } from './commands/state';
import { buildProjectProfileCommand } from './commands/project-profile';
import { buildPublicationCommand } from './commands/publication';
import { buildAutopilotCommand, buildOwnerCommand } from './commands/autopilot';
import { buildBoardCommand } from './commands/board';
import { buildAskCommand } from './commands/board/ask';
import { buildPageCommand } from './commands/page';
import { attentionWatchDoctorCheck } from '../effects/board/attention-inbox/attention-watch';
import { readLocalRepositoryId } from '../effects/board/github-reads';
import { recordLifecycleEvents } from '../effects/board/board-snapshot/lifecycle-index';
import { isOwnerNotifyConfigured } from '../effects/board/attention-inbox/owner-inbox';
import { buildMergeOutcomeUnknownNotifyEvent } from '../core/board/attention-inbox/owner-inbox';
import { githubRemoteRepository } from '../core/board/source';
import { attentionHostPorts, boardHostPorts } from '../effects/terminal/herdr-board-ports';
import { buildFleetCommand } from './commands/fleet';
import { buildBotsCommand } from './commands/bots';
import { buildOperatorCommand } from './commands/operator';
import { buildWorktreesCommand } from './commands/worktrees';
import { buildSeatsCommand } from './commands/seats';
import { buildCatchUpCommand } from './commands/catch-up';
import { buildQuotaCommand } from './commands/quota';
import { buildCapacityCommand } from './commands/capacity';
import { buildRulesCommand } from './commands/rules';
import { buildArchCommand } from './commands/arch';
import { buildArchitectureDebtCommand } from './commands/architecture-debt';
import { buildArchitectureFitnessCommand, buildArchitectureSnapshotDiffCommand } from './commands/architecture-fitness';
import { buildArchitectureProjectionCommand } from './commands/architecture-projection';
import { buildArchitectureSliceCommand } from './commands/architecture-slice';
import { buildModuleCommand } from './commands/module';
import { buildRefactorCommand } from './commands/refactor';
import { buildRetentionCommand, type RetentionPorts } from './commands/retention';
import { MCP_AUDIT_LOG_RELATIVE_PATH } from '../core/public-projections/mcp-audit-log';
import { formatSecurityScan, recordReviewedFindings, runSecurityScan, SecurityReviewError } from './commands/security';
import { MIN_BUN_VERSION, bunVersionIsSupported, installAntigravityRuntime, updateLeftoverSummary, updateRegisteredUpgradeSummary } from './commands/global-runtime';
import { parseReportLanguageFlag, REPORT_LANGUAGE_FLAG_VALUES, type ReportLanguageFlag } from './installer/global-context';
import { formatRetiredWazaHostSurfaceEntry, installStateStatus, previewWazaHostConfigRetirement, readInstallState, retireClaudeHookAdapters, retireWazaHostSurfaces, rollbackInstallSelection, withHostConfigTransaction } from './installer/install-profile';
import { CLOUD_PROFILE_PLUGINS, enabledPlugins, INSTALL_PROFILES, type InstallProfile } from '../effects/host-config/install-state';
import { antigravitySeatAgentUpdateItems, applyAntigravitySeatAgentRetirement, planAntigravitySeatAgentUpdate } from './installer/targets/antigravity';
import { runAdoptionPlan } from './commands/adoption-plan';
import { buildCommandsCommand, recordCommandPlugin } from './commands/commands';
import { assertAdapterTarget, assertTarget, assertLocation, assertAdoptionMode } from './commands/validators';
import { registerArchitecturePlugin, runGlobalRuntimeBootstrap, runTransactionalRuntimeRefresh, runTransactionalSelectionProjection, type GlobalRuntimeCommandOptions } from './runtime-transaction';
import { runCandidateRuntimeReconciliation } from './candidate-runtime-reconciliation';

// The recorded selection, read once per process. Core reaches the architecture code only through the ports.
const recordedSelection = readRecordedSelection();
if (pluginSelected(recordedSelection, 'architecture')) registerArchitecturePlugin();
else declareArchitectureSelection(recordedSelection);

/** A plugin command stays in help; its handler checks the selection before any probe or write, then loads the plugin code. */
function pluginCommand(command: Command, id: PluginId, name: string = command.name()): Command {
  recordCommandPlugin(command, id);
  return command.hook('preAction', () => assertPluginCommandSelected(recordedSelection, id, name));
}

/** The MCP sidecar logs, for a selected plugin only: the lazy load keeps every other process free of MCP code. */
function selectedMcpLogs(): readonly string[] {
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
  doctor: {
    attentionWatchCheck: (cwd) => attentionWatchDoctorCheck(attentionHostPorts(), () => readLocalRepositoryId({ repo_root: cwd }, url => githubRemoteRepository(url) !== null)),
    localOnlyCommands: () => localOnlyCommandPaths(buildProgram()),
  },
  retention: {
    rotatingLogs: selectedMcpLogs(),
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
  if (readInstallState(env)?.profile === 'cloud') {
    throw new Error('The cloud profile has no hook adapters. Run rh install --profile local to install hooks.');
  }
}

function runTargetedAntigravityUpdate(
  env: NodeJS.ProcessEnv,
  runtimeLock: RuntimeTransactionContext,
  runAdapters: (transaction: string) => InstallCommandResult,
  profile: InstallProfile,
): InstallCommandResult {
  assertCodegraphRetirementGate(env, 'antigravity', { profile });
  prepareHostState(env);
  const retirement = planAntigravitySeatAgentUpdate('antigravity', env);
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
        withHostStateLock(env, runtimeLock => {
          const installAntigravity = () => installAntigravityRuntime(env, runtimeLock, adapterOptions);
          assertAdapterInstallProfile(env);
          assertCodegraphRetirementGate(env, adapterCodegraphGateHosts(target));
          prepareHostState(env);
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
        const current = readInstallState(process.env);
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
          const planningProfile = readInstallState(env)?.profile ?? 'local';
          assertCodegraphRetirementGate(env, target, { profile: planningProfile });
          const selected = hasRecordedAntigravityState(env);
          const hooks = adapterOptions.hooks && planningProfile !== 'cloud';
          const adapters = previewHostConfig(selected ? target : null, [], env, { ...adapterOptions, hooks });
          const retirement = planAntigravitySeatAgentUpdate(target, env);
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
        const result = withHostStateLock(env, runtimeLock => {
          const profile = readInstallState(env)?.profile ?? 'local';
          const hooks = adapterOptions.hooks && profile === 'local';
          const refreshAdapters = (transaction: string) => hasRecordedAntigravityState(env)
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
      const cloud = readInstallState(process.env)?.profile === 'cloud';
      const hostAdapters = cloud || rawOpts.hooks === false ? null : target;
      const overrides = resolveOverrides(rawOpts.override, process.env);
      assertOverridesCarried(hostAdapters, overrides, process.env);
      if (rawOpts.dryRun === true) {
        assertCodegraphRetirementGate(process.env, runtimeCodegraphGateHosts(target), { profile: cloud ? 'cloud' : 'local' });
        const adapters = previewHostConfig(hostAdapters, overrides, process.env);
        const retirement = planAntigravitySeatAgentUpdate(target, process.env);
        const waza = previewWazaHostConfigRetirement(process.env, target);
        const hostConfig = {
          ...adapters,
          items: [...adapters.items, ...previewRuntimeBlocks(target, pluginSelected(recordedSelection, 'pi'), process.env, true, rawOpts.reportLanguage as ReportLanguageFlag | undefined),
            ...antigravitySeatAgentUpdateItems(retirement), ...waza.items,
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
    .option('--with-tools', 'Also remove herdr-core, its hc link and the user PATH entry that rh installed, where they still hold what rh wrote')
    .option('--with-repositories', 'Also take back the files that rh wrote in each repository; a file that you edited stays')
    .option('--json', 'Output the cleanup result as JSON')
    .action((rawOpts: { target: string; location: string; dryRun?: boolean; json?: boolean; withTools?: boolean; withRepositories?: boolean }) => {
      const target = assertAdapterTarget(rawOpts.target, 'uninstall');
      const location = assertLocation(rawOpts.location, 'uninstall');
      if (rawOpts.withTools && target !== 'both') {
        console.error('rh uninstall: --with-tools needs --target both; the shared tools serve both hosts');
        process.exit(2);
      }
      if (rawOpts.withRepositories && target !== 'both') {
        console.error('rh uninstall: --with-repositories needs --target both; the repository files serve both hosts');
        process.exit(2);
      }
      const uninstallAdapters = () => runUninstall({ target, location, dryRun: rawOpts.dryRun, withTools: rawOpts.withTools, withRepositories: rawOpts.withRepositories });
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

  const supervisorHost = boardHostPorts();
  // CLI callers retain their own binding. Only the daemon can use the store directly.
  const { mailboxExecutionSlotReader, withExecutionSlots } = require('../effects/board/execution-slots') as typeof import('../effects/board/execution-slots');
  const boardHost = withExecutionSlots(supervisorHost, mailboxExecutionSlotReader(process.env, (request: Readonly<Record<string, unknown>>) =>
    mailboxClientRequest(process.env, seatMailboxKey() ?? '', request)));
  program.addCommand(buildReviewCommand(boardHost));
  program.addCommand(buildSetupCommand(CLI_PORTS.doctor));
  program.addCommand(buildUpgradeCommand());

  const security = declareCommandEnvironment(program.command('security'), 'both')
    .description('Security checks for local hook and editor task configs');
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
  declareCommandEnvironment(security.command('review'), 'local')
    .description('Record warn findings that the owner reviewed in ~/.repo-harness/config.json')
    .requiredOption('--file <json>', 'JSON array of { filePath, ruleId, group, commandSha256, reason } with values from rh security scan --json')
    .option('--expected-revision <revision>', 'Expected ~/.repo-harness/config.json revision for optimistic concurrency')
    .option('--dry-run', 'Validate the entries without writing')
    .option('--json', 'Print the result as JSON')
    .action((options: { file: string; expectedRevision?: string; dryRun?: boolean; json?: boolean }) => {
      try {
        const result = recordReviewedFindings(options);
        console.log(options.json === true ? JSON.stringify({ ok: true, ...result }, null, 2)
          : `${result.dry_run ? 'dry-run (no changes written)\n' : ''}recorded: ${result.recorded.length}\nremaining findings: ${result.remaining_findings}\nrevision: ${result.config_revision}`);
      } catch (error) {
        if (!(error instanceof SecurityReviewError)) throw error;
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.code, message: error.message })}\n`);
        process.exitCode = 1;
      }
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
  const mail = buildMailCommand();
  mail.command('mcp')
    .description('Run the repo-harness mailbox MCP server')
    .action(async () => {
      const { startMailboxMcpStdio } = await import('./mcp/mailbox-stdio');
      await startMailboxMcpStdio(process.env);
    });
  program.addCommand(mail);
  program.addCommand(buildRunCommand());
  program.addCommand(buildVerifyCommand());
  program.addCommand(buildStateCommand());
  program.addCommand(buildProjectProfileCommand());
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
  program.addCommand(buildPublicationCommand({
    onMergeRefused: ({ repositoryId, pr, errorCode, blockerCodes }) =>
      recordLifecycleEvents(
        repositoryId,
        [{ kind: 'cli.friction', command: 'publication_merge', issue: null, pr, error_code: errorCode, blocker_codes: blockerCodes }],
        process.env,
      ),
    onMergeOutcomeUnknown: peerRuntimeNotify === undefined
      ? undefined
      : (input) => peerRuntimeNotify(process.env, buildMergeOutcomeUnknownNotifyEvent(input)),
  }));
  program.addCommand(buildAutopilotCommand());
  program.addCommand(buildOwnerCommand({
    host: boardHost,
    notify: peerRuntimeNotify,
    isNotifyConfigured: peerRuntimeNotify === undefined ? undefined : isOwnerNotifyConfigured,
  }));
  program.addCommand(buildBoardCommand(
    boardHost,
    attentionHostPorts(),
    undefined,
    undefined,
    peerRuntimeNotify,
    supervisorHost,
  ));
  program.addCommand(buildAskCommand());
  program.addCommand(buildPageCommand());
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
  program.addCommand(buildRulesCommand(loadTierCheckAuthority));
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
  program.addCommand(buildSeatsCommand());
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
  if (!bunVersionIsSupported(bunVersion)) {
    throw new Error(
      `repo-harness requires Bun >= ${MIN_BUN_VERSION}; found ${bunVersion ?? 'unknown'}. Upgrade Bun and retry.`,
    );
  }
  const args = argv.slice(2);
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-V')) {
    console.log(CLI_VERSION);
    return;
  }
  await buildProgram().parseAsync(argv);
}

if (import.meta.main) {
  takeSeatMailboxKey(process.env);
  try {
    await runCli(process.argv);
  } catch (err) {
    const e = err as { exitCode?: number; message?: string };
    // Commander already printed its own parse and help messages. Every other error prints here, also one with an exitCode.
    if (!(err instanceof CommanderError) && e.message) console.error(e.message);
    process.exit(typeof e.exitCode === 'number' ? e.exitCode : 1);
  }
}
