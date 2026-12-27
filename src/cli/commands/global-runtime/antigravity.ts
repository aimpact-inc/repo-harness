import { hostConfigPaths } from "../../../effects/host-config/store";
import { configureRequiredHerdrSkill } from "../herdr-skill";
import type { RuntimeTransactionContext } from '../../../effects/locking/runtime-transaction-lock';
import { existsSync } from "fs";
import { join } from "path";
import { runInstall, type InstallCommandOptions, type InstallCommandResult } from "../install";
import { withHostConfigTransaction } from "../../installer/install-profile";
import { assertCodegraphRetirementGate, recordFreshHostCodegraphMarkers } from "../../installer/codegraph-retirement";
import { stagedSkillRoot } from "../../../effects/host-skill-roots";
import { projectStagedSkills } from './external-skills';
import { homeDir, withProcessEnv } from './shared';
import { readSkillSurfaceCatalog } from '../../../effects/skill-catalog';
import type { GlobalRuntimeOptions, GlobalRuntimeStep } from './types';

class AntigravityRuntimeInstallFailure extends Error {
  constructor(readonly result: InstallCommandResult) { super('Antigravity install failed'); }
}

export function installAntigravityRuntime(
  env: NodeJS.ProcessEnv,
  runtimeLock: RuntimeTransactionContext,
  options: Pick<InstallCommandOptions, 'reportLanguage' | 'syncSkill' | 'hooks' | 'updateMode'>,
): InstallCommandResult {
  assertCodegraphRetirementGate(env, 'antigravity');
  try {
    return withHostConfigTransaction(env, undefined, (transaction) => {
      const target = 'antigravity';
      const result = runInstall({ target, location: 'global', transaction, ...options });
      if (result.exitCode !== 0) throw new AntigravityRuntimeInstallFailure(result);
      const herdr = configureRequiredHerdrSkill(target, env, transaction);
      result.lines.push(`[${target}] ${herdr.status}: ${herdr.step}${herdr.detail ? ` (${herdr.detail})` : ''}`);
      if (herdr.status === 'failed') throw new AntigravityRuntimeInstallFailure({ exitCode: 1, lines: result.lines });
      recordFreshHostCodegraphMarkers(env, ['antigravity']);
      return result;
    }, undefined, { runtimeLock, snapshotPaths: [hostConfigPaths(env).ledger] });
  } catch (error) {
    if (error instanceof AntigravityRuntimeInstallFailure) return error.result;
    throw error;
  }
}

export function refreshAntigravityRuntime(env: NodeJS.ProcessEnv, opts: GlobalRuntimeOptions): GlobalRuntimeStep {
  const step = 'refresh Antigravity runtime';
  const result = withProcessEnv(env, () => runInstall({
    target: 'antigravity', location: 'global', updateMode: true, hooks: opts.hostAdapters,
    syncSkill: opts.syncSkill, reportLanguage: opts.reportLanguage, transaction: opts.transaction,
  }));
  return { step, status: result.exitCode === 0 ? 'ok' : 'failed', detail: result.lines.join('; ') };
}

export function projectAvailableAntigravitySkills(sourceRoot: string, env: NodeJS.ProcessEnv, transaction?: string): GlobalRuntimeStep {
  const step = 'project staged Antigravity skills';
  const staged = stagedSkillRoot(homeDir(env));
  const skills = readSkillSurfaceCatalog(sourceRoot).packages
    .filter(pkg => pkg.kind === 'external' && !pkg.explicitOnly && pkg.provider !== 'tw93/Waza' && pkg.hosts.includes('antigravity'))
    .map(pkg => pkg.name)
    .filter(name => existsSync(join(staged, name, 'SKILL.md')));
  if (skills.length === 0) return { step, status: 'skipped', detail: 'no staged external skills' };
  return projectStagedSkills(skills, 'antigravity', false, env, step, transaction);
}
