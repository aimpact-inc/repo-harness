import { activateFreshAuditFixture } from '../helpers/read-operator-audit';
import { readOperatorAuditRecords } from '../helpers/read-operator-audit';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { historicalOrchestratorAddress, historicalOrchestratorLabels } from '../helpers/mailbox-service-fixture';
import { SEAT_ENV } from '../../src/core/board/seats-dispatch/seat-reset';
import { conversationSeatRef, decodeOperatorConversation, type ConversationLogMessage } from '../../src/core/operator/conversation';
import type { MailboxClientResponse } from '../../src/effects/board/mailbox-client';
import { createConversationReader } from '../../src/effects/board/mailbox-conversation';
import { MailboxStore, type MailboxAssignmentTarget } from '../../src/effects/board/mailbox-store';
import type { ConversationPorts } from '../../src/effects/operator/conversation';
import { CONVERSATION_SESSION_READS } from '../../src/effects/operator/conversation-session';
import { createOperatorConversationRoute } from '../../src/effects/operator/conversation-route';
import { operatorAuditPath } from '../../src/effects/operator/write-audit';
import { OPERATOR_WRITE_BODY_MAX_BYTES, OPERATOR_WRITE_TOKEN_HEADER } from '../../src/effects/operator/write-channel';
import * as herdr from '../../src/effects/terminal/herdr-core';
import { codeShellLabels, codeToolShellLabels, RH_LABEL, type HcLabels } from '../../src/effects/terminal/herdr-labels';

const repo = 'repo_aa00112233445566';
const other = 'repo_bb00112233445566';
const selected = { repository_id: repo };
const openRead = { ...selected, mode: 'open' };
const refreshRead = { ...selected, mode: 'refresh' };
const token = 'synthetic-native-token';
const supervisor = 'synthetic-supervisor';
const key = 'k'.repeat(43);
const target: MailboxAssignmentTarget = {
  seat: { repository_id: '92341', role: 'orchestrator', thread_id: 'orchestrator',
    assignment_id: 'assigned-generation', session_id: 'current-session' },
  host: 'claude', native_session_id: 'native-session', hc_address: 't7k',
};
const worker: MailboxAssignmentTarget = {
  seat: { repository_id: '92341', role: 'worker', thread_id: 'issue:4358:one',
    assignment_id: 'worker-generation', session_id: 'worker-session' },
  host: 'antigravity', native_session_id: 'worker-native', hc_address: 't5',
};
/** The program and the app id that hc reports for each running host. */
const running = {
  claude: ['claude', 'claude-code'], codex: ['codex', 'codex'], pi: ['pi', 'pi'], antigravity: ['agy', 'antigravity'],
} as const;
/** The pane after the host exits: the labels and the last status stay, and the login shell of the launcher is in front. */
const exited = (terminal: herdr.HcTerminal): herdr.HcTerminal => ({
  ...terminal, foreground: { pid: 22, name: 'zsh', argv: ['/bin/zsh', '-li'], cwd: '/' },
});
const ok = (result: unknown): MailboxClientResponse => ({ ok: true, result });
const grant = (ttlMs = 60_000) => ok({ repository_id: '92341', key, expires_at: Date.now() + ttlMs });
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

function fixture(maxConcurrency = 2, timeoutMs = 3000, fixtureTools=false) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'd1-operator-')));
  const env: NodeJS.ProcessEnv = { HOME: home, REPO_HARNESS_HOME: join(home, 'rh') };
  if(fixtureTools){const bin=join(home,'bin');mkdirSync(bin);for(const name of ['node','npm'])writeFileSync(join(bin,name),'#!/bin/sh\nexit 0\n',{mode:0o700});env.PATH=bin;}
  activateFreshAuditFixture(env);
  const root = join(home, 'private-checkout');
  mkdirSync(join(root, '.git'), { recursive: true });
  const state = {
    registration: { root, generation: 'one', writable: false } as ReturnType<ConversationPorts['registration']>,
    targets: [target], keyReads: 0, preparations: 0, sessions: 0, terminalReads: 0, grantTtlMs: 60_000,
    async roster(): Promise<MailboxAssignmentTarget[]> { return this.targets; },
    calls: [] as { key: string; request: Readonly<Record<string, unknown>> }[],
    /** The live shells of hc, with the labels and the directory of each. */
    shells: new Map<string, { labels: HcLabels; cwd: string; state?: 'live'|'finished' }>(),
    endedShells:new Set<string>(),
    focus: [] as (readonly string[])[],
    /** Newest first, as the service returns them. */
    reports: [] as { message_id: string; thread_id: string; created_at: string }[],
  };
  const ports: ConversationPorts = {
    registration: (_, id) => id === repo || id === other ? state.registration : null,
    supervisorKey: () => { state.keyReads++; return supervisor; },
    prepareSupervisor: async () => { state.preparations++; },
    request: async (_, auth, request) => {
      state.calls.push({ key: auth, request });
      switch (request.op) {
        case 'grant_conversation': return grant(state.grantTtlMs);
        case 'conversation_observe': return ok({ targets: (await state.roster()).filter(t => t.hc_address === request.address) });
        case 'conversation_roster': return ok({ targets: await state.roster() });
        case 'revoke_conversation': return ok(null);
        case 'conversation_feedback': return ok({ message_id: request.message_id, state: 'queued' });
        case 'conversation_reports': return ok({ reports: state.reports });
        default: throw new Error('Unexpected mailbox operation');
      }
    },
    readSession: async input => {
      state.sessions++;
      if (input.repositoryId !== target.seat.repository_id || input.repoRoot !== root) {
        throw new Error('Invalid session selection');
      }
      // The reader checks before worker startup, before opening the source and before returning its result.
      for (let i = 0; i < 3; i++) if (!await input.isCurrent()) return { source: 'unavailable' };
      if (input.target.seat.role === 'worker') return { source: 'pane', text: 'worker update' };
      return { source: 'log', log: { host: 'claude', source_truncated: true, entries: new Map<number, ConversationLogMessage>([
        [300_001, { kind: 'message', role: 'system', at: 1000, parts: [{ kind: 'text', text: 'hidden system row' }] }],
        [300_101, { kind: 'message', role: 'tool', at: 2000, parts: [{ kind: 'text', text: 'hidden tool row' }] }],
        [300_201, { kind: 'message', role: 'assistant', at: 3000, parts: [
          { kind: 'text', text: 'visible update' }, { kind: 'thinking', text: 'private reasoning' },
          { kind: 'text', text: root + ' native-session current-session t7k' },
        ] }],
      ]) } };
    },
    terminal: async address => {
      state.terminalReads++;
      if(state.endedShells.has(address))throw new herdr.HerdrCoreError('hc','failed',3,'not_found');
      const shell = state.shells.get(address);
      if (shell) {
        return { address, name: null, state: shell.state ?? 'live', labels: shell.labels, turn: 0, pid: shell.state === 'finished' ? null : 70, reason: null, status: null,
          foreground: shell.state === 'finished' ? null : { pid: 70, name: 'zsh', argv: ['/bin/zsh'], cwd: shell.cwd } };
      }
      return { address, name: null, state: 'live', labels: {
        [RH_LABEL.seat]: 'orchestrator', [RH_LABEL.repository]: target.seat.repository_id,
      }, turn: 1, pid: 22, foreground: { pid: 22, name: 'claude', argv: ['claude'], cwd: root },
      reason: null, status: { state: 'working', app: 'claude-code' } };
    },
    app: args => { state.focus.push(args); return { terminal: target.hc_address }; },
    listShells: async (labels, options) => [...state.shells].filter(([, shell]) => Object.entries(labels).every(([k, v]) => shell.labels[k] === v) && (shell.state !== 'finished' || options?.all === true))
      .map(([address, shell]) => ({ address, name: null, state: shell.state ?? 'live', agent: 'zsh' })),
    openShell: async input => {
      const address = `t${90 + state.shells.size}`;
      state.shells.set(address, input);
      return { address, name: null, state: 'live' };
    },
    // hc removes a shell when it ends, and its kill then finds no terminal.
    endShell: async address => { state.shells.delete(address); state.endedShells.add(address); throw new herdr.HerdrCoreError('hc', 'failed', 3, 'not_found'); },
    dismissShell: async address => { state.shells.delete(address); state.endedShells.add(address); return address; },
  };
  const route = createOperatorConversationRoute({ env, token, ports, max_concurrency: maxConcurrency, timeout_ms: timeoutMs });
  cleanup.push(async () => { await route.close(); rmSync(home, { recursive: true, force: true }); });

  async function post(action: string, fields: unknown = selected, headers: Record<string, string> = {}) {
    const url = new URL('/api/v1/conversation/' + action, 'http://127.0.0.1');
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(fields))]), {
      headers: { 'content-type': 'application/json', [OPERATOR_WRITE_TOKEN_HEADER]: token, ...headers },
      method: 'POST', url: url.pathname,
    }) as unknown as IncomingMessage;
    let status = 0;
    let content = '';
    const response = Object.assign(new EventEmitter(), {
      writeHead(code: number) { status = code; },
      end(text: string) { content = text; },
    }) as unknown as ServerResponse;
    await route.handle({ request, response, url, headOnly: false }, route.writeRoutes.find(r => r.path.test(url.pathname)));
    return { status, data: JSON.parse(content), content };
  }

  async function display() {
    const response = await post('read', openRead);
    expect(response.status).toBe(200);
    return decodeOperatorConversation(response.data).orchestrator!.binding;
  }

  const audit = () => readOperatorAuditRecords(operatorAuditPath(env));
  const calls = (op: string) => state.calls.filter(c => c.request.op === op);
  return { env, state, ports, route, post, display, audit, calls };
}

test('native admission rejects browser headers, forged scope, malformed actions and oversized bodies before any grant', async () => {
  const { post, state, env } = fixture();
  expect((await post('read', openRead, { origin: 'http://127.0.0.1' })).status).toBe(403);
  expect((await post('read', openRead, { 'sec-fetch-site': 'same-origin' })).status).toBe(403);
  expect((await post('read', openRead, { [OPERATOR_WRITE_TOKEN_HEADER]: 'wrong' })).status).toBe(403);
  expect((await post('read?grant=1', openRead)).status).toBe(400);
  expect((await post('read', selected)).status).toBe(400);
  expect((await post('read', { ...selected, mode: 'renew' })).status).toBe(400);
  expect((await post('close', openRead)).status).toBe(400);
  expect((await post('read', refreshRead)).status).toBe(403);
  expect((await post('read', { ...openRead, repository_id: '92341' })).status).toBe(400);
  expect((await post('read', { ...openRead, role: 'orchestrator', key, path: '/fake' })).status).toBe(400);
  expect((await post('read', { x: 'a'.repeat(OPERATOR_WRITE_BODY_MAX_BYTES) })).status).toBe(413);
  const fields = { ...selected, request_id: randomUUID(), binding: 'binding_' + '1'.repeat(64) };
  expect((await post('focus', { ...fields, terminal: 't5' })).status).toBe(400);
  expect((await post('focus', { ...fields, request_id: 'bad' })).status).toBe(400);
  for (const body of ['  ', 'a\0b', '🐝'.repeat(1025)]) expect((await post('feedback', { ...fields, body })).status).toBe(400);
  expect((await post('feedback', { ...fields, body: 'message' })).status).toBe(403);
  env[SEAT_ENV] = 'worker-opus-high';
  expect((await post('read', openRead)).status).toBe(403);
  expect(state.keyReads).toBe(0);
  expect(state.preparations).toBe(0);
  expect(state.calls).toEqual([]);
});

test('the authenticated read projects only the pinned log and visible pane and holds one private grant', async () => {
  const { post, state, env, calls, ports } = fixture();
  state.targets = [worker, target];
  const reply = await post('read', openRead);
  const page = decodeOperatorConversation(reply.data);
  expect(page.repository_id).toBe(repo);
  expect(page.orchestrator?.availability).toEqual({ state: 'available', source: 'log' });
  expect(page.orchestrator).toMatchObject({ source_truncated: true, omitted_messages: 0 });
  expect(page.workers[0]).toMatchObject({ issue: 4358, seat_ref: conversationSeatRef(repo, 't5'), host: 'agy', source_truncated: false, availability: { state: 'available', source: 'pane' } });
  expect(reply.content).toContain('visible update');
  expect(reply.content).toContain('worker update');
  for (const raw of [env.HOME!, 'hidden system row', 'hidden tool row', 'private reasoning', key, supervisor,
    'native-session', 'current-session', 't7k']) {
    expect(reply.content).not.toContain(raw);
  }
  expect((await post('read', refreshRead)).data.orchestrator.binding).toBe(page.orchestrator!.binding);
  Object.assign(ports, { readSession: async () => ({ source: 'unavailable' }) });
  expect(decodeOperatorConversation((await post('read', refreshRead)).data).orchestrator).toMatchObject({
    availability: { state: 'unavailable', reason: 'source_unavailable' }, source_truncated: false, omitted_messages: 0, messages: [],
  });
  expect(calls('grant_conversation')).toEqual([{ key: supervisor, request: { op: 'grant_conversation', operator_repository_id: repo } }]);
  expect(calls('conversation_roster').every(call => call.key === key)).toBe(true);
  expect((await post('close')).data).toEqual({ status: 'closed' });
  expect((await post('read', refreshRead)).status).toBe(403);
  expect(state.keyReads).toBe(1);
  expect(calls('revoke_conversation')).toEqual([{ key, request: { op: 'revoke_conversation' } }]);
});

test('a worker report names its public thread, also after its seat closed, and a refused report read ends the view', async () => {
  const { post, state, ports, calls } = fixture();
  state.targets = [worker, target];
  const at = (ms: number) => new Date(ms).toISOString();
  state.reports = [
    { message_id: 'worker-done', thread_id: worker.seat.thread_id, created_at: at(4000) },
    { message_id: 'closed-done', thread_id: 'issue:4001', created_at: at(2500) },
  ];
  const reply = await post('read', openRead);
  const { orchestrator, workers } = decodeOperatorConversation(reply.data);
  const [closed, message, live] = orchestrator!.messages;
  expect(message).toMatchObject({ role: 'assistant' });
  expect(live).toMatchObject({ role: 'report', issue: 4358, thread_id: workers[0]!.thread_id });
  expect(closed).toMatchObject({ role: 'report', issue: 4001 });
  expect(workers).toHaveLength(1);
  for (const raw of ['worker-done', 'closed-done', 'issue:4', 'worker-generation', 'worker-session', at(4000), at(2500)]) {
    expect(reply.content).not.toContain(raw);
  }
  expect(calls('conversation_reports')).toEqual([{ key, request: { op: 'conversation_reports',
    expected_assignment_id: target.seat.assignment_id, expected_session_id: target.seat.session_id } }]);
  const original = ports.request;
  const request: ConversationPorts['request'] = async (...args) =>
    args[2].op === 'conversation_reports' ? { ok: false, error: 'mail_scope_denied' } : original(...args);
  Object.assign(ports, { request });
  expect((await post('read', refreshRead)).status).toBe(403);
  expect(calls('revoke_conversation')).toHaveLength(1);
});

test('a repository without a running seat opens empty, and a seat that starts ends the view until a new open', async () => {
  const { post, state, ports, calls } = fixture();
  state.targets = [];
  const empty = await post('read', openRead);
  expect(empty.status).toBe(200);
  expect(decodeOperatorConversation(empty.data)).toMatchObject({ orchestrator: null, workers: [] });
  // The service revokes every conversation grant of a repository when one of its seats registers or binds.
  const original = ports.request;
  let revoked = true;
  const request: ConversationPorts['request'] = async (...args) => {
    if (args[2].op === 'grant_conversation') revoked = false;
    if (args[2].op === 'conversation_roster' && revoked) return { ok: false, error: 'mail_caller_unbound' };
    return original(...args);
  };
  Object.assign(ports, { request });
  state.targets = [target];
  expect((await post('read', refreshRead)).status).toBe(403);
  expect((await post('read', refreshRead)).status).toBe(403);
  expect((await post('read', openRead)).data.orchestrator.availability).toEqual({ state: 'available', source: 'log' });
  expect(calls('grant_conversation')).toHaveLength(2);
});

test('a wide view never asks for more session reads at once than the reader serves', async () => {
  const { state, post, ports } = fixture(16);
  state.targets = [target, ...Array.from({ length: 20 }, (_, i) => ({ ...worker, hc_address: 't' + (i + 10), native_session_id: 'native-' + i,
    seat: { ...worker.seat, thread_id: 'issue:' + (i + 1), assignment_id: 'w' + i, session_id: 's' + i } }))];
  const read = ports.readSession;
  let active = 0;
  let peak = 0;
  const readSession: ConversationPorts['readSession'] = async input => {
    peak = Math.max(peak, ++active);
    await Bun.sleep(5);
    try { return await read(input); } finally { active--; }
  };
  Object.assign(ports, { readSession });
  const reply = await post('read', openRead);
  expect(reply.status).toBe(200);
  expect(reply.data.workers).toHaveLength(20);
  expect(peak).toBe(CONVERSATION_SESSION_READS);
});

test('an orchestrator seat that runs in another checkout is not shown and takes no feedback or focus', async () => {
  const { env, ports, display, post, state, calls } = fixture();
  const binding = await display();
  const elsewhere = join(env.HOME!, 'elsewhere');
  mkdirSync(join(elsewhere, '.git'), { recursive: true });
  const original = ports.terminal;
  const terminal: ConversationPorts['terminal'] = async (...args) => {
    const pane = await original(...args);
    return { ...pane, foreground: { ...pane.foreground!, cwd: elsewhere } };
  };
  Object.assign(ports, { terminal });
  expect((await post('feedback', { ...selected, binding, request_id: randomUUID(), body: 'note' })).status).toBe(403);
  expect((await post('focus', { ...selected, binding, request_id: randomUUID() })).status).toBe(403);
  expect(calls('conversation_feedback')).toEqual([]);
  expect(state.focus).toEqual([]);
  const reply = await post('read', openRead);
  expect(reply.status).toBe(200);
  expect(decodeOperatorConversation(reply.data).orchestrator).toBeNull();
});

test('four parallel sessions share a live proof and get a separate post-read proof on each refresh', async () => {
  const { env, state, post, calls, ports } = fixture(4, 1000);
  const store = new MailboxStore(':memory:');
  cleanup.push(async () => store.close());
  const seats = [target, ...(['codex', 'pi', 'antigravity'] as const).map((host, i) => ({
    ...worker, host, hc_address: 't' + (i + 1), native_session_id: 'native-' + i,
    seat: { ...worker.seat, thread_id: 'issue:' + (i + 1), assignment_id: 'assigned-' + i, session_id: 'session-' + i },
  }))];
  for (const { seat, ...pane } of seats) {
    store.registerAssignment({ ...seat, ...pane, created_at: new Date().toISOString() }, 'digest-' + seat.assignment_id);
  }
  const live = seats.map(t => ({ address: t.hc_address!, name: null, state: 'live' as const, agent: t.host }));
  using list = spyOn(herdr, 'hcListAsync').mockResolvedValue(live);
  using get = spyOn(herdr, 'hcGetAsync').mockImplementation(async address => {
    const { seat, host } = seats.find(t => t.hc_address === address)!;
    const [program, app] = running[host!];
    const pane = await ports.terminal(address);
    return { ...pane, status: { state: 'working', app }, foreground: { ...pane.foreground!, argv: [program] }, labels: {
      [RH_LABEL.repository]: seat.repository_id, [RH_LABEL.seat]: seat.role === 'worker' ? 'worker-opus-high' : seat.role, [RH_LABEL.issue]: seat.thread_id.split(':')[1] ?? '',
    } };
  });
  const readTargets = createConversationReader(store, { ...env, PATH: env.HOME });
  for (const seat of seats) await readTargets.bound(seat);
  state.roster = () => readTargets(target.seat.repository_id, false, new AbortController().signal);
  for (let refresh = 1; refresh <= 2; refresh++) {
    const reply = await post('read', refresh === 1 ? openRead : refreshRead);
    expect(reply.status).toBe(200);
    expect(reply.data.workers).toHaveLength(3);
    expect(decodeOperatorConversation(reply.data).workers.map(t => t.host)).toEqual(['codex', 'pi', 'agy']);
    expect(state.sessions).toBe(4 * refresh);
    expect(calls('conversation_roster')).toHaveLength(5 * refresh);
    expect(calls('grant_conversation')).toHaveLength(1);
  }
  const missing = live.pop()!;
  const afterWorkerLeft = await post('read', refreshRead);
  expect(afterWorkerLeft.status).toBe(200);
  expect(decodeOperatorConversation(afterWorkerLeft.data).workers.map(t => t.host)).toEqual(['codex', 'pi']);
  expect(decodeOperatorConversation(afterWorkerLeft.data).orchestrator).not.toBeNull();
  expect(calls('revoke_conversation')).toHaveLength(0);
  expect(state.sessions).toBe(11);
  // A worker pane that returns after leaving still ends the view.
  live.push(missing);
  expect((await post('read', refreshRead)).status).toBe(403);
  expect(state.sessions).toBe(11);
  expect(calls('revoke_conversation')).toHaveLength(1);
  expect(state.keyReads).toBe(1);
  // A pinned orchestrator that disappears ends the view.
  expect((await post('read', openRead)).status).toBe(200);
  live.shift();
  expect((await post('read', refreshRead)).status).toBe(403);
  expect(calls('revoke_conversation')).toHaveLength(2);
});

test('only a pane that runs its bound host is in the roster, can take feedback or can get focus', async () => {
  const { env, state, ports, display, post, calls } = fixture();
  const store = new MailboxStore(':memory:');
  cleanup.push(async () => store.close());
  const signal = new AbortController().signal;
  const readTargets = createConversationReader(store, { ...env, PATH: env.HOME });
  let pane = await ports.terminal(target.hc_address!);
  using list = spyOn(herdr, 'hcListAsync').mockImplementation(async () => [{ address: target.hc_address!, name: null, state: 'live', agent: null }]);
  using get = spyOn(herdr, 'hcGetAsync').mockImplementation(async () => pane);
  const bind = ({ seat, ...binding }: MailboxAssignmentTarget) => store.registerAssignment(
    { ...seat, ...binding, created_at: new Date().toISOString() }, 'digest-' + seat.assignment_id);
  const roster = async () => [await readTargets(target.seat.repository_id, false, signal), await readTargets(target.seat.repository_id, true, signal)];
  for (const host of ['antigravity', 'pi', 'codex', 'claude'] as const) {
    const [program, app] = running[host];
    const bound = { ...target, host, seat: { ...target.seat, assignment_id: 'assigned-' + host } };
    bind(bound);
    pane = { ...pane, status: { state: 'done', app }, foreground: { pid: 23, name: 'node', argv: ['/opt/bin/' + program], cwd: '/' } };
    expect(await roster()).toEqual([[], []]);
    await readTargets.bound(bound);
    expect(await roster()).toEqual([[bound], [bound]]);
    // The user starts the same host by hand in the login shell that the exited host left. It never bound a session.
    const host23 = pane;
    pane = { ...pane, foreground: { ...pane.foreground!, pid: 54 } };
    expect(await roster()).toEqual([[], []]);
    // A resumed or cleared session binds again from its own process.
    await readTargets.bound(bound);
    expect(await roster()).toEqual([[bound], [bound]]);
    pane = host23;
    await readTargets.bound(bound);
    const other = running[host === 'pi' ? 'codex' : 'pi'];
    for (const stale of [exited(pane), { ...pane, status: null }, { ...pane, foreground: null },
      { ...pane, status: { state: 'done', app: other[1] } }, { ...pane, foreground: { ...pane.foreground!, argv: [other[0]] } }]) {
      const healthy = pane;
      pane = stale;
      expect(await roster()).toEqual([[], []]);
      pane = healthy;
    }
  }
  const live = pane;
  state.roster = () => readTargets(target.seat.repository_id, false, signal);
  const request = async () => ({ ...selected, binding: await display(), request_id: randomUUID() });
  let fields = await request();
  pane = exited(live);
  expect((await post('feedback', { ...fields, body: 'note' })).status).toBe(403);
  pane = live;
  fields = await request();
  // The host exits after the roster check. The last observation of the pane must still refuse.
  Object.assign(ports, { terminal: async () => exited(live) });
  expect((await post('focus', fields)).status).toBe(403);
  expect(calls('conversation_feedback')).toEqual([]);
  expect(state.focus).toEqual([]);
});

test('an orchestrator launched with an issue or PR label takes feedback and focus until its host exits', async () => {
  const { env, state, ports, display, post, calls } = fixture();
  const store = new MailboxStore(':memory:');
  cleanup.push(async () => store.close());
  const { seat, ...binding } = target;
  store.registerAssignment({ ...seat, ...binding, created_at: new Date().toISOString() }, 'digest-labels');
  const readTargets = createConversationReader(store, { ...env, PATH: env.HOME });
  const unlabeled = await ports.terminal(target.hc_address!);
  let pane = unlabeled;
  using list = spyOn(herdr, 'hcListAsync').mockImplementation(async () => [{ address: target.hc_address!, name: null, state: 'live', agent: null }]);
  using get = spyOn(herdr, 'hcGetAsync').mockImplementation(async () => pane);
  Object.assign(ports, { terminal: async () => pane });
  const signal = new AbortController().signal;
  state.roster = () => readTargets(seat.repository_id, false, signal);
  const request = async () => ({ ...selected, binding: await display(), request_id: randomUUID() });
  let accepted = 0;
  for (const item of [{ issue: '11' }, { pr: '12' }, { issue: '11', pr: '12' }]) {
    const launch = { repositoryId: seat.repository_id, ...item };
    expect(seat).toMatchObject(historicalOrchestratorAddress(launch.repositoryId));
    pane = { ...unlabeled, labels: historicalOrchestratorLabels(launch) };
    await readTargets.bound(target);
    // The service admits feedback through the feedback-only roster.
    expect(await readTargets(seat.repository_id, true, signal)).toEqual([target]);
    expect((await post('feedback', { ...await request(), body: 'note' })).data).toEqual({ status: 'sent' });
    expect((await post('focus', await request())).data).toEqual({ status: 'focused' });
    accepted++;
    const fields = await request();
    pane = exited(pane);
    expect(await readTargets(seat.repository_id, true, signal)).toEqual([]);
    expect((await post('focus', fields)).status).toBe(403);
    expect(calls('conversation_feedback')).toHaveLength(accepted);
    expect(state.focus).toEqual(Array(accepted).fill(['do', 'pane.focus', JSON.stringify({ terminal: target.hc_address })]));
  }
});

test('expiry between polls stops the view until an explicit reconnect', async () => {
  const { state, display, post, calls } = fixture();
  state.grantTtlMs = 250;
  const binding = await display();
  await Bun.sleep(1_000);
  expect(calls('revoke_conversation')).toHaveLength(1);
  const poll = await post('read', refreshRead);
  expect(poll).toMatchObject({ status: 403, data: { error: { code: 'conversation_access_ended' } } });
  expect(poll.data).not.toHaveProperty('orchestrator');
  expect(calls('grant_conversation')).toHaveLength(1);
  expect(state.sessions).toBe(1);
  expect((await post('close')).data).toEqual({ status: 'closed' });
  expect(await display()).not.toBe(binding);
  expect(calls('grant_conversation')).toHaveLength(2);
});

test('a stalled session loses the grant at the deadline even when the reader has not returned', async () => {
  const { ports, post, calls } = fixture(4, 100);
  const finish = Promise.withResolvers<void>();
  let aborted = false;
  const readSession: ConversationPorts['readSession'] = async input => {
    input.signal!.addEventListener('abort', () => { aborted = true; }, { once: true });
    await finish.promise;
    return { source: 'pane', text: 'late' };
  };
  Object.assign(ports, { readSession });
  const reply = await post('read', openRead);
  finish.resolve();
  expect(reply.status).not.toBe(200);
  expect(aborted).toBe(true);
  expect((await post('read', refreshRead)).status).toBe(403);
  expect(calls('grant_conversation')).toHaveLength(1);
  expect(calls('revoke_conversation')).toHaveLength(1);
});

test('rejects a foreign, ambiguous or out-of-scope roster before any host read', async () => {
  const { state, post } = fixture();
  for (const targets of [
    [{ ...target, seat: { ...target.seat, repository_id: '12345' } }],
    [{ ...worker, seat: { ...worker.seat, role: 'gatekeeper' as const } }],
    [target, { ...worker, hc_address: target.hc_address }],
  ]) {
    state.targets = targets;
    expect((await post('read', openRead)).status).toBe(403);
  }
  expect(state.sessions).toBe(0);
});

test('assignment, native session, terminal and registration changes during a read discard the page and revoke the lease', async () => {
  const { state, ports, post, calls } = fixture();
  const mutations = [
    () => { state.targets = [{ ...target, seat: { ...target.seat, assignment_id: 'replacement' } }]; },
    () => { state.targets = [{ ...target, native_session_id: 'replacement' }]; },
    () => { state.targets = [{ ...target, hc_address: 't6' }]; },
    () => { state.registration = null; },
  ];
  for (const mutate of mutations) {
    state.targets = [target];
    Object.assign(ports, { readSession: async () => { mutate(); return { source: 'pane', text: 'stale content' }; } });
    const reply = await post('read', openRead);
    expect(reply.status).toBe(403);
    expect(reply.content).not.toContain('stale content');
    expect((await post('read', refreshRead)).status).toBe(403);
  }
  expect(state.keyReads).toBe(mutations.length);
  expect(calls('revoke_conversation')).toHaveLength(mutations.length);
});

test('a repository switch aborts the old reader and its late response cannot replace the new recipient', async () => {
  const { ports, post, calls } = fixture();
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const read: ConversationPorts['readSession'] = async input => {
    started.resolve(input.signal!);
    await finish.promise;
    return { source: 'pane', text: 'retired read' };
  };
  const original = ports.readSession;
  Object.assign(ports, { readSession: read });
  const first = post('read', openRead);
  const signal = await started.promise;
  Object.assign(ports, { readSession: original });
  const second = await post('read', { ...openRead, repository_id: other });
  expect(signal.aborted).toBe(true);
  finish.resolve();
  expect((await first).status).not.toBe(200);
  expect(second.data.repository_id).toBe(other);
  expect((await post('read', refreshRead)).status).toBe(403);
  const next = await post('read', { ...refreshRead, repository_id: other });
  expect(next.data.orchestrator.binding).toBe(second.data.orchestrator.binding);
  expect(calls('grant_conversation')).toHaveLength(2);
  expect(calls('revoke_conversation')).toHaveLength(1);
});

test('shutdown waits for a late grant and revokes it without using it', async () => {
  const { ports, post, route, calls } = fixture();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<MailboxClientResponse>();
  const original = ports.request;
  const request: ConversationPorts['request'] = async (...args) => {
    if (args[2].op !== 'grant_conversation') return original(...args);
    started.resolve();
    return finish.promise;
  };
  Object.assign(ports, { request });
  const opening = post('read', openRead);
  await started.promise;
  const closing = route.close();
  finish.resolve(grant());
  await closing;
  expect((await opening).status).toBe(403);
  expect(calls('revoke_conversation')).toHaveLength(1);
  expect(calls('conversation_roster')).toEqual([]);
});

test('an expired grant cannot open a roster and a lost grant cannot authorize feedback', async () => {
  const { ports, post, display, calls } = fixture();
  const original = ports.request;
  let expired = true;
  let denied = false;
  const request: ConversationPorts['request'] = async (...args) => {
    if (args[2].op === 'grant_conversation' && expired) return ok({ key, repository_id: '92341', expires_at: Date.now() });
    if (args[2].op === 'conversation_roster' && denied) return { ok: false, error: 'mail_caller_unbound' };
    return original(...args);
  };
  Object.assign(ports, { request });
  expect((await post('read', openRead)).status).toBe(403);
  expect(calls('conversation_roster')).toEqual([]);
  expired = false;
  expect((await post('read', refreshRead)).status).toBe(403);
  const binding = await display();
  denied = true;
  expect((await post('read', refreshRead)).status).toBe(403);
  denied = false;
  expect((await post('read', refreshRead)).status).toBe(403);
  expect((await post('feedback', { ...selected, binding, request_id: randomUUID(), body: 'note' })).status).toBe(403);
  expect(calls('conversation_feedback')).toEqual([]);
  expect(calls('revoke_conversation')).toHaveLength(2);
});

test('feedback uses the displayed recipient once and focus uses only its verified live terminal', async () => {
  const { display, post, state, calls, audit, route } = fixture();
  const binding = await display();
  const body = '🐝'.repeat(1024);
  const request = { ...selected, binding, request_id: randomUUID(), body };
  expect((await post('feedback', request)).data).toEqual({ status: 'sent' });
  expect((await post('feedback', request)).data).toEqual({ status: 'sent' });
  expect((await post('feedback', { ...request, body: 'altered' })).status).toBe(409);
  expect(calls('conversation_feedback')).toEqual([{ key, request: {
    op: 'conversation_feedback', body, expected_assignment_id: target.seat.assignment_id,
    expected_session_id: target.seat.session_id, message_id: expect.any(String),
  } }]);
  expect(calls('conversation_feedback')[0]!.request.message_id).not.toBe(request.request_id);
  // The read proves the displayed orchestrator's checkout, and the one submission proves it again.
  expect(state.terminalReads).toBe(2);
  expect((await post('focus', { ...selected, binding, request_id: randomUUID() })).data).toEqual({ status: 'focused' });
  expect(state.focus).toEqual([['do', 'pane.focus', JSON.stringify({ terminal: 't7k' })]]);
  const operation = route.writeRoutes[0]!.decode({ ...selected, binding, body }, []);
  for (const raw of ['🐝', 't7k', target.seat.session_id, target.seat.assignment_id, key]) {
    expect(JSON.stringify([operation.input, audit()])).not.toContain(raw);
  }
});

test('a relaunch refusal records a definite failure and never resubmits the request', async () => {
  const { ports, display, post, audit } = fixture();
  const binding = await display();
  const original = ports.request;
  let submissions = 0;
  const request: ConversationPorts['request'] = async (...args) => {
    if (args[2].op !== 'conversation_feedback') return original(...args);
    submissions++;
    return { ok: false, error: 'mail_recipient_relaunching' };
  };
  Object.assign(ports, { request });
  const fields = { ...selected, binding, request_id: randomUUID(), body: 'Keep this draft' };
  const refusal = await post('feedback', fields);
  expect(refusal).toMatchObject({ status: 409, data: { error: { code: 'mail_recipient_relaunching' } } });
  expect(await post('feedback', fields)).toEqual(refusal);
  expect((await post('feedback', { ...fields, body: 'different' })).data.error.code).toBe('request_mismatch');
  expect(submissions).toBe(1);
  expect(audit().map(record => record.phase)).toEqual(['intent', 'result']);
  expect(JSON.stringify(audit())).not.toContain(fields.body);
});

test('no retry or private error after an uncertain mailbox submission', async () => {
  const { ports, display, post, audit } = fixture();
  const binding = await display();
  const original = ports.request;
  let submitted = 0;
  const request: ConversationPorts['request'] = async (...args) => {
    if (args[2].op !== 'conversation_feedback') return original(...args);
    submitted++;
    return { ok: false, error: 'private-body t7k' };
  };
  Object.assign(ports, { request });
  const fields = { ...selected, binding, request_id: randomUUID(), body: 'private-body' };
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await post('feedback', fields);
    expect(reply.data.error.code).toBe('reconcile_required');
    expect(reply.content).not.toContain('private-body');
    expect(reply.content).not.toContain('t7k');
  }
  expect(submitted).toBe(1);
  expect(audit().map(record => record.phase)).toEqual(['intent']);
});

test('stale feedback and focus never buy a fresh grant or follow a replaced orchestrator', async () => {
  const { post, display, state, calls } = fixture();
  const binding = await display();
  const focus = { ...selected, binding, request_id: randomUUID() };
  expect((await post('focus', { ...focus, repository_id: other })).status).toBe(403);
  state.targets = [{ ...target, seat: { ...target.seat, session_id: 'next' } }];
  expect((await post('feedback', { ...focus, body: 'feedback' })).status).toBe(403);
  expect((await post('focus', focus)).status).toBe(403);
  expect((await post('read', refreshRead)).status).toBe(403);
  expect(calls('grant_conversation')).toHaveLength(1);
  expect(calls('conversation_feedback')).toEqual([]);
  expect(state.focus).toEqual([]);
});

test('focus refuses a relabeled terminal and a binding from a closed view', async () => {
  const { ports, display, post, state } = fixture();
  const old = await display();
  await post('close');
  const binding = await display();
  expect(binding).not.toBe(old);
  expect((await post('focus', { ...selected, binding: old, request_id: randomUUID() })).status).toBe(403);
  const original = ports.terminal;
  const terminal: ConversationPorts['terminal'] = async (...args) => ({
    ...await original(...args), labels: { [RH_LABEL.seat]: 'worker-opus-high', [RH_LABEL.repository]: '92341' },
  });
  Object.assign(ports, { terminal });
  expect((await post('focus', { ...selected, binding, request_id: randomUUID() })).status).toBe(403);
  // Each of the two reads proves its orchestrator once. The refused focus reads the relabeled terminal once.
  expect(state.terminalReads).toBe(3);
  expect(state.focus).toEqual([]);
});

test('focuses a bound worker in a linked worktree without typing and refuses worker feedback before execution', async () => {
  const { env, state, ports, post, calls, audit, route } = fixture();
  const root = state.registration!.root;
  const worktree = join(env.HOME!, 'wt-4358');
  const admin = join(root, '.git', 'worktrees', 'wt-4358');
  mkdirSync(worktree, { recursive: true });
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(worktree, '.git'), `gitdir: ${admin}\n`);
  writeFileSync(join(admin, 'commondir'), '../..\n');
  writeFileSync(join(admin, 'gitdir'), `${join(worktree, '.git')}\n`);
  const originalTerminal = ports.terminal;
  const workerPane = (overrides: Partial<herdr.HcTerminal> = {}): herdr.HcTerminal => ({
    address: worker.hc_address!, name: null, state: 'live',
    labels: { [RH_LABEL.seat]: 'worker-neon-high', [RH_LABEL.repository]: worker.seat.repository_id, [RH_LABEL.issue]: '4358' },
    turn: 1, pid: 33, foreground: { pid: 33, name: 'agy', argv: ['/opt/bin/agy'], cwd: worktree },
    reason: null, status: { state: 'working', app: 'antigravity' }, ...overrides,
  });
  Object.assign(ports, {
    terminal: async (address: string, options: Parameters<ConversationPorts['terminal']>[1]) =>
      address === worker.hc_address ? workerPane() : originalTerminal(address, options),
    app: (args: readonly string[]) => {
      state.focus.push(args);
      return { terminal: (JSON.parse(args[2]!) as { terminal: string }).terminal };
    },
  });
  state.targets = [worker, target];
  const page = decodeOperatorConversation((await post('read', openRead)).data);
  const workerBinding = page.workers[0]!.binding;

  // Feedback with a worker binding is refused before runOperatorWrite or any mailbox call.
  const denied = await post('feedback', { ...selected, binding: workerBinding, request_id: randomUUID(), body: 'do not send' });
  expect(denied).toMatchObject({ status: 403, data: { error: { code: 'conversation_feedback_not_allowed' } } });
  expect(() => route.writeRoutes[0]!.decode({ ...selected, binding: workerBinding, body: 'do not send' }, [])).toThrow();
  expect(calls('conversation_feedback')).toEqual([]);
  expect(audit()).toEqual([]);

  // Focusing the bound worker proves it again, focuses its terminal once and records no terminal address.
  const request = { ...selected, binding: workerBinding, request_id: randomUUID() };
  expect((await post('focus', request)).data).toEqual({ status: 'focused' });
  expect((await post('focus', request)).data).toEqual({ status: 'focused' });
  expect(state.focus).toEqual([['do', 'pane.focus', JSON.stringify({ terminal: worker.hc_address })]]);
  expect(calls('conversation_feedback')).toEqual([]);
  for (const raw of [worker.hc_address!, worker.seat.assignment_id, worker.seat.session_id, worker.native_session_id!, key]) {
    expect(JSON.stringify(audit())).not.toContain(raw);
  }

  // A stale worker binding from a closed view focuses nothing.
  await post('close');
  await post('read', openRead);
  expect((await post('focus', { ...selected, binding: workerBinding, request_id: randomUUID() })).status).toBe(403);
  expect(state.focus).toHaveLength(1);
});

test('a closed, unbound or reassigned worker pane returns 409 and keeps the conversation view alive', async () => {
  const { env, state, ports, post, calls } = fixture();
  const root = state.registration!.root;
  const elsewhere = join(env.HOME!, 'elsewhere');
  mkdirSync(join(elsewhere, '.git'), { recursive: true });
  const originalTerminal = ports.terminal;
  const healthyWorker: herdr.HcTerminal = {
    address: worker.hc_address!, name: null, state: 'live',
    labels: { [RH_LABEL.seat]: 'worker-neon-high', [RH_LABEL.repository]: worker.seat.repository_id, [RH_LABEL.issue]: '4358' },
    turn: 1, pid: 33, foreground: { pid: 33, name: 'agy', argv: ['/opt/bin/agy'], cwd: root },
    reason: null, status: { state: 'working', app: 'antigravity' },
  };
  let workerTerminal: (() => herdr.HcTerminal) = () => healthyWorker;
  Object.assign(ports, {
    terminal: async (address: string, options: Parameters<ConversationPorts['terminal']>[1]) =>
      address === worker.hc_address ? workerTerminal() : originalTerminal(address, options),
  });
  const unbound: MailboxAssignmentTarget = {
    seat: { repository_id: '92341', role: 'worker', thread_id: 'issue:4359', assignment_id: 'unbound-gen', session_id: 'launch:1' },
    host: 'claude', native_session_id: null, hc_address: null,
  };
  state.targets = [worker, unbound, target];
  const page = decodeOperatorConversation((await post('read', openRead)).data);
  const orchBinding = page.orchestrator!.binding;
  const workerBinding = page.workers.find(item => item.issue === 4358)!.binding;
  const unboundBinding = page.workers.find(item => item.issue === 4359)!.binding;

  // Unbound worker has no terminal to focus.
  expect(await post('focus', { ...selected, binding: unboundBinding, request_id: randomUUID() })).toMatchObject({
    status: 409, data: { error: { code: 'conversation_pane_unavailable' } },
  });

  // Closed (dropped from roster) and reassigned workers return 409 without retiring the view.
  for (const targets of [
    [unbound, target],
    [{ ...worker, seat: { ...worker.seat, assignment_id: 'reassigned' } }, unbound, target],
    [{ ...worker, seat: { ...worker.seat, session_id: 'new-session' } }, unbound, target],
    [{ ...worker, seat: { ...worker.seat, thread_id: 'issue:9999' } }, unbound, target],
  ]) {
    state.targets = targets;
    expect(await post('focus', { ...selected, binding: workerBinding, request_id: randomUUID() })).toMatchObject({
      status: 409, data: { error: { code: 'conversation_pane_unavailable' } },
    });
  }

  // Pane closed at hc get, host exited, relabeled to another assignment or moved to another checkout.
  state.targets = [worker, unbound, target];
  for (const fail of [
    () => { throw new Error('terminal not found'); },
    () => exited(healthyWorker),
    () => ({ ...healthyWorker, labels: { ...healthyWorker.labels, [RH_LABEL.issue]: '9999' } }),
    () => ({ ...healthyWorker, labels: { ...healthyWorker.labels, [RH_LABEL.seat]: 'orchestrator' } }),
    () => ({ ...healthyWorker, foreground: { ...healthyWorker.foreground!, cwd: elsewhere } }),
  ]) {
    workerTerminal = fail;
    expect(await post('focus', { ...selected, binding: workerBinding, request_id: randomUUID() })).toMatchObject({
      status: 409, data: { error: { code: 'conversation_pane_unavailable' } },
    });
  }

  expect(state.focus).toEqual([]);
  expect(calls('revoke_conversation')).toEqual([]);
  // After the closed worker returns 409, a real refresh removes that worker and keeps the view alive.
  state.targets = [unbound, target];
  expect(await post('focus', { ...selected, binding: workerBinding, request_id: randomUUID() })).toMatchObject({
    status: 409, data: { error: { code: 'conversation_pane_unavailable' } },
  });
  const refreshed = await post('read', refreshRead);
  expect(refreshed.status).toBe(200);
  const refreshedPage = decodeOperatorConversation(refreshed.data);
  expect(refreshedPage.orchestrator?.binding).toBe(orchBinding);
  expect(refreshedPage.workers.map(item => item.issue)).toEqual([4359]);
  expect(calls('revoke_conversation')).toEqual([]);
  // The removed worker binding is no longer a focus target, and orchestrator feedback still works.
  expect((await post('focus', { ...selected, binding: workerBinding, request_id: randomUUID() })).status).toBe(403);
  expect((await post('feedback', { ...selected, binding: orchBinding, request_id: randomUUID(), body: 'still here' })).data).toEqual({ status: 'sent' });
  expect(calls('revoke_conversation')).toEqual([]);
  expect(state.focus).toEqual([]);
});

test('a worker that leaves during a read is omitted from the published page and cannot be focused', async () => {
  const { state, ports, post, calls } = fixture();
  state.targets = [worker, target];
  const opened = decodeOperatorConversation((await post('read', openRead)).data);
  const orchBinding = opened.orchestrator!.binding;
  const workerBinding = opened.workers[0]!.binding;

  const originalRead = ports.readSession;
  let dropAfterWorkerRead = true;
  Object.assign(ports, {
    readSession: async (input: Parameters<ConversationPorts['readSession']>[0]) => {
      const session = await originalRead(input);
      if (dropAfterWorkerRead && input.target.seat.role === 'worker') {
        dropAfterWorkerRead = false;
        state.targets = [target];
        return { source: 'pane' as const, text: 'stale worker output' };
      }
      return session;
    },
  });
  const reply = await post('read', refreshRead);
  expect(reply.status).toBe(200);
  expect(reply.content).not.toContain('stale worker output');
  const page = decodeOperatorConversation(reply.data);
  expect(page.orchestrator?.binding).toBe(orchBinding);
  expect(page.workers).toEqual([]);
  expect(calls('revoke_conversation')).toEqual([]);
  expect((await post('focus', { ...selected, binding: workerBinding, request_id: randomUUID() })).status).toBe(403);
  expect(state.focus).toEqual([]);
});

test('an unconfirmed worker focus stays uncertain and never retries', async () => {
  const { state, ports, post, audit } = fixture();
  const root = state.registration!.root;
  const originalTerminal = ports.terminal;
  Object.assign(ports, {
    terminal: async (address: string, options: Parameters<ConversationPorts['terminal']>[1]) =>
      address === worker.hc_address ? {
        address, name: null, state: 'live',
        labels: { [RH_LABEL.seat]: 'worker-neon-high', [RH_LABEL.repository]: worker.seat.repository_id, [RH_LABEL.issue]: '4358' },
        turn: 1, pid: 33, foreground: { pid: 33, name: 'agy', argv: ['/opt/bin/agy'], cwd: root },
        reason: null, status: { state: 'working', app: 'antigravity' },
      } : originalTerminal(address, options),
    app: (args: readonly string[]) => {
      state.focus.push(args);
      return { error: 'pane_not_found t5' };
    },
  });
  state.targets = [worker, target];
  const workerBinding = decodeOperatorConversation((await post('read', openRead)).data).workers[0]!.binding;
  const request = { ...selected, binding: workerBinding, request_id: randomUUID() };
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await post('focus', request);
    expect(reply).toMatchObject({ status: 409, data: { error: { code: 'reconcile_required' } } });
    expect(reply.content).not.toContain('t5');
  }
  expect(state.focus).toHaveLength(1);
  expect(audit().map(record => record.phase)).toEqual(['intent']);
});

test('a refresh that removes the target after prepare gives 409 for a worker and 403 for the orchestrator', async () => {
  // Worker removed by a refresh after prepare() and before the focus roster request finishes.
  const workerCase = fixture();
  workerCase.state.targets = [worker, target];
  const workerBinding = decodeOperatorConversation((await workerCase.post('read', openRead)).data).workers[0]!.binding;
  const originalWorkerRequest = workerCase.ports.request;
  const workerFocusStarted = Promise.withResolvers<void>();
  const releaseWorkerFocus = Promise.withResolvers<void>();
  let holdNextRoster = true;
  Object.assign(workerCase.ports, {
    request: async (...args: Parameters<ConversationPorts['request']>) => {
      if (args[2].op === 'conversation_roster' && holdNextRoster) {
        holdNextRoster = false;
        workerFocusStarted.resolve();
        await releaseWorkerFocus.promise;
      }
      return originalWorkerRequest(...args);
    },
  });
  workerCase.state.targets = [target];
  const workerFocus = workerCase.post('focus', { ...selected, binding: workerBinding, request_id: randomUUID() });
  await workerFocusStarted.promise;
  const workerRefresh = await workerCase.post('read', refreshRead);
  expect(workerRefresh.status).toBe(200);
  expect(decodeOperatorConversation(workerRefresh.data).workers).toEqual([]);
  releaseWorkerFocus.resolve();
  expect(await workerFocus).toMatchObject({ status: 409, data: { error: { code: 'conversation_pane_unavailable' } } });
  expect(workerCase.state.focus).toEqual([]);
  expect(workerCase.calls('revoke_conversation')).toEqual([]);
  expect((await workerCase.post('read', refreshRead)).status).toBe(200);

  // Orchestrator removed from view.displayed by a refresh after prepare() and before the focus roster request finishes.
  const orchCase = fixture();
  const orchBinding = await orchCase.display();
  const elsewhere = join(orchCase.env.HOME!, 'elsewhere');
  mkdirSync(join(elsewhere, '.git'), { recursive: true });
  const originalOrchTerminal = orchCase.ports.terminal;
  Object.assign(orchCase.ports, {
    terminal: async (...args: Parameters<ConversationPorts['terminal']>) => {
      const pane = await originalOrchTerminal(...args);
      return { ...pane, foreground: { ...pane.foreground!, cwd: elsewhere } };
    },
  });
  const originalOrchRequest = orchCase.ports.request;
  const orchFocusStarted = Promise.withResolvers<void>();
  const releaseOrchFocus = Promise.withResolvers<void>();
  let holdOrchRoster = true;
  Object.assign(orchCase.ports, {
    request: async (...args: Parameters<ConversationPorts['request']>) => {
      if (args[2].op === 'conversation_roster' && holdOrchRoster) {
        holdOrchRoster = false;
        orchFocusStarted.resolve();
        await releaseOrchFocus.promise;
      }
      return originalOrchRequest(...args);
    },
  });
  const orchFocus = orchCase.post('focus', { ...selected, binding: orchBinding, request_id: randomUUID() });
  await orchFocusStarted.promise;
  const orchRefresh = await orchCase.post('read', refreshRead);
  expect(orchRefresh.status).toBe(200);
  expect(decodeOperatorConversation(orchRefresh.data).orchestrator).toBeNull();
  releaseOrchFocus.resolve();
  expect(await orchFocus).toMatchObject({ status: 403, data: { error: { code: 'conversation_access_ended' } } });
  expect(orchCase.state.focus).toEqual([]);
  expect(orchCase.calls('revoke_conversation')).toHaveLength(1);
});

test('private literals of a departed worker stay masked in remaining threads for the life of the view', async () => {
  const { state, ports, post, calls } = fixture();
  const departedLiterals = [
    worker.seat.assignment_id, worker.seat.session_id, worker.native_session_id!, worker.hc_address!,
  ];
  Object.assign(ports, {
    readSession: async (input: Parameters<ConversationPorts['readSession']>[0]) => {
      for (let i = 0; i < 3; i++) if (!await input.isCurrent()) return { source: 'unavailable' as const };
      if (input.target.seat.role === 'worker') return { source: 'pane' as const, text: 'worker running' };
      return {
        source: 'log' as const,
        log: {
          host: 'claude' as const,
          source_truncated: false,
          entries: new Map<number, ConversationLogMessage>([
            [1, { kind: 'message', role: 'assistant', at: 1000, parts: [{ kind: 'text', text: `Worker ${departedLiterals.join(' ')} finished.` }] }],
          ]),
        },
      };
    },
  });
  state.targets = [worker, target];
  const opened = await post('read', openRead);
  expect(opened.status).toBe(200);
  expect(opened.content).toContain('[private]');
  for (const literal of departedLiterals) expect(opened.content).not.toContain(literal);

  state.targets = [target];
  const refreshed = await post('read', refreshRead);
  expect(refreshed.status).toBe(200);
  expect(decodeOperatorConversation(refreshed.data).workers).toEqual([]);
  expect(refreshed.content).toContain('[private]');
  for (const literal of departedLiterals) expect(refreshed.content).not.toContain(literal);
  expect(calls('revoke_conversation')).toEqual([]);
});

test('a native observer follows only the displayed worker instance while its exact grant is live', async () => {
  const { post, state, calls } = fixture();
  state.targets = [target, worker];
  const page = decodeOperatorConversation((await post('read', openRead)).data);
  const { binding, thread_id } = page.workers[0]!;
  const request = { ...selected, thread_id, binding, interactive: false, proof: null };
  expect((await post('observe', request, { origin: 'https://example.invalid' })).status).toBe(403);
  expect((await post('observe', { ...request, address: 't1' })).status).toBe(400);
  expect((await post('observe', { ...request, thread_id: page.orchestrator!.thread_id })).status).toBe(403);
  expect((await post('observe', { ...request, interactive: true })).status).toBe(403);
  expect((await post('observe', request)).data).toEqual({ address: 't5' });
  const terminal = {
    address: 't5', state: 'live', turn: 1, pid: 33,
    labels: { [RH_LABEL.seat]: 'worker-neon-high', [RH_LABEL.repository]: '92341', [RH_LABEL.issue]: '4358' },
    foreground: { pid: 34, name: 'agy', argv: ['/opt/bin/agy'], cwd: state.registration!.root },
    status: { state: 'working', app: 'antigravity' },
  };
  const proof = { core: 'core-a', created_ms: 12, terminal };
  const renew = (change = {}) => post('observe', { ...request, proof: { ...proof, ...change } });
  expect((await renew()).data).toEqual({ expires_at: expect.any(Number), interactive: false });
  for (const change of [{ core: 'core-b' }, { created_ms: 13 }, { terminal: { ...terminal, pid: 55 } },
    { terminal: { ...terminal, address: 't1' } }, { terminal: { ...terminal, foreground: null } }]) {
    expect((await renew(change)).status).toBe(409);
  }
  state.targets = [target, { ...worker, seat: { ...worker.seat, assignment_id: 'replacement' } }];
  expect((await renew()).status).toBe(403);
  await post('close');
  expect((await renew()).status).toBe(403);
  expect(calls('grant_conversation')).toHaveLength(1);
  expect(state.focus).toHaveLength(0);
});

test('interactive approval requires the displayed instance and ends on access downgrade', async () => {
  const { state, ports, post, display } = fixture();
  state.registration = { ...state.registration!, writable: true };
  const binding = await display();
  const { orchestrator } = decodeOperatorConversation((await post('read', refreshRead)).data);
  const input = { ...selected, binding, thread_id: orchestrator!.thread_id, interactive: true,
    proof: { core: 'local', created_ms: 45, terminal: await ports.terminal('t7k') } };
  expect((await post('observe', input)).data).toEqual({ expires_at: expect.any(Number), interactive: true });
  expect((await post('observe', { ...input, proof: { ...input.proof, created_ms: 46 } })).status).toBe(409);
  state.registration = { ...state.registration!, writable: false };
  expect((await post('observe', input)).status).toBe(403);
});

test('a shell opens in the checkout of a writable project without an agent, runs any program and ends on request', async () => {
  const { state, ports, post, audit } = fixture();
  state.targets = [];
  const open = () => post('shell-open', { ...selected, request_id: randomUUID() });
  expect((await open()).status).toBe(403);
  await post('read', openRead);
  expect((await open()).data.error.code).toBe('repository_read_only');
  expect(state.shells.size).toBe(0);
  await post('close');

  state.registration = { ...state.registration!, writable: true };
  // The shell of another checkout.
  state.shells.set('t80', { labels: codeShellLabels(other), cwd: '/' });
  await post('read', openRead);
  const opened = await open();
  expect(opened.data).toEqual({ status: 'opened', thread_id: expect.stringMatching(/^thread_[0-9a-f]{32}$/u) });
  const address = [...state.shells.keys()].at(-1)!;
  expect(state.shells.get(address)).toEqual({ labels: codeShellLabels(repo), cwd: state.registration!.root });
  const reply = await post('read', refreshRead);
  const { shells } = decodeOperatorConversation(reply.data);
  expect(shells.map(shell => shell.thread_id)).toEqual([opened.data.thread_id]);
  expect(reply.content).not.toContain(address);

  const request = { ...selected, ...shells[0]!, interactive: true };
  expect((await post('observe', { ...request, proof: null })).data).toEqual({ address });
  const terminal = await ports.terminal(address, {});
  const renew = (change = {}) => post('observe', { ...request, proof: { core: 'a', created_ms: 5, terminal: { ...terminal, ...change } } });
  expect((await renew()).data).toEqual({ expires_at: expect.any(Number), interactive: true });
  // A command in the foreground does not end the view. Another process or other labels do.
  expect((await renew({ foreground: { pid: 99, name: 'vim', argv: ['vim'], cwd: '/' } })).status).toBe(200);
  expect((await renew({ pid: 71 })).status).toBe(409);
  expect((await renew({ labels: codeShellLabels(other) })).status).toBe(409);

  // Two opens between two reads of the page: the second one is over the limit.
  for (let at = 0; at < 30; at += 1) state.shells.set(`t${200 + at}`, { labels: codeShellLabels(repo), cwd: '/' });
  expect((await open()).status).toBe(200);
  expect((await open()).data.error.code).toBe('conversation_shell_limit');
  for (const extra of [...state.shells.keys()].filter(key => key !== 't80' && key !== address)) state.shells.delete(extra);

  const end = { ...selected, binding: shells[0]!.binding };
  expect((await post('shell-end', { ...end, binding: 'binding_' + '1'.repeat(64), request_id: randomUUID() })).status).toBe(409);
  expect((await post('shell-end', { ...end, request_id: randomUUID() })).data).toEqual({ status: 'ended' });
  expect([...state.shells.keys()]).toEqual(['t80']);
  expect(decodeOperatorConversation((await post('read', refreshRead)).data).shells).toEqual([]);
  expect(JSON.stringify(audit())).not.toContain(address);
});

test.skipIf(process.platform==='win32')('tool launch uses fixed argv, rejects arbitrary command strings and X detach leaves the independent terminal',async()=>{
  const {state,post}=fixture(2,3000,true);
  state.targets=[];
  const open=(tool_action:string)=>post('shell-open',{...selected,tool_action,request_id:randomUUID()});
  expect((await open('install_cf')).status).toBe(403);
  state.registration={...state.registration!,writable:true};
  await post('read',openRead);
  expect((await open('rm -rf /')).status).toBe(400);
  expect(state.shells.size).toBe(0);
  const launched=await open('install_cf');
  expect(launched.status).toBe(200);
  expect([...state.shells.values()][0]).toMatchObject({cwd:expect.stringMatching(/d1-operator-/),argv:[expect.stringMatching(/[/\\]bin[/\\]npm$/u),'install','--global','cf@latest']});
  await post('close');
  expect(state.shells.size).toBe(1);
});

test('shell close needs fresh exact ended/gone readback; a live ACK is not success and cannot be replayed',async()=>{
  const {state,ports,post}=fixture();
  state.targets=[];state.registration={...state.registration!,writable:true};
  state.shells.set('t90',{labels:codeShellLabels(repo),cwd:state.registration.root});
  const {shells}=decodeOperatorConversation((await post('read',openRead)).data);
  const terminal=ports.terminal;
  let kills=0,reads=0;
  Object.assign(ports,{
    terminal:async(...args:Parameters<ConversationPorts['terminal']>)=>{reads++;return terminal(...args);},
    endShell:async(address:string)=>{kills++;return {...await terminal(address),state:'finished' as const};},
  });
  const input={...selected,binding:shells[0]!.binding,request_id:randomUUID()};
  const stopped=await post('shell-end',input);
  expect(stopped.status).toBe(409);expect(stopped.data.error.code).toBe('reconcile_required');
  expect(kills).toBe(1);expect(reads).toBe(2);expect(state.shells.has('t90')).toBe(true);
  expect((await post('shell-end',input)).data.error.code).toBe('reconcile_required');
  expect(kills).toBe(1);
});
test('shell close succeeds after post-stop native finished readback even when kill ACK is lost',async()=>{
  const {state,ports,post}=fixture();
  state.targets=[];state.registration={...state.registration!,writable:true};
  state.shells.set('t90',{labels:codeShellLabels(repo),cwd:state.registration.root});
  const {shells}=decodeOperatorConversation((await post('read',openRead)).data);
  const terminal=ports.terminal;let finished=false,kills=0;
  Object.assign(ports,{
    terminal:async(address:string)=>{const result=await terminal(address);return finished?{...result,state:'finished' as const}:result;},
    endShell:async()=>{kills++;finished=true;throw new Error('lost native receipt');},
  });
  const input={...selected,binding:shells[0]!.binding,request_id:randomUUID()};
  expect((await post('shell-end',input)).data).toEqual({status:'ended'});
  expect(kills).toBe(1);
  expect((await post('shell-end',input)).data).toEqual({status:'ended'});
  expect(kills).toBe(1);
});


for (const operation of ['shell-open', 'shell-end'] as const) {
  for (const change of ['dismiss', 'switch', 'registration', 'read-only'] as const) {
    test(`${operation} refuses a late proof after ${change}`, async () => {
      const { state, ports, post } = fixture();
      state.targets = [];
      state.registration = { ...state.registration!, writable: true };
      state.shells.set('t90', { labels: codeShellLabels(repo), cwd: state.registration.root });
      const { shells } = decodeOperatorConversation((await post('read', openRead)).data);
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const list = ports.listShells;
      const terminal = ports.terminal;
      const open = ports.openShell;
      const end = ports.endShell;
      let submissions = 0;
      Object.assign(ports, {
        listShells: async (...args: Parameters<ConversationPorts['listShells']>) => {
          const proof = await list(...args);
          if (operation === 'shell-open') {
            started.resolve();
            await finish.promise;
          }
          return proof;
        },
        terminal: async (...args: Parameters<ConversationPorts['terminal']>) => {
          const proof = await terminal(...args);
          if (operation === 'shell-end') {
            started.resolve();
            await finish.promise;
          }
          return proof;
        },
        openShell: async (...args: Parameters<ConversationPorts['openShell']>) => { submissions++; return open(...args); },
        endShell: async (...args: Parameters<ConversationPorts['endShell']>) => { submissions++; return end(...args); },
      });
      const waiting = post(operation, {
        ...selected, request_id: randomUUID(),
        ...(operation === 'shell-end' ? { binding: shells[0]!.binding } : {}),
      });
      await started.promise;
      try {
        // The previous observation may still return despite cancellation; only the current view may submit.
        Object.assign(ports, { listShells: list, terminal });
        if (change === 'dismiss') expect((await post('close')).status).toBe(200);
        if (change === 'switch') expect((await post('read', { ...openRead, repository_id: other })).status).toBe(200);
        if (change === 'registration') state.registration = { ...state.registration!, generation: 'replacement' };
        if (change === 'read-only') state.registration = { ...state.registration!, writable: false };
      } finally {
        finish.resolve();
      }
      expect((await waiting).data.error.code).toBe('conversation_access_ended');
      expect(submissions).toBe(0);
      expect([...state.shells.keys()]).toEqual(['t90']);
    });
  }
}

test.skipIf(process.platform === 'win32')('a fast fixed tool remains readable after native exit until exact explicit dismissal; no kill or input', async () => {
  const {state,ports,post}=fixture(2,3000,true);
  state.targets=[];
  state.registration={...state.registration!,writable:true};
  await post('read',openRead);
  const open=ports.openShell;
  Object.assign(ports,{openShell:async(...args:Parameters<ConversationPorts['openShell']>)=>{
    const result=await open(...args);
    const row=state.shells.get(result.address)!;
    state.shells.set(result.address,{...row,state:'finished'});
    return {...result,state:'finished' as const};
  }});
  const launched=await post('shell-open',{...selected,tool_action:'install_cf',request_id:randomUUID()});
  expect(launched.status).toBe(200);
  const address=[...state.shells.keys()][0]!;
  expect(state.shells.get(address)?.labels).toEqual(codeToolShellLabels(repo));
  // Ordinary exited shells and another checkout's retained tool never join this pane list.
  state.shells.set('t80',{labels:codeShellLabels(repo),cwd:'/',state:'finished'});
  state.shells.set('t81',{labels:codeToolShellLabels(other),cwd:'/',state:'finished'});
  const {shells}=decodeOperatorConversation((await post('read',refreshRead)).data);
  expect(shells).toEqual([{thread_id:launched.data.thread_id,binding:expect.any(String),finished:true}]);
  const request={...selected,thread_id:shells[0]!.thread_id,binding:shells[0]!.binding,interactive:false};
  expect((await post('observe',{...request,proof:null})).data).toEqual({address});
  const terminal=await ports.terminal(address,{});
  expect(terminal).toMatchObject({state:'finished',pid:null,foreground:null});
  const proof={core:'core-test',created_ms:5,terminal};
  expect((await post('observe',{...request,proof})).data).toEqual({expires_at:expect.any(Number),interactive:false});
  expect((await post('observe',{...request,interactive:true,proof})).status).toBe(403);
  expect((await post('observe',{...request,proof:{...proof,created_ms:6}})).status).toBe(409);
  let kills=0,dismissals=0;
  const dismiss=ports.dismissShell;
  Object.assign(ports,{endShell:async()=>{kills++;throw new Error('must not kill completed tool');},
    dismissShell:async(...args:Parameters<ConversationPorts['dismissShell']>)=>{dismissals++;return dismiss(...args);}});
  await post('close');
  expect(state.shells.has(address)).toBe(true);
  const reopened=decodeOperatorConversation((await post('read',openRead)).data);
  expect(reopened.shells[0]).toMatchObject({thread_id:launched.data.thread_id,finished:true});
  expect((await post('shell-end',{...selected,binding:reopened.shells[0]!.binding,request_id:randomUUID()})).data).toEqual({status:'ended'});
  expect([kills,dismissals]).toEqual([0,1]);
  expect(decodeOperatorConversation((await post('read',refreshRead)).data).shells).toEqual([]);
  expect([...state.shells.keys()]).toEqual(['t80','t81']);
});

test('a cold explicit Code/Threads open prepares the full existing Supervisor before a grant, never from refresh or invalid scope', async () => {
  const {post,state,ports,calls}=fixture();
  let ready=false, fail=true;
  Object.assign(ports,{
    prepareSupervisor:async (_env:NodeJS.ProcessEnv,signal:AbortSignal)=>{
      state.preparations++; signal.throwIfAborted();
      if(fail)throw new Error('not ready');
      ready=true;
    },
    supervisorKey:()=>{state.keyReads++;return ready?supervisor:null;},
  });
  expect((await post('read',refreshRead)).status).toBe(403);
  expect((await post('read',{...openRead,repository_id:'repo_cc00112233445566'})).status).toBe(403);
  expect(state.preparations).toBe(0);
  expect((await post('read',openRead)).status).toBe(503);
  expect(state.keyReads).toBe(0);
  expect(calls('grant_conversation')).toEqual([]);
  fail=false;
  expect((await post('read',openRead)).status).toBe(200);
  expect(calls('grant_conversation')).toHaveLength(1);
  expect(state.preparations).toBe(2);
  expect(state.keyReads).toBe(1);
  expect((await post('read',refreshRead)).status).toBe(200);
  expect(state.preparations).toBe(2);
  expect((await post('close')).status).toBe(200);
  expect((await post('read',refreshRead)).status).toBe(403);
  expect(state.preparations).toBe(2);
});
