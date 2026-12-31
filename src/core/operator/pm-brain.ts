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
  /** Whether the project tool server itself requires credentials. */
  readonly credential_required: boolean;
}

/** Actual adapter entry shape for this request; never credential values.
 * A bridge can use stdio even when the target project server uses HTTP.
 */
export type PmAdapterRequest =
  | { readonly kind: 'oar_mcp_entry'; readonly transport: PmToolBinding['transport']; readonly carries_credentials: boolean; readonly options: readonly string[] }
  | { readonly kind: 'native_binding' };

export interface PmRequestScope {
  readonly project_id: string;
  readonly request_id: string;
  /** Host-composed snapshot identity; changes when the composed context changes. */
  readonly context_id: string;
  readonly policy_revision: string;
  readonly brain: PmBrain;
  readonly tools: PmToolBinding;
  /** Requested adapter path and extra OAR option names, if any. */
  readonly adapter: PmAdapterRequest;
}

/** A turn gets the current composed context. Context is not a grant. */
export interface PmHarnessRequest extends PmRequestScope {
  readonly context: string;
}

/** A read-only projection of the registered adapter and its OAR
 * InstallationSnapshot / SessionCapabilityDeclaration. Registration does
 * not establish that a harness can run an authorized PM turn.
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
  readonly permissions: 'verified_authorized_policy' | 'not_authorized' | 'unknown';
  /** Direct native binding evidence (e.g. installed Pi RPC), not OAR declarations. */
  readonly native_binding?: { readonly installation: Readiness; readonly capability: Readiness };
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

function identicalAdapter(a: PmAdapterRequest, b: PmAdapterRequest): boolean {
  if (!isRecord(b)) return false;
  if (a.kind === 'native_binding') return b.kind === 'native_binding';
  return b.kind === 'oar_mcp_entry' && Array.isArray(b.options) && a.transport === b.transport && a.carries_credentials === b.carries_credentials
    && a.options.length === b.options.length && a.options.every((option, index) => option === b.options[index]);
}

function identicalScope(a: PmRequestScope, b: PmRequestScope): boolean {
  return a.project_id === b.project_id && a.request_id === b.request_id && a.context_id === b.context_id
    && a.policy_revision === b.policy_revision && a.brain.harness === b.brain.harness && a.brain.model === b.brain.model
    && a.tools.project_id === b.tools.project_id && a.tools.binding_id === b.tools.binding_id
    && a.tools.transport === b.tools.transport && a.tools.credential_required === b.tools.credential_required
    && identicalAdapter(a.adapter, b.adapter);
}

function validScope(scope: PmRequestScope): boolean {
  return [scope.project_id, scope.request_id, scope.context_id, scope.policy_revision, scope.brain.model, scope.tools.binding_id]
    .every(value => typeof value === 'string' && value.trim() !== '')
    && isAgentRuntimeId(scope.brain.harness) && scope.project_id === scope.tools.project_id
    && (scope.tools.transport === 'http' || scope.tools.transport === 'stdio') && typeof scope.tools.credential_required === 'boolean'
    && isRecord(scope.adapter) && (scope.adapter.kind === 'native_binding' || (scope.adapter.kind === 'oar_mcp_entry'
      && (scope.adapter.transport === 'http' || scope.adapter.transport === 'stdio')
      && typeof scope.adapter.carries_credentials === 'boolean'
      && Array.isArray(scope.adapter.options)
      && scope.adapter.options.every(option => typeof option === 'string' && /^[a-zA-Z][a-zA-Z0-9]*$/u.test(option)
        && option !== 'mcpServers' && option !== 'mcpServerCredentials')
      && new Set(scope.adapter.options).size === scope.adapter.options.length));
}

/** OAR's documented refusals apply only to the adapter entry and
 * options actually requested at open. They neither grant a permission
 * nor establish effective policy. Native bindings have their own evidence.
 */
export function pmBrainReadiness(request: PmHarnessRequest, candidate: PmBrainCandidate | null, evidence: PmBrainEvidence | null): PmBrainReadiness {
  const scopeValid = validScope(request) && request.context.trim() !== '';
  const adapter = request.adapter;
  const native = adapter.kind === 'native_binding';
  const bound = scopeValid && candidate?.id === request.brain.harness;
  const mapped = scopeValid && (native || bound) && evidence !== null && identicalScope(request, evidence.scope) ? evidence : null;
  const installation: Readiness = native ? mapped?.native_binding?.installation ?? 'unknown'
    : !bound || candidate.installation === null ? 'unknown'
      : candidate.installation === 'available' ? 'observed' : 'unavailable';
  const caps = bound ? candidate.capabilities : null;
  const refusals = caps?.refusedSessionOptions;
  const required = adapter.kind === 'oar_mcp_entry'
    ? ['mcpServers', ...adapter.options, ...(adapter.carries_credentials ? ['mcpServerCredentials'] : [])]
    : [];
  const capability: Readiness = adapter.kind === 'native_binding' ? mapped?.native_binding?.capability ?? 'unknown'
    : !scopeValid ? 'unknown'
      : required.some(name => refusals !== undefined && Object.hasOwn(refusals, name)) ? 'unavailable'
        : caps?.mcpTransports === undefined ? 'unknown'
          : caps.mcpTransports.includes(adapter.transport) ? 'observed' : 'unavailable';
  const configuration: Readiness = mapped?.configured === 'confirmed' ? 'observed' : mapped?.configured === 'refused' ? 'unavailable' : 'unknown';
  const permissions: Readiness = mapped?.permissions === 'verified_authorized_policy' ? 'observed' : mapped?.permissions === 'not_authorized' ? 'unavailable' : 'unknown';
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
