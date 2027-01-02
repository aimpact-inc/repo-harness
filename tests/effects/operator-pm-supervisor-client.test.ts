import { activateFreshAuditFixture,readOperatorAuditRecords } from '../helpers/read-operator-audit';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '../../src/core/evidence/canonical-json';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { PM_UNKNOWN_DISPOSITION, type PmUnknownDispositionTarget, type PmStopTarget, decodePmInputReceipt, decodePmStopTarget, decodePmThreadView } from '../../src/core/board/pm-input-result';
import { MailboxStore, type PmInputScope } from '../../src/effects/board/mailbox-store';
import { createPmSupervisorClient } from '../../src/effects/operator/pm-supervisor-client';
import { pmChatWriteRoutes } from '../../src/effects/operator/pm-chat-route';
import { runOperatorWrite } from '../../src/effects/operator/write-run';

test('the queue-backed actual PM route binds exact request ID/payload, reads lost receipt without starting legacy host or re-sending', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-pm-client-'));
  const env = { HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, 'rh') };
  activateFreshAuditFixture(env);
  const store = new MailboxStore(':memory:');
  try {
    const scope: PmInputScope = { repository_id: '101', pm_id: 'pm', repo_key: 'clone', config_revision: 'sha256:' + 'a'.repeat(64) };
    const calls: Record<string, unknown>[] = [];
    const client = createPmSupervisorClient({
      env, cliArgv: [],
      async request(request) {
        calls.push({ ...request });
        if (request.registration_id !== 'repo_abc') return { ok: false, error: 'pm_project_unverified' };
        if (request.op === 'pm_input_accept') {
          store.acceptPmInput(scope, request.request_id as string, canonicalize({ text: request.text as string, quotes: request.quotes as string[], ...(request.images ? { images: request.images as string[] } : {}) }), '2027-01-01T00:00:00Z');
          return { ok: false, error: 'mailbox_client_timeout' }; // actual store committed; transport lost the receipt
        }
        if (request.op === 'pm_input_status') return { ok: true, result: store.readPmInput(scope, request.request_id as string, request.expected_payload_sha256 as string | undefined) };
        if (request.op === 'pm_thread_view') return { ok: true, result: store.readPmThread(scope, request.before_seq as number | null, request.registration_id as string) };
        return { ok: false, error: 'mail_request_invalid' };
      },
    });
    const routes = pmChatWriteRoutes({
      queue: client,
      get store(): never { throw new Error('old direct board path must not run'); },
    });
    const route = routes.find(each => each.id === 'pm_chat_messages')!;
    const message = { text: 'owner request', quotes: [] };
    const operation = route.decode(message, ['repo_abc']);
    const id = randomUUID();
    const first = await runOperatorWrite(id, operation, env);
    expect(first.status).toBe(409);
    expect((await runOperatorWrite(id, route.decode({ text: 'different', quotes: [] }, ['repo_abc']), env)).status).toBe(409);
    expect(calls.map(x => x.op)).toEqual(['pm_input_accept']);
    const resolved = await runOperatorWrite(id, operation, env);
    expect(resolved).toMatchObject({ status: 202, body: { turn_id: id } });
    expect(await runOperatorWrite(id, operation, env)).toEqual(resolved);
    expect(calls.map(x => x.op)).toEqual(['pm_input_accept', 'pm_input_status']);
    expect(calls[1]!.expected_payload_sha256).toBe(sha256Prefixed(canonicalize(message)));
    const view = await client.thread('repo_abc', null);
    expect(view).toMatchObject({ repository_id: '101', pm_id: 'pm', thread_id: 'main', entries: [{ prompt: 'owner request', receipt: { request_id: id, state: 'queued' } }], first_unresolved: { request_id: id } });
    expect(await client.status('repo_abc', id, sha256Prefixed('different'))).toBeNull();
    const receipt = view.entries[0]!.receipt;
    expect(decodePmInputReceipt({ ...receipt, request_id: 'invalid' })).toBeNull();
    expect(decodePmInputReceipt({ ...receipt, state: 'completed' })).toBeNull();
    expect(decodePmThreadView({ ...view, entries: [{ ...view.entries[0]!, receipt: { ...receipt, repository_id: '202' } }] })).toBeNull();
    expect(JSON.stringify(view)).not.toContain('payload_sha256');
    const image = { text: 'Inspect\n@"/tmp/screen shot.png"', quotes: [], images: ['/tmp/screen shot.png'] };
    const imageId = randomUUID();
    const attached = route.decode(image, ['repo_abc']);
    expect((await runOperatorWrite(imageId, attached, env)).status).toBe(409);
    expect(calls.at(-1)?.images).toEqual(image.images);
    expect((await runOperatorWrite(imageId, attached, env)).status).toBe(202);
    expect(calls.at(-1)?.expected_payload_sha256).toBe(sha256Prefixed(canonicalize(image)));
    expect(() => route.decode({ ...image, images: ['/tmp/not-selected.png'] }, ['repo_abc'])).toThrow();
  } finally { store.close(); rmSync(home, { recursive: true, force: true }); }
});

test('the actual operator native read route requires token and never audits/starts a turn', async () => {
  const { startOperatorServer } = await import('../../src/effects/operator/server');
  const { OPERATOR_WRITE_TOKEN_HEADER } = await import('../../src/effects/operator/write-channel');
  const { operatorAuditPath } = await import('../../src/effects/operator/write-audit');
  const { existsSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'rh-pm-native-read-'));
  const env = { HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, 'rh') };
  activateFreshAuditFixture(env);
  const store = new MailboxStore(':memory:');
  const scope: PmInputScope = { repository_id: '101', pm_id: 'pm', repo_key: 'clone', config_revision: 'sha256:' + 'a'.repeat(64) };
  const id = randomUUID();
  store.acceptPmInput(scope, id, canonicalize({ text: 'owner request', quotes: [] }), '2027-01-01T00:00:00Z');
  const requests: string[] = [];
  let foreignReceipt=false;
  const queue = createPmSupervisorClient({ env, cliArgv: [],
    async request(request) {
      requests.push(String(request.op));
      if (request.registration_id !== 'repo_abc') return { ok: false, error: 'mail_request_invalid' };
      if (request.op === 'pm_thread_view') {
        const thread=store.readPmThread(scope,request.before_seq as number|null,request.registration_id as string);
        const pending=request.pending_status as {request_id:string;expected_payload_sha256:string}|undefined;
        const receipt=pending?store.readPmInput(scope,pending.request_id,pending.expected_payload_sha256):null;
        return {ok:true,result:request.include_approvals===true?{thread,approvals:store.listPmApprovals(scope),...(pending?{pending_receipt:receipt&&foreignReceipt?{...receipt,repository_id:'202'}:receipt}:{})}:thread};
      }
      if (request.op === 'pm_input_stop') { const target = decodePmStopTarget({ target_request_id: request.target_request_id, expected_seq: request.expected_seq, expected_config_revision: request.expected_config_revision, expected_attempt_id: request.expected_attempt_id })!; return { ok: true, result: store.requestPmStop(scope, target) }; }
      if (request.op === 'pm_input_status') return { ok: true, result: store.readPmInput(scope, request.request_id as string, request.expected_payload_sha256 as string) };
      return { ok: false, error: 'mail_request_invalid' };
    },
  });
  const server = await startOperatorServer({ port: 0, env, pm_queue: queue });
  try {
    const url = server.url + '/api/v1/repositories/repo_abc/pm-chat/read';
    const post = (headers: Record<string, string>) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
    expect((await fetch(url)).status).toBe(405);
    expect((await post({})).status).toBe(403);
    expect((await post({ [OPERATOR_WRITE_TOKEN_HEADER]: server.write_token, Origin: 'http://invalid.example' })).status).toBe(403);
    expect(requests).toEqual([]);
    store.registerAssignment({repository_id:scope.repository_id,thread_id:'orchestrator',role:'orchestrator',assignment_id:randomUUID(),
      session_id:randomUUID(),host:null,native_session_id:null,hc_address:null,created_at:'2027-01-01T00:00:00Z'},randomUUID());
    const response = await post({ [OPERATOR_WRITE_TOKEN_HEADER]: server.write_token });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ thread_id: 'main', registered_workers:null, mailbox_route:{state:'legacy_reconciliation_pending',legacy_active:1,legacy_queued:0,legacy_acknowledged:0,legacy_slots:0,legacy_wakes:0,legacy_relaunches:0}, entries: [{ receipt: { request_id: id }, prompt: 'owner request' }] });
    expect(requests).toEqual(['pm_thread_view']);
    const joined=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',[OPERATOR_WRITE_TOKEN_HEADER]:server.write_token},body:JSON.stringify({include_approvals:true})});
    expect(joined.status).toBe(200);
    expect(await joined.json()).toMatchObject({thread:{thread_id:'main',entries:[{receipt:{request_id:id}}]},approvals:[]});
    expect(requests).toEqual(['pm_thread_view','pm_thread_view']);

    const readPending=(text:string,extra:Record<string,unknown>={})=>fetch(url,{method:'POST',
      headers:{'Content-Type':'application/json',[OPERATOR_WRITE_TOKEN_HEADER]:server.write_token},
      body:JSON.stringify({include_approvals:true,pending:{request_id:id,text,quotes:[]},...extra})});
    expect(await (await readPending('owner request')).json()).toMatchObject({thread:{thread_id:'main'},approvals:[],pending_receipt:{request_id:id,state:'queued'}});
    expect(await (await readPending('wrong input')).json()).toMatchObject({thread:{thread_id:'main'},pending_receipt:null});
    expect((await readPending('owner request',{include_approvals:false})).status).toBe(400);
    expect(requests).toEqual(['pm_thread_view','pm_thread_view','pm_thread_view','pm_thread_view']);
    foreignReceipt=true;
    expect((await readPending('owner request')).status).toBe(503);
    foreignReceipt=false;

    const statusUrl = server.url + '/api/v1/repositories/repo_abc/pm-chat/status';
    const status = (text: string, token = true) => fetch(statusUrl, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { [OPERATOR_WRITE_TOKEN_HEADER]: server.write_token } : {}) },
      body: JSON.stringify({ request_id: id, text, quotes: [] }),
    });
    expect((await status('owner request', false)).status).toBe(403);
    expect(await (await status('wrong input for same UUID')).json()).toBeNull();
    const matching = await status('owner request');
    expect(matching.status).toBe(200);
    expect(await matching.json()).toMatchObject({ request_id: id, state: 'queued' });
    expect(requests).toEqual(['pm_thread_view','pm_thread_view','pm_thread_view','pm_thread_view','pm_thread_view','pm_input_status','pm_input_status']);
    expect(readOperatorAuditRecords(operatorAuditPath(env))).toEqual([]);
    const queued = store.readPmInput(scope, id)!;
    const stopUrl = server.url + '/api/v1/repositories/repo_abc/pm-chat/abort';
    const target = { request_id: randomUUID(), target_request_id: id, expected_seq: queued.seq,
      expected_config_revision: queued.config_revision, expected_attempt_id: null };
    const stop = (token: boolean, origin?: string) => fetch(stopUrl, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { [OPERATOR_WRITE_TOKEN_HEADER]: server.write_token } : {}), ...(origin === undefined ? {} : { Origin: origin }) }, body: JSON.stringify(target) });
    expect((await stop(false)).status).toBe(403);
    expect((await stop(true, 'http://invalid.example')).status).toBe(403);
    const accepted = await stop(true);
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toMatchObject({ request_id: id, state: 'cancelled', stop_requested_at: expect.any(String), settlement: { cleanup: 'confirmed' } });
    expect(existsSync(operatorAuditPath(env))).toBe(true);
  } finally { await server.close(); store.close(); rmSync(home, { recursive: true, force: true }); }
});

test('the CLI uses the actual registered checkout and same audit/queue contract', async () => {
  const { performOperatorPm } = await import('../../src/cli/commands/operator-actions');
  const { gitExecFileSync } = await import('../../src/effects/git/runner');
  const { registerRepoHarnessRepo, setRepoHarnessAccessMode, repoHarnessRepoIdFor, canonicalRepoPath } = await import('../../src/effects/repo-registry');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'rh-pm-cli-'));
  const env = { HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, 'rh'), PATH: process.env.PATH };
  activateFreshAuditFixture(env);
  const project = join(home, 'project');
  mkdirSync(project);
  gitExecFileSync(['init', '-q', project], { env });
  mkdirSync(join(project, '.ai', 'harness'), { recursive: true });
  writeFileSync(join(project, '.ai', 'harness', 'policy.json'), '{"version":1}');
  const store = new MailboxStore(':memory:');
  try {
    expect(registerRepoHarnessRepo(project, 'manual', { env }).registered).toBe(true);
    expect(setRepoHarnessAccessMode(project, 'read_write', { env }).registered).toBe(true);
    const registration = repoHarnessRepoIdFor(canonicalRepoPath(project));
    const scope: PmInputScope = { repository_id: '101', pm_id: 'pm', repo_key: 'clone', config_revision: 'sha256:' + 'a'.repeat(64) };
    let accepted = 0;
    const client = createPmSupervisorClient({ env, cliArgv: [],
      async request(request) {
        expect(request.registration_id).toBe(registration);
        if (request.op === 'pm_input_accept') {
          accepted++;
          return { ok: true, result: store.acceptPmInput(scope, request.request_id as string,
            canonicalize({ text: request.text as string, quotes: request.quotes as string[], ...(request.images ? { images: request.images as string[] } : {}) }), '2027-01-01T00:00:00Z') };
        }
        if (request.op === 'pm_input_stop') { const target = decodePmStopTarget({ target_request_id: request.target_request_id, expected_seq: request.expected_seq, expected_config_revision: request.expected_config_revision, expected_attempt_id: request.expected_attempt_id })!; return { ok: true, result: store.requestPmStop(scope, target) }; }
        if (request.op === 'pm_input_status') return { ok: true, result: store.readPmInput(scope, request.request_id as string) };
        if (request.op === 'pm_thread_view') return { ok: true, result: store.readPmThread(scope, request.before_seq as number | null, request.registration_id as string) };
        return { ok: false, error: 'mail_request_invalid' };
      },
    });
    const { startOperatorServer } = await import('../../src/effects/operator/server');
    const operator = await startOperatorServer({ port: 0, env, pm_queue: client });
    try {
      const old = await fetch(operator.url + '/api/v1/repositories/' + registration + '/pm-chat');
      expect(old.status).toBe(404);
      expect(await old.json()).toMatchObject({ error: { code: 'not_found' } });
      expect(accepted).toBe(0);
    } finally { await operator.close(); }
    const ports = { env, cwd: project, client };
    const requestId = randomUUID();
    const command = { action: 'send', text: 'CLI owner input', quotes: [], requestId } as const;
    const first = await performOperatorPm(command, ports);
    expect(first).toMatchObject({ status: 202, body: { turn_id: requestId } });
    expect(await performOperatorPm(command, ports)).toEqual(first);
    expect((await performOperatorPm({ ...command, text: 'not the same input' }, ports)).status).toBe(409);
    expect(accepted).toBe(1);
    expect(await performOperatorPm({ action: 'status', requestId }, ports)).toMatchObject({ body: { request_id: requestId, state: 'queued' } });
    expect(await performOperatorPm({ action: 'history', beforeSeq: null }, ports)).toMatchObject({ body: { entries: [{ prompt: 'CLI owner input', receipt: { request_id: requestId } }] } });
    const receipt = store.readPmInput(scope, requestId)!;
    const stop = { action: 'stop', operationId: randomUUID(), target: { target_request_id: requestId, expected_seq: receipt.seq,
      expected_config_revision: receipt.config_revision, expected_attempt_id: null } } as const;
    const stopped = await performOperatorPm(stop, ports);
    expect(stopped).toMatchObject({ status: 202, body: { state: 'cancelled', request_id: requestId, stop_requested_at: expect.any(String) } });
    expect(await performOperatorPm(stop, ports)).toEqual(stopped);
  } finally { store.close(); rmSync(home, { recursive: true, force: true }); }
});

test('exact owner stop uses a separate audited UUID and read-only receipt reconciliation without re-signalling', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-pm-stop-'));
  const env = { HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: join(home, 'rh') };
  activateFreshAuditFixture(env);
  const store = new MailboxStore(':memory:');
  const scope: PmInputScope = { repository_id: '101', pm_id: 'pm', repo_key: 'clone', config_revision: 'sha256:' + 'a'.repeat(64) };
  const input = randomUUID(), operation = randomUUID();
  store.acceptPmInput(scope, input, canonicalize({text:'owner request',quotes:[]}), '2027-01-01T00:00:00Z');
  const claim = store.claimPmInput(scope, randomUUID())!;
  const target = { target_request_id: input, expected_seq: claim.seq, expected_config_revision: claim.config_revision, expected_attempt_id: claim.attempt_id };
  const calls: string[] = [];
  const client = createPmSupervisorClient({ env, cliArgv: [], async request(request) {
    calls.push(String(request.op));
    if (request.op === 'pm_input_stop') {
      expect(request).toEqual({ op: 'pm_input_stop', registration_id: 'repo_abc', ...target });
      expect(store.requestPmStop(scope, target)?.state).toBe('running');
      return { ok: false, error: 'mailbox_client_timeout' };
    }
    if (request.op === 'pm_input_status') return { ok: true, result: store.readPmInput(scope, String(request.request_id)) };
    return { ok: false, error: 'mail_request_invalid' };
  }});
  try {
    const route = pmChatWriteRoutes({ queue: client, get store(): never { throw new Error('legacy store must not run'); } }).find(each => each.id === 'pm_chat_abort')!;
    expect(() => route.decode({}, ['repo_abc'])).toThrow();
    expect((await runOperatorWrite(operation, route.decode(target, ['repo_abc']), env)).status).toBe(409);
    expect((await runOperatorWrite(operation, route.decode({ ...target, expected_seq: target.expected_seq + 1 }, ['repo_abc']), env)).status).toBe(409);
    const result = await runOperatorWrite(operation, route.decode(target, ['repo_abc']), env);
    expect(result).toMatchObject({ status: 202, body: { request_id: input, state: 'running', settlement: null, stop_requested_at: expect.any(String) } });
    expect(await runOperatorWrite(operation, route.decode(target, ['repo_abc']), env)).toEqual(result);
    expect(calls).toEqual(['pm_input_stop','pm_input_status']);
  } finally { store.close(); rmSync(home, { recursive: true, force: true }); }
});

test('with no durable PM service, the operator never opens a resident fallback or serves the old GET', async () => {
  const {startOperatorServer} = await import('../../src/effects/operator/server');
  const {existsSync} = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(),'rh-pm-no-resident-'));
  const env = {HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:home};
  activateFreshAuditFixture(env);
  const server=await startOperatorServer({port:0,env});
  try {
    const base=server.url+'/api/v1/repositories/repo_abc/pm-chat';
    const post=(suffix:string,body:Record<string,unknown>)=>fetch(base+suffix,{method:'POST',headers:{
      'content-type':'application/json','x-repo-harness-write-token':server.write_token,
    },body:JSON.stringify(body)});
    expect((await fetch(base)).status).toBe(404);
    const message=await post('/messages',{request_id:randomUUID(),text:'Read project',quotes:[]});
    expect(message.status).toBe(503);
    expect(await message.json()).toMatchObject({error:{code:'pm_thread_unavailable'}});
    expect((await post('/abort',{request_id:randomUUID()})).status).toBe(400);
    const stop=await post('/abort',{request_id:randomUUID(),target_request_id:randomUUID(),expected_seq:1,expected_config_revision:'sha256:'+'a'.repeat(64),expected_attempt_id:null});
    expect(stop.status).toBe(503);
    expect(await stop.json()).toMatchObject({error:{code:'pm_thread_unavailable'}});
    expect((await post('/read',{})).status).toBe(503);
    expect(existsSync(join(home,'operator','pm-chat'))).toBe(false);
  }finally{await server.close();rmSync(home,{recursive:true,force:true});}
});


test('Owner native unknown disposition: token-only preview, audited exact decision, lost response reconciles without a second write',async()=>{
  const {startOperatorServer}=await import('../../src/effects/operator/server');
  const {OPERATOR_WRITE_TOKEN_HEADER}=await import('../../src/effects/operator/write-channel');
  const home=mkdtempSync(join(tmpdir(),'rh-pm-owner-reconcile-'));
  const env={HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:join(home,'rh')};
  activateFreshAuditFixture(env);
  const scope:PmInputScope={repository_id:'101',pm_id:'pm',repo_key:'clone',config_revision:'sha256:'+'a'.repeat(64)};
  const store=new MailboxStore(':memory:'), id=randomUUID(), next=randomUUID(), attempt=randomUUID(), at='2025-01-01T00:00:00Z', github='example/repo';
  store.acceptPmInput(scope,id,canonicalize({text:'Owner work',quotes:[]}),at);
  const claimed=store.claimPmInput(scope,attempt,at)!;
  store.settlePmInput(scope,id,attempt,{state:'unknown',reason:'project_effect_unknown',cleanup:'confirmed'},at);
  store.acceptPmInput(scope,next,canonicalize({text:'Next',quotes:[]}),at);
  const target:PmStopTarget={target_request_id:id,expected_seq:claimed.seq,expected_attempt_id:attempt,expected_config_revision:scope.config_revision};
  const calls:string[]=[];
  const queue=createPmSupervisorClient({env,cliArgv:[],async request(req){
    calls.push(String(req.op));
    if(req.registration_id!=='repo_abc')return {ok:false,error:'pm_project_unverified'};
    if(req.op==='pm_unknown_preview')return {ok:true,result:store.previewPmUnknownDisposition(scope,github,req.target as PmStopTarget)};
    if(req.op==='pm_unknown_status')return {ok:true,result:store.readExactPmUnknownDisposition(scope,github,req.operation_id as string,req.target as PmUnknownDispositionTarget)};
    if(req.op==='pm_unknown_dispose'){
      expect(store.disposePmUnknown(scope,github,req.operation_id as string,req.target as PmUnknownDispositionTarget)).not.toBeNull();
      return {ok:false,error:'mailbox_client_timeout'};
    }
    return {ok:false,error:'mail_request_invalid'};
  }});
  const server=await startOperatorServer({port:0,env,pm_queue:queue});
  try{
    const post=(suffix:string,body:unknown,auth=true,origin?:string)=>fetch(server.url+'/api/v1/repositories/repo_abc/pm-chat/'+suffix,{method:'POST',headers:{'content-type':'application/json',...(auth?{[OPERATOR_WRITE_TOKEN_HEADER]:server.write_token}:{}),...(origin?{Origin:origin}:{})},body:JSON.stringify(body)});
    expect((await post('disposition-preview',{target},false)).status).toBe(403);
    expect((await post('disposition-preview',{target},true,'http://invalid.example')).status).toBe(403);
    expect((await post('disposition-preview',{target,extra:true})).status).toBe(400);
    expect(calls).toEqual([]);
    const preview=await (await post('disposition-preview',{target})).json() as {state:string;expected_sha256:string};
    expect(preview).toMatchObject({state:'ready',cleanup_source:'settlement_confirmed'});
    const decision:PmUnknownDispositionTarget={...target,expected_attempt_id:attempt,expected_sha256:preview.expected_sha256,kind:PM_UNKNOWN_DISPOSITION,effects_reconciled:true,evidence:['https://github.com/example/repo/issues/1'],recommendation:'Reviewed available evidence; abandon original attempt.'};
    const operation_id=randomUUID(),body={request_id:operation_id,...decision};
    expect((await post('disposition',{...body,effects_reconciled:false})).status).toBe(400);
    expect((await post('disposition',body,true,'http://invalid.example')).status).toBe(403);
    expect((await post('disposition',body,false)).status).toBe(403);
    expect((await post('disposition-status',{target:decision,operation_id})).status).toBe(200);
    expect(store.claimPmInput(scope,randomUUID())).toBeNull();
    expect((await post('disposition',body)).status).toBe(409);
    expect(await (await post('disposition-status',{target:decision,operation_id})).json()).toMatchObject({state:'unknown',disposition:{operation_id}});
    expect(await (await post('disposition-status',{target:{...decision,recommendation:'Wrong'},operation_id})).json()).toBeNull();
    expect((await post('disposition',{...body,recommendation:'Wrong'})).status).toBe(409);
    const result=await post('disposition',body);
    expect(result.status).toBe(202);
    expect(await result.json()).toMatchObject({state:'unknown',settlement:{state:'unknown'},disposition:{operation_id}});
    expect(calls.filter(op=>op==='pm_unknown_dispose')).toHaveLength(1);
    expect(store.claimPmInput(scope,randomUUID())?.request_id).toBe(next);
  }finally{await server.close();store.close();rmSync(home,{recursive:true,force:true});}
});
