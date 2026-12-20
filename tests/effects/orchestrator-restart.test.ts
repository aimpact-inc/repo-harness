import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ORCHESTRATOR_THREAD_ID } from '../../src/core/board/mailbox';
import type { MailboxHost } from '../../src/core/board/mailbox-wake';
import type { ExecutionSlotReader } from '../../src/core/board/seats-dispatch/execution-slots';
import {
  decideOrchestratorRestart, type OrchestratorBinding, type OrchestratorInputCheck, type OrchestratorOwnerEvidence, type OrchestratorRestartInput,
} from '../../src/core/board/seats-dispatch/orchestrator-restart';
import { seatHandoffPath, seatHandoffTemplate, seatResetRequestPath, seatResetTranscriptBytes, type InteractiveResetHost } from '../../src/core/board/seats-dispatch/seat-reset';
import { openAskQuestion } from '../../src/effects/board/attention-inbox/ask-question';
import { MailboxStore } from '../../src/effects/board/mailbox-store';
import { createOrchestratorRestart, type OrchestratorRestartPorts } from '../../src/effects/board/seats-dispatch/orchestrator-restart';
import { recordSeatSession, writeSeatHandoff, writeSeatResetRequest } from '../../src/effects/board/seats-dispatch/seat-reset';
import { tmpWorkspace } from '../helpers/repo-fixture';

const MIB = 1024 * 1024;
const REQUESTED = 1_000;

describe('orchestrator restart decision', () => {
  type Patch = { [K in keyof OrchestratorRestartInput]?: K extends 'repository_id' | 'slot' | 'open_questions' ? OrchestratorRestartInput[K] : Partial<OrchestratorRestartInput[K]> | null };
  const owner = (check: Partial<OrchestratorInputCheck> | null = {}, patch: Partial<OrchestratorOwnerEvidence> = {}) => ({ status: 'observed' as const, evidence: {
    hc_address: 't5', session_id: 's1', latest_input_sequence: 4,
    check: check === null ? null : { input_sequence: 4, working_turn: 2, pending_owner_input: 'none' as const, open_interaction: 'none' as const, ...check }, ...patch } });
  /** Idle Claude orchestrator at the cap, whose turn ended after the Stop request. */
  const decide = (patch: Patch = {}): string => {
    const base: OrchestratorRestartInput = {
      repository_id: '42',
      binding: { repository_id: '42', assignment_id: 'a1', session_id: 's1', host: 'claude', hc_address: 't5', queued_mail: false },
      terminal: { address: 't5', live: true, seat: 'orchestrator', repository_id: '42', status: 'idle', status_ms: REQUESTED + 1, turn: 3 },
      slot: 'free', owner: owner(), open_questions: 'none',
      session: { host: 'claude', session_id: 's1', transcript_bytes: 32 * MIB },
      request: { state: 'open', requested_at_ms: REQUESTED },
    };
    const input = Object.fromEntries(Object.entries(base).map(([key, value]) => {
      const change = patch[key as keyof Patch];
      return [key, change === undefined ? value : typeof value === 'object' && change !== null ? { ...value, ...(change as object) } : change];
    }));
    const decision = decideOrchestratorRestart(input as unknown as OrchestratorRestartInput);
    return decision.action === 'restart' ? decision.level : decision.reason;
  };
  const none = { state: 'none', requested_at_ms: null } as const;

  test.each([['claude', 20, 32], ['pi', 20, 32], ['antigravity', 2.5, 4]] as const)('%s restarts early from %d MiB and at the cap from %d MiB', (host, soft, hard) => {
    const at = (transcript_bytes: number, request: Patch['request'] = {}) => decide({ binding: { host }, session: { host, transcript_bytes }, request });
    expect([at(soft * MIB - 1, none), at(soft * MIB, none), at(hard * MIB - 1), at(hard * MIB)]).toEqual(['below_watermark', 'soft', 'soft', 'hard']);
    // Without the Stop request, the cap gives no exemption from the early-restart conditions.
    expect(at(hard * MIB, none)).toBe('soft');
  });

  test.each<[string, Patch]>([
    ['binding_unknown', { binding: null }],
    ['binding_unknown', { binding: { repository_id: '77' } }],
    ['host_unknown', { binding: { host: null } }],
    ['host_codex', { binding: { host: 'codex' }, session: { host: 'codex' } }],
    ['terminal_mismatch', { binding: { hc_address: 't6' } }],
    ['terminal_mismatch', { terminal: { seat: 'advisor' } }],
    ['terminal_mismatch', { terminal: { repository_id: '77' } }],
    ['terminal_mismatch', { terminal: { live: false } }],
    ['turn_running', { terminal: { status: 'working' } }],
    ['turn_running', { terminal: { status: 'blocked' } }],
    ['turn_unknown', { terminal: { status: null } }],
    ['execution_slot_held', { slot: 'held' }],
    ['execution_slot_unknown', { slot: 'unknown' }],
    ['mail_queued', { binding: { queued_mail: true } }],
    ['session_unknown', { session: null }],
    ['session_mismatch', { session: { session_id: 'older' } }],
    ['session_mismatch', { session: { host: 'pi' } }],
    ['transcript_size_unknown', { session: { transcript_bytes: null } }],
    ['request_released', { request: { state: 'released' } }],
    ['reset_running', { request: { state: 'running' } }],
    ['reset_outcome_unknown', { request: { state: 'attempted' } }],
    ['turn_end_unconfirmed', { terminal: { status_ms: REQUESTED } }],
    ['turn_end_unconfirmed', { terminal: { status_ms: null } }],
    ['owner_evidence_unknown', { owner: { status: 'unavailable', reason: 'no producer' } }],
    ['owner_evidence_unknown', { owner: owner({}, { session_id: 'older' }) }],
    ['owner_evidence_unknown', { owner: owner({}, { hc_address: 't6' }) }],
    ['owner_line_unchecked', { owner: owner(null) }],
    ['owner_line_unchecked', { owner: owner({ input_sequence: 3 }) }],
    ['owner_check_stale', { owner: owner({ input_sequence: 5 }) }],
    ['owner_check_stale', { owner: owner({ working_turn: 1 }) }],
    ['owner_check_stale', { owner: owner({ working_turn: 3 }) }],
    ['owner_input_pending', { owner: owner({ pending_owner_input: 'present' }) }],
    ['owner_evidence_unknown', { owner: owner({ pending_owner_input: 'unknown' }) }],
    ['interaction_open', { owner: owner({ open_interaction: 'present' }) }],
    ['interaction_unknown', { owner: owner({ open_interaction: 'unknown' }) }],
  ])('the cap does not override %s (%j)', (reason, patch) => {
    expect(decide(patch)).toBe(reason);
  });

  test.each<[string, Patch]>([
    ['interaction_open', { open_questions: 'present' }],
    ['interaction_unknown', { open_questions: 'unknown' }],
  ])('%s of rh ask holds only an early restart (%j)', (reason, patch) => {
    expect(decide({ ...patch, session: { transcript_bytes: 20 * MIB }, request: none })).toBe(reason);
    expect(decide(patch)).toBe('hard');
  });
});

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()!(); });

const SOURCE = join(import.meta.dir, '../../src');
const FOREGROUND = { claude: 'claude', pi: 'pi', antigravity: 'agy' } as const;

/**
 * A disposable home, a real mailbox store and a fake `hc`. The fake agent records its new session and its
 * acknowledgement with the product writers, as the SessionStart hook and `rh seats ack-reset` do.
 */
function seat(host: InteractiveResetHost, transcriptBytes: number) {
  const home = tmpWorkspace('orchestrator-restart');
  const repositoryId = 910_000_000 + Math.floor(Math.random() * 80_000_000);
  const identity = { seat: 'orchestrator' as const, repository: String(repositoryId) };
  const handoff = seatHandoffPath(identity);
  const store = new MailboxStore(join(home, 'mailbox.sqlite'));
  cleanups.push(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(join('/tmp/repo-harness-seats', identity.repository), { recursive: true, force: true });
  });
  const statePath = join(home, 'state.json');
  const readState = () => JSON.parse(readFileSync(statePath, 'utf8'));
  const state = (patch: Record<string, unknown>) => writeFileSync(statePath, JSON.stringify({ ...(existsSync(statePath) ? readState() : {}), ...patch }));
  state({ turn: 3, status: 'idle', status_ms: Date.now() - 30_000, agent: FOREGROUND[host], signal: true, terminals: ['t5'] });
  const keysPath = join(home, 'keys.log');
  writeFileSync(join(home, 'hc'), `#!${process.execPath}
const fs = require('node:fs');
const [cmd, , ...rest] = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, 'utf8'));
const save = () => fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(st));
const out = value => console.log(JSON.stringify(value));
const identity = ${JSON.stringify(identity)};
const env = { REPO_HARNESS_SEAT: 'orchestrator', REPO_HARNESS_SEAT_REPOSITORY: identity.repository };
const reset = () => import(${JSON.stringify(join(SOURCE, 'effects/board/seats-dispatch/seat-reset-store.ts'))});
const start = async source => {
  if (!st.signal) return;
  const { recordSeatSession, recordSeatResetSessionStarted } = await reset();
  const session = { sessionId: 's2', transcriptPath: ${JSON.stringify(join(home, 'next.jsonl'))}, source, host: ${JSON.stringify(host)}, model: null, effort: null };
  fs.writeFileSync(session.transcriptPath, '');
  recordSeatSession(identity, session, new Date());
  recordSeatResetSessionStarted(identity, session, new Date());
};
const ack = async () => {
  const { ackSeatReset, readRequest } = await reset();
  ackSeatReset(readRequest(identity).requestedAt, env);
};
if (cmd === 'ls') out({ terminals: st.terminals.map(address => ({ address, state: 'live' })) });
else if (cmd === 'get') out({ address: rest.at(-1), name: null, state: 'live', turn: st.turn, cwd: ${JSON.stringify(home)}, pid: 1, reason: null,
  status: { state: st.status }, status_ms: st.status_ms, labels: { 'repo-harness.seat': 'orchestrator', 'repo-harness.repository': identity.repository },
  foreground: st.agent === null ? { pid: 1, name: 'zsh', argv: ['zsh'], cwd: '/' } : { pid: 2, name: st.agent, argv: [st.agent], cwd: '/' } });
else if (cmd === 'keys') {
  const line = rest.slice(1).filter(key => key !== 'enter').map(key => (key === 'space' ? ' ' : key)).join('').replace(/^t5/u, '');
  fs.appendFileSync(${JSON.stringify(keysPath)}, line + '\\n');
  if (line === '/clear' || line === '/new') await start('clear');
  if (line === '/exit' || line === '/quit') { if (st.signal) st.agent = null; }
  if (line.startsWith('sh ')) { st.agent = ${JSON.stringify(FOREGROUND[host])}; await start('startup'); await ack(); }
  save();
  out({ turn: st.turn });
} else if (cmd === 'send') {
  fs.appendFileSync(${JSON.stringify(keysPath)}, 'send ' + rest.at(-2) + '\\n');
  await ack();
  out({ started: true, turn: st.turn });
} else process.exit(64);
`, { mode: 0o755 });
  const env = { HOME: home, REPO_HARNESS_HOME: join(home, '.repo-harness'), PATH: `${home}:/usr/bin:/bin` };

  const transcript = host === 'antigravity' ? join(home, '.gemini/antigravity-cli/brain/s1/.system_generated/logs/transcript.jsonl') : join(home, 's1.jsonl');
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, '');
  truncateSync(transcript, transcriptBytes);
  recordSeatSession(identity, { sessionId: 's1', transcriptPath: transcript, source: 'startup', host, model: null, effort: null }, new Date(Date.now() - 3_600_000));
  const assignmentId = randomUUID();
  store.registerAssignment({ repository_id: identity.repository, thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', assignment_id: assignmentId,
    session_id: 's1', host: host as MailboxHost, native_session_id: null, hc_address: 't5', created_at: new Date().toISOString() }, `digest-${assignmentId}`);
  const bound = store.findActiveAssignment(identity.repository, ORCHESTRATOR_THREAD_ID, 'orchestrator')!;

  /** The input record of this session: the orchestrator checked line 1 in hc turn 2, which then ended as turn 3. */
  const input = { latest: 1 };
  const executionSlots: ExecutionSlotReader = id => ({ status: 'observed', slots: store.listSlots().filter(slot => slot.repository_id === id)
    .map(slot => ({ ...slot, hc_address: store.findTargetByAssignmentId(slot.assignment_id)?.hc_address ?? null })) });
  const model = { model: null, effort: null, modeKnown: true } as const;
  const runtime = host === 'antigravity' ? 'agy' : host;
  const composed = `${seatHandoffTemplate()}\ncomposed by rh\n`;
  const ports: OrchestratorRestartPorts = {
    env, executionSlots,
    readBinding: id => {
      const active = store.findActiveAssignment(id, ORCHESTRATOR_THREAD_ID, 'orchestrator');
      if (active === null) return { status: 'observed', binding: null };
      const target = store.findTargetByAssignmentId(active.assignment_id)!;
      return { status: 'observed', binding: { repository_id: id, assignment_id: active.assignment_id, session_id: active.session_id, host: target.host,
        hc_address: target.hc_address, queued_mail: store.queuedSeatBatch(active.assignment_id) !== null } satisfies OrchestratorBinding };
    },
    readOwner: () => ({ status: 'observed', evidence: { hc_address: 't5', session_id: 's1', latest_input_sequence: input.latest,
      check: { input_sequence: 1, working_turn: 2, pending_owner_input: 'none', open_interaction: 'none' } } }),
    composeHandoff: async () => composed,
    resolveLaunch: () => ({ runtime, model: async () => model }),
    relaunch: async () => ({ argv: ['/bin/sh', '-c', `exec ${runtime}`], runtime, ...model }),
    timeouts: { signalMs: 1, evidenceMs: 1, exitMs: 1, pollMs: 1 },
  };
  return {
    repositoryId, identity, handoff, store, bound, input, ports, state, composed, env,
    keys: () => (existsSync(keysPath) ? readFileSync(keysPath, 'utf8').trim().split('\n') : []),
    /** The Stop hook asked at `at`, the seat wrote its handoff, and its turn ended. */
    stopRequest(text: string, at = Date.now() - 60_000) {
      writeSeatResetRequest(identity, new Date(at), { transcriptPath: transcript, transcriptBytes, action: 'reset', host });
      writeSeatHandoff(identity, Buffer.from(text));
    },
    claims: () => readdirSync(dirname(handoff)).filter(name => name.startsWith('claim-')),
  };
}

const own = `${seatHandoffTemplate()}\nwritten by the seat\n`;

describe('orchestrator restart runner', () => {
  test.each([['claude', ['/clear', 'send t5']], ['pi', ['/new', 'send t5']]] as const)('%s at the cap resets in place with the handoff of the seat', async (host, keys) => {
    const fixture = seat(host, seatResetTranscriptBytes(host));
    fixture.stopRequest(own);
    const restart = createOrchestratorRestart(fixture.ports);
    const [first, second] = await Promise.all([restart.check(fixture.repositoryId), restart.check(fixture.repositoryId)]);
    expect(first).toEqual({ status: 'restarted', level: 'hard', terminal: 't5', relaunched: false, log_errors: [] });
    expect(second).toEqual({ status: 'held', reason: 'restart_running' });
    expect(fixture.keys()).toEqual([...keys]);
    expect(readFileSync(fixture.handoff, 'utf8')).toBe(own);
    fixture.store.bindSession(fixture.bound.assignment_id, 's2');
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'below_watermark' });
  });

  test('agy at the cap exits and confirms the relaunch in the same terminal', async () => {
    const fixture = seat('antigravity', 4 * MIB);
    fixture.stopRequest(own);
    expect(await createOrchestratorRestart(fixture.ports).check(fixture.repositoryId)).toMatchObject({ status: 'restarted', level: 'hard', terminal: 't5', relaunched: true });
    expect(fixture.keys()).toEqual(['/exit', expect.stringMatching(/^sh \/tmp\/repo-harness-seats\//u)]);
  });

  test('an early restart records its own request and the composed handoff, and waits for an open rh ask question', async () => {
    const fixture = seat('claude', 20 * MIB);
    const restart = createOrchestratorRestart(fixture.ports);
    expect(await createOrchestratorRestart({ ...fixture.ports, composeHandoff: async () => null }).check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'handoff_unavailable' });
    expect(existsSync(seatResetRequestPath(fixture.identity))).toBe(false);
    expect(await restart.check(fixture.repositoryId)).toMatchObject({ status: 'restarted', level: 'soft' });
    expect(readFileSync(fixture.handoff, 'utf8')).toBe(fixture.composed);

    const asked = seat('claude', 20 * MIB);
    const unused = () => { throw new Error('not used by an open question'); };
    openAskQuestion({
      question: 'Which name?', boundary: 'ordinary', repository_id: asked.identity.repository, env: asked.env,
      mailbox: {
        callerThread: () => ({ status: 'ok', repository_id: asked.identity.repository, thread_id: 'issue:45' }),
        send: () => ({ status: 'ok', message_state: 'queued' }), voidRequest: unused, acknowledgeRequest: unused, inspect: unused,
      },
    });
    expect(await createOrchestratorRestart(asked.ports).check(asked.repositoryId)).toEqual({ status: 'held', reason: 'interaction_open' });
    expect(asked.keys()).toEqual([]);
  });

  test('an expired Stop request is renewed with the handoff that the seat wrote for it', async () => {
    const fixture = seat('claude', 32 * MIB);
    fixture.stopRequest(own, Date.now() - 45 * 60_000);
    expect(await createOrchestratorRestart(fixture.ports).check(fixture.repositoryId)).toMatchObject({ status: 'restarted', level: 'hard' });
    expect(readFileSync(fixture.handoff, 'utf8')).toBe(own);
  });

  test('queued mail, which a relaunch would supersede, and a second labelled terminal leave the seat untouched', async () => {
    const fixture = seat('claude', 32 * MIB);
    fixture.stopRequest(own);
    const restart = createOrchestratorRestart(fixture.ports);
    const message = fixture.store.insertMessage({ message_id: 'm1', sender_assignment_id: fixture.bound.assignment_id, sender_session_id: 's1', recipient: fixture.bound,
      purpose: 'report', body: 'done', created_at: new Date().toISOString() });
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'mail_queued' });
    fixture.store.setMessageState(message.message_id, 'acknowledged');
    fixture.state({ terminals: ['t5', 't6'] });
    expect(await restart.check(fixture.repositoryId)).toMatchObject({ status: 'failed', code: 'requester_not_found', outcome: 'nothing_sent' });
    expect(fixture.keys()).toEqual([]);
  });

  test.each([
    ['an owner line', 'requester_held', (f: ReturnType<typeof seat>) => { f.input.latest = 2; }],
    ['a wake lease', 'requester_busy', (f: ReturnType<typeof seat>) => { f.store.writeSlot({ ...f.bound, wake_id: 'w1' }); }],
    ['a new turn', 'requester_busy', (f: ReturnType<typeof seat>) => { f.state({ turn: 4 }); }],
    ['a redispatch', 'requester_held', (f: ReturnType<typeof seat>) => {
      f.store.registerAssignment({ repository_id: f.identity.repository, thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', assignment_id: 'next', session_id: 's1',
        host: 'claude', native_session_id: null, hc_address: 't5', created_at: new Date().toISOString() }, 'digest-next');
    }],
  ] as const)('%s after the decision stops the reset before its first key', async (_name, code, change) => {
    const fixture = seat('claude', 32 * MIB);
    fixture.stopRequest(own);
    let changed = false;
    const resolveLaunch = () => { if (!changed) change(fixture); changed = true; return fixture.ports.resolveLaunch(fixture.identity); };
    expect(await createOrchestratorRestart({ ...fixture.ports, resolveLaunch }).check(fixture.repositoryId)).toMatchObject({ status: 'failed', code, outcome: 'nothing_sent' });
    expect(fixture.keys()).toEqual([]);
    expect(fixture.claims()).toEqual([]);
  });

  test('keys without a new session are an unknown outcome that no later check retries', async () => {
    const fixture = seat('claude', 32 * MIB);
    fixture.stopRequest(own);
    fixture.state({ signal: false });
    const restart = createOrchestratorRestart(fixture.ports);
    expect(await restart.check(fixture.repositoryId)).toMatchObject({ status: 'failed', outcome: 'uncertain' });
    const typed = fixture.keys();
    expect(typed).toEqual(['/clear', '/clear', '/clear', '/clear', '/exit']);
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'reset_outcome_unknown' });
    expect(fixture.keys()).toEqual(typed);
  });

  test('close stops a check before its first key', async () => {
    const fixture = seat('claude', 32 * MIB);
    fixture.stopRequest(own);
    const restart = createOrchestratorRestart(fixture.ports);
    const run = restart.check(fixture.repositoryId);
    await restart.close();
    expect(await run).toMatchObject({ status: 'failed', code: 'requester_held', outcome: 'nothing_sent' });
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'supervisor_stopping' });
    expect(fixture.keys()).toEqual([]);
  });
});
