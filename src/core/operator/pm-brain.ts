import { isAgentRuntimeId } from '../board/seats-dispatch/agents-settings';
import { isRecord } from '../evidence/is-record';

/** The configured Brain is a harness/model choice, not the project Bot. */
export interface PmBrain {
  readonly harness: string;
  readonly model: string;
}

/** The host's local tool-server binding, never its URL, token or credentials. */
export interface PmToolBinding {
  readonly project_id: string;
  readonly binding_id: string;
  readonly transport: 'http' | 'stdio';
  readonly credential_required: boolean;
}

export interface PmRequestScope {
  readonly project_id: string;
  readonly request_id: string;
  /** Host-composed snapshot identity; changes when the composed context changes. */
  readonly context_id: string;
  readonly policy_revision: string;
  readonly brain: PmBrain;
  readonly tools: PmToolBinding;
}

/** A turn gets the current composed context. Context is not a grant. */
export interface PmHarnessRequest extends PmRequestScope {
  readonly context: string;
}

/** A read-only projection of the registered adapter and its OAR
 * InstallationSnapshot / SessionCapabilityDeclaration. Registration does
 * not establish that a harness can run a restricted PM turn.
 */
export interface PmBrainCandidate {
  readonly id: string;
  readonly installation: 'available' | 'not_found' | 'unsupported' | null;
  readonly capabilities: {
    readonly mcpTransports?: readonly PmToolBinding['transport'][];
    readonly refusedSessionOptions?: Readonly<Record<string, string>>;
  } | null;
}

/** Evidence supplied by the host, not declarations in user/model text.
 * Bound to one request and the actual project tool server. A version or
 * provider inventory alone proves neither effective permission nor allowance.
 */
export interface PmBrainEvidence {
  readonly scope: PmRequestScope;
  readonly configured: 'confirmed' | 'refused' | 'unknown';
  readonly permissions: 'verified_current_pm_policy' | 'wider' | 'unknown';
  readonly tool_scope: 'verified_project_binding' | 'wrong' | 'unknown';
  readonly allowance: 'available' | 'unavailable' | 'unknown';
}

type Readiness = 'observed' | 'unavailable' | 'unknown';
export interface PmBrainReadiness {
  readonly installation: Readiness;
  readonly capability: Readiness;
  readonly configuration: Readiness;
  readonly permissions: Readiness;
  readonly tool_scope: Readiness;
  readonly allowance: Readiness;
  /** This summary is not authorization to open a session. */
  readonly status: 'evidence_complete' | 'unavailable' | 'unknown';
}

function identicalScope(a: PmRequestScope, b: PmRequestScope): boolean {
  return a.project_id === b.project_id && a.request_id === b.request_id && a.context_id === b.context_id
    && a.policy_revision === b.policy_revision && a.brain.harness === b.brain.harness && a.brain.model === b.brain.model
    && a.tools.project_id === b.tools.project_id && a.tools.binding_id === b.tools.binding_id
    && a.tools.transport === b.tools.transport && a.tools.credential_required === b.tools.credential_required;
}

function validScope(scope: PmRequestScope): boolean {
  return [scope.project_id, scope.request_id, scope.context_id, scope.policy_revision, scope.brain.model, scope.tools.binding_id]
    .every(value => typeof value === 'string' && value.trim() !== '')
    && isAgentRuntimeId(scope.brain.harness) && scope.project_id === scope.tools.project_id;
}

/** OAR's documented refusals apply at open. No declared refusal is not
 * evidence of effective restrictions. PM requires the existing scoped tools,
 * current instructions and native permission protection; a runtime that
 * cannot attach them through this adapter needs another verified path.
 */
export function pmBrainReadiness(request: PmHarnessRequest, candidate: PmBrainCandidate | null, evidence: PmBrainEvidence | null): PmBrainReadiness {
  const scopeValid = validScope(request) && request.context.trim() !== '';
  const bound = scopeValid && candidate?.id === request.brain.harness;
  const mapped = bound && evidence !== null && identicalScope(request, evidence.scope) ? evidence : null;
  const installation: Readiness = !bound || candidate.installation === null ? 'unknown'
    : candidate.installation === 'available' ? 'observed' : 'unavailable';
  const caps = bound ? candidate.capabilities : null;
  const refusals = caps?.refusedSessionOptions;
  const required = ['mcpServers', 'nativePermissions', 'userConfiguration', 'appendSystemPrompt', ...(request.tools.credential_required ? ['mcpServerCredentials'] : [])];
  const capability: Readiness = required.some(name => refusals !== undefined && Object.hasOwn(refusals, name))
    ? 'unavailable' : caps?.mcpTransports === undefined ? 'unknown'
      : caps.mcpTransports.includes(request.tools.transport) ? 'observed' : 'unavailable';
  const configuration: Readiness = mapped?.configured === 'confirmed' ? 'observed' : mapped?.configured === 'refused' ? 'unavailable' : 'unknown';
  const permissions: Readiness = mapped?.permissions === 'verified_current_pm_policy' ? 'observed' : mapped?.permissions === 'wider' ? 'unavailable' : 'unknown';
  const tool_scope: Readiness = mapped?.tool_scope === 'verified_project_binding' ? 'observed'
    : !scopeValid || mapped?.tool_scope === 'wrong' ? 'unavailable' : 'unknown';
  const allowance: Readiness = mapped?.allowance === 'available' ? 'observed' : mapped?.allowance === 'unavailable' ? 'unavailable' : 'unknown';
  const readings = { installation, capability, configuration, permissions, tool_scope, allowance };
  const values = Object.values(readings);
  return { ...readings, status: values.includes('unavailable') ? 'unavailable' : values.includes('unknown') ? 'unknown' : 'evidence_complete' };
}

/** Only the RH caller that has not invoked the prompt can emit withhold.
 * An exception after invocation is not a withhold, even on an empty stream.
 * No record here authorizes a retry or orders a different Brain to act.
 */
export type PmAttemptObservation =
  | { readonly kind: 'withheld_before_prompt'; readonly scope: PmRequestScope }
  | { readonly kind: 'prompt_result'; readonly scope: PmRequestScope; readonly native_session_id: string; readonly result: unknown }
  | { readonly kind: 'prompt_exception'; readonly scope: PmRequestScope };

export type PmAttemptResult =
  | { readonly delivery: 'not_submitted'; readonly turn: 'not_started' }
  | { readonly delivery: 'accepted'; readonly turn: 'completed' | 'handled' | 'aborted' | 'failed' | 'unknown' }
  | { readonly delivery: 'uncertain'; readonly turn: 'unknown' };

/** A structural reading of OAR 0.161.0 PromptRun/ControlOutcome records.
 * `controlOutcomeOf` may map exited/released responses to rejected, and
 * a transport error may follow native submission. None is a local withhold.
 * Even an accepted native completion does not certify the PM's business
 * result, worker receipts, or absence of external effects.
 */
export function classifyPmAttempt(request: PmHarnessRequest, observation: PmAttemptObservation): PmAttemptResult {
  const uncertain = { delivery: 'uncertain', turn: 'unknown' } as const;
  if (!validScope(request) || !identicalScope(request, observation.scope)) return uncertain;
  if (observation.kind === 'withheld_before_prompt') return { delivery: 'not_submitted', turn: 'not_started' };
  if (observation.kind !== 'prompt_result' || observation.native_session_id.trim() === '') return uncertain;
  const run = observation.result;
  if (!isRecord(run) || !isRecord(run.result)) return uncertain;
  const result = run.result;
  const req = result.request;
  const res = result.response;
  if (!isRecord(req) || !isRecord(res) || !isRecord(req.body) || !isRecord(res.body)
    || typeof req.id !== 'string' || req.id === '' || result.requestId !== req.id || res.requestId !== req.id
    || req.kind !== 'request' || req.direction !== 'toRuntime' || req.body.kind !== 'prompt' || req.body.inputId !== request.request_id || req.body.input !== request.context
    || res.kind !== 'response' || req.sessionId !== observation.native_session_id || res.sessionId !== observation.native_session_id
    || !Array.isArray(req.agentPath) || req.agentPath.length !== 0 || !Array.isArray(res.agentPath) || res.agentPath.length !== 0
    || typeof req.seq !== 'number' || !Number.isSafeInteger(req.seq) || req.seq < 0 || result.seq !== req.seq
    || typeof res.seq !== 'number' || !Number.isSafeInteger(res.seq) || res.seq <= req.seq) return uncertain;
  // Rejected is not used to infer non-submission. The underlying response
  // must actually accept this input, not just share the derived OAR kind.
  if (result.kind !== 'accepted' || res.body.kind !== 'accepted') return uncertain;
  if (res.body.queued === 'adapter') return { delivery: 'accepted', turn: 'unknown' };
  if (run.kind === 'handled') {
    const handled = run.disposition;
    return { delivery: 'accepted', turn: isRecord(handled) && handled.requestId === req.id
      && handled.inputId === request.request_id && handled.kind === 'handled' && typeof handled.seq === 'number'
      && Number.isSafeInteger(handled.seq) && handled.seq > req.seq ? 'handled' : 'unknown' };
  }
  if (run.kind !== 'ended' && run.kind !== 'interrupted') return { delivery: 'accepted', turn: 'unknown' };
  const outcome = run.outcome;
  if (!isRecord(outcome)) return { delivery: 'accepted', turn: 'unknown' };
  if (outcome.kind === 'failed') return { delivery: 'accepted', turn: 'failed' };
  if (outcome.kind === 'aborted') return { delivery: 'accepted', turn: 'aborted' };
  // An interrupt can race with completion. Keep it distinct from an
  // un-interrupted completion: reconcile durable effects before further work.
  if (outcome.kind === 'completed' && run.kind === 'ended') return { delivery: 'accepted', turn: 'completed' };
  return { delivery: 'accepted', turn: 'unknown' };
}
