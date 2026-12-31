import type { JsonValue } from '../../core/evidence/types';
import {
  ARCHITECTURE_DOCS_PROTOCOL,
  ARCHITECTURE_DOCS_RUN_ACCEPTED_KIND,
  OPERATOR_ARCHITECTURE_DOCS_RUNS_ROUTE,
  OPERATOR_ARCHITECTURE_DOCS_RUN_VIEW_ROUTE,
  OPERATOR_ARCHITECTURE_DOCS_STATUS_ROUTE,
  architectureDocsModeForAction,
  decodeArchitectureDocsRunDispatchRequest,
  isArchitectureDocsRuntimeId,
  type ArchitectureDocsRunAcceptedV1,
  type ArchitectureDocsRuntimeId,
} from '../../core/operator/architecture-docs-action';
import {
  ArchitectureDocsHostError,
  type ArchitectureDocsHost,
  type ArchitectureDocsHostFailure,
} from './architecture-docs-host';
import type { OperatorWriteRoute } from './write-channel';
import { OperatorWriteRefusal } from './write-run';

export {
  OPERATOR_ARCHITECTURE_DOCS_RUNS_ROUTE,
  OPERATOR_ARCHITECTURE_DOCS_RUN_VIEW_ROUTE,
  OPERATOR_ARCHITECTURE_DOCS_STATUS_ROUTE,
};

export type ArchitectureDocsFailure =
  | ArchitectureDocsHostFailure
  | 'repository_not_found'
  | 'registry_unavailable'
  | 'runtime_not_enabled'
  | 'agents_config_unavailable';

export const ARCHITECTURE_DOCS_REFUSALS: Readonly<
  Record<ArchitectureDocsFailure, { readonly status: number; readonly message: string; readonly next_action: string }>
> = Object.freeze({
  run_not_found: {
    status: 404,
    message: 'No architecture docs run has this id.',
    next_action: 'Start a docs refresh from the Architecture page.',
  },
  repository_not_found: {
    status: 404,
    message: 'No registered repository has this id.',
    next_action: 'Adopt the repository with `rh init`, then refresh the Architecture page.',
  },
  registry_unavailable: {
    status: 503,
    message: 'The repository registry is unreadable.',
    next_action: 'Run `rh fleet prune` to inspect the registry error.',
  },
  docs_run_active: {
    status: 409,
    message: 'An architecture docs run is already active for this repository.',
    next_action: 'Wait for the current run to settle before starting another.',
  },
  status_unavailable: {
    status: 503,
    message: 'Could not read repository HEAD or architecture docs status.',
    next_action: 'Confirm the repository is a git checkout with a commit.',
  },
  default_branch_unreachable: {
    status: 503,
    message: 'Could not read the default branch of origin, so no architecture docs run started.',
    next_action: 'Check the network and the Git sign-in for origin, then retry.',
  },
  runtime_not_enabled: {
    status: 422,
    message: 'The selected agent runtime is not enabled.',
    next_action: 'Enable Claude Code on the Environment page, then retry.',
  },
  runtime_not_supported: {
    status: 422,
    message: 'Agent-backed architecture docs authoring currently runs only in Claude Code.',
    next_action: 'Select Claude Code, or run `rh arch` commands manually.',
  },
  agents_config_unavailable: {
    status: 503,
    message: 'The host agent configuration could not be read.',
    next_action: 'Check ~/.repo-harness/config.json, then retry.',
  },
  runtime_unavailable: {
    status: 503,
    message: 'The architecture docs agent runtime could not open a session.',
    next_action: 'Confirm the agent runtime is installed and signed in on the Environment page, then retry.',
  },
});

function refusal(code: ArchitectureDocsFailure): OperatorWriteRefusal {
  const entry = ARCHITECTURE_DOCS_REFUSALS[code];
  return new OperatorWriteRefusal(entry.status, code, entry.message, entry.next_action);
}

export interface ArchitectureDocsRouteInput {
  readonly host: () => ArchitectureDocsHost;
  readonly enabled_runtimes: () => readonly string[];
  readonly resolve_repository_path: (repositoryId: string) => string | null;
}

export function architectureDocsRunsWriteRoute(input: ArchitectureDocsRouteInput): OperatorWriteRoute {
  return {
    id: 'architecture_docs_runs',
    path: OPERATOR_ARCHITECTURE_DOCS_RUNS_ROUTE,
    decode(fields) {
      const request = decodeArchitectureDocsRunDispatchRequest(fields);
      return {
        operation: 'architecture_docs_run_dispatch',
        target: `architecture_docs:${request.repository_id}`,
        input: request as unknown as JsonValue,
        execute: async () => {
          let repositoryPath: string | null;
          try {
            repositoryPath = input.resolve_repository_path(request.repository_id);
          } catch {
            throw refusal('registry_unavailable');
          }
          if (repositoryPath === null) throw refusal('repository_not_found');

          const mode = architectureDocsModeForAction(request.action);
          let chosen: ArchitectureDocsRuntimeId = 'claude';
          if (mode === 'agent') {
            let enabled: readonly string[];
            try {
              enabled = input.enabled_runtimes();
            } catch {
              throw refusal('agents_config_unavailable');
            }
            const requested = request.runtime ?? 'claude';
            if (!enabled.includes(requested)) throw refusal('runtime_not_enabled');
            if (!isArchitectureDocsRuntimeId(requested)) throw refusal('runtime_not_supported');
            chosen = requested;
          }

          let started: { readonly run_id: string; readonly mode: 'cli' | 'agent' };
          try {
            started = await input.host().dispatch({
              repository_id: request.repository_id,
              repository_path: repositoryPath,
              action: request.action,
              runtime: chosen,
            });
          } catch (error) {
            if (error instanceof ArchitectureDocsHostError) throw refusal(error.code);
            throw error;
          }

          const body: ArchitectureDocsRunAcceptedV1 = {
            protocol: ARCHITECTURE_DOCS_PROTOCOL,
            kind: ARCHITECTURE_DOCS_RUN_ACCEPTED_KIND,
            run_id: started.run_id,
            repository_id: request.repository_id,
            action: request.action,
            mode: started.mode,
          };
          return { status: 202, body: body as unknown as JsonValue };
        },
      };
    },
  };
}
