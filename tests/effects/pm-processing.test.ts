import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MailboxStore, type PmInputScope, type PmInputRow } from '../../src/effects/board/mailbox-store';
import { startPmProcessing, type SupervisorPmExecutor } from '../../src/effects/board/pm-processing';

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
    settlePmInput: (s: PmInputScope, id: string, attempt: string, state: 'completed' | 'unknown') => store.settlePmInput(s, id, attempt, state),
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
    return { state: 'completed' };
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
test('noncooperative driver leaves unknown on bounded close; later result does not settle or replay', async () => {
  const f = fixture();
  let finish!: (result: { state: 'completed' }) => void;
  const blocked = new Promise<{ state: 'completed' }>(resolve => { finish = resolve; });
  const ran: PmInputRow[] = [];
  const first = f.accept(f.a, 'first'), next = f.accept(f.a, 'next');
  const driver: SupervisorPmExecutor = async row => { ran.push(row); return blocked; };
  const processing = startPmProcessing(f.queue, {}, driver, { locate: f.locate, drainMs: 20, fallbackMs: 10 });
  try {
    await wait(() => ran.length === 1);
    const before = Date.now();
    await processing.close();
    expect(Date.now() - before).toBeLessThan(1000);
    expect(f.store.readPmInput(f.a, first)).toMatchObject({ state: 'unknown', blocked_reason: 'outcome_unknown' });
    expect(f.store.readPmInput(f.a, next)).toMatchObject({ state: 'queued', blocked_reason: 'earlier_outcome_unknown' });
    finish({ state: 'completed' });
    await Bun.sleep(25);
    expect(f.store.readPmInput(f.a, first)?.state).toBe('unknown');
    f.store.recoverPmInputs();
    const again = startPmProcessing(f.queue, {}, driver, { locate: f.locate, fallbackMs: 10, drainMs: 20 });
    try { await Bun.sleep(40); expect(ran.map(row => row.request_id)).toEqual([first]); } finally { await again.close(); }
  } finally { finish({ state: 'completed' }); await processing.close(); f.store.close(); }
});
test('reused registration cannot claim another project before exact identity proof', async () => {
  const f = fixture();
  const a = f.accept(f.a, 'first'), b = f.accept(f.b, 'other');
  const ran: string[] = [];
  const processing = startPmProcessing(f.queue, {}, async row => { ran.push(row.request_id); return { state: 'completed' }; },
    { locate: async head => head.repository_id === f.a.repository_id ? f.b.repo_key : null, fallbackMs: 10 });
  try {
    await wait(() => f.counts().claimed > 0);
    expect(ran).toEqual([]);
    expect(f.store.readPmInput(f.a, a)?.state).toBe('queued');
    expect(f.store.readPmInput(f.b, b)?.state).toBe('queued');
  } finally { await processing.close(); f.store.close(); }
});
