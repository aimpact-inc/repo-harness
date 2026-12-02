import { realpathSync } from 'fs';
import { join } from 'path';
import { configuredGitBinary } from './common-directory';
import { canonicalGitPath, revParseValue, revParseValues } from './repository-identity';
import { readWorktreeTopology } from './worktree-topology';

export interface TaskRepository {
  repository_id: string;
  primary_root: string;
  execution_root: string;
}
/** Git, not a directory-name convention or the invoking cwd, owns identity. */
export function taskRepository(cwd: string, gitBin = configuredGitBinary()): TaskRepository {
  const [topRaw, commonRaw, gitDirRaw] = revParseValues(cwd, ['--show-toplevel', '--git-common-dir', '--git-dir'], gitBin);
  const execution_root = canonicalGitPath(cwd, topRaw!, 'Git worktree top level', false);
  const repository_id = canonicalGitPath(cwd, commonRaw!, 'Git common directory');
  const git_dir = canonicalGitPath(cwd, gitDirRaw!, 'Git directory');
  if (git_dir === repository_id && repository_id === join(execution_root, '.git')) {
    return { repository_id, primary_root: execution_root, execution_root };
  }
  const roots = readWorktreeTopology(execution_root, gitBin).worktrees.flatMap(entry => {
    try {
      const path = realpathSync(entry.path);
      if (path === execution_root) return git_dir === repository_id ? [path] : [];
      const raw = revParseValue(path, '--git-dir', gitBin);
      return canonicalGitPath(path, raw, 'Git directory') === repository_id ? [path] : [];
    } catch { return []; } // Prunable/unavailable Git entries cannot become authority.
  });
  if (roots.length !== 1) throw new Error('task_agent_primary_root_unavailable');
  return { repository_id, primary_root: roots[0]!, execution_root };
}
