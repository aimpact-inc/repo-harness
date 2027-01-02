import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanReinstall, planCleanReinstall } from '../../src/cli/installer/clean-reinstall';
import { checkSeats } from '../../src/cli/commands/doctor';
import { decodeEffectiveSeats } from '../../src/core/board/seats-dispatch/seat-overrides';
import { readSeatsConfiguration } from '../../src/effects/board/seats-dispatch/seats-configuration';
import { verifySeatsConfiguration } from '../../src/cli/commands/global-runtime/configuration';
import { DEFAULT_SEATS_CONFIG, decodeSeatsConfig } from '../../src/core/board/seats-settings';

function fixture(run: (env: NodeJS.ProcessEnv, path: string)=>void) {
  const home = mkdtempSync(join(tmpdir(), 'rh-retired-seats-'));
  const root = join(home, '.repo-harness'); mkdirSync(root);
  try { run({HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:root}, join(root,'config.json')); }
  finally {rmSync(home,{recursive:true,force:true});}
}
test('normal read/update does not convert old flat seats, explicit reinstall archives exact bytes then resets only old seats',()=>fixture((env,path)=>{
  const original = '{\n  "other": "雪",\n  "seats": {"worker": {"runtime":"codex","model":"gpt-6.2-sol"}}\n}\n';
  writeFileSync(path,original);
  expect(verifySeatsConfiguration(env).status).toBe('skipped');
  expect(readFileSync(path,'utf8')).toBe(original);
  expect(planCleanReinstall(env)).toEqual([`${path}#retired-seats`]);
  const result=cleanReinstall(env);
  expect(readFileSync(join(result.archived!,'config-before-seat-retirement.json'),'utf8')).toBe(original);
  expect(JSON.parse(readFileSync(path,'utf8'))).toEqual({other:'雪'});
  expect(planCleanReinstall(env)).toEqual([]);
}));
test('explicit reinstall removes only old keys while keeping current selected native seat preferences',()=>fixture((env,path)=>{
  const active={...DEFAULT_SEATS_CONFIG, reviewer:{...DEFAULT_SEATS_CONFIG.reviewer, effort:'high'}};
  const original=JSON.stringify({seats:{...active, reviewer:{...active.reviewer,fleet:['retired']}, orchestrator:{uninterpreted:'old'}, routing:{...active.routing,low_quota_explorer:true}},other:'keep'});
  writeFileSync(path,original);
  const result=cleanReinstall(env);
  expect(readFileSync(join(result.archived!,'config-before-seat-retirement.json'),'utf8')).toBe(original);
  const next=JSON.parse(readFileSync(path,'utf8'));
  expect(next).toEqual({seats:active,other:'keep'});
  expect(decodeSeatsConfig(next.seats)).toEqual(active);
  expect(planCleanReinstall(env)).toEqual([]);
}));
test('unrecognized malformed user configuration is not reset',()=>fixture((env,path)=>{
  const original=JSON.stringify({seats:{worker:{},extra:'unknown'},other:'keep'});
  writeFileSync(path,original);
  expect(planCleanReinstall(env)).toEqual([]);
  expect(cleanReinstall(env)).toEqual({archived:null,paths:[]});
  expect(readFileSync(path,'utf8')).toBe(original);
}));
test('explicit reset discards known retired routes without model remapping, preserving valid peer picks',()=>fixture((env,path)=>{
  const active=DEFAULT_SEATS_CONFIG;
  const gatekeeper={...active.gatekeeper,runtime:'codex',model:'gpt-6.2-sol'};
  const oldWorker={runtime:'codex',model:'gpt-6.2-sol',effort:'high',tools:['read','shell']};
  const original=JSON.stringify({seats:{...active,gatekeeper,workers:{'worker-sol-high':oldWorker},routing:{...active.routing,normal:[{seat:'worker-sol-high',priority:1}]}},other:'keep'});
  writeFileSync(path,original);
  expect(verifySeatsConfiguration(env).status).toBe('skipped');
  expect(readFileSync(path,'utf8')).toBe(original);
  const result=cleanReinstall(env);
  expect(readFileSync(join(result.archived!,'config-before-seat-retirement.json'),'utf8')).toBe(original);
  const next=JSON.parse(readFileSync(path,'utf8'));
  expect(next.seats.gatekeeper).toEqual(active.gatekeeper);
  expect(next.seats.reviewer).toEqual(active.reviewer);
  expect(next.seats.workers).toEqual({});
  expect(next.seats.routing.normal).toEqual([]);
  expect(verifySeatsConfiguration(env).status).toBe('ok');
}));
test.each(['old-field','retired-model','retired-control'] as const)('invalid current path remains diagnosed even with recognized obsolete seats (%s)',kind=>fixture((env,path)=>{
  const active=DEFAULT_SEATS_CONFIG;
  const reviewer={...active.reviewer,runtime:'unknown',...(kind==='old-field'?{fleet:[]}: {})};
  const gatekeeper=kind==='retired-model'?{...active.gatekeeper,runtime:'codex',model:'gpt-6.2-sol'}:active.gatekeeper;
  const config={seats:{...active,reviewer,gatekeeper,...(kind==='retired-control'?{orchestrator:{old:true}}:{})},other:'keep'};
  const original=JSON.stringify(config);
  writeFileSync(path,original);
  expect(()=>decodeSeatsConfig(config.seats)).toThrow(expect.objectContaining({code:'seats_config_invalid',field:'seats.reviewer.runtime'}));
  const check=verifySeatsConfiguration(env);
  expect(check.status).toBe('failed');
  expect(check.detail).toContain('seats.reviewer.runtime');
  expect(check.detail).not.toContain('seats_config_migration_required');
  expect(planCleanReinstall(env)).toEqual([]);
  expect(cleanReinstall(env)).toEqual({archived:null,paths:[]});
  expect(readFileSync(path,'utf8')).toBe(original);
}));

test('valid current settings do not offer clean repair',()=>fixture((env,path)=>{
  const config={seats:DEFAULT_SEATS_CONFIG,other:'keep'};
  const original=JSON.stringify(config); writeFileSync(path,original);
  expect(checkSeats(env).status).toBe('ok');
  expect(verifySeatsConfiguration(env).status).toBe('ok');
  expect(planCleanReinstall(env)).toEqual([]);
  expect(cleanReinstall(env)).toEqual({archived:null,paths:[]});
  expect(readFileSync(path,'utf8')).toBe(original);
}));

test('0.47-era retired role defaults and overrides are archived only by explicit clean reinstall',()=>fixture((env,path)=>{
  const active={...DEFAULT_SEATS_CONFIG, reviewer:{...DEFAULT_SEATS_CONFIG.reviewer,effort:'high'}};
  const reviewer={runtime:'claude',model:'sonnet',effort:'high',authorized_at:'2026-11-27T15:30:00.000Z'};
  const config={seats:{...active,orchestrator:{...active.reviewer},council:null,planner:{model:'old'}},seat_overrides:{orchestrator:{old:true},council:{old:true},reviewer},other:'keep'};
  const original=JSON.stringify(config); writeFileSync(path,original);
  expect(()=>decodeEffectiveSeats(config)).toThrow(expect.objectContaining({code:'seats_config_migration_required'}));
  expect(verifySeatsConfiguration(env).status).toBe('skipped');
  expect(planCleanReinstall(env)).toEqual([`${path}#retired-seats`]);
  expect(readFileSync(path,'utf8')).toBe(original);
  const result=cleanReinstall(env);
  expect(readFileSync(join(result.archived!,'config-before-seat-retirement.json'),'utf8')).toBe(original);
  expect(JSON.parse(readFileSync(path,'utf8'))).toEqual({seats:active,seat_overrides:{reviewer},other:'keep'});
  expect(readSeatsConfiguration(env).seats.reviewer).toMatchObject({runtime:'claude',model:'sonnet',effort:'high'});
  expect(planCleanReinstall(env)).toEqual([]);
}));

test.each(['mode-hyper','old-tiers','missing-later-fields'] as const)('recognized old-only routing/required fields can be explicitly reset (%s)',kind=>fixture((env,path)=>{
  const {gatekeeper,reviewer}=DEFAULT_SEATS_CONFIG;
  const {claude_saving_below_remaining:_remaining,codex_credit_mode:_credit,exhausted_at_or_above_used:_exhausted,...routing}=DEFAULT_SEATS_CONFIG.routing;
  const seats=kind==='old-tiers'?{gatekeeper,reviewer,routing:{important_deep:['worker'],simple_deep:[],important_fast:[],simple_fast:[],frontend:['worker']}}
    :{gatekeeper,reviewer,workers:{},routing:{...routing,...(kind==='mode-hyper'?{mode:'hyper',hyper:{}}:{})}};
  const original=JSON.stringify({seats,other:'keep'}); writeFileSync(path,original);
  expect(checkSeats(env).detail).toContain('seats_config_migration_required');
  expect(verifySeatsConfiguration(env).status).toBe('skipped');
  expect(planCleanReinstall(env)).toEqual([`${path}#retired-seats`]);
  const result=cleanReinstall(env);
  expect(readFileSync(join(result.archived!,'config-before-seat-retirement.json'),'utf8')).toBe(original);
  expect(JSON.parse(readFileSync(path,'utf8'))).toEqual({other:'keep'});
  expect(()=>decodeEffectiveSeats(JSON.parse(readFileSync(path,'utf8')),false)).not.toThrow();
  expect(planCleanReinstall(env)).toEqual([]);
}));

test.each(['gemini-app/gemini-neon','magpie/google/gemini-4-neon'])('retired base Pi alias is reset and the complete runtime config succeeds (%s)',model=>fixture((env,path)=>{
  const active=DEFAULT_SEATS_CONFIG;
  const config={seats:{...active,reviewer:{...active.reviewer,runtime:'pi',model}},other:'keep'};
  const original=JSON.stringify(config);writeFileSync(path,original);
  expect(checkSeats(env).detail).toContain('seats_config_migration_required');
  expect(planCleanReinstall(env)).toEqual([`${path}#retired-seats`]);
  const result=cleanReinstall(env);
  expect(readFileSync(join(result.archived!,'config-before-seat-retirement.json'),'utf8')).toBe(original);
  expect(checkSeats(env).status).toBe('ok');
  expect(readSeatsConfiguration(env).seats.reviewer).toEqual(active.reviewer);
  expect(planCleanReinstall(env)).toEqual([]);
}));

test('retired overrides reset consistently; current explicit override survives without retired note',()=>fixture((env,path)=>{
  const active=DEFAULT_SEATS_CONFIG;
  const route={runtime:'claude',model:'opus',effort:'high',authorized_at:'2026-01-01T00:00:00.000Z'};
  const original=JSON.stringify({seats:active,seat_overrides:{advisor:route,'gatekeeper-deep':route,reviewer:{...route,instruction:'retired'}},other:'keep'});
  writeFileSync(path,original);
  expect(checkSeats(env).detail).toContain('seats_config_migration_required');
  expect(planCleanReinstall(env)).toEqual([`${path}#retired-seats`]);
  const result=cleanReinstall(env);
  expect(readFileSync(join(result.archived!,'config-before-seat-retirement.json'),'utf8')).toBe(original);
  expect(JSON.parse(readFileSync(path,'utf8')).seat_overrides).toEqual({reviewer:route});
  expect(checkSeats(env).status).toBe('ok');
  expect(planCleanReinstall(env)).toEqual([]);
}));

test('old layout marker with explicit invalid current field is not disposable',()=>fixture((env,path)=>{
  const active=DEFAULT_SEATS_CONFIG;
  const {claude_saving_below_remaining:_remaining,...routing}=active.routing;
  const config={seats:{...active,reviewer:{...active.reviewer,runtime:'unknown'},routing:{...routing,mode:'hyper'}}};
  const original=JSON.stringify(config);writeFileSync(path,original);
  expect(checkSeats(env).detail).toContain('seats.reviewer.runtime');
  expect(verifySeatsConfiguration(env).status).toBe('failed');
  expect(planCleanReinstall(env)).toEqual([]);
  expect(readFileSync(path,'utf8')).toBe(original);
}));

test('invalid current override is not hidden by an unrelated old seat field',()=>fixture((env,path)=>{
  const active=DEFAULT_SEATS_CONFIG;
  const config={seats:{...active,reviewer:{...active.reviewer,fleet:[]}},seat_overrides:{reviewer:{runtime:'unknown',model:'opus',effort:'high',authorized_at:'2026-01-01T00:00:00.000Z'}}};
  const original=JSON.stringify(config);writeFileSync(path,original);
  expect(checkSeats(env).detail).toContain('seat_overrides.reviewer.runtime');
  expect(verifySeatsConfiguration(env).status).toBe('failed');
  expect(planCleanReinstall(env)).toEqual([]);
  expect(readFileSync(path,'utf8')).toBe(original);
}));
