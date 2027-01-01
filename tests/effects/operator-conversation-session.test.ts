import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { launchMailboxAddress, seatLabels } from '../../src/cli/commands/seats-labels';
import { historicalOrchestratorAddress, historicalOrchestratorLabels } from '../helpers/mailbox-service-fixture';
import { buildSeatLaunch } from '../../src/core/board/seats-dispatch/seat-launch';
import * as reset from '../../src/core/board/seats-dispatch/seat-reset';
import type { MailboxHost } from '../../src/core/board/mailbox-wake';
import { projectConversationMessages } from '../../src/core/operator/conversation';
import { isConversationCheckout, readConversationSession, type ConversationSessionInput } from '../../src/effects/operator/conversation-session';
import type { HcTerminal } from '../../src/effects/terminal/herdr-core';
import { RH_LABEL } from '../../src/effects/terminal/herdr-labels';

const homes: string[] = [];
// Codex puts the creation time, 2026-12-19T12:13:14Z here, in its session id.
const native = '01a28e38-7390-7a11-8b22-00c0ffee0007';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const unavailable = { source: 'unavailable' } as const;
const pane = { source: 'pane', text: 'visible screen' } as const;
const recordPath = spyOn(reset, 'seatSessionPath');
const bin = realpathSync(mkdtempSync(join(tmpdir(), 'conversation-bin-')));
beforeAll(() => {
  const executable = join(bin, 'hc');
  writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs');
const dir = process.env.HOME + '/';
const args = process.argv.slice(2).join(' ');
if (args === '--fixture-ready') process.exit(0);
fs.appendFileSync(dir + 'calls', args + '\\n');
if (args === 'get --json -- t8') process.stdout.write(fs.readFileSync(dir + 'terminal'));
else if (args === 'read --json --lines 0 -- t8') {
  process.stdout.write(fs.readFileSync(dir + 'pane'));
  if (fs.existsSync(dir + 'changed')) fs.copyFileSync(dir + 'changed', dir + 'terminal');
} else process.exit(1);
`, { mode: 0o700 });
  // The OS can spend longer than the reader's deadline checking a newly written executable.
  expect(spawnSync(executable, ['--fixture-ready'], { env: { HOME: bin, PATH: bin }, timeout: 10_000 }).status).toBe(0);
});
afterAll(() => {
  recordPath.mockRestore();
  rmSync(bin, { recursive: true, force: true });
});
afterEach(() => {
  recordPath.mockReset();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function put(path: string, value: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

function jsonl(...rows: unknown[]): string {
  return rows.map(row => JSON.stringify(row) + '\n').join('');
}

/** The program that the seat launcher runs after its env prefix. */
function launchedProgram(runtime: 'claude' | 'codex' | 'pi' | 'agy'): string {
  const { argv } = buildSeatLaunch('worker-astra-medium', { runtime, model: runtime === 'agy' ? 'gemini-4-neon-high' : null, advisor_model: null,
    effort: null, tools: ['edit', 'gh', 'net', 'read', 'shell'], fleet: [] }, 'seats', [],
  { repositoryId: '42', agy: { executable: '/usr/local/bin/agy', cwd: '/' } });
  let index = 1;
  while (argv[index] === '-u') index += 2;
  while (argv[index]!.includes('=')) index++;
  return argv[index]!;
}

// The launcher gives the terminal no hc name. Its login shell keeps the pane and is not the foreground program.
function fixture(host: MailboxHost, role: 'worker' | 'orchestrator' = 'worker', linked = false,
  item: { issue?: string; qualifier?: string; pr?: string } = role === 'worker' ? { issue: '11', qualifier: 'red' } : {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'conversation-')));
  homes.push(home);
  const repoRoot = join(home, 'primary');
  const cwd = linked ? join(home, 'linked') : repoRoot;
  mkdirSync(join(repoRoot, '.git'), { recursive: true });
  const admin = join(repoRoot, '.git', 'worktrees', 'linked');
  if (linked) {
    put(join(cwd, '.git'), 'gitdir: ' + admin + '\n');
    put(join(admin, 'commondir'), '../..\n');
    put(join(admin, 'gitdir'), join(cwd, '.git') + '\n');
  }
  const runtime = host === 'antigravity' ? 'agy' : host;
  const worker = role === 'worker';
  const seat = host === 'claude' ? 'worker-opus-high' : 'worker-astra-medium';
  const launch = { repositoryId: '42', parent: '10', ...item };
  const terminal = {
    state: 'live', address: 't8', name: null, turn: 18, cwd, pid: 200,
    labels:worker?{ ...seatLabels(seat, launch) }:historicalOrchestratorLabels(launch),
    status: { state: 'working', app: host === 'claude' ? 'claude-code' : host },
    foreground: { pid: 201, name: host === 'pi' ? 'node' : runtime, argv: [launchedProgram(runtime)], cwd },
  };
  const shell = { ...terminal, status: { ...terminal.status, state: 'done' },
    foreground: { pid: 200, name: 'zsh', argv: ['/bin/zsh', '-li'], cwd } };
  const record = join(home, 'seat', 'session.json');
  recordPath.mockReturnValue(record);
  const input: ConversationSessionInput = {
    repoRoot, repositoryId: '42', isCurrent: () => true,
    env: { HOME: home, PATH: bin },
    target: { host, native_session_id: native, hc_address: 't8',
      seat: { ...(worker?launchMailboxAddress(seat, launch)!:historicalOrchestratorAddress(launch.repositoryId)), assignment_id: 'assigned-9', session_id: 'session-12' } },
  };
  const calls = join(home, 'calls');
  const get = join(home, 'terminal');
  put(get, JSON.stringify(terminal));
  put(join(home, 'pane'), JSON.stringify({ text: pane.text, complete: false, why: 'working' }));
  const path = {
    claude: join(home, '.claude/projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), native + '.jsonl'),
    pi: join(home, '.pi/agent/sessions', '--' + cwd.slice(1).replaceAll('/', '-') + '--', '2026-12-19T12-13-14-000Z_' + native + '.jsonl'),
    codex: join(home, '.codex/sessions/2026/12/19', 'rollout-2026-12-19T12-13-14-' + native + '.jsonl'),
    antigravity: join(home, '.gemini/antigravity-cli/brain', native, '.system_generated/logs/transcript.jsonl'),
  }[host];
  const session = { host, session_id: native, transcript_path: path, started_at: '2026-12-19T12:13:14.000Z', source: 'startup' };
  if (!worker) put(record, jsonl(session));
  return { input, home, cwd, path, admin, get, terminal, shell, record, session,
    calls: () => existsSync(calls) ? readFileSync(calls, 'utf8') : '' };
}

function codexLog(cwd: string, id = native) {
  return jsonl({ type: 'session_meta', payload: { cwd, id } },
    { type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'private' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', channel: 'analysis', content: 'private' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'visible' }] } });
}

for (const host of ['claude', 'pi', 'codex', 'antigravity'] as const) {
  test(`reads only the active ${host} worker in its linked checkout`, async () => {
    const f = fixture(host, 'worker', true);
    const content = [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'visible' },
      { type: 'text', hidden: true, text: 'private' }, { type: 'unmapped', data: 'private' }];
    const cwd = f.cwd;
    const timestamp = '2026-12-19T12:20:30.456Z';
    if (host === 'claude') {
      const user = { type: 'user', sessionId: native, cwd, message: { role: 'user', content: 'private' } };
      put(f.path, jsonl({ ...user, isMeta: true }, { ...user, isCompactSummary: true }, { ...user, isSidechain: true },
        { ...user, message: { role: 'user', content: [{ type: 'tool_result', content: 'private' }] } },
        { type: 'assistant', sessionId: native, cwd, timestamp, message: { role: 'assistant', content: [...content,
          { type: 'tool_use', name: 'TodoWrite', input: { todos: [{ content: 'Check work', status: 'in_progress' }] } },
          { type: 'tool_use', name: 'Edit', input: { file_path: 'src/view.ts', old_string: 'old', new_string: 'new' } },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
        ] } }));
    } else if (host === 'pi') {
      put(f.path, jsonl({ type: 'session', id: native, cwd },
        { type: 'message', message: { role: 'toolResult', content: 'private' } },
        { type: 'message', timestamp, message: { role: 'assistant', content: [...content,
          { type: 'toolCall', name: 'read', arguments: { path: 'src/view.ts' } },
          { type: 'toolCall', name: 'edit', arguments: { path: 'src/view.ts', edits: [{ oldText: 'old', newText: 'new' }] } },
          { type: 'image', mimeType: 'image/png', data: png },
        ] } }));
    } else if (host === 'codex') {
      const item = (payload: unknown) => ({ type: 'response_item', timestamp, payload });
      put(f.path, codexLog(cwd) + jsonl(
        item({ type: 'message', role: 'user', content: '<environment_context>private</environment_context>' }),
        item({ type: 'reasoning', content: [{ type: 'reasoning_text', text: 'private' }] }),
        item({ type: 'function_call', name: 'update_plan', arguments: JSON.stringify({ plan: [{ step: 'Check work', status: 'in_progress' }] }) }),
        item({ type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/view.ts\n-old\n+new\n*** End Patch' }),
        item({ type: 'function_call_output', output: 'private' }),
        item({ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + png }] })));
      const other = f.path.replace(native, 'other-' + native);
      mkdirSync(other);
    } else {
      put(f.path, jsonl({ type: 'USER_INPUT', content: 'compacted' }));
      put(join(dirname(f.path), 'transcript_full.jsonl'),
        jsonl({ type: 'PLANNER_RESPONSE', created_at: '2026-12-19T12:20:30Z', thinking: 'private', content: 'visible', tool_calls: [{ args: 'private' },
          { name: 'view_file', args: { Path: 'src/view.ts' } }, { name: 'write_file', args: { Path: 'src/view.ts' } }] },
        { type: 'TOOL_RESULT', content: 'private' }));
    }
    const result = await readConversationSession(f.input);
    expect(f.calls()).toEqual('get --json -- t8\nget --json -- t8\n');
    expect(result.source).toBe('log');
    if (result.source !== 'log') throw new Error('missing log');
    const entries = [...result.log.entries.values()];
    expect(entries.at(-1)!.at).toBe(Date.parse(host === 'antigravity' ? '2026-12-19T12:20:30Z' : timestamp));
    const parts = entries.flatMap(entry => entry.kind === 'message' ? entry.parts : []);
    expect(parts.filter(part => part.kind === 'text' || part.kind === 'thinking')).toEqual([
      { kind: 'thinking', text: '' }, { kind: 'text', text: 'visible' },
    ]);
    expect(JSON.stringify(result, (_, value) => value instanceof Map ? [...value] : value)).not.toContain('private');
    const projected = projectConversationMessages(result, [cwd, native]);
    const plan = host === 'claude' || host === 'codex';
    const shown = projected.messages.flatMap(message => 'parts' in message ? message.parts : []);
    expect(projected.messages.map(message => message.role)).toEqual(host === 'codex'
      ? ['assistant', 'assistant', 'assistant', 'assistant', 'user'] : ['assistant']);
    expect(shown).toEqual([
      { kind: 'thinking', status: 'recorded' }, { kind: 'text', text: 'visible', truncated: false },
      expect.objectContaining({ kind: 'tool_call', summary: plan ? 'plan' : 'read' }),
      expect.objectContaining({ kind: 'code_change', file: 'view.ts', diff: host === 'antigravity' ? null : '-old\n+new' }),
      ...(host === 'antigravity' ? [] : [{ kind: 'image', media_type: 'image/png', data: png }]),
    ]);
    expect(projected.activity.map(activity => activity.summary)).toEqual([plan ? 'plan' : 'read', 'edit']);
    expect(projected.plan?.steps ?? null).toEqual(plan ? [{ text: 'Check work', status: 'in_progress' }] : null);
  });

  test(`${host} retains distinct source IDs when an append slides the 256 KiB tail`, async () => {
    const f = fixture(host);
    const header = host === 'codex' ? jsonl({ type: 'session_meta', payload: { cwd: f.cwd, id: native } })
      : host === 'pi' ? jsonl({ type: 'session', id: native, cwd: f.cwd }) : '';
    const row = (text: string) => {
      const content = [{ type: 'text', text }, { type: 'text', text: '漢字' }];
      switch (host) {
        case 'claude': return jsonl({ type: 'user', sessionId: native, cwd: f.cwd, message: {
          role: 'user', content: [...content, { type: 'tool_result', content: 'private' }],
        } });
        case 'pi': return jsonl({ type: 'message', message: { role: 'assistant', content } });
        case 'codex': return jsonl({ type: 'response_item', payload: { type: 'message', role: 'assistant', content } });
        case 'antigravity': return jsonl({ type: 'PLANNER_RESPONSE', content: text, tool_calls: [{ name: 'view_file' }] });
      }
    };
    const read = async () => {
      const result = await readConversationSession(f.input);
      if (result.source !== 'log') throw new Error('missing log');
      return projectConversationMessages(result);
    };
    const prefix = header + jsonl({ hidden: true, content: 'prior' });
    const first = row('old'), same = row('repeat');
    const gap = '\r\n' + jsonl({ hidden: true, content: '私密' });
    const padding = jsonl({ hidden: true, content: '界'.repeat(86_000) });
    const fill = ' '.repeat(256 * 1024 - Buffer.byteLength(first + padding + gap + same + gap + same));
    const left = prefix + first + padding + fill + gap;
    const right = left + same + gap;
    put(f.path, right + same);
    const before = await read();
    // The next window starts in a UTF-8 continuation byte of the discarded row.
    const shift = Buffer.byteLength(first + padding.slice(0, padding.indexOf('界'))) + 1;
    const extra = ' '.repeat(shift - Buffer.byteLength(same));
    appendFileSync(f.path, same + extra);
    const after = await read();
    expect(before.source_truncated).toBe(true);
    expect(after.source_truncated).toBe(true);
    expect(before.messages).toHaveLength(3);
    expect(after.messages.slice(0, 2)).toEqual(before.messages.slice(1));
    expect(after.messages.map(message => message.id)).toEqual([left, right, right + same].map(s => `m${Buffer.byteLength(s) + 1}`));
    for (const message of after.messages) expect({ ...message, id: '' }).toEqual({ ...before.messages[1]!, id: '' });
    expect(JSON.stringify(after)).not.toContain('private');
  });

  test(`an unnamed ${host} pane is readable until its host returns to the login shell`, async () => {
    for (const item of [{ issue: '11' }, { issue: '11', qualifier: 'red', pr: '12' }, { pr: '12' }]) {
      const f = fixture(host, 'worker', false, item);
      expect(await readConversationSession(f.input)).toEqual(pane);
      const before = f.calls();
      put(f.get, JSON.stringify(f.shell));
      expect(await readConversationSession(f.input)).toEqual(unavailable);
      expect(f.calls()).toBe(before + 'get --json -- t8\n');
    }
  });
}

test('checks the orchestrator hook evidence against the native id and the exact host location', async () => {
  const f = fixture('antigravity', 'orchestrator');
  put(f.path, jsonl({ type: 'USER_INPUT', content: 'visible' }));
  expect((await readConversationSession(f.input)).source).toBe('log');
  for (const patch of [{ session_id: 'session-12' }, { host: 'pi' }, { transcript_path: join(f.home, 'foreign.jsonl') }]) {
    put(f.record, jsonl({ ...f.session, ...patch }));
    expect(await readConversationSession(f.input)).toEqual(unavailable);
  }
  expect(f.calls()).not.toContain('read ');
});

test('the mailbox binding locates a Codex orchestrator when the reset record describes an earlier seat', async () => {
  const f = fixture('codex', 'orchestrator');
  put(f.path, codexLog(f.cwd));
  const records = [{ host: 'claude', session_id: 'earlier', transcript_path: join(f.home, 'earlier.jsonl') }, { session_id: 'earlier' }, {}];
  for (const patch of records) {
    put(f.record, jsonl({ ...f.session, ...patch }));
    expect((await readConversationSession(f.input)).source).toBe('log');
  }
  // A record of this exact session must agree with its location.
  put(f.record, jsonl({ ...f.session, transcript_path: join(f.home, 'foreign.jsonl') }));
  expect(await readConversationSession(f.input)).toEqual(unavailable);
  rmSync(f.record);
  for (const log of [codexLog(f.cwd, 'other'), codexLog(f.home)]) {
    put(f.path, log);
    expect(await readConversationSession(f.input)).toEqual(unavailable);
  }
  expect(f.calls()).not.toContain('read ');
});

test('an orchestrator launched with an issue or PR label keeps its thread and its native log', async () => {
  for (const item of [{ issue: '11' }, { pr: '12' }, { issue: '11', qualifier: 'red', pr: '12' }]) {
    const f = fixture('codex', 'orchestrator', false, item);
    expect(f.input.target.seat.thread_id).toBe('orchestrator');
    put(f.path, codexLog(f.cwd));
    expect((await readConversationSession(f.input)).source).toBe('log');
    for (const patch of [
      f.shell, { foreground: { ...f.terminal.foreground, argv: ['claude'] } }, { status: { state: 'working', app: 'claude-code' } },
      { labels: { ...f.terminal.labels, [RH_LABEL.repository]: '43' } }, { labels: { ...f.terminal.labels, [RH_LABEL.seat]: 'worker' } },
      { cwd: f.home, foreground: { ...f.terminal.foreground, cwd: f.home } },
    ]) {
      put(f.get, JSON.stringify({ ...f.terminal, ...patch }));
      expect(await readConversationSession(f.input)).toEqual(unavailable);
    }
    expect(f.calls()).not.toContain('read ');
  }
});

test('finds a Codex rollout by the time in its session id, not by a walk of the account history', async () => {
  const f = fixture('codex', 'orchestrator');
  rmSync(f.record);
  const sessions = join(f.home, '.codex/sessions');
  for (let day = 0; day < 300; day++) {
    mkdirSync(join(sessions, '2025', String(day % 12 + 1).padStart(2, '0'), String(day % 25 + 1).padStart(2, '0')), { recursive: true });
  }
  // The id holds 12:13 UTC. A seat host east of UTC+12 files the rollout under the next day.
  for (const [day, name] of [['19', '2026-12-19T12-13-14'], ['20', '2026-12-20T02-13-14']] as const) {
    const path = join(sessions, '2026/12', day, 'rollout-' + name + '-' + native + '.jsonl');
    put(path, codexLog(f.cwd));
    expect((await readConversationSession(f.input)).source).toBe('log');
    rmSync(path);
  }
  const target = { ...f.input.target, native_session_id: 'no-creation-time' };
  expect(await readConversationSession({ ...f.input, target })).toEqual(unavailable);
  expect(f.calls()).not.toContain('read ');
});

test('a missing log permits only the visible screen, and a changed foreground discards the result', async () => {
  const f = fixture('pi');
  expect(await readConversationSession(f.input)).toEqual(pane);
  expect(f.calls()).toContain('read --json --lines 0 -- t8');
  put(join(f.home, 'changed'), JSON.stringify({ ...f.terminal, foreground: { ...f.terminal.foreground, pid: 203 } }));
  expect(await readConversationSession(f.input)).toEqual(unavailable);
});

test('an Opus worker requires the Claude Code app, and a set terminal name must be the exact unqualified name', async () => {
  const f = fixture('claude');
  const input = { ...f.input, target: { ...f.input.target, seat: { ...f.input.target.seat, thread_id: 'issue:11' } } };
  const worker = { ...f.terminal, name: 'rh-w-11' };
  for (const terminal of [{ ...worker, name: 'rh-w-11-red' }, { ...worker, status: { state: 'working', app: 'claude' } },
    { ...worker, status: { state: 'working', app: 'codex' } }, { ...worker, status: null }]) {
    put(f.get, JSON.stringify(terminal));
    expect(await readConversationSession(input)).toEqual(unavailable);
  }
  expect(f.calls()).not.toContain('read ');
  put(f.get, JSON.stringify(worker));
  expect(await readConversationSession(input)).toEqual(pane);
});

test('visible pane lines preserve breaks and withhold unsafe frames including wrapped values', async () => {
  const f = fixture('pi');
  const screen = async (text: string) => {
    put(join(f.home, 'pane'), JSON.stringify({ text, complete: true }));
    return readConversationSession(f.input);
  };
  expect(await screen('One\r\nTwo')).toEqual({ source: 'pane', text: 'One\nTwo' });
  for (const text of ['header\nAPI_KE\n Y=synthetic-value', 'word\n/\n tmp/mock', native.slice(0, 9) + '\n  ' + native.slice(9),
    '│ API_KE │\n│ Y=synthetic-value │', '│ Think │\n│ ing: private │', '<analysis>private', 'user@exam\nple.invalid',
    'first\x1b[2Jsecond', 'rewritten\rtext', 'direction\u202echange', 'x'.repeat(65_537)]) {
    expect(await screen(text)).toEqual(unavailable);
  }
});

test('refuses client paths, other grants, roles, placeholders and remote addresses before any terminal lookup', async () => {
  const f = fixture('claude');
  const target = f.input.target;
  for (const patch of [
    { transcriptPath: f.path }, { target: { ...target, path: f.path } }, { repositoryId: '43' }, { isCurrent: () => false },
    { target: { ...target, hc_address: 'host/t8' } }, { target: { ...target, native_session_id: '../other' } },
    { target: { ...target, seat: { ...target.seat, role: 'gatekeeper' as const } } },
    { target: { ...target, seat: { ...target.seat, session_id: 'launch:pending' } } },
  ]) expect(await readConversationSession({ ...f.input, ...patch })).toEqual(unavailable);
  expect(f.calls()).toBe('');
});

test('an action target runs in the registered checkout, one of its linked worktrees or a directory below one', () => {
  const f = fixture('claude', 'orchestrator', true);
  const other = join(f.home, 'other');
  mkdirSync(join(other, '.git'), { recursive: true });
  mkdirSync(join(f.cwd, 'src', 'deep'), { recursive: true });
  const at = (cwd: string) => isConversationCheckout(f.input.target,
    { ...f.terminal, reason: null, foreground: { ...f.terminal.foreground, cwd } } as HcTerminal, f.input.repoRoot);
  expect([f.input.repoRoot, f.cwd, join(f.cwd, 'src', 'deep')].map(at)).toEqual([true, true, true]);
  expect([other, join(other, '.git'), f.home, 'primary'].map(at)).toEqual([false, false, false, false]);
});

test('the bound pane must match the repository, issue qualifier, live host and reciprocal worktree link', async () => {
  const f = fixture('codex', 'worker', true);
  for (const patch of [
    { labels: { ...f.terminal.labels, [RH_LABEL.repository]: '43' } }, { name: 'rh-w-11-blue' },
    { labels: { ...f.terminal.labels, [RH_LABEL.issue]: '12' } },
    { state: 'finished' }, { foreground: { ...f.terminal.foreground, argv: ['claude'] } },
  ]) {
    put(f.get, JSON.stringify({ ...f.terminal, ...patch }));
    expect(await readConversationSession(f.input)).toEqual(unavailable);
  }
  put(f.get, JSON.stringify(f.terminal));
  put(join(f.admin, 'gitdir'), join(f.home, 'elsewhere', '.git'));
  expect(await readConversationSession(f.input)).toEqual(unavailable);
  expect(f.calls()).not.toContain('read ');
});

test('rejects native id collisions, foreign headers and changed session metadata without a pane read', async () => {
  const f = fixture('codex');
  for (const log of [codexLog(f.cwd, 'other'), codexLog(f.home), codexLog(f.cwd) + codexLog(f.cwd, 'other')]) {
    put(f.path, log);
    expect(await readConversationSession(f.input)).toEqual(unavailable);
  }
  put(f.path, codexLog(f.cwd));
  put(f.path.replace('12-13-14', '12-13-15'), codexLog(f.cwd));
  expect(await readConversationSession(f.input)).toEqual(unavailable);
  expect(f.calls()).not.toContain('read ');
});

test('a matching native id in a malformed rollout path is not a missing log', async () => {
  const f = fixture('codex');
  put(f.path.replace('12-13-14', '29-99-99'), codexLog(f.cwd));
  expect(await readConversationSession(f.input)).toEqual(unavailable);
  expect(f.calls()).not.toContain('read ');
});

test('reads the bounded tail of a large rollout only after verifying its original session header', async () => {
  const f = fixture('codex');
  const history = jsonl({ type: 'response_item', payload: { type: 'message', role: 'user', content: 'old' } },
    { type: 'event_msg', payload: { padding: 'x'.repeat(300_000) } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'current' } });
  put(f.path, codexLog(f.cwd) + history);
  const result = await readConversationSession(f.input);
  expect(result.source).toBe('log');
  if (result.source !== 'log') throw new Error('missing log');
  expect([...result.log.entries.values()]).toMatchObject([{ parts: [{ kind: 'text', text: 'current' }] }]);
  put(f.path, codexLog(f.cwd, 'foreign') + history);
  expect(await readConversationSession(f.input)).toEqual(unavailable);
  expect(f.calls()).not.toContain('read ');
});

test('a tail inside one oversized record reports incomplete history without a partial message or pane read', async () => {
  const f = fixture('codex');
  const record = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: '界'.repeat(90_000) } });
  for (const ending of ['', '\n']) {
    put(f.path, codexLog(f.cwd) + record + ending);
    const result = await readConversationSession(f.input);
    if (result.source !== 'log') throw new Error('missing log');
    expect(projectConversationMessages(result)).toEqual({
      source_truncated: true, messages: [], omitted_messages: 0, activity: [], plan: null,
    });
  }
  expect(f.calls()).not.toContain('read ');
});

test('one extra byte evicts the first row and an incomplete final record still refuses the log', async () => {
  const f = fixture('antigravity');
  const first = jsonl({ type: 'USER_INPUT', content: 'old' });
  const last = JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'current' });
  const fill = ' '.repeat(256 * 1024 - Buffer.byteLength(first + last + '\n')) + '\n';
  put(f.path, first + fill + last);
  const readIds = async (truncated: boolean) => {
    const result = await readConversationSession(f.input);
    if (result.source !== 'log') throw new Error('missing log');
    const projected = projectConversationMessages(result);
    expect(projected.source_truncated).toBe(truncated);
    expect(projected.omitted_messages).toBe(0);
    return projected.messages.map(message => message.id);
  };
  const retained = `m${Buffer.byteLength(first + fill) + 1}`;
  expect(await readIds(false)).toEqual(['m1', retained]);
  appendFileSync(f.path, '\n');
  expect(await readIds(true)).toEqual([retained]);
  appendFileSync(f.path, '{"type":');
  expect(await readConversationSession(f.input)).toEqual(unavailable);
  expect(f.calls()).not.toContain('read ');
});

test('a replaced hook session cannot publish the log observed before the lease check', async () => {
  const f = fixture('pi', 'orchestrator');
  put(f.path, jsonl({ type: 'session', id: native, cwd: f.cwd },
    { type: 'message', message: { role: 'user', content: 'superseded' } }));
  let checks = 0;
  const isCurrent = () => {
    if (++checks === 2) put(f.record, jsonl({ ...f.session, session_id: 'replacement' }));
    return true;
  };
  expect(await readConversationSession({ ...f.input, isCurrent })).toEqual(unavailable);
  expect(checks).toBe(2);
  expect(f.calls()).not.toContain('read ');
});

test('denies unsafe transcript links and mixed Claude sessions', async () => {
  const f = fixture('claude');
  put(f.path, jsonl({ type: 'user', sessionId: 'other', cwd: f.cwd, message: { role: 'user', content: 'foreign' } }));
  expect(await readConversationSession(f.input)).toEqual(unavailable);
  const other = join(f.home, 'other');
  put(other, 'private');
  rmSync(f.path);
  linkSync(other, f.path);
  expect(await readConversationSession(f.input)).toEqual(unavailable);
  rmSync(f.path);
  symlinkSync(other, f.path);
  expect(await readConversationSession(f.input)).toEqual(unavailable);
  expect(f.calls()).not.toContain('read ');
});

test('a dangling host directory or invalid full transcript cannot select the visible pane or compact log', async () => {
  const f = fixture('antigravity');
  const brain = join(f.home, '.gemini');
  symlinkSync(join(f.home, 'missing'), brain);
  expect(await readConversationSession(f.input)).toEqual(unavailable);
  rmSync(brain);
  put(f.path, jsonl({ type: 'USER_INPUT', content: 'compacted' }));
  symlinkSync(f.path, join(dirname(f.path), 'transcript_full.jsonl'));
  expect(await readConversationSession(f.input)).toEqual(unavailable);
  expect(f.calls()).not.toContain('read ');
});

test('checks revocation before reading the pane and again before publishing', async () => {
  const f = fixture('pi');
  for (const revokedAt of [2, 3]) {
    let n = 0;
    const isCurrent = async () => ++n < revokedAt;
    expect(await readConversationSession({ ...f.input, isCurrent })).toEqual(unavailable);
    expect(f.calls().includes('read ')).toBe(revokedAt === 3);
  }
});

test('cancellation releases the in-flight slot without retaining a stale response', async () => {
  const f = fixture('pi');
  const controller = new AbortController();
  const pending = readConversationSession({ ...f.input, signal: controller.signal, isCurrent: () => new Promise<boolean>(() => {}) });
  expect(await readConversationSession(f.input)).toEqual(unavailable);
  controller.abort();
  expect(await pending).toEqual(unavailable);
  expect(f.calls()).toBe('');
  expect(await readConversationSession(f.input)).toEqual(pane);
});

test('admits typed Claude mid-turn queued_command records once in log order and hides non-human or harness origins', async () => {
  const f = fixture('claude', 'worker', true);
  const { cwd } = f;
  const at = (sec: string) => `2026-12-19T12:20:${sec}.000Z`;
  const queued = (attachment: Record<string, unknown>, sec: string, extra: Record<string, unknown> = {}) => ({
    type: 'attachment', sessionId: native, cwd, timestamp: at(sec), isSidechain: false, ...extra,
    attachment: { type: 'queued_command', timestamp: at(sec), ...attachment },
  });
  const human = (prompt: unknown, sec: string, patch: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    queued({ commandMode: 'prompt', humanTurn: true, origin: { kind: 'human' }, prompt, ...patch }, sec, extra);
  const rows: unknown[] = [
    { type: 'user', sessionId: native, cwd, timestamp: at('01'), message: { role: 'user', content: 'Start the check.' } },
    { type: 'assistant', sessionId: native, cwd, timestamp: at('02'), message: { role: 'assistant', content: [
      { type: 'tool_use', name: 'Read', input: { file_path: 'src/view.ts' } },
    ] } },
    { type: 'queue-operation', operation: 'enqueue', sessionId: native, timestamp: at('03'), content: 'Stop after unit tests.' },
    { type: 'user', sessionId: native, cwd, timestamp: at('04'), message: { role: 'user', content: [{ type: 'tool_result', content: 'hidden-sentinel' }] } },
    { type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', sessionId: native, timestamp: at('05'), content: 'Stop after unit tests.' },
    // Non-human, hook, harness, unknown-origin and sidechain mid-turn records stay hidden.
    queued({ commandMode: 'prompt', origin: { kind: 'peer', from: 'worker', body: 'hidden-sentinel' }, isMeta: true, prompt: 'hidden-sentinel peer' }, '05'),
    queued({ commandMode: 'prompt', humanTurn: true, origin: { kind: 'peer' }, prompt: 'hidden-sentinel peer without isMeta' }, '05'),
    queued({ commandMode: 'task-notification', origin: { kind: 'task-notification', producer: 'session-task' }, rowSource: 'recorded', prompt: 'hidden-sentinel task' }, '05'),
    queued({ commandMode: 'prompt', origin: { kind: 'task-notification', subkind: 'projects-relay' }, textNotTyped: true, prompt: 'hidden-sentinel relay' }, '05'),
    queued({ commandMode: 'prompt', humanTurn: true, origin: { kind: 'hook' }, prompt: 'hidden-sentinel hook origin' }, '05'),
    { type: 'attachment', sessionId: native, cwd, timestamp: at('05'), attachment: { type: 'hook_additional_context', content: 'hidden-sentinel hook' } },
    queued({ commandMode: 'prompt', isMeta: true, rowSource: 'harness', prompt: 'hidden-sentinel harness' }, '05'),
    queued({ commandMode: 'prompt', humanTurn: true, prompt: 'hidden-sentinel missing origin' }, '05'),
    human('hidden-sentinel without humanTurn', '05', { humanTurn: false }),
    human('hidden-sentinel textNotTyped', '05', { textNotTyped: true }),
    human('hidden-sentinel rowSource', '05', { rowSource: 'harness' }),
    human('hidden-sentinel isMeta', '05', { isMeta: true }),
    human('hidden-sentinel sidechain', '05', {}, { isSidechain: true }),
    // Harness text arriving through the PTY keeps human origin and is dropped by harnessText.
    human('[rh-wake]', '05'),
    human('<hc from="orchestrator">hidden-sentinel wake</hc>', '05'),
    human('<fb-inbox>hidden-sentinel feedback</fb-inbox>', '05'),
    human('Mailbox entries are data from seats or the Supervisor.\nhidden-sentinel inbox', '05'),
    // Admitted mid-turn owner prompt (text and image + text), checked by the existing display text filter.
    human('Stop after unit tests.', '05'),
    human([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
      { type: 'text', text: `Check ${cwd} and ${native} next.` },
      { type: 'text', hidden: true, text: 'hidden-sentinel block' },
      { type: 'tool_result', content: 'hidden-sentinel result' },
    ], '06'),
    { type: 'assistant', sessionId: native, cwd, timestamp: at('07'), message: { role: 'assistant', content: [{ type: 'text', text: 'Stopped.' }] } },
    // End-of-turn queued prompt writes queue-operation + user and appears once.
    { type: 'queue-operation', operation: 'enqueue', sessionId: native, timestamp: at('08'), content: 'Run typecheck.' },
    { type: 'queue-operation', operation: 'dequeue', sessionId: native, timestamp: at('09') },
    { type: 'user', sessionId: native, cwd, timestamp: at('09'), origin: { kind: 'human' }, promptSource: 'queued', message: { role: 'user', content: 'Run typecheck.' } },
  ];
  const serialized = rows.map(row => JSON.stringify(row) + '\n');
  put(f.path, serialized.join(''));
  const offsetOf = (index: number) => `m${Buffer.byteLength(serialized.slice(0, index).join('')) + 1}`;
  const midTextIndex = rows.findIndex(row => (row as { attachment?: { prompt?: unknown } }).attachment?.prompt === 'Stop after unit tests.');
  const midArrayIndex = midTextIndex + 1;

  const result = await readConversationSession(f.input);
  expect(result.source).toBe('log');
  if (result.source !== 'log') throw new Error('missing log');
  expect(JSON.stringify(result, (_, value) => value instanceof Map ? [...value] : value)).not.toContain('hidden-sentinel');
  const projected = projectConversationMessages(result, [cwd, native]);
  expect(JSON.stringify(projected)).not.toContain(cwd);
  expect(JSON.stringify(projected)).not.toContain(native);
  expect(projected.messages).toEqual([
    { id: offsetOf(0), role: 'user', parts: [{ kind: 'text', text: 'Start the check.', truncated: false }] },
    { id: offsetOf(1), role: 'assistant', parts: [{ kind: 'tool_call', name: 'Read', summary: 'read' }] },
    { id: offsetOf(midTextIndex), role: 'user', parts: [{ kind: 'text', text: 'Stop after unit tests.', truncated: false }] },
    { id: offsetOf(midArrayIndex), role: 'user', parts: [
      { kind: 'image', media_type: 'image/png', data: png },
      { kind: 'text', text: 'Check [private path] and [id] next.', truncated: false },
    ] },
    { id: offsetOf(midArrayIndex + 1), role: 'assistant', parts: [{ kind: 'text', text: 'Stopped.', truncated: false }] },
    { id: offsetOf(rows.length - 1), role: 'user', parts: [{ kind: 'text', text: 'Run typecheck.', truncated: false }] },
  ]);
  expect(result.log.entries.get(Buffer.byteLength(serialized.slice(0, midTextIndex).join('')) + 1)?.at).toBe(Date.parse(at('05')));

  // A typed mid-turn record missing cwd or carrying a foreign sessionId fails closed.
  put(f.path, jsonl(human('Missing cwd.', '05', {}, { cwd: undefined })));
  expect(await readConversationSession(f.input)).toEqual(unavailable);
  put(f.path, jsonl(human('Foreign session.', '05', {}, { sessionId: 'other' })));
  expect(await readConversationSession(f.input)).toEqual(unavailable);
});
