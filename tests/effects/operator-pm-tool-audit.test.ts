import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pmToolTarget, priorDispatchIssueCandidates, readPmToolEffects } from '../../src/effects/operator/pm-tool-audit';
import { operatorAuditPath, type OperatorAuditRecordV1 } from '../../src/effects/operator/write-audit';

test('audit effect index preserves exact matching, duplicate ambiguity and full-log validation', () => {
  const root=mkdtempSync(join(tmpdir(),'rh-pm-audit-index-'));
  try {
    const env={HOME:root,USERPROFILE:root,REPO_HARNESS_HOME:join(root,'rh')};
    const path=operatorAuditPath(env);
    const attempt='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',other='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const at='2027-01-01T00:00:00.000Z',binding='a'.repeat(64);
    const url='https://github.com/example/repo/issues/7#issuecomment-1';
    const intent=(id:string,project:string,turn=attempt):OperatorAuditRecordV1=>({protocol:1,phase:'intent',recorded_at:at,request_id:id,operation:'pm_dispatch_issue',target:pmToolTarget(project,turn),binding_sha256:binding});
    const result=(id:string,refs:readonly string[],digest=binding):OperatorAuditRecordV1=>({protocol:1,phase:'result',recorded_at:at,request_id:id,binding_sha256:digest,status:200,body:{effect:refs.length?'resolved':'none',references:[...refs]}});
    const write=(...records:OperatorAuditRecordV1[])=>writeFileSync(path,records.map(record=>JSON.stringify(record)).join('\n')+'\n');
    expect(priorDispatchIssueCandidates('empty','example/repo',env)).toEqual(new Set());
    expect(readPmToolEffects('empty',attempt,env)).toEqual({kind:'none'});
    mkdirSync(dirname(path),{recursive:true});
    const foreign=Array.from({length:500},(_,i)=>[intent('foreign-'+i,'other',other),result('foreign-'+i,[])]).flat();
    const own=[intent('own','project'),result('own',[url]),intent('no-op','project'),result('no-op',[])];
    write(...foreign,...own);
    expect(readPmToolEffects('project',attempt,env)).toEqual({kind:'resolved',references:[url]});
    expect(readPmToolEffects('other',other,env)).toEqual({kind:'none'});
    expect(priorDispatchIssueCandidates('project','example/repo',env)).toEqual(new Set([7]));
    write(...own,result('own',[url]));
    expect(readPmToolEffects('project',attempt,env)).toEqual({kind:'unknown',references:[]});
    write(...own,intent('own','project'));
    expect(readPmToolEffects('project',attempt,env)).toEqual({kind:'unknown',references:[]});
    write(...own,intent('own','other',other));
    expect(readPmToolEffects('project',attempt,env)).toEqual({kind:'unknown',references:[]});
    expect(readPmToolEffects('other',other,env)).toEqual({kind:'unknown',references:[]});
    expect(priorDispatchIssueCandidates('project','example/repo',env)).toEqual(new Set());
    write(result('own',[url]),intent('own','project'));
    expect(readPmToolEffects('project',attempt,env)).toEqual({kind:'unknown',references:[]});
    expect(priorDispatchIssueCandidates('project','example/repo',env)).toEqual(new Set());
    write(...own,intent('missing','project'));
    expect(readPmToolEffects('project',attempt,env)).toEqual({kind:'unknown',references:[url]});
    write(intent('own','project'),result('own',[url],'b'.repeat(64)));
    expect(readPmToolEffects('project',attempt,env)).toEqual({kind:'unknown',references:[]});
    write(...foreign,...own);
    appendFileSync(path,'{malformed}\n');
    // A malformed account-wide record cannot be attributed to either project.
    expect(readPmToolEffects('project',attempt,env)).toEqual({kind:'unknown',references:[]});
    expect(readPmToolEffects('other',other,env)).toEqual({kind:'unknown',references:[]});
    expect(priorDispatchIssueCandidates('project','example/repo',env)).toBeNull();
    expect(priorDispatchIssueCandidates('other','example/repo',env)).toBeNull();
  } finally { rmSync(root,{recursive:true,force:true}); }
});
