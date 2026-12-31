import { expect, test } from 'bun:test';
import { defaultRuntimes, installedSessionCapabilities, type AvailableInstallation, type Runtime, type Session, type RawEvent, type Event, type PromptRun } from '@botiverse/oar';
import { eligibleOarPmRuntime, oarCleanupConfirmed, runOarPmBrain } from '../../src/effects/operator/oar-pm-brain';
import type { HostTool } from '../../src/effects/operator/host-tools';

const installation: AvailableInstallation = { kind: 'available', via: 'executable', command: '/fixture/native', version: '1.0.0' };
const tools: HostTool[] = [{ name: 'read_board', description: 'fixture', inputSchema: { type: 'object' }, handler: () => 'board' }];
const input = (signal = new AbortController().signal) => ({ harness: 'fixture', cwd: '/fixture', model: 'fixture-model', context: 'owner request',
  attempt_id: '00000000-0000-4000-8000-000000000001', system_prompt: 'fixture system', tools, signal, env: process.env });
function fixture() {
  const world = { open: 0, prompt: 0, closed: 0, disposed: 0, listed: true, placement: 'isolated', model: 'fixture-model', exit: 'exact',
    nativeAsk: false, opts: null as unknown };
  const records: RawEvent[] = [];
  const root = { sessionId: 'fixture-session', receivedAt: 0, agentPath: [] };
  let observe: ((e: Event) => void) | null = null;
  const session = {
    id: root.sessionId,
    get placement() { return world.placement; },
    model: () => ({ value: world.model, seq: 1 }),
    status: () => ({ value: { kind: 'idle' }, seq: 1 }),
    events: (fn: (e: Event) => void) => { observe = fn; return () => { observe = null; }; },
    records: () => records,
    dispose: async () => {
      world.disposed++;
      records.push({ ...root, seq: 4, kind: 'request', id: 'dispose', direction: 'toRuntime', body: { kind: 'dispose' } });
      if (world.exit === 'exact') records.push({ ...root, seq: 5, kind: 'response', requestId: 'dispose', body: { kind: 'exited', code: 0 } });
      else if (world.exit === 'failed') records.push({ ...root, seq: 5, kind: 'response', requestId: 'dispose', body: { kind: 'exited', code: 0, reason: 'cleanup unverified' } });
      else records.push({ ...root, seq: 5, kind: 'response', requestId: 'dispose', body: { kind: 'accepted' } });
    },
  } as unknown as Session;
  const runtime = {
    id: 'fixture', execution: 'process', installation: async () => installation, sessionCapabilities: () => ({ mcpTransports: ['http'] }),
    withPlacement: (placement: string) => { expect(placement).toBe('isolated'); return { session: async (_install: unknown, opts: unknown) => { world.open++; world.opts = opts; return session; } }; },
  } as unknown as Runtime;
  const ports: NonNullable<Parameters<typeof runOarPmBrain>[1]> = {
    registry: { get: id => id === 'fixture' ? runtime : undefined },
    capabilities: installedSessionCapabilities,
    async serve() { return { server: { name: 'fixture', type: 'http', url: 'http://127.0.0.1:1234/mcp', headers: { Authorization: 'fixture-token' } }, listed: () => world.listed, close: async () => { world.closed++; } }; },
    async prompt(_session, context, opts) {
      world.prompt++; expect(context).toBe('owner request'); expect(opts.inputId).toBe(input().attempt_id);
      if (world.nativeAsk) observe?.({ ...root, seq: 3, kind: 'app_request', requestId: 'ask', type: 'item/commandExecution/requestApproval' });
      return { kind: 'ended', outcome: { kind: 'completed' }, text: 'Fixture reply.', textParts: [] } as unknown as PromptRun;
    },
    open_ms: 200, cleanup_ms: 200,
  };
  return { world, ports, runtime, session };
}

test('actual pinned OAR registry has dynamic installed adapters; no provider opens', () => {
  const ids = defaultRuntimes.list().map(runtime => runtime.id);
  expect(ids).toContain('claude'); expect(ids).toContain('codex'); expect(ids).toContain('antigravity'); expect(ids).toContain('pi');
  expect(new Set(ids).size).toBe(ids.length);
  expect(defaultRuntimes.get('unknown-fixture')).toBeUndefined();
});

test('actual adapter invokes only fresh exact isolated session with authenticated tool handshake and exact cleanup', async () => {
  const f = fixture();
  let before = 0;
  const result = await runOarPmBrain({ ...input(), before_submit: () => { before++; return true; } }, f.ports);
  expect(before).toBe(1);
  expect(result).toEqual({ outcome: 'completed', cleanup: 'confirmed', reason: 'native_settled', reply: 'Fixture reply.' });
  expect(f.world.opts).toMatchObject({ cwd: '/fixture', model: 'fixture-model', appendSystemPrompt: 'fixture system',
    mcpServers: [{ headers: { Authorization: 'fixture-token' } }] });
  expect(f.world.opts).not.toHaveProperty('resume');
  expect(f.world.opts).not.toHaveProperty('nativePermissions');
  expect(f.world.open).toBe(1); expect(f.world.prompt).toBe(1); expect(f.world.disposed).toBe(1); expect(f.world.closed).toBe(1);
});
test('missing runtime or declared capability refusal remains pre-submission and never creates a session', async () => {
  const f = fixture();
  expect(await runOarPmBrain({ ...input(), harness: 'not-known' }, f.ports)).toMatchObject({ outcome: 'not_submitted', cleanup: 'confirmed', reason: 'oar_runtime_unregistered' });
  f.ports.registry.get = () => ({ ...f.runtime, sessionCapabilities: () => ({ mcpTransports: ['stdio'] }) });
  expect(await eligibleOarPmRuntime(input(), f.ports)).toMatchObject({ reason: 'oar_mcp_transport_unverified' });
  f.ports.registry.get = () => ({ ...f.runtime, sessionCapabilities: () => ({ mcpTransports: ['http'], refusedSessionOptions: { mcpServerCredentials: 'fixture' } }) });
  expect(await runOarPmBrain(input(), f.ports)).toMatchObject({ outcome: 'not_submitted', reason: 'oar_required_option_refused' });
  expect(f.world.open).toBe(0);
});
test('missing model/tools or refused current scope never invokes the provider; unverified cleanup does not retry', async () => {
  for (const value of ['model', 'tools', 'scope'] as const) {
    const f = fixture();
    if (value === 'model') f.world.model = 'different';
    if (value === 'tools') f.world.listed = false;
    const result = await runOarPmBrain({ ...input(), ...(value === 'scope' ? { before_submit: () => false } : {}) }, f.ports);
    expect(result).toMatchObject({ outcome: 'not_submitted', cleanup: 'confirmed' });
    expect(f.world.prompt).toBe(0);
  }
  for (const exit of ['failed','accepted']) {
    const f = fixture(); f.world.exit = exit;
    expect(await runOarPmBrain(input(), f.ports)).toMatchObject({ outcome: 'unknown', cleanup: 'unknown', reason: 'oar_cleanup_unverified' });
    expect(oarCleanupConfirmed(f.session)).toBe(false);
  }
});
test('native request is not answered by RH or reported complete despite final text', async () => {
  const f = fixture(); f.world.nativeAsk = true;
  expect(await runOarPmBrain(input(), f.ports)).toMatchObject({ outcome: 'unknown', cleanup: 'confirmed', reason: 'oar_native_request_observed' });
});
