import type { PmInputSettlement } from '../../src/core/board/pm-input-result';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MailboxStore, type PmInputScope, type PmInputRow } from '../../src/effects/board/mailbox-store';
import { startPmProcessing, type SupervisorPmExecutor } from '../../src/effects/board/pm-processing';

const completed: PmInputSettlement = { state: 'completed', reply: 'Done', cleanup: 'confirmed', effects: { kind: 'none' }, distillation: { kind: 'no_change' } };
const scope = (id: string): PmInputScope => ({ repository_id: id, pm_id: 'pm', repo_key: 'clone-' + id, config_revision: 'revision-' + id });
async function wait(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error('PM processing fixture deadline');
}
function fixture() {
  const store = new MailboxStore(':memory:');
  const a = scope('101'), b = scope('202');
  const scopes = new Map([[a.repo_key, a], [b.repo_key, b]]);
  let located = 0, claimed = 0;
  const queue = {
    pendingPmInputHeads: () => store.pendingPmInputHeads(),
    async claimPmInput(registration: string, signal: AbortSignal, expected?: Pick<PmInputScope, 'repository_id' | 'repo_key'>) {
      claimed++;
      const found = scopes.get(registration);
      if (!found || signal.aborted || !expected || found.repository_id !== expected.repository_id || found.repo_key !== expected.repo_key) return null;
      return store.claimPmInput(found, randomUUID());
    },
    pmStopRequested: (row: PmInputRow) => store.pmStopRequested(row),
    settlePmInput: (s: PmInputScope, id: string, attempt: string, result: PmInputSettlement) => store.settlePmInput(s, id, attempt, result),
  };
  const locate = async (head: Pick<PmInputScope, 'repository_id' | 'repo_key'>) => { located++; return head.repo_key; };
  const accept = (s: PmInputScope, text: string) => {
    const id = randomUUID();
    expect(store.acceptPmInput(s, id, text, new Date().toISOString())).not.toBeNull();
    return id;
  };
  return { store, a, b, queue, locate, accept, counts: () => ({ located, claimed }) };
}
test('idle scan makes no discovery; one project FIFO and another independent driver', async () => {
  const f = fixture();
  const ran: string[] = [];
  let release!: () => void;
  const firstEnd = new Promise<void>(resolve => { release = resolve; });
  let first = '';
  const driver: SupervisorPmExecutor = async (row, _signal, registration) => {
    expect(registration).toBe(row.repo_key);
    ran.push(row.request_id);
    if (row.request_id === first) await firstEnd;
    return completed;
  };
  const processing = startPmProcessing(f.queue, {}, driver, { locate: f.locate, fallbackMs: 10 });
  try {
    await Bun.sleep(40);
    expect(f.counts()).toEqual({ located: 0, claimed: 0 });
    first = f.accept(f.a, 'first');
    const second = f.accept(f.a, 'second'), other = f.accept(f.b, 'other');
    processing.wake(f.a.repository_id); processing.wake(f.b.repository_id);
    await wait(() => ran.includes(first) && f.store.readPmInput(f.b, other)?.state === 'completed');
    expect(f.store.readPmInput(f.a, first)?.state).toBe('running');
    expect(f.store.readPmInput(f.a, second)?.state).toBe('queued');
    expect(ran).not.toContain(second);
    release();
    await wait(() => f.store.readPmInput(f.a, second)?.state === 'completed');
    expect(ran.filter(id => id === first || id === second)).toEqual([first, second]);
    expect(ran.filter(id => id === other)).toEqual([other]);
  } finally { release(); await processing.close(); f.store.close(); }
});
test('Supervisor wakes current logical Worker mail despite a retired coordinator row, preserving historical receipts', async () => {
  const f=fixture(), at='2027-01-01T00:00:00.000Z';
  // The existing v2 database can retain an active historical native assignment.
  // No fresh orchestrator launch; synthetic stored evidence precedes the logical inbox.
  const legacy=f.store.registerAssignment({repository_id:f.a.repository_id,thread_id:'orchestrator',role:'orchestrator',
    assignment_id:randomUUID(),session_id:randomUUID(),host:null,native_session_id:null,hc_address:null,created_at:at},randomUUID());
  const worker=f.store.registerAssignment({repository_id:f.a.repository_id,thread_id:'issue:1',role:'worker',
    assignment_id:randomUUID(),session_id:randomUUID(),host:null,native_session_id:null,hc_address:null,created_at:at},randomUUID());
  const historical=f.store.insertMessage({message_id:'old-native',sender_assignment_id:worker.assignment_id,sender_session_id:worker.session_id!,
    recipient:{...legacy,session_id:legacy.session_id!},purpose:'report',body:'historical receipt only',created_at:at});
  expect(f.store.activatePmInbox(f.a)).toBe(true);
  const message=f.store.insertPmMessage({message_id:'new-logical',sender:{...worker,session_id:worker.session_id!},
    repository_id:f.a.repository_id,purpose:'report',body:'current worker report',created_at:at})!;
  let processing:ReturnType<typeof startPmProcessing>|undefined;
  const ran:string[]=[];
  try {
    expect(f.store.pendingPmInputHeads()).toEqual([{repository_id:f.a.repository_id,repo_key:f.a.repo_key}]);
    processing=startPmProcessing(f.queue,{},async row=>{
      const observed=f.store.readPmMailForClaim(f.a,row.request_id,row.attempt_id!,row.payload_sha256);
      expect(observed?.body).toBe('current worker report');
      ran.push(row.request_id);
      return completed;
    },{locate:f.locate,fallbackMs:10});
    processing.wake(f.a.repository_id);
    await wait(()=>f.store.findPmMessage(message.message_id)?.state==='processed');
    expect(ran).toHaveLength(1);
    expect(f.store.pendingPmInputHeads()).toEqual([]);
    expect(f.store.findMessage(historical.message_id)).toEqual(historical);
    expect(f.store.findActiveAssignment(f.a.repository_id,'orchestrator','orchestrator')?.assignment_id).toBe(legacy.assignment_id);
  } finally {await processing?.close();f.store.close();}
});

test('noncooperative driver leaves unknown on bounded close; later result does not settle or replay', async () => {
  const f = fixture();
  let finish!: (result: PmInputSettlement) => void;
  const blocked = new Promise<PmInputSettlement>(resolve => { finish = resolve; });
  const ran: PmInputRow[] = [];
  const first = f.accept(f.a, 'first'), next = f.accept(f.a, 'next');
  const driver: SupervisorPmExecutor = async row => { ran.push(row); return blocked; };
  const processing = startPmProcessing(f.queue, {}, driver, { locate: f.locate, drainMs: 20, fallbackMs: 10 });
  try {
    await wait(() => ran.length === 1);
    const before = Date.now();
    await processing.close();
    expect(Date.now() - before).toBeLessThan(1000);
    expect(f.store.readPmInput(f.a, first)).toMatchObject({ state: 'unknown', blocked_reason: 'outcome_unknown', settlement: { state: 'unknown', reason: 'supervisor_drain_timeout', cleanup: 'unknown' } });
    expect(f.store.readPmInput(f.a, next)).toMatchObject({ state: 'queued', blocked_reason: 'earlier_outcome_unknown' });
    finish(completed);
    await Bun.sleep(25);
    expect(f.store.readPmInput(f.a, first)?.state).toBe('unknown');
    f.store.recoverPmInputs();
    const again = startPmProcessing(f.queue, {}, driver, { locate: f.locate, fallbackMs: 10, drainMs: 20 });
    try { await Bun.sleep(40); expect(ran.map(row => row.request_id)).toEqual([first]); } finally { await again.close(); }
  } finally { finish(completed); await processing.close(); f.store.close(); }
});
test('reused registration cannot claim another project before exact identity proof', async () => {
  const f = fixture();
  const a = f.accept(f.a, 'first'), b = f.accept(f.b, 'other');
  const ran: string[] = [];
  const processing = startPmProcessing(f.queue, {}, async row => { ran.push(row.request_id); return completed; },
    { locate: async head => head.repository_id === f.a.repository_id ? f.b.repo_key : null, fallbackMs: 10 });
  try {
    await wait(() => f.counts().claimed > 0);
    expect(ran).toEqual([]);
    expect(f.store.readPmInput(f.a, a)?.state).toBe('queued');
    expect(f.store.readPmInput(f.b, b)?.state).toBe('queued');
  } finally { await processing.close(); f.store.close(); }
});


test('a model completion lacking cleanup and evidence remains unknown, not next queue admission', async () => {
  const f = fixture();
  const first = f.accept(f.a, 'first'), next = f.accept(f.a, 'next');
  const processing = startPmProcessing(f.queue, {}, async () => ({ state: 'completed', reply: 'not enough' } as PmInputSettlement),
    { locate: f.locate, fallbackMs: 10 });
  try {
    await wait(() => f.store.readPmInput(f.a, first)?.state === 'unknown');
    expect(f.store.readPmInput(f.a, first)?.settlement).toEqual({ state: 'unknown', cleanup: 'unknown', reason: 'settlement_unverified' });
    expect(f.store.readPmInput(f.a, next)?.blocked_reason).toBe('earlier_outcome_unknown');
  } finally { await processing.close(); f.store.close(); }
});

test('confirmed pre-submission defer waits for eligibility and never runs a later input first', async () => {
  const f = fixture();
  const first = f.accept(f.a, 'first'), next = f.accept(f.a, 'next');
  const ran: string[] = [];
  let retryAt = 0;
  const processing = startPmProcessing(f.queue, {}, async row => {
    ran.push(row.request_id);
    if (ran.length === 1) {
      retryAt = Date.now() + 120;
      return { state: 'deferred', reason: 'brains_unavailable_before_submit', cleanup: 'confirmed', retry_at: new Date(retryAt).toISOString() };
    }
    return completed;
  }, { locate: f.locate, fallbackMs: 10 });
  try {
    await wait(() => f.store.readPmInput(f.a, first)?.state === 'deferred');
    expect(f.store.readPmInput(f.a, next)?.blocked_reason).toBe('earlier_deferred');
    processing.wake(f.a.repository_id);
    expect(ran).toEqual([first]);
    await Bun.sleep(Math.max(0, retryAt - Date.now()) + 5);
    processing.wake(f.a.repository_id);
    await wait(() => f.store.readPmInput(f.a, next)?.state === 'completed');
    expect(ran).toEqual([first, first, next]);
  } finally { await processing.close(); f.store.close(); }
});

test('owner stop records exact attempt then signals only that project; unknown effects block replay', async () => {
  const f = fixture();
  const a = f.accept(f.a, 'first'), next = f.accept(f.a, 'next'), b = f.accept(f.b, 'other');
  const ran = new Map<string, { row: PmInputRow; signal: AbortSignal; finish: (value: PmInputSettlement) => void }>();
  const processing = startPmProcessing(f.queue, {}, (row, signal) => new Promise(resolve => {
    ran.set(row.request_id, { row, signal, finish: resolve });
  }), { locate: f.locate, fallbackMs: 10, drainMs: 20 });
  try {
    await wait(() => ran.has(a) && ran.has(b));
    const claim = ran.get(a)!.row;
    const target = { target_request_id: a, expected_seq: claim.seq, expected_attempt_id: claim.attempt_id, expected_config_revision: claim.config_revision };
    expect(f.store.requestPmStop(f.a, { ...target, expected_attempt_id: randomUUID() })).toBeNull();
    expect(ran.get(a)!.signal.aborted).toBe(false);
    const intent = f.store.requestPmStop(f.a, target)!;
    expect(intent.state).toBe('running');
    expect(intent.stop_requested_at).not.toBeNull();
    expect(intent.settlement).toBeNull();
    expect(f.store.requestPmStop(f.a, target)).toEqual(intent);
    processing.wake(f.a.repository_id);
    await wait(() => ran.get(a)!.signal.aborted);
    expect(ran.get(b)!.signal.aborted).toBe(false);
    ran.get(a)!.finish({ state: 'unknown', reason: 'native_outcome_unknown', cleanup: 'confirmed' });
    ran.get(b)!.finish(completed);
    await wait(() => f.store.readPmInput(f.a, a)?.state === 'unknown' && f.store.readPmInput(f.b, b)?.state === 'completed');
    expect(f.store.readPmInput(f.a, a)).toMatchObject({ stop_requested_at: intent.stop_requested_at, settlement: { state: 'unknown', cleanup: 'confirmed' } });
    expect(f.store.readPmInput(f.a, next)?.blocked_reason).toBe('earlier_outcome_unknown');
    expect(f.store.requestPmStop(f.a, target)?.state).toBe('unknown');
    await Bun.sleep(30);
    expect(ran.has(next)).toBe(false);
  } finally { for (const job of ran.values()) job.finish(completed); await processing.close(); f.store.close(); }
});

test('a stopped proven unsubmitted attempt cancels, retains attempt and cleanup proof, then FIFO advances', async () => {
  const f = fixture();
  const a = f.accept(f.a, 'first'), next = f.accept(f.a, 'next');
  const ran: PmInputRow[] = [];
  const driver: SupervisorPmExecutor = async (row, signal) => {
    ran.push(row);
    if (row.request_id !== a) return completed;
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return { state: 'deferred', reason: 'cancelled_before_submission', cleanup: 'confirmed', retry_at: new Date(Date.now() + 1000).toISOString() };
  };
  const processing = startPmProcessing(f.queue, {}, driver, { locate: f.locate, fallbackMs: 10 });
  try {
    await wait(() => ran.length === 1);
    const claim = ran[0]!;
    const target = { target_request_id: a, expected_seq: claim.seq, expected_attempt_id: claim.attempt_id, expected_config_revision: claim.config_revision };
    expect(f.store.requestPmStop(f.a, target)?.state).toBe('running');
    processing.wake(f.a.repository_id);
    await wait(() => f.store.readPmInput(f.a, next)?.state === 'completed');
    expect(ran.map(row => row.request_id)).toEqual([a, next]);
    expect(f.store.readPmInput(f.a, a)).toMatchObject({ state: 'cancelled', attempt_id: claim.attempt_id, settlement: { state: 'cancelled', cleanup: 'confirmed' } });
  } finally { await processing.close(); f.store.close(); }
});

test('stop intent survives Supervisor restart as exact unknown; queued cancellation never launches', () => {
  const f = fixture();
  try {
    const payload = JSON.stringify({ text: 'next', quotes: [] });
    const a = f.accept(f.a, 'first'), next = f.accept(f.a, payload);
    const waiting = f.store.readPmInput(f.a, next)!;
    const queuedTarget = { target_request_id: next, expected_seq: waiting.seq, expected_attempt_id: null, expected_config_revision: waiting.config_revision };
    expect(f.store.requestPmStop(f.a, queuedTarget)).toMatchObject({ state: 'cancelled', attempt_id: null, settlement: { cleanup: 'confirmed' } });
    expect(f.store.readPmInput(f.a, next)?.request_id).toBe(next);
    // The admitted payload remains untouched for existing retention/idempotency.
    expect(f.store.acceptPmInput(f.a, next, payload, new Date().toISOString())?.state).toBe('cancelled');
    expect(f.store.readPmThread(f.a, null).entries.find(row => row.receipt.request_id === next)?.prompt).toBe('next');
    const claim = f.store.claimPmInput(f.a, randomUUID())!;
    const target = { target_request_id: a, expected_seq: claim.seq, expected_attempt_id: claim.attempt_id, expected_config_revision: claim.config_revision };
    const intent = f.store.requestPmStop(f.a, target)!;
    f.store.recoverPmInputs();
    expect(f.store.readPmInput(f.a, a)).toMatchObject({ state: 'unknown', stop_requested_at: intent.stop_requested_at, settlement: { reason: 'supervisor_restart', cleanup: 'unknown' } });
    expect(f.store.claimPmInput(f.a, randomUUID())).toBeNull();
    expect(f.store.settlePmInput(claim, a, claim.attempt_id!, completed)).toBe(false);
  } finally { f.store.close(); }
});


test('a naturally completed exact attempt after owner stop retains verified result, not cancelled', () => {
  const f = fixture();
  try {
    const id = f.accept(f.a, 'first'), claim = f.store.claimPmInput(f.a, randomUUID())!;
    const target = { target_request_id: id, expected_seq: claim.seq, expected_attempt_id: claim.attempt_id, expected_config_revision: claim.config_revision };
    const intent = f.store.requestPmStop(f.a, target)!;
    expect(f.store.settlePmInput(claim, id, claim.attempt_id!, completed)).toBe(true);
    expect(f.store.requestPmStop(f.a, target)).toMatchObject({ state: 'completed', stop_requested_at: intent.stop_requested_at, settlement: completed });
  } finally { f.store.close(); }
});
