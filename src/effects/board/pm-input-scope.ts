import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeRestRepository, githubRemoteRepository } from '../../core/board/source';
import { isAgentRuntimeId } from '../../core/board/seats-dispatch/agents-settings';
import { canonicalize } from '../../core/evidence/canonical-json';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { isRecord } from '../../core/evidence/is-record';
import { parseJsonText } from '../../core/evidence/file-syntax';
import { containsSecret } from '../../core/security/secret-patterns';
import { resolveGitCommonDirectory, resolveGitCommonDirectoryAsync } from '../git/common-directory';
import { hostConfigRepositoryKey } from '../git/repository-identity';
import { gitExecFile, gitExecFileSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable, repoHarnessCheckoutRejection, withRepoHarnessRegistryAuthorizationLock } from '../repo-registry';
import { repoHarnessHome } from '../repo-harness-home';
import { readGhJsonAsync } from './collect-gh';
import type { PmInputScope } from './mailbox-store';

const ID = /^[a-z][a-z0-9-]{0,62}$/u;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,255}$/u;
const validId = (value: unknown): value is string => typeof value === 'string' && ID.test(value) && !containsSecret(value);
const fields = ['bot_id', 'brains', 'pm_id', 'repository', 'repository_database_id'];

export interface PmConfiguredBrain { readonly harness: string; readonly model: string }

function readPmConfig(root: string, repoKey: string) {
  const dir = join(root, repoKey);
  const path = join(dir, 'config.json');
  for (const directory of [root, dir]) {
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
  }
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink()) return null;
  const doc = parseJsonText(readFileSync(path, 'utf8'), path);
  if (!isRecord(doc) || !isRecord(doc.pm)) return null;
  const pm = doc.pm;
  if (Object.keys(pm).sort().join() !== fields.join()
    || !validId(pm.pm_id) || (pm.bot_id !== null && !validId(pm.bot_id))
    || typeof pm.repository_database_id !== 'number' || !Number.isSafeInteger(pm.repository_database_id) || pm.repository_database_id < 1
    || typeof pm.repository !== 'string' || pm.repository !== pm.repository.toLowerCase()
    || !Array.isArray(pm.brains) || pm.brains.length === 0 || pm.brains.length > 32) return null;
  const keys = new Set<string>();
  const brains: PmConfiguredBrain[] = [];
  for (const brain of pm.brains) {
    if (!isRecord(brain) || Object.keys(brain).sort().join() !== 'harness,model'
      || !isAgentRuntimeId(brain.harness) || containsSecret(brain.harness)
      || typeof brain.model !== 'string' || !MODEL_ID.test(brain.model) || containsSecret(brain.model)) return null;
    const key = canonicalize(brain);
    if (keys.has(key)) return null;
    keys.add(key);
    brains.push(Object.freeze({ harness: brain.harness, model: brain.model }));
  }
  return { repository: pm.repository, repository_id: pm.repository_database_id, pm_id: pm.pm_id, config_revision: sha256Prefixed(canonicalize(pm)), brains: Object.freeze(brains) };
}

export interface VerifiedPmInputScope {
  /** Validated config order, not proof that a runtime or account is available. */
  readonly brains: readonly PmConfiguredBrain[];
  readonly registration_id: string;
  readonly checkout: string;
  readonly github: string;
  readonly default_branch: string;
  readonly scope: PmInputScope;
  /** Final short registry lock; never hold it during the provider lookup. */
  withCurrent<T>(action: (scope: PmInputScope) => T): T | null;
}

/** Admission is live registered checkout and exact origin plus numeric repository identity, not a configured name. */
export async function verifiedPmInputScope(
  registrationId: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<VerifiedPmInputScope | null> {
  const clean = withoutRepositorySelectingGitEnv(env);
  delete clean.GH_REPO;
  const registry = readRepoHarnessRegistryStrictSnapshot({ env });
  const entry = registry.repos.find(row => row.id === registrationId);
  if (!entry || entry.accessMode !== 'read_write' || !registeredRootReadable(entry) || repoHarnessCheckoutRejection(entry.path, clean) !== null) return null;
  const common = await resolveGitCommonDirectoryAsync(entry.path, undefined, undefined, clean);
  const repoKey = hostConfigRepositoryKey(common);
  const root = join(repoHarnessHome(env), 'repos');
  const pm = readPmConfig(root, repoKey);
  if (!pm) return null;
  const origin = githubRemoteRepository(await gitExecFile(['remote', 'get-url', 'origin'], { cwd: entry.path, env: clean, signal }));
  if (!origin || origin !== pm.repository) return null;
  const found = decodeRestRepository(await readGhJsonAsync(
    { repo_root: entry.path, env: { ...clean, GH_HOST: 'github.com' } },
    ['api', '--hostname', 'github.com', `repos/${origin}`],
  ));
  if (found.database_id !== pm.repository_id || found.name_with_owner.toLowerCase() !== origin) return null;
  signal.throwIfAborted();
  const scope: PmInputScope = { repository_id: String(found.database_id), pm_id: pm.pm_id, repo_key: repoKey, config_revision: pm.config_revision };
  return {
    scope, brains: pm.brains, registration_id: entry.id, checkout: entry.path, github: origin, default_branch: found.default_branch,
    withCurrent(action) {
      return withRepoHarnessRegistryAuthorizationLock({ env }, current => {
        if (signal.aborted || current.authorizationRevision !== registry.authorizationRevision
          || !current.repos.some(row => row.id === entry.id && row.path === entry.path && row.accessMode === 'read_write')
          || !registeredRootReadable(entry) || repoHarnessCheckoutRejection(entry.path, clean) !== null) return null;
        // The provider read was asynchronous; the checkout and effective origin can change
        // without changing its registered path. Recheck the local binding before the store write.
        const currentCommon = resolveGitCommonDirectory(entry.path, undefined, 2_000, clean);
        const currentOrigin = githubRemoteRepository(gitExecFileSync(['remote', 'get-url', 'origin'], {
          cwd: entry.path, env: clean, timeout: 2_000, encoding: 'utf8',
        }));
        if (hostConfigRepositoryKey(currentCommon) !== repoKey || currentOrigin !== origin
          || readPmConfig(root, repoKey)?.config_revision !== pm.config_revision) return null;
        return action(scope);
      });
    },
  };
}
