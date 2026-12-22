import { afterEach, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { evaluateBoardAttention } from '../../src/core/board/attention';
import { evaluateReapSeat, type BoardReapSeatInputV1 } from '../../src/core/board/attention-inbox/reap';
import type { BoardReapHostPortsV1, BoardSeatTerminalReadV1, BoardV1 } from '../../src/core/board/board-contract';
import { parentWorkerCounts } from '../../src/core/board/seats-dispatch/desk';
import type { ExecutionSlotReader } from '../../src/core/board/seats-dispatch/execution-slots';
import { HANDOFF_SECTIONS, seatHandoffPath, seatResetRequestPath } from '../../src/core/board/seats-dispatch/seat-reset';
import { execution } from '../../src/effects/board/board-snapshot/collect-seat-observations';
import { mailboxExecutionSlotReader, unboundExecutionSlotReader, withExecutionSlots } from '../../src/effects/board/execution-slots';
import { mailboxServicePaths } from '../../src/effects/board/mailbox-paths';
import { MailboxStore } from '../../src/effects/board/mailbox-store';
import { runSeatReset, type SeatResetError } from '../../src/effects/board/seats-dispatch/seat-reset';

const REPOSITORY = '42';
const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()!(); });

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'execution-slot-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A worker that hc has reported idle for one hour. */
const idleWorker = (address: string, issue = '45'): BoardSeatTerminalReadV1 => ({
  address, name: null, agent: 'codex', state: 'live', status: 'idle', status_kind: null, status_msg: null, status_ms: NOW - 3_600_000,
  turn: 3, cwd: null, where: 'space / tab', agent_pid: 7, labels: { seat: 'worker-opus-high', issue, parent: '9' },
});

function mailbox() {
  const store = new MailboxStore(join(workspace(), 'mailbox.sqlite'));
  cleanups.push(() => store.close());
  let sequence = 0;
  const register = (repository_id: string, hc_address: string) => {
    const assignment_id = randomUUID();
    store.registerAssignment({ repository_id, thread_id: 'issue:45', role: 'worker', assignment_id, session_id: `session-${assignment_id}`,
      host: 'codex', native_session_id: null, hc_address, created_at: new Date(NOW).toISOString() }, `digest-${assignment_id}`);
    return store.findActiveSeatByAssignmentId(assignment_id)!;
  };
  const hold = (seat: ReturnType<typeof register>) => store.writeSlot({ ...seat, wake_id: `wake-${sequence += 1}` });
  const readSlots: ExecutionSlotReader = repositoryId => ({
    status: 'observed',
    slots: store.listSlots().filter(slot => slot.repository_id === repositoryId)
      .map(slot => ({ ...slot, hc_address: store.findTargetByAssignmentId(slot.assignment_id)?.hc_address ?? null })),
  });
  return { store, register, hold, readSlots };
}

function fakeHost(terminals: readonly BoardSeatTerminalReadV1[]) {
  const closed: string[] = [];
  const host = {
    seatTerminals: () => ({ status: 'observed', terminals }),
    closeoutTerminals: () => ({ status: 'observed', terminals }),
    closeTerminal: (address: string) => { closed.push(address); return { status: 'closed' }; },
    childProcessCounts: () => ({ status: 'observed', counts: new Map() }),
    seatRead: () => ({ status: 'observed', text: 'running', complete: true, why: null }),
  } as unknown as BoardReapHostPortsV1;
  return { host, closed };
}

test('a lease keeps its own terminal busy after ACK, a session change and a redispatch, until its release', () => {
  const { store, register, hold, readSlots } = mailbox();
  const first = register(REPOSITORY, 't1');
  const message = store.insertMessage({ message_id: 'm1', sender_assignment_id: first.assignment_id, sender_session_id: first.session_id,
    recipient: first, purpose: 'coordinate', body: 'fix CI', created_at: new Date(NOW).toISOString() });
  hold(first);
  store.setMessageState(message.message_id, 'acknowledged');
  store.bindSession(first.assignment_id, 'session-after-clear');
  register(REPOSITORY, 't2');
  hold(register('77', 't3'));
  const { host, closed } = fakeHost(['t1', 't2', 't3'].map(address => idleWorker(address)));
  const guarded = withExecutionSlots(host, readSlots);
  const states = () => {
    const read = guarded.seatTerminals(REPOSITORY);
    if (read.status === 'unavailable') throw new Error(read.reason);
    const rows = read.terminals as readonly (BoardSeatTerminalReadV1 & { readonly execution_slot: string })[];
    return { slots: rows.map(row => row.execution_slot), counts: parentWorkerCounts(rows.map(row => ({ ...row, seat: row.labels.seat, parent: '9' })) as never, '9') };
  };
  expect(states()).toEqual({ slots: ['held', 'free', 'free'], counts: { busy: 1, live: 3 } });
  expect(guarded.closeTerminal('t1')).toEqual({ status: 'unavailable', reason: 'execution_slot_held' });

  store.deleteSlot(first.assignment_id, first.session_id);
  expect(states().counts).toEqual({ busy: 0, live: 3 });
  expect(guarded.closeTerminal('t1')).toEqual({ status: 'closed' });
  expect(closed).toEqual(['t1']);
});

test('the kill refuses a lease that starts after the list, an unreadable mailbox and an address outside the list', () => {
  const { register, hold, readSlots } = mailbox();
  const seat = register(REPOSITORY, 't1');
  let available = true;
  const { host, closed } = fakeHost([idleWorker('t1'), idleWorker('t2')]);
  const guarded = withExecutionSlots(host, id => (available ? readSlots(id) : { status: 'unavailable', reason: 'mailbox_daemon_unavailable' }));
  guarded.closeoutTerminals(REPOSITORY);
  hold(seat);
  expect(guarded.closeTerminal('t1')).toEqual({ status: 'unavailable', reason: 'execution_slot_held' });
  available = false;
  expect(guarded.closeTerminal('t2')).toEqual({ status: 'unavailable', reason: 'execution_slot_unknown' });
  available = true;
  expect(guarded.closeTerminal('t8')).toEqual({ status: 'unavailable', reason: 'execution_slot_unknown' });
  expect(closed).toEqual([]);
});

test('a process outside the Supervisor reads no lease only when no mailbox ran, and never guesses', () => {
  const env = { HOME: workspace() };
  expect(unboundExecutionSlotReader(env)(REPOSITORY)).toEqual({ status: 'observed', slots: [] });
  const { directory, databasePath } = mailboxServicePaths(env);
  mkdirSync(directory, { recursive: true });
  writeFileSync(databasePath, '');
  expect(unboundExecutionSlotReader(env)(REPOSITORY)).toEqual({ status: 'unavailable', reason: 'mail_caller_unbound' });
  const lease = { repository_id: REPOSITORY, thread_id: 'issue:45', role: 'worker' as const, assignment_id: 'a', session_id: 's', wake_id: 'w', hc_address: 't1' };
  const read = (slots: unknown) => mailboxExecutionSlotReader(env, () => ({ ok: true, result: { slots } }))(REPOSITORY);
  expect(read([lease])).toEqual({ status: 'observed', slots: [lease] });
  for (const invalid of [undefined, [{ ...lease, hc_address: undefined }], [{ ...lease, repository_id: '77' }]]) {
    expect(read(invalid)).toEqual({ status: 'unavailable', reason: 'mailbox_client_failed' });
  }
});

test.each([['free', null], ['held', 'execution_slot_held'], ['unknown', 'execution_slot_unknown']] as const)(
  'reap reads a %s slot of an idle seat whose worktree is gone', (execution_slot, reason) => {
    const root = '/tmp/repo-wt-45-x';
    const input: BoardReapSeatInputV1 = {
      terminal: { ...idleWorker('t1'), execution_slot }, now_ms: NOW, caller_terminal: null,
      worktrees: { status: 'observed', primary: '/repo', linked: [], slugs: [] },
      foreground: { status: 'managed_worktree', root, slug: '45-x', root_state: 'missing' },
      launch_cwd: { status: 'observed', in_worktree_root: true, in_primary_checkout: false, in_other_existing_checkout: false },
      children: { status: 'observed', has_live_child: false },
    };
    expect(evaluateReapSeat(input)).toMatchObject({ selected: reason === null, reason });
  });

test('a lease behind an idle status is a running turn for the stall rules', () => {
  const { register, hold, readSlots } = mailbox();
  hold(register(REPOSITORY, 't1'));
  const { host } = fakeHost([idleWorker('t1'), idleWorker('t2')]);
  const board = (at: number): BoardV1 => {
    const observed_at = new Date(at).toISOString();
    return {
      observed_at, parent: { number: 9 }, plan: { status: 'absent', truncated: false }, merge_hold: { status: 'none' }, pull_requests: [],
      items: [{ number: 45, state: 'open', pull_requests: [], labels: [], blocked_by: [], claim: { status: 'none' },
        claim_status: { status_kind: 'none' }, open_questions: { status: 'observed', questions: [] } }],
      path_owners: { status: 'observed', owners: [] }, daily_run: { status: 'unavailable', reason: 'fixture' },
      tooling: { hc: { status: 'unavailable', reason: 'fixture' } },
      ...execution(withExecutionSlots(host, readSlots), '9', 42, new Set(['45']), new Set(), observed_at,
        rows => rows.map(({ cwd: _cwd, agent_pid: _pid, ...row }) => ({ ...row, branch: null })), text => text),
    } as unknown as BoardV1;
  };
  const previous = board(NOW);
  expect(previous.seat_liveness).toMatchObject({ status: 'observed', probes: [{ address: 't1', status_ms: null }] });
  const findings = (current: BoardV1) => evaluateBoardAttention(current, previous).findings
    .filter(({ rule }) => rule === 'A13' || rule === 'A22').map(({ rule, terminals }) => [rule, ...terminals]);
  // The idle time before the wake is no stall: only an unchanged turn past the bound is.
  expect(findings(board(NOW + 60_000))).toEqual([['A13', 't2']]);
  expect(findings(board(NOW + 600_000)).sort()).toEqual([['A13', 't2'], ['A22', 't1']]);
});

test.each(['held', 'unknown', 'free'] as const)('seat reset types into an idle seat only when its slot is free: %s', async (slot) => {
  const root = workspace();
  const identity = { seat: 'orchestrator' as const, repository: String(900_000_000 + Math.floor(Math.random() * 99_999_999)) };
  const handoff = seatHandoffPath(identity);
  const requestedAt = new Date(Date.now() - 60_000).toISOString();
  cleanups.push(() => rmSync(join('/tmp/repo-harness-seats', identity.repository), { recursive: true, force: true }));
  mkdirSync(dirname(handoff), { recursive: true, mode: 0o700 });
  const text = HANDOFF_SECTIONS.map(section => `## ${section}\n\nstate\n`).join('\n');
  writeFileSync(handoff, text);
  writeFileSync(seatResetRequestPath(identity), JSON.stringify({ requested_at: requestedAt, transcript_bytes: 1, action: 'reset' }));
  const log = join(root, 'keys.log');
  writeFileSync(join(root, 'hc'), `#!${process.execPath}
const [cmd, ...rest] = process.argv.slice(2);
const out = value => { console.log(JSON.stringify(value)); process.exit(0); };
const terminal = (address, seat) => ({ address, name: null, state: 'live', turn: 3, cwd: ${JSON.stringify(root)}, pid: 1, reason: null, status: { state: 'idle' },
  foreground: { pid: 2, name: 'claude', argv: ['claude'], cwd: '/' }, labels: { 'repo-harness.seat': seat, 'repo-harness.repository': '${identity.repository}' } });
if (cmd === 'ls') out({ terminals: [{ address: 't5', state: 'live' }], hidden_finished: 0, machines: [] });
if (cmd === 'get') out(rest.at(-1) === 't5' ? terminal('t5', 'orchestrator') : terminal('t2', 'worker-opus-high'));
if (cmd === 'wait') out({ ended: true, reason: 'status', status: 'idle', turn: 3 });
if (cmd === 'keys' || cmd === 'send') { require('node:fs').appendFileSync(${JSON.stringify(log)}, rest.join(' ') + '\\n'); out({ status: null, turn: 4 }); }
out({ started: null, turn: 4 });
`, { mode: 0o755 });
  const env = { HOME: root, REPO_HARNESS_HOME: join(root, 'state'), HC_TERMINAL_ID: 't2', PATH: `${root}:/usr/bin:/bin` };
  if (slot === 'unknown') {
    mkdirSync(mailboxServicePaths(env).directory, { recursive: true });
    writeFileSync(mailboxServicePaths(env).databasePath, '');
  }
  const model = { model: 'fable', effort: 'high', modeKnown: true } as const;
  const failure = await runSeatReset(identity, createHash('sha256').update(text).digest('hex'), {
    env,
    timeouts: { signalMs: 1, evidenceMs: 1, exitMs: 1, pollMs: 1 },
    resolveLaunch: () => ({ runtime: 'claude', model: async () => model }),
    relaunch: async () => { throw new Error('no relaunch in this fixture'); },
    supervisor: { terminal: 't5', turn: 3, hold: () => null, reserveRelaunch: () => ({ status: 'reserved', unconfirmed: () => {}, cancel: () => {} }) },
    executionSlots: repository_id => slot === 'unknown' ? { status: 'unavailable' as const, reason: 'mailbox_unreadable' } : { status: 'observed' as const, slots: slot === 'free' ? []
      : [{ repository_id, thread_id: 'orchestrator', role: 'orchestrator' as const, assignment_id: 'a', session_id: 's', wake_id: 'w', hc_address: 't5' }] },
  }).then(() => null, (error: SeatResetError) => error);
  if (slot === 'free') {
    expect(readFileSync(log, 'utf8')).toContain('t5');
    return;
  }
  expect([failure?.code, failure?.outcome]).toEqual(['requester_busy', 'nothing_sent']);
  expect(existsSync(log)).toBe(false);
  // No claim is spent, so the same request can run after the release.
  expect(readdirSync(dirname(handoff)).filter(name => name.startsWith('claim-') && !name.endsWith('.active'))).toEqual([]);
});
