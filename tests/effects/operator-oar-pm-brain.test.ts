import { pmImageFixture } from '../helpers/pm-image';
import { decodePmAttachments } from '../../src/core/board/pm-attachment';
import { randomUUID } from 'node:crypto';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AvailableInstallation, Runtime, Session, RawEvent, Event, PromptRun } from '@botiverse/oar';
import { eligibleOarPmRuntime, loadOarProcessBundle, oarCleanupConfirmed, runOarPmBrain } from '../../src/effects/operator/oar-pm-brain';
import { eligiblePmBrainChoices, runPmBrain, type PmBrainInput } from '../../src/effects/operator/pm-brain';
import type { HostTool } from '../../src/effects/operator/host-tools';

const { defaultRuntimes, installedSessionCapabilities } = await loadOarProcessBundle();
const installation: AvailableInstallation = { kind: 'available', via: 'executable', command: '/fixture/native', version: '1.0.0' };
const tools: HostTool[] = [{ name: 'read_board', description: 'fixture', inputSchema: { type: 'object' }, handler: () => 'board' }];
const input = (signal = new AbortController().signal) => ({ harness: 'fixture', cwd: '/fixture', model: 'fixture-model', context: 'owner request',
  attempt_id: '00000000-0000-4000-8000-000000000001', system_prompt: 'fixture system', tools, signal, env: process.env });
function fixture() {
  const world = { open: 0, prompt: 0, closed: 0, disposed: 0, listed: true, placement: 'isolated', model: 'fixture-model', exit: 'exact',
    nativeAsk: false, hostAsk: null as null|'clean'|'private', answerCalls: [] as string[], opts: null as unknown, images:false, imageBytes:[] as string[] };
  const records: RawEvent[] = [];
  const root = { sessionId: 'fixture-session', receivedAt: 0, agentPath: [] };
  let observe: ((e: Event) => void) | null = null;
  const nativeAnswer=Promise.withResolvers<void>();
  const session = {
    id: root.sessionId,
    get placement() { return world.placement; },
    get capabilities(){return {images:world.images};},
    model: () => ({ value: world.model, seq: 1 }),
    status: () => ({ value: { kind: 'idle' }, seq: 1 }),
    events: (fn: (e: Event) => void) => { observe = fn; return () => { observe = null; }; },
    records: () => records,
    answerApproval: async (requestId:string,decision:{kind:string})=>{
      world.answerCalls.push(decision.kind);
      const response={...root,seq:4,kind:'response' as const,requestId,body:{kind:'answered' as const,native:{decision:decision.kind}}};
      records.push(response);observe?.({...root,seq:4,kind:'app_answered',requestId});nativeAnswer.resolve();
      return {kind:'answered' as const,requestId,seq:4,response};
    },
    dispose: async () => {
      world.disposed++;
      records.push({ ...root, seq: 100, kind: 'request', id: 'dispose', direction: 'toRuntime', body: { kind: 'dispose' } });
      if (world.exit === 'exact') records.push({ ...root, seq: 101, kind: 'response', requestId: 'dispose', body: { kind: 'exited', code: 0 } });
      else if (world.exit === 'failed') records.push({ ...root, seq: 101, kind: 'response', requestId: 'dispose', body: { kind: 'exited', code: 0, reason: 'cleanup unverified' } });
      else records.push({ ...root, seq: 101, kind: 'response', requestId: 'dispose', body: { kind: 'accepted' } });
    },
  } as unknown as Session;
  const runtime = {
    id: 'fixture', execution: 'process', installation: async () => installation, sessionCapabilities: () => ({ mcpTransports: ['http'],images:world.images }),
    withPlacement: (placement: string) => { expect(placement).toBe('isolated'); return { session: async (_install: unknown, opts: unknown) => { world.open++; world.opts = opts; return session; } }; },
  } as unknown as Runtime;
  const ports: NonNullable<Parameters<typeof runOarPmBrain>[1]> = {
    registry: { get: id => id === 'fixture' ? runtime : undefined },
    capabilities: installedSessionCapabilities,
    async serve() { return { server: { name: 'fixture', type: 'http', url: 'http://127.0.0.1:1234/mcp', headers: { Authorization: 'fixture-token' } }, listed: () => world.listed, close: async () => { world.closed++; } }; },
    async prompt(_session, context, opts) {
      world.prompt++; expect(context).toBe('owner request'); expect(opts.inputId).toBe(input().attempt_id);
      world.imageBytes=(opts.images??[]).map(image=>sha256Prefixed(readFileSync(image.path)));
      if(world.hostAsk){
        const native={command:world.hostAsk==='private'?'API_KEY=synthetic-test-value':'Read sample.txt',availableDecisions:['accept','acceptForSession','decline']};
        records.push({...root,seq:3,kind:'request',id:'ask',direction:'toApp',body:{kind:'native',type:'item/commandExecution/requestApproval',native}});
        observe?.({...root,seq:3,kind:'app_request',requestId:'ask',type:'item/commandExecution/requestApproval'});
        await Promise.race([nativeAnswer.promise,new Promise<void>(resolve=>{if(opts.signal.aborted)resolve();else opts.signal.addEventListener('abort',()=>resolve(),{once:true});})]);
      }
      if (world.nativeAsk) observe?.({ ...root, seq: 3, kind: 'app_request', requestId: 'ask', type: 'item/commandExecution/requestApproval' });
      return { kind: 'ended', outcome: { kind: 'completed' }, text: 'Fixture reply.', textParts: [] } as unknown as PromptRun;
    },
    open_ms: 200, cleanup_ms: 200,
  };
  return { world, ports, runtime, session, records, root };
}

test('missing packed artifact can recover before evaluation, but a failed evaluation stays cached', () => {
  const repo = join(import.meta.dir, '..', '..');
  const root = mkdtempSync(join(tmpdir(), 'rh-oar-load-fixture-'));
  try {
    cpSync(join(repo, 'src'), join(root, 'src'), { recursive: true });
    cpSync(join(repo, 'package.json'), join(root, 'package.json'));
    symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'junction');
    mkdirSync(join(root, 'dist'));
    const script = `
      import { loadOarProcessBundle } from './src/effects/operator/oar-pm-brain.ts';
      import { copyFileSync, writeFileSync } from 'node:fs';
      const target = './dist/oar-process.js';
      if (process.argv[1] === 'missing') {
        const missing = await loadOarProcessBundle().then(() => false, () => true);
        if (!missing) throw new Error('Missing bundle was accepted');
        copyFileSync(${JSON.stringify(join(repo, 'dist', 'oar-process.js'))}, target);
        const first = loadOarProcessBundle();
        const sdk = await first;
        if (sdk.defaultRuntimes.list().length !== 14 || first !== loadOarProcessBundle()) throw new Error('Real bundle not loaded and cached');
      } else {
        writeFileSync(target, 'throw new Error("fixture evaluation failure");');
        const first = loadOarProcessBundle();
        if (!(await first.then(() => false, () => true))) throw new Error('Evaluation failure was accepted');
        copyFileSync(${JSON.stringify(join(repo, 'dist', 'oar-process.js'))}, target);
        if (first !== loadOarProcessBundle()) throw new Error('Failed evaluation was retried');
      }
    `;
    for (const mode of ['missing', 'evaluation']) {
      const result = Bun.spawnSync([process.execPath, '--no-install', '-e', script, mode], { cwd: root });
      expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('actual pinned OAR registry has dynamic installed adapters; no provider opens', () => {
  const ids = defaultRuntimes.list().map(runtime => runtime.id);
  expect(ids).toContain('claude'); expect(ids).toContain('codex'); expect(ids).toContain('antigravity'); expect(ids).not.toContain('pi');
  expect(ids).toHaveLength(14);
  expect(defaultRuntimes.list().every(runtime=>runtime.execution==='process'&&runtime.brand.icon===null)).toBe(true);
  expect(new Set(ids).size).toBe(ids.length);
  expect(defaultRuntimes.get('unknown-fixture')).toBeUndefined();
});

test('actual adapter invokes only fresh exact isolated session with authenticated tool handshake and exact cleanup', async () => {
  const f = fixture();
  let before = 0;
  const result = await runPmBrain({ ...input(), before_submit: () => { before++; return true; } }, { pi: async () => { throw Error('wrong Brain route'); }, oar: selected => runOarPmBrain(selected, f.ports) });
  expect(before).toBe(1);
  expect(result).toEqual({ outcome: 'completed', cleanup: 'confirmed', reason: 'native_settled', reply: 'Fixture reply.' });
  expect(f.world.opts).toMatchObject({ cwd: '/fixture', model: 'fixture-model', appendSystemPrompt: 'fixture system',
    mcpServers: [{ headers: { Authorization: 'fixture-token' } }] });
  expect(f.world.opts).not.toHaveProperty('resume');
  expect(f.world.opts).not.toHaveProperty('nativePermissions');
  expect(f.world.opts).not.toHaveProperty('approvals');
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


test('explicit host ask uses actual OAR pending fold and native response proof with durable owner CAS',async()=>{
  const {MailboxStore}=await import('../../src/effects/board/mailbox-store');
  const {createPmApprovalRelay}=await import('../../src/effects/board/pm-approval-relay');
  const {randomUUID}=await import('node:crypto');
  const scope={repository_id:'101',pm_id:'pm',repo_key:'root',config_revision:'sha256:'+'a'.repeat(64)};
  for(const mode of ['clean','private','reused'] as const){
    const f=fixture();f.world.hostAsk=mode==='private'?'private':'clean';const store=new MailboxStore(':memory:');
    const request=randomUUID();store.acceptPmInput(scope,request,'fixture',new Date().toISOString());const claim=store.claimPmInput(scope,input().attempt_id)!;
    const relay=createPmApprovalRelay(store);const controller=new AbortController();
    const running=runOarPmBrain({...input(controller.signal),approvals:'host',holdApproval:(offer,live,signal)=>relay.hold(claim,offer,live,signal)},f.ports);
    try{
      for(let i=0;i<100&&!store.listPmApprovals(scope).length;i++)await Bun.sleep(5);
      const pending=store.listPmApprovals(scope)[0]!;
      expect(pending?.state).toBe('pending');expect(f.world.opts).toMatchObject({approvals:'host'});expect(f.world.answerCalls).toEqual([]);
      if(mode==='private'){expect(pending.decisions).toEqual(['reject']);expect(JSON.stringify(pending)).not.toContain('synthetic-test-value');}
      else expect(pending.decisions).toContain('allow_once');
      if(mode==='reused')f.records.push({...f.root,seq:4,kind:'request',id:'ask',direction:'toApp',body:{kind:'native',type:'item/commandExecution/requestApproval',native:{command:'different request',availableDecisions:['accept','decline']}}});
      const result=await relay.decide(scope,{relay_id:pending.relay_id,attempt_id:pending.attempt_id,native_seq:pending.native_seq,action_sha256:pending.action_sha256,decision:mode==='private'?'reject':'allow_once'});
      if(mode==='reused'){expect(result).toBeNull();expect(f.world.answerCalls).toEqual([]);expect(await running).toMatchObject({outcome:'unknown'});}
      else{expect(result).toMatchObject({state:'answered',answer_seq:4});expect(f.world.answerCalls).toEqual([mode==='private'?'reject':'allow_once']);expect(await running).toMatchObject({outcome:'completed',cleanup:'confirmed'});}
    }finally{controller.abort();relay.close();await running;store.close();}
  }
});

test('host ask never opens when the owner relay or native approval option is unavailable',async()=>{
  const f=fixture();
  expect(await runOarPmBrain({...input(),approvals:'host'},f.ports)).toMatchObject({outcome:'not_submitted',reason:'oar_approval_relay_unavailable'});
  f.ports.registry.get=()=>({...f.runtime,sessionCapabilities:()=>({mcpTransports:['http'],refusedSessionOptions:{approvals:'fixture'}})});
  expect(await runOarPmBrain({...input(),approvals:'host',holdApproval:async()=>null},f.ports)).toMatchObject({outcome:'not_submitted',reason:'oar_required_option_refused'});
  expect(f.world.open).toBe(0);expect(f.world.answerCalls).toEqual([]);
});


test('neutral Brain selection preserves configured order, exact approval policy and one adapter per attempt', async () => {
  const choices = [ { harness: 'pi', model: 'invalid' }, { harness: 'pi', model: 'fixture/model', approvals: 'host' as const },
    { harness: 'claude', model: 'fixture-model', approvals: 'host' as const }, { harness: 'codex', model: 'fixture-model' } ];
  expect(eligiblePmBrainChoices(choices, false)).toEqual({ choices: [choices[3]!] });
  expect(eligiblePmBrainChoices(choices, true)).toEqual({ choices: [choices[2]!, choices[3]!] });
  expect(eligiblePmBrainChoices([choices[0]!], true)).toEqual({ choices: [], reason: 'brain_unavailable' });
  expect(eligiblePmBrainChoices([choices[1]!], true)).toEqual({ choices: [], reason: 'native_approval_relay_unavailable' });
  const calls: {route:'pi'|'oar';input:PmBrainInput}[] = [];
  const nope = { outcome: 'unknown' as const, cleanup: 'unknown' as const, reply: '', reason: 'fixture_unknown' };
  const ports = { pi: async (selected: PmBrainInput) => { calls.push({route:'pi',input:selected}); return nope; }, oar: async (selected: PmBrainInput) => { calls.push({route:'oar',input:selected}); return nope; } };
  const holdApproval = async () => null;
  expect(await runPmBrain({ ...input(), ...choices[1]!, holdApproval }, ports)).toMatchObject({ outcome: 'not_submitted', reason: 'native_approval_relay_unavailable' });
  expect(await runPmBrain({ ...input(), ...choices[2]! }, ports)).toMatchObject({ outcome: 'not_submitted', reason: 'native_approval_relay_unavailable' });
  expect(calls).toEqual([]);
  const exact={ ...input(), ...choices[2]!, holdApproval, before_submit: () => true };
  expect(await runPmBrain(exact, ports)).toEqual(nope);
  expect(calls).toEqual([{route:'oar',input:exact}]);
  expect(calls[0]!.input.holdApproval).toBe(holdApproval);
  expect(calls[0]!.input.before_submit).toBe(exact.before_submit);
  const pi={ ...input(), harness:'pi', model:'fixture/model' };
  expect(await runPmBrain(pi, ports)).toEqual(nope);
  expect(calls).toEqual([{route:'oar',input:exact},{route:'pi',input:pi}]);
});


test('OAR native input sees the exact selected image snapshot, not later source mutation; unsupported capability never starts a prompt',async()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-oar-attachment-'));
  try{
    const id=randomUUID(),root=join(home,'.repo-harness','mailbox','pm-attachments',id),source=join(home,'selected.png');
    const bytes=pmImageFixture(1100);expect(bytes.length).toBeGreaterThan(3*1024*1024);mkdirSync(root,{recursive:true});writeFileSync(source,bytes);writeFileSync(join(root,'file.png'),readFileSync(source));writeFileSync(source,'later B');
    const descriptor={id,name:'selected.png',bytes:bytes.length,sha256:sha256Prefixed(bytes)};
    const request={...input(),env:{HOME:home},attachments:decodePmAttachments([descriptor])};
    const unsupported=fixture();expect((await runOarPmBrain(request,unsupported.ports)).outcome).toBe('not_submitted');expect(unsupported.world.prompt).toBe(0);
    const available=fixture();available.world.images=true;
    expect((await runOarPmBrain(request,available.ports)).outcome).toBe('completed');expect(available.world.imageBytes).toEqual([descriptor.sha256]);
    writeFileSync(join(root,'file.png'),'changed AA');const changed=fixture();changed.world.images=true;
    expect((await runOarPmBrain(request,changed.ports)).reason).toBe('pm_attachment_unavailable');expect(changed.world.prompt).toBe(0);
  }finally{rmSync(home,{recursive:true,force:true});}
});
