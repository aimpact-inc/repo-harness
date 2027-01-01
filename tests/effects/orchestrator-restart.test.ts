import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { composeOrchestratorHandoff, createSupervisorRestart } from '../../src/cli/commands/board/orchestrator-restart';
import { bbsContext, type BbsJournalV1, type BbsRowV1 } from '../../src/core/board/bbs';
import { BBS_PROTOCOL } from '../../src/core/board/bbs/contract';
import { ORCHESTRATOR_THREAD_ID } from '../../src/core/board/mailbox';
import type { MailboxHost } from '../../src/core/board/mailbox-wake';
import type { ExecutionSlotReader } from '../../src/core/board/seats-dispatch/execution-slots';
import {
  decideOrchestratorRestart, type OrchestratorBinding, type OrchestratorInputCheck, type OrchestratorOwnerEvidence, type OrchestratorRestartHold, type OrchestratorRestartInput,
} from '../../src/core/board/seats-dispatch/orchestrator-restart';
import { missingHandoffSections, seatHandoffPath, seatHandoffTemplate, seatResetLogPath, seatResetRequestPath, seatResetTranscriptBytes, type InteractiveResetHost } from '../../src/core/board/seats-dispatch/seat-reset';
import { DEFAULT_SEATS_CONFIG } from '../../src/core/board/seats-settings';
import { openAskQuestion } from '../../src/effects/board/attention-inbox/ask-question';
import { mailboxClientRequestAsync } from '../../src/effects/board/mailbox-client';
import { startMailboxService } from '../../src/effects/board/mailbox-service';
import { MailboxStore } from '../../src/effects/board/mailbox-store';
import { confirmOrchestratorInput, recordOrchestratorSubmit } from '../../src/effects/board/seats-dispatch/orchestrator-input';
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
  const decisionFor = (patch: Patch) => {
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
    return decideOrchestratorRestart(input as unknown as OrchestratorRestartInput);
  };
  const decide = (patch: Patch = {}): string => {
    const decision = decisionFor(patch);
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
    ['terminal_mismatch', { terminal: { seat: 'worker-opus-high' } }],
    ['terminal_mismatch', { terminal: { repository_id: '77' } }],
    ['terminal_mismatch', { terminal: { live: false } }],
    ['turn_running', { terminal: { status: 'working' } }],
    ['turn_running', { terminal: { status: 'blocked' } }],
    ['turn_unknown', { terminal: { status: null } }],
    ['turn_not_idle', { terminal: { status: 'done' } }],
    ['execution_slot_held', { slot: 'held' }],
    ['execution_slot_unknown', { slot: 'unknown' }],
    ['mail_queued', { binding: { queued_mail: true } }],
    ['session_unknown', { session: null }],
    ['session_mismatch', { session: { session_id: 'older' } }],
    ['session_mismatch', { session: { host: 'pi' } }],
    ['transcript_size_unknown', { session: { transcript_bytes: null } }],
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
    const done = decisionFor({ ...patch, terminal: { status: 'done', ...patch.terminal } });
    expect(done.action).toBe(reason === 'turn_not_idle' ? 'prepare' : 'hold');
  });

  test('done cannot prepare an early restart or create a request at the cap', () => {
    const terminal = { status: 'done' };
    expect(decisionFor({ terminal, session: { transcript_bytes: 20 * MIB - 1 } }).action).toBe('hold');
    expect(decisionFor({ terminal, session: { transcript_bytes: 20 * MIB } }).action).toBe('hold');
    expect(decisionFor({ terminal, request: none }).action).toBe('hold');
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
function seat(host: InteractiveResetHost, transcriptBytes: number, launchModel: string | null = null) {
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
  state({ turn: 3, status: 'idle', status_ms: Date.now() - 30_000, agent: FOREGROUND[host], signal: true, ack: true, terminals: ['t5'] });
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
  if (!st.ack) return;
  const { ackSeatReset, readRequest } = await reset();
  ackSeatReset(readRequest(identity).requestedAt, env);
};
if (cmd === 'ls') out({ terminals: st.terminals.map(address => ({ address, state: 'live' })) });
else if (cmd === 'get') out({ address: rest.at(-1), name: null, state: 'live', turn: st.turn, cwd: ${JSON.stringify(home)}, pid: 1, reason: null,
  status: { state: st.status }, status_ms: st.status_ms, labels: { 'repo-harness.seat': 'orchestrator', 'repo-harness.repository': identity.repository },
  foreground: st.agent === null ? { pid: 1, name: 'zsh', argv: ['zsh'], cwd: '/' } : { pid: 2, name: st.agent, argv: [st.agent], cwd: '/' } });
else if (cmd === 'send') {
  const line = rest.at(-1);
  if (st.refusal) { console.error(JSON.stringify({ error: st.refusal })); process.exit(9); }
  const command = line.startsWith('You are ') ? 'prompt' : line;
  const mail = async (call, file) => {
    const { mailboxClientRequestAsync } = await import(${JSON.stringify(join(SOURCE, 'effects/board/mailbox-client.ts'))});
    fs.writeFileSync(file, JSON.stringify(await mailboxClientRequestAsync(process.env, call.key, call.request)));
  };
  fs.appendFileSync(${JSON.stringify(keysPath)}, (rest[0] === '--if' ? rest[1] + ' ' : '') + command + '\\n');
  if (line === '/clear' || line === '/new') await start('clear');
  else if (line === '/exit' || line === '/quit') {
    if (st.signal) st.agent = null;
    if (st.mailAfterExit) await mail(st.mailAfterExit, ${JSON.stringify(join(home, 'after-exit.json'))});
  } else {
    if (line.startsWith('sh ') && st.register) await mail(st.register, ${JSON.stringify(join(home, 'registered.json'))});
    if (line.startsWith('sh ')) { st.agent = ${JSON.stringify(FOREGROUND[host])}; await start('startup'); }
    await ack();
  }
  save();
  out({ started: true, turn: st.turn });
} else process.exit(64);
`, { mode: 0o755 });
  const env = { HOME: home, REPO_HARNESS_HOME: join(home, '.repo-harness'), PATH: `${home}:/usr/bin:/bin` };

  const transcript = host === 'antigravity' ? join(home, '.gemini/antigravity-cli/brain/s1/.system_generated/logs/transcript.jsonl') : join(home, 's1.jsonl');
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, '');
  truncateSync(transcript, transcriptBytes);
  recordSeatSession(identity, { sessionId: 's1', transcriptPath: transcript, source: 'startup', host, model: launchModel, effort: null }, new Date(Date.now() - 3_600_000));
  const assignmentId = randomUUID();
  store.registerAssignment({ repository_id: identity.repository, thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator', assignment_id: assignmentId,
    session_id: 's1', host: host as MailboxHost, native_session_id: null, hc_address: 't5', created_at: new Date().toISOString() }, `digest-${assignmentId}`);
  const bound = store.findActiveAssignment(identity.repository, ORCHESTRATOR_THREAD_ID, 'orchestrator')!;

  /** The input record of this session: the orchestrator checked line 1 in hc turn 2, which then ended as turn 3. */
  const input = { latest: 1, workingTurn: 2 };
  const executionSlots: ExecutionSlotReader = id => ({ status: 'observed', slots: store.listSlots().filter(slot => slot.repository_id === id)
    .map(slot => ({ ...slot, hc_address: store.findTargetByAssignmentId(slot.assignment_id)?.hc_address ?? null })) });
  const model = { model: null, effort: null, modeKnown: true } as const;
  const runtime = host === 'antigravity' ? 'agy' : host;
  const composed = `${seatHandoffTemplate()}\ncomposed by rh\n`;
  const ports: OrchestratorRestartPorts = {
    env, executionSlots, reserveRelaunch: assignmentId => store.reserveRelaunch(assignmentId),
    readBinding: id => {
      const active = store.findActiveAssignment(id, ORCHESTRATOR_THREAD_ID, 'orchestrator');
      if (active === null) return { status: 'observed', binding: null };
      const target = store.findTargetByAssignmentId(active.assignment_id)!;
      return { status: 'observed', binding: { repository_id: id, assignment_id: active.assignment_id, session_id: active.session_id, host: target.host,
        hc_address: target.hc_address, queued_mail: store.hasUnprocessedMail(active.assignment_id) } satisfies OrchestratorBinding };
    },
    readOwner: () => ({ status: 'observed', evidence: { hc_address: 't5', session_id: 's1', latest_input_sequence: input.latest,
      check: { input_sequence: 1, working_turn: input.workingTurn, pending_owner_input: 'none', open_interaction: 'none' } } }),
    composeHandoff: async () => composed,
    resolveLaunch: () => ({ runtime, model: async () => model }),
    relaunch: async () => ({ argv: ['/bin/sh', '-c', `exec ${runtime}`], runtime, ...model }),
    timeouts: { signalMs: 1, evidenceMs: 1, exitMs: 1, pollMs: 1 },
  };
  return {
    repositoryId, identity, handoff, store, bound, input, ports, state, composed, env,
    keys: () => (existsSync(keysPath) ? readFileSync(keysPath, 'utf8').trim().split('\n') : []),
    /** The Stop hook asked at `at`. The seat can leave the handoff for the Supervisor. */
    stopRequest(text: string | null, at = Date.now() - 60_000) {
      writeSeatResetRequest(identity, new Date(at), { transcriptPath: transcript, transcriptBytes, action: 'reset', host });
      if (text !== null) writeSeatHandoff(identity, Buffer.from(text));
    },
    mailed: (file: 'after-exit' | 'registered') => JSON.parse(readFileSync(join(home, `${file}.json`), 'utf8')),
    claims: () => readdirSync(dirname(handoff)).filter(name => name.startsWith('claim-')),
  };
}

const own = `${seatHandoffTemplate()}\nwritten by the seat\n`;

describe('orchestrator restart runner', () => {
  test.each([['claude', ['idle /clear', 'prompt']], ['pi', ['idle /new', 'prompt']]] as const)('%s at the cap resets in place with the handoff of the seat', async (host, keys) => {
    const fixture = seat(host, seatResetTranscriptBytes(host));
    fixture.stopRequest(own);
    const restart = createOrchestratorRestart(fixture.ports);
    const [first, second] = await Promise.all([restart.check(fixture.repositoryId), restart.check(fixture.repositoryId)]);
    expect(first).toEqual({ status: 'restarted', level: 'hard', terminal: 't5', relaunched: false, log_errors: [] });
    expect(second).toEqual({ status: 'held', reason: 'restart_running' });
    expect(fixture.keys()).toEqual([...keys]);
    expect(readFileSync(fixture.handoff, 'utf8')).toBe(own);
    // The same assignment goes on, so no successor would end a reservation.
    expect(fixture.store.isRelaunchReserved(fixture.bound.assignment_id)).toBe(false);
    fixture.store.bindSession(fixture.bound.assignment_id, 's2');
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'below_watermark' });
  });

  test('agy at the cap exits and confirms the relaunch in the same terminal', async () => {
    const fixture = seat('antigravity', 4 * MIB);
    fixture.stopRequest(own);
    expect(await createOrchestratorRestart(fixture.ports).check(fixture.repositoryId)).toMatchObject({ status: 'restarted', level: 'hard', terminal: 't5', relaunched: true });
    expect(fixture.keys()).toEqual(['idle /exit', expect.stringMatching(/^sh \/tmp\/repo-harness-seats\//u)]);
  });

  test('a worker report between the exit and the new registration is refused, and its retry reaches the successor', async () => {
    const fixture = seat('antigravity', 4 * MIB);
    fixture.stopRequest(own);
    const umask = process.umask();
    const service = await startMailboxService(fixture.env, { wake: { mailDebounceMs: 60_000 } });
    try {
      const supervisor = readFileSync(service.paths.supervisorKeyPath, 'utf8').trim();
      const call = async (key: string, request: Record<string, unknown>) => {
        const response = await mailboxClientRequestAsync(fixture.env, key, request);
        if (!response.ok) throw new Error(response.error);
        return response.result as { readonly key: string; readonly assignment: { readonly assignment_id: string }; readonly state: string; readonly recipient: { readonly assignment_id: string } };
      };
      const address = { repository_id: fixture.identity.repository, thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator' };
      const register = { op: 'register_assignment', ...address, host: 'antigravity', hc_address: 't5' };
      await call(supervisor, { ...register, session_id: 's1' });
      const worker = await call(supervisor, { op: 'register_assignment', repository_id: address.repository_id, thread_id: 'issue:7', role: 'worker' });
      const report = { op: 'send', message_id: 'report-1', recipient: address, purpose: 'report', body: 'done' };
      fixture.state({ mailAfterExit: { key: worker.key, request: report }, register: { key: supervisor, request: register } });
      const restart = createOrchestratorRestart({ ...fixture.ports, readBinding: service.readOrchestratorBinding, executionSlots: service.readExecutionSlots,
        reserveRelaunch: service.reserveOrchestratorRelaunch });
      expect(await restart.check(fixture.repositoryId)).toMatchObject({ status: 'restarted', relaunched: true });
      // Without the fence this send succeeds for the old assignment, and the registration supersedes it.
      expect(fixture.mailed('after-exit')).toEqual({ ok: false, error: 'mail_recipient_relaunching' });
      const successor = fixture.mailed('registered').result.assignment.assignment_id;
      expect(await call(worker.key, report)).toMatchObject({ state: 'queued', recipient: { assignment_id: successor } });
    } finally {
      await service.close();
      process.umask(umask);
    }
  });

  test('only a refused exit cancels the mail reservation, and a retry does not end the reservation of an unknown exit', async () => {
    const fixture = seat('antigravity', 4 * MIB);
    const { store, bound } = fixture;
    const restart = createOrchestratorRestart(fixture.ports);
    const attempt = async (turn: number, refusal: object | null, requestedAt: number) => {
      fixture.stopRequest(own, requestedAt);
      fixture.input.workingTurn = turn - 1;
      fixture.state({ turn, refusal });
      const result = await restart.check(fixture.repositoryId);
      return [result.status === 'failed' ? result.outcome : result.status, store.findAction(`relaunch:${bound.assignment_id}`)?.state, store.isRelaunchReserved(bound.assignment_id)];
    };
    const refused = { kind: 'status_mismatch', message: 'status is working' };
    const asked = Date.now() - 60_000;
    expect(await attempt(3, refused, asked)).toEqual(['nothing_sent', 'pending', false]);
    expect(await attempt(4, { kind: 'cancelled', message: 'cancelled' }, asked)).toEqual(['uncertain', 'outcome_unknown', true]);
    // The seat survived the unknown exit, and its next Stop asked again.
    expect(await attempt(5, refused, asked + 1_000)).toEqual(['nothing_sent', 'outcome_unknown', true]);
    expect(fixture.keys()).toEqual([]);
  });

  test('a typed exit without a relaunch stays unknown until the successor registers, and no late callback changes either state', async () => {
    const fixture = seat('antigravity', 4 * MIB);
    const { store, bound } = fixture;
    const action = () => store.findAction(`relaunch:${bound.assignment_id}`)?.state;
    fixture.stopRequest(own);
    fixture.state({ signal: false });
    const late = store.reserveRelaunch(bound.assignment_id);
    if (late.status !== 'reserved') throw new Error(late.reason);
    expect(action()).toBe('running');
    expect(await createOrchestratorRestart(fixture.ports).check(fixture.repositoryId)).toMatchObject({ status: 'failed', outcome: 'uncertain' });
    expect(fixture.keys()).toEqual(['idle /exit']);
    expect(action()).toBe('outcome_unknown');
    late.cancel();
    expect(action()).toBe('outcome_unknown');
    store.registerAssignment({ ...bound, assignment_id: randomUUID(), session_id: 's2', host: 'antigravity', native_session_id: null, hc_address: 't5',
      created_at: new Date().toISOString() }, 'digest-successor');
    expect(action()).toBe('completed');
    late.unconfirmed();
    late.cancel();
    expect(action()).toBe('completed');
  });

  test('exact restart quiescence covers pre-reservation observation before an owner cutover',async()=>{
    const fixture=seat('claude',20*MIB);
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const restart=createOrchestratorRestart({...fixture.ports,composeHandoff:async()=>{entered.resolve();await release.promise;return null;}});
    const scope={repository_id:String(fixture.repositoryId),pm_id:'pm',repo_key:'fixture',config_revision:'sha256:'+'a'.repeat(64)};
    const quiet=()=>restart.isQuiescent(scope.repository_id);
    const facts=()=> 'synthetic-cleared';
    const preview=fixture.store.previewPmCutover(scope,quiet,facts);
    expect(preview.reason).toBe('ready');
    const run=restart.check(fixture.repositoryId);
    try{
      await entered.promise;
      expect(fixture.store.isRelaunchReserved(fixture.bound.assignment_id)).toBe(false);
      expect(quiet()).toBe(false);
      expect(fixture.store.previewPmCutover(scope,quiet,facts).reason).toBe('restart_in_flight');
      expect(fixture.store.attestPmCutover(scope,randomUUID(),preview.preview_sha256!,quiet,facts)).toBeNull();
      expect(fixture.store.pmInbox(scope.repository_id)).toBeNull();expect(fixture.keys()).toEqual([]);
    }finally{release.resolve();await run;}
    expect(quiet()).toBe(true);
    expect(fixture.store.attestPmCutover(scope,randomUUID(),preview.preview_sha256!,quiet,facts)?.state).toBe('owner_attested');
    expect(fixture.keys()).toEqual([]);await restart.close();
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
    const before = readFileSync(seatResetRequestPath(fixture.identity), 'utf8');
    fixture.state({ status: 'done' });
    expect(await createOrchestratorRestart(fixture.ports).check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'turn_not_idle' });
    expect(readFileSync(seatResetRequestPath(fixture.identity), 'utf8')).toBe(before);
    expect(existsSync(seatResetLogPath(fixture.identity))).toBe(false);
    fixture.state({ status: 'idle' });
    expect(await createOrchestratorRestart(fixture.ports).check(fixture.repositoryId)).toMatchObject({ status: 'restarted', level: 'hard' });
    expect(readFileSync(fixture.handoff, 'utf8')).toBe(own);
  });

  test('unprocessed mail and a second labelled terminal leave the seat untouched', async () => {
    const fixture = seat('claude', 32 * MIB);
    fixture.stopRequest(null);
    const restart = createOrchestratorRestart(fixture.ports);
    const message = fixture.store.insertMessage({ message_id: 'm1', sender_assignment_id: fixture.bound.assignment_id, sender_session_id: 's1', recipient: fixture.bound,
      purpose: 'report', body: 'done', created_at: new Date().toISOString() });
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'mail_queued' });
    fixture.store.setMessageState(message.message_id, 'acknowledged');
    fixture.state({ status: 'done' });
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'mail_queued' });
    fixture.store.setMessageState(message.message_id, 'processed');
    fixture.state({ terminals: ['t5', 't6'] });
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'terminal_mismatch' });
    expect([existsSync(fixture.handoff), existsSync(seatResetLogPath(fixture.identity))]).toEqual([false, false]);
    fixture.state({ status: 'idle' });
    expect(await restart.check(fixture.repositoryId)).toMatchObject({ status: 'failed', code: 'requester_not_found', outcome: 'nothing_sent' });
    expect(fixture.keys()).toEqual([]);
  });

  test.each([
    ['an owner line', 'requester_held', (f: ReturnType<typeof seat>) => { f.input.latest = 2; }],
    ['a wake lease', 'requester_busy', (f: ReturnType<typeof seat>) => { f.store.writeSlot({ ...f.bound, wake_id: 'w1' }); }],
    ['a new turn', 'requester_busy', (f: ReturnType<typeof seat>) => { f.state({ turn: 4 }); }],
    ['a change from idle to done', 'requester_held', (f: ReturnType<typeof seat>) => { f.state({ status: 'done' }); }],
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

  test('a refused send leaves no fence, and a send that fails for another reason is never repeated', async () => {
    const fixture = seat('claude', 32 * MIB);
    fixture.stopRequest(own);
    const restart = createOrchestratorRestart(fixture.ports);
    fixture.state({ refusal: { kind: 'status_mismatch', message: 'status is working' } });
    expect(await restart.check(fixture.repositoryId)).toMatchObject({ status: 'failed', code: 'requester_busy', outcome: 'nothing_sent' });
    expect(fixture.claims()).toEqual([]);
    const log = readFileSync(seatResetLogPath(fixture.identity), 'utf8');
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'reset_refused' });
    expect(readFileSync(seatResetLogPath(fixture.identity), 'utf8')).toBe(log);
    // Only a later ended turn gives one more attempt.
    fixture.input.workingTurn = 3;
    fixture.state({ turn: 4, refusal: { kind: 'cancelled', message: 'cancelled' } });
    expect(await restart.check(fixture.repositoryId)).toMatchObject({ status: 'failed', outcome: 'uncertain' });
    fixture.state({ refusal: null });
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'reset_outcome_unknown' });
    expect(fixture.keys()).toEqual([]);
  });

  test('done prepares a hard Pi handoff once across checks and Supervisor restarts, then idle on that turn resets once', async () => {
    const fixture = seat('pi', 32 * MIB);
    fixture.stopRequest(null);
    fixture.state({ status: 'done' });
    const request = readFileSync(seatResetRequestPath(fixture.identity), 'utf8');
    const restart = createOrchestratorRestart(fixture.ports);
    const held = { status: 'held', reason: 'turn_not_idle' } as const;
    expect(await restart.check(fixture.repositoryId)).toEqual(held);
    expect(readFileSync(fixture.handoff, 'utf8')).toBe(fixture.composed);
    const inode = statSync(fixture.handoff).ino;
    expect(await restart.check(fixture.repositoryId)).toEqual(held);
    await restart.close();
    const next = createOrchestratorRestart({ ...fixture.ports, composeHandoff: async () => null });
    expect(await next.check(fixture.repositoryId)).toEqual(held);
    expect(statSync(fixture.handoff).ino).toBe(inode);
    const log = readFileSync(seatResetLogPath(fixture.identity), 'utf8');
    expect(JSON.parse(log)).toMatchObject({ requested_at: JSON.parse(request).requested_at, kind: 'restart_held', reason: 'turn_not_idle', turn: 3, notice: 'none' });
    expect(log).not.toContain(fixture.env.HOME);
    expect(log).not.toContain(fixture.bound.assignment_id);
    expect(log).not.toContain('composed by rh');
    expect(readFileSync(seatResetRequestPath(fixture.identity), 'utf8')).toBe(request);
    expect([fixture.keys(), fixture.claims(), fixture.store.isRelaunchReserved(fixture.bound.assignment_id)]).toEqual([[], [], false]);
    fixture.state({ status: 'idle' });
    expect(await next.check(fixture.repositoryId)).toMatchObject({ status: 'restarted', level: 'hard' });
    fixture.store.bindSession(fixture.bound.assignment_id, 's2');
    expect(await next.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'below_watermark' });
    expect(fixture.keys()).toEqual(['idle /new', 'prompt']);
  });

  test('done retains the handoff of the seat and records a separate hold for each request and checked turn', async () => {
    const fixture = seat('pi', 32 * MIB);
    fixture.stopRequest(own);
    const inode = statSync(fixture.handoff).ino;
    const restart = createOrchestratorRestart({ ...fixture.ports, composeHandoff: async () => null });
    for (const turn of [3, 4, 4]) {
      fixture.input.workingTurn = turn - 1;
      fixture.state({ status: 'done', turn });
      expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'turn_not_idle' });
    }
    expect(statSync(fixture.handoff).ino).toBe(inode);
    expect(readFileSync(fixture.handoff, 'utf8')).toBe(own);
    fixture.stopRequest(own, Date.now() - 45_000);
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'turn_not_idle' });
    const log = readFileSync(seatResetLogPath(fixture.identity), 'utf8');
    expect(log.trim().split('\n').map(line => JSON.parse(line).turn)).toEqual([3, 4, 4]);
    expect(log).not.toContain('written by the seat');
    expect([fixture.keys(), fixture.claims()]).toEqual([[], []]);
  });

  test('a running, unchecked, unconfirmed or occupied turn cannot replace a handoff or record a hold', async () => {
    const fixture = seat('pi', 32 * MIB);
    fixture.stopRequest(null);
    writeFileSync(fixture.handoff, 'unfinished');
    const restart = createOrchestratorRestart(fixture.ports);
    for (const status of ['working', 'blocked']) {
      fixture.state({ status });
      expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'turn_running' });
    }
    fixture.state({ status: 'done', status_ms: null });
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'turn_end_unconfirmed' });
    fixture.state({ status_ms: Date.now() });
    fixture.store.writeSlot({ ...fixture.bound, wake_id: 'w1' });
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'execution_slot_held' });
    fixture.store.deleteSlot(fixture.bound.assignment_id, fixture.bound.session_id);
    fixture.input.latest++;
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'owner_line_unchecked' });
    expect(readFileSync(fixture.handoff, 'utf8')).toBe('unfinished');
    expect([fixture.keys(), fixture.claims(), existsSync(seatResetLogPath(fixture.identity))]).toEqual([[], [], false]);
  });

  test('a redispatch during handoff composition discards the handoff for the previous assignment', async () => {
    const fixture = seat('pi', 32 * MIB);
    fixture.stopRequest(null);
    fixture.state({ status: 'done' });
    const restart = createOrchestratorRestart({ ...fixture.ports, composeHandoff: async () => {
      fixture.store.registerAssignment({ ...fixture.bound, assignment_id: 'next', host: 'pi', native_session_id: null,
        hc_address: 't5', created_at: new Date().toISOString() }, 'digest-next');
      return fixture.composed;
    } });
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'session_mismatch' });
    expect([existsSync(fixture.handoff), existsSync(seatResetLogPath(fixture.identity)), fixture.keys(), fixture.claims()]).toEqual([false, false, [], []]);
  });

  test('a Supervisor inside an hc terminal types nothing, because hc would put its command into an envelope', async () => {
    const fixture = seat('claude', 32 * MIB);
    fixture.stopRequest(own);
    const restart = createOrchestratorRestart({ ...fixture.ports, env: { ...fixture.env, HC_TERMINAL_ID: 't9' } });
    expect(await restart.check(fixture.repositoryId)).toEqual({ status: 'held', reason: 'supervisor_in_terminal' });
  });

  const SCRIPT = expect.stringMatching(/^sh \/tmp\/repo-harness-seats\//u);
  test.each([
    ['claude', 'no_signal', 'in place', ['idle /clear']],
    ['pi', 'no_signal', 'in place', ['idle /new']],
    ['claude', 'no_evidence', 'in place', ['idle /clear', 'prompt']],
    ['pi', 'no_evidence', 'in place', ['idle /new', 'prompt']],
    ['claude', 'no_evidence', 'by relaunch', ['idle /exit', SCRIPT, 'prompt']],
    ['pi', 'no_evidence', 'by relaunch', ['idle /quit', SCRIPT, 'prompt']],
  ] as const)('%s with %s after a reset %s is an unknown outcome that no later check retries', async (host, failure, way, keys) => {
    const relaunch = way === 'by relaunch';
    const fixture = seat(host, 32 * MIB, relaunch ? 'old-model' : null);
    fixture.stopRequest(own);
    fixture.state(failure === 'no_signal' ? { signal: false } : { ack: false });
    const ports: OrchestratorRestartPorts = relaunch
      ? { ...fixture.ports, resolveLaunch: () => ({ runtime: host, model: async () => ({ model: 'new-model', effort: null, modeKnown: true }) }) }
      : fixture.ports;
    const restart = createOrchestratorRestart(ports);
    const result = await restart.check(fixture.repositoryId);
    expect(fixture.keys()).toEqual([...keys]);
    expect(result).toMatchObject({ status: 'failed', code: 'resume_not_sent', outcome: 'uncertain' });
    const log = readFileSync(seatResetLogPath(fixture.identity), 'utf8');
    expect(log.trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.detail === failure).map(entry => entry.kind)).toEqual([relaunch ? 'relaunch_failed' : 'resume']);
    expect(fixture.claims()).toHaveLength(1);
    expect(fixture.store.isRelaunchReserved(fixture.bound.assignment_id)).toBe(relaunch);

    // Neither this Supervisor nor its successor acts on the old decision, before or after the new session binds.
    const checks = async () => [await restart.check(fixture.repositoryId), await createOrchestratorRestart(ports).check(fixture.repositoryId)];
    const held = (reason: OrchestratorRestartHold) => Array(2).fill({ status: 'held', reason });
    expect(await checks()).toEqual(held(failure === 'no_signal' ? 'reset_outcome_unknown' : 'session_mismatch'));
    if (failure === 'no_evidence') {
      fixture.store.bindSession(fixture.bound.assignment_id, 's2');
      expect(await checks()).toEqual(held('below_watermark'));
    }
    expect(fixture.keys()).toEqual([...keys]);
    expect(fixture.claims()).toHaveLength(1);
    expect(readFileSync(seatResetLogPath(fixture.identity), 'utf8')).toBe(log);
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

describe('orchestrator restart of the Supervisor', () => {
  const binding: OrchestratorBinding = { repository_id: '42', assignment_id: 'a1', session_id: 's1', host: 'claude', hc_address: 't5', queued_mail: false };
  const watch = (parent: number, waits_complete = true): BbsRowV1 => ({ kind: 'watch', repository_id: '42', parent, next_check_at: null, issues_complete: true, waits_complete, merges_complete: true });
  const local: BbsRowV1 = { kind: 'local', repository_id: '42', parent: null, unread: 0, active_assignments: 1, held_slots: 0, questions_observed: true };
  const journal = (base: readonly BbsRowV1[], patch: Partial<BbsJournalV1> = {}): BbsJournalV1 => ({ protocol: BBS_PROTOCOL, repository_id: '42', epoch: 'e1', floor: 7, base, events: [],
    operator_repository_id: null, parents: [{ parent: 10, observed_at: '2026-12-20T00:00:00.000Z', freshness: 'fresh' }], ...patch });
  const compose = (value: BbsJournalV1) => composeOrchestratorHandoff(binding, (_id, since) => bbsContext(value, since));

  test('the handoff holds every page of the view, its resume cursor and the waits of the owner', () => {
    const issues = Array.from({ length: 40 }, (_, index): BbsRowV1 => ({ kind: 'issue', repository_id: '42', parent: 10, issue: 100 + index, tag_hashes: [] }));
    const handoff = compose(journal([local, watch(10), ...issues, watch(20),
      { kind: 'wait', repository_id: '42', parent: 20, target_kind: 'pull_request', target_number: 31, category: 'blocking_hold', id: 'b'.repeat(64),
        created_at: '2026-12-20T00:00:00.000Z' },
      { kind: 'wait', repository_id: '42', parent: null, target_kind: 'question', target_number: 45, category: 'ordinary', id: 'c'.repeat(64),
        created_at: '2026-12-20T01:00:00.000Z' }]))!;
    expect(missingHandoffSections(handoff)).toEqual([]);
    expect(handoff).toContain('- Watched parents: #10, #20\n- View: fresh, cursor `v1.42.e1.7`\n- Previous session: `s1`, mailbox assignment `a1`');
    expect(handoff.split('## Open blockers\n\n')[1]!.split('\n\n')[0]).toBe('- rh ask question on issue #45 waits on the owner (ordinary)\n- Parent #20: pull_request #31 waits on the owner (blocking_hold)');
  });

  test('a missing fact reads as unknown, and an unobserved or unreadable view gives no handoff', () => {
    const handoff = compose(journal([{ ...local, questions_observed: false } as BbsRowV1, watch(10, false)]))!;
    expect(handoff).toContain('- Parent #10: owner waits are unknown');
    expect(handoff).toContain('- Open `rh ask` questions are unknown');
    expect(handoff).not.toContain('- none');
    expect(compose(journal([local, watch(10)]))).toContain('## Open blockers\n\n- none\n');
    expect(compose(journal([], { parents: [] }))).toBeNull();
    expect(composeOrchestratorHandoff(binding, () => { throw new Error('bbs_not_ready'); })).toBeNull();
  });

  test('restarts from the recorded owner check, the in-process service and the composed handoff', async () => {
    const fixture = seat('claude', 32 * MIB);
    const { env, repositoryId, identity, ports } = fixture;
    mkdirSync(env.REPO_HARNESS_HOME, { recursive: true });
    writeFileSync(join(env.REPO_HARNESS_HOME, 'config.json'), JSON.stringify({ seats: DEFAULT_SEATS_CONFIG }));
    const view = journal([{ ...local, repository_id: identity.repository } as BbsRowV1, { ...watch(10), repository_id: identity.repository } as BbsRowV1], { repository_id: identity.repository });
    const restart = createSupervisorRestart({
      env, service: { readOrchestratorBinding: ports.readBinding, readExecutionSlots: ports.executionSlots, reserveOrchestratorRelaunch: ports.reserveRelaunch },
      verifyContext: async id => id === identity.repository,
      readContext: (_id, since) => bbsContext(view, since),
    });
    expect(await restart.check(repositoryId)).toEqual({ status: 'held', reason: 'owner_evidence_unknown' });
    const sequence = recordOrchestratorSubmit(identity, 's1');
    expect(await restart.check(repositoryId)).toEqual({ status: 'held', reason: 'owner_line_unchecked' });
    fixture.state({ turn: 2, status: 'working' });
    confirmOrchestratorInput({ sequence, pendingOwnerInput: 'none', openInteraction: 'none' },
      { ...env, HC_TERMINAL_ID: 't5', REPO_HARNESS_SEAT: 'orchestrator', REPO_HARNESS_SEAT_REPOSITORY: identity.repository });
    fixture.state({ turn: 3, status: 'idle' });
    expect(await restart.check(repositoryId)).toMatchObject({ status: 'restarted', level: 'soft', terminal: 't5', relaunched: false });
    expect(fixture.keys()).toEqual(['idle /clear', 'prompt']);
    expect(readFileSync(fixture.handoff, 'utf8')).toContain(`- Previous session: \`s1\`, mailbox assignment \`${fixture.bound.assignment_id}\``);
    await restart.close();
    expect(await restart.check(repositoryId)).toEqual({ status: 'held', reason: 'supervisor_stopping' });
  });

});
