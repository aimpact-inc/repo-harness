import type { JsonValue } from '../../core/evidence/types';
import {
  ARCHITECTURE_REPAIR_ACCEPTED_KIND,
  ARCHITECTURE_REPAIR_CLAUDE_TOOLS,
  ARCHITECTURE_STEWARD_PROTOCOL,
  decodeArchitectureRepairDispatchRequest,
  isArchitectureRepairRuntimeId,
  OPERATOR_ARCHITECTURE_DRIFT_ROUTE,
  OPERATOR_ARCHITECTURE_REPAIR_VIEW_ROUTE,
  OPERATOR_ARCHITECTURE_REPAIRS_ROUTE,
  type ArchitectureRepairAcceptedV1,
  type ArchitectureRepairRuntimeId,
} from '../../core/operator/architecture-steward';
import {
  ArchitectureStewardHostError,
  type ArchitectureStewardHost,
  type ArchitectureStewardHostFailure,
} from './architecture-steward-host';
import type { OperatorWriteRoute } from './write-channel';
import { OperatorWriteRefusal } from './write-run';

export {
  OPERATOR_ARCHITECTURE_DRIFT_ROUTE,
  OPERATOR_ARCHITECTURE_REPAIR_VIEW_ROUTE,
  OPERATOR_ARCHITECTURE_REPAIRS_ROUTE,
};

export type ArchitectureStewardFailure =
  | ArchitectureStewardHostFailure
  | 'repository_not_found'
  | 'registry_unavailable'
  | 'runtime_not_enabled'
  | 'agents_config_unavailable';

export const ARCHITECTURE_STEWARD_REFUSALS: Readonly<
  Record<ArchitectureStewardFailure, { readonly status: number; readonly message: string; readonly next_action: string }>
> = Object.freeze({
  repair_not_found: {
    status: 404,
    message: 'No architecture repair dispatch has this id.',
    next_action: 'Dispatch a new repair from an active architecture drift finding.',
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
  repair_active: {
    status: 409,
    message: 'An architecture repair is already running for this repository.',
    next_action: 'Wait for the running OAR repair and archctx verification to settle before dispatching another.',
  },
  finding_not_active: {
    status: 422,
    message: 'The requested drift finding is no longer active in archctx.',
    next_action: 'Refresh the Architecture page; the finding may already be resolved.',
  },
  runtime_not_enabled: {
    status: 422,
    message: 'The selected agent runtime is not enabled.',
    next_action: 'Enable Claude Code on the Environment page, then retry.',
  },
  runtime_not_supported: {
    status: 422,
    message: `An architecture repair runs only in Claude Code, with no shell or network and only these tools: ${ARCHITECTURE_REPAIR_CLAUDE_TOOLS.join(', ')}.`,
    next_action: 'Select Claude Code, or fix the finding by hand.',
  },
  agents_config_unavailable: {
    status: 503,
    message: 'The host agent configuration could not be read.',
    next_action: 'Check ~/.repo-harness/config.json, then retry.',
  },
  drift_unavailable: {
    status: 503,
    message: 'archctx could not evaluate incremental contract drift for this repository.',
    next_action: 'Run `rh arch debt --delta --json` in the repository to inspect the archctx diagnostic.',
  },
  runtime_unavailable: {
    status: 503,
    message: 'The OAR agent runtime could not open a repair session.',
    next_action: 'Confirm the agent runtime is installed and signed in on the Environment page, then retry.',
  },
});

function refusal(code: ArchitectureStewardFailure): OperatorWriteRefusal {
  const entry = ARCHITECTURE_STEWARD_REFUSALS[code];
  return new OperatorWriteRefusal(entry.status, code, entry.message, entry.next_action);
}

export interface ArchitectureRepairRouteInput {
  readonly host: () => ArchitectureStewardHost;
  readonly enabled_runtimes: () => readonly string[];
  readonly resolve_repository_path: (repositoryId: string) => string | null;
}

export function architectureRepairsWriteRoute(input: ArchitectureRepairRouteInput): OperatorWriteRoute {
  return {
    id: 'architecture_repairs',
    path: OPERATOR_ARCHITECTURE_REPAIRS_ROUTE,
    decode(fields) {
      const request = decodeArchitectureRepairDispatchRequest(fields);
      return {
        operation: 'architecture_repair_dispatch',
        target: `architecture_repair:${request.repository_id}`,
        input: request as unknown as JsonValue,
        execute: async () => {
          let repositoryPath: string | null;
          try {
            repositoryPath = input.resolve_repository_path(request.repository_id);
          } catch {
            throw refusal('registry_unavailable');
          }
          if (repositoryPath === null) throw refusal('repository_not_found');

          let enabled: readonly string[];
          try {
            enabled = input.enabled_runtimes();
          } catch {
            throw refusal('agents_config_unavailable');
          }
          const chosen = request.runtime ?? 'claude';
          if (!enabled.includes(chosen)) throw refusal('runtime_not_enabled');
          if (!isArchitectureRepairRuntimeId(chosen)) throw refusal('runtime_not_supported');

          let started: { readonly repair_id: string };
          try {
            started = await input.host().dispatch({
              repository_id: request.repository_id,
              repository_path: repositoryPath,
              finding_id: request.finding_id,
              runtime: chosen as ArchitectureRepairRuntimeId,
            });
          } catch (error) {
            if (error instanceof ArchitectureStewardHostError) throw refusal(error.code);
            throw error;
          }

          const body: ArchitectureRepairAcceptedV1 = {
            protocol: ARCHITECTURE_STEWARD_PROTOCOL,
            kind: ARCHITECTURE_REPAIR_ACCEPTED_KIND,
            repair_id: started.repair_id,
            repository_id: request.repository_id,
            finding_id: request.finding_id,
          };
          return { status: 202, body: body as unknown as JsonValue };
        },
      };
    },
  };
}
