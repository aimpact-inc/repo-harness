import { activateFreshAuditFixture,readOperatorAuditRecords } from '../helpers/read-operator-audit';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { decodePmApprovalReceipt, type PmApprovalOffer, type PmApprovalTarget } from '../../src/core/board/pm-native-approval';
import { decodeProjectPmSettingsRequest, projectPmConfigRevision, decodeProjectPmConfiguration } from '../../src/core/board/pm-configuration';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { canonicalize } from '../../src/core/evidence/canonical-json';
import { MailboxStore, type PmInputScope } from '../../src/effects/board/mailbox-store';
import { createPmApprovalRelay } from '../../src/effects/board/pm-approval-relay';
import { createPmSupervisorClient } from '../../src/effects/operator/pm-supervisor-client';
import { startOperatorServer } from '../../src/effects/operator/server';
import { OPERATOR_WRITE_TOKEN_HEADER } from '../../src/effects/operator/write-channel';
import { runOperatorWrite } from '../../src/effects/operator/write-run';
import { operatorAuditPath } from '../../src/effects/operator/write-audit';
import { existsSync } from 'node:fs';
import type { PmInputSettlement } from '../../src/core/board/pm-input-result';

const scope:PmInputScope={repository_id:'101',pm_id:'pm',repo_key:'root',config_revision:'sha256:'+'a'.repeat(64)};
const offer:PmApprovalOffer={harness:'codex',model:'fixture-model',native_session_sha256:'sha256:'+'b'.repeat(64),native_request_sha256:'sha256:'+'c'.repeat(64),native_seq:10,action_sha256:sha256Prefixed('Read sample.txt'),title:'Read example fixture',details:'Read sample.txt',decisions:['allow_once','reject']};
const completed:PmInputSettlement={state:'completed',reply:'Done',cleanup:'confirmed',effects:{kind:'none'},distillation:{kind:'no_change'}};
function fixture(){const store=new MailboxStore(':memory:');const input=randomUUID();store.acceptPmInput(scope,input,canonicalize({text:'owner input',quotes:[]}),new Date().toISOString());const claim=store.claimPmInput(scope,randomUUID())!;const relay=createPmApprovalRelay(store,{answerMs:50});return {store,claim,relay};}
const targetOf=(receipt:NonNullable<ReturnType<MailboxStore['openPmApproval']>>,decision:PmApprovalTarget['decision']='allow_once'):PmApprovalTarget=>({relay_id:receipt.relay_id,attempt_id:receipt.attempt_id,native_seq:receipt.native_seq,action_sha256:receipt.action_sha256,decision});

test('host approvals are explicit per Brain; omission keeps exact default config and duplicates cannot silently fall back',()=>{
  const v={repository:'example/project',repository_database_id:101,pm_id:'pm',bot_id:null,brains:[{harness:'codex',model:'fixture'}]};
  const normal=decodeProjectPmConfiguration(v)!;expect(normal.brains[0]).toEqual(v.brains[0]);
  const host=decodeProjectPmConfiguration({...v,brains:[{...v.brains[0],approvals:'host'}]})!;expect(host.brains[0]?.approvals).toBe('host');
  expect(projectPmConfigRevision(host)).not.toBe(projectPmConfigRevision(normal));
  expect(decodeProjectPmSettingsRequest({expected_revision:scope.config_revision,brains:[{...v.brains[0],approvals:'decline'}]})).toBeNull();
  expect(decodeProjectPmConfiguration({...v,brains:[v.brains[0],{...v.brains[0],approvals:'host'}]})).toBeNull();
});

test('exact durable CAS precedes the sole live native callback; no automatic grant, mismatch or replay',async()=>{
  const f=fixture();let answers=0;
  try{
    const waiting=f.relay.hold(f.claim,offer,{pending:()=>true,answer:async(decision)=>{
      answers++;expect(decision).toBe('allow_once');expect(f.store.listPmApprovals(scope)[0]?.state).toBe('deciding');return 11;
    }},new AbortController().signal);
    const pending=f.store.listPmApprovals(scope)[0]!;expect(pending.state).toBe('pending');
    expect(decodePmApprovalReceipt({...pending,details:'different display'})).toBeNull();expect(answers).toBe(0);
    const exact=targetOf(pending);
    expect(await f.relay.decide(scope,{...exact,native_seq:11})).toBeNull();
    expect(await f.relay.decide(scope,{...exact,attempt_id:randomUUID()})).toBeNull();
    expect(await f.relay.decide(scope,{...exact,action_sha256:'sha256:'+'e'.repeat(64)})).toBeNull();
    expect(await f.relay.decide({...scope,config_revision:'sha256:'+'e'.repeat(64)},exact)).toBeNull();
    expect(f.store.openPmApproval(f.claim,randomUUID(),offer)).toBeNull();
    const answer=await f.relay.decide(scope,exact);
    expect(answer).toMatchObject({state:'answered',decision:'allow_once',answer_seq:11});expect(await waiting).toEqual(answer);
    expect(await f.relay.decide(scope,exact)).toEqual(answer);expect(await f.relay.decide(scope,{...exact,decision:'reject'})).toBeNull();
    expect(answers).toBe(1);expect(decodePmApprovalReceipt(answer)).not.toBeNull();
    expect(JSON.stringify(answer)).not.toContain('native_session_sha256');
    expect(f.store.settlePmInput(f.claim,f.claim.request_id,f.claim.attempt_id!,{state:'deferred',reason:'fake_not_submitted',cleanup:'confirmed',retry_at:new Date().toISOString()})).toBe(false);
    expect(f.store.settlePmInput(f.claim,f.claim.request_id,f.claim.attempt_id!,completed)).toBe(true);
  }finally{f.relay.close();f.store.close();}
});

test('changed live pending binding, owner stop, unknown response and restart never replay an approval',async()=>{
  for(const mode of ['changed','stop','unknown','restart'] as const){
    const f=fixture();const stop=new AbortController();let active=true,answers=0;
    try{
      const wait=f.relay.hold(f.claim,offer,{pending:()=>active,answer:async()=>{answers++;return null;}},stop.signal);
      const pending=f.store.listPmApprovals(scope)[0]!, exact=targetOf(pending);
      if(mode==='changed')active=false;
      if(mode==='stop'){
        expect(f.store.requestPmStop(scope,{target_request_id:f.claim.request_id,expected_seq:f.claim.seq,expected_config_revision:f.claim.config_revision,expected_attempt_id:f.claim.attempt_id})?.state).toBe('running');stop.abort();
      }
      if(mode==='restart'){f.relay.close();f.store.recoverPmInputs();}
      const result=await f.relay.decide(scope,exact);
      if(mode==='unknown'){
        expect(result).toMatchObject({state:'unknown',decision:'allow_once',answer_seq:null});expect(answers).toBe(1);
        expect(await f.relay.decide(scope,exact)).toEqual(result);expect(answers).toBe(1);
        expect(f.store.settlePmInput(f.claim,f.claim.request_id,f.claim.attempt_id!,completed)).toBe(false);
      }else{expect(result).toBeNull();expect(answers).toBe(0);expect(f.store.readPmApproval(scope,pending.relay_id)?.state).toBe('expired');}
      expect((await wait)?.state).toBe(mode==='unknown'?'unknown':'expired');
    }finally{f.relay.close();f.store.close();}
  }
  const f=fixture();try{const pending=f.store.openPmApproval(f.claim,randomUUID(),offer)!;expect(f.store.decidePmApproval(scope,targetOf(pending))?.state).toBe('deciding');f.store.recoverPmInputs();expect(f.store.readPmApproval(scope,pending.relay_id)).toMatchObject({state:'unknown',decision:'allow_once',answer_seq:null});}finally{f.relay.close();f.store.close();}
});

test('actual native HTTP owner channel: read-only status, token/origin denial, exact audited decision and lost-response readback',async()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-pm-approval-http-'));const env={HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:join(home,'rh')};activateFreshAuditFixture(env);
  const f=fixture();let answers=0,decisions=0;
  const waiting=f.relay.hold(f.claim,offer,{pending:()=>true,answer:async()=>{answers++;return 11;}},new AbortController().signal);
  const pending=f.store.listPmApprovals(scope)[0]!,target=targetOf(pending);
  const queue=createPmSupervisorClient({env,cliArgv:[],async request(request){
    expect(request.registration_id).toBe('repo_abc');
    if(request.op==='pm_approval_read')return{ok:true,result:request.relay_id===undefined?f.store.listPmApprovals(scope):f.store.readPmApproval(scope,String(request.relay_id))};
    if(request.op==='pm_approval_decide'){decisions++;await f.relay.decide(scope,target);return{ok:false,error:'mailbox_client_timeout'};}
    return{ok:false,error:'mail_request_invalid'};
  }});
  const server=await startOperatorServer({port:0,env,pm_queue:queue});
  try{
    const path=server.url+'/api/v1/repositories/repo_abc/pm-chat';
    const post=(suffix:string,body:unknown,token=true,origin?:string)=>fetch(path+suffix,{method:'POST',headers:{'Content-Type':'application/json',...(token?{[OPERATOR_WRITE_TOKEN_HEADER]:server.write_token}:{}),...(origin?{Origin:origin}:{})},body:JSON.stringify(body)});
    expect((await post('/approvals',{},false)).status).toBe(403);expect((await post('/approvals',{},true,server.url)).status).toBe(403);
    expect(await (await post('/approvals',{})).json()).toEqual([pending]);expect(readOperatorAuditRecords(operatorAuditPath(env))).toEqual([]);
    const op=randomUUID(),body={request_id:op,...target};
    expect((await post('/approval',body,false)).status).toBe(403);expect((await post('/approval',body,true,server.url)).status).toBe(403);expect(answers).toBe(0);
    expect((await post('/approval',body)).status).toBe(409);expect(answers).toBe(1);expect(decisions).toBe(1);
    const reconciled=await post('/approval',body);expect(reconciled.status).toBe(202);
    expect(await reconciled.json()).toMatchObject({relay_id:target.relay_id,state:'answered',decision:'allow_once',answer_seq:11});
    expect(answers).toBe(1);expect(decisions).toBe(1);expect(existsSync(operatorAuditPath(env))).toBe(true);
    expect((await waiting)?.state).toBe('answered');
    expect((await runOperatorWrite(op,queue.approvalOperation('repo_abc',{...target,decision:'reject'}),env)).status).toBe(409);expect(answers).toBe(1);
  }finally{await server.close();f.relay.close();f.store.close();rmSync(home,{recursive:true,force:true});}
});
