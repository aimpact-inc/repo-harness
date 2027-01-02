import { canonicalRepoPath, pruneRepoHarnessRegistry, readRepoHarnessRegistryStrictSnapshot, repoHarnessRepoIdFor } from '../../src/effects/repo-registry';

/** Tests revoke exactly the current Owner registration using the production operation. */
export function unregisterTestRepo(path: string, opts: { readonly env?: NodeJS.ProcessEnv } = {}): boolean {
  const id = repoHarnessRepoIdFor(canonicalRepoPath(path));
  const before = readRepoHarnessRegistryStrictSnapshot(opts);
  if (!before.repos.some(repo => repo.id === id)) return false;
  pruneRepoHarnessRegistry({ ...opts, named: true, repoIds: [id], apply: true, expectedRevision: before.registryRevision });
  return !readRepoHarnessRegistryStrictSnapshot(opts).repos.some(repo => repo.id === id);
}
