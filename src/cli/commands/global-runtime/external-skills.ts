import { antigravitySkillsDirHostPath, checkAntigravityPath, openHostConfigGate } from "../../../effects/host-config/gate";
import { pathRecordIsCurrent, pathRecordKey, readPathRecords } from '../../../effects/host-config/path-records';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, relative } from "path";
import { hasRecordedAntigravityState } from "../../installer/targets/antigravity";
import type { InstallTargetSpec } from "../install";
import { jsonFragment } from "../../../core/host-config/json-fragment";
import { skillTreeSha256 } from "../../../effects/skill-tree-integrity";
import { ownerForInstallPath, withHostConfigTransaction } from "../../installer/install-profile";
import { antigravitySkillRoot, hostSkillRoot, providerSkillLock, stagedSkillRoot } from "../../../effects/host-skill-roots";
import { MEASURED_INSTALLERS } from "../../../effects/host-config/delegated";
import { externalSkillGroupsFromCatalog, homeDir, hostIds, pathEntryExists, runProcess, withStepName } from './shared';
import { readSkillSurfaceCatalog } from '../../../effects/skill-catalog';
import type { GlobalRuntimeStep } from './types';

/**
 * The Skills CLI agent for every `skills add`. `codex` is a universal agent:
 * its global skills root is `stagedSkillRoot()`, so the provider writes the
 * staging copy in copy and symlink mode alike. `claude-code` alone selects
 * copy mode into `~/.claude/skills` and writes no staging copy.
 * `projectStagedSkills` links the host roots from staging.
 */
const STAGING_PROVIDER_AGENT = "codex";
function externalSkillStepName(provider: string): string {
  if (provider === "BfdCampos/dotfiles") return "configure Mermaid skill";
  if (provider.startsWith("kepano/obsidian-skills#")) return "configure Obsidian companion Skills";
  return `configure external skills ${provider}`;
}

/** The path with the links of its nearest existing ancestor followed. */
function canonicalOfNearestAncestor(path: string): string {
  let ancestor = path;
  while (!pathEntryExists(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) return path;
    ancestor = parent;
  }
  return join(realpathSync(ancestor), relative(ancestor, path));
}

/** The Skills CLI at the version whose write set was measured (#2852); rh pins it, so the table is the version check. */
const SKILLS_CLI = `skills@${MEASURED_INSTALLERS.skills}`;

function skillsAddArgs(provider: string, skills: readonly string[]): string[] {
  return [SKILLS_CLI, "add", provider, "-g", "-a", STAGING_PROVIDER_AGENT, "-s", ...skills, "-y"];
}

/** True when the staged skill is absent, or is rh's current entry of its owner: only then may the Skills CLI write it. */
function stagedSkillWritable(path: string, env: NodeJS.ProcessEnv): boolean {
  if (!pathEntryExists(path)) return true;
  const key = pathRecordKey(env, path);
  const record = readPathRecords(env)[key];
  return record !== undefined && record.kind !== 'user_managed' && record.owner === ownerForInstallPath(path, env) && pathRecordIsCurrent(key, record, 'refresh');
}

/**
 * `skills add` as a delegated writer: the gate records the staged skill
 * directories and their lock entries (`skills.<name>`) that the call created
 * or refreshed, and reports a change outside them. A staged skill that rh does
 * not own stays out of the call and keeps its bytes.
 */
function addStagedSkills(sourceRoot: string, provider: string, requested: readonly string[], env: NodeJS.ProcessEnv | undefined, transaction: string | undefined, stepName: string):
  { readonly step: GlobalRuntimeStep; readonly notes: readonly string[] } {
  const environment = env ?? process.env;
  const home = homeDir(env);
  const root = stagedSkillRoot(home);
  const skills = requested.filter((skill) => stagedSkillWritable(join(root, skill), environment));
  const kept = requested.filter((skill) => !skills.includes(skill)).map((skill) => `kept unowned staged skill ${join(root, skill)}`);
  if (!skills.length) return { step: { step: stepName, status: "ok" }, notes: kept };
  const owners = [...new Set(skills.map((skill) => ownerForInstallPath(join(root, skill), environment)))];
  if (owners.length !== 1 || owners[0] === null) return { step: { step: stepName, status: "failed", detail: `the staged skills ${skills.join(',')} have no single owner` }, notes: [] };
  const owner = owners[0];
  const lockPath = providerSkillLock(home, environment).path;
  let run: GlobalRuntimeStep | null = null as GlobalRuntimeStep | null;
  try {
    const gate = openHostConfigGate({ env });
    const { unattributed } = withHostConfigTransaction(environment, transaction, (txRoot) => gate.delegate([
      ...skills.map((skill) => ({ path: join(root, skill), owner })),
      { path: lockPath, owner, selectors: skills.map((skill) => `skills.${skill}`) },
    ], () => {
      run = runProcess("bunx", skillsAddArgs(provider, skills), sourceRoot, env);
      if (run.status === "failed") throw new Error(`${SKILLS_CLI} add ${provider} failed`);
    }, { transaction: txRoot }));
    // A lock entry that was there before the call (an rh killed mid-call, or the user) gets no record: report it, claim nothing (D4b).
    const lock = existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : null;
    const recorded = new Set(gate.recorded(lockPath).map((record) => record.selector));
    const unowned = lock === null ? [] : skills.filter((skill) => !recorded.has(`skills.${skill}`) && jsonFragment.locate(lock, `skills.${skill}`))
      .map((skill) => `kept unowned lock entry skills.${skill} in ${lockPath}`);
    return { step: run!, notes: [...kept, ...unowned, ...unattributed.map((diff) => `${diff.code}: ${diff.path} ${diff.sha256 ?? 'removed'}`)] };
  } catch (error) {
    return { step: run?.status === "failed" ? run : { step: stepName, status: "failed", detail: (error as Error).message }, notes: [] };
  }
}

/** The projection result carries the notes of the Skills CLI call before it. */
function withNotes(step: GlobalRuntimeStep, notes: readonly string[]): GlobalRuntimeStep {
  return notes.length && step.status === "ok" ? { ...step, detail: [step.detail, ...notes].filter(Boolean).join('; ') } : step;
}

export function installExternalSkillGroup(
  sourceRoot: string,
  target: InstallTargetSpec,
  piSelected: boolean,
  provider: string,
  skills: readonly string[],
  integrityBySkill: Readonly<Record<string, string | null>>,
  env?: NodeJS.ProcessEnv,
  refresh = false,
  transaction?: string,
): GlobalRuntimeStep {
  const stepName = externalSkillStepName(provider);
  const home = homeDir(env);
  const skillsRoot = stagedSkillRoot(home);
  const canonicalSkillsRoot = stagedSkillRoot(realpathSync(home));
  const preflight = preflightStagedSkillProjection(skills, target, piSelected, env, stepName);
  if (preflight) return preflight;
  const missing = skills.filter((skill) => !existsSync(join(skillsRoot, skill, 'SKILL.md')));
  const selected = refresh ? skills : missing;
  const ordinaryMissing = selected.filter((skill) => integrityBySkill[skill] == null);
  let notes: readonly string[] = [];
  if (ordinaryMissing.length > 0) {
    const added = addStagedSkills(sourceRoot, provider, ordinaryMissing, env, transaction, stepName);
    if (added.step.status === 'failed') return withStepName(added.step, stepName, `target=${target}; missing=${ordinaryMissing.join(',')}`);
    notes = added.notes;
  }

  const integrityMissing = selected.filter((skill) => integrityBySkill[skill] != null);
  if (integrityMissing.length > 0) {
    const isolatedHome = mkdtempSync(join(tmpdir(), "repo-harness-skill-stage-"));
    const isolatedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(env ?? {}),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      XDG_CONFIG_HOME: join(isolatedHome, ".config"),
      XDG_CACHE_HOME: join(isolatedHome, ".cache"),
      XDG_STATE_HOME: join(isolatedHome, ".local", "state"),
      BUN_INSTALL: join(isolatedHome, ".bun"),
      BUN_INSTALL_CACHE_DIR: join(isolatedHome, ".bun", "install", "cache"),
      NPM_CONFIG_CACHE: join(isolatedHome, ".npm"),
      npm_config_cache: join(isolatedHome, ".npm"),
    };
    // Custom host roots would defeat isolation even with HOME redirected.
    for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "AGENTS_HOME", "SKILLS_HOME"]) {
      delete isolatedEnv[key];
    }
    try {
      const step = runProcess("bunx", skillsAddArgs(provider, integrityMissing), sourceRoot, isolatedEnv);
      if (step.status === "failed") {
        return withStepName(step, stepName, `isolated target=${target}; missing=${integrityMissing.join(',')}`);
      }

      for (const skill of integrityMissing) {
        const expected = integrityBySkill[skill]!;
        const isolatedSkill = join(stagedSkillRoot(isolatedHome), skill);
        let actual: string;
        try {
          actual = skillTreeSha256(isolatedSkill);
        } catch (error) {
          return { step: stepName, status: "failed", detail: `cannot verify isolated staging integrity for ${skill}: ${(error as Error).message}` };
        }
        if (actual !== expected) {
          return { step: stepName, status: "failed", detail: `isolated staging integrity mismatch for ${skill}: expected=${expected}; actual=${actual}` };
        }
      }
      // A linked staging root would put the verified trees outside HOME: the write stops first.
      let parent: string;
      try {
        parent = canonicalOfNearestAncestor(skillsRoot);
      } catch (error) {
        return { step: stepName, status: "failed", detail: `staging parent escapes canonical authority: expected=${canonicalSkillsRoot}; ${(error as Error).message}` };
      }
      if (parent !== canonicalSkillsRoot) {
        return { step: stepName, status: "failed", detail: `staging parent escapes canonical authority: expected=${canonicalSkillsRoot}; actual=${parent}` };
      }
      // The verified trees reach staging through the gate: an unowned or changed entry stops the write, and the
      // transaction rollback puts back what the gate replaced.
      const environment = env ?? process.env;
      try {
        withHostConfigTransaction(environment, transaction, (txRoot) => openHostConfigGate({ env }).writePaths(integrityMissing.map((skill) => {
          const path = join(skillsRoot, skill);
          const owner = ownerForInstallPath(path, environment);
          if (owner === null) throw new Error(`no skill owner: ${path}`);
          return { path, owner, entry: { type: 'directory' as const, source: join(stagedSkillRoot(isolatedHome), skill) } };
        }), { transaction: txRoot }));
      } catch (error) {
        return { step: stepName, status: "failed", detail: (error as Error).message };
      }
    } finally {
      rmSync(isolatedHome, { recursive: true, force: true });
    }
  }
  for (const skill of skills) {
    const expected = integrityBySkill[skill];
    if (expected === null || expected === undefined) continue;
    const installed = join(skillsRoot, skill);
    try {
      const stat = lstatSync(installed);
      const canonicalRoot = realpathSync(skillsRoot);
      if (
        canonicalRoot !== canonicalSkillsRoot
        || !stat.isDirectory()
        || stat.isSymbolicLink()
        || realpathSync(installed) !== join(canonicalRoot, skill)
      ) {
        return { step: stepName, status: "failed", detail: `refusing non-canonical integrity staging root for ${skill}: ${installed}` };
      }
      const actual = skillTreeSha256(installed);
      if (actual !== expected) {
        return { step: stepName, status: "failed", detail: `staging integrity mismatch for ${skill}: expected=${expected}; actual=${actual}` };
      }
    } catch (error) {
      return { step: stepName, status: "failed", detail: `cannot verify staging integrity for ${skill}: ${(error as Error).message}` };
    }
  }
  return withNotes(projectStagedSkills(skills, target, piSelected, env, stepName, transaction), notes);
}
type StagedSkillTarget = InstallTargetSpec | 'antigravity';

/** Pi follows the plugin selection. Antigravity follows explicit installation or its ledger. */
function stagedProjectionRoots(home: string, target: StagedSkillTarget, piSelected: boolean, env: NodeJS.ProcessEnv): string[] {
  const hosts = target === 'antigravity' ? [] : hostIds(target);
  const roots = hosts.map((host) => hostSkillRoot(home, host, env));
  if (target === 'both' && piSelected) roots.push(hostSkillRoot(home, 'pi', env));
  if (target === 'antigravity' || hasRecordedAntigravityState(env)) {
    checkAntigravityPath(antigravitySkillsDirHostPath(env), 'directory');
    roots.push(antigravitySkillRoot(home));
  }
  return roots;
}

function preflightStagedSkillProjection(
  skills: readonly string[],
  target: StagedSkillTarget,
  piSelected: boolean,
  env: NodeJS.ProcessEnv | undefined,
  step: string,
): GlobalRuntimeStep | null {
  const environment = env ?? process.env;
  const roots = stagedProjectionRoots(homeDir(environment), target, piSelected, environment);
  const records = readPathRecords(environment);
  for (const skill of skills) for (const root of roots) {
    const destination = join(root, skill);
    if (!pathEntryExists(destination)) continue;
    const key = pathRecordKey(environment, destination);
    const record = records[key];
    if (!record || record.kind === 'user_managed' || record.owner !== ownerForInstallPath(destination, environment)
      || !pathRecordIsCurrent(key, record, 'refresh')) return { step, status: 'failed', detail: 'refusing to refresh unowned host skill ' + destination + '; preserve or move this path, then run: rh install --target ' + target };
  }
  return null;
}

export function projectStagedSkills(
  skills: readonly string[], target: StagedSkillTarget, piSelected: boolean,
  env: NodeJS.ProcessEnv | undefined, step: string, transaction?: string,
): GlobalRuntimeStep {
  const environment = env ?? process.env;
  const home = homeDir(environment);
  try {
    const roots = stagedProjectionRoots(home, target, piSelected, environment);
    const writes = skills.flatMap(skill => {
      const source = join(stagedSkillRoot(home), skill);
      if (!existsSync(join(source, 'SKILL.md'))) throw new Error('staging skill missing after install: ' + source);
      return roots.map(root => {
        const path = join(root, skill);
        const owner = ownerForInstallPath(path, environment);
        if (owner === null) throw new Error('no skill owner: ' + path);
        return { path, owner, entry: { type: 'symlink' as const, target: source } };
      });
    });
    withHostConfigTransaction(environment, transaction, root => openHostConfigGate({ env: environment }).writePaths(writes, { transaction: root }));
    return { step, status: 'ok', detail: 'projected ' + writes.length + ' host skills' };
  } catch (error) { return { step, status: 'failed', detail: (error as Error).message }; }
}
export function installMermaidSkill(sourceRoot: string, target: InstallTargetSpec, piSelected: boolean, env?: NodeJS.ProcessEnv, refresh = false, transaction?: string): GlobalRuntimeStep {
  const mermaidSkills = externalSkillGroupsFromCatalog(readSkillSurfaceCatalog(sourceRoot)).get("BfdCampos/dotfiles") ?? [];
  const installed = join(stagedSkillRoot(homeDir(env)), 'mermaid', 'SKILL.md');
  const preflight = preflightStagedSkillProjection(mermaidSkills, target, piSelected, env, 'configure Mermaid skill');
  if (preflight) return preflight;
  let notes: readonly string[] = [];
  if (refresh || !existsSync(installed)) {
    const added = addStagedSkills(sourceRoot, "BfdCampos/dotfiles", mermaidSkills, env, transaction, "configure Mermaid skill");
    if (added.step.status === 'failed') return withStepName(added.step, "configure Mermaid skill", `target=${target}`);
    notes = added.notes;
  }
  return withNotes(projectStagedSkills(mermaidSkills, target, piSelected, env, 'configure Mermaid skill', transaction), notes);
}
