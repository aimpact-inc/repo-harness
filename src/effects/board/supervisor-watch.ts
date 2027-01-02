import { dirname, isAbsolute } from 'node:path';
import { githubRemoteRepository } from '../../core/board/source';
import { resolveGitCommonDirectoryAsync } from '../git/common-directory';
import { withoutRepositorySelectingGitEnv } from '../git/runner';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable } from '../repo-registry';
import { withoutOsc7577Token } from '../terminal/osc7577';
import { AttentionWatchError } from './supervisor-loop';
import { readLocalRepositoryIdAsync } from './github-reads';
import type { SupervisorWatch } from './supervisor';

export function supervisorEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scoped = withoutRepositorySelectingGitEnv(withoutOsc7577Token(env));
  delete scoped.GH_REPO;
  return scoped;
}

export interface WatchSelection {
  readonly parent: number;
  readonly repo_root: string;
}

export async function selectSupervisorWatch(
  selection: WatchSelection, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<SupervisorWatch> {
  const { parent, repo_root } = selection;
  if (!Number.isSafeInteger(parent) || parent < 1 || !isAbsolute(repo_root)) throw new AttentionWatchError('Invalid Supervisor target');
  signal.throwIfAborted();
  const repoRoot = dirname(await resolveGitCommonDirectoryAsync(repo_root, undefined, undefined, env));
  signal.throwIfAborted();
  const entry = readRepoHarnessRegistryStrictSnapshot({ env }).repos.find(repo => repo.path === repoRoot);
  if (!entry || !registeredRootReadable(entry)) throw new AttentionWatchError('Supervisor needs a registered local checkout');
  const repositoryId = await readLocalRepositoryIdAsync({ repo_root: repoRoot, env, signal }, url => githubRemoteRepository(url) !== null);
  if (repositoryId === null) throw new AttentionWatchError('Supervisor checkout has no GitHub remote');
  return { repoRoot, repositoryId, registrationId:entry.id, parent };
}
