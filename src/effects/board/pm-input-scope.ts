import type { PmConfiguredBrain } from '../../core/board/pm-configuration';
import type { PmInputScope } from './mailbox-store';
import { pmDocumentMatches, readPmDocument } from './pm-configuration';
import { verifiedPmProject } from './pm-project-identity';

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
export async function verifiedPmInputScope(
  registrationId: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<VerifiedPmInputScope | null> {
  const observed: { document: ReturnType<typeof readPmDocument> | null } = { document: null };
  const project = await verifiedPmProject(registrationId, env, signal, local => {
    try {
      observed.document = readPmDocument(local);
      const existing = observed.document.pm;
      // A repurposed origin is not permission to query a different repository.
      return existing !== null && existing.repository === local.github;
    } catch { return false; }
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
