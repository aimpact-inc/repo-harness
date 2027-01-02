import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalize } from '../../core/evidence/canonical-json';
import { sha256Hex } from '../../core/evidence/sha256';
import { decodeRestRepository, githubRemoteRepository } from '../../core/board/source';
import { resolveGitCommonDirectory, resolveGitCommonDirectoryAsync } from '../git/common-directory';
import { hostConfigRepositoryKey } from '../git/repository-identity';
import { gitExecFile, gitExecFileSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable, repoHarnessCheckoutRejection, withRepoHarnessRegistryAuthorizationLock } from '../repo-registry';
import { repoHarnessHome } from '../repo-harness-home';
import { readGhJsonAsync } from './collect-gh';

interface PmProjectLocation {
  readonly registration_id: string;
  readonly checkout: string;
  readonly repo_key: string;
  /** Canonical existing account home; do not leak its path through a view. */
  readonly config_home: string;
}

export type PmLocalProject = PmProjectLocation & { readonly github: string };
export type LocalOnlyPmProject = PmProjectLocation & { readonly github: null; readonly local_repository_id: string };
interface ProjectScopeAuthority {
  withCurrent<T>(action: (stillCurrent: () => boolean) => T): T | null;
  readObservationCurrent<T>(read: () => T): Promise<T | null>;
}
export type VerifiedPmProject = ProjectScopeAuthority & (
  | (PmLocalProject & { readonly kind: 'github'; readonly repository_id: string; readonly repository_database_id: number; readonly default_branch: string })
  | (LocalOnlyPmProject & { readonly kind: 'local'; readonly repository_id: string; readonly repository_database_id: null; readonly default_branch: null })
);

/** Read-only provider observation; local directory generation is never public data. */
export type PmProviderRead = (local: PmLocalProject, authorizationRevision: number, directoryGeneration: string, read: () => Promise<unknown>) => Promise<unknown>;

/** Directory identity is an observation, not a lock on external Git writers.
 * Include inode/device, not just pathname, to detect same-path replacement. */
function directoryIdentity(path: string) {
  const canonical = realpathSync(path);
  const stat = statSync(canonical, { bigint: true });
  if (!stat.isDirectory()) throw new Error('pm_project_unverified');
  return { canonical, dev: stat.dev, ino: stat.ino, birthtimeNs: stat.birthtimeNs };
}
function sameDirectory(path: string, observed: ReturnType<typeof directoryIdentity>): boolean {
  const current = directoryIdentity(path);
  return current.canonical === observed.canonical && current.dev === observed.dev && current.ino === observed.ino && current.birthtimeNs === observed.birthtimeNs;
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
  beforeProvider?: (project: PmLocalProject) => boolean, displayRead?: PmProviderRead,
  access: 'write' | 'display' = 'write', selectLocal?: (project: LocalOnlyPmProject) => boolean): Promise<VerifiedPmProject | null> {
  const clean = withoutRepositorySelectingGitEnv(env);
  delete clean.GH_REPO;
  const registry = readRepoHarnessRegistryStrictSnapshot({ env });
  const entry = registry.repos.find(row => row.id === registrationId);
  if (!entry || (access === 'write' && entry.accessMode !== 'read_write') || !registeredRootReadable(entry) || (displayRead === undefined && repoHarnessCheckoutRejection(entry.path, clean) !== null)) return null;
  const configHome = realpathSync(repoHarnessHome(env));
  const checkout = directoryIdentity(entry.path);
  const homeIdentity = directoryIdentity(configHome);
  const common = displayRead === undefined
    ? await resolveGitCommonDirectoryAsync(entry.path, undefined, undefined, clean)
    : await displayCommon(entry.path, clean, signal);
  if (common === null) return null;
  const commonIdentity = directoryIdentity(common);
  const displayDirectoriesMatch = () => sameDirectory(entry.path, checkout) && sameDirectory(repoHarnessHome(env), homeIdentity)
    && sameDirectory(common, commonIdentity);
  if (!displayDirectoriesMatch()) return null;
  const repoKey = hostConfigRepositoryKey(common);
  const registrationMatches = (current: ReturnType<typeof readRepoHarnessRegistryStrictSnapshot>) =>
    !signal.aborted && current.authorizationRevision === registry.authorizationRevision
    && current.repos.some(row => row.id === entry.id && row.path === entry.path && row.registeredAt === entry.registeredAt && row.accessMode === entry.accessMode)
    && registeredRootReadable(entry) && displayDirectoriesMatch();
  const localId = `local-${sha256Hex(canonicalize([entry.id, entry.registeredAt, repoKey, String(commonIdentity.ino), String(commonIdentity.birthtimeNs)]))}`;
  const localOnly: LocalOnlyPmProject = { registration_id: entry.id, checkout: entry.path, github: null,
    local_repository_id: localId, repo_key: repoKey, config_home: configHome };
  if (selectLocal?.(localOnly)) {
    signal.throwIfAborted();
    return {
      ...localOnly, kind: 'local', repository_id: localId, repository_database_id: null, default_branch: null,
      async readObservationCurrent(read) {
        if (signal.aborted || !displayDirectoriesMatch() || await displayCommon(entry.path, clean, signal) !== common) return null;
        return withRepoHarnessRegistryAuthorizationLock({ env }, current => registrationMatches(current) ? read() : null);
      },
      withCurrent(action) {
        if (access !== 'write') return null;
        return withRepoHarnessRegistryAuthorizationLock({ env }, current => {
          const stillCurrent = () => registrationMatches(current) && repoHarnessCheckoutRejection(entry.path, clean) === null
            && resolveGitCommonDirectory(entry.path, undefined, 2_000, clean) === common;
          return stillCurrent() ? action(stillCurrent) : null;
        });
      },
    };
  }
  const origin = githubRemoteRepository(await gitExecFile(['remote', 'get-url', 'origin'], { cwd: entry.path, env: clean, signal }));
  if (origin === null || !displayDirectoriesMatch()) return null;
  const local: PmLocalProject = { registration_id: entry.id, checkout: entry.path, github: origin,
    repo_key: repoKey, config_home: configHome };
  if (beforeProvider !== undefined && !beforeProvider(local)) return null;
  const readProvider = () => readGhJsonAsync(
    { repo_root: entry.path, env: { ...clean, GH_HOST: 'github.com' } },
    ['api', '--hostname', 'github.com', `repos/${origin}`],
  );
  const found = decodeRestRepository(await (displayRead ? displayRead(local, registry.authorizationRevision, JSON.stringify([checkout, homeIdentity, commonIdentity], (_, value) => typeof value === 'bigint' ? String(value) : value), readProvider) : readProvider()));
  if (found.database_id < 1 || !Number.isSafeInteger(found.database_id) || found.name_with_owner.toLowerCase() !== origin) return null;
  signal.throwIfAborted();
  return {
    ...local, kind: 'github', repository_id: String(found.database_id), repository_database_id: found.database_id, default_branch: found.default_branch,
    async readObservationCurrent(read) {
      if (signal.aborted || !displayDirectoriesMatch()) return null;
      // The provider observation may have taken seconds. Re-observe the local
      // Git identity asynchronously before the final synchronous display read.
      const currentCommon = await displayCommon(entry.path, clean, signal);
      if (currentCommon !== common || !displayDirectoriesMatch()) return null;
      const currentOrigin = githubRemoteRepository(await gitExecFile(['remote', 'get-url', 'origin'], {
        cwd: entry.path, env: clean, signal, timeout: 2_000,
      }));
      if (currentOrigin !== origin) return null;
      return withRepoHarnessRegistryAuthorizationLock({ env }, current =>
        registrationMatches(current) ? read() : null);
    },
    withCurrent(action) {
      // An observation can never become an admission capability, even if the
      // project happens to have write access at the time of display.
      if (access !== 'write') return null;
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
