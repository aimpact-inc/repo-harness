import { Database } from 'bun:sqlite';
import { existsSync,realpathSync } from 'node:fs';
import { isAbsolute,relative,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { decodeAuditRecord,operatorAuditPathIn,operatorStateDir,prepareOperatorStateDir,type OperatorAuditRecordV1 } from '../../src/effects/operator/write-audit';
import { activateAuditSqlite } from '../../src/effects/operator/operator-audit-sqlite';

/** Test-only inspection, never a runtime account-wide query. */
export function readOperatorAuditRecords(path:string):OperatorAuditRecordV1[] {
  if(!existsSync(path)) return [];
  const db=new Database(path,{readonly:true,create:false});
  try{
    return db.query<{intent:string;result:string|null},[]>('SELECT intent,result FROM audit_request ORDER BY rowid').all()
      .flatMap(row=>[decodeAuditRecord(JSON.parse(row.intent)),...(row.result?[decodeAuditRecord(JSON.parse(row.result))]:[])]);
  }finally{db.close();}
}

/** Actual explicit activation of an isolated synthetic account, never real state. */
export function activateFreshAuditFixture(env:NodeJS.ProcessEnv):void {
  const inside=(base:string,path:string)=>{
    const rel=relative(base,path);
    return !!rel&&!rel.startsWith('..')&&!isAbsolute(rel);
  };
  const lexical=resolve(operatorStateDir(env)),temp=resolve(tmpdir()),canonicalTemp=realpathSync(temp);
  if(!inside(temp,lexical)&&!inside(canonicalTemp,lexical)) throw Error('audit fixture requires an isolated temporary account');
  const root=prepareOperatorStateDir(env);
  if(!inside(canonicalTemp,root)) throw Error('audit fixture requires an isolated temporary account');
  activateAuditSqlite(operatorAuditPathIn(root),true,true);
}
