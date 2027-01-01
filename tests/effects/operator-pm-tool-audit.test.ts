import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pmToolTarget, priorDispatchClaimProofs, priorDispatchIssueCandidates, readDispatchProofSnapshot, readPmToolEffects } from '../../src/effects/operator/pm-tool-audit';
import { operatorAuditPath, readOperatorAuditRecords, type OperatorAuditRecordV1 } from '../../src/effects/operator/write-audit';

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
    let reads=0;
    const snapshot=readDispatchProofSnapshot('project',env,actualPath=>{
      reads++;
      expect(actualPath).toBe(path);
      return readOperatorAuditRecords(actualPath);
    })!;
    expect(snapshot.issueCandidates('example/repo')).toEqual(new Set([7]));
    expect(snapshot.issueCandidates('foreign/repo')).toEqual(new Set());
    const absent='https://github.com/example/repo/issues/8#issuecomment-2';
    // Wake hints retain singleton-any semantics, not the bundle all rule.
    expect(snapshot.hasAnyClaim([absent,url])).toBe(true);
    expect(snapshot.hasAnyClaim([absent])).toBe(false);
    expect(snapshot.hasAnyClaim([])).toBe(false);
    expect(snapshot.hasAnyClaim([url,url])).toBe(true);
    expect(snapshot.claimProofs([absent,url])).toBeNull();
    expect(snapshot.claimProofs([url,url])).toBeNull();
    for(let i=0;i<40;i++) expect(snapshot.claimProofs([url])).toEqual([{claim_url:url,attempt_id:attempt}]);
    expect(reads).toBe(1);
    write(...own,intent('second','project',other),result('second',[url]));
    expect(readDispatchProofSnapshot('project',env)?.hasAnyClaim([url])).toBe(false);
    expect(priorDispatchClaimProofs('project',[url],env)).toBeNull(); // standalone is fresh
    expect(snapshot.hasAnyClaim([url])).toBe(true); // only the captured cycle
    expect(reads).toBe(1);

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
    expect(readDispatchProofSnapshot('project',env)).toBeNull();
  } finally { rmSync(root,{recursive:true,force:true}); }
});
