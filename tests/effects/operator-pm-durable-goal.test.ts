import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOARD_TEXT } from '../../desktop/app/features/direction/direction-board.fixture';
import { decodePmGoalInput, goalFingerprint } from '../../src/core/board/pm-goal-input';
import { canonicalize } from '../../src/core/evidence/canonical-json';
import { readBoardText } from '../../src/core/operator/whiteboard';
import { decodeWhiteboardGoal } from '../../src/core/operator/pm-chat';
import { MailboxStore, type PmInputScope } from '../../src/effects/board/mailbox-store';
import type { DevActivityProcessRunner } from '../../src/effects/dev-activity/collector';
import { createPmSupervisorClient } from '../../src/effects/operator/pm-supervisor-client';
import { pmChatWriteRoutes } from '../../src/effects/operator/pm-chat-route';
import { createWhiteboardStore } from '../../src/effects/operator/whiteboard-store';
import { runOperatorWrite } from '../../src/effects/operator/write-run';

const url = 'https://github.com/example/pm/issues/41';
const scope: PmInputScope = { repository_id: '101', pm_id: 'pm', repo_key: 'clone', config_revision: 'sha256:' + 'a'.repeat(64) };
const goal = 'One person steers many agents.\nServes: owners of small teams.';
function fixture(fault: 'lost_queue' | 'no_queue' | 'lost_report' = 'lost_queue') {
  const home = mkdtempSync(join(tmpdir(),'rh-durable-goal-'));
  const env = { HOME:home, USERPROFILE:home, REPO_HARNESS_HOME:home };
  const store = new MailboxStore(':memory:');
  const world = { body:BOARD_TEXT, comments:[] as string[], patches:0, requests:[] as string[] };
  const issue = () => ({ number:41, title:'Direction', url, updated_at:'2027-01-01T00:00:00Z', body:world.body });
  const run: DevActivityProcessRunner = async (command, argv) => {
    expect(command).toBe('gh');
    const reply = (value:unknown) => ({ok:true as const,stdout:JSON.stringify(value)});
    if (!argv.includes('--input')) {
      expect(argv[1]).toContain('repos/example/pm/issues?');
      return reply([issue()]);
    }
    const {body} = JSON.parse(readFileSync(argv[argv.indexOf('--input')+1]!,'utf8'));
    if (argv.includes('POST')) {
      expect(argv).toContain('repos/example/pm/issues/41/comments');
      world.comments.push(body);
      if (fault === 'lost_report') return {ok:false,code:'timeout'};
      return reply({url:`${url}#issuecomment-${world.comments.length}`});
    }
    expect(argv).toContain('repos/example/pm/issues/41');
    expect(argv).toContain('PATCH');
    world.patches++;
    world.body = body;
    return reply(issue());
  };
  const board = createWhiteboardStore({ env, read_github: id => id === 'repo_abc' ? 'example/pm' : null, run_process:run });
  const queue = createPmSupervisorClient({ env, cliArgv:[], async request(request) {
    world.requests.push(String(request.op));
    if (request.op === 'pm_goal_accept' && fault !== 'no_queue') {
      const {op,registration_id,request_id,...source}=request;
      expect(decodePmGoalInput(source)).toEqual({source:'goal',board_issue:41,report:`${url}#issuecomment-1`,goal_sha256:goalFingerprint(goal)});
      store.acceptPmInput(scope, request_id as string, canonicalize(source),'2027-01-01T00:00:00Z');
      return {ok:false,error:'mailbox_client_timeout'};
    }
    if (request.op === 'pm_input_status') return {ok:true,result:store.readPmInput(scope,request.request_id as string,request.expected_payload_sha256 as string)};
    return {ok:false,error:'supervisor_unavailable_before_request'};
  } });
  const route = pmChatWriteRoutes({store:board,queue,host:()=>{throw new Error('resident host must not run');},enabled_runtimes:()=>{throw new Error('old Claude gate must not run');}})
    .find(route=>route.id==='whiteboard_goal')!;
  const write = (id: string, before: string, goal: string) => runOperatorWrite(id,route.decode({before,goal},['repo_abc']),env);
  return {world,store,home,write,close:()=>{store.close();rmSync(home,{recursive:true,force:true});}};
}

test('owner goal write uses real whiteboard store, reconciles exact accepted durable follow-up, and does not replay a board mutation',async()=>{
  const f=fixture();
  try{
    const before=readBoardText(BOARD_TEXT).goal.sentence,id=randomUUID();
    const result=await f.write(id,before,goal);
    expect(result.status).toBe(200);
    const reported=decodeWhiteboardGoal(result.body);
    expect(reported).toMatchObject({report:`${url}#issuecomment-1`,pm_accepted:true});
    expect(readBoardText(f.world.body).goal).toEqual({sentence:goal,source:reported.report});
    expect(f.world.comments).toEqual([expect.stringContaining('Decided by: owner')]);
    expect(f.world.patches).toBe(1);
    expect(f.world.requests).toEqual(['pm_goal_accept','pm_input_status']);
    expect(f.store.readPmInput(scope,id)).toMatchObject({request_id:id,state:'queued'});
    expect(await f.write(id,before,goal)).toEqual(result);
    expect(f.world.comments).toHaveLength(1);
    expect(f.world.patches).toBe(1);
    expect(f.world.requests).toEqual(['pm_goal_accept','pm_input_status']);
    expect((await f.write(randomUUID(),before,'Another goal.')).status).toBe(409);
    expect((await f.write(randomUUID(),goal,goal)).status).toBe(409);
    expect((await f.write(randomUUID(),goal,'One.\n## Two')).status).toBe(422);
    expect((await f.write(randomUUID(),goal,`See ${f.home}/plan.`)).status).toBe(422);
    expect(f.world.comments).toHaveLength(1);
    expect(f.world.patches).toBe(1);
  }finally{f.close();}
});

test('board write can be settled without falsely reporting an unaccepted follow-up',async()=>{
  const f=fixture('no_queue');
  try{
    const before=readBoardText(BOARD_TEXT).goal.sentence,id=randomUUID();
    const result=await f.write(id,before,goal);
    expect(result.status).toBe(200);
    expect(decodeWhiteboardGoal(result.body).pm_accepted).toBe(false);
    expect(readBoardText(f.world.body).goal.sentence).toBe(goal);
    expect(f.world.patches).toBe(1);
    expect(f.store.readPmInput(scope,id)).toBeNull();
    expect(await f.write(id,before,goal)).toEqual(result);
    expect(f.world.requests).toEqual(['pm_goal_accept','pm_input_status']);
    expect(f.world.patches).toBe(1);
  }finally{f.close();}
});

test('lost report response is unknown, cannot replay board write or start follow-up',async()=>{
  const f=fixture('lost_report');
  try{
    const before=readBoardText(BOARD_TEXT).goal.sentence,id=randomUUID();
    const result=await f.write(id,before,goal);
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({error:{code:'reconcile_required'}});
    expect(f.world.comments).toHaveLength(1);
    expect(f.world.patches).toBe(0);
    expect(f.world.requests).toHaveLength(0);
    expect(await f.write(id,before,goal)).toMatchObject({status:409});
    expect(f.world.comments).toHaveLength(1);
    expect(readBoardText(f.world.body).goal.sentence).toBe(before);
  }finally{f.close();}
});
