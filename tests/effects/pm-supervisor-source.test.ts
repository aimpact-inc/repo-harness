import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { decodeBoard } from '../../src/core/board/board-snapshot/board';
import { createBoardSupervisor, supervisorObservationCollector } from '../../src/effects/board/supervisor';
import { BoardCollectError } from '../../src/effects/board/collect-gh';
import board1474 from '../fixtures/board/board-1474.json';

test('Supervisor delivers fresh PM source evidence without a BBS cache and never reuses a failed read', async () => {
  const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), 'rh-pm-source-')));
  const env = { REPO_HARNESS_HOME: repoRoot };
  const repositoryId = 1186405141;
  const now = new Date('2027-01-01T00:00:00.000Z');
  const board = { ...decodeBoard(board1474), observed_at: now.toISOString(), execution: { status: 'observed', terminals: [] } as const };
  const client = new AbortController();
  let reads = 0;
  const observations: unknown[] = [];
  const noEffect = (): never => { throw new Error('Read-only source window must not access terminal control.'); };
  const scheduler = createBoardSupervisor((scope, signal, _slots, publish) => ({
    host:{ownTerminal:noEffect,watchers:noEffect,startWatcher:noEffect,send:noEffect,state:noEffect,wait:noEffect}, env,
    now:()=>now, log_path:join(repoRoot,'attention.jsonl'),
    collect:supervisorObservationCollector(scope,signal,async()=>{
      if(++reads > 1) throw new BoardCollectError('fixture outage',503);
      return {repository_id:repositoryId,board,facts:{issues:[],owner_waits:[],issues_complete:true,merges_complete:true,waits_complete:true}};
    },publish),
    sleep:async()=>{ if(reads > 1) client.abort(); },
  }),{env,cache:null,readBbsCounts:()=>null,observePmWork:async(registration,id,root,observed)=>{
    observations.push({registration,id,root,parent:observed.parent.number});
  }});
  try {
    await scheduler.watch({repositoryId,registrationId:'fixture-registration',repoRoot,parent:1474,deliver:false,review:false},client.signal,()=>({status:'observed',slots:[]}));
    expect(reads).toBe(2);
    expect(observations).toEqual([{registration:'fixture-registration',id:String(repositoryId),root:repoRoot,parent:1474}]);
  } finally { await scheduler.close(); rmSync(repoRoot,{recursive:true,force:true}); }
});
