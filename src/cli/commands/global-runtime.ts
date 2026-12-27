import { requireHome } from "../../effects/repo-harness-home";
import { withHostConfigFileTransaction } from '../../effects/host-config/transaction-files';
import { importBunBootstrapRecord } from "../../effects/host-config/tools";
import { configureRequiredHerdrSkill, HERDR_SKILL_STEP } from "./herdr-skill";
import { bunGlobalPackageRoot } from "../installer/skill-projection";
import { installPiPackage, retirePiAntigravityAcpPackage } from '../installer/pi-package';
import { migrateSeatsConfiguration } from '../../effects/board/seats-dispatch/seats-migration';
import { delimiter, dirname, join } from "path";
import { applyGlobalContextRefresh, globalRuntimeContextHosts, preflightGlobalContextRefresh } from "../installer/global-context";
import { syncCrossReviewSkills } from "./init";
import { hasRecordedAntigravityState } from "../installer/targets/antigravity";
import { withHostConfigTransaction, recoverRetiredAgentFleet, recoverRetiredWazaRules, requireInstallState, retireClaudeHookAdapters } from "../installer/install-profile";
import { assertCodegraphRetirementGate, recordFreshHostCodegraphMarkers, runtimeCodegraphGateHosts } from "../installer/codegraph-retirement";
import { adoptReleasedHooks } from "../installer/released-hook-adoption";
import { enabledPlugins, readRecordedInstallState, type InstallProfile } from "../../effects/host-config/install-state";
import { installSelectionCommand, ownerEnabled } from "../../core/skill-surface/plugin-manifest";
import { REMOTE_ONLY_GUIDANCE } from "../installer/command-environment";
import { HC_MIN_VERSION, HC_RELEASE_ASSETS } from "../../core/terminal/herdr-pin";
import { requiredExplicitExternalDependencyInstallGroups } from "../../core/skill-surface/catalog";
import { runInstall, type InstallTargetSpec } from "./install";
import type { OverrideSelection } from "../../core/host-config/override";
import { projectAvailableAntigravitySkills, refreshAntigravityRuntime } from './global-runtime/antigravity';
import { BUN_BOOTSTRAP_STEP, bindBunRuntimeEnv, ensureSupportedBunRuntime, resolveBunExecutable } from './global-runtime/bun-runtime';
import { reconcileWithInstalledCandidate } from './global-runtime/candidate-handoff';
import { installCli } from './global-runtime/cli-install';
import { MIGRATE_AUTOPILOT_STEP, MIGRATE_SEATS_STEP, migrateAutopilotStates, removeBrainRootConfiguration, removeDocsHostConfiguration, verifySeatsConfiguration, writeUpdateBackup } from './global-runtime/configuration';
import { installExternalSkillGroup, installMermaidSkill } from './global-runtime/external-skills';
import { HERDR_CORE_STEP, ensureHerdrCore } from './global-runtime/herdr-core';
import { GLOBAL_RULES_REFRESH_STEP, configureProtectedHelperPlatform, installAgentFleet, syncRuntimeSkill, writeRuntimeIgnoreRules } from './global-runtime/host-setup';
import { configureArchitectureProjection, reconcileManagedRuntime } from './global-runtime/managed-runtime';
import { findRetiredCliCalls, retireCliLink, retireFleet, retireWazaHostSurfacesStep } from './global-runtime/retired-surfaces';
import { commandEnv, defaultSourceRoot, finalizeRuntimeResult, homeDir, hostIds, loadSkillSurfaceCatalog, targetFromHostIds, withPlugin, withProcessEnv } from './global-runtime/shared';
import type { GlobalRuntimeOptions, GlobalRuntimeResult, GlobalRuntimeStep } from './global-runtime/types';

export type { CandidateHandoffContext, GlobalRuntimeOptions, GlobalRuntimeResult, GlobalRuntimeStep, McpLocalConfigCheck } from './global-runtime/types';
export { BUN_BOOTSTRAP_STEP, MIN_BUN_VERSION, bunVersionIsSupported } from './global-runtime/bun-runtime';
export { findInstalledPackageRoot, readPackageManifest, reconcileManagedArchctx, recordValue, verifyInstalledManagedRuntime } from './global-runtime/managed-runtime';
export type { PackageManifest } from './global-runtime/managed-runtime';
export { CANDIDATE_RECONCILE_STEP, reconciledByCandidate } from './global-runtime/candidate-handoff';
export { updateLeftoverSummary, updateRegisteredUpgradeSummary } from './global-runtime/upgrade-summary';
export { RETIRED_AGENT_FLEET_STEP, RETIRED_CLI_LINK_STEP, RETIRED_CLI_REFERENCES_STEP, RETIRED_WAZA_HOST_SURFACES_STEP } from './global-runtime/retired-surfaces';
export { GLOBAL_RULES_REFRESH_STEP, RUNTIME_IGNORE_RULES_STEP, configureProtectedHelperPlatform } from './global-runtime/host-setup';
export { VERIFY_SEATS_CONFIG_STEP, removeBrainRootConfiguration } from './global-runtime/configuration';
export { HERDR_CORE_STEP, ensureHerdrCore } from './global-runtime/herdr-core';
export type { HerdrCoreInstallInput, HerdrCoreInstallResult } from './global-runtime/herdr-core';
export { installAntigravityRuntime } from './global-runtime/antigravity';

/** Its detail carries the next step of a host, such as the Codex hook review. */
export const HOST_ADAPTERS_STEP = 'install host adapters';

function installHostAdapters(target: InstallTargetSpec, env: NodeJS.ProcessEnv | undefined, overrides: OverrideSelection | undefined): GlobalRuntimeStep {
  const installed = withProcessEnv(env, () => runInstall({ target, location: "global", overrides }));
  return {
    step: HOST_ADAPTERS_STEP,
    status: installed.exitCode === 0 ? "ok" : "failed",
    detail: installed.lines.join("; "),
  };
}

class RuntimeSetupFailure extends Error {
  constructor(readonly result: GlobalRuntimeResult) { super('runtime setup failed'); }
}

export function runGlobalRuntimeSetup(opts: GlobalRuntimeOptions = {}): GlobalRuntimeResult {
  const env = opts.env ?? process.env;
  requireHome(env);
  if (opts.transaction === undefined) {
    let recordedProfile: InstallProfile | undefined;
    try { recordedProfile = readRecordedInstallState(env)?.profile; } catch { recordedProfile = undefined; }
    assertCodegraphRetirementGate(env, runtimeCodegraphGateHosts(opts.target ?? 'both'), { profile: opts.profile ?? recordedProfile ?? 'local' });
  }
  if (opts.transaction !== undefined) return withHostConfigFileTransaction(opts.transaction, () => runGlobalRuntimeSetupInTransaction(opts));
  if (opts.plugins === undefined) requireInstallState(env);
  const profile = opts.profile ?? readRecordedInstallState(env)?.profile ?? 'local';
  try {
    return withHostConfigTransaction(env, undefined, (transaction, runtimeLock) => {
      const result = runGlobalRuntimeSetupInTransaction({ ...opts, profile, transaction, runtimeLock });
      if (result.exitCode !== 0) throw new RuntimeSetupFailure(result);
      return result;
    }, () => {
      if (profile === 'cloud') retireClaudeHookAdapters(env, true);
      recoverRetiredAgentFleet(env);
      recoverRetiredWazaRules(env);
      if (profile === 'local' && opts.hostAdapters !== false) adoptReleasedHooks(env);
    });
  } catch (error) {
    if (error instanceof RuntimeSetupFailure) return error.result;
    throw error;
  }
}

function runGlobalRuntimeSetupInTransaction(opts: GlobalRuntimeOptions): GlobalRuntimeResult {
  const sourceRoot = opts.sourceRoot ?? defaultSourceRoot();
  const cwd = opts.cwd ?? process.cwd();
  const target = opts.target ?? "both";
  const bunExecutable = resolveBunExecutable(opts.env);
  let env = bindBunRuntimeEnv(commandEnv(sourceRoot, opts.env), bunExecutable);
  const plugins = opts.plugins ?? enabledPlugins(requireInstallState(env));
  const profile = opts.profile ?? readRecordedInstallState(env)?.profile ?? 'local';
  const hostAdapters = profile === 'local' && opts.hostAdapters !== false;
  const piSelected = plugins.includes('pi');
  const updateMode = opts.updateMode === true;
  const steps: GlobalRuntimeStep[] = [];

  // Before any host write, Bun upgrade included: a refused file stops the update and changes nothing.
  if (updateMode) {
    const step = 'check MCP local config';
    const mcp = !plugins.includes('mcp') ? { status: 'skipped' as const, detail: 'mcp plugin not selected' }
      : opts.mcpLocalConfigCheck?.(env) ?? { status: 'skipped' as const, detail: 'no MCP local config check was given' };
    steps.push({ step, ...mcp });
    if (mcp.status === 'failed') return finalizeRuntimeResult(steps);
  }

  if (profile === 'cloud') {
    const step = 'retire Claude hook adapters';
    try {
      const { entries } = retireClaudeHookAdapters(env);
      if (entries.length) steps.push({ step, status: 'ok', detail: entries.map(({ path, action, changed, kept }) => [
        `${action} ${path}`,
        ...(changed?.length ? [`reverted entries: ${changed.join(', ')}`] : []),
        ...(kept?.length ? [`kept user entries: ${kept.join(', ')}`] : []),
      ].join('; ')).join('; ') });
    } catch (error) {
      steps.push({ step, status: 'failed', detail: (error as Error).message });
      return finalizeRuntimeResult(steps);
    }
  }

  const bunRuntime = ensureSupportedBunRuntime(cwd, env, bunExecutable);
  steps.push(bunRuntime);
  if (bunRuntime.status === "failed") {
    return finalizeRuntimeResult(steps);
  }

  // A bootstrap Bun is at the measured version, so the runtime step above never upgrades it before the import.
  try {
    const imported = importBunBootstrapRecord(env);
    steps.push({ step: BUN_BOOTSTRAP_STEP, status: imported === 'none' ? 'skipped' : 'ok',
      detail: { none: 'no Bun bootstrap record', imported: 'recorded the Bun that the bootstrap installed; no command removes it',
        already_recorded: 'the ledger already records this Bun', changed: 'the Bun binary changed since the bootstrap measured it, so rh records no Bun' }[imported] });
  } catch (error) {
    steps.push({ step: BUN_BOOTSTRAP_STEP, status: 'failed', detail: (error as Error).message });
    return finalizeRuntimeResult(steps);
  }

  // Read-only plan before any host write. A file that cannot be synced is
  // reported as skipped and never stops the run, because an older parent CLI
  // hands update to this candidate without --report-language. The process
  // that reaches the host-write section below applies this plan.
  const globalRules = preflightGlobalContextRefresh(sourceRoot, homeDir(env), globalRuntimeContextHosts(target, piSelected), opts.reportLanguage, updateMode);

  if (updateMode) {
    let backupPath: string | undefined;
    const beforeWrite = (path: string, text: string): void => {
      if (backupPath !== undefined) return;
      backupPath = writeUpdateBackup(path, text);
      steps.push({ step: 'back up global configuration', status: 'ok', detail: `Saved the configuration before update migrations to ${backupPath}.` });
    };
    try {
      const replaced: string[] = [];
      const migrated = migrateSeatsConfiguration(env, opts.runtimeLock, beforeWrite, undefined, change => replaced.push(change));
      steps.push({ step: MIGRATE_SEATS_STEP, status: migrated ? 'ok' : 'skipped', detail: migrated ? ['Wrote the migrated seat configuration.', ...replaced].join(' ') : 'No seats migration required.' });
    } catch (error) {
      steps.push({ step: MIGRATE_SEATS_STEP, status: 'failed', detail: error instanceof Error ? error.message : String(error) });
      return finalizeRuntimeResult(steps);
    }
    const docsStep = 'remove retired docs host settings';
    try {
      const removed = removeDocsHostConfiguration(env, opts.runtimeLock, beforeWrite);
      steps.push({ step: docsStep, status: removed ? 'ok' : 'skipped', detail: removed ? 'Removed docs host settings.' : 'No docs host settings.' });
    } catch (error) {
      steps.push({ step: docsStep, status: 'failed', detail: error instanceof Error ? error.message : String(error) });
      return finalizeRuntimeResult(steps);
    }
    const brainStep = 'remove the retired brainRoot configuration key';
    try {
      const removed = removeBrainRootConfiguration(env, opts.runtimeLock, beforeWrite);
      steps.push({ step: brainStep, status: removed ? 'ok' : 'skipped', detail: removed ? 'Removed brainRoot; every other configuration byte stays.' : 'No brainRoot key.' });
    } catch (error) {
      steps.push({ step: brainStep, status: 'failed', detail: error instanceof Error ? error.message : String(error) });
      return finalizeRuntimeResult(steps);
    }
    try {
      const backups = migrateAutopilotStates(env, cwd);
      steps.push({ step: MIGRATE_AUTOPILOT_STEP, status: backups.length > 0 ? 'ok' : 'skipped',
        detail: backups.length > 0 ? `Removed the retired fields. Saved each old state: ${backups.join(', ')}.` : 'No auto-pilot state migration required.' });
    } catch (error) {
      steps.push({ step: MIGRATE_AUTOPILOT_STEP, status: 'failed', detail: error instanceof Error ? error.message : String(error) });
      return finalizeRuntimeResult(steps);
    }
  }

  const protectedHelperPlatform = configureProtectedHelperPlatform(cwd, bunExecutable, env, process.platform, opts.runtimeLock);
  steps.push(protectedHelperPlatform);
  if (protectedHelperPlatform.status === 'failed') return finalizeRuntimeResult(steps);

  // Desktop ships Bun in its own bin directory. Its CLI and archctx change with the app.
  const desktop = dirname(process.execPath) === join(sourceRoot, "bin");
  if (!desktop && opts.installCli !== false) {
    const install = installCli(sourceRoot, cwd, bunExecutable, env, opts.installSpec);
    steps.push(install);
    if (updateMode && install.status === 'failed') return finalizeRuntimeResult(steps);
    // The parent has loaded predecessor contracts. The installed candidate owns
    // dependency verification as well as later host writes.
    if (updateMode && install.status === 'ok' && opts.installSpec && opts.candidateHandoff) {
      steps.push(reconcileWithInstalledCandidate({ ...opts, profile }, cwd, bunExecutable, env, target));
      return finalizeRuntimeResult(steps);
    }
    if (updateMode && install.status === "ok" && opts.installSpec) {
      steps.push(reconcileManagedRuntime(cwd, bunExecutable, env, opts.installSpec, plugins, true));
    }
    if (updateMode && steps.some((step) => step.status === "failed")) return finalizeRuntimeResult(steps);
  }
  else {
    steps.push({ step: "install repo-harness CLI", status: "skipped", detail: "disabled" });
    if (updateMode && opts.installSpec) steps.push(reconcileManagedRuntime(cwd, bunExecutable, env, opts.installSpec, plugins, !desktop));
    if (updateMode && steps.some((step) => step.status === "failed")) return finalizeRuntimeResult(steps);
  }

  if (updateMode && profile === 'local') {
    const seatsCheck = verifySeatsConfiguration(env);
    steps.push(seatsCheck);
    if (seatsCheck.status === 'failed') return finalizeRuntimeResult(steps);
  }

  const architectureConfiguration = configureArchitectureProjection(env, plugins, opts.runtimeLock);
  steps.push(architectureConfiguration);
  if (architectureConfiguration.status === 'failed') return finalizeRuntimeResult(steps);

  if (opts.syncSkill !== false) steps.push(syncRuntimeSkill(sourceRoot, plugins, target, env, opts.transaction, profile));
  else steps.push({ step: "sync repo-harness skill runtime", status: "skipped", detail: "disabled" });

  if (hostAdapters) steps.push(installHostAdapters(target, env, opts.overrides));
  else steps.push({ step: HOST_ADAPTERS_STEP, status: "skipped", detail: profile === 'cloud' ? 'cloud profile' : 'disabled' });

  // One-shot migration strictly in `rh update`: remove unchanged rh-recorded Waza rule files
  // and release Waza skill/lock ledger ownership before Antigravity refresh projects skills.
  if (updateMode && opts.transaction !== undefined && steps.every((step) => step.status !== "failed")) {
    const retirement = retireWazaHostSurfacesStep(env, opts.transaction, target);
    if (retirement) {
      steps.push(retirement);
      if (retirement.status === "failed") return finalizeRuntimeResult(steps);
    }
  }

  const refreshAntigravity = updateMode && target === 'both' && hasRecordedAntigravityState(env);
  if (refreshAntigravity) {
    const antigravity = refreshAntigravityRuntime(env, { ...opts, hostAdapters });
    steps.push(antigravity);
    if (antigravity.status === 'failed') return finalizeRuntimeResult(steps);
  }

  steps.push(installAgentFleet(sourceRoot, bunExecutable, env, opts.transaction));

  steps.push({ step: GLOBAL_RULES_REFRESH_STEP, ...applyGlobalContextRefresh(globalRules, homeDir(env)) });
  if (steps.at(-1)?.status === "failed") return finalizeRuntimeResult(steps);
  // After the refresh, so the managed block is current and every remaining call is in user text.
  if (updateMode) steps.push(findRetiredCliCalls(env, target, globalRules));

  const refreshExternalSkills = opts.externalSkills === true;
  if (refreshExternalSkills) {
    const mermaid = installMermaidSkill(sourceRoot, target, piSelected, env, updateMode, opts.transaction);
    steps.push(mermaid);
    if (mermaid.status === "failed") return finalizeRuntimeResult(steps);
  } else {
    steps.push({ step: "configure Mermaid skill", status: "skipped", detail: "disabled" });
    if (refreshAntigravity && opts.syncSkill !== false && opts.externalSkills === undefined) {
      const projection = projectAvailableAntigravitySkills(sourceRoot, env, opts.transaction);
      steps.push(projection);
      if (projection.status === 'failed') return finalizeRuntimeResult(steps);
    }
  }

  if (opts.obsidianSkills === true) {
    const catalog = loadSkillSurfaceCatalog(sourceRoot);
    const selection = requiredExplicitExternalDependencyInstallGroups(
      catalog,
      "obsidian-memory",
      hostIds(target),
    );
    if (selection.status !== "selected") {
      steps.push({
        step: "configure Obsidian companion Skills",
        status: "failed",
        detail: selection.status === "missing"
          ? `required Obsidian dependency ${selection.name} is missing for the selected host target`
          : selection.status === "not_explicit_only"
            ? `catalog package ${selection.name} must remain explicit-only`
            : `catalog package ${selection.name} requires a pinned tree integrity digest`,
      });
    } else if (selection.owner !== 'core' && !plugins.includes(selection.owner)) {
      steps.push({
        step: "configure Obsidian companion Skills",
        status: "failed",
        detail: `--with-obsidian-skills needs the ${selection.owner} plugin; run: ${installSelectionCommand(withPlugin(plugins, selection.owner))} --with-obsidian-skills`,
      });
    } else {
      for (const { provider, hosts, skills, integrityBySkill } of selection.groups) {
        steps.push(installExternalSkillGroup(
          sourceRoot,
          targetFromHostIds(hosts),
          piSelected,
          provider,
          skills,
          integrityBySkill,
          env,
          updateMode,
          opts.transaction,
        ));
        if (steps.at(-1)?.status === "failed") break;
      }
    }
  } else {
    steps.push({
      step: "configure Obsidian companion Skills",
      status: "skipped",
      detail: "requires explicit --with-obsidian-skills opt-in",
    });
  }

  if (plugins.includes('cross-review') || plugins.includes('peer-runtime')) {
    steps.push(...syncCrossReviewSkills(sourceRoot, target, env, plugins, opts.transaction));
  } else {
    steps.push({ step: "cross-review skills", status: "skipped", detail: "cross-review and peer-runtime plugins not selected" });
  }

  if (profile === 'cloud') {
    const cloudHerdrDetail = `remote-only: the cloud profile does not install Herdr; ${REMOTE_ONLY_GUIDANCE}`;
    steps.push({ step: HERDR_CORE_STEP, status: "skipped", detail: cloudHerdrDetail });
    steps.push({ step: HERDR_SKILL_STEP, status: "skipped", detail: cloudHerdrDetail });
  } else if (steps.every((step) => step.status !== "failed")) {
    const herdr = loadSkillSurfaceCatalog(sourceRoot).packages.find((pkg) => pkg.name === "herdr");
    if (herdr === undefined) steps.push({ step: HERDR_CORE_STEP, status: "failed", detail: "the skill-surface catalog has no herdr package" });
    else if (!ownerEnabled(herdr.owner, plugins)) steps.push({ step: HERDR_CORE_STEP, status: "skipped", detail: `no selected plugin needs hc (herdr owner ${herdr.owner})` });
    else {
      const hc = ensureHerdrCore({ cwd, env, command: updateMode ? "update" : "install", platform: `${process.platform}-${process.arch}`, minVersion: HC_MIN_VERSION, assets: HC_RELEASE_ASSETS });
      steps.push(hc.step);
      // The directory that this run wrote, never a searched one; the user PATH stays unchanged.
      if (hc.pathEntry !== null) env = { ...env, PATH: [hc.pathEntry, env.PATH].filter(Boolean).join(delimiter) };
    }
  }
  if (profile === 'local' && steps.every((step) => step.status !== "failed")) steps.push(configureRequiredHerdrSkill(target, env, opts.transaction, piSelected));
  if (steps.every((step) => step.status !== 'failed')) {
    steps.push(installPiPackage(bunGlobalPackageRoot(env)!, piSelected && target === 'both' && hostAdapters, env));
  }
  if (steps.every((step) => step.status !== 'failed')) {
    const retiredProvider = retirePiAntigravityAcpPackage(env);
    if (retiredProvider.status !== 'skipped') steps.push(retiredProvider);
  }
  steps.push(...writeRuntimeIgnoreRules(env, updateMode));
  if (opts.transaction !== undefined && steps.every(step => step.status !== 'failed')) {
    const retirement = retireFleet(env, opts.transaction);
    if (retirement) steps.push(retirement);
  }
  if (opts.transaction !== undefined && steps.every(step => step.status !== 'failed')) {
    recordFreshHostCodegraphMarkers(env, runtimeCodegraphGateHosts(target));
  }
  // Last, and only after every other step passed: a failed update keeps the previous command.
  if (updateMode && steps.every(step => step.status !== 'failed')) steps.push(retireCliLink(env));
  return finalizeRuntimeResult(steps);
}
