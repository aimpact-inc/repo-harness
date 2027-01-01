import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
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
  /** Display only: no asynchronous action and no write authority. */
  readDisplayCurrent<T>(read: () => T): Promise<T | null>;
}

/** A display reader may join only a provider observation that is still in flight. */
export type PmProviderRead = (local: PmLocalProject, authorizationRevision: number, read: () => Promise<unknown>) => Promise<unknown>;

/** Directory identity is an observation, not a lock on external Git writers.
 * Include inode/device, not just pathname, to detect same-path replacement. */
function directoryIdentity(path: string) {
  const canonical = realpathSync(path);
  const stat = statSync(canonical, { bigint: true });
  if (!stat.isDirectory()) throw new Error('pm_project_unverified');
  return { canonical, dev: stat.dev, ino: stat.ino };
}
function sameDirectory(path: string, observed: ReturnType<typeof directoryIdentity>): boolean {
  const current = directoryIdentity(path);
  return current.canonical === observed.canonical && current.dev === observed.dev && current.ino === observed.ino;
}

/** A display probe requires an actual primary Git checkout. Unlike admission,
 * it must not wait for Git children with the registry mutation lock held. */
async function displayCommon(checkout: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string | null> {
  const lines = (await gitExecFile(['rev-parse', '--git-dir', '--git-common-dir'], {
    cwd: checkout, env, signal, timeout: 2_000,
  })).trim().split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length !== 2) return null;
  const gitDir = realpathSync(resolve(checkout, lines[0]!));
  const common = realpathSync(resolve(checkout, lines[1]!));
  return gitDir === common ? common : null;
}

/** Exact named GitHub identity, even before the owner has configured its PM. */
export async function verifiedPmProject(registrationId: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  beforeProvider?: (project: PmLocalProject) => boolean, displayRead?: PmProviderRead): Promise<VerifiedPmProject | null> {
  const clean = withoutRepositorySelectingGitEnv(env);
  delete clean.GH_REPO;
  const registry = readRepoHarnessRegistryStrictSnapshot({ env });
  const entry = registry.repos.find(row => row.id === registrationId);
  if (!entry || entry.accessMode !== 'read_write' || !registeredRootReadable(entry) || (displayRead === undefined && repoHarnessCheckoutRejection(entry.path, clean) !== null)) return null;
  const configHome = realpathSync(repoHarnessHome(env));
  const checkout = displayRead === undefined ? null : directoryIdentity(entry.path);
  const homeIdentity = displayRead === undefined ? null : directoryIdentity(configHome);
  const common = displayRead === undefined
    ? await resolveGitCommonDirectoryAsync(entry.path, undefined, undefined, clean)
    : await displayCommon(entry.path, clean, signal);
  if (common === null) return null;
  const commonIdentity = displayRead === undefined ? null : directoryIdentity(common);
  const displayDirectoriesMatch = () => checkout !== null && homeIdentity !== null && commonIdentity !== null
    && sameDirectory(entry.path, checkout) && sameDirectory(repoHarnessHome(env), homeIdentity)
    && sameDirectory(common, commonIdentity);
  if (displayRead !== undefined && !displayDirectoriesMatch()) return null;
  const repoKey = hostConfigRepositoryKey(common);
  const origin = githubRemoteRepository(await gitExecFile(['remote', 'get-url', 'origin'], { cwd: entry.path, env: clean, signal }));
  if (origin === null || displayRead !== undefined && !displayDirectoriesMatch()) return null;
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
  const registryMatches = (current: ReturnType<typeof readRepoHarnessRegistryStrictSnapshot>) =>
    !signal.aborted && current.authorizationRevision === registry.authorizationRevision
    && current.repos.some(row => row.id === entry.id && row.path === entry.path && row.accessMode === 'read_write')
    && registeredRootReadable(entry) && displayDirectoriesMatch();
  return {
    ...local, repository_database_id: found.database_id, default_branch: found.default_branch,
    async readDisplayCurrent(read) {
      if (displayRead === undefined || signal.aborted || !displayDirectoriesMatch()) return null;
      // The provider observation may have taken seconds. Re-observe the local
      // Git identity asynchronously before the final synchronous display read.
      const currentCommon = await displayCommon(entry.path, clean, signal);
      if (currentCommon !== common || !displayDirectoriesMatch()) return null;
      const currentOrigin = githubRemoteRepository(await gitExecFile(['remote', 'get-url', 'origin'], {
        cwd: entry.path, env: clean, signal, timeout: 2_000,
      }));
      if (currentOrigin !== origin) return null;
      return withRepoHarnessRegistryAuthorizationLock({ env }, current =>
        registryMatches(current) ? read() : null);
    },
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
