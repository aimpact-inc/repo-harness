import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BbsError, bbsContext, bbsHome, bbsMatch, createBbsJournal, decodeBbsJournal, observeBbs,
  type BbsJournalV1, type BbsObservationV1,
} from '../../core/board/bbs';
import { BBS_PROTOCOL, d, digest, list, MAX_REPOSITORIES, positive, repository } from '../../core/board/bbs/contract';
import { githubRemoteRepository } from '../../core/board/source';
import { canonicalize } from '../../core/evidence/canonical-json';
import { sha256Hex } from '../../core/evidence/sha256';
import { publishFileByRename } from '../atomic-append';
import { resolveGitCommonDirectoryAsync } from '../git/common-directory';
import type { ExclusiveDirectoryLockHandle } from '../locking/exclusive-directory-lock';
import {
  readRepoHarnessRegistryStrictSnapshot, registeredRootReadable, repoCheckoutProbeEnv,
  type RepoHarnessRegisteredRepo, type RepoHarnessRegistryStrictSnapshot,
} from '../repo-registry';
import { createConcurrencyLimiter } from './collect-gh';
import { selectLocalGitHubRepository } from './github-reads';
import type { ConversationRegistration } from './mailbox-bbs-access';
import { mailboxServicePaths } from './mailbox-paths';
import type { SupervisorWatch } from './supervisor';

const MAX_FILE_BYTES = 32 * 1024 * 1024;

export type BbsCacheErrorCode =
  /** The journal file exists but does not decode. Its bytes stay in place. */
  | 'bbs_cache_invalid'
  /** The registration or the checkout no longer proves the admitted GitHub repository. Admit again. */
  | 'bbs_identity_unverified'
  /** The repository has no accepted observation. */
  | 'bbs_not_observed'
  /** The watch of this observer ended. */
  | 'bbs_detached';

export class BbsCacheError extends Error {
  constructor(readonly code: BbsCacheErrorCode, options?: ErrorOptions) {
    super(code, options);
    this.name = 'BbsCacheError';
  }
}

interface Identity {
  /** The GitHub numeric id. It is the journal key. */
  readonly repository_id: string;
  /** One registration of one checkout. The registry navigation id survives a delete and re-add; this id does not. */
  readonly registration_id: string;
  readonly operator_repository_id: string;
  /** Binds the GitHub id to this registration and to the effective remotes of its checkout. */
  readonly checkout: string;
}

interface Row extends Identity {
  readonly journal: BbsJournalV1;
}

export interface BbsObserver {
  readonly repository_id: string;
  /** The registry navigation id that each observation must carry. */
  readonly operator_repository_id: string;
  /** Commit one observation of the admitted parent. A refusal keeps the last valid rows and marks the parent stale. */
  publish(observation: BbsObservationV1): Promise<void>;
  /** The board read failed. The last valid rows stay readable. */
  markStale(): void;
  /** The watch ended. A publish that is still in flight is refused. */
  detach(): void;
}

/** `.git` proves the checkout. Its inode separates a replaced checkout; the device number can change at a reboot. */
function registrationId(entry: RepoHarnessRegisteredRepo): string | null {
  try {
    const { ino } = lstatSync(join(entry.path, '.git'), { bigint: true });
    return sha256Hex(canonicalize([entry.id, entry.registeredAt, String(ino)]));
  } catch {
    return null;
  }
}

function currentEntry(
  snapshot: RepoHarnessRegistryStrictSnapshot, identity: Pick<Identity, 'operator_repository_id' | 'registration_id'>,
): RepoHarnessRegisteredRepo | null {
  const entry = snapshot.repos.find(repo => repo.id === identity.operator_repository_id);
  return entry && registrationId(entry) === identity.registration_id ? entry : null;
}

function localRepository(repo_root: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  return selectLocalGitHubRepository({ repo_root, env, signal }, url => githubRemoteRepository(url) !== null);
}

function checkoutProof(ids: Pick<Identity, 'repository_id' | 'registration_id'>, remotesDigest: string): string {
  return sha256Hex(canonicalize([ids.repository_id, ids.registration_id, remotesDigest]));
}

async function checkoutDigest(
  ids: Pick<Identity, 'repository_id' | 'registration_id'>, repo_root: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<string | null> {
  try {
    const local = await localRepository(repo_root, env, signal);
    return local && checkoutProof(ids, local.remotesDigest);
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

function stale(journal: BbsJournalV1, parent?: number): BbsJournalV1 {
  return { ...journal, parents: journal.parents.map(row =>
    row.freshness === 'fresh' && (parent === undefined || row.parent === parent) ? { ...row, freshness: 'stale' } : row) };
}

function decodeRows(bytes: Buffer): Map<string, Row> {
  if (bytes.length > MAX_FILE_BYTES) throw new BbsError('bbs_limit');
  const file = d.obj(JSON.parse(bytes.toString('utf8')), ['protocol', 'repositories'], 'cache');
  // The Supervisor builds every journal again from its sources, so a file of an earlier protocol counts as absent.
  if (positive(file.protocol) < BBS_PROTOCOL) return new Map();
  if (file.protocol !== BBS_PROTOCOL) throw new BbsError('bbs_invalid');
  const rows = new Map<string, Row>();
  const operators = new Set<string>();
  for (const raw of list(file.repositories, MAX_REPOSITORIES)) {
    const v = d.obj(raw, ['repository_id', 'registration_id', 'checkout', 'journal'], 'repository');
    const repository_id = repository(v.repository_id);
    const journal = decodeBbsJournal(v.journal, repository_id);
    const { operator_repository_id } = journal;
    if (operator_repository_id === null || rows.has(repository_id) || operators.has(operator_repository_id)) {
      throw new BbsError('bbs_invalid');
    }
    operators.add(operator_repository_id);
    rows.set(repository_id, { repository_id, operator_repository_id, registration_id: digest(v.registration_id),
      checkout: digest(v.checkout), journal: stale(journal) });
  }
  return rows;
}

function loadRows(path: string): Map<string, Row> {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }
  try {
    return decodeRows(bytes);
  } catch (error) {
    throw new BbsCacheError('bbs_cache_invalid', { cause: error });
  }
}

/**
 * The one BBS store of this home. Open it after the service takes `mailbox/daemon.lock`; a load before that can miss a
 * commit. Restored rows are stale, and `readScope` does not register them before `refresh` or `admit` verifies them.
 */
export function openBbsCache(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly lock: Pick<ExclusiveDirectoryLockHandle, 'assertOwned'>;
  /** Background verification can revoke and later restore an admission between two Desktop reads. */
  readonly onRevoke?: (repositoryId: string) => void;
}) {
  const { env, lock } = input;
  const path = join(mailboxServicePaths(env).directory, 'bbs.json');
  lock.assertOwned();
  let rows = loadRows(path);
  /** Identities that this process verified. One registration names one GitHub repository. */
  const admitted = new Map<string, Identity>();
  // Each admission owns its identity object. A late detach cannot remove a successor for the same parent.
  const observers = new Map<Identity, number>();
  const snapshot = () => readRepoHarnessRegistryStrictSnapshot({ env });
  const probe = createConcurrencyLimiter(4);

  function activeParents(identity: Identity): Set<number> {
    const parents = new Set<number>();
    for (const [other, parent] of observers) {
      if (other.repository_id === identity.repository_id && other.registration_id === identity.registration_id
        && other.checkout === identity.checkout) parents.add(parent);
    }
    return parents;
  }

  function setStale(identity: Identity, parent: number): void {
    const row = rows.get(identity.repository_id);
    if (row?.registration_id === identity.registration_id) {
      rows.set(identity.repository_id, { ...row, journal: stale(row.journal, parent) });
    }
  }

  function revoke(identity: Identity): void {
    if (admitted.get(identity.repository_id)?.checkout !== identity.checkout) return;
    admitted.delete(identity.repository_id);
    input.onRevoke?.(identity.repository_id);
  }

  function holder(identity: Identity): Identity | undefined {
    return [...admitted.values()].find(other => other.repository_id === identity.repository_id
      || other.operator_repository_id === identity.operator_repository_id);
  }

  async function verify(identity: Identity, signal: AbortSignal, registry = snapshot()): Promise<boolean> {
    const entry = currentEntry(registry, identity);
    return entry !== null && await checkoutDigest(identity, entry.path, env, signal) === identity.checkout;
  }

  function currentRegistration(registration: Pick<ConversationRegistration, 'authorizationRevision' | 'operator_repository_id' | 'registration_id'>) {
    const registry = snapshot();
    return registry.authorizationRevision === registration.authorizationRevision && currentEntry(registry, registration) !== null;
  }

  async function verifyConversation(registration: ConversationRegistration, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    try {
      const before = snapshot();
      if (before.authorizationRevision !== registration.authorizationRevision
        || !await verify(registration, signal, before)) return false;
      return currentRegistration(registration);
    } catch {
      signal.throwIfAborted();
      return false;
    }
  }

  /** An id that GitHub gave earlier holds while this registration keeps the same effective remotes. */
  function knownRepositoryId(operatorId: string, registration_id: string, remotesDigest: string): string | null {
    return [...admitted.values(), ...rows.values()].find(identity => identity.operator_repository_id === operatorId
      && identity.registration_id === registration_id && identity.checkout === checkoutProof(identity, remotesDigest))
      ?.repository_id ?? null;
  }

  /** Bind the GitHub id between two checks of the same effective remotes. This never admits a BBS observer. */
  async function resolveConversation(operatorId: string, signal: AbortSignal): Promise<ConversationRegistration | null> {
    signal.throwIfAborted();
    try {
      const { repos, authorizationRevision } = snapshot();
      const entry = repos.find(repo => repo.id === operatorId);
      if (!entry || !Number.isSafeInteger(authorizationRevision) || !registeredRootReadable(entry)) return null;
      const registration_id = registrationId(entry);
      if (!registration_id) return null;
      const selected = { registration_id, operator_repository_id: entry.id, authorizationRevision };
      const common = await resolveGitCommonDirectoryAsync(entry.path, undefined, undefined, repoCheckoutProbeEnv(env));
      if (common !== join(entry.path, '.git')) return null;
      signal.throwIfAborted();
      const local = await localRepository(entry.path, env, signal);
      if (!local || !currentRegistration(selected)) return null;
      const repository_id = knownRepositoryId(entry.id, registration_id, local.remotesDigest)
        ?? repository(String(await local.readId()));
      const ids = { ...selected, repository_id };
      const registration = { ...ids, checkout: checkoutProof(ids, local.remotesDigest) };
      return await verifyConversation(registration, signal) ? registration : null;
    } catch {
      signal.throwIfAborted();
      return null;
    }
  }

  /** Reads can revoke an admission. Only watch admission and refresh can establish one. */
  async function verifyCheckouts(repositoryIds: readonly string[], signal: AbortSignal): Promise<readonly string[]> {
    signal.throwIfAborted();
    const registry = snapshot();
    const verified = await Promise.all(repositoryIds.map(id => probe(async () => {
      signal.throwIfAborted();
      const identity = admitted.get(id);
      if (!identity || rows.get(id)?.checkout !== identity.checkout) return null;
      if (await verify(identity, signal, registry)) return identity;
      revoke(identity);
      return null;
    })));
    signal.throwIfAborted();
    return verified.flatMap(identity => identity && admitted.get(identity.repository_id)?.checkout === identity.checkout
      ? [identity.repository_id] : []);
  }

  /** Check the remotes of each known checkout again, without a GitHub call. A mismatch stops access to that repository only. */
  async function refresh(signal: AbortSignal): Promise<void> {
    for (const identity of [...admitted.values(), ...[...rows.values()].filter(row => !admitted.has(row.repository_id))]) {
      const verified = await verify(identity, signal);
      if (!verified) revoke(identity);
      // An admission or a commit during the check owns the newer identity.
      else if (!holder(identity) && rows.get(identity.repository_id)?.checkout === identity.checkout) {
        admitted.set(identity.repository_id, identity);
      }
    }
  }

  function commit(identity: Identity, observation: BbsObservationV1): void {
    const { repository_id, operator_repository_id, registration_id } = identity;
    const registry = snapshot();
    if ((holder(identity) ?? identity).checkout !== identity.checkout || !currentEntry(registry, identity)) {
      throw new BbsCacheError('bbs_identity_unverified');
    }
    const prior = rows.get(repository_id);
    // A new registration starts a new epoch, so a cursor or a row of the old one cannot continue.
    const base = prior?.registration_id === registration_id ? prior.journal : createBbsJournal(repository_id, randomUUID());
    const projected = observeBbs(base, observation, { activeParents: activeParents(identity), epoch: randomUUID() });
    const journal = decodeBbsJournal(JSON.parse(JSON.stringify(projected)), repository_id);
    const registered = new Set(registry.repos.map(repo => repo.id));
    const next = new Map([...rows].filter(([, row]) =>
      registered.has(row.operator_repository_id) && row.operator_repository_id !== operator_repository_id));
    next.set(repository_id, { ...identity, journal });
    const bytes = Buffer.from(JSON.stringify({ protocol: BBS_PROTOCOL, repositories: [...next.values()].map(row => ({
      repository_id: row.repository_id, registration_id: row.registration_id, checkout: row.checkout, journal: row.journal,
    })) }), 'utf8');
    if (next.size > MAX_REPOSITORIES || bytes.length > MAX_FILE_BYTES) throw new BbsError('bbs_limit');
    lock.assertOwned();
    publishFileByRename(path, bytes, `${path}.${randomUUID()}.tmp`);
    rows = next;
    admitted.set(repository_id, identity);
  }

  /** Takes the scope that Supervisor admission returned, never the path or id of a client request. */
  async function admit(
    scope: Pick<SupervisorWatch, 'repositoryId' | 'repoRoot' | 'parent'>, signal: AbortSignal,
  ): Promise<BbsObserver> {
    const entry = snapshot().repos.find(repo => repo.path === scope.repoRoot);
    const registration_id = entry ? registrationId(entry) : null;
    if (!entry || registration_id === null) throw new BbsCacheError('bbs_identity_unverified');
    const ids = { repository_id: repository(String(scope.repositoryId)), registration_id };
    const checkout = await checkoutDigest(ids, entry.path, env, signal);
    if (checkout === null) throw new BbsCacheError('bbs_identity_unverified');
    const identity: Identity = { ...ids, operator_repository_id: entry.id, checkout };
    // The checkout now proves this GitHub repository, so an earlier one loses this registration.
    for (const other of admitted.values()) {
      if ((other.operator_repository_id === entry.id || other.repository_id === identity.repository_id)
        && other.checkout !== checkout) revoke(other);
    }
    admitted.set(identity.repository_id, identity);
    observers.set(identity, scope.parent);

    return {
      repository_id: identity.repository_id,
      operator_repository_id: entry.id,
      async publish(observation) {
        try {
          const verified = await verify(identity, signal);
          if (!observers.has(identity)) throw new BbsCacheError('bbs_detached');
          if (!verified) {
            revoke(identity);
            throw new BbsCacheError('bbs_identity_unverified');
          }
          if (observation.repository_id !== identity.repository_id || observation.operator_repository_id !== entry.id
            || observation.parent !== scope.parent) throw new BbsError('bbs_invalid');
          commit(identity, observation);
        } catch (error) {
          if (observers.has(identity)) setStale(identity, scope.parent);
          throw error;
        }
      },
      markStale() {
        if (observers.has(identity)) setStale(identity, scope.parent);
      },
      detach() {
        if (!observers.delete(identity)) return;
        if (!activeParents(identity).has(scope.parent)) setStale(identity, scope.parent);
      },
    };
  }

  function journalOf(repositoryId: string): BbsJournalV1 {
    const row = rows.get(repositoryId);
    if (!row) throw new BbsCacheError('bbs_not_observed');
    return row.journal;
  }

  return {
    /**
     * `registered` holds the verified identities whose registration is current at this call. `observed` holds the
     * identities of the accepted rows. Access needs the same pair of ids in both.
     */
    readScope(repositoryIds?: readonly string[]) {
      const registry = snapshot();
      const ids = ({ repository_id, registration_id }: Identity) => ({ repository_id, registration_id });
      const selected = (entries: ReadonlyMap<string, Identity>) => repositoryIds
        ? repositoryIds.flatMap(id => entries.get(id) ?? []) : [...entries.values()];
      return {
        authorizationRevision: registry.authorizationRevision,
        registered: selected(admitted).filter(identity => currentEntry(registry, identity) !== null).map(ids),
        observed: selected(rows).map(ids),
      };
    },
    verifyCheckouts,
    resolveConversation,
    verifyConversation,
    home: (repositoryIds: readonly string[]) => bbsHome(repositoryIds.map(journalOf)),
    context: (repositoryId: string, since?: string) => bbsContext(journalOf(repositoryId), since),
    match: (repositoryId: string, tags: readonly string[]) => bbsMatch(journalOf(repositoryId), tags),
    admit,
    refresh,
  };
}

/** Inferred. The mailbox service declares the port that it reads. */
export type BbsCache = ReturnType<typeof openBbsCache>;

/**
 * The numeric GitHub id of each registered repository that the Supervisor admitted, by registry id. It reads only the
 * saved store, so a caller that may not use the mailbox service can find the local records of a repository.
 */
export function readAdmittedRepositoryIds(env: NodeJS.ProcessEnv): ReadonlyMap<string, number> {
  const rows = loadRows(join(mailboxServicePaths(env).directory, 'bbs.json'));
  return new Map([...rows.values()].map(row => [row.operator_repository_id, Number(row.repository_id)]));
}
