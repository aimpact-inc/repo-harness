import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseJsonText } from '../../core/evidence/file-syntax';
import { resolveGitCommonDirectory } from '../git/common-directory';
import { requireHome } from '../repo-harness-home';

/**
 * Claude Code (2.1.341, probed) starts a linked worktree without its trust prompt only when its global config holds
 * `projects[<primary checkout>].hasTrustDialogAccepted: true`. Trust on a parent folder does not reach the checkout.
 * A "Yes" in any worktree writes that primary-checkout key, so one acceptance covers every later worktree.
 * Only that one field is read; the file can hold login data.
 */
function claudeTrustsCheckout(primaryCheckout: string, env: NodeJS.ProcessEnv): boolean {
  const path = join(env.CLAUDE_CONFIG_DIR || requireHome(env), '.claude.json');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const projects = (parseJsonText(text, path) as { projects?: unknown } | null)?.projects;
  if (typeof projects !== 'object' || projects === null) return false;
  const entry = (projects as Record<string, unknown>)[primaryCheckout];
  return typeof entry === 'object' && entry !== null && (entry as { hasTrustDialogAccepted?: unknown }).hasTrustDialogAccepted === true;
}

/**
 * Null when Claude Code trusts the primary checkout of the repository at `repoRoot` (any directory of the primary
 * checkout or a linked worktree), else the refusal that names the one-time owner step.
 */
export function claudeRepositoryRefusal(repoRoot: string, env: NodeJS.ProcessEnv): string | null {
  const commonDir = resolveGitCommonDirectory(repoRoot);
  const primaryCheckout = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
  if (claudeTrustsCheckout(primaryCheckout, env)) return null;
  return `Claude Code has not trusted ${primaryCheckout}, so a Claude seat would stop at the trust prompt in its worktree. `
    + `Run claude in ${primaryCheckout} once and choose Yes: that trust covers every worktree of the repository.`;
}
