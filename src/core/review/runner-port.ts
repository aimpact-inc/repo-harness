/**
 * Task-session port types. Task category owners and terminal closeout share
 * these shapes; the types stay here as the single definition.
 */
export interface ProcessProof { pid: number; identity: string }
/** Upstream coordination provenance. This is not an authorization credential. */
export interface TaskClaimReference { reference: string; revision: string }
export interface TaskSessionAdmission {
  identity: {
    repository_id: string; issue_id: string; campaign_id: string; campaign_sha256: string;
    execution_actor: string; claim: TaskClaimReference;
    source_root: string; execution_root: string; branch: string | null; task: string; role: string;
    harness_kind: string; runtime: 'herdr-core' | 'terminal';
  };
  approval: { admission_sha256: string; grant_sha256: string; revision: number; goal_revision: string; scope_sha256: string };
  /** A normal commit does not change task ownership or reset request budgets. */
  head_revision: string;
}
export interface TaskRequest {
  task_admission?: TaskSessionAdmission;
  session_binding_sha256?: string;
  protocol: 2;
  result_contract: { required_fields: string[]; atomic_write: 'temp_rename' };
  task: string;
  role: string;
  round: number;
  request_id: string;
  context_ref: string;
  source_ref: string;
  context_sha256: string;
  result_ref: string;
}
export interface TaskResult { request_id: string; context_sha256: string; value: unknown }
export interface TaskCleanupResult { status: 'closed' | 'cleanup_pending'; pids: number[]; reason?: string }
export interface TaskAgentSpec<Endpoint> {
  task: string;
  role: string;
  harness_kind: string;
  endpoint: Endpoint;
  args: string[];
  max_requests: number;
}
export type TerminalHostSpec = Pick<TaskAgentSpec<never>, 'task' | 'role' | 'harness_kind' | 'max_requests'>;
