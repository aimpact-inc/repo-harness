import { activateFreshAuditFixture } from '../helpers/read-operator-audit';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MailboxStore, type PmInputScope } from '../../src/effects/board/mailbox-store';
import { runOperatorWrite } from '../../src/effects/operator/write-run';
import { pmToolTarget, priorDispatchIssueCandidates, readPmToolEffects } from '../../src/effects/operator/pm-tool-audit';
import { readPmCanonicalWork } from '../../src/effects/operator/pm-work-source';
import type { VerifiedPmInputScope } from '../../src/effects/board/pm-input-scope';
import { comparePmWorkFact, recheckPmWorkFact, readCurrentPmWorkFacts } from '../../src/effects/operator/pm-work-recheck';
import { pmCheckEvidence } from '../../src/core/board/pm-work-observation';
import type { PmWorkInput } from '../../src/core/board/mailbox';
import type { BoardPullRequestReadV1 } from '../../src/core/board/source';
import { appendFileSync, readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { boardRestPullFixture } from '../helpers/board-rest-fixture';
import { installProfileStatePath } from '../../src/effects/host-config/install-state';
import { readPullRequestsWithRunner } from '../../src/effects/board/board-snapshot/collect-pull-requests';
import { operatorAuditPath } from '../../src/effects/operator/write-audit';
import { requiredCheck } from '../../src/core/board/acceptance-gate/review-rules';

const at = '2027-01-01T00:00:00.000Z';
const head = 'a'.repeat(40);
const github = 'owner/repo';
const failed: PmWorkInput = { source: 'work', parent: 4, issue: 5, pr: 6, head_sha: head, fact: 'checks_failed',
  evidence: pmCheckEvidence({ status: 'failure', completed_at: at, contexts: [{ name: 'Verify', status: 'failure' }] }) };
const read: BoardPullRequestReadV1 = {
  number: 6, url: 'https://github.com/owner/repo/pull/6', state: 'open', is_draft: false, body: '',
  base_ref: 'main', base_sha: 'b'.repeat(40), head_ref: 'work', head_sha: head, head_committed_at: at, merged_at: null, files: [],
  comments: { truncated: false, comments: [] },
  readiness_inputs: { changed_files: 0, mergeable: 'MERGEABLE', cross_repository: false, updated_at: at, review_comment_count: 0,
    rollup: [{ type: 'CheckRun', name: 'Verify', status: 'COMPLETED', conclusion: 'FAILURE', started_at: at, completed_at: at, details_url: null, workflow: null }] },
};
const protection = { status: 'observed' as const, contexts: ['Verify'] };

test('current source uses the same required check rule and distinguishes same-head reruns', () => {
  expect(comparePmWorkFact(failed, github, read, protection)).toBe('same');
  const alter = (conclusion: string, completed_at: string) => ({ ...read, readiness_inputs: { ...read.readiness_inputs,
    rollup: read.readiness_inputs.rollup.map(row => ({ ...row, conclusion, completed_at })) } });
  expect(comparePmWorkFact(failed, github, alter('SUCCESS', at), protection)).toBe('changed');
  expect(comparePmWorkFact(failed, github, alter('FAILURE', '2027-01-01T00:01:00.000Z'), protection)).toBe('changed');
  expect(comparePmWorkFact(failed, github, read, { status: 'unavailable', reason: 'no verified required check set' })).toBe('unavailable');
  expect(comparePmWorkFact(failed, github, { ...read, head_sha: 'c'.repeat(40) }, protection)).toBe('obsolete');
  expect(comparePmWorkFact(failed, github, { ...read, url: 'https://github.com/foreign/repo/pull/6' }, protection)).toBe('unavailable');
});

test('no complete review evidence cannot be reported as resolved', () => {
  const review: PmWorkInput = { source: 'work', parent: 4, issue: 5, pr: 6, head_sha: head, fact: 'review_failed',
    evidence: { url: 'https://github.com/owner/repo/pull/6#issuecomment-1', recorded_at: at } };
  const record = { url: review.evidence.url, created_at: at, author_association: 'OWNER',
    body: `repo-harness acceptance record\nSeat: reviewer\nTier: medium\n| 1 | reviewer | ${head} | FAIL |` };
  expect(comparePmWorkFact(review, github, { ...read, comments: { truncated: false, comments: [record] } }, null)).toBe('same');
  expect(comparePmWorkFact(review, github, { ...read, comments: { truncated: false, comments: [{ ...record, url: record.url.replace('-1','-2') }] } }, null)).toBe('changed');
  expect(comparePmWorkFact(review, github, read, null)).toBe('changed');
  expect(comparePmWorkFact(review, github, { ...read, comments: { truncated: true, comments: [] } }, null)).toBe('unavailable');
  expect(comparePmWorkFact({ ...review, evidence: { ...review.evidence, url: 'https://github.com/foreign/repo/pull/6#issuecomment-1' } }, github, read, null)).toBe('unavailable');
});

test('actual shared REST collector and final identity fence recheck the exact event without writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rh-work-recheck-'));
  try {
    const repo = 'Ancienttwo/repo-harness';
    const env = { HOME: root, USERPROFILE: root, REPO_HARNESS_HOME: join(root, 'rh') };
    activateFreshAuditFixture(env);
    const state = installProfileStatePath(env);
    mkdirSync(dirname(state), { recursive: true });
    writeFileSync(state, JSON.stringify({ protocol: 5, core: { version: '1.0.0' }, plugins: [], selection: [], profile: 'cloud', transaction_id: 'fixture', applied_at: at, previous: null }));
    const pulls = JSON.parse(readFileSync(join(import.meta.dir, '../fixtures/board/pull-requests-1474.graphql.json'), 'utf8')).data.repository;
    let finalMoved = false, finalReads = 0;
    const source = async (args: readonly string[]) => {
      expect(args).not.toContain('--method');
      if (args[3]?.includes('/protection')) return { status: 0, stdout: JSON.stringify({ required_status_checks: { contexts: ['CI / Check'] } }) };
      if (args.includes('--jq')) {
        finalReads++;
        const raw = JSON.parse(boardRestPullFixture(args, pulls)!.stdout);
        return { status: 0, stdout: JSON.stringify({ number: raw.number, state: raw.state, draft: raw.draft,
          head: finalMoved ? 'b'.repeat(40) : raw.head.sha, base: raw.base.sha, base_ref: raw.base.ref, url: raw.html_url }) };
      }
      return boardRestPullFixture(args, pulls) ?? { status: 1, stdout: '' };
    };
    const [before] = await readPullRequestsWithRunner(source, 'Ancienttwo', 'repo-harness', [1491], { env });
    expect(before?.number).toBe(1491);
    const available = before!.readiness_inputs.rollup.find(check => check.status === 'COMPLETED' && check.completed_at !== null)!;
    expect(available).toBeDefined();
    const check = requiredCheck(before!, { status: 'observed', contexts: [available.name] });
    if (check.status !== 'success' && check.status !== 'failure') throw new Error('fixture requires settled check');
    const event: PmWorkInput = { source: 'work', parent: 1474, issue: 1475, pr: 1491, head_sha: before!.head_sha,
      fact: check.status === 'success' ? 'checks_green' : 'checks_failed', evidence: pmCheckEvidence(check) };
    const exact = async (args: readonly string[]) => args[3]?.includes('/protection')
      ? { status: 0, stdout: JSON.stringify({ required_status_checks: { contexts: [available.name] } }) } : source(args);
    expect(await recheckPmWorkFact(event, repo, exact, env)).toBe('same');
    const facts=await readCurrentPmWorkFacts({parent:event.parent,issue:event.issue,pr:event.pr,head_sha:event.head_sha},repo,exact,env);
    expect(facts).toContainEqual(event);
    finalMoved = true;
    expect(await recheckPmWorkFact(event, repo, exact, env)).toBe('obsolete');
    expect(finalReads).toBe(3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('durable source cycle recovers an actual typed dispatch and logical binding without a native process; current claim and binding are rechecked',async()=>{
  const root=mkdtempSync(join(tmpdir(),'rh-pm-source-work-'));
  const env={HOME:root,USERPROFILE:root,REPO_HARNESS_HOME:join(root,'rh')};
  activateFreshAuditFixture(env);
  const path=join(root,'mailbox.sqlite');
  let store=new MailboxStore(path);
  try{
    const state=installProfileStatePath(env);mkdirSync(dirname(state),{recursive:true});
    writeFileSync(state,JSON.stringify({protocol:5,core:{version:'1.0.0'},plugins:[],selection:[],profile:'cloud',transaction_id:'fixture',applied_at:at,previous:null}));
    const repo='Ancienttwo/repo-harness',registration='fixture',rid='1186405141';
    const scope:PmInputScope={repository_id:rid,pm_id:'pm',repo_key:'clone',config_revision:'sha256:'+'a'.repeat(64)};
    const project:VerifiedPmInputScope={kind:'github',registration_id:registration,checkout:root,github:repo,default_branch:'main',brains:[],scope,withCurrent:fn=>fn(scope),readObservationCurrent:async fn=>fn(scope)};
    const pulls=JSON.parse(readFileSync(join(import.meta.dir,'../fixtures/board/pull-requests-1474.graphql.json'),'utf8')).data.repository;
    const world={parentRepo:repo,claimEdited:false,moved:false,closed:false,changeClaimAfterFact:false,changedClaim:false,listUnavailable:false,listReads:0,historicalReads:0};
    let available='CI / Check';
    const gh=async(args:readonly string[])=>{
      if(args[3]?.includes('/protection'))return {status:0,stdout:JSON.stringify({required_status_checks:{contexts:[available]}})};
      if(args.includes('--jq')){
        if(world.changeClaimAfterFact)world.changedClaim=true;
        const raw=JSON.parse(boardRestPullFixture(args,pulls)!.stdout);
        return {status:0,stdout:JSON.stringify({number:raw.number,state:raw.state,draft:raw.draft,head:world.moved?'b'.repeat(40):raw.head.sha,base:raw.base.sha,base_ref:raw.base.ref,url:raw.html_url})};
      }
      return boardRestPullFixture(args,pulls)??{status:1,stdout:''};
    };
    const [pr]=await readPullRequestsWithRunner(gh,'Ancienttwo','repo-harness',[1491],{env});
    expect(pr).toBeDefined();available=pr!.readiness_inputs.rollup.find(check=>check.status==='COMPLETED'&&check.completed_at!==null)!.name;
    const issue=1475,parent=1474,claim=`https://github.com/${repo}/issues/${issue}#issuecomment-1`;
    const before=store.acceptPmInput(scope,randomUUID(),JSON.stringify({text:'Implement the approved issue',quotes:[]}),at)!;
    const admitted=store.claimPmInput(scope,randomUUID())!;
    await runOperatorWrite(randomUUID(),{operation:'pm_dispatch_issue',target:pmToolTarget(registration,admitted.attempt_id!),input:{number:issue},execute:async()=>({status:200,body:{effect:'resolved',references:[claim]}})},env);
    store.settlePmInput(scope,before.request_id,admitted.attempt_id!,{state:'completed',cleanup:'confirmed',reply:'Started',effects:{kind:'resolved',references:[claim]},distillation:{kind:'no_change'}});
    expect(store.activatePmInbox(scope)).toBe(true);
    const register=(number=issue)=>{const row=store.registerAssignment({repository_id:rid,thread_id:`issue:${number}`,role:'worker',assignment_id:randomUUID(),session_id:randomUUID(),host:null,native_session_id:null,hc_address:null,created_at:at},randomUUID());
      if(!row.session_id)throw Error('fixture assignment');return {...row,session_id:row.session_id};};
    const worker=register();store.close();store=new MailboxStore(path);
    expect(store.listPmSourceWorkers(rid)).toEqual([worker]);expect(store.listPmWorkerBindings(rid)).toEqual([]);
    // A single typed turn has nine legitimate older dispatch receipts. Their logical assignment rows survive, but a complete open list excludes those closed issues.
    const past=store.acceptPmInput(scope,randomUUID(),JSON.stringify({text:'Earlier approved work',quotes:[]}),at)!;
    const pastRow=store.claimPmInput(scope,randomUUID())!;
    const historicalClaims:string[]=[];
    for(let old=10;old<19;old++){
      const ref=`https://github.com/${repo}/issues/${old}#issuecomment-1`;historicalClaims.push(ref);register(old);
      await runOperatorWrite(randomUUID(),{operation:'pm_dispatch_issue',target:pmToolTarget(registration,pastRow.attempt_id!),input:{number:old},execute:async()=>({status:200,body:{effect:'resolved',references:[ref]}})},env);
    }
    store.settlePmInput(scope,past.request_id,pastRow.attempt_id!,{state:'completed',cleanup:'confirmed',reply:'Started earlier work',effects:{kind:'resolved',references:historicalClaims},distillation:{kind:'no_change'}});
    register(99); // A legacy/unproven assignment must not cause any source read.

    const claimBody=`repo-harness issue claim\nRole: writer\nBranch: ${pr!.head_ref}\nCoordinator: https://github.com/${repo}/issues/${parent}#issuecomment-2`;
    const comments=[{url:claim,created_at:at,author_association:'OWNER',body:claimBody},
      {url:`https://github.com/${repo}/issues/${issue}#issuecomment-2`,created_at:'2027-01-01T00:00:01.000Z',author_association:'OWNER',body:`repo-harness issue claim status\nClaim: ${claim}\nStatus: ready for review; claim remains active\nPR: #1491 head ${pr!.head_sha}`}];
    const get=async(args:readonly string[])=>{
      const route=args[0];
      if(route?.startsWith(`repos/${repo}/issues?state=open`)){
        world.listReads++;
        return world.listUnavailable?null:[[{number:issue,title:'Fixture',state:'open',html_url:`https://github.com/${repo}/issues/${issue}`,repository_url:`https://api.github.com/repos/${repo}`,labels:[],milestone:null,body:'',created_at:at,updated_at:at,user:{login:'owner'},comments:2,issue_dependencies_summary:{total_blocked_by:0},sub_issues_summary:{total:0,completed:0},parent_issue_url:`https://api.github.com/repos/${repo}/issues/${parent}`}]];
      }
      if(/^repos\/Ancienttwo\/repo-harness\/issues\/(?:1[0-8]|99)$/u.test(route??'')){world.historicalReads++;return null;}
      if(route===`repos/${repo}/pulls/1491`)return {number:1491,state:'open',draft:false,url:pr!.url,body:`Closes #${issue}`,head_sha:pr!.head_sha,head_ref:pr!.head_ref,head_repo_id:Number(rid),base_repo_id:Number(rid)};
      if(route?.startsWith(`repos/${repo}/issues/${issue}/comments`))return world.changedClaim?[...comments,{url:`https://github.com/${repo}/issues/${issue}#issuecomment-4`,created_at:'2027-01-01T00:00:02.000Z',author_association:'OWNER',body:claimBody}]:comments;
      if(route===`repos/${repo}/issues/comments/1`)return {url:claim,body:claimBody,created_at:at,updated_at:world.claimEdited?'2027-01-01T00:00:02.000Z':at};
      if(route===`repos/${repo}/issues/${issue}`&&args.at(-1)==='{comments}')return {comments:2};
      if(route===`repos/${repo}/issues/${issue}`&&args.includes('--jq'))return {number:issue,state:'open',pull_request:false,url:`https://github.com/${repo}/issues/${issue}`,parent_url:`https://api.github.com/repos/${world.parentRepo}/issues/${parent}`};
      const number=route===`repos/${repo}/issues/${issue}`?issue:route===`repos/${repo}/issues/${parent}`?parent:null;
      return number===null?null:{number,title:'Fixture',state:world.closed?'closed':'open',html_url:`https://github.com/${repo}/issues/${number}`,repository_url:`https://api.github.com/repos/${repo}`,labels:[],milestone:null,body:'',comments:2,issue_dependencies_summary:{total_blocked_by:0},sub_issues_summary:{total:0},parent_issue_url:number===issue?`https://api.github.com/repos/${world.parentRepo}/issues/${parent}`:null};
    };
    const scanRaw=()=>readPmCanonicalWork({project,env,get,gh,workers:store.listPmSourceWorkers(rid),verifyPrior:async proofs=>store.verifiedPriorPmDispatchClaims(scope,proofs)},new AbortController().signal);
    const scan=async()=>{
      const result=await scanRaw();expect(result.state).toBe('observed');
      if(result.state!=='observed')throw Error('work source unavailable');
      return result.observations;
    };
    world.parentRepo='other/project';expect(await scan()).toEqual([]);world.parentRepo=repo;
    world.claimEdited=true;expect(await scan()).toEqual([]);world.claimEdited=false;
    world.moved=true;expect(await scan()).toEqual([]);world.moved=false;
    world.changeClaimAfterFact=true;expect(await scan()).toEqual([]);world.changeClaimAfterFact=false;world.changedClaim=false;
    const observed=await scan();expect(observed.length).toBeGreaterThan(0);expect(observed[0]?.worker).toEqual(worker);
    expect(world.listReads).toBeGreaterThan(0);expect(world.historicalReads).toBe(0);
    world.listUnavailable=true;expect(await scan()).toEqual(observed);expect(world.historicalReads).toBe(9);world.listUnavailable=false;
    const newer=register();expect(store.acceptPmCanonicalWork(scope,observed)).toBe(false);
    const current=await scan();expect(current[0]?.worker).toEqual(newer);
    expect(store.acceptPmCanonicalWork(scope,current)).toBe(true);expect(store.acceptPmCanonicalWork(scope,current)).toBe(false);
    expect(store.readPmThread(scope,null).entries.filter(entry=>entry.source==='work').length).toBe(current.length);
    store.registerAssignment({repository_id:rid,thread_id:`issue:${issue}:second`,role:'worker',assignment_id:randomUUID(),session_id:randomUUID(),host:null,native_session_id:null,hc_address:null,created_at:at},randomUUID());
    const extra=current.find(item=>item.work.fact==='checks_green'||item.work.fact==='checks_failed')!;
    if(extra.work.fact==='review_failed')throw Error('fixture check missing');
    expect(store.acceptPmCanonicalWork(scope,[{...extra,work:{...extra.work,evidence:{...extra.work.evidence,completed_at:'2027-01-01T00:01:00.000Z'}}}])).toBe(false);
    expect(await scan()).toEqual([]);
    world.closed=true;expect(await scan()).toEqual([]);
    appendFileSync(join(operatorAuditPath(env),'..','audit.jsonl'),'{malformed}\n');
    const readsBefore=world.listReads+world.historicalReads;
    expect(await scanRaw()).toEqual({state:'unavailable',reason:'audit_unavailable'});
    expect(world.listReads+world.historicalReads).toBe(readsBefore);
    expect(priorDispatchIssueCandidates(registration,repo,env)).toBeNull();
    expect(readPmToolEffects(registration,admitted.attempt_id!,env)).toEqual({kind:'unknown',references:[]});
  }finally{store.close();rmSync(root,{recursive:true,force:true});}
});
