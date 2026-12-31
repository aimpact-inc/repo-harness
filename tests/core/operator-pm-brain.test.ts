import { expect, test } from 'bun:test';
import { classifyPmAttempt, pmBrainReadiness, type PmBrainCandidate, type PmBrainEvidence, type PmHarnessRequest } from '../../src/core/operator/pm-brain';

const scope = {
  project_id: 'project-a', request_id: 'accepted-request-1', context_id: 'current-context-1', policy_revision: 'current-policy',
  brain: { harness: 'future-oar-runtime', model: 'native/model-v2' },
  tools: { project_id: 'project-a', binding_id: 'project-a-pm-server', transport: 'http', credential_required: true },
  adapter: { kind: 'oar_mcp_entry', transport: 'http', carries_credentials: true, options: [] },
} as const;
const work: PmHarnessRequest = { ...scope, context: 'Current project facts and owner request.' };
const candidate: PmBrainCandidate = { id: scope.brain.harness, installation: 'available', capabilities: { mcpTransports: ['http'] } };
const proof: PmBrainEvidence = {
  scope, configured: 'confirmed', permissions: 'verified_authorized_policy', tool_scope: 'verified_project_binding', allowance: 'available',
};

test('open catalog registration, installation, MCP transport and owner-policy evidence are distinct', () => {
  expect(pmBrainReadiness(work, candidate, null)).toMatchObject({ installation: 'observed', capability: 'observed', permissions: 'unknown', allowance: 'unknown', status: 'unknown' });
  expect(pmBrainReadiness(work, candidate, proof).status).toBe('evidence_complete');
  expect(pmBrainReadiness(work, { ...candidate, id: 'another-brain' }, proof).status).toBe('unknown');
  expect(pmBrainReadiness(work, { ...candidate, installation: 'not_found' }, proof)).toMatchObject({ installation: 'unavailable', status: 'unavailable' });
  expect(pmBrainReadiness(work, { ...candidate, capabilities: null }, proof)).toMatchObject({ capability: 'unknown', status: 'unknown' });
  expect(pmBrainReadiness(work, { ...candidate, capabilities: { mcpTransports: [] } }, proof)).toMatchObject({ capability: 'unavailable', status: 'unavailable' });
  for (const option of ['mcpServers', 'mcpServerCredentials']) {
    expect(pmBrainReadiness(work, { ...candidate, capabilities: { mcpTransports: ['http'], refusedSessionOptions: { [option]: 'not supported' } } }, proof).status).toBe('unavailable');
  }
  expect(pmBrainReadiness(work, candidate, { ...proof, permissions: 'not_authorized' })).toMatchObject({ permissions: 'unavailable', status: 'unavailable' });
  expect(pmBrainReadiness(work, candidate, { ...proof, allowance: 'unavailable' })).toMatchObject({ allowance: 'unavailable', status: 'unavailable' });
  expect(pmBrainReadiness(work, candidate, { ...proof, allowance: 'unknown' })).toMatchObject({ allowance: 'unknown', status: 'unknown' });
});

test('only actually requested options affect OAR adapter capability; policy proof stays independent', () => {
  for (const option of ['nativePermissions', 'userConfiguration', 'appendSystemPrompt']) {
    const refused: PmBrainCandidate = {
      ...candidate, capabilities: { mcpTransports: ['http'], refusedSessionOptions: { [option]: 'not supported' } },
    };
    expect(pmBrainReadiness(work, refused, proof).status).toBe('evidence_complete');
    expect(pmBrainReadiness(work, refused, { ...proof, permissions: 'unknown' }).status).toBe('unknown');
    expect(pmBrainReadiness(work, refused, { ...proof, permissions: 'not_authorized' }).status).toBe('unavailable');
    const requested: PmHarnessRequest = { ...work, adapter: { ...scope.adapter, options: [option] } };
    expect(pmBrainReadiness(requested, candidate, proof)).toMatchObject({ permissions: 'unknown', status: 'unknown' });
    expect(pmBrainReadiness(requested, refused, { ...proof, scope: requested })).toMatchObject({ capability: 'unavailable', status: 'unavailable' });
  }
});

test('an explicitly described stdio entry is checked independently of its credential-requiring project server', () => {
  const bridged: PmHarnessRequest = { ...work, adapter: { ...scope.adapter, transport: 'stdio', carries_credentials: false } };
  const stdio: PmBrainCandidate = {
    ...candidate, capabilities: { mcpTransports: ['stdio'], refusedSessionOptions: { mcpServerCredentials: 'not supported' } },
  };
  expect(pmBrainReadiness(bridged, stdio, proof)).toMatchObject({ capability: 'observed', permissions: 'unknown', status: 'unknown' });
  expect(pmBrainReadiness(bridged, stdio, { ...proof, scope: bridged }).status).toBe('evidence_complete');
  expect(pmBrainReadiness(bridged, stdio, { ...proof, scope: bridged, tool_scope: 'wrong' })).toMatchObject({ tool_scope: 'unavailable', status: 'unavailable' });
  const withCredentials: PmHarnessRequest = { ...bridged, adapter: { ...scope.adapter, transport: 'stdio', carries_credentials: true } };
  expect(pmBrainReadiness(withCredentials, stdio, { ...proof, scope: withCredentials })).toMatchObject({ capability: 'unavailable', status: 'unavailable' });
  expect(pmBrainReadiness(bridged, { ...stdio, capabilities: { mcpTransports: ['http'] } }, { ...proof, scope: bridged })).toMatchObject({ capability: 'unavailable', status: 'unavailable' });
});

test('direct native binding uses its own installation and tool capability evidence rather than OAR declarations', () => {
  const direct: PmHarnessRequest = { ...work, brain: { harness: 'pi', model: 'provider/model' }, adapter: { kind: 'native_binding' } };
  const wrongCatalog: PmBrainCandidate = {
    id: 'pi', installation: 'not_found', capabilities: { mcpTransports: [], refusedSessionOptions: { mcpServers: 'not supported' } },
  };
  const nativeProof: PmBrainEvidence = {
    ...proof, scope: direct, native_binding: { installation: 'observed', capability: 'observed' },
  };
  expect(pmBrainReadiness(direct, wrongCatalog, nativeProof).status).toBe('evidence_complete');
  expect(pmBrainReadiness(direct, null, nativeProof).status).toBe('evidence_complete');
  expect(pmBrainReadiness(direct, wrongCatalog, { ...proof, scope: direct })).toMatchObject({ installation: 'unknown', capability: 'unknown', status: 'unknown' });
  expect(pmBrainReadiness(direct, wrongCatalog, { ...nativeProof, permissions: 'not_authorized' })).toMatchObject({ permissions: 'unavailable', status: 'unavailable' });
  expect(pmBrainReadiness(direct, null, { ...nativeProof, native_binding: { installation: 'observed', capability: 'unavailable' } })).toMatchObject({ capability: 'unavailable', status: 'unavailable' });
});

test('a switched Brain retains project identity but needs its own current evidence', () => {
  const changed: PmHarnessRequest = { ...work, brain: { harness: 'other-catalog-runtime', model: 'another-provider-model' } };
  expect(pmBrainReadiness(changed, { ...candidate, id: changed.brain.harness }, proof).status).toBe('unknown');
  const otherProject = { ...work, project_id: 'project-b' };
  expect(pmBrainReadiness(otherProject, candidate, proof)).toMatchObject({ tool_scope: 'unavailable', status: 'unavailable' });
  expect(pmBrainReadiness({ ...work, tools: { ...work.tools, binding_id: 'other-server' } }, candidate, proof).status).toBe('unknown');
  expect(pmBrainReadiness({ ...work, policy_revision: 'new-policy' }, candidate, proof).status).toBe('unknown');
  expect(pmBrainReadiness({ ...work, context_id: 'new-context' }, candidate, proof).status).toBe('unknown');
  expect(pmBrainReadiness({ ...work, adapter: { ...scope.adapter, carries_credentials: false } }, candidate, proof).status).toBe('unknown');
});

/** Native OAR records retain the prompt's caller-provided inputId and
 * distinguish root request/acceptance from child spans and other responses.
 */
const native = 'native-session';
const request = {
  kind: 'request', id: 'oar-request', sessionId: native, agentPath: [], seq: 2, direction: 'toRuntime',
  body: { kind: 'prompt', inputId: work.request_id, input: work.context },
};
const response = {
  kind: 'response', requestId: request.id, sessionId: native, agentPath: [], seq: 3,
  body: { kind: 'accepted' },
};
const control = { kind: 'accepted', requestId: request.id, seq: request.seq, request, response };
const observe = (result: unknown) => classifyPmAttempt(work, { kind: 'prompt_result', scope, native_session_id: native, result });
const ended = (kind: string) => ({ kind: 'ended', result: control, outcome: { kind } });

test('withhold alone before calling prompt is confirmed not submitted; accepted completion is not a business result', () => {
  expect(classifyPmAttempt(work, { kind: 'withheld_before_prompt', scope })).toEqual({ delivery: 'not_submitted', turn: 'not_started' });
  expect(classifyPmAttempt(work, { kind: 'withheld_before_prompt', scope: { ...scope, request_id: 'other' } })).toEqual({ delivery: 'uncertain', turn: 'unknown' });
  expect(classifyPmAttempt(work, { kind: 'withheld_before_prompt', scope: { ...scope, adapter: { ...scope.adapter, carries_credentials: false } } })).toEqual({ delivery: 'uncertain', turn: 'unknown' });
  expect(observe(ended('completed'))).toEqual({ delivery: 'accepted', turn: 'completed' });
  expect(observe({ ...ended('completed'), result: { ...control, response: { ...response, body: { kind: 'accepted', queued: 'adapter' } } } })).toEqual({ delivery: 'accepted', turn: 'unknown' });
  expect(observe({ kind: 'handled', result: control, disposition: { kind: 'handled', requestId: request.id, inputId: work.request_id, seq: 4 } })).toEqual({ delivery: 'accepted', turn: 'handled' });
  expect(observe({ kind: 'handled', result: control, disposition: { kind: 'handled', requestId: 'unrelated', inputId: work.request_id, seq: 4 } })).toEqual({ delivery: 'accepted', turn: 'unknown' });
});

test('quota, no tool events, interrupted completion, abort and errors do not become not-submitted', () => {
  expect(observe({ kind: 'ended', result: control, outcome: { kind: 'failed', failure: 'quota' }, text: '', textParts: [], tools: [] })).toEqual({ delivery: 'accepted', turn: 'failed' });
  expect(observe(ended('aborted'))).toEqual({ delivery: 'accepted', turn: 'aborted' });
  expect(observe({ ...ended('completed'), kind: 'interrupted', by: 'signal' })).toEqual({ delivery: 'accepted', turn: 'unknown' });
  expect(classifyPmAttempt(work, { kind: 'prompt_exception', scope })).toEqual({ delivery: 'uncertain', turn: 'unknown' });
  for (const code of ['runtime_exited', 'session_released', 'error', 'runtime_refused', 'busy', 'unsupported']) {
    const result = { ...control, kind: 'rejected', code, response: { ...response, body: { kind: 'rejected', code } } };
    expect(observe({ kind: 'rejected', result, code })).toEqual({ delivery: 'uncertain', turn: 'unknown' });
  }
  for (const kind of ['exited', 'released']) {
    expect(observe({ kind: 'rejected', result: { ...control, kind: 'rejected', response: { ...response, body: { kind } } } })).toEqual({ delivery: 'uncertain', turn: 'unknown' });
  }
  expect(observe(null)).toEqual({ delivery: 'uncertain', turn: 'unknown' });
});

test('mismatched input, root session, child, and response cursor never adopt another attempt result', () => {
  for (const req of [
    { ...request, body: { ...request.body, inputId: 'old-input' } },
    { ...request, body: { ...request.body, input: 'stale context' } },
    { ...request, sessionId: 'another-session' },
    { ...request, agentPath: ['child'] },
    { ...request, direction: 'toApp' },
  ]) expect(observe({ ...ended('completed'), result: { ...control, request: req } })).toEqual({ delivery: 'uncertain', turn: 'unknown' });
  for (const res of [
    { ...response, requestId: 'other-request' },
    { ...response, sessionId: 'other-session' },
    { ...response, agentPath: ['child'] },
    { ...response, seq: request.seq },
    { ...response, body: { kind: 'opened' } },
  ]) expect(observe({ ...ended('completed'), result: { ...control, response: res } })).toEqual({ delivery: 'uncertain', turn: 'unknown' });
});
