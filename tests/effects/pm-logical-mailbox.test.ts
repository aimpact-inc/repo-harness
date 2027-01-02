import { startMailboxWakeDispatcher } from '../../src/effects/board/mailbox-wake-dispatcher';
import { workerNoticeMessageId } from '../../src/core/board/pm-worker-notice';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { authorizeMailboxOperation, decodePmMailInput, type MailboxSeatRole } from '../../src/core/board/mailbox';
import { decodePmThreadView, type PmInputSettlement, type PmMailboxRouteStatus } from '../../src/core/board/pm-input-result';
import { buildAskCommand } from '../../src/cli/commands/board/ask';
import { sha256Hex } from '../../src/core/evidence/sha256';
import { mailboxThreadRef } from '../../src/core/board/mailbox';
import { renderAskQuestionMailBody, questionCard, questionFingerprint, questionAnswerMessageId } from '../../src/core/board/attention-inbox/ask-question';
import { sendMessage, sendPmMessage, inspectPmQuestion, queuePmWorkerNotice, queuePmWorkerNoticeForClaim, answerPmMailQuestion, answerOwnerLogicalQuestion, queueLogicalQuestionAnswer, MailboxServiceError } from '../../src/effects/board/mailbox-service';
import { answerAskQuestionFromCard, answerAskQuestionInPane, readAskQuestionStore, openAskQuestion, recoverAskQuestions, type AskQuestionMailboxPortV1 } from '../../src/effects/board/attention-inbox/ask-question';
import { observeMailboxQuestions } from '../../src/effects/board/attention-inbox/ask-recovery';
import { MailboxStore, MAILBOX_SCHEMA_VERSION, type PmInputScope } from '../../src/effects/board/mailbox-store';

const at = '2027-01-01T00:00:00.000Z';
const scope: PmInputScope = { repository_id: '101', pm_id: 'first-pm', repo_key: 'root', config_revision: 'sha256:'+'a'.repeat(64) };
const replacement: PmInputScope = { ...scope, pm_id: 'second-pm', config_revision: 'sha256:'+'b'.repeat(64) };
const completed: PmInputSettlement = { state: 'completed', reply: 'Checked report', cleanup: 'confirmed', effects: { kind: 'none' }, distillation: { kind: 'no_change' } };
function assignment(store: MailboxStore, role: MailboxSeatRole, thread = 'issue:1', repo = scope.repository_id) {
  const record = store.registerAssignment({ repository_id: repo, thread_id: thread, role, assignment_id: randomUUID(), session_id: `session-${randomUUID()}`,
    host: null, native_session_id: null, hc_address: null, created_at: at }, randomUUID());
  return { ...record, session_id: record.session_id! };
}

test('exact released v1 refused without converting or changing historical bytes', () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-mailbox-v1-')); const path = join(home, 'released.sqlite');
  const old = new Database(path);
  try {
    old.exec(readFileSync(new URL('../fixtures/mailbox-v1.sql', import.meta.url), 'utf8'));
    old.exec(`INSERT INTO assignments VALUES ('worker-a','101','issue:1','worker','worker-session','active','worker-key',NULL,NULL,NULL,'${at}');
      INSERT INTO assignments VALUES ('pm-a','101','orchestrator','orchestrator','pm-session','active','pm-key',NULL,NULL,NULL,'${at}');
      INSERT INTO messages VALUES (8,'m1','worker-a','worker-session','101','orchestrator','orchestrator','pm-a','pm-session','report','queued text','queued','${at}');
      INSERT INTO messages VALUES (12,'m2','worker-a','worker-session','101','orchestrator','orchestrator','pm-a','pm-session','report','acked text','acknowledged','${at}');
      INSERT INTO messages VALUES (19,'m3','worker-a','worker-session','101','orchestrator','orchestrator','pm-a','pm-session','report','deleted fixture','processed','${at}');
      DELETE FROM messages WHERE message_id='m3';
      INSERT INTO wakes VALUES ('w1','m1',8,'101','orchestrator','orchestrator','pm-a','pm-session','pending','native',NULL,'not_attempted',0,NULL,NULL,'${at}');
      INSERT INTO execution_slots VALUES ('pm-a','pm-session','101','orchestrator','orchestrator','w1');
      INSERT INTO business_actions VALUES ('a1','outcome_unknown');`);
    old.close();
    const before=readFileSync(path);
    expect(()=>new MailboxStore(path)).toThrow('mailbox_database_version_unsupported');
    expect(readFileSync(path)).toEqual(before);
    const raw=new Database(path,{readonly:true});
    expect(raw.query('PRAGMA user_version').get()).toEqual({user_version:1});
    expect(raw.query('SELECT message_id,state FROM messages ORDER BY seq').all()).toEqual([{message_id:'m1',state:'queued'},{message_id:'m2',state:'acknowledged'}]);
    raw.close();
  } finally { try {old.close();} catch {} rmSync(home,{recursive:true,force:true}); }
});

test('historical replaced PM records do not gate a new logical inbox and remain intact', () => {
  const cases = [
    {sql:"INSERT INTO execution_slots VALUES ('pm-a','pm-session','101','orchestrator','orchestrator','w1');",key:'legacy_slots'},
    ...(['pending','sent','held','unavailable','closed'] as const).flatMap(state=>
      (state==='closed'?['submitting','unknown']:['not_attempted']).map(submission=>({
        sql:`INSERT INTO wakes VALUES ('w1','m1',1,'101','orchestrator','orchestrator','pm-a','pm-session','${state}','native',NULL,'${submission}',0,NULL,NULL,'${at}');`,key:'legacy_wakes'}))),
    ...(['running','outcome_unknown'] as const).map(state=>({sql:`INSERT INTO business_actions VALUES ('relaunch:pm-a','${state}');`,key:'legacy_relaunches'})),
    {sql:`INSERT INTO business_actions VALUES ('relaunch:pm-a','completed');
      INSERT INTO wakes VALUES ('w1','m1',1,'101','orchestrator','orchestrator','pm-a','pm-session','closed','native',NULL,'submitted',0,NULL,NULL,'${at}');`,key:null}
  ] as const;
  for(const scenario of cases){
    const home=mkdtempSync(join(tmpdir(),'rh-pm-legacy-route-')),path=join(home,'old.sqlite');
    try{
      const initial=new MailboxStore(path);initial.close();
      const raw=new Database(path);
      raw.exec(`INSERT INTO assignments VALUES ('worker-a','101','issue:1','worker','worker-session','active','worker-key',NULL,NULL,NULL,'${at}');
        INSERT INTO assignments VALUES ('pm-a','101','orchestrator','orchestrator','pm-session','replaced',NULL,NULL,NULL,NULL,'${at}');
        INSERT INTO assignments VALUES ('pm-other','202','orchestrator','orchestrator','other-session','replaced',NULL,NULL,NULL,NULL,'${at}');
        INSERT INTO messages (seq,message_id,sender_assignment_id,sender_session_id,recipient_kind,recipient_repository_id,recipient_thread_id,recipient_role,recipient_assignment_id,recipient_session_id,purpose,body,state,created_at) VALUES (1,'m1','worker-a','worker-session','seat','101','orchestrator','orchestrator','pm-a','pm-session','report','historical content','processed','${at}');
        INSERT INTO execution_slots VALUES ('worker-a','worker-session','101','issue:1','worker','wk');
        INSERT INTO execution_slots VALUES ('pm-other','other-session','202','orchestrator','orchestrator','other-w');
        INSERT INTO wakes VALUES ('other','m1',1,'202','orchestrator','orchestrator','pm-other','other-session','pending','native',NULL,'unknown',0,NULL,NULL,'${at}');
        INSERT INTO wakes VALUES ('worker-w','m1',1,'101','issue:1','worker','worker-a','worker-session','pending','native',NULL,'unknown',0,NULL,NULL,'${at}');
        INSERT INTO business_actions VALUES ('relaunch:worker-a','running'),('relaunch:pm-other','running'),('relaunch:pm-a-unrelated','running'),('unrelated:pm-a','outcome_unknown');`);
      raw.exec(scenario.sql);
      const tables=['assignments','execution_slots','wakes','business_actions'];
      const before=tables.map(table=>raw.query(`SELECT * FROM ${table}`).all());raw.close();
      const store=new MailboxStore(path);
      expect(decodePmThreadView(store.readPmThread(scope,null))?.mailbox_route).toEqual({state:'logical_not_activated'});
      expect(store.activatePmInbox(scope)).toBe(true);
      expect(store.activatePmInbox(scope)).toBe(true);
      expect(store.pmInbox(scope.repository_id)).not.toBeNull();
      expect(store.listAllMessages()).toMatchObject([{message_id:'m1',state:'processed',body:'historical content'}]);
      store.close();
      const after=new Database(path);
      expect(tables.map(table=>after.query(`SELECT * FROM ${table}`).all())).toEqual(before);after.close();
    }finally{rmSync(home,{recursive:true,force:true});}
  }
});

test('unrecognized v1 messages table refuses atomically without dropping data', () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-mailbox-v1-unknown-')); const path = join(home, 'old.sqlite');
  try {
    const raw = new Database(path); raw.exec('CREATE TABLE messages (body TEXT); INSERT INTO messages VALUES (\'keep\'); PRAGMA user_version=1;'); raw.close();
    expect(()=>new MailboxStore(path)).toThrow('mailbox_database_version_unsupported');
    const preserved = new Database(path); expect(preserved.query('PRAGMA user_version').get()).toEqual({user_version:1}); expect(preserved.query('SELECT * FROM messages').all()).toEqual([{body:'keep'}]); preserved.close();
  } finally { rmSync(home,{recursive:true,force:true}); }
});

test('peer coordination uses current Worker assignment, stable source and immutable replay receipt', () => {
  const store = new MailboxStore(':memory:');
  try {
    expect(store.activatePmInbox(scope)).toBe(true);
    const sender = assignment(store,'worker','issue:1');
    const peer = assignment(store,'worker','issue:2');
    const other = assignment(store,'worker','issue:2','202');
    const reviewer = assignment(store,'gatekeeper','pr:4');
    const binding = { kind:'seat' as const, seat:sender };
    const request = { message_id:'peer-1', recipient:{repository_id:scope.repository_id,thread_id:peer.thread_id,role:'worker'},
      purpose:'coordinate',body:'Current issue shares a changed module.' };
    const first = sendMessage(store,binding,request);
    expect(first).toMatchObject({sender_assignment_id:sender.assignment_id,
      sender_session_id:sender.session_id,recipient:{assignment_id:peer.assignment_id},recipient_session_id:peer.session_id,state:'queued'});
    expect(sendMessage(store,binding,request)).toEqual(first);
    expect(()=>sendMessage(store,binding,{...request,body:'different'})).toThrow('mail_message_conflict');
    expect(()=>sendMessage(store,binding,{...request,message_id:'foreign',recipient:{...request.recipient,repository_id:other.repository_id}})).toThrow('mail_scope_denied');
    expect(()=>sendMessage(store,{kind:'seat',seat:reviewer},{...request,message_id:'reviewer'})).toThrow('mail_scope_denied');
    expect(()=>sendMessage(store,binding,{...request,message_id:'wrong-purpose',purpose:'report'})).toThrow('mail_scope_denied');
    const next=assignment(store,'worker',peer.thread_id);
    const replay=sendMessage(store,binding,request);
    expect(replay).toMatchObject({seq:first.seq,recipient:{assignment_id:peer.assignment_id},state:'superseded'});
    expect(store.listAllMessages()).toHaveLength(1);
    expect(sendMessage(store,binding,{...request,message_id:'peer-2'}).recipient.assignment_id).toBe(next.assignment_id);
    assignment(store,'worker',sender.thread_id);
    expect(()=>sendMessage(store,binding,{...request,message_id:'stale'})).toThrow('mail_caller_unbound');
    expect(store.findPmMessage('peer-1')).toBeNull();
  } finally { store.close(); }
});

test('historic native role cannot create mail; exact old receipt survives and current logical reports work', () => {
  const store = new MailboxStore(':memory:');
  try {
    const legacy = assignment(store, 'orchestrator', 'orchestrator');
    const worker = assignment(store, 'worker');
    const reviewer = assignment(store, 'gatekeeper', 'pr:4');
    const old = store.insertMessage({ message_id: 'history', sender_assignment_id: worker.assignment_id,
      sender_session_id: worker.session_id, recipient: legacy, purpose: 'report', body: 'existing report', created_at: at });
    for (const [seat, recipient, purpose] of [
      [worker, legacy, 'report'], [reviewer, legacy, 'review_result'], [legacy, worker, 'coordinate'],
    ] as const) {
      expect(() => sendMessage(store, { kind:'seat', seat }, { message_id:'retired', recipient,
        purpose, body:'never admit' })).toThrow(seat.role==='orchestrator'?'mail_caller_unbound':'mail_scope_denied');
    }
    expect(store.findMessage('retired')).toBeNull();
    expect(store.findMessage('history')).toEqual(old);
    expect(store.listQueuedSeats()).toEqual([]);
    expect(store.readBbsCounts(scope.repository_id)).toEqual({ unread:0, active_assignments:2, held_slots:0 });
    expect(store.activatePmInbox(scope)).toBe(true);
    const report = sendPmMessage(store, {kind:'seat',seat:worker}, {message_id:'report',repository_id:scope.repository_id,purpose:'report',body:'current report'});
    const review = sendPmMessage(store, {kind:'seat',seat:reviewer}, {message_id:'review',repository_id:scope.repository_id,purpose:'review_result',body:'current review'});
    expect(report.recipient).toEqual({kind:'pm_inbox',repository_id:scope.repository_id});
    expect(review.recipient).toEqual(report.recipient);
    expect(store.findMessage('history')).toEqual(old);
  } finally { store.close(); }
});

test('retired queued mail starts no wake and unknown existing lease stays intact', async () => {
  const store = new MailboxStore(':memory:');
  let dispatcher: ReturnType<typeof startMailboxWakeDispatcher> | null = null;
  try {
    const entries = ['unsent', 'unknown', 'no-wake'].map((name, index) => {
      const repo = String(301 + index);
      const registered = store.registerAssignment({repository_id:repo,thread_id:'orchestrator',role:'orchestrator',
        assignment_id:randomUUID(),session_id:'historic-'+name,host:'pi',native_session_id:'native-'+name,hc_address:null,created_at:at},randomUUID());
      const old={...registered,session_id:registered.session_id!};
      const worker = assignment(store, 'worker', 'issue:1', repo);
      const report = store.insertMessage({ message_id:name, sender_assignment_id:worker.assignment_id,
        sender_session_id:worker.session_id, recipient:old, purpose:'report', body:'preserved '+name, created_at:at });
      if (name !== 'no-wake') {
        const wake_id = 'wake-' + name;
        store.insertWake({ wake_id, message_id:name, seq:report.seq, seat:old, state:'pending', mode:'native',
          reason:null, submission:name==='unknown'?'unknown':'not_attempted', attempts:name==='unknown'?1:0,
          retry_at:null, turn_base:null, created_at:at });
        store.writeSlot({ ...old, wake_id });
      }
      return {name,old,report};
    });
    expect(store.listQueuedSeats()).toEqual([]);
    let checked = false;
    dispatcher = startMailboxWakeDispatcher(store,{observeDelivery(){checked=true;}});
    const deadline=Date.now()+2000;
    while(!checked&&Date.now()<deadline) await Bun.sleep(10);
    expect(checked).toBe(true);
    expect(store.listWakes().map(wake=>[wake.wake_id,wake.state,wake.submission]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))).toEqual([
      ['wake-unknown','pending','unknown'], ['wake-unsent','closed','not_attempted'],
    ]);
    expect(store.findSlotByWake('wake-unsent')).toBeNull();
    expect(store.findSlotByWake('wake-unknown')?.assignment_id).toBe(entries[1]!.old.assignment_id);
    expect(store.readBbsCounts(entries[1]!.old.repository_id)).toEqual({ unread:0,active_assignments:1,held_slots:1 });
    for(const entry of entries) expect(store.findMessage(entry.name)).toEqual(entry.report);
  } finally { dispatcher?.close(); store.close(); }
});

test('logical inbox survives PM replacement and worker redispatch; exact completion processes only linked message', () => {
  const store = new MailboxStore(':memory:');
  try {
    const worker = assignment(store,'worker'), gatekeeper = assignment(store,'gatekeeper','issue:2');
    const input = {message_id:'report-1',sender:worker,repository_id:'101',purpose:'report' as const,body:'private report body',created_at:at};
    expect(store.insertPmMessage(input)).toBeNull();
    expect(store.activatePmInbox(scope)).toBe(true);
    expect(store.activatePmInbox(replacement)).toBe(true);
    expect(store.activatePmInbox({...scope,repo_key:'unverified-other-clone'})).toBe(false);
    expect(()=>assignment(store,'orchestrator','orchestrator')).toThrow('mail_pm_route_conflict');
    const admitted = store.insertPmMessage(input)!;
    expect(admitted.recipient).toEqual({kind:'pm_inbox',repository_id:'101'});
    expect(admitted.state).toBe('queued'); expect(admitted.pm_input_request_id).toBeNull();
    expect(store.insertPmMessage(input)).toEqual(admitted);
    expect(store.insertPmMessage({...input,body:'different'})).toBeNull();
    expect(store.insertPmMessage({...input,repository_id:'202'})).toBeNull();
    expect(store.insertPmMessage({...input,purpose:'review_result'})).toBeNull();
    const other = store.insertPmMessage({ ...input,message_id:'review-2',sender:gatekeeper,purpose:'review_result',body:'review evidence' })!;
    expect(store.readBbsCounts('101')?.unread).toBe(2);
    expect(store.findMessage(admitted.message_id)).toBeNull(); expect(store.findRecipientMessage(admitted.message_id)).toBeNull();
    expect(store.listAllMessages()).toEqual([]); expect(store.listQueuedSeats()).toEqual([]); expect(store.listWakes()).toEqual([]);
    const nextWorker = assignment(store,'worker'); // old sender assignment replaced; PM mail unchanged
    expect(store.findPmMessage(admitted.message_id)).toEqual(admitted);
    expect(store.insertPmMessage({...input,message_id:'stale-seat'})).toBeNull();
    // Worker-recipient behavior remains unchanged: queued old worker mail is superseded when its worker is replaced.
    const seatMsg = store.insertMessage({message_id:'seat-1',sender_assignment_id:gatekeeper.assignment_id,sender_session_id:gatekeeper.session_id,
      recipient:nextWorker,purpose:'coordinate',body:'fixture native mail',created_at:at});
    assignment(store,'worker'); expect(store.findMessage(seatMsg.message_id)?.state).toBe('superseded');
    expect(store.findPmMessage(admitted.message_id)?.state).toBe('queued');
    expect(store.pendingPmInputHeads()).toEqual([{repository_id:'101',repo_key:'root'}]);
    const claim = store.claimPmInput(replacement,randomUUID())!;
    expect(claim.pm_id).toBe('second-pm'); expect(claim.payload).not.toContain(input.body);
    const source = decodePmMailInput(JSON.parse(claim.payload!))!;
    expect(source.message_id).toBe(admitted.message_id);
    expect(store.findPmMessage(admitted.message_id)).toMatchObject({state:'queued',pm_input_request_id:claim.request_id});
    expect(store.readBbsCounts('101')?.unread).toBe(2);
    expect(store.readPmMailForClaim(replacement,claim.request_id,claim.attempt_id!,claim.payload_sha256)?.body).toBe(input.body);
    expect(store.readPmMailForClaim(replacement,claim.request_id,randomUUID(),claim.payload_sha256)).toBeNull();
    expect(store.readPmMailForClaim({...replacement,repo_key:'other'},claim.request_id,claim.attempt_id!,claim.payload_sha256)).toBeNull();
    expect(store.readPmMailForClaim(replacement,claim.request_id,claim.attempt_id!,'wrong')).toBeNull();
    const view = decodePmThreadView(store.readPmThread(replacement,null));
    expect(view?.entries[0]).toMatchObject({source:'mail',prompt:`Project mailbox message #${admitted.seq}`});
    expect(JSON.stringify(view)).not.toContain(input.body);
    expect(store.settlePmInput(claim,claim.request_id,randomUUID(),completed)).toBe(false);
    expect(store.findPmMessage(admitted.message_id)?.state).toBe('queued');
    expect(store.settlePmInput(claim,claim.request_id,claim.attempt_id!,completed)).toBe(true);
    expect(store.settlePmInput(claim,claim.request_id,claim.attempt_id!,completed)).toBe(true);
    expect(store.findPmMessage(admitted.message_id)?.state).toBe('processed');
    expect(store.findPmMessage(other.message_id)?.state).toBe('queued'); expect(store.readBbsCounts('101')?.unread).toBe(1);
    const second = store.claimPmInput(replacement,randomUUID())!;
    expect(decodePmMailInput(JSON.parse(second.payload!))?.message_id).toBe(other.message_id);
    expect(store.settlePmInput(second,second.request_id,second.attempt_id!,{state:'unknown',reason:'native_outcome_unknown',cleanup:'unknown'})).toBe(true);
    expect(store.findPmMessage(other.message_id)?.state).toBe('queued'); expect(store.readBbsCounts('101')?.unread).toBe(1);
    expect(store.claimPmInput(replacement,randomUUID())).toBeNull(); // unknown never replays
    const third = {...replacement,pm_id:'third-pm'};
    expect(store.readPmThread(third,null)).toMatchObject({blocked_by_other_identity:true});
    expect(store.claimPmInput(third,randomUUID())).toBeNull();
    expect(store.findPmMessage(other.message_id)?.state).toBe('queued');
  } finally { store.close(); }
});

test('cancelled linked mail stays unread without automatic re-intake; explicit active PM route forbids a legacy replacement', () => {
  const store = new MailboxStore(':memory:');
  try {
    const worker=assignment(store,'worker'); expect(store.activatePmInbox(scope)).toBe(true);
    const message=store.insertPmMessage({message_id:'m',sender:worker,repository_id:'101',purpose:'report',body:'report',created_at:at})!;
    const claim=store.claimPmInput(scope,randomUUID())!;
    expect(store.requestPmStop(scope,{target_request_id:claim.request_id,expected_seq:claim.seq,expected_config_revision:claim.config_revision,expected_attempt_id:claim.attempt_id})?.state).toBe('running');
    expect(store.settlePmInput(claim,claim.request_id,claim.attempt_id!,{state:'deferred',reason:'cancelled_before_submission',cleanup:'confirmed',retry_at:at})).toBe(true);
    expect(store.findPmMessage(message.message_id)).toMatchObject({state:'queued',pm_input_request_id:claim.request_id});
    expect(store.readBbsCounts('101')?.unread).toBe(1); expect(store.pendingPmInputHeads()).toEqual([]);
    expect(store.claimPmInput(replacement,randomUUID())).toBeNull();
  } finally { store.close(); }
});

test('logical route status ignores old PM records without altering historical messages', () => {
  const store = new MailboxStore(':memory:');
  try {
    const normal = {state:'logical_not_activated'} as const;
    expect(decodePmThreadView(store.readPmThread(scope,null))?.mailbox_route).toEqual(normal);
    expect(store.pmInbox(scope.repository_id)).toBeNull();
    const legacy=assignment(store,'orchestrator','orchestrator'), worker=assignment(store,'worker');
    const send=(message_id:string,recipient=legacy)=>store.insertMessage({message_id,sender_assignment_id:worker.assignment_id,sender_session_id:worker.session_id,
      recipient,purpose:'report',body:'do not move '+message_id,created_at:at});
    send('old-queued');send('old-acknowledged');send('old-processed');send('other-worker',worker);
    store.setMessageState('old-acknowledged','acknowledged');
    store.setMessageState('old-processed','processed');
    assignment(store,'orchestrator','orchestrator','202');
    const before = store.listAllMessages();
    const status = {state:'logical_not_activated'} as const;
    expect(decodePmThreadView(store.readPmThread(scope,null))?.mailbox_route).toEqual(status);
    expect(store.activatePmInbox(scope)).toBe(true);
    expect(store.pmInbox(scope.repository_id)).not.toBeNull();
    expect(store.listAllMessages()).toEqual(before);
    expect(store.findActiveAssignment(scope.repository_id,'orchestrator','orchestrator')?.assignment_id).toBe(legacy.assignment_id);
    const fresh={...scope,repository_id:'303'};
    expect(store.activatePmInbox(fresh)).toBe(true);
    expect(decodePmThreadView(store.readPmThread(fresh,null))?.mailbox_route).toEqual({...normal,state:'logical_active'});
    expect(decodePmThreadView(store.readPmThread({...fresh,repo_key:'mismatch'},null))?.mailbox_route).toEqual({...normal,state:'identity_mismatch'});
    expect(store.activatePmInbox({...fresh,repo_key:'mismatch'})).toBe(false);
  } finally {store.close();}
});

test('registered worker directory is bounded project metadata and stable across binding replacement',()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-worker-directory-')),path=join(home,'mail.sqlite');
  const registration='repo_0123456789abcdef';
  let store=new MailboxStore(path);
  try{
    const read=(s=scope)=>decodePmThreadView(store.readPmThread(s,null,registration))!.registered_workers;
    expect(read()).toBeNull();
    const a=assignment(store,'worker','issue:42'),b=assignment(store,'worker','issue:42:other'),c=assignment(store,'worker','pr:7');
    assignment(store,'gatekeeper','pr:7');assignment(store,'worker','issue:42','202');
    expect(store.activatePmInbox(scope)).toBe(true);
    const want=[mailboxThreadRef(registration,'issue:42'),mailboxThreadRef(registration,'issue:42:other'),mailboxThreadRef(registration,'pr:7')];
    const first=read()!;
    expect(first).toEqual({threads:want,truncated:false});
    expect(first.threads[0]?.thread_id).not.toBe(first.threads[1]?.thread_id);
    const serialized=JSON.stringify(first);
    for(const privateValue of [a.assignment_id,a.session_id,b.assignment_id,c.assignment_id,'issue:42:other','pr:7'])expect(serialized).not.toContain(privateValue);
    expect(read({...scope,repo_key:'changed'})).toBeNull();
    expect(read({...scope,repository_id:'202'})).toBeNull();
    assignment(store,'worker','issue:42');
    expect(read()).toEqual(first);
    store.close();store=new MailboxStore(path);
    expect(read()).toEqual(first);
    for(let i=1;i<=101;i++)assignment(store,'worker','issue:'+String(1000+i));
    const bounded=read()!;
    expect(bounded.threads).toHaveLength(100);
    expect(bounded.truncated).toBe(true);
    expect(decodePmThreadView({...store.readPmThread(scope,null,registration),registered_workers:{...bounded,truncated:false,threads:[bounded.threads[0],bounded.threads[0]]}})).toBeNull();
    expect(decodePmThreadView({...store.readPmThread(scope,null,registration),registered_workers:{threads:[{thread_id:'t9876',issue:42}],truncated:false}})).toBeNull();
    expect(decodePmThreadView({...store.readPmThread(scope,null,registration),registered_workers:{threads:[{...bounded.threads[0],live:true}],truncated:false}})).toBeNull();
  }finally{store.close();rmSync(home,{recursive:true,force:true});}
});

test('logical PM report projection keeps exact historical Worker thread identity, not issue or session',()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-worker-reports-')),path=join(home,'mail.sqlite');
  const registration='repo_0123456789abcdef';
  let store=new MailboxStore(path);
  try{
    const first=assignment(store,'worker','issue:42'), second=assignment(store,'worker','issue:42:other');
    const review=assignment(store,'gatekeeper','issue:42'), foreign=assignment(store,'worker','issue:42','202');
    expect(store.activatePmInbox(scope)).toBe(true);
    for(const [i,sender] of [first,second,review].entries()){
      expect(store.insertPmMessage({message_id:'report-'+i,sender,repository_id:'101',
        purpose:sender.role==='gatekeeper'?'review_result':'report',body:'private report '+i,created_at:at})).not.toBeNull();
      const claim=store.claimPmInput(scope,randomUUID())!;
      expect(store.settlePmInput(claim,claim.request_id,claim.attempt_id!,completed)).toBe(true);
    }
    assignment(store,'worker','issue:42');
    const read=()=>decodePmThreadView(store.readPmThread(scope,null,registration))!;
    const expected=[mailboxThreadRef(registration,first.thread_id).thread_id,mailboxThreadRef(registration,second.thread_id).thread_id,null];
    expect(read().entries.map(row=>row.worker_thread_id)).toEqual(expected);
    expect(read().entries.map(row=>row.receipt.state)).toEqual(['completed','completed','completed']);
    expect(store.readPmThread(scope,null).entries.every(row=>row.worker_thread_id===null)).toBe(true);
    for(const secret of [first.assignment_id,first.session_id,second.thread_id,'private report'])expect(JSON.stringify(read())).not.toContain(secret);
    store.close();store=new MailboxStore(path);
    expect(read().entries.map(row=>row.worker_thread_id)).toEqual(expected);
    const before=read();
    expect(decodePmThreadView({...before,registered_workers:null})).toBeNull();
    expect(decodePmThreadView({...before,entries:[{...before.entries[0],source:'work'},...before.entries.slice(1)]})).toBeNull();
    expect(decodePmThreadView({...before,entries:[{...before.entries[0],worker_thread_id:'issue:42'},...before.entries.slice(1)]})).toBeNull();
    // Synthetic corrupt sender link is not a valid report identity or source receipt.
    store.close();const raw=new Database(path);
    raw.query('UPDATE messages SET sender_assignment_id=? WHERE message_id=?').run(foreign.assignment_id,'report-0');
    raw.close();store=new MailboxStore(path);
    expect(read().entries[0]).toMatchObject({source:'mail',prompt:null,worker_thread_id:null});
    expect(read().entries[1]?.worker_thread_id).toBe(expected[1]!);
  }finally{store.close();rmSync(home,{recursive:true,force:true});}
});

test('current inbox does not grant retired seat authority; current same-project Worker/reviewer can send', () => {
  const store=new MailboxStore(':memory:');
  try {
    const legacy=assignment(store,'orchestrator','orchestrator'), worker=assignment(store,'worker');
    expect(store.activatePmInbox(scope)).toBe(true);
    const binding={kind:'seat',seat:worker} as const;
    const operation={kind:'send_pm',repository_id:'101',purpose:'report'} as const;
    expect(authorizeMailboxOperation({binding,currentCallerAssignment:worker},operation)).toBeNull();
    expect(authorizeMailboxOperation({binding,currentCallerAssignment:worker},{...operation,repository_id:'202'})).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation({binding,currentCallerAssignment:worker},{...operation,purpose:'review_result'})).toBe('mail_scope_denied');
    expect(authorizeMailboxOperation({binding,currentCallerAssignment:legacy},operation)).toBe('mail_caller_unbound');
    expect(authorizeMailboxOperation({binding:{kind:'supervisor'}},operation)).toBe('mail_scope_denied');
  } finally {store.close();}
});

test('actual ask command and logical service recover exact lost receipt without native wake, supersede or fake owner authority', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-logical-ask-'));
  const env = {...process.env,REPO_HARNESS_HOME:home,REPO_HARNESS_SEAT_REPOSITORY:'101'};
  const store = new MailboxStore(':memory:');
  try {
    let worker = assignment(store,'worker');
    let loseReply = false;
    const binding = () => ({kind:'seat',seat:worker} as const);
    const inspect = (question: ReturnType<typeof readAskQuestionStore>['store']['questions'][number], message_id = question.layers.message.message_id) =>
      ({repository_id:question.repository_id,thread_id:question.thread_id,message_id,question_id:question.question_id,
        body_sha256:sha256Hex(renderAskQuestionMailBody({...question,state:'open',answer:null}))});
    const port: AskQuestionMailboxPortV1 = {
      callerThread:()=>({status:'ok',repository_id:worker.repository_id,thread_id:worker.thread_id,role:worker.role}),
      send({question,message_id,body}) {
        expect(question.delivery).toBe('pm_inbox');
        try {
          const result=sendPmMessage(store,binding(),{repository_id:question.repository_id,message_id,purpose:'report',question_id:question.question_id,body},env);
          return loseReply ? {status:'unknown',error:'mailbox_client_timeout'} : {status:'ok',message_state:result.state};
        } catch (error) {
          if (!(error instanceof MailboxServiceError)) throw error;
          return {status:'explicit_failure',error:error.code};
        }
      },
      inspect({question,message_id}) {
        try {
          const result=inspectPmQuestion(store,binding(),inspect(question,message_id));
          return result.exists && (result.state==='queued'||result.state==='processed')
            ? {status:'observed',state:result.state} : {status:'absent'};
        } catch { return {status:'unknown'}; }
      },
      voidRequest(){ throw new Error('logical mail must not be voided'); },
    };
    let stdout='', stderr='';
    const ask=async(text:string,boundary='ordinary')=>{
      await buildAskCommand({env,mailbox:port,stdout:line=>{stdout=line;},stderr:line=>{stderr=line;}})
        .parseAsync([text,'--boundary',boundary,'--choice','yes=Yes','--json'],{from:'user'});
      process.exitCode=0;
    };
    await ask('First?');
    const first=readAskQuestionStore(env).store.questions[0]!;
    expect(first).toMatchObject({delivery:'pm_inbox',state:'open',layers:{actions:[{state:'pending'}]}});
    expect(stderr).toContain('recorded, but mail delivery failed');
    expect(store.findPmMessage(first.layers.message.message_id)).toBeNull();
    expect(store.activatePmInbox(scope)).toBe(true);
    expect(recoverAskQuestions({env,mailbox:port,question_ids:[first.question_id]})[0]).toMatchObject({applied:['send_question'],question:{layers:{actions:[{state:'completed'}]}}});
    expect(store.readBbsCounts('101')?.unread).toBe(1);
    loseReply=true;
    await ask('Second?');
    const second=readAskQuestionStore(env).store.questions[1]!;
    expect(second.layers.actions[0]?.state).toBe('outcome_unknown');
    expect(store.findPmMessage(second.layers.message.message_id)?.state).toBe('queued');
    expect(inspectPmQuestion(store,binding(),inspect(second))).toEqual({exists:true,state:'queued'});
    expect(()=>inspectPmQuestion(store,binding(),{...inspect(second),body_sha256:'0'.repeat(64)})).toThrow('mail_message_conflict');
    const original=worker;
    const foreign=assignment(store,'worker','issue:1','202'), other=assignment(store,'worker','issue:2');
    for (const seat of [foreign,other]) expect(()=>inspectPmQuestion(store,{kind:'seat',seat},inspect(second))).toThrow('mail_scope_denied');
    worker=assignment(store,'worker');
    expect(()=>inspectPmQuestion(store,{kind:'seat',seat:original},inspect(second))).toThrow('mail_caller_unbound');
    expect(inspectPmQuestion(store,binding(),inspect(second))).toEqual({exists:true,state:'queued'});
    expect(inspectPmQuestion(store,binding(),{...inspect(second),message_id:'ask:absent',question_id:'absent'})).toEqual({exists:false,state:null});
    // Supervisor recovery uses immutable exact original body, not an unrelated ID or replacement sender.
    observeMailboxQuestions(env,store,()=>{throw new Error('no native supersede');});
    expect(readAskQuestionStore(env).store.questions[1]?.layers.actions[0]?.state).toBe('completed');
    expect(recoverAskQuestions({env,mailbox:port,question_ids:[second.question_id]})[0]?.applied).toEqual([]);
    expect(store.listWakes()).toEqual([]);
    const answered=answerAskQuestionFromCard({env,question_id:first.question_id,choice_id:'yes',mailbox:port});
    expect(answered).toMatchObject({outcome:'answered',voided:false,question:{layers:{actions:[{state:'completed'}]}}});
    expect(store.readBbsCounts('101')?.unread).toBe(2);
    const claim=store.claimPmInput(scope,randomUUID())!;
    expect(store.readPmMailForClaim(scope,claim.request_id,claim.attempt_id!,claim.payload_sha256)?.message_id).toBe(first.layers.message.message_id);
    expect(store.settlePmInput(claim,claim.request_id,claim.attempt_id!,completed)).toBe(true);
    expect(inspectPmQuestion(store,binding(),inspect(first))).toEqual({exists:true,state:'processed'});
    observeMailboxQuestions(env,store,()=>{throw new Error('no native supersede');});
    expect(readAskQuestionStore(env).store.questions[0]).toMatchObject({state:'answered',layers:{message:{state:'processed'},actions:[{state:'completed'}]}});
    expect(store.readBbsCounts('101')?.unread).toBe(1);
    loseReply=false;
    await ask('Release approval?','release');
    const restricted=readAskQuestionStore(env).store.questions[2]!;
    expect(JSON.parse(stdout).card.answerable_by_card).toBe(false);
    expect(store.findPmMessage(restricted.layers.message.message_id)?.body).toContain('Owner decision required');
    expect(()=>answerAskQuestionFromCard({env,question_id:restricted.question_id,choice_id:'yes',mailbox:port})).toThrow();
    for (const seat_role of ['worker','orchestrator'] as const) {
      expect(()=>answerAskQuestionInPane({env,question_id:restricted.question_id,answer:'yes',seat_role,thread_id:'issue:1',mailbox:port})).toThrow();
    }
    expect(readAskQuestionStore(env).store.questions[2]?.state).toBe('open');
  } finally { store.close(); rmSync(home,{recursive:true,force:true}); process.exitCode=0; }
});

test('one exact PM answer and separate restricted owner decision survive worker redispatch and native delivery recovery', ()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-logical-answer-'));
  const env={...process.env,REPO_HARNESS_HOME:home};
  const store=new MailboxStore(':memory:');
  try{
    let worker=assignment(store,'worker'); expect(store.activatePmInbox(scope)).toBe(true);
    const port:AskQuestionMailboxPortV1={
      callerThread:()=>({status:'ok',repository_id:worker.repository_id,thread_id:worker.thread_id,role:worker.role}),
      send({question,message_id,body}) {const msg=sendPmMessage(store,{kind:'seat',seat:worker},
        {repository_id:question.repository_id,message_id,purpose:'report',question_id:question.question_id,body},env);return {status:'ok',message_state:msg.state};},
      inspect(){return {status:'unknown'};},voidRequest(){throw new Error('no void');}
    };
    const ask=(question_id:string,boundary:'ordinary'|'release')=>openAskQuestion({env,mailbox:port,question_id,delivery:'pm_inbox',
      repository_id:'101',question:'Choose?',boundary,choices:[{id:'yes',label:'Yes'},{id:'no',label:'No'}]});
    const q=ask('q-answer','ordinary');
    const claim=store.claimPmInput(scope,randomUUID())!;
    const mail=store.readPmMailForClaim(scope,claim.request_id,claim.attempt_id!,claim.payload_sha256)!;
    expect(answerPmMailQuestion(store,env,{...mail,body:'changed'},{choice_id:'yes'})).toBeNull();
    expect(answerOwnerLogicalQuestion(store,env,'202',q.question_id,questionFingerprint(questionCard(q)),{choice_id:'yes'})).toBeNull();
    const first=answerPmMailQuestion(store,env,mail,{choice_id:'yes'});
    expect(first).toMatchObject({outcome:'answered',delivery:'queued',card:{status:'answered',selected_choice_id:'yes'}});
    const id=questionAnswerMessageId(q.question_id,worker.assignment_id);
    expect(store.findMessage(id)).toMatchObject({state:'queued',recipient:{assignment_id:worker.assignment_id},body:expect.stringContaining('Decision source: pm')});
    expect(store.findPmMessage(mail.message_id)?.state).toBe('queued');
    expect(answerPmMailQuestion(store,env,mail,{choice_id:'no'})).toMatchObject({outcome:'already_answered',card:{selected_choice_id:'yes'},delivery:'queued'});
    const answered=readAskQuestionStore(env).store.questions[0]!;
    expect(answered.answer).toMatchObject({source:'pm',value:'Yes'});
    worker=assignment(store,'worker');
    expect(store.findMessage(id)?.state).toBe('superseded');
    expect(queueLogicalQuestionAnswer(store,answered)).toEqual({delivery:'queued',inserted:true});
    const nextId=questionAnswerMessageId(q.question_id,worker.assignment_id);
    expect(store.findMessage(nextId)?.state).toBe('queued');
    expect(queueLogicalQuestionAnswer(store,answered)).toEqual({delivery:'queued',inserted:false});
    store.setMessageState(nextId,'acknowledged');
    worker=assignment(store,'worker');
    expect(queueLogicalQuestionAnswer(store,answered)).toEqual({delivery:'acknowledged',inserted:false});
    expect(store.findMessage(questionAnswerMessageId(q.question_id,worker.assignment_id))).toBeNull();
    expect(store.settlePmInput(claim,claim.request_id,claim.attempt_id!,completed)).toBe(true);
    const restricted=ask('q-owner','release');
    const second=store.claimPmInput(scope,randomUUID())!;
    const restrictedMail=store.readPmMailForClaim(scope,second.request_id,second.attempt_id!,second.payload_sha256)!;
    expect(answerPmMailQuestion(store,env,restrictedMail,{choice_id:'yes'})).toBeNull();
    expect(answerOwnerLogicalQuestion(store,env,'101',restricted.question_id,'0'.repeat(64),{text:'No release'})).toBeNull();
    expect(answerOwnerLogicalQuestion(store,env,'101',restricted.question_id,questionFingerprint(questionCard(restricted)),{text:'No release'}))
      .toMatchObject({outcome:'answered',delivery:'queued',card:{boundary:'release',answerable_by_card:false,status:'answered'}});
    expect(readAskQuestionStore(env).store.questions[1]?.answer).toMatchObject({source:'owner',value:'No release'});
    expect(store.findPmMessage(restrictedMail.message_id)?.state).toBe('queued');
  }finally{store.close();rmSync(home,{recursive:true,force:true});}
});

test('activated logical route never revives native automation across PM identity/config replacement; other projects unaffected', () => {
  const store = new MailboxStore(':memory:');
  try {
    expect(store.activatePmInbox(scope, at)).toBe(true);
    expect(store.activatePmInbox(replacement, at)).toBe(true);
    expect(() => assignment(store, 'orchestrator', 'orchestrator')).toThrow();
    expect(assignment(store, 'worker').role).toBe('worker');
    expect(assignment(store, 'gatekeeper', 'pr:1')).toMatchObject({ role: 'gatekeeper' });
  } finally { store.close(); }
});

test('scope notice receipt is idempotent per exact current worker and never confirms a scope change',()=>{
  const store=new MailboxStore(':memory:');
  try {
    const target={target_issue:2,changed_issue:1,lead_issue:1,report_url:'https://github.com/example/pm/issues/1#issuecomment-12',
      claim_urls:['https://github.com/example/pm/issues/1#issuecomment-4','https://github.com/example/pm/issues/2#issuecomment-5']};
    expect(queuePmWorkerNotice(store,'101','example/pm',target)).toMatchObject({status:'pending'});
    const foreign=assignment(store,'worker','issue:1','202');
    expect(queuePmWorkerNotice(store,'101','example/pm',target)).toMatchObject({status:'pending'});
    expect(store.listAllMessages()).toEqual([]);
    let worker=assignment(store,'worker','issue:1');
    expect(queuePmWorkerNotice(store,'101','example/pm',{...target,report_url:'https://github.com/other/pm/issues/1#issuecomment-12'})).toMatchObject({status:'pending'});
    expect(queuePmWorkerNotice(store,'101','example/pm',{...target,claim_urls:target.claim_urls.slice(0,1)})).toMatchObject({status:'pending'});
    const first=queuePmWorkerNotice(store,'101','example/pm',target);
    const original=workerNoticeMessageId(target.report_url,target.target_issue,worker.assignment_id);
    expect(first).toEqual({status:'queued',message_id:original,report_url:target.report_url});
    expect(queuePmWorkerNotice(store,'101','example/pm',target)).toEqual(first);
    expect(store.listAllMessages()).toHaveLength(1);
    expect(store.findMessage(original)).toMatchObject({recipient:{assignment_id:worker.assignment_id,thread_id:'issue:1',repository_id:'101'},
      state:'queued',body:expect.stringContaining('Read it before you go on')});
    expect(store.listAllMessages().some(m=>m.recipient.assignment_id===foreign.assignment_id)).toBe(false);
    worker=assignment(store,'worker','issue:1');
    expect(store.findMessage(original)?.state).toBe('superseded');
    const next=queuePmWorkerNotice(store,'101','example/pm',target);
    const messageId=workerNoticeMessageId(target.report_url,target.target_issue,worker.assignment_id);
    expect(next).toEqual({status:'queued',message_id:messageId,report_url:target.report_url});
    store.setMessageState(messageId,'acknowledged');
    expect(queuePmWorkerNotice(store,'101','example/pm',target)).toEqual({status:'acknowledged',message_id:messageId,report_url:target.report_url});
    // A mailbox ACK is not a GitHub worker scope-change confirmation.
    expect(store.findMessage(messageId)?.body).toContain('post a comment on issue #2');
    expect(store.listAllMessages()).toHaveLength(2);
  }finally{store.close();}
});

test('Supervisor notice port requires exact running input attempt and does not submit after stop',()=>{
  const store=new MailboxStore(':memory:');
  try {
    assignment(store,'worker','issue:1');
    const target={target_issue:1,changed_issue:1,lead_issue:1,report_url:'https://github.com/example/pm/issues/1#issuecomment-12',
      claim_urls:['https://github.com/example/pm/issues/1#issuecomment-4']};
    const request=randomUUID();
    store.acceptPmInput(scope,request,JSON.stringify({text:'change issue',quotes:[]}),at);
    const row=store.claimPmInput(scope,randomUUID())!;
    for(const wrong of [{...row,attempt_id:randomUUID()},{...row,payload_sha256:'bad'},{...row,pm_id:'foreign'}])
      expect(queuePmWorkerNoticeForClaim(store,scope,wrong,'example/pm',target)).toMatchObject({status:'pending'});
    expect(store.listAllMessages()).toEqual([]);
    expect(queuePmWorkerNoticeForClaim(store,scope,row,'example/pm',target)).toMatchObject({status:'queued'});
    expect(store.requestPmStop(scope,{target_request_id:request,expected_seq:row.seq,expected_config_revision:row.config_revision,
      expected_attempt_id:row.attempt_id})?.state).toBe('running');
    expect(queuePmWorkerNoticeForClaim(store,scope,row,'example/pm',{...target,report_url:'https://github.com/example/pm/issues/1#issuecomment-13'})).toMatchObject({status:'pending'});
    expect(store.listAllMessages()).toHaveLength(1);
  }finally{store.close();}
});

test('only canonical running ask admission sets immutable question identity; ordinary same-body/prefix never becomes a question',()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-question-identity-'));
  const env={...process.env,REPO_HARNESS_HOME:home};
  const store=new MailboxStore(':memory:');
  try{
    const worker=assignment(store,'worker'),foreignThread=assignment(store,'worker','issue:2'),foreignRepo=assignment(store,'worker','issue:1','202');
    const binding={kind:'seat',seat:worker} as const;
    expect(store.activatePmInbox(scope)).toBe(true);
    const send=(fields:Record<string,unknown>)=>sendPmMessage(store,binding,fields,env);
    const base={repository_id:'101',purpose:'report',body:'synthetic question words'};
    expect(()=>send({...base,message_id:'ask:missing',question_id:'missing'})).toThrow('mail_pm_question_unverified');
    expect(store.findPmMessage('ask:missing')).toBeNull();
    let saved:Record<string,unknown>|null=null;
    let collide=false;
    const port:AskQuestionMailboxPortV1={
      callerThread:()=>({status:'ok',repository_id:worker.repository_id,thread_id:worker.thread_id,role:worker.role}),
      send({question,message_id,body}){
        const fields={repository_id:question.repository_id,message_id,purpose:'report',body,question_id:question.question_id};
        saved=fields;
        // Same body and ID admitted *as ordinary* before the actual ask send returns: it must never attach to the question.
        if(collide){
          const {question_id:_,...ordinary}=fields;
          expect(send(ordinary).question_id).toBeNull();
          expect(()=>send(fields)).toThrow('mail_message_conflict');
          return {status:'explicit_failure',error:'mail_message_conflict'};
        }
        expect(()=>sendPmMessage(store,{kind:'seat',seat:foreignThread},fields,env)).toThrow('mail_pm_question_unverified');
        expect(()=>sendPmMessage(store,{kind:'seat',seat:foreignRepo},fields,env)).toThrow('mail_scope_denied');
        expect(()=>send({...fields,body:'different'})).toThrow('mail_pm_question_unverified');
        const result=send(fields);expect(result.question_id).toBe(question.question_id);return {status:'ok',message_state:result.state};
      },
      inspect(){return {status:'unknown'};},voidRequest(){throw new Error('no void');}
    };
    const ask=(question_id:string)=>openAskQuestion({env,mailbox:port,question_id,delivery:'pm_inbox',repository_id:'101',question:'Choose?',boundary:'release',choices:[{id:'yes',label:'Yes'}]});
    const question=ask('actual'), exact=saved!;
    const actual=store.findPmMessage(question.layers.message.message_id)!;
    expect(actual).toMatchObject({question_id:'actual',state:'queued'});
    const inspection={repository_id:'101',thread_id:worker.thread_id,message_id:actual.message_id,question_id:'actual',body_sha256:sha256Hex(actual.body!)};
    expect(inspectPmQuestion(store,binding,inspection)).toEqual({exists:true,state:'queued'});
    const ordinary=send({...base,message_id:'ask:ordinary',body:actual.body});
    expect(ordinary.question_id).toBeNull();
    expect(()=>inspectPmQuestion(store,binding,{...inspection,message_id:ordinary.message_id,question_id:'ordinary'})).toThrow('mail_message_conflict');
    expect(()=>send({...exact,question_id:undefined})).toThrow('mail_message_conflict');
    expect(answerOwnerLogicalQuestion(store,env,'101',question.question_id,questionFingerprint(questionCard(question)),{choice_id:'yes'})).toMatchObject({outcome:'answered'});
    // A lost reply after an answer must return the original exact idempotent admission, not demand an open/running action again.
    expect(send(exact)).toEqual(actual);
    expect(()=>send({...exact,body:'different'})).toThrow('mail_message_conflict');
    collide=true;
    expect(()=>ask('collision')).toThrow('recorded, but mail delivery failed');
    const collision=readAskQuestionStore(env).store.questions.find(each=>each.question_id==='collision')!;
    expect(store.findPmMessage(collision.layers.message.message_id)?.question_id).toBeNull();
    expect(answerOwnerLogicalQuestion(store,env,'101',collision.question_id,questionFingerprint(questionCard(collision)),{choice_id:'yes'})).toBeNull();
    observeMailboxQuestions(env,store,()=>{throw new Error('no native supersede');});
    expect(readAskQuestionStore(env).store.questions.find(each=>each.question_id==='collision')?.layers.actions[0]?.state).not.toBe('completed');
    const questionStore=readAskQuestionStore(env);
    writeFileSync(questionStore.path,'{corrupt');
    expect(()=>send({...base,message_id:'ask:corrupt',question_id:'corrupt'})).toThrow('mail_pm_question_unverified');
    expect(store.findPmMessage('ask:corrupt')).toBeNull();
    // A corrupt question store cannot classify or block ordinary reports, nor invalidate an already admitted exact question retry.
    expect(send({...base,message_id:'ask:ordinary-corrupt'}).question_id).toBeNull();
    expect(send(exact)).toEqual(actual);
  }finally{store.close();rmSync(home,{recursive:true,force:true});}
});
