import { readRepoHarnessRegistryStrictSnapshot, RepoHarnessRegistryStrictError } from '../repo-registry';
import { PolicyFileError } from '../state/policy-update';
import { OperatorWriteRefusal } from './write-run';

export function registeredRepositoryPath(repositoryId: string, env: NodeJS.ProcessEnv | undefined): string {
  let repos;
  try { repos = readRepoHarnessRegistryStrictSnapshot({ env }).repos; }
  catch (error) {
    if (!(error instanceof RepoHarnessRegistryStrictError)) throw error;
    throw new OperatorWriteRefusal(503, 'registry_unavailable', error.message, 'Repair the repository registry, then reload.');
  }
  const repo = repos.find(entry => entry.id === repositoryId);
  if (!repo) throw new OperatorWriteRefusal(404, 'repository_not_found', 'The repository is not registered.', 'Register the repository, then reload.');
  return repo.path;
}

/** A policy refusal of the shared reader and writer as an Operator refusal. */
export function withPolicyRefusals<T>(action: () => T): T {
  try { return action(); }
  catch (error) {
    if (!(error instanceof PolicyFileError)) throw error;
    throw new OperatorWriteRefusal(409, error.code, error.message, error.nextAction);
  }
}
