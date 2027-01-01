#!/usr/bin/env bun
/**
 * repo-harness CLI entry.
 *
 * Wires commander.js to the global runtime bootstrap, repo-local update,
 * hook adapter, status, doctor, migrate, security, and tool command bodies.
 */

import { seatMailboxKey, takeSeatMailboxKey } from '../effects/seat-mailbox-key';
import { version as PACKAGE_VERSION } from '../../package.json';
import type { Command } from 'commander';
import type { RuntimeTransactionContext } from '../effects/locking/runtime-transaction-lock';
import type { InstallCommandOptions, InstallCommandResult } from './commands/install';
import type { PluginId } from '../core/skill-surface/plugin-manifest';
import type { DoctorPorts } from './commands/doctor';
import type { GlobalRuntimeCommandOptions } from './runtime-transaction';
import type { ReportLanguageFlag } from './installer/global-context';
import type { InstallProfile } from '../effects/host-config/install-state';
import type { RetentionPorts } from './commands/retention';
import { pluginSelected, readRecordedSelection, recordedProfile } from './installer/architecture-selection';
import { buildSetupCommand } from './commands/setup-check';

// The recorded selection, read once per process. Core reaches the architecture code only through the ports.
const recordedSelection = readRecordedSelection();
let architectureSelectionInitialized = false;
function ensureArchitectureSelection(): void {
  if (architectureSelectionInitialized) return;
  architectureSelectionInitialized = true;
  if (pluginSelected(recordedSelection, 'architecture')) {
    (require('./runtime-transaction') as typeof import('./runtime-transaction')).registerArchitecturePlugin();
  } else {
    (require('./installer/architecture-selection') as typeof import('./installer/architecture-selection')).declareArchitectureSelection(recordedSelection);
  }
}

/** A plugin command stays in help; its handler checks the selection before any probe or write, then loads the plugin code. */
function pluginCommand(command: Command, id: PluginId, name: string = command.name()): Command {
  const { recordCommandPlugin } = require('./commands/commands') as typeof import('./commands/commands');
  const { assertPluginCommandSelected } = require('./installer/architecture-selection') as typeof import('./installer/architecture-selection');
  recordCommandPlugin(command, id);
  return command.hook('preAction', () => assertPluginCommandSelected(recordedSelection, id, name));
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
    attentionWatchCheck: (cwd) => {
      const { attentionWatchDoctorCheck } = require('../effects/board/attention-inbox/attention-watch') as typeof import('../effects/board/attention-inbox/attention-watch');
      const { attentionHostPorts } = require('../effects/terminal/herdr-board-ports') as typeof import('../effects/terminal/herdr-board-ports');
      const { readLocalRepositoryId } = require('../effects/board/github-reads') as typeof import('../effects/board/github-reads');
      const { githubRemoteRepository } = require('../core/board/source') as typeof import('../core/board/source');
      return attentionWatchDoctorCheck(attentionHostPorts(), () => readLocalRepositoryId({ repo_root: cwd }, url => githubRemoteRepository(url) !== null));
    },
    localOnlyCommands: () => {
      const { localOnlyCommandPaths } = require('./installer/command-environment') as typeof import('./installer/command-environment');
      return localOnlyCommandPaths(buildProgram());
    },
  },
  retention: {
    rotatingLogs: [],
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
  const { readInstallState } = require('./installer/install-profile') as typeof import('./installer/install-profile');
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
  const { hostConfigPaths } = require('../effects/host-config/store') as typeof import('../effects/host-config/store');
  const { formatHostConfigPreview } = require('./commands/install') as typeof import('./commands/install');
  const { assertCodegraphRetirementGate, recordFreshHostCodegraphMarkers } = require('./installer/codegraph-retirement') as typeof import('./installer/codegraph-retirement');
  const { prepareHostState } = require('./installer/host-state') as typeof import('./installer/host-state');
  const { formatRetiredWazaHostSurfaceEntry, retireWazaHostSurfaces, withHostConfigTransaction } = require('./installer/install-profile') as typeof import('./installer/install-profile');
  const { antigravitySeatAgentUpdateItems, applyAntigravitySeatAgentRetirement, planAntigravitySeatAgentUpdate } = require('./installer/targets/antigravity') as typeof import('./installer/targets/antigravity');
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
  ensureArchitectureSelection();
  const { Command } = require('commander') as typeof import('commander');
  const { mailboxClientRequest } = require('../effects/board/mailbox-client') as typeof import('../effects/board/mailbox-client');
  const { CLI_NAME } = require('../core/skill-surface/cli-name') as typeof import('../core/skill-surface/cli-name');
  const { hostConfigPaths } = require('../effects/host-config/store') as typeof import('../effects/host-config/store');
  const { assertOverridesCarried, formatHostConfigPreview, hasRecordedAntigravityState, previewHostConfig, previewRuntimeBlocks, resolveOverrides, runInstall, runUninstall } = require('./commands/install') as typeof import('./commands/install');
  const { desktopInstallerCommand, hasDesktopArchive, isDesktopRuntime } = require('./installer/desktop') as typeof import('./installer/desktop');
  const { adapterCodegraphGateHosts, assertCodegraphRetirementGate, recordFreshHostCodegraphMarkers, runtimeCodegraphGateHosts } = require('./installer/codegraph-retirement') as typeof import('./installer/codegraph-retirement');
  const { prepareHostState, withHostStateLock } = require('./installer/host-state') as typeof import('./installer/host-state');
  const { PLUGIN_IDS } = require('../core/skill-surface/plugin-manifest') as typeof import('../core/skill-surface/plugin-manifest');
  const { writeAllSync } = require('../effects/write-all-sync') as typeof import('../effects/write-all-sync');
  const { runInit } = require('./commands/init') as typeof import('./commands/init');
  const { formatStatus, runStatus } = require('./commands/status') as typeof import('./commands/status');
  const { formatDoctor, runDoctor } = require('./commands/doctor') as typeof import('./commands/doctor');
  const { buildReviewCommand } = require('./commands/review') as typeof import('./commands/review');
  const { recordedPlugins } = require('./installer/architecture-selection') as typeof import('./installer/architecture-selection');
  const { assertCommandRunsInEnvironment, declareCommandEnvironment } = require('./installer/command-environment') as typeof import('./installer/command-environment');
  const { buildHerdrCommand } = require('./commands/herdr') as typeof import('./commands/herdr');
  const { buildEventsCommand } = require('./commands/events') as typeof import('./commands/events');
  const { buildDocsCommand } = require('./commands/docs') as typeof import('./commands/docs');
  const { buildConfigCommand } = require('./commands/config') as typeof import('./commands/config');
  const { buildMailCommand } = require('./commands/board/mail') as typeof import('./commands/board/mail');
  const { buildRunCommand } = require('./commands/run') as typeof import('./commands/run');
  const { buildVerifyCommand } = require('./commands/verify') as typeof import('./commands/verify');
  const { buildProjectProfileCommand } = require('./commands/project-profile') as typeof import('./commands/project-profile');
  const { buildPublicationCommand } = require('./commands/publication') as typeof import('./commands/publication');
  const { buildAutopilotCommand, buildOwnerCommand } = require('./commands/autopilot') as typeof import('./commands/autopilot');
  const { buildBoardCommand } = require('./commands/board') as typeof import('./commands/board');
  const { buildAskCommand } = require('./commands/board/ask') as typeof import('./commands/board/ask');
  const { buildPageCommand } = require('./commands/page') as typeof import('./commands/page');
  const { recordLifecycleEvents } = require('../effects/board/board-snapshot/lifecycle-index') as typeof import('../effects/board/board-snapshot/lifecycle-index');
  const { isOwnerNotifyConfigured } = require('../effects/board/attention-inbox/owner-inbox') as typeof import('../effects/board/attention-inbox/owner-inbox');
  const { buildMergeOutcomeUnknownNotifyEvent } = require('../core/board/attention-inbox/owner-inbox') as typeof import('../core/board/attention-inbox/owner-inbox');
  const { attentionHostPorts, boardHostPorts } = require('../effects/terminal/herdr-board-ports') as typeof import('../effects/terminal/herdr-board-ports');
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
  const { formatSecurityScan, recordReviewedFindings, runSecurityScan, SecurityReviewError } = require('./commands/security') as typeof import('./commands/security');
  const { installAntigravityRuntime } = require('./commands/global-runtime') as typeof import('./commands/global-runtime');
  const { parseReportLanguageFlag, REPORT_LANGUAGE_FLAG_VALUES } = require('./installer/global-context') as typeof import('./installer/global-context');
  const { formatRetiredPluginSkillPreview, formatRetiredWazaHostSurfaceEntry, installStateStatus, previewRetiredPluginSkills, previewWazaHostConfigRetirement, readInstallState, retireClaudeHookAdapters, rollbackInstallSelection, withHostConfigTransaction } = require('./installer/install-profile') as typeof import('./installer/install-profile');
  const { formatRetiredPiProviderPreview, planRetiredPiProvider } = require('./installer/pi-package') as typeof import('./installer/pi-package');
  const { CLOUD_PROFILE_PLUGINS, enabledPlugins, INSTALL_PROFILES } = require('../effects/host-config/install-state') as typeof import('../effects/host-config/install-state');
  const { antigravitySeatAgentUpdateItems, planAntigravitySeatAgentUpdate } = require('./installer/targets/antigravity') as typeof import('./installer/targets/antigravity');
  const { runAdoptionPlan } = require('./commands/adoption-plan') as typeof import('./commands/adoption-plan');
  const { buildCommandsCommand } = require('./commands/commands') as typeof import('./commands/commands');
  const { assertAdapterTarget, assertTarget, assertLocation, assertAdoptionMode } = require('./commands/validators') as typeof import('./commands/validators');
  const { runGlobalRuntimeBootstrap, runTransactionalRuntimeRefresh, runTransactionalSelectionProjection } = require('./runtime-transaction') as typeof import('./runtime-transaction');
  const { runCandidateRuntimeReconciliation } = require('./candidate-runtime-reconciliation') as typeof import('./candidate-runtime-reconciliation');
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
        if (rawOpts.state || rawOpts.rollback || rawOpts.plugins !== undefined || rawOpts.profile !== undefined || rawOpts.override?.length) {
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
      externalSkills?: boolean;
      reportLanguage?: string;
      override: string[];
      dryRun?: boolean;
      json?: boolean;
    }) => {
      const target = assertAdapterTarget(rawOpts.target, 'update');
      if (target === 'antigravity') {
        if (rawOpts.version || rawOpts.channel || rawOpts.override.length || rawOpts.withExternalSkills) {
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
            // The update releases the Waza records before the adapter runs, so the adapter leaves those links.
            items: [...adapters.items.filter(item => !waza.items.some(released => released.path === item.path)), ...antigravitySeatAgentUpdateItems(retirement), ...waza.items],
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
        const retiredPluginSkills = previewRetiredPluginSkills(process.env);
        const retiredPiProvider = planRetiredPiProvider(process.env);
        if (rawOpts.json === true) console.log(JSON.stringify({ host_config: hostConfig, removed_plugin_skills: retiredPluginSkills, released_pi_packages: retiredPiProvider, candidate_changes: 'unavailable' }, null, 2));
        else {
          for (const line of formatHostConfigPreview(hostConfig)) console.log(line);
          for (const line of [...formatRetiredPluginSkillPreview(retiredPluginSkills), ...formatRetiredPiProviderPreview(retiredPiProvider)]) console.log(line);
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
        reportLanguage: rawOpts.reportLanguage as ReportLanguageFlag | undefined,
        overrides,
      });
      if (result.exitCode === 0) {
        // Update never moves a host to Desktop by itself.
        if (!cloud && !isDesktopRuntime() && hasDesktopArchive()) result.lines.push(`[update] Desktop is available for this host. To install it: ${desktopInstallerCommand()}`);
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
  program.addCommand(buildDocsCommand());
  program.addCommand(buildConfigCommand());
  const mail = buildMailCommand();
  mail.command('mcp')
    .description('Run the repo-harness mailbox MCP server')
    .action(async () => {
      const { startMailboxMcpStdio } = await import('./commands/board/mailbox-mcp');
      await startMailboxMcpStdio(process.env);
    });
  program.addCommand(mail);
  program.addCommand(buildRunCommand());
  program.addCommand(buildVerifyCommand());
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

const MIN_BUN_SEMVER = '1.4.0';

function bunRuntimeSupported(version: string | undefined): boolean {
  if (!version) return false;
  const parts = version.split('-')[0]!.split('.').map(Number);
  const min = MIN_BUN_SEMVER.split('.').map(Number);
  if (parts.length < 3 || parts.some(part => !Number.isFinite(part))) return false;
  for (let i = 0; i < 3; i += 1) {
    if (parts[i]! !== min[i]!) return parts[i]! > min[i]!;
  }
  return true;
}

/**
 * Resident long-lived commands (`mail mcp`, `board supervisor`) fast-path before
 * loading the 60+ CLI command modules so each process stays small (~10–30 MB RSS).
 */
async function tryResidentFastPath(args: readonly string[]): Promise<boolean> {
  if (recordedProfile(recordedSelection) === 'cloud') return false;
  if (args.length === 2 && args[0] === 'mail' && args[1] === 'mcp') {
    const { startMailboxMcpStdio } = await import('./commands/board/mailbox-mcp');
    await startMailboxMcpStdio(process.env);
    return true;
  }
  if (args.length === 2 && args[0] === 'board' && args[1] === 'supervisor') {
    ensureArchitectureSelection();
    const { assertSupervisorLauncher, SupervisorStartError } = await import('../effects/board/supervisor-start');
    const { attentionHostPorts, boardHostPorts } = await import('../effects/terminal/herdr-board-ports');
    const { runMailboxDaemon } = await import('../effects/board/mailbox-daemon');
    const { supervisorComposition } = await import('./commands/board/supervisor');
    const { supervisorCosign } = await import('./commands/board/cosign-host');
    const notify = pluginSelected(recordedSelection, 'peer-runtime')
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
    try {
      assertSupervisorLauncher(process.env);
      await runMailboxDaemon(process.env, { cosign: supervisorCosign(process.env) }, {
        initial: undefined,
        compose: supervisorComposition(boardHostPorts(), attentionHostPorts(), notify),
      });
    } catch (error) {
      if (error instanceof SupervisorStartError) {
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, code: error.code, message: error.message })}\n`);
        process.exitCode = 1;
        return true;
      }
      throw error;
    }
    return true;
  }
  return false;
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  const bunVersion = process.versions.bun;
  if (!bunRuntimeSupported(bunVersion)) {
    throw new Error(
      `repo-harness requires Bun >= ${MIN_BUN_SEMVER}; found ${bunVersion ?? 'unknown'}. Upgrade Bun and retry.`,
    );
  }
  const args = argv.slice(2);
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-V')) {
    console.log(PACKAGE_VERSION);
    return;
  }
  if (await tryResidentFastPath(args)) return;
  await buildProgram().parseAsync(argv);
}

if (import.meta.main) {
  takeSeatMailboxKey(process.env);
  try {
    await runCli(process.argv);
  } catch (err) {
    const e = err as { exitCode?: number; message?: string; name?: string };
    // Commander already printed its own parse and help messages. Every other error prints here, also one with an exitCode.
    if (e.name !== 'CommanderError' && e.message) console.error(e.message);
    process.exit(typeof e.exitCode === 'number' ? e.exitCode : 1);
  }
}
