import { chmodSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { parseJsonText } from '../../core/evidence/file-syntax';
import { resolveGitCommonDirectory } from '../git/common-directory';
import { gitSpawnSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import { isRegisteredRepoHarnessRoot } from '../repo-registry';
import { requireHome } from '../repo-harness-home';

/*
 * Claude Code (2.1.341, probed) starts a linked worktree without its trust prompt only when its global config holds
 * `projects[<key>].hasTrustDialogAccepted: true`. The key is the primary checkout when the git common directory is
 * `<checkout>/.git`, and `worktrees:<common dir>` with `--separate-git-dir`. Trust on a parent folder (such as /tmp)
 * does not count. Windows keys use forward slashes (`C:/Users/...`). Owner authorization (2026-12-11): rh writes that
 * one key for registered repositories. Claude itself saves the file by temp file + rename with no lock and reloads it on
 * an outside change, so this writer saves the same way and reads the key back.
 */

type ClaudeConfig = Record<string, unknown> & { projects?: Record<string, unknown> };

function claudeConfigPath(env: NodeJS.ProcessEnv): string {
  return join(env.CLAUDE_CONFIG_DIR || requireHome(env), '.claude.json');
}

function projectKey(primaryCheckout: string): string {
  return process.platform === 'win32' ? primaryCheckout.replaceAll('\\', '/') : primaryCheckout;
}

function readClaudeConfig(path: string): ClaudeConfig | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const config = parseJsonText(text, path);
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw new Error(`${path} is not a JSON object`);
  return config as ClaudeConfig;
}

function trusted(config: ClaudeConfig | null, key: string): boolean {
  const entry = config?.projects?.[key];
  return typeof entry === 'object' && entry !== null && (entry as { hasTrustDialogAccepted?: unknown }).hasTrustDialogAccepted === true;
}

function writeTrust(path: string, config: ClaudeConfig, key: string): void {
  const target = realpathSync(path);
  const projects = { ...(config.projects ?? {}) };
  projects[key] = { ...(projects[key] as Record<string, unknown> | undefined), hasTrustDialogAccepted: true };
  const temp = join(dirname(target), `${basename(target)}.tmp.rh.${process.pid}.${randomBytes(6).toString('hex')}`);
  const mode = statSync(target).mode & 0o777;
  try {
    writeFileSync(temp, `${JSON.stringify({ ...config, projects }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(temp, mode);
    renameSync(temp, target);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* the rename already moved it, or it was never created */ }
    throw error;
  }
}

function topLevel(repoRoot: string): string {
  const run = gitSpawnSync(['rev-parse', '--show-toplevel'], { cwd: repoRoot, env: withoutRepositorySelectingGitEnv(), encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`git rev-parse --show-toplevel failed in ${repoRoot}: ${(run.stderr ?? '').trim().slice(0, 300)}`);
  return realpathSync(run.stdout.trim());
}

/** The trust key that a Claude seat in a linked worktree of `repoRoot` needs, and where a person grants it by hand. */
function claudeTrustTarget(repoRoot: string): { readonly key: string; readonly checkout: string; readonly manual: string } {
  const commonDir = resolveGitCommonDirectory(repoRoot);
  if (basename(commonDir) === '.git') {
    const checkout = dirname(commonDir);
    return { key: projectKey(checkout), checkout, manual: `Run claude in ${checkout} once and choose Yes: that trust covers every worktree of the repository.` };
  }
  return { key: `worktrees:${projectKey(commonDir)}`, checkout: topLevel(repoRoot),
    manual: `Run claude in one linked worktree of ${commonDir} once and choose Yes: that trust covers every worktree listed there.` };
}

/**
 * Null when Claude Code trusts the linked worktrees of the repository at `repoRoot` (any directory of its primary
 * checkout or of a linked worktree), writing that trust first for a registered repository; else the refusal.
 * `read_only` accepts only trust that already stands and never writes.
 */
export function claudeRepositoryRefusal(repoRoot: string, env: NodeJS.ProcessEnv, mode: 'grant' | 'read_only' = 'grant'): string | null {
  const { key, checkout, manual } = claudeTrustTarget(repoRoot);
  const path = claudeConfigPath(env);
  const config = readClaudeConfig(path);
  if (trusted(config, key)) return null;
  if (config === null) return `Claude Code has no ${path} yet, so a Claude seat would stop at its first-run screens. ${manual}`;
  if (mode === 'read_only') return `Claude Code has not trusted the worktrees of ${checkout}. ${manual}`;
  if (!isRegisteredRepoHarnessRoot(checkout, { env })) {
    return `Claude Code has not trusted the worktrees of ${checkout}, and rh writes that trust only for a registered repository. ${manual}`;
  }
  writeTrust(path, config, key);
  if (!trusted(readClaudeConfig(path), key)) throw new Error(`The Claude Code trust ${key} did not persist in ${path}.`);
  return null;
}
