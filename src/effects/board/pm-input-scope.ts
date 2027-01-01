import type { PmConfiguredBrain } from '../../core/board/pm-configuration';
import type { PmInputScope } from './mailbox-store';
import { pmDocumentMatches, readPmDocument } from './pm-configuration';
import { verifiedPmProject, type PmProviderRead } from './pm-project-identity';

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
  const flights = new Map<string, Promise<unknown>>();
  const join: DisplayJoin = (revision, local, authorizationRevision, read) => {
    const key = JSON.stringify([authorizationRevision, local.registration_id, local.checkout,
      local.github, local.repo_key, local.config_home, revision]);
    const running = flights.get(key);
    if (running) return running;
    const next = read().finally(() => { if (flights.get(key) === next) flights.delete(key); });
    flights.set(key, next);
    return next;
  };
  return async <T>(registrationId: string, signal: AbortSignal, read: (scope: PmInputScope, project: PmObservedProject) => T): Promise<T | null> => {
    try {
      const observed = await verifyScope(registrationId, env, signal, join);
      return observed === null ? null : await observed.readDisplayCurrent(scope => read(scope, {
        registration_id: observed.registration_id, checkout: observed.checkout, github: observed.github,
      }));
    } catch { return null; }
  };
}

async function verifyScope(
  registrationId: string, env: NodeJS.ProcessEnv, signal: AbortSignal, displayJoin?: DisplayJoin,
): Promise<(VerifiedPmInputScope & { readDisplayCurrent<T>(read: (scope: PmInputScope) => T): Promise<T | null> }) | null> {
  const observed: { document: ReturnType<typeof readPmDocument> | null } = { document: null };
  const project = await verifiedPmProject(registrationId, env, signal, local => {
    try {
      observed.document = readPmDocument(local);
      const existing = observed.document.pm;
      // A repurposed origin is not permission to query a different repository.
      return existing !== null && existing.repository === local.github;
    } catch { return false; }
  }, displayJoin === undefined ? undefined : (local, revision, read) => {
    if (observed.document === null || signal.aborted) throw new Error('pm_project_unverified');
    return displayJoin(observed.document.bytes_revision, local, revision, read);
  }).catch(() => null);
  if (project === null) return null;
  // Atomic config reads may precede final admission. The short shared registry
  // lock below rechecks the exact revision before the caller accepts or acts.
  const doc = observed.document;
  if (doc === null || doc.pm === null || !pmDocumentMatches(project, doc.pm)) return null;
  const pm = doc.pm;
  const scope: PmInputScope = {
    repository_id: String(project.repository_database_id), pm_id: pm.pm_id,
    repo_key: project.repo_key, config_revision: doc.config_revision,
  };
  return {
    scope, brains: pm.brains, registration_id: project.registration_id, checkout: project.checkout,
    github: project.github, default_branch: project.default_branch,
    readDisplayCurrent(read) {
      return project.readDisplayCurrent(() => {
        const current = readPmDocument(project);
        if (current.bytes_revision !== doc.bytes_revision || current.config_revision !== scope.config_revision
          || !pmDocumentMatches(project, current.pm)) return null;
        return read(scope);
      });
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
