import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonicalize } from '../../src/core/evidence/canonical-json';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { decodePmInputSettlement, decodePmThreadView, type PmInputSettlement } from '../../src/core/board/pm-input-result';
import { pmNoteRequestId } from '../../src/core/board/mailbox';
import { MailboxStore, type PmInputScope } from '../../src/effects/board/mailbox-store';

const old = '2027-01-01T00:00:00.000Z';
const cutoff = '2027-01-02T00:00:00.000Z';
const now = '2027-04-02T00:00:00.000Z';
const recent = '2027-02-01T00:00:00.000Z';
const scope = (id: string): PmInputScope => ({ repository_id:id, pm_id:'pm', repo_key:'root-'+id, config_revision:'sha256:'+'a'.repeat(64) });
const completed: PmInputSettlement = { state:'completed', reply:'old raw reply', cleanup:'confirmed',
  effects:{kind:'resolved',references:['https://github.com/owner/repo/pull/1']},
  distillation:{kind:'verified',references:['https://github.com/owner/repo/issues/1#issuecomment-1']},brain_fallback:{from:{harness:'claude',model:'haiku'},to:{harness:'pi',model:'fixture/model'},reason:'preferred_unavailable'} };
const typed = canonicalize({text:'old raw prompt',quotes:['feature:example']});
function claim(store: MailboxStore, s: PmInputScope, created = old, payload = typed, id: string = randomUUID()) {
  expect(store.acceptPmInput(s,id,payload,created)?.state).toBe('queued');
  const row = store.claimPmInput(s,randomUUID(),created)!;
  expect(row.request_id).toBe(id);
  return row;
}
test('retains exact completed evidence and source while removing only eligible text, with exact replay across reopen', () => {
  const directory = mkdtempSync(join(tmpdir(),'rh-retention-'));
  const path = join(directory,'mail.sqlite');
  const s = scope('101');
  const store = new MailboxStore(path);
  const row = claim(store,s);
  expect(store.settlePmInput(s,row.request_id,row.attempt_id!,completed,old)).toBe(true);
  const note = { source:'note' as const, board_issue:1, note_id:'N1', note_sha256:sha256Prefixed('note') };
  const n = claim(store,s,old,canonicalize(note),pmNoteRequestId(s.repository_id,note));
  expect(store.settlePmInput(s,n.request_id,n.attempt_id!,{...completed,distillation:{kind:'no_change'}},old)).toBe(true);
  const late = claim(store,s);
  expect(store.settlePmInput(s,late.request_id,late.attempt_id!,completed,recent)).toBe(true);
  const exactBoundary = claim(store,s,cutoff);
  expect(store.settlePmInput(s,exactBoundary.request_id,exactBoundary.attempt_id!,completed,cutoff)).toBe(true);
  const blocked = claim(store,s);
  const unknown: PmInputSettlement = { state:'unknown', reason:'distillation_unverified', cleanup:'confirmed', pending:{reply:'unverified reply',effects:{kind:'none'},distillation_refs:[]} };
  expect(store.settlePmInput(s,blocked.request_id,blocked.attempt_id!,unknown,old)).toBe(true);
  const queued = randomUUID(); store.acceptPmInput(s,queued,typed,old);
  const cancelled = claim(store,scope('202'));
  expect(store.requestPmStop(scope('202'),{target_request_id:cancelled.request_id,expected_seq:cancelled.seq,expected_config_revision:cancelled.config_revision,expected_attempt_id:cancelled.attempt_id},old)).not.toBeNull();
  expect(store.settlePmInput(scope('202'),cancelled.request_id,cancelled.attempt_id!,{state:'cancelled',reason:'owner_cancelled_before_submission',cleanup:'confirmed'},old)).toBe(true);
  const deferred = claim(store,scope('303'));
  expect(store.settlePmInput(scope('303'),deferred.request_id,deferred.attempt_id!,{state:'deferred',reason:'brains_unavailable_before_submit',cleanup:'confirmed',retry_at:old},old)).toBe(true);
  const running = claim(store,scope('404'));
  expect(store.retirePmConversation(now)).toBe(2);
  expect(store.retirePmConversation(now)).toBe(0);
  store.close();
  const raw = new Database(path);
  const saved = raw.query<{payload:string|null,payload_sha256:string,settlement_json:string,retired_settlement_sha256:string|null},[string]>(
    'SELECT payload,payload_sha256,settlement_json,retired_settlement_sha256 FROM pm_inputs WHERE request_id=?').get(row.request_id)!;
  expect(saved.payload).toBeNull();
  expect(saved.payload_sha256).toBe(sha256Prefixed(typed));
  expect(saved.retired_settlement_sha256).toBe(sha256Prefixed(canonicalize(completed)));
  expect(saved.settlement_json).not.toContain('old raw reply');
  expect(JSON.parse(saved.settlement_json).brain_fallback).toBeUndefined();
  expect(raw.query('SELECT payload FROM pm_inputs WHERE request_id=?').get(n.request_id)).toEqual({payload:canonicalize(note)});
  for (const id of [late.request_id,exactBoundary.request_id,blocked.request_id,queued,cancelled.request_id,deferred.request_id,running.request_id]) {
    expect(raw.query('SELECT payload,retired_settlement_sha256 FROM pm_inputs WHERE request_id=?').get(id)).toEqual({payload:typed,retired_settlement_sha256:null});
  }
  raw.close();
  const reopened = new MailboxStore(path);
  try {
    const view = decodePmThreadView(reopened.readPmThread(s,null))!;
    const {brain_fallback:_,...retained}=completed;
    expect(view.entries[0]).toMatchObject({source:'typed',prompt:null,quotes:['feature:example'],receipt:{settlement:{...retained,reply:null,retired_at:now}}});
    expect(view.entries[1]).toMatchObject({source:'note',quotes:['N1'],receipt:{settlement:{state:'completed',reply:null,retired_at:now}}});
    expect(view.first_unresolved?.request_id).toBe(blocked.request_id);
    expect(decodePmInputSettlement(view.entries[0]!.receipt.settlement)).toBeNull();
    expect(reopened.acceptPmInput(s,row.request_id,typed,recent)).toEqual(view.entries[0]!.receipt);
    expect(reopened.acceptPmInput(s,row.request_id,canonicalize({text:'different',quotes:[]}),recent)).toBeNull();
    expect(reopened.settlePmInput(s,row.request_id,row.attempt_id!,completed,recent)).toBe(true);
    expect(reopened.settlePmInput(s,row.request_id,row.attempt_id!,{...completed,reply:'different'},recent)).toBe(false);
    expect(reopened.settlePmInput(s,row.request_id,row.attempt_id!,{...completed,brain_fallback:{...completed.brain_fallback!,reason:'different'}},recent)).toBe(false);
    expect(reopened.settlePmInput(s,row.request_id,randomUUID(),completed,recent)).toBe(false);
    expect(reopened.claimPmInput(s,randomUUID(),now)).toBeNull();
  } finally { reopened.close(); rmSync(directory,{recursive:true,force:true}); }
});

test('resolved approval keeps its separate receipt while eligible duplicate typed chat expires', () => {
  const directory=mkdtempSync(join(tmpdir(),'rh-approval-retention-'));
  const path=join(directory,'mail.sqlite');
  const s=scope('101');
  const store=new MailboxStore(path);
  const payload=canonicalize({text:'duplicate old typed prompt',quotes:['feature:example']});
  const result:PmInputSettlement={...completed,reply:'duplicate old typed reply'};
  const row=claim(store,s,old,payload);
  const relay=randomUUID(),digest=sha256Prefixed('Read fixture');
  const target={relay_id:relay,attempt_id:row.attempt_id!,native_seq:1,action_sha256:digest,decision:'reject' as const};
  const offer={harness:'codex',model:'fixture',native_session_sha256:sha256Prefixed('session'),
    native_request_sha256:sha256Prefixed('request'),native_seq:1,action_sha256:digest,title:'Fixture',details:'Read fixture',decisions:['reject' as const]};
  expect(store.openPmApproval(row,relay,offer,old)?.state).toBe('pending');
  expect(store.decidePmApproval(s,target,old)?.state).toBe('deciding');
  const answered=store.finishPmApproval(relay,2)!;
  expect(answered.state).toBe('answered');
  expect(store.settlePmInput(s,row.request_id,row.attempt_id!,result,old)).toBe(true);
  const expired=claim(store,s);
  const expiredRelay=randomUUID();
  expect(store.openPmApproval(expired,expiredRelay,offer,old)?.state).toBe('pending');
  expect(store.expirePmApproval(expiredRelay)?.state).toBe('expired');
  expect(store.settlePmInput(s,expired.request_id,expired.attempt_id!,completed,old)).toBe(true);
  const mismatched=claim(store,s);
  const mismatchedRelay=randomUUID();
  expect(store.openPmApproval(mismatched,mismatchedRelay,offer,old)?.state).toBe('pending');
  expect(store.decidePmApproval(s,{...target,relay_id:mismatchedRelay,attempt_id:mismatched.attempt_id!},old)?.state).toBe('deciding');
  expect(store.finishPmApproval(mismatchedRelay,2)?.state).toBe('answered');
  expect(store.settlePmInput(s,mismatched.request_id,mismatched.attempt_id!,completed,old)).toBe(true);
  store.close();
  const raw=new Database(path);
  const approvalBefore=raw.query('SELECT * FROM pm_native_approvals WHERE relay_id=?').get(relay);
  raw.query('UPDATE pm_native_approvals SET attempt_id=? WHERE relay_id=?').run(randomUUID(),mismatchedRelay);
  raw.close();
  const reopened=new MailboxStore(path);
  try {
    expect(reopened.retirePmConversation(now)).toBe(1);
    expect(reopened.retirePmConversation(now)).toBe(0);
    const view=decodePmThreadView(reopened.readPmThread(s,null))!;
    const retired=view.entries.find(entry=>entry.receipt.request_id===row.request_id)!;
    expect(retired).toMatchObject({source:'typed',prompt:null,quotes:['feature:example'],receipt:{settlement:{state:'completed',reply:null,retired_at:now}}});
    expect(reopened.readPmApproval(s,relay)).toEqual(answered);
    expect(reopened.readPmInput(s,expired.request_id)?.settlement).toEqual(completed);
    expect(reopened.readPmInput(s,mismatched.request_id)?.settlement).toEqual(completed);
    expect(reopened.acceptPmInput(s,row.request_id,payload,now)).toEqual(retired.receipt);
    expect(reopened.acceptPmInput(s,row.request_id,typed,now)).toBeNull();
    expect(reopened.settlePmInput(s,row.request_id,row.attempt_id!,result,now)).toBe(true);
    expect(reopened.settlePmInput(s,row.request_id,row.attempt_id!,{...result,reply:'changed'},now)).toBe(false);
    expect(reopened.decidePmApproval(s,target,now)).toBeNull();
    expect(reopened.finishPmApproval(relay,3)).toBeNull();
  } finally {reopened.close();}
  const after=new Database(path);
  try {
    expect(after.query('SELECT * FROM pm_native_approvals WHERE relay_id=?').get(relay)).toEqual(approvalBefore);
    const saved=after.query<{payload:string|null;settlement_json:string;retired_settlement_sha256:string},[string]>('SELECT payload,settlement_json,retired_settlement_sha256 FROM pm_inputs WHERE request_id=?').get(row.request_id)!;
    expect(saved.payload).toBeNull();
    expect(saved.settlement_json).not.toContain('duplicate old typed reply');
    expect(saved.retired_settlement_sha256).toBe(sha256Prefixed(canonicalize(result)));
  } finally {after.close();rmSync(directory,{recursive:true,force:true});}
});

test('linked mail must be processed; mail body and provenance stay intact', () => {
  const store = new MailboxStore(':memory:');
  const s = scope('101');
  try {
    const worker = store.registerAssignment({repository_id:s.repository_id,thread_id:'issue:1',role:'worker',assignment_id:randomUUID(),session_id:randomUUID(),
      host:null,native_session_id:null,hc_address:null,created_at:old},randomUUID());
    expect(store.activatePmInbox(s)).toBe(true);
    const send = (message_id:string) => store.insertPmMessage({message_id,sender:{...worker,session_id:worker.session_id!},repository_id:s.repository_id,purpose:'report',body:'mail body remains',created_at:old});
    expect(send('message-1')).not.toBeNull(); expect(send('message-2')).not.toBeNull();
    const first = store.claimPmInput(s,randomUUID(),old)!;
    expect(store.settlePmInput(s,first.request_id,first.attempt_id!,completed,old)).toBe(true);
    const second = store.claimPmInput(s,randomUUID(),old)!;
    expect(store.settlePmInput(s,second.request_id,second.attempt_id!,{state:'unknown',reason:'native_outcome_unknown',cleanup:'unknown'},old)).toBe(true);
    expect(store.retirePmConversation(now)).toBe(1);
    expect(store.findPmMessage('message-1')).toMatchObject({state:'processed',body:'mail body remains',pm_input_request_id:first.request_id});
    expect(store.findPmMessage('message-2')).toMatchObject({state:'queued',body:'mail body remains',pm_input_request_id:second.request_id});
    expect(decodePmThreadView(store.readPmThread(s,null))?.entries[0]).toMatchObject({source:'mail',receipt:{settlement:{reply:null,retired_at:now}}});
  } finally {store.close();}
});
