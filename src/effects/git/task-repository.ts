import { realpathSync } from 'fs';
import { configuredGitBinary } from './common-directory';
import { canonicalGitPath, revParseLines } from './repository-identity';
import { gitExecFileSync } from './runner';
import { readWorktreeTopology } from './worktree-topology';

export interface TaskRepository {
  repository_id: string;
  primary_root: string;
  execution_root: string;
}
/** Git, not a directory-name convention or the invoking cwd, owns identity. */
export function taskRepository(cwd: string, gitBin = configuredGitBinary()): TaskRepository {
  const [topRaw, commonRaw, gitDirRaw] = revParseLines(cwd, ['--show-toplevel', '--git-common-dir', '--git-dir'], 3, gitBin);
  const execution_root = canonicalGitPath(cwd, topRaw!, 'Git worktree top level');
  const repository_id = canonicalGitPath(cwd, commonRaw!, 'Git common directory');
  const git_dir = canonicalGitPath(cwd, gitDirRaw!, 'Git directory');
  if (git_dir === repository_id) return { repository_id, primary_root: execution_root, execution_root };
  const roots = readWorktreeTopology(execution_root, gitBin).worktrees.flatMap(entry => {
    try {
      const path = realpathSync(entry.path);
      if (path === execution_root) return [];
      const raw = gitExecFileSync(['rev-parse', '--git-dir'], { cwd: path, gitBin, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
      return canonicalGitPath(path, raw, 'Git directory') === repository_id ? [path] : [];
    } catch { return []; } // Prunable/unavailable Git entries cannot become authority.
  });
  if (roots.length !== 1) throw new Error('task_agent_primary_root_unavailable');
  return { repository_id, primary_root: roots[0]!, execution_root };
}
