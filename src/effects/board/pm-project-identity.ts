import { realpathSync } from 'node:fs';
import { decodeRestRepository, githubRemoteRepository } from '../../core/board/source';
import { resolveGitCommonDirectory, resolveGitCommonDirectoryAsync } from '../git/common-directory';
import { hostConfigRepositoryKey } from '../git/repository-identity';
import { gitExecFile, gitExecFileSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable, repoHarnessCheckoutRejection, withRepoHarnessRegistryAuthorizationLock } from '../repo-registry';
import { repoHarnessHome } from '../repo-harness-home';
import { readGhJsonAsync } from './collect-gh';

export interface PmLocalProject {
  readonly registration_id: string;
  readonly checkout: string;
  readonly github: string;
  readonly repo_key: string;
  /** Canonical existing account home; do not leak its path through a view. */
  readonly config_home: string;
}

export interface VerifiedPmProject extends PmLocalProject {
  readonly repository_database_id: number;
  readonly default_branch: string;
  /** Same registry authorization lock as input admission; provider reads happen before it. */
  withCurrent<T>(action: (stillCurrent: () => boolean) => T): T | null;
}

/** A display reader may join only a provider observation that is still in flight. */
export type PmProviderRead = (local: PmLocalProject, authorizationRevision: number, read: () => Promise<unknown>) => Promise<unknown>;

/** Exact named GitHub identity, even before the owner has configured its PM. */
export async function verifiedPmProject(registrationId: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  beforeProvider?: (project: PmLocalProject) => boolean, displayRead?: PmProviderRead): Promise<VerifiedPmProject | null> {
  const clean = withoutRepositorySelectingGitEnv(env);
  delete clean.GH_REPO;
  const registry = readRepoHarnessRegistryStrictSnapshot({ env });
  const entry = registry.repos.find(row => row.id === registrationId);
  if (!entry || entry.accessMode !== 'read_write' || !registeredRootReadable(entry) || repoHarnessCheckoutRejection(entry.path, clean) !== null) return null;
  const configHome = realpathSync(repoHarnessHome(env));
  const common = await resolveGitCommonDirectoryAsync(entry.path, undefined, undefined, clean);
  const repoKey = hostConfigRepositoryKey(common);
  const origin = githubRemoteRepository(await gitExecFile(['remote', 'get-url', 'origin'], { cwd: entry.path, env: clean, signal }));
  if (origin === null) return null;
  const local: PmLocalProject = { registration_id: entry.id, checkout: entry.path, github: origin,
    repo_key: repoKey, config_home: configHome };
  if (beforeProvider !== undefined && !beforeProvider(local)) return null;
  const readProvider = () => readGhJsonAsync(
    { repo_root: entry.path, env: { ...clean, GH_HOST: 'github.com' } },
    ['api', '--hostname', 'github.com', `repos/${origin}`],
  );
  const found = decodeRestRepository(await (displayRead ? displayRead(local, registry.authorizationRevision, readProvider) : readProvider()));
  if (found.database_id < 1 || !Number.isSafeInteger(found.database_id) || found.name_with_owner.toLowerCase() !== origin) return null;
  signal.throwIfAborted();
  return {
    ...local, repository_database_id: found.database_id, default_branch: found.default_branch,
    withCurrent(action) {
      return withRepoHarnessRegistryAuthorizationLock({ env }, current => {
        const stillCurrent = () => {
          if (signal.aborted || current.authorizationRevision !== registry.authorizationRevision
            || !current.repos.some(row => row.id === entry.id && row.path === entry.path && row.accessMode === 'read_write')
            || !registeredRootReadable(entry) || repoHarnessCheckoutRejection(entry.path, clean) !== null
            || realpathSync(repoHarnessHome(env)) !== configHome) return false;
          const currentCommon = resolveGitCommonDirectory(entry.path, undefined, 2_000, clean);
          const currentOrigin = githubRemoteRepository(gitExecFileSync(['remote', 'get-url', 'origin'], {
            cwd: entry.path, env: clean, timeout: 2_000, encoding: 'utf8',
          }));
          return hostConfigRepositoryKey(currentCommon) === repoKey && currentOrigin === origin;
        };
        return stillCurrent() ? action(stillCurrent) : null;
      });
    },
  };
}
