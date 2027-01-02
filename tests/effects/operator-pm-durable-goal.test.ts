import { activateFreshAuditFixture } from '../helpers/read-operator-audit';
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
import { goalFollowUp, pmChatWriteRoutes } from '../../src/effects/operator/pm-chat-route';
import { createWhiteboardStore } from '../../src/effects/operator/whiteboard-store';
import { runOperatorWrite } from '../../src/effects/operator/write-run';

const url = 'https://github.com/example/pm/issues/41';
const scope: PmInputScope = { repository_id: '101', pm_id: 'pm', repo_key: 'clone', config_revision: 'sha256:' + 'a'.repeat(64) };
const goal = 'One person steers many agents.\nServes: owners of small teams.';
function fixture(fault: 'lost_queue' | 'no_queue' | 'lost_report' = 'lost_queue') {
  const home = mkdtempSync(join(tmpdir(),'rh-durable-goal-'));
  const env = { HOME:home, USERPROFILE:home, REPO_HARNESS_HOME:home };
  activateFreshAuditFixture(env);
  const store = new MailboxStore(':memory:');
  const world = { body:BOARD_TEXT, comments:[] as string[], patches:0, requests:[] as string[] };
  const issue = () => ({ number:41, title:'Direction', url, updated_at:'2027-01-01T00:00:00Z', body:world.body });
  const run: DevActivityProcessRunner = async (command, argv) => {
    expect(command).toBe('gh');
    const reply = (value:unknown) => ({ok:true as const,stdout:JSON.stringify(value)});
    if (!argv.includes('--input')) {
      // GitHub lists the comments late: the one whose answer was lost is not there yet.
      if (argv[1]!.startsWith('repos/example/pm/issues/41/comments?')) return reply({count:0,found:[]});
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
  const board = createWhiteboardStore({ env, read_github: id => id === 'repo_abc' ? 'example/pm' : null, run_process:run, goal_landed: goalFollowUp(queue) });
  const exchange = () => board.read('repo_abc', new AbortController().signal);
  const route = pmChatWriteRoutes({store:board,queue})
    .find(route=>route.id==='whiteboard_goal')!;
  const write = (id: string, before: string, goal: string) => runOperatorWrite(id,route.decode({before,goal},['repo_abc']),env);
  return {world,store,home,env,write,exchange,board,close:async()=>{await board.close();store.close();rmSync(home,{recursive:true,force:true});}};
}

test('a goal is on the page at once, and the PM gets it once GitHub has it',async()=>{
  const f=fixture();
  try{
    const before=readBoardText(BOARD_TEXT).goal.sentence,id=randomUUID();
    const result=await f.write(id,before,goal);
    expect(result.status).toBe(200);
    expect(decodeWhiteboardGoal(result.body)).toMatchObject({pm_follows:true});
    const shown=f.board.local('repo_abc');
    expect(shown?.state==='ready'&&readBoardText(shown.snapshot.issue.body).goal.sentence).toBe(goal);
    await f.exchange();
    expect(readBoardText(f.world.body).goal).toEqual({sentence:goal,source:`${url}#issuecomment-1`});
    expect(f.world.comments).toEqual([expect.stringContaining('Decided by: owner')]);
    expect(f.world.patches).toBe(1);
    // The lost answer of the queue is read back, so the PM has the goal once.
    expect(f.world.requests).toEqual(['pm_goal_accept','pm_input_status']);
    expect(await f.write(id,before,goal)).toEqual(result);
    await f.exchange();
    expect(f.world.comments).toHaveLength(1);
    expect(f.world.patches).toBe(1);
    expect(f.world.requests).toEqual(['pm_goal_accept','pm_input_status']);
    expect((await f.write(randomUUID(),before,'Another goal.')).status).toBe(409);
    expect((await f.write(randomUUID(),goal,goal)).status).toBe(409);
    expect((await f.write(randomUUID(),goal,'One.\n## Two')).status).toBe(422);
    expect((await f.write(randomUUID(),goal,`See ${f.home}/plan.`)).status).toBe(422);
    await f.exchange();
    expect(f.world.comments).toHaveLength(1);
    expect(f.world.patches).toBe(1);
  }finally{await f.close();}
});

test('a PM that cannot take the goal is asked again, without another write to GitHub',async()=>{
  const f=fixture('no_queue');
  try{
    const before=readBoardText(BOARD_TEXT).goal.sentence,id=randomUUID();
    expect((await f.write(id,before,goal)).status).toBe(200);
    await f.exchange();
    expect(readBoardText(f.world.body).goal.sentence).toBe(goal);
    expect(f.store.readPmInput(scope,id)).toBeNull();
    expect(f.board.waits('repo_abc')).toBe(true);
    const asked=f.world.requests.length;
    await f.exchange();
    expect(f.world.requests.length).toBeGreaterThan(asked);
    expect(f.world.comments).toHaveLength(1);
    expect(f.world.patches).toBe(1);
  }finally{await f.close();}
});

test('a lost answer to the report keeps the goal here and posts no second report',async()=>{
  const f=fixture('lost_report');
  try{
    const before=readBoardText(BOARD_TEXT).goal.sentence;
    expect((await f.write(randomUUID(),before,goal)).status).toBe(200);
    await f.exchange();
    await f.exchange();
    expect(f.world.comments).toHaveLength(1);
    const shown=f.board.local('repo_abc');
    expect(shown?.state==='ready'&&readBoardText(shown.snapshot.issue.body).goal.sentence).toBe(goal);
    expect(shown?.state==='ready'&&shown.snapshot.local).toEqual({waiting:1,choices:[]});
    expect(f.world.requests).toHaveLength(0);
  }finally{await f.close();}
});

test('the owner takes one of two versions through its own route, and a choice that is gone is refused',async()=>{
  const f=fixture();
  try{
    const before=readBoardText(BOARD_TEXT).goal.sentence;
    await f.exchange();
    f.world.body=f.world.body.replace(before.split('\n')[0]!,'GitHub changed the goal.');
    expect((await f.write(randomUUID(),before,goal)).status).toBe(200);
    await f.exchange();
    const shown=f.board.local('repo_abc');
    if(shown?.state!=='ready')throw new Error('no board');
    expect(shown.snapshot.local?.choices.map(({unit,kind})=>[unit,kind])).toEqual([['goal','both_changed']]);
    const route=pmChatWriteRoutes({store:f.board,queue:undefined}).find(route=>route.id==='whiteboard_choice')!;
    const choose=(input:unknown)=>runOperatorWrite(randomUUID(),route.decode(input as Record<string,unknown>,['repo_abc']),f.env);
    const choice=shown.snapshot.local!.choices[0]!.id;
    expect((await choose({choice,keep:'mine'})).status).toBe(200);
    await f.exchange();
    expect(readBoardText(f.world.body).goal.sentence).toBe(goal);
    expect(await choose({choice,keep:'theirs'})).toMatchObject({status:409,body:{error:{code:'choice_gone'}}});
    expect(()=>route.decode({choice,keep:'both'},['repo_abc'])).toThrow();
  }finally{await f.close();}
});
