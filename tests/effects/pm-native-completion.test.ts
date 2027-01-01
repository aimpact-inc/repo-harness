import { expect,test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { MailboxStore,type PmInputRow } from '../../src/effects/board/mailbox-store';
import { canonicalize } from '../../src/core/evidence/canonical-json';

test('exact native completion milestone appends once, rejects every stale binding, and has no settlement authority',()=>{
  const root=mkdtempSync(join(tmpdir(),'rh-native-completion-'));
  const path=join(root,'mailbox.sqlite');
  let store=new MailboxStore(path);
  try{
    const scope={repository_id:'101',pm_id:'pm',repo_key:'clone',config_revision:'sha256:'+'a'.repeat(64)};
    const id=randomUUID(),attempt=randomUUID(),at='2027-01-01T00:00:00.000Z';
    expect(store.acceptPmInput(scope,id,canonicalize({text:'Fixture',quotes:[]}),at)).not.toBeNull();
    // Existing DB before this additive schema feature: the constructor creates
    // only the new table; it must not manufacture evidence for old data.
    store.close();
    const old=new Database(path);
    try{old.exec('DROP TABLE pm_native_completions');}finally{old.close();}
    store=new MailboxStore(path);
    const claim=store.claimPmInput(scope,attempt)!;
    expect(store.readPmNativeCompletion(claim)).toBeNull();
    const mismatches:Partial<PmInputRow>[]=[
      {seq:claim.seq+1},{repository_id:'202'},{pm_id:'other'},{repo_key:'other-clone'},{config_revision:'sha256:'+'b'.repeat(64)},
      {request_id:randomUUID()},{attempt_id:randomUUID()},{attempt_id:null},{payload_sha256:'sha256:'+'c'.repeat(64)},
      {payload:'changed'},{state:'unknown'},{state:'queued'},
    ];
    for(const change of mismatches){
      const stale={...claim,...change};
      expect(store.recordPmNativeCompletion(stale,at)).toBe(false);
      expect(store.readPmNativeCompletion(claim)).toBeNull();
    }
    expect(store.recordPmNativeCompletion(claim,at)).toBe(true);
    const fact=store.readPmNativeCompletion(claim)!;
    expect(fact).toEqual({seq:claim.seq,repository_id:scope.repository_id,pm_id:scope.pm_id,repo_key:scope.repo_key,
      config_revision:scope.config_revision,request_id:id,attempt_id:attempt,payload_sha256:claim.payload_sha256,observed_at:at});
    expect(store.recordPmNativeCompletion(claim,'2027-01-01T00:00:01.000Z')).toBe(true);
    expect(store.readPmNativeCompletion(claim)).toEqual(fact);
    for(const change of mismatches.slice(0,9))expect(store.readPmNativeCompletion({...claim,...change})).toBeNull();
    expect(store.readPmInput(scope,id)?.state).toBe('running');
    expect(store.settlePmInput(scope,id,attempt,{state:'unknown',reason:'project_effect_unknown',cleanup:'confirmed'})).toBe(true);
    expect(store.recordPmNativeCompletion(claim,at)).toBe(false);
    expect(store.readPmNativeCompletion(claim)).toEqual(fact);
    expect(store.claimPmInput(scope,randomUUID())).toBeNull();

    const other={...scope,repository_id:'202',repo_key:'other-clone'};
    const otherId=randomUUID(),otherAttempt=randomUUID();
    expect(store.acceptPmInput(other,otherId,canonicalize({text:'Other project',quotes:[]}),at)).not.toBeNull();
    const completed=store.claimPmInput(other,otherAttempt)!;
    expect(store.recordPmNativeCompletion(completed,at)).toBe(true);
    const result={state:'completed',reply:'Done.',cleanup:'confirmed',effects:{kind:'none'},distillation:{kind:'no_change'}} as const;
    expect(store.settlePmInput(other,otherId,randomUUID(),result)).toBe(false);
    expect(store.readPmNativeCompletion(completed)).not.toBeNull();
    expect(store.settlePmInput(other,otherId,otherAttempt,result)).toBe(true);
    expect(store.readPmNativeCompletion(completed)).toBeNull();
    expect(store.readPmInput(other,otherId)?.settlement).toEqual(result);
    expect(store.settlePmInput(other,otherId,otherAttempt,result)).toBe(true);
    expect(store.readPmNativeCompletion(completed)).toBeNull();
    expect(store.readPmNativeCompletion(claim)).toEqual(fact);
    const verify=new Database(path);
    try{
      const count=(seq:number)=>verify.query<{n:number},[number]>('SELECT count(*) AS n FROM pm_native_completions WHERE seq=?').get(seq)?.n;
      expect(count(completed.seq)).toBe(0);
      expect(count(claim.seq)).toBe(1);
      // An actual statement-level disposal failure must never block a normal
      // settlement. The completed row's redundant residue is not presented as
      // an unresolved diagnostic.
      const newId=randomUUID(),newAttempt=randomUUID();
      expect(store.acceptPmInput(other,newId,canonicalize({text:'Cleanup statement fails',quotes:[]}),at)).not.toBeNull();
      const newClaim=store.claimPmInput(other,newAttempt)!;
      expect(store.recordPmNativeCompletion(newClaim,at)).toBe(true);
      verify.exec("CREATE TRIGGER fixture_disposal_failure BEFORE DELETE ON pm_native_completions BEGIN SELECT RAISE(ABORT,'fixture disposal failure'); END");
      expect(store.settlePmInput(other,newId,newAttempt,result)).toBe(true);
      expect(store.readPmInput(other,newId)?.settlement).toEqual(result);
      expect(store.readPmNativeCompletion(newClaim)).toBeNull();
      expect(count(newClaim.seq)).toBe(1);
      expect(count(claim.seq)).toBe(1);
      expect(store.acceptPmInput(other,randomUUID(),canonicalize({text:'Next',quotes:[]}),at)).not.toBeNull();
      expect(store.claimPmInput(other,randomUUID())).not.toBeNull();
    }finally{verify.close();}
  }finally{store.close();rmSync(root,{recursive:true,force:true});}
});
