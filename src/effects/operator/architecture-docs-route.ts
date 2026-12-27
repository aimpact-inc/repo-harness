import type { JsonValue } from '../../core/evidence/types';
import {
  ARCHITECTURE_DOCS_ACCEPTED_KIND,
  ARCHITECTURE_DOCS_PROTOCOL,
  decodeArchitectureDocsRequest,
  OPERATOR_ARCHITECTURE_DOCS_RUN_VIEW_ROUTE,
  OPERATOR_ARCHITECTURE_DOCS_RUNS_ROUTE,
  type ArchitectureDocsAcceptedV1,
} from '../../core/operator/architecture-docs';
import { ArchitectureDocsHostError, type ArchitectureDocsHost, type ArchitectureDocsHostFailure, type ArchitectureDocsRunInput } from './architecture-docs-host';
import { ARCHITECTURE_STEWARD_REFUSALS } from './architecture-steward-route';
import { readDocumentationLanguage } from './language-settings-route';
import type { OperatorWriteRoute } from './write-channel';
import { OperatorWriteRefusal } from './write-run';

export { OPERATOR_ARCHITECTURE_DOCS_RUN_VIEW_ROUTE, OPERATOR_ARCHITECTURE_DOCS_RUNS_ROUTE };

const { repository_not_found, registry_unavailable, runtime_not_enabled, agents_config_unavailable } = ARCHITECTURE_STEWARD_REFUSALS;

export const ARCHITECTURE_DOCS_REFUSALS = Object.freeze({
  repository_not_found, registry_unavailable, runtime_not_enabled, agents_config_unavailable,
  run_active: {
    status: 409,
    message: 'An architecture documents run is already active for this repository.',
    next_action: 'Wait for the run to end.',
  },
  run_not_found: {
    status: 404,
    message: 'No architecture documents run has this id.',
    next_action: 'Start a new run on the Architecture page.',
  },
  runtime_unavailable: {
    status: 503,
    message: 'The operator server is closing.',
    next_action: 'Start repo-harness again, then retry.',
  },
} satisfies Record<ArchitectureDocsHostFailure, unknown> & Record<string, { readonly status: number; readonly message: string; readonly next_action: string }>);

function refusal(code: keyof typeof ARCHITECTURE_DOCS_REFUSALS): OperatorWriteRefusal {
  const { status, message, next_action } = ARCHITECTURE_DOCS_REFUSALS[code];
  return new OperatorWriteRefusal(status, code, message, next_action);
}

/** A repository without a policy file has no language setting; a policy that cannot be read still refuses the run. */
function documentationLanguage(repositoryId: string, env: NodeJS.ProcessEnv | undefined): ArchitectureDocsRunInput['language'] {
  try { return readDocumentationLanguage(repositoryId, env).language === 'zh-CN' ? 'zh-Hans' : 'en'; }
  catch (error) {
    if (error instanceof OperatorWriteRefusal && error.code === 'policy_missing') return 'en';
    throw error;
  }
}

export function architectureDocsWriteRoute(input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly host: () => ArchitectureDocsHost;
  readonly enabled_runtimes: () => readonly string[];
  readonly resolve_repository_path: (repositoryId: string) => string | null;
}): OperatorWriteRoute {
  return {
    id: 'architecture_docs_runs',
    path: OPERATOR_ARCHITECTURE_DOCS_RUNS_ROUTE,
    decode(fields) {
      const { repository_id } = decodeArchitectureDocsRequest(fields);
      return {
        operation: 'architecture_docs_run',
        target: `architecture_docs:${repository_id}`,
        input: { repository_id },
        execute: async () => {
          let repositoryPath: string | null;
          try { repositoryPath = input.resolve_repository_path(repository_id); } catch { throw refusal('registry_unavailable'); }
          if (repositoryPath === null) throw refusal('repository_not_found');
          let enabled: readonly string[];
          try { enabled = input.enabled_runtimes(); } catch { throw refusal('agents_config_unavailable'); }
          if (!enabled.includes('claude')) throw refusal('runtime_not_enabled');
          const language = documentationLanguage(repository_id, input.env);
          try {
            const { run_id } = input.host().dispatch({
              repository_id, repository_path: repositoryPath, language,
            });
            const body: ArchitectureDocsAcceptedV1 = {
              protocol: ARCHITECTURE_DOCS_PROTOCOL, kind: ARCHITECTURE_DOCS_ACCEPTED_KIND, run_id, repository_id,
            };
            return { status: 202, body: body as unknown as JsonValue };
          } catch (error) {
            if (error instanceof ArchitectureDocsHostError) throw refusal(error.code);
            throw error;
          }
        },
      };
    },
  };
}
