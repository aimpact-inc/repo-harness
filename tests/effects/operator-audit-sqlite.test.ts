import { sha256Hex } from '../../src/core/evidence/sha256';
import { acquireExclusiveDirectoryLock } from '../../src/effects/locking/exclusive-directory-lock';
import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { appendSqliteAuditIntent, appendSqliteAuditResult, activateAuditSqlite, readSqliteAuditRequest, readSqlitePmAuditScope } from '../../src/effects/operator/operator-audit-sqlite';
import { runOperatorWrite } from '../../src/effects/operator/write-run';
import { prepareOperatorStateDir, type OperatorWriteIntentRecordV1, type OperatorWriteResultRecordV1 } from '../../src/effects/operator/write-audit';

test('global request binding, exact result, unresolved intent, indexed isolated scope and legacy refusal',()=>{
  const root=mkdtempSync(join(tmpdir(),'rh-audit-sqlite-'));
  const path=join(root,'audit.sqlite'), legacy=join(root,'audit.jsonl');
  const make=(project:string,attempt:string):OperatorWriteIntentRecordV1=>({
    protocol:1,phase:'intent',recorded_at:new Date().toISOString(),
    request_id:randomUUID(),operation:'pm_dispatch_issue',target:`pm_tool:${project}:${attempt}`,binding_sha256:'a'.repeat(64),
  });
  const complete=(record:OperatorWriteIntentRecordV1):OperatorWriteResultRecordV1=>({
    protocol:1,phase:'result',recorded_at:new Date().toISOString(),request_id:record.request_id,binding_sha256:record.binding_sha256,
    status:200,body:{effect:'resolved',references:['https://github.com/example/repo/issues/1#issuecomment-2']},
  });
  const a=randomUUID(), b=randomUUID();
  const first=make('project-a',a), second=make('project-b',b), pending=make('project-b',b);
  try {
    expect(()=>readSqliteAuditRequest(path,first.request_id)).toThrow();
    expect(()=>activateAuditSqlite(path,false,true)).toThrow();
    expect(()=>activateAuditSqlite(path,true)).toThrow();
    activateAuditSqlite(path,true,true);
    expect(readFileSync(legacy,'utf8')).toMatch(/^RH SQLite audit authority/);
    expect(()=>activateAuditSqlite(path,true)).toThrow();
    expect(readSqliteAuditRequest(path,first.request_id)).toEqual({intent:null,result:null});
    appendSqliteAuditIntent(path,first);
    appendSqliteAuditIntent(path,second);
    appendSqliteAuditIntent(path,pending);
    expect(()=>appendSqliteAuditIntent(path,{...second,request_id:first.request_id})).toThrow();
    expect(()=>appendSqliteAuditResult(path,{...complete(first),binding_sha256:'b'.repeat(64)})).toThrow();
    expect(()=>appendSqliteAuditResult(path,{...complete(first),request_id:randomUUID()})).toThrow();
    appendSqliteAuditResult(path,complete(first));
    const receipt=complete(second);
    appendSqliteAuditResult(path,receipt);
    expect(()=>appendSqliteAuditResult(path,receipt)).toThrow();
    expect(readSqliteAuditRequest(path,second.request_id)).toEqual({intent:second,result:receipt});
    expect(readSqliteAuditRequest(path,pending.request_id)).toEqual({intent:pending,result:null});
    // Only project A's known row has a malformed logical payload. This is not a physical DB corruption.
    const db=new Database(path,{create:false});
    try {db.query('UPDATE audit_request SET result=? WHERE request_id=?').run('{broken',first.request_id);}finally{db.close();}
    expect(()=>readSqlitePmAuditScope(path,{project:'project-a',attempt:a})).toThrow();
    expect(readSqlitePmAuditScope(path,{project:'project-b',attempt:b})).toEqual([{intent:second,result:receipt},{intent:pending,result:null}]);
    expect(readSqlitePmAuditScope(path,{project:'project-b',operation:'pm_dispatch_issue'})).toHaveLength(2);
    writeFileSync(legacy,'{unknown historical effect\n');
    expect(()=>readSqlitePmAuditScope(path,{project:'project-b',attempt:b})).toThrow();
    expect(()=>activateAuditSqlite(join(root,'other.sqlite'),true)).toThrow();
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('strict offline legacy import, permanently fences old reader, preserves unresolved and exact bytes',()=>{
  const root=mkdtempSync(join(tmpdir(),'rh-audit-cutover-'));
  const path=join(root,'audit.sqlite'), old=join(root,'audit.jsonl'), archive=join(root,'audit.legacy.jsonl');
  const intent=(id:string):OperatorWriteIntentRecordV1=>({protocol:1,phase:'intent',recorded_at:'2027-01-01T00:00:00Z',request_id:id,operation:'pm_dispatch_issue',target:`pm_tool:project:${randomUUID()}`,binding_sha256:'a'.repeat(64)});
  const first=intent(randomUUID()), pending=intent(randomUUID());
  const result:OperatorWriteResultRecordV1={protocol:1,phase:'result',recorded_at:'2027-01-01T00:01:00Z',request_id:first.request_id,binding_sha256:first.binding_sha256,status:200,body:{effect:'resolved',references:['a']}};
  const bytes=Buffer.from([first,pending,result].map(record=>JSON.stringify(record)).join('\n')+'\n');
  try{
    writeFileSync(old,bytes);
    expect(()=>activateAuditSqlite(path,false)).toThrow();
    const receipt=activateAuditSqlite(path,true);
    expect(receipt).toMatchObject({records:3,requests:2,unresolved:1});
    expect(readFileSync(archive)).toEqual(bytes);
    expect(readSqliteAuditRequest(path,first.request_id)).toEqual({intent:first,result});
    expect(readSqliteAuditRequest(path,pending.request_id)).toEqual({intent:pending,result:null});
    expect(readFileSync(old,'utf8')).toMatch(/^RH SQLite audit authority/);
    // The legacy low-level append is only called after legacy lookup succeeds.
    // Even if a stale writer attempts result append directly after handoff, marker mutation is detected.
    writeFileSync(old,readFileSync(old,'utf8')+JSON.stringify(result)+'\n');
    expect(()=>readSqliteAuditRequest(path,first.request_id)).toThrow();
    expect(readFileSync(archive)).toEqual(bytes);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('malformed, duplicate, out-of-order, mismatch, torn legacy and interrupted activation refuse without altering old bytes',()=>{
  const first:OperatorWriteIntentRecordV1={protocol:1,phase:'intent',recorded_at:'now',request_id:randomUUID(),operation:'pm_dispatch_issue',target:`pm_tool:project:${randomUUID()}`,binding_sha256:'a'.repeat(64)};
  const result:OperatorWriteResultRecordV1={protocol:1,phase:'result',recorded_at:'later',request_id:first.request_id,binding_sha256:first.binding_sha256,status:200,body:{effect:'resolved'}};
  const lines=(...records:unknown[])=>records.map(record=>JSON.stringify(record)).join('\n')+'\n';
  for(const oldText of ['{malformed\n',lines(first,first),lines(result,first),lines(first,{...result,binding_sha256:'b'.repeat(64)}),lines(first,result,result),JSON.stringify(first), lines(first).replace('"protocol":1','"protocol":1,"protocol":1'),lines(first,result).replace('"effect":"resolved"','"effect":"resolved","bad":1e999')]) {
    const root=mkdtempSync(join(tmpdir(),'rh-audit-strict-'));
    try{
      const path=join(root,'audit.sqlite'),old=join(root,'audit.jsonl');
      writeFileSync(old,oldText);
      expect(()=>activateAuditSqlite(path,true)).toThrow();
      expect(readFileSync(old,'utf8')).toBe(oldText);
      expect(()=>readSqliteAuditRequest(path,first.request_id)).toThrow();
    }finally{rmSync(root,{recursive:true,force:true});}
  }
  const root=mkdtempSync(join(tmpdir(),'rh-audit-interrupted-'));
  try{
    const path=join(root,'audit.sqlite'),old=join(root,'audit.jsonl'), archive=join(root,'audit.legacy.jsonl');
    writeFileSync(old,lines(first));
    writeFileSync(archive,lines(first)); // crash before marker swap: original remains readable
    expect(()=>activateAuditSqlite(path,true)).toThrow();
    expect(readFileSync(old,'utf8')).toBe(lines(first));
    expect(()=>readSqliteAuditRequest(path,first.request_id)).toThrow();
    writeFileSync(old,'RH SQLite audit authority v1: '+randomUUID()+'\n'); // crash after marker swap
    expect(readFileSync(old,'utf8')).toMatch(/^RH SQLite audit authority/);
    expect(()=>readSqliteAuditRequest(path,first.request_id)).toThrow();
    expect(()=>activateAuditSqlite(path,true)).toThrow();
    expect(readFileSync(archive,'utf8')).toBe(lines(first));
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('actual new writer refuses unmigrated legacy, then uses activated SQLite authority', async()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-audit-old-writer-'));
  const env={HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:join(home,'rh')};
  let effects=0;
  try{
    const root=prepareOperatorStateDir(env),path=join(root,'audit.sqlite');
    writeFileSync(join(root,'audit.jsonl'),'');
    const response=await runOperatorWrite(randomUUID(),{operation:'settings_agents',target:'config',input:{},execute:async()=>{
      effects++;return {status:200,body:{}};
    }},env);
    expect(response.status).toBe(503);
    expect(effects).toBe(0);
    activateAuditSqlite(path,true);
    const id=randomUUID();
    const operation={operation:'settings_agents',target:'config',input:{},execute:async()=>{
      effects++;return {status:200,body:{result:'exact'}};
    }};
    expect(await runOperatorWrite(id,operation,env)).toEqual({status:200,body:{result:'exact'}});
    expect(await runOperatorWrite(id,operation,env)).toEqual({status:200,body:{result:'exact'}});
    expect(effects).toBe(1);
  }finally{rmSync(home,{recursive:true,force:true});}
});

test('same request UUID cannot execute concurrently against a different actual target',async()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-audit-race-'));
  const env={HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:join(home,'rh')};
  const id=randomUUID();
  activateAuditSqlite(join(prepareOperatorStateDir(env),'audit.sqlite'),true,true);
  let executions=0,release!:()=>void;
  try{
    const hold=new Promise<void>(resolve=>{release=resolve;});
    const first=runOperatorWrite(id,{operation:'test_echo',target:'echo:project-a',input:{},execute:async()=>{
      executions++;await hold;return {status:200,body:{first:true}};
    }},env);
    const second=await runOperatorWrite(id,{operation:'test_echo',target:'echo:project-b',input:{},execute:async()=>{
      executions++;return {status:200,body:{second:true}};
    }},env);
    expect(second.status).toBe(409);
    expect(executions).toBe(1);
    release();
    expect(await first).toEqual({status:200,body:{first:true}});
    expect(executions).toBe(1);
  }finally{release?.();rmSync(home,{recursive:true,force:true});}
});

test('existing account with missing audit remains unknown; only explicit fresh attestation establishes zero history', async()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-audit-missing-'));
  const env={HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:home};
  let effects=0;
  try{
    const root=prepareOperatorStateDir(env),path=join(root,'audit.sqlite');
    writeFileSync(join(home,'registered-repos.json'),'{"version":1}');
    const op={operation:'settings_agents',target:'config',input:{},execute:async()=>{effects++;return {status:200,body:{}};}};
    const id=randomUUID();
    expect((await runOperatorWrite(id,op,env)).status).toBe(503);
    expect(effects).toBe(0);
    expect(()=>activateAuditSqlite(path,true)).toThrow();
    // No assertion that this existing account is fresh: preserve ambiguity.
    expect(()=>readSqliteAuditRequest(path,id)).toThrow();
    const other=mkdtempSync(join(tmpdir(),'rh-audit-confirmed-fresh-'));
    try{
      const otherEnv={HOME:other,USERPROFILE:other,REPO_HARNESS_HOME:other};
      activateAuditSqlite(join(prepareOperatorStateDir(otherEnv),'audit.sqlite'),true,true);
      expect((await runOperatorWrite(id,op,otherEnv)).status).toBe(200);
      expect((await runOperatorWrite(id,op,otherEnv)).status).toBe(200);
      expect(effects).toBe(1);
    }finally{rmSync(other,{recursive:true,force:true});}
  }finally{rmSync(home,{recursive:true,force:true});}
});

test('idle audit lock does not authorize switching while an old admitted action holds its target lock',()=>{
  const root=mkdtempSync(join(tmpdir(),'rh-audit-active-old-')),path=join(root,'audit.sqlite'),old=join(root,'audit.jsonl');
  const record:OperatorWriteIntentRecordV1={protocol:1,phase:'intent',recorded_at:'now',request_id:randomUUID(),operation:'settings_agents',target:'config',binding_sha256:'a'.repeat(64)};
  const original=JSON.stringify(record)+'\n';
  const target=acquireExclusiveDirectoryLock(root,'locks/target-'+sha256Hex('config').slice(0,32),{waitTimeoutMs:50});
  try{
    writeFileSync(old,original);
    // The audit lock can be acquired here, but action still runs under a target lock.
    expect(()=>activateAuditSqlite(path,true)).toThrow();
    expect(readFileSync(old,'utf8')).toBe(original);
    target.release();
    const receipt=activateAuditSqlite(path,true);
    expect(receipt.unresolved).toBe(1);
    expect(readSqliteAuditRequest(path,record.request_id)).toEqual({intent:record,result:null});
  }finally{target.release();rmSync(root,{recursive:true,force:true});}
});

test('real hot rollback journal is recovered on admission read without fabricating a receipt or replaying intent',async()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-audit-hot-journal-'));
  const env={HOME:home,USERPROFILE:home,REPO_HARNESS_HOME:home};
  const path=join(prepareOperatorStateDir(env),'audit.sqlite');
  const id=randomUUID(),pendingId=randomUUID();
  let executions=0;
  try {
    activateAuditSqlite(path,true,true);
    const completed={operation:'settings_agents',target:'config',input:{version:1},execute:async()=>{
      executions++;return {status:200,body:{actual:'committed'}};
    }};
    expect(await runOperatorWrite(id,completed,env)).toEqual({status:200,body:{actual:'committed'}});
    const pending={operation:'settings_agents',target:'config',input:{version:2},execute:async()=>{
      executions++;throw new Error('unknown effect');
    }};
    expect((await runOperatorWrite(pendingId,pending,env)).status).toBe(409);
    const before=readSqliteAuditRequest(path,id),beforePending=readSqliteAuditRequest(path,pendingId);
    expect(beforePending.result).toBeNull();
    // SQLite must genuinely spill uncommitted pages to disk before abrupt death,
    // producing a hot rollback journal rather than a transaction that never wrote.
    const script=`
      import { Database } from 'bun:sqlite';
      const db=new Database(${JSON.stringify(path)},{create:false});
      db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=4; PRAGMA cache_spill=ON; BEGIN IMMEDIATE;');
      db.query('UPDATE audit_request SET result=? WHERE request_id=?').run('never a receipt',${JSON.stringify(id)});
      for(let i=0;i<80;i++) db.query('INSERT INTO audit_request(request_id,project,attempt,operation,target,binding,intent) VALUES(?,NULL,NULL,?,?,?,?)').run('uncommitted-'+i,'test_echo','config','a'.repeat(64),'x'.repeat(32768));
      process.kill(process.pid,'SIGKILL');
    `;
    const crashed=Bun.spawnSync([process.execPath,'-e',script],{env});
    expect(crashed.exitCode).not.toBe(0);
    const journal=readFileSync(path+'-journal');
    expect(journal.length).toBeGreaterThan(512);
    expect(journal.subarray(0,8).toString('hex')).toBe('d9d505f920a163d7');
    // The normal public read must activate SQLite's rollback recovery, not create
    // a new empty database or classify pending effects as no-op.
    expect(readSqliteAuditRequest(path,id)).toEqual(before);
    expect(readSqliteAuditRequest(path,pendingId)).toEqual(beforePending);
    expect(await runOperatorWrite(id,completed,env)).toEqual({status:200,body:{actual:'committed'}});
    expect((await runOperatorWrite(pendingId,pending,env)).status).toBe(409);
    expect(executions).toBe(2);
  }finally{rmSync(home,{recursive:true,force:true});}
});
