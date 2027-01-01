import { expect,test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { recordPluginSelection } from '../helpers/install-ownership';

test('local CLI activation requires explicit owner offline attestation and preserves exact legacy account bytes',()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-audit-cli-')),rh=join(home,'rh'),operator=join(rh,'operator');
  const env={...process.env,HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:rh};
  const cli=resolve(import.meta.dir,'../../src/cli/index.ts');
  try {
    mkdirSync(operator,{recursive:true});
    recordPluginSelection(env,['operator']);
    writeFileSync(join(operator,'audit.jsonl'),'');
    const run=(...args:string[])=>spawnSync(process.execPath,[cli,'operator','audit-activate',...args],{env,cwd:home,encoding:'utf8'});
    expect(run().status).not.toBe(0);
    expect(existsSync(join(operator,'audit.sqlite'))).toBe(false);
    expect(run('--attest-all-old-writers-stopped','--attest-new-account-no-prior-audit').status).not.toBe(0);
    const activated=run('--attest-all-old-writers-stopped');
    expect(activated.status).toBe(0);
    expect(JSON.parse(activated.stdout)).toMatchObject({ok:true,records:0,requests:0,unresolved:0});
    expect(readFileSync(join(operator,'audit.legacy.jsonl'),'utf8')).toBe('');
    expect(readFileSync(join(operator,'audit.jsonl'),'utf8')).toMatch(/^RH SQLite audit authority v1:/);
    expect(run('--attest-all-old-writers-stopped').status).not.toBe(0);
  }finally{rmSync(home,{recursive:true,force:true});}
});

test('missing legacy requires explicit fresh-account attestation',()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-audit-cli-fresh-')),rh=join(home,'rh');
  const env={...process.env,HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:rh};
  const cli=resolve(import.meta.dir,'../../src/cli/index.ts');
  try{
    recordPluginSelection(env,['operator']);
    const run=(...args:string[])=>spawnSync(process.execPath,[cli,'operator','audit-activate',...args],{env,cwd:home,encoding:'utf8'});
    expect(run('--attest-all-old-writers-stopped').status).not.toBe(0);
    const activated=run('--attest-all-old-writers-stopped','--attest-new-account-no-prior-audit');
    expect(activated.status).toBe(0);
    expect(JSON.parse(activated.stdout)).toMatchObject({ok:true,source_sha256:null,records:0,requests:0});
  }finally{rmSync(home,{recursive:true,force:true});}
});
