import { chmodSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { parseJsonText } from '../../core/evidence/file-syntax';
import { resolveGitCommonDirectory } from '../git/common-directory';
import { isRegisteredRepoHarnessRoot } from '../repo-registry';
import { requireHome } from '../repo-harness-home';

/*
 * Claude Code (2.1.341, probed) starts a linked worktree without its trust prompt only when its global config holds
 * `projects[<primary checkout>].hasTrustDialogAccepted: true`. Trust on a parent folder (such as /tmp) does not reach
 * a checkout. Windows keys use forward slashes (`C:/Users/...`). Owner authorization (2026-12-11): rh writes that one
 * key for registered repositories. Claude itself saves the file by temp file + rename with no lock and reloads it on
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

/**
 * Null when Claude Code trusts the primary checkout of the repository at `repoRoot` (any directory of the primary
 * checkout or a linked worktree), writing that trust first for a registered repository; else the refusal.
 */
export function claudeRepositoryRefusal(repoRoot: string, env: NodeJS.ProcessEnv): string | null {
  const commonDir = resolveGitCommonDirectory(repoRoot);
  const primaryCheckout = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
  const key = projectKey(primaryCheckout);
  const path = claudeConfigPath(env);
  const config = readClaudeConfig(path);
  if (trusted(config, key)) return null;
  const manual = `Run claude in ${primaryCheckout} once and choose Yes: that trust covers every worktree of the repository.`;
  if (config === null) return `Claude Code has no ${path} yet, so a Claude seat would stop at its first-run screens. ${manual}`;
  if (!isRegisteredRepoHarnessRoot(primaryCheckout, { env })) {
    return `Claude Code has not trusted ${primaryCheckout}, and rh writes that trust only for a registered repository. ${manual}`;
  }
  writeTrust(path, config, key);
  if (!trusted(readClaudeConfig(path), key)) throw new Error(`The Claude Code trust of ${primaryCheckout} did not persist in ${path}.`);
  return null;
}
