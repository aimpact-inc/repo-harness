import { realpathSync, statSync } from 'fs';
import { isAbsolute, join, resolve } from 'path';
import { isPathInside } from './path-containment';
import { piAgentDir } from './pi-agent-dir';

/**
 * Host skill root rules. Every host skill writer derives its root here:
 * scripts/sync-codex-installed-copies.sh (through skill-surface-select.ts
 * selection-projection), the bundled and staged skill projections, the Herdr
 * skill, the Strategy Skill, and install ownership.
 */
export const SKILL_HOSTS = ['claude', 'codex', 'pi'] as const;
export type SkillHost = (typeof SKILL_HOSTS)[number];

export function hostSkillRoot(home: string, host: SkillHost, env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (host === 'pi') return join(piAgentDir(home, env), 'skills');
  return join(home, `.${host}`, 'skills');
}

export function bunGlobalPackageRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const bunInstall = env.BUN_INSTALL;
  const home = env.HOME ?? env.USERPROFILE;
  const bunRoot = bunInstall ? resolve(bunInstall) : home ? join(resolve(home), '.bun') : null;
  return bunRoot ? join(bunRoot, 'install', 'global', 'node_modules', 'repo-harness') : null;
}

/** Resolve both paths so a package subpath that links outside gives no ownership. */
export function resolvesIntoGlobalPackage(link: string, env: NodeJS.ProcessEnv): boolean {
  const root = bunGlobalPackageRoot(env);
  if (root === null) return false;
  try {
    return statSync(root).isDirectory() && isPathInside(realpathSync.native(root), realpathSync.native(link));
  } catch {
    return false;
  }
}

/** Antigravity is opt-in; default skill sync and SKILL_HOSTS never touch ~/.gemini. */
export function antigravitySkillRoot(home: string): string {
  return join(home, '.gemini', 'config', 'skills');
}

/** Antigravity seat agents are opt-in; materialized on agy seat launch under ~/.gemini/config/agents. */
export function antigravityAgentRoot(home: string): string {
  return join(home, '.gemini', 'config', 'agents');
}

/** The Skills CLI staging root. Host roots link staged skills from here. */
export function stagedSkillRoot(home: string): string {
  return join(home, '.agents', 'skills');
}

export interface ProviderSkillLock {
  /** The write scope for path checks: XDG_STATE_HOME when set, else HOME. */
  readonly root: string;
  readonly path: string;
}

/**
 * The Skills CLI global lock, by the provider's own rule (skills 1.7.4
 * getSkillLockPath): a non-empty XDG_STATE_HOME moves the lock out of
 * ~/.agents. Install snapshot, rollback, profile switch and uninstall use
 * this one path. A relative XDG_STATE_HOME is invalid under the XDG spec, and
 * the provider resolves it from another working directory, so it fails closed.
 */
export function providerSkillLock(home: string, env: Readonly<Record<string, string | undefined>>): ProviderSkillLock {
  const state = env.XDG_STATE_HOME;
  if (!state) return { root: home, path: join(home, '.agents', '.skill-lock.json') };
  if (!isAbsolute(state)) throw new Error(`XDG_STATE_HOME must be an absolute path: ${state}`);
  return { root: state, path: join(state, 'skills', '.skill-lock.json') };
}

export interface SyncSkillRoots {
  readonly pi: string | null;
  readonly codex: string;
  /** Null when an explicit CODEX_SKILLS_ROOT comes without CLAUDE_SKILLS_ROOT. */
  readonly claude: string | null;
  /** An explicit CODEX_SKILLS_ROOT selects copy mode unless the caller sets a mode. */
  readonly overridden: boolean;
}

function withoutTrailingSlash(root: string): string {
  return root.endsWith('/') ? root.slice(0, -1) : root;
}

/**
 * The roots that the shell skill sync writes for a plugin selection. An empty
 * variable counts as unset. The Pi root is the `pi` plugin's surface, so it is
 * a root only when the selection includes `pi`.
 */
export function syncSkillRoots(env: Readonly<Record<string, string | undefined>>, home: string, plugins: readonly string[]): SyncSkillRoots {
  const claudeOverride = env.CLAUDE_SKILLS_ROOT ? withoutTrailingSlash(env.CLAUDE_SKILLS_ROOT) : null;
  if (env.CODEX_SKILLS_ROOT) {
    return { codex: withoutTrailingSlash(env.CODEX_SKILLS_ROOT), claude: claudeOverride, pi: null, overridden: true };
  }
  return { codex: hostSkillRoot(home, 'codex'), claude: claudeOverride ?? hostSkillRoot(home, 'claude'), pi: env.REPO_HARNESS_INCLUDE_PI === '0' || !plugins.includes('pi') ? null : hostSkillRoot(home, 'pi', env), overridden: false };
}
