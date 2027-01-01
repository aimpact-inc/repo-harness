import { runBoardMerge,runPmBoardMerge } from '../../src/effects/board/acceptance-gate/merge';
import { runReview,withReviewLock } from '../../src/effects/board/acceptance-gate/review';
import type { BoardV1, BoardHostPortsV1 } from '../../src/core/board/board-contract';
import { expect,test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MailboxStore,type PmInputScope } from '../../src/effects/board/mailbox-store';
import { runOperatorWrite } from '../../src/effects/operator/write-run';
import { pmToolTarget } from '../../src/effects/operator/pm-tool-audit';
import { verifyPmContinuation } from '../../src/effects/operator/pm-continuation';
import type { PmWorkInput, PmDispatchClaimProof } from '../../src/core/board/mailbox';

test('exact current same-PM dispatch audit and claim bind one continuation; retired evidence survives',async()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-pm-continuation-'));
  const env={...process.env,REPO_HARNESS_HOME:home};
  const store=new MailboxStore(':memory:');
  const scope:PmInputScope={repository_id:'101',repo_key:'fixture',pm_id:'pm',config_revision:'sha256:'+'a'.repeat(64)};
  const github='example/pm',registrationId='fixture',at='2026-01-01T00:00:00.000Z';
  const claim='https://github.com/example/pm/issues/7#issuecomment-1';
  const work:PmWorkInput={source:'work',parent:5,issue:7,pr:12,head_sha:'a'.repeat(40),fact:'checks_green',
    evidence:{completed_at:at,contexts_sha256:'sha256:'+'b'.repeat(64)}};
  try{
    const prior=store.acceptPmInput(scope,randomUUID(),JSON.stringify({text:'Implement the approved issue',quotes:[]}),at)!;
    const dispatched=store.claimPmInput(scope,randomUUID())!;
    await runOperatorWrite(randomUUID(),{operation:'pm_dispatch_issue',target:pmToolTarget(registrationId,dispatched.attempt_id!),input:{number:7},
      execute:async()=>({status:200,body:{effect:'resolved',references:[claim]}})},env);
    expect(store.settlePmInput(scope,prior.request_id,dispatched.attempt_id!,{state:'completed',cleanup:'confirmed',reply:'Worker started',
      effects:{kind:'resolved',references:[claim]},distillation:{kind:'no_change'}})).toBe(true);
    expect(store.retirePmConversation('2030-01-01T00:00:00.000Z')).toBeGreaterThanOrEqual(1);
    store.acceptPmInput(scope,randomUUID(),JSON.stringify(work),'2027-01-01T00:00:00.000Z');
    const current=store.claimPmInput(scope,randomUUID())!;
    const world={head:work.head_sha,headRepository:101,body:'Closes #7',claim,branch:'work-7',parent:5,updated:at};
    const options={registrationId,repositoryId:'101',github,work,env,verifyPrior:async(proofs:readonly PmDispatchClaimProof[])=>store.verifiedPmDispatchClaims(scope,current,proofs),
      get:async(argv:readonly string[])=>{
        const path=argv[0]!;
        if(path==='repos/example/pm/pulls/12')return {number:12,state:'open',draft:false,url:'https://github.com/example/pm/pull/12',body:world.body,
          head_sha:world.head,head_ref:'work-7',head_repo_id:world.headRepository,base_repo_id:101};
        if(path==='repos/example/pm/issues/7'&&argv.at(-1)==='{comments}')return {comments:1};
        if(path.startsWith('repos/example/pm/issues/7/comments'))return [{url:world.claim,created_at:at,author_association:'OWNER',
          body:`repo-harness issue claim\nRole: writer\nBranch: ${world.branch}\nCoordinator: https://github.com/example/pm/issues/5#issuecomment-2`}];
        if(path.startsWith('repos/example/pm/issues/comments/'))return {url:world.claim,created_at:at,updated_at:world.updated,
          body:`repo-harness issue claim\nRole: writer\nBranch: ${world.branch}\nCoordinator: https://github.com/example/pm/issues/5#issuecomment-2`};
        if(path==='repos/example/pm/issues/7')return {number:7,state:'open',pull_request:false,url:'https://github.com/example/pm/issues/7',parent_url:`https://api.github.com/repos/example/pm/issues/${world.parent}`};
        return null;
      }};
    const check=()=>verifyPmContinuation(options,new AbortController().signal);
    expect(await check()).toEqual({pr:12,parent:5,head_sha:work.head_sha,claim_urls:[claim]});
    expect(await verifyPmContinuation({...options,registrationId:'foreign'},new AbortController().signal)).toBeNull();
    world.head='b'.repeat(40);expect(await check()).toBeNull();world.head=work.head_sha;
    world.headRepository=999;expect(await check()).toBeNull();world.headRepository=101;
    world.body='Closes #7 and closes other/repo#9';expect(await check()).toBeNull();world.body='Closes #7';
    world.claim='https://github.com/example/pm/issues/7#issuecomment-3';expect(await check()).toBeNull();world.claim=claim;
    world.updated='2026-01-02T00:00:00.000Z';expect(await check()).toBeNull();world.updated=at;
    world.branch='foreign-branch';expect(await check()).toBeNull();world.branch='work-7';
    world.parent=9;expect(await check()).toBeNull();world.parent=5;
    expect(await verifyPmContinuation({...options,verifyPrior:async proofs=>store.verifiedPmDispatchClaims({...scope,pm_id:'other'},current,proofs)},new AbortController().signal)).toBeNull();
    expect(store.requestPmStop(scope,{target_request_id:current.request_id,expected_seq:current.seq,expected_attempt_id:current.attempt_id,expected_config_revision:current.config_revision})).not.toBeNull();
    expect(await check()).toBeNull();
  }finally{store.close();rmSync(home,{recursive:true,force:true});}
});

test('actual native merge and review boundary reject a different head before any effect; red CI still refuses',async()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-pm-head-pin-')),env={...process.env,REPO_HARNESS_HOME:home};
  const head='a'.repeat(40),base='b'.repeat(40);
  const pr={number:12,head_sha:head,base_sha:base,head_ref:'work',base_ref:'main',state:'open',is_draft:false,
    closes:[7],refs:[],merge_hold:{status:'none'},tier:'medium',dual_review:false,review_fail:null,
    acceptance:{status:'accepted',via:'record',accepted_at:'2026-01-01T00:00:00.000Z',evidence_url:'https://github.com/example/pm/pull/12#issuecomment-1'},required_check:{status:'failure',contexts:[{name:'CI',status:'failure'}]},
    merge_readiness:{ready:true}};
  const board={repository:'example/pm',default_branch:'main',acceptance_merge:'on',parent:{number:5},merge_hold:{status:'none'},
    plan:{status:'observed',block:{merge_order:[7],holds:[]}},items:[{number:7,state:'open',merge_hold:{status:'none'},pull_requests:[12],blocked_by:[]}],
    pull_requests:[pr]} as unknown as BoardV1;
  const host={} as BoardHostPortsV1;
  const calls:unknown[]=[];
  try{
    const merge=(request:unknown)=>{calls.push(request);return {exit_code:0,document:{ok:true}} as never;};
    await expect(runBoardMerge({repo_root:home,parent:5,host,board,repository_id:101,pr:12,expected_head_sha:base,dry_run:false,merge})).rejects.toThrow('exact requested PR head changed');
    expect(calls).toEqual([]);
    const red=await runBoardMerge({repo_root:home,parent:5,host,board,repository_id:101,pr:12,expected_head_sha:head,dry_run:false,merge});
    expect(red).toMatchObject({exit_code:4,decisions:[{pr:12,eligible:false,reason:'required_check'}]});
    expect(calls).toEqual([]);
    const green={...board,pull_requests:[{...pr,required_check:{status:'success',contexts:[]}}]} as unknown as BoardV1;
    expect((await runBoardMerge({repo_root:home,parent:5,host,board:green,repository_id:101,pr:12,expected_head_sha:head,dry_run:false,merge})).exit_code).toBe(0);
    expect(calls).toMatchObject([{pr_number:12,expected_head_sha:head,expected_base_sha:base,provider_repository_id:'101'}]);

    // An explicitly verified logical PM choice replaces only the old
    // independent-acceptance requirement, never publication readiness.
    calls.length=0;
    const pending={...green,pull_requests:[{...green.pull_requests[0],acceptance:{status:'not_accepted'}}]} as BoardV1;
    const ordinary=await runBoardMerge({repo_root:home,parent:5,host,board:pending,repository_id:101,pr:12,expected_head_sha:head,dry_run:false,merge});
    expect(ordinary.decisions[0]).toMatchObject({eligible:false,reason:'not_accepted'});
    const pmInput={repo_root:home,parent:5,host,repository:'example/pm',repository_id:101,decision:{pr:12,head_sha:head},board:pending,
      verify:async()=>true,publication:async(request:unknown)=>merge(request)};
    expect((await runPmBoardMerge(pmInput)).exit_code).toBe(0);
    expect(calls).toMatchObject([{pr_number:12,expected_head_sha:head,expected_base_sha:base,provider_repository_id:'101'}]);
    calls.length=0;
    expect((await runPmBoardMerge({...pmInput,verify:async()=>false})).exit_code).toBe(4);
    expect((await runPmBoardMerge({...pmInput,decision:{pr:12,head_sha:base}})).exit_code).toBe(4);
    expect((await runPmBoardMerge({...pmInput,repository:'example/foreign'})).exit_code).toBe(4);
    for(const patch of [
      {required_check:{status:'failure',contexts:[{name:'CI',status:'failure'}]}},
      {review_fail:{url:'https://github.com/example/pm/pull/12#issuecomment-2',recorded_at:'2026-01-01T00:00:00.000Z'}},
      {acceptance:{status:'unknown',reason:'comments_truncated',evidence_url:null}},
      {merge_readiness:{ready:false,blockers:[{code:'changes_requested'}]}},
      {merge_readiness:{ready:false,blockers:[{code:'unresolved_threads'}]}},
      {is_draft:true},
    ])expect((await runPmBoardMerge({...pmInput,board:{...pending,pull_requests:[{...pending.pull_requests[0],...patch}]} as BoardV1})).exit_code).toBe(4);
    expect((await runPmBoardMerge({...pmInput,board:{...pending,acceptance_merge:'off'}})).exit_code).toBe(4);
    expect(calls).toEqual([]);
    await expect(withReviewLock('101',lock=>runReview({repo_root:home,parent:5,host,locked_board:{board,lock},pr:12,expected_head_sha:base,
      dry_run:false,env,launch:async()=>{throw new Error('must not start native reviewer');}}),env)).rejects.toThrow('exact requested PR head changed');
  }finally{rmSync(home,{recursive:true,force:true});}
});
