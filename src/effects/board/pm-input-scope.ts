import { decodeRestRepository } from '../../core/board/source';
import type { PmConfiguredBrain } from '../../core/board/pm-configuration';
import type { PmInputScope } from './mailbox-store';
import { pmDocumentMatches, readPmDocument } from './pm-configuration';
import { verifiedPmProject, type PmProviderRead } from './pm-project-identity';

interface VerifiedPmScopeCommon {
  /** Validated config order, not proof that a runtime or account is available. */
  readonly brains: readonly PmConfiguredBrain[];
  readonly registration_id: string;
  readonly checkout: string;
  readonly scope: PmInputScope;
  /** Final short registry lock; never hold it during the provider lookup. */
  withCurrent<T>(action: (scope: PmInputScope) => T): T | null;
  /** Fresh local readback of the same verified scope. No action admission. */
  readObservationCurrent<T>(read: (scope: PmInputScope) => T): Promise<T | null>;
}

export type VerifiedPmInputScope = VerifiedPmScopeCommon & (
  | { readonly kind: 'github'; readonly github: string; readonly default_branch: string }
  | { readonly kind: 'local'; readonly github: null; readonly default_branch: null }
);

/** The same verified project/configuration authority as the owner configuration port. */
export function verifiedPmInputScope(
  registrationId: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<VerifiedPmInputScope | null> {
  return verifyScope(registrationId, env, signal);
}

/** Metadata for an observed read; deliberately does not contain the authority callback. */
export type PmObservedProject = Pick<VerifiedPmInputScope, 'registration_id' | 'checkout' | 'github'>;

type DisplayJoin = (revision: string, ...args: Parameters<PmProviderRead>) => Promise<unknown>;

/** Supervisor-local, read-only in-flight provider observation. Never hold a
 * finished result, even a successful one: gh does not expose an authoritative
 * local revocation/identity epoch. Every non-overlapping view is a fresh read,
 * and each caller independently rechecks its registry and PM configuration. */
export function createPmDisplayScopeReader(env: NodeJS.ProcessEnv) {
  return createObservationReader(env, 'display', null);
}

/** Wake hints alone may reuse successful identity observations for a brief interval.
 * Hints are not permissions: canonical PM admission separately performs fresh verification. */
export function createPmWakeScopeReader(env: NodeJS.ProcessEnv, now = () => performance.now()) {
  return createObservationReader(env, 'write', now);
}

function createObservationReader(env: NodeJS.ProcessEnv, access: 'display' | 'write', now: (() => number) | null) {
  const flights = new Map<string, Promise<unknown>>();
  const recent = new Map<string, { expires: number; value: unknown }>();
  const join: DisplayJoin = (revision, local, authorizationRevision, directoryGeneration, read) => {
    const key = JSON.stringify([authorizationRevision, local.registration_id, local.checkout,
      local.github, local.repo_key, local.config_home, revision, directoryGeneration]);
    if (now !== null) {
      const time = now();
      for (const [oldKey, entry] of recent) if (entry.expires <= time) recent.delete(oldKey);
      const cached = recent.get(key);
      if (cached) return Promise.resolve(cached.value);
    }
    const running = flights.get(key);
    if (running) return running;
    const next = read().then(value => {
      if (now !== null) {
        // Cache only a decoded positive response matching the exact current PM document.
        const repo = decodeRestRepository(value);
        const doc = readPmDocument(local);
        if (doc.bytes_revision === revision && doc.pm !== null && doc.pm.repository === local.github
          && repo.name_with_owner.toLowerCase() === local.github && repo.database_id === doc.pm.repository_database_id
          && Number.isSafeInteger(repo.database_id) && repo.database_id > 0) {
          if (recent.size >= 128) recent.delete(recent.keys().next().value!);
          recent.set(key, { expires: now() + 15_000, value });
        }
      }
      return value;
    }).finally(() => { if (flights.get(key) === next) flights.delete(key); });
    flights.set(key, next);
    return next;
  };
  return async <T>(registrationId: string, signal: AbortSignal, read: (scope: PmInputScope, project: PmObservedProject) => T): Promise<T | null> => {
    try {
      const observed = await verifyScope(registrationId, env, signal, join, access);
      return observed === null || (access === 'write' && observed.kind === 'local') ? null : await observed.readObservationCurrent(scope => read(scope, {
        registration_id: observed.registration_id, checkout: observed.checkout, github: observed.github,
      }));
    } catch { return null; }
  };
}

async function verifyScope(
  registrationId: string, env: NodeJS.ProcessEnv, signal: AbortSignal, displayJoin?: DisplayJoin, access: 'write' | 'display' = 'write',
): Promise<VerifiedPmInputScope | null> {
  const observed: { document: ReturnType<typeof readPmDocument> | null } = { document: null };
  const project = await verifiedPmProject(registrationId, env, signal, local => {
    try {
      observed.document = readPmDocument(local);
      const existing = observed.document.pm;
      // A repurposed origin is not permission to query a different repository.
      return existing !== null && existing.repository === local.github;
    } catch { return false; }
  }, displayJoin === undefined ? undefined : (local, revision, generation, read) => {
    if (observed.document === null || signal.aborted) throw new Error('pm_project_unverified');
    return displayJoin(observed.document.bytes_revision, local, revision, generation, read);
  }, access, local => {
    try {
      const doc = readPmDocument(local);
      if (doc.pm?.repository_database_id !== null) return false;
      observed.document = doc;
      return true;
    } catch { return false; }
  }).catch(() => null);
  if (project === null) return null;
  // Atomic config reads may precede final admission. The short shared registry
  // lock below rechecks the exact revision before the caller accepts or acts.
  const doc = observed.document;
  if (doc === null || doc.pm === null || !pmDocumentMatches(project, doc.pm)) return null;
  const pm = doc.pm;
  const scope: PmInputScope = {
    repository_id: project.repository_id, pm_id: pm.pm_id,
    repo_key: project.repo_key, config_revision: doc.config_revision,
  };
  return {
    scope, brains: pm.brains, registration_id: project.registration_id, checkout: project.checkout,
    ...(project.kind === 'local' ? { kind: 'local' as const, github: null, default_branch: null } : { kind: 'github' as const, github: project.github, default_branch: project.default_branch }),
    async readObservationCurrent(read) {
      try {
        return await project.readObservationCurrent(() => {
          const current = readPmDocument(project);
          if (current.bytes_revision !== doc.bytes_revision || current.config_revision !== scope.config_revision
            || !pmDocumentMatches(project, current.pm)) return null;
          return read(scope);
        });
      } catch { return null; }
    },
    withCurrent(action) {
      return project.withCurrent(() => {
        try {
          const current = readPmDocument(project);
          if (current.config_revision !== scope.config_revision || !pmDocumentMatches(project, current.pm)) return null;
        } catch { return null; }
        return action(scope);
      });
    },
  };
}
