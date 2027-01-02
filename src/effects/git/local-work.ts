// When Git last moved a HEAD of a checkout or of one of its worktrees: a commit, a switch or a new worktree. It is read
// from the files that Git itself writes, so it starts no process. A fetch moves no HEAD.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const changedAt = (path: string): number => {
  try { return statSync(path).mtimeMs; } catch { return 0; }
};

/** The shared Git directory of a checkout. A worktree has a `.git` file that names its own directory. */
function commonDirectory(checkout: string): string {
  const dot = join(checkout, '.git');
  try {
    const own = /^gitdir: (.+)$/mu.exec(readFileSync(dot, 'utf8'))?.[1];
    if (own === undefined) return dot;
    const directory = resolve(checkout, own);
    return resolve(directory, readFileSync(join(directory, 'commondir'), 'utf8').trim());
  } catch { return dot; }
}

/** Milliseconds since the epoch, or 0 when there is none. */
export function lastLocalGitWork(checkout: string): number {
  const common = commonDirectory(checkout);
  let worktrees: string[] = [];
  try { worktrees = readdirSync(join(common, 'worktrees')); } catch { /* no worktree */ }
  return Math.max(changedAt(join(common, 'logs', 'HEAD')), ...worktrees.map(name => changedAt(join(common, 'worktrees', name, 'logs', 'HEAD'))));
}
