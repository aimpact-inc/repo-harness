import { expect,test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { MailboxStore,type PmInputRow,type PmInputScope } from '../../src/effects/board/mailbox-store';
import { canonicalize } from '../../src/core/evidence/canonical-json';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { LEGACY_PM_RECOVERY_PROMPT,pmNoteRequestId,pmWorkRequestId,type PmNoteInput,type PmWorkInput } from '../../src/core/board/mailbox';
import { decodePmInputReceipt,decodePmThreadView,decodePmUnknownDispositionTarget,decodePmUnknownDispositionPreview,PM_UNKNOWN_DISPOSITION,type PmUnknownDispositionTarget,type PmStopTarget } from '../../src/core/board/pm-input-result';
import type { PmApprovalOffer } from '../../src/core/board/pm-native-approval';

const at='2027-01-01T00:00:00.000Z', later='2027-01-02T00:00:00.000Z';
const scope:PmInputScope={repository_id:'101',pm_id:'pm',repo_key:'clone',config_revision:'sha256:'+'a'.repeat(64)};
const other:PmInputScope={...scope,repository_id:'202',repo_key:'other'};
const github='example/repo',reference='https://github.com/example/repo/issues/7#issuecomment-1';
const targetOf=(row:PmInputRow):PmStopTarget=>({target_request_id:row.request_id,expected_seq:row.seq,expected_config_revision:row.config_revision,expected_attempt_id:row.attempt_id});
const decision=(row:PmInputRow,digest:string):PmUnknownDispositionTarget=>({...targetOf(row),expected_attempt_id:row.attempt_id!,expected_sha256:digest,
  kind:PM_UNKNOWN_DISPOSITION,effects_reconciled:true,evidence:[reference],recommendation:'Reviewed the original work; abandon this attempt.'});
const accept=(store:MailboxStore,s:PmInputScope,text='Owner work')=>{
  const id=randomUUID();expect(store.acceptPmInput(s,id,canonicalize({text,quotes:[]}),at)).not.toBeNull();return id;
};
const claim=(store:MailboxStore,s=scope)=>{accept(store,s);return store.claimPmInput(s,randomUUID(),at)!;};

test('native completion can justify only exact typed unknown abandonment, preserving original receipt and next FIFO across restart',()=>{
  const root=mkdtempSync(join(tmpdir(),'rh-unknown-disposition-')),path=join(root,'mailbox.sqlite');
  let store=new MailboxStore(path);
  try{
    const input=claim(store);const following=accept(store,scope,'Next');const otherId=accept(store,other,'Other');
    expect(store.recordPmNativeCompletion(input,at)).toBe(true);
    store.recoverPmInputs();
    const original=store.readPmInput(scope,input.request_id)!;
    expect(original).toMatchObject({state:'unknown',blocked_reason:'outcome_unknown',settlement:{state:'unknown',reason:'supervisor_restart',cleanup:'unknown'}});
    expect(original.settled_at).not.toBeNull();
    const settledAt=Date.parse(original.settled_at!);
    const decisionAt=new Date(settledAt+1).toISOString();
    expect(store.claimPmInput(scope,randomUUID())).toBeNull();
    expect(store.claimPmInput(other,randomUUID())?.request_id).toBe(otherId);
    const preview=store.previewPmUnknownDisposition(scope,github,targetOf(input));
    expect(preview).toMatchObject({state:'ready',cleanup_source:'native_completion'});
    expect(decodePmUnknownDispositionPreview(preview)).toEqual(preview);
    if(preview.state!=='ready')throw Error('fixture preview');
    const exact=decision(input,preview.expected_sha256),operation=randomUUID();
    expect(decodePmUnknownDispositionTarget(exact)).toEqual(exact);
    for(const invalid of [
      {...exact,expected_sha256:'sha256:'+'b'.repeat(64)},{...exact,expected_seq:input.seq+1},
      {...exact,expected_attempt_id:randomUUID()},{...exact,expected_config_revision:'sha256:'+'c'.repeat(64)},
      {...exact,target_request_id:following},{...exact,evidence:['https://github.com/foreign/repo/issues/7']},
      {...exact,evidence:[]},{...exact,effects_reconciled:false},
    ])expect(store.disposePmUnknown(scope,github,operation,invalid as PmUnknownDispositionTarget,decisionAt)).toBeNull();
    expect(store.disposePmUnknown({...scope,pm_id:'foreign'},github,operation,exact,decisionAt)).toBeNull();
    expect(store.disposePmUnknown({...scope,repo_key:'foreign'},github,operation,exact,decisionAt)).toBeNull();
    expect(store.disposePmUnknown(other,github,operation,exact,decisionAt)).toBeNull();
    expect(store.readPmInput(scope,input.request_id)).toEqual(original);
    expect(store.pendingPmInputHeads()).not.toContainEqual({repository_id:scope.repository_id,repo_key:scope.repo_key});
    // Recovery records the real clock, so order decisions against that receipt,
    // not a calendar date that eventually precedes it.
    expect(store.disposePmUnknown(scope,github,operation,exact,new Date(settledAt-1).toISOString())).toBeNull();
    const receipt=store.disposePmUnknown(scope,github,operation,exact,decisionAt);
    expect(receipt).toMatchObject({kind:PM_UNKNOWN_DISPOSITION,effects_reconciled:true,operation_id:operation,cleanup_source:'native_completion',evidence:[reference]});
    const retained=store.readPmInput(scope,input.request_id)!;
    expect(retained.settlement).toEqual(original.settlement);expect(retained.state).toBe('unknown');expect(retained.blocked_reason).toBeNull();
    expect(retained.disposition).toEqual(receipt!);
    expect(decodePmInputReceipt(retained)).toEqual(retained);
    expect(decodePmInputReceipt({...retained,disposition:{...receipt,cleanup_source:'settlement_confirmed'}})).toBeNull();
    expect(decodePmInputReceipt({...retained,state:'completed'})).toBeNull();
    expect(decodePmThreadView(store.readPmThread(scope,null))?.first_unresolved?.request_id).toBe(following);
    expect(store.verifiedPriorPmDispatchClaims(scope,[{claim_url:reference,attempt_id:input.attempt_id!}])).toBe(false);
    expect(store.disposePmUnknown(scope,github,operation,exact,decisionAt)).toEqual(receipt);
    expect(store.disposePmUnknown(scope,github,operation,{...exact,recommendation:'Different'},decisionAt)).toBeNull();
    expect(store.disposePmUnknown(scope,github,randomUUID(),exact,decisionAt)).toBeNull();
    expect(store.readPmUnknownDisposition(scope,input.request_id,operation)).toEqual(receipt);
    expect(store.readPmUnknownDisposition(other,input.request_id,operation)).toBeNull();
    expect(store.readExactPmUnknownDisposition(scope,github,operation,exact)).toEqual(retained);
    expect(store.readExactPmUnknownDisposition(scope,github,operation,{...exact,expected_sha256:'sha256:'+'d'.repeat(64)})).toBeNull();
    expect(store.readExactPmUnknownDisposition(scope,github,operation,{...exact,recommendation:'Changed'})).toBeNull();
    expect(store.readExactPmUnknownDisposition(other,github,operation,exact)).toBeNull();
    expect(store.readExactPmUnknownDisposition(scope,'foreign/repo',operation,exact)).toBeNull();

    store.close();store=new MailboxStore(path);store.recoverPmInputs();
    expect(store.readPmInput(scope,input.request_id)).toEqual(retained);
    expect(store.readPmNativeCompletion(input)).not.toBeNull();
    expect(store.pendingPmInputHeads()).toContainEqual({repository_id:scope.repository_id,repo_key:scope.repo_key});
    expect(store.claimPmInput(scope,randomUUID())?.request_id).toBe(following);
    expect(store.disposePmUnknown(scope,github,operation,exact,decisionAt)).toEqual(receipt);
    // Original settlement is immutable; no completed outcome can be inserted.
    expect(store.settlePmInput(scope,input.request_id,input.attempt_id!,{state:'completed',cleanup:'confirmed',reply:'fake',effects:{kind:'none'},distillation:{kind:'no_change'}})).toBe(false);
  }finally{store.close();rmSync(root,{recursive:true,force:true});}
});

test('immutable confirmed cleanup qualifies but unknown cleanup, unverified sources, unresolved approval and stale head do not',()=>{
  const store=new MailboxStore(':memory:');
  try{
    const input=claim(store);
    expect(store.settlePmInput(scope,input.request_id,input.attempt_id!,{state:'unknown',reason:'project_effect_unknown',cleanup:'confirmed'},at)).toBe(true);
    const preview=store.previewPmUnknownDisposition(scope,github,targetOf(input));
    expect(preview).toMatchObject({state:'ready',cleanup_source:'settlement_confirmed'});
    if(preview.state!=='ready')throw Error('fixture preview');
    expect(store.disposePmUnknown(scope,github,randomUUID(),decision(input,preview.expected_sha256),later)).not.toBeNull();

    const uncertain=claim(store);
    expect(store.settlePmInput(scope,uncertain.request_id,uncertain.attempt_id!,{state:'unknown',reason:'supervisor_restart',cleanup:'unknown'},at)).toBe(true);
    expect(store.previewPmUnknownDisposition(scope,github,targetOf(uncertain))).toEqual({state:'unavailable',reason:'cleanup_unverified'});
    expect(store.disposePmUnknown(scope,github,randomUUID(),decision(uncertain,preview.expected_sha256),later)).toBeNull();
    const behind=accept(store,scope);
    expect(store.previewPmUnknownDisposition(scope,github,{...targetOf(uncertain),target_request_id:behind})).toEqual({state:'unavailable',reason:'not_exact_head'});
  }finally{store.close();}

  for(const special of ['note','legacy','approval']){
    const store=new MailboxStore(':memory:');
    try{
      const id=randomUUID(),payload=special==='note'?canonicalize({source:'note',board_issue:41,note_id:'N1',note_sha256:'sha256:'+'a'.repeat(64)}):
        canonicalize({text:special==='legacy'?LEGACY_PM_RECOVERY_PROMPT:'Owner work',quotes:[]});
      expect(store.acceptPmInput(scope,id,payload,at)).not.toBeNull();
      const row=store.claimPmInput(scope,randomUUID(),at)!;
      if(special==='approval'){
        const offer:PmApprovalOffer={harness:'codex',model:'fixture-model',native_session_sha256:'sha256:'+'b'.repeat(64),native_request_sha256:'sha256:'+'c'.repeat(64),native_seq:10,
          action_sha256:sha256Prefixed('Read sample.txt'),title:'Read example fixture',details:'Read sample.txt',decisions:['allow_once','reject']};
        const opened=store.openPmApproval(row,randomUUID(),offer,at)!;
        expect(store.decidePmApproval(scope,{relay_id:opened.relay_id,attempt_id:row.attempt_id!,native_seq:opened.native_seq,action_sha256:offer.action_sha256,decision:'allow_once'},at)?.state).toBe('deciding');
      }
      expect(store.settlePmInput(scope,id,row.attempt_id!,{state:'unknown',reason:'project_effect_unknown',cleanup:'confirmed'},at)).toBe(true);
      const preview=store.previewPmUnknownDisposition(scope,github,targetOf(row));
      if(special==='legacy'){
        // An actually unknown current SQLite input remains eligible for exact
        // owner disposition, even though the historical command cannot rerun.
        expect(preview).toMatchObject({state:'ready',cleanup_source:'settlement_confirmed'});
        expect(store.claimPmInput(scope,randomUUID())).toBeNull();
        if(preview.state!=='ready')throw Error('fixture preview');
        expect(store.disposePmUnknown(scope,github,randomUUID(),decision(row,preview.expected_sha256),later)).not.toBeNull();
        expect(store.readPmInput(scope,id,row.payload_sha256)?.state).toBe('unknown');
      }else{
        expect(preview).toEqual({state:'unavailable',reason:special==='approval'?'approval_unresolved':'source_unverified'});
        expect(store.claimPmInput(scope,randomUUID())).toBeNull();
      }
    }finally{store.close();}
  }
});

test('changed original settlement after preview or disposition fails exact reconciliation and cannot open FIFO',()=>{
  const root=mkdtempSync(join(tmpdir(),'rh-disposition-drift-')),path=join(root,'mailbox.sqlite');
  const store=new MailboxStore(path);
  try{
    const row=claim(store), next=accept(store,scope,'Later');
    const old={state:'unknown',reason:'project_effect_unknown',cleanup:'confirmed'} as const;
    expect(store.settlePmInput(scope,row.request_id,row.attempt_id!,old,at)).toBe(true);
    const preview=store.previewPmUnknownDisposition(scope,github,targetOf(row));
    if(preview.state!=='ready')throw Error('fixture preview');
    const target=decision(row,preview.expected_sha256),operation=randomUUID();
    const db=new Database(path);
    try{
      const change=(settlement:unknown)=>db.query('UPDATE pm_inputs SET settlement_json=? WHERE seq=?').run(canonicalize(settlement),row.seq);
      change({...old,reason:'settlement_unverified'});
      expect(store.disposePmUnknown(scope,github,operation,target,later)).toBeNull();
      expect(store.claimPmInput(scope,randomUUID())).toBeNull();
      change(old);
      expect(store.disposePmUnknown(scope,github,operation,target,later)).not.toBeNull();
      expect(store.readPmThread(scope,null).first_unresolved?.request_id).toBe(next);
      change({...old,reason:'settlement_unverified'});
      expect(store.readPmUnknownDisposition(scope,row.request_id,operation)).toBeNull();
      expect(store.readPmThread(scope,null).first_unresolved?.request_id).toBe(row.request_id);
      expect(store.pendingPmInputHeads()).toEqual([]);
      expect(store.claimPmInput(scope,randomUUID())).toBeNull();
    }finally{db.close();}
  }finally{store.close();rmSync(root,{recursive:true,force:true});}
});

test('exact note, work and goal follow-up dispositions leave original source unchanged and release only later input',()=>{
  const note:PmNoteInput={source:'note',board_issue:41,note_id:'N1',note_sha256:'sha256:'+'a'.repeat(64)};
  const work:PmWorkInput={source:'work',parent:41,issue:7,pr:9,head_sha:'a'.repeat(40),fact:'checks_green',evidence:{completed_at:at,contexts_sha256:'sha256:'+'b'.repeat(64)}};
  const goal={source:'goal',board_issue:41,report:'https://github.com/example/repo/issues/41#issuecomment-12',goal_sha256:'sha256:'+'d'.repeat(64)};
  const cases=[{payload:note,id:pmNoteRequestId(scope.repository_id,note)},{payload:work,id:pmWorkRequestId(scope.repository_id,work)},{payload:goal,id:randomUUID()}];
  for(const fixture of cases){
    const root=mkdtempSync(join(tmpdir(),'rh-disposition-source-')),path=join(root,'mailbox.sqlite');
    let store=new MailboxStore(path);
    try{
      const payload=canonicalize(fixture.payload),id=fixture.id;
      expect(store.acceptPmInput(scope,id,payload,at)).not.toBeNull();
      const row=store.claimPmInput(scope,randomUUID(),at)!;
      const next=accept(store,scope,'Later');
      expect(store.settlePmInput(scope,id,row.attempt_id!,{state:'unknown',reason:'project_effect_unknown',cleanup:'confirmed'},at)).toBe(true);
      const original=store.readPmInput(scope,id)!,preview=store.previewPmUnknownDisposition(scope,github,targetOf(row));
      if(preview.state!=='ready')throw Error('fixture source unavailable: '+fixture.payload.source);
      expect(store.disposePmUnknown(scope,github,randomUUID(),decision(row,preview.expected_sha256),later)).not.toBeNull();
      const retained=store.readPmInput(scope,id)!;
      expect(retained.state).toBe('unknown');expect(retained.settlement).toEqual(original.settlement);
      expect(store.verifiedPriorPmDispatchClaims(scope,[{claim_url:reference,attempt_id:row.attempt_id!}])).toBe(false);
      expect(store.acceptPmInput(scope,id,payload,later)).toEqual(retained);
      store.close();store=new MailboxStore(path);
      expect(store.readPmInput(scope,id)).toEqual(retained);
      expect(store.claimPmInput(scope,randomUUID())?.request_id).toBe(next);
      const db=new Database(path);
      try{expect(db.query('SELECT payload FROM pm_inputs WHERE request_id=?').get(id)).toEqual({payload});}finally{db.close();}
    }finally{store.close();rmSync(root,{recursive:true,force:true});}
  }
  const foreign:PmWorkInput={...work,fact:'review_failed',evidence:{url:'https://github.com/foreign/repo/pull/9#issuecomment-2',recorded_at:at}};
  for(const fixture of [{payload:foreign,id:pmWorkRequestId(scope.repository_id,foreign)},{payload:{...goal,report:'https://github.com/foreign/repo/issues/41#issuecomment-12'},id:randomUUID()},{payload:work,id:randomUUID()}]){
    const store=new MailboxStore(':memory:');
    try{
      expect(store.acceptPmInput(scope,fixture.id,canonicalize(fixture.payload),at)).not.toBeNull();
      const row=store.claimPmInput(scope,randomUUID(),at)!;
      expect(store.settlePmInput(scope,fixture.id,row.attempt_id!,{state:'unknown',reason:'project_effect_unknown',cleanup:'confirmed'},at)).toBe(true);
      expect(store.previewPmUnknownDisposition(scope,github,targetOf(row))).toEqual({state:'unavailable',reason:'source_unverified'});
      expect(store.claimPmInput(scope,randomUUID())).toBeNull();
    }finally{store.close();}
  }
});

test('ordinary linked report and review can be abandoned without mail ACK, retirement or re-admission; question stays parked',()=>{
  const store=new MailboxStore(':memory:');
  try{
    const seat=(role:'worker'|'gatekeeper',thread_id:string)=>{
      const item=store.registerAssignment({repository_id:scope.repository_id,thread_id,role,assignment_id:randomUUID(),session_id:randomUUID(),host:null,native_session_id:null,hc_address:null,created_at:at},randomUUID());
      return {...item,session_id:item.session_id!};
    };
    expect(store.activatePmInbox(scope,at)).toBe(true);
    const worker=seat('worker','issue:1'),gate=seat('gatekeeper','pr:2');
    const report={message_id:'report-unknown',sender:worker,repository_id:scope.repository_id,purpose:'report' as const,body:'report body',created_at:at};
    const review={...report,message_id:'review-unknown',sender:gate,purpose:'review_result' as const};
    for(const message of [report,review]){
      expect(store.insertPmMessage(message)).not.toBeNull();
      const row=store.claimPmInput(scope,randomUUID(),at)!;
      expect(store.settlePmInput(scope,row.request_id,row.attempt_id!,{state:'unknown',reason:'project_effect_unknown',cleanup:'confirmed'},at)).toBe(true);
      const preview=store.previewPmUnknownDisposition(scope,github,targetOf(row));
      if(preview.state!=='ready')throw Error('linked ordinary mail not available');
      expect(store.disposePmUnknown(scope,github,randomUUID(),decision(row,preview.expected_sha256),later)).not.toBeNull();
      expect(store.findPmMessage(message.message_id)).toMatchObject({body:message.body,state:'queued',pm_input_request_id:row.request_id});
      expect(store.insertPmMessage(message)).toEqual(store.findPmMessage(message.message_id));
      expect(store.readPmInput(scope,row.request_id)?.state).toBe('unknown');
      expect(store.claimPmInput(scope,randomUUID())).toBeNull();
      expect(store.retirePmConversation('2028-01-01T00:00:00.000Z')).toBe(0);
      expect(store.readPmThread(scope,null).entries.find(e=>e.receipt.request_id===row.request_id)).toMatchObject({source:'mail',receipt:{state:'unknown',disposition:{kind:PM_UNKNOWN_DISPOSITION}}});
    }
    expect(store.readBbsCounts(scope.repository_id)?.unread).toBe(2);
    expect(store.insertPmMessage({...report,message_id:'ask:question',question_id:'question'})).not.toBeNull();
    const question=store.claimPmInput(scope,randomUUID(),at)!;
    expect(store.settlePmInput(scope,question.request_id,question.attempt_id!,{state:'unknown',reason:'project_effect_unknown',cleanup:'confirmed'},at)).toBe(true);
    expect(store.previewPmUnknownDisposition(scope,github,targetOf(question))).toEqual({state:'unavailable',reason:'source_unverified'});
    expect(store.claimPmInput(scope,randomUUID())).toBeNull();
  }finally{store.close();}
});
