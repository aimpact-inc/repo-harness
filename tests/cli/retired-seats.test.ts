import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanReinstall, planCleanReinstall } from '../../src/cli/installer/clean-reinstall';
import { verifySeatsConfiguration } from '../../src/cli/commands/global-runtime/configuration';
import { DEFAULT_SEATS_CONFIG, decodeSeatsConfig, currentSeatsConfig } from '../../src/core/board/seats-settings';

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
  const active={...currentSeatsConfig(DEFAULT_SEATS_CONFIG), reviewer:{...DEFAULT_SEATS_CONFIG.reviewer, effort:'high'}};
  const original=JSON.stringify({seats:{...active, reviewer:{...active.reviewer,fleet:['retired']}, orchestrator:{uninterpreted:'old'}, routing:{...active.routing,low_quota_explorer:true}},other:'keep'});
  writeFileSync(path,original);
  const result=cleanReinstall(env);
  expect(readFileSync(join(result.archived!,'config-before-seat-retirement.json'),'utf8')).toBe(original);
  const next=JSON.parse(readFileSync(path,'utf8'));
  expect(next).toEqual({seats:active,other:'keep'});
  expect(currentSeatsConfig(decodeSeatsConfig(next.seats))).toEqual(active);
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
  const active=currentSeatsConfig(DEFAULT_SEATS_CONFIG);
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
test.each(['old-field','retired-model'] as const)('invalid current path remains diagnosed even with recognized obsolete seats (%s)',kind=>fixture((env,path)=>{
  const active=currentSeatsConfig(DEFAULT_SEATS_CONFIG);
  const reviewer={...active.reviewer,runtime:'unknown',...(kind==='old-field'?{fleet:[]}: {})};
  const gatekeeper=kind==='retired-model'?{...active.gatekeeper,runtime:'codex',model:'gpt-6.2-sol'}:active.gatekeeper;
  const config={seats:{...active,reviewer,gatekeeper},other:'keep'};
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
