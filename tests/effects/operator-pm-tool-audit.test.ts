import { activateFreshAuditFixture } from '../helpers/read-operator-audit';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pmToolTarget, priorDispatchClaimProofs, priorDispatchIssueCandidates, readDispatchProofSnapshot, readPmToolEffects } from '../../src/effects/operator/pm-tool-audit';
import { operatorAuditPath } from '../../src/effects/operator/write-audit';
import { appendSqliteAuditIntent,appendSqliteAuditResult,readSqlitePmAuditScope } from '../../src/effects/operator/operator-audit-sqlite';

test('indexed PM proofs: exact request, scoped corruption isolation, immutable one-read observation', () => {
  const root=mkdtempSync(join(tmpdir(),'rh-pm-audit-index-'));
  try {
    const env={HOME:root,USERPROFILE:root,REPO_HARNESS_HOME:join(root,'rh')};
    const path=operatorAuditPath(env);
    activateFreshAuditFixture(env);
    const attempt=randomUUID(),other=randomUUID();
    const at='2027-01-01T00:00:00.000Z',binding='a'.repeat(64);
    const url='https://github.com/example/repo/issues/7#issuecomment-1';
    const write=(project:string,turn:string,refs:readonly string[]|null)=>{
      const id=randomUUID();
      appendSqliteAuditIntent(path,{protocol:1,phase:'intent',recorded_at:at,request_id:id,operation:'pm_dispatch_issue',target:pmToolTarget(project,turn),binding_sha256:binding});
      if(refs)appendSqliteAuditResult(path,{protocol:1,phase:'result',recorded_at:at,request_id:id,binding_sha256:binding,status:200,body:{effect:refs.length?'resolved':'none',references:[...refs]}});
      return id;
    };
    expect(priorDispatchIssueCandidates('empty','example/repo',env)).toEqual(new Set());
    expect(readPmToolEffects('empty',attempt,env)).toEqual({kind:'none'});
    const foreign=write('other',other,[]);
    for(let i=0;i<50;i++)write('other',other,[]);
    write('project',attempt,[url]);write('project',attempt,[]);
    expect(readPmToolEffects('project',attempt,env)).toEqual({kind:'resolved',references:[url]});
    expect(readPmToolEffects('other',other,env)).toEqual({kind:'none'});
    expect(priorDispatchIssueCandidates('project','example/repo',env)).toEqual(new Set([7]));
    let reads=0;
    const snapshot=readDispatchProofSnapshot('project',env,(actualPath,query)=>{
      reads++;
      expect(actualPath).toBe(path);
      expect(query).toEqual({project:'project',operation:'pm_dispatch_issue'});
      return readSqlitePmAuditScope(actualPath,query);
    })!;
    expect(snapshot.issueCandidates('example/repo')).toEqual(new Set([7]));
    expect(snapshot.issueCandidates('foreign/repo')).toEqual(new Set());
    const absent='https://github.com/example/repo/issues/8#issuecomment-2';
    expect(snapshot.hasAnyClaim([absent,url])).toBe(true);
    expect(snapshot.hasAnyClaim([absent])).toBe(false);
    expect(snapshot.hasAnyClaim([])).toBe(false);
    expect(snapshot.hasAnyClaim([url,url])).toBe(true);
    expect(snapshot.claimProofs([absent,url])).toBeNull();
    expect(snapshot.claimProofs([url,url])).toBeNull();
    for(let i=0;i<40;i++)expect(snapshot.claimProofs([url])).toEqual([{claim_url:url,attempt_id:attempt}]);
    expect(reads).toBe(1);
    write('project',other,[url]);
    expect(readDispatchProofSnapshot('project',env)?.hasAnyClaim([url])).toBe(false);
    expect(priorDispatchClaimProofs('project',[url],env)).toBeNull();
    expect(snapshot.hasAnyClaim([url])).toBe(true);
    expect(reads).toBe(1);
    write('project',attempt,null);
    expect(readPmToolEffects('project',attempt,env)).toEqual({kind:'unknown',references:[url]});
    // Malformed logical payload is scoped by independently persisted provenance.
    const db=new Database(path,{create:false});
    try{
      db.query('UPDATE audit_request SET result=? WHERE request_id=?').run('{malformed',foreign);
      expect(JSON.stringify(db.query('EXPLAIN QUERY PLAN SELECT result FROM audit_request WHERE project=? AND attempt=?').all('project',attempt))).toContain('audit_project_attempt');
      expect(JSON.stringify(db.query('EXPLAIN QUERY PLAN SELECT result FROM audit_request WHERE project=? AND operation=?').all('project','pm_dispatch_issue'))).toContain('audit_project_operation');
    }finally{db.close();}
    expect(readPmToolEffects('other',other,env)).toEqual({kind:'unknown',references:[]});
    expect(readPmToolEffects('project',other,env)).toEqual({kind:'resolved',references:[url]});
    expect(readPmToolEffects('project',attempt,env)).toEqual({kind:'unknown',references:[url]});
    expect(priorDispatchIssueCandidates('other','example/repo',env)).toBeNull();
    expect(priorDispatchIssueCandidates('project','example/repo',env)).toEqual(new Set());
    // Reappearance of the old authority cannot be scoped: fail closed account-wide.
    appendFileSync(join(path,'..','audit.jsonl'),'{malformed}\n');
    expect(readPmToolEffects('project',attempt,env)).toEqual({kind:'unknown',references:[]});
    expect(priorDispatchIssueCandidates('project','example/repo',env)).toBeNull();
  } finally {rmSync(root,{recursive:true,force:true});}
});
