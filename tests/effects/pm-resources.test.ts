import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildQuotaReport, decodeCodexRateLimitsResult, type QuotaReport } from '../../src/core/board/seats-dispatch/quota';
import { quotaProviderKey } from '../../src/effects/board/seats-dispatch/quota-cache';
import { createPmResourcesReader, readPmAllowances, projectPmMachines } from '../../src/effects/operator/pm-resources';
import type { MachinesReport } from '../../src/core/operator/machines';

const now=Date.parse('2027-01-02T00:00:00.000Z');
const date=(ms:number)=>new Date(ms).toISOString();
const machines:MachinesReport={protocol:'repo-harness.machines.v1',read_at:date(now),
  local:{host:'private-host',cpu:'Private CPU',cores:8,cpu_percent:20,memory:{used_bytes:4,total_bytes:10},disk:null,seats:1},
  herdr:{state:'ready',machines:[
    {name:'test-machine',host:'ssh-private-address',state:'connected',version:'private-build',since:null,seats:2,load:null},
    {name:'offline',host:'another-private-address',state:'unreachable',version:'private-build',since:date(now-1000),seats:0,load:{read_at:date(now-1000),cores:null,cpu_percent:null,memory:null,disk:null}},
  ]}};
test('resource projection uses only current known machine facts, redacts addresses and leaves absent load unknown',()=>{
  const result=projectPmMachines(machines);
  expect(result.local).toEqual({seats:1,cores:8,cpu_percent:20,memory_free_bytes:6,disk_free_bytes:null});
  expect(result.herdr.machines[0]).toEqual({name:'test-machine',connection:'connected',seats:2,load:null});
  expect(result.herdr.machines[1]?.load?.observed_at).toBe(date(now-1000));
  expect(JSON.stringify(result)).not.toContain('private');
  expect(projectPmMachines({...machines,herdr:{state:'unreadable'}}).herdr).toEqual({state:'unreadable',machines:[],partial:false});
});

test('private scheduling observations reuse only fresh profile-bound quota/capture, no provider call or cache write',async()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-pm-resources-'));
  const env={...process.env,HOME:home,USERPROFILE:home,CODEX_HOME:join(home,'codex-profile')};
  try {
    const dir=join(home,'.repo-harness','quota');mkdirSync(dir,{recursive:true});
    const capture=join(dir,'claude.json'),cache=join(dir,'report.json');
    writeFileSync(capture,JSON.stringify({observed_at:date(now-1000),rate_limits:{seven_day:{used_percentage:30,resets_at:(now+86400000)/1000}}}));
    const codex=decodeCodexRateLimitsResult({rateLimits:{primary:{usedPercent:42,windowDurationMins:10080,resetsAt:(now+86400000)/1000},secondary:{usedPercent:105,windowDurationMins:300,resetsAt:(now+3600000)/1000},credits:null,planType:null}},date(now-1000));
    const report:QuotaReport={...buildQuotaReport([codex],now,98),cache:{chatgpt:{provider_key:quotaProviderKey('chatgpt',env),fetched_at:date(now-1000)}}};
    writeFileSync(cache,JSON.stringify(report));
    const initial=readFileSync(cache,'utf8');
    writeFileSync(join(dir,'google-ai-ultra.json'),JSON.stringify({marked_at:date(now-86400000),resets_at:date(now+86400000)}));
    const allowances=readPmAllowances(env,now);
    expect(allowances.find(a=>a.account==='claude')).toMatchObject({observation:'observed',source:'claude_capture_file',windows:[{window_minutes:10080,remaining_percent:70}]});
    expect(allowances.find(a=>a.account==='chatgpt')).toMatchObject({observation:'observed',source:'codex_app_server',windows:[{window_minutes:10080,remaining_percent:58},{window_minutes:300,remaining_percent:0}]});
    expect(allowances.find(a=>a.account==='google_ai_ultra')).toMatchObject({observation:'operator_marked_exhausted',source:'operator_mark',windows:[{remaining_percent:null}]});
    expect(allowances.find(a=>a.account==='agy_gemini')).toMatchObject({observation:'unknown',windows:[]});
    expect(readPmAllowances({...env,CODEX_HOME:join(home,'different-profile')},now).find(a=>a.account==='chatgpt')).toMatchObject({observation:'unknown'});
    expect(readPmAllowances(env,now+31*60_000).find(a=>a.account==='claude')).toMatchObject({observation:'unknown'});
    expect(readPmAllowances(env,now+16*60_000).find(a=>a.account==='chatgpt')).toMatchObject({observation:'unknown'});
    expect(readPmAllowances(env,now+86400000).find(a=>a.account==='google_ai_ultra')).toMatchObject({observation:'unknown'});
    let calls=0;
    const reader=createPmResourcesReader(env,async()=>{calls++;return machines;},()=>now);
    expect(calls).toBe(0);
    const cancelled=new AbortController();cancelled.abort();
    expect(await reader(cancelled.signal)).toBeNull();
    expect(calls).toBe(0);
    const result=await reader(new AbortController().signal);
    expect(calls).toBe(1);
    expect(result).toMatchObject({scope:'owner_local_private',dispatch:'local_only',machines:{herdr:{state:'ready'}}});
    expect(JSON.stringify(result)).not.toContain('provider_key');
    expect(JSON.stringify(result)).not.toContain(home);
    expect(readFileSync(cache,'utf8')).toBe(initial);
  } finally {rmSync(home,{recursive:true,force:true});}
});
