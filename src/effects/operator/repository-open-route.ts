import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JsonValue } from '../../core/evidence/types';
import { executionChildEnvironment } from '../git/execution-child-environment';
import {
  backfillRepoHarnessRegistry,
  canonicalRepoPath,
  repoHarnessCheckoutRejection,
  RepoHarnessRegistryStrictError,
  type RepoHarnessBackfillRejectionReason,
} from '../repo-registry';
import { runSetupProcess } from '../setup/collector';
import { isSeatContext } from '../board/supervisor-start';
import { OPERATOR_REGISTRY_ACTION } from './unavailable-responses';
import type { OperatorWriteRoute } from './write-channel';
import { operatorWriteError, OperatorWriteRefusal } from './write-run';

export const OPERATOR_REPOSITORY_OPEN_ROUTE = /^\/api\/v1\/repositories\/open$/u;
export const OPERATOR_REPOSITORY_SETUP_ROUTE = /^\/api\/v1\/repositories\/setup$/u;

const RH_CLI_ENTRY = fileURLToPath(new URL('../../cli/index.ts', import.meta.url));
/** Below the 30 seconds that the native client waits for an answer. */
const SETUP_TIMEOUT_MS = 25_000;

const NEXT_ACTION: Readonly<Record<RepoHarnessBackfillRejectionReason, string>> = {
  missing: 'Choose a folder that exists.',
  unreadable: 'Check the permissions of the folder, then open it again.',
  not_adopted: 'Set up repo-harness in the folder, then open it again.',
  not_primary_checkout: 'Open the primary checkout of the repository.',
  git_probe_failed: 'Repair the Git repository in the folder, then open it again.',
};

function decodePath(fields: Readonly<Record<string, unknown>>): string {
  const { path } = fields;
  if (Object.keys(fields).length !== 1 || typeof path !== 'string' || !isAbsolute(path)) throw new Error('Expected only an absolute path.');
  return path;
}

function refuseFolder(reason: RepoHarnessBackfillRejectionReason, message: string): never {
  throw new OperatorWriteRefusal(409, `repository_${reason}`, message, NEXT_ACTION[reason]);
}

/** Registers the folder; null when it has no repo-harness yet. */
function register(path: string, env?: NodeJS.ProcessEnv): string | null {
  if (isSeatContext(env ?? process.env)) throw new OperatorWriteRefusal(403, 'owner_required', 'Only the Owner can register a project.', 'Open or set up the project outside a Worker seat.');
  let result;
  try { result = backfillRepoHarnessRegistry([path], { env }); }
  catch (error) {
    if (!(error instanceof RepoHarnessRegistryStrictError)) throw error;
    throw new OperatorWriteRefusal(503, 'registry_unavailable', 'The repository registry is unreadable.', OPERATOR_REGISTRY_ACTION);
  }
  const rejected = result.rejected[0];
  if (rejected?.reason === 'not_adopted') return null;
  if (rejected) refuseFolder(rejected.reason, rejected.message);
  return (result.registered[0] ?? result.already_registered[0]!).id;
}

/** Registers the folder that the user chose. It writes only the registry; the folder itself stays unchanged. `registered` tells the collectors, which hold the registry of their last cycle. */
export function repositoryOpenWriteRoute(env: NodeJS.ProcessEnv | undefined, registered: (repositoryId: string) => void): OperatorWriteRoute {
  return {
    id: 'repository_open', path: OPERATOR_REPOSITORY_OPEN_ROUTE,
    decode(fields) {
      const path = decodePath(fields);
      return {
        operation: 'repository_open', target: 'repository_registry', input: { path },
        execute: async () => {
          const id = register(path, env);
          if (id === null) refuseFolder('not_adopted', 'The folder has no repo-harness setup.');
          registered(id);
          return { status: 200, body: { repository_id: id } };
        },
      };
    },
  };
}

/** The reason in the JSON report of `rh init`, or its error text when it stopped before the report. */
function setupFailure(stdout = '', stderr = ''): string {
  if (stdout.trim() === '') return stderr.trim() || 'rh init failed without a report.';
  const { steps } = JSON.parse(stdout) as { steps: readonly { status: string; detail?: string; stdout?: string; stderr?: string }[] };
  const failed = steps.find(step => step.status === 'failed');
  return failed?.stderr?.trim() || failed?.stdout?.trim() || failed?.detail || 'rh init failed.';
}

/** Runs `rh init` in the folder that the user confirmed, then registers it. */
export function repositorySetupWriteRoute(env: NodeJS.ProcessEnv | undefined, registered: (repositoryId: string) => void): OperatorWriteRoute {
  return {
    id: 'repository_setup', path: OPERATOR_REPOSITORY_SETUP_ROUTE,
    decode(fields) {
      const path = decodePath(fields);
      return {
        operation: 'repository_setup', target: 'repository_registry', input: { path },
        execute: async () => {
          // It refuses a damaged registry and an invalid folder before the setup. A folder with a policy file still
          // runs the setup: an earlier attempt can have failed after it wrote that file, and `rh init` can run again.
          register(path, env);
          const root = canonicalRepoPath(path);
          // The registry refuses a linked worktree only after the setup, so this check must come before any write.
          const rejection = repoHarnessCheckoutRejection(root, env);
          if (rejection) refuseFolder(rejection.reason, rejection.message);
          const result = await runSetupProcess([RH_CLI_ENTRY, 'init', '--repo', root, '--json'], {
            cwd: root, env: executionChildEnvironment({ ...process.env, ...env }), timeout_ms: SETUP_TIMEOUT_MS,
            signal: new AbortController().signal, service: 'repository-setup', capture_stderr: true,
          });
          if (!result.ok && result.code !== 'failed') throw new Error(`rh init ended with ${result.code}`);
          if (!result.ok) {
            return { status: 422, body: operatorWriteError('repository_setup_failed', setupFailure(result.stdout, result.stderr),
              'Correct the cause, then set up the folder again.') as unknown as JsonValue };
          }
          const id = register(root, env);
          if (id === null) throw new Error('rh init succeeded without a repository policy');
          registered(id);
          return { status: 200, body: { repository_id: id } };
        },
      };
    },
  };
}
