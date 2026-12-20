import { afterEach, expect, test } from 'bun:test';
import { linkSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { SEAT_ENV, SEAT_MODEL_ENV, SEAT_REPOSITORY_ENV } from '../../src/core/board/seats-dispatch/seat-reset';
import type { ReviewRuntimeId } from '../../src/core/review/review-runtimes';
import type { SeatSessionRecord } from '../../src/effects/board/seats-dispatch/seat-reset-store';
import { readCosignInitiator, type CosignInitiatorInput } from '../../src/effects/review/cosign-initiator';
import type { HcTerminal } from '../../src/effects/terminal/herdr-core';
import { RH_LABEL } from '../../src/effects/terminal/herdr-labels';
import { tmpWorkspace } from '../helpers/repo-fixture';

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

const id = '019b3804-1a01-7830-b520-7db00cf1fe3d';
const timestamp = '2026-01-01T00:00:00.000Z';
const caller = { repository_id: '42', role: 'orchestrator', thread_id: 'orchestrator' };
const model = 'claude-opus-4-6';
const privateText = 'private prompt and tool arguments';

function fixture(host: ReviewRuntimeId = 'claude') {
  const home = tmpWorkspace('cosign-initiator');
  homes.push(home);
  const cwd = join(home, 'repo');
  mkdirSync(cwd);
  const paths = {
    claude: join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), id + '.jsonl'),
    pi: join(home, '.pi/agent/sessions', '--' + cwd.slice(1).replace(/[/\\:]/g, '-') + '--', '2026-01-01T00-00-00-000Z_' + id + '.jsonl'),
    codex: join(home, '.codex/sessions/2026/01/01', 'rollout-2026-01-01T00-00-00-' + id + '.jsonl'),
  };
  const path = paths[host];
  mkdirSync(dirname(path), { recursive: true });
  const input: CosignInitiatorInput = {
    repository_id: '42', env: { HOME: home, HC_TERMINAL_ID: 't5', ...(host === 'codex' ? { CODEX_THREAD_ID: id }
      : { [SEAT_ENV]: 'orchestrator', [SEAT_REPOSITORY_ENV]: '42', [SEAT_MODEL_ENV]: 'gpt-6' }) },
    callerAssignment: () => ({ ok: true, result: caller }),
  };
  const terminal: HcTerminal = {
    address: 't5', state: 'live', status: { state: 'working', app: host === 'claude' ? 'claude-code' : host },
    status_ms: Date.parse(timestamp), turn: 3,
    cwd, labels: { [RH_LABEL.repository]: '42', [RH_LABEL.seat]: 'orchestrator' }, name: null, pid: 1, reason: null,
    foreground: { pid: 2, name: host, argv: [join(home, 'bin', host), '--model', 'deepseek-v4'], cwd },
  };
  const session: SeatSessionRecord = { host, sessionId: id, source: 'startup', startedAt: timestamp,
    transcriptPath: path, model: 'gpt-6', effort: null };
  const ports = { osAccountHome: () => home, hcGet: () => terminal, readSeatSession: () => session };
  const write = (...rows: unknown[]) => writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const read = () => readCosignInitiator(input, ports);
  const user = { type: 'user', sessionId: id, cwd, timestamp, message: { role: 'user', content: privateText } };
  const call = { type: 'assistant', sessionId: id, cwd, timestamp, message: { role: 'assistant', model, stop_reason: 'tool_use',
    content: [{ type: 'tool_use', name: 'Bash', input: { command: privateText } }] } };
  return { home, cwd, path, input, terminal, session, ports, read, write, user, call };
}

test('only the active Claude turn supplies the actor, regardless of the launch model, prompt or prior turn', () => {
  const { user, call, write, read } = fixture();
  write(user, { ...call, message: { role: 'assistant', model: 'gpt-6', content: 'I use gpt-6', stop_reason: 'end_turn' } }, user, call);
  expect(read()).toEqual({ session_id: id, harness: 'claude', actual_model: model });
  for (const bad of [
    { ...call, sessionId: undefined }, { ...call, sessionId: 'another' }, { ...call, cwd: '/' }, { ...call, isSidechain: true },
    { ...call, timestamp: '2025-12-31T23:59:59Z' }, { ...call, message: { ...call.message, stop_reason: 'end_turn' } },
    ...['', 'unknown', '<synthetic>', 'gpt-6/private', 'gpt-6\n' + privateText, 'group/deepseek-v4\u2028.1-flash',
      'group\u2029/deepseek-v4.1-flash'].map(model => ({ ...call, message: { ...call.message, model } })),
  ]) {
    write(user, bad);
    expect(read).toThrow();
  }
  for (const next of [user, { ...call, message: { ...call.message, model: 'claude-sonnet-4' } },
    { type: 'system', subtype: 'turn_duration' }, { type: 'session_end' }, { type: 'system', sessionId: 'other' }]) {
    write(user, call, next);
    expect(read).toThrow();
  }
});

test('Pi needs exactly one matching native session header and a current assistant tool call', () => {
  const { cwd, write, read } = fixture('pi');
  const header = { type: 'session', id, version: 3, cwd, timestamp };
  const user = { type: 'message', timestamp, message: { role: 'user', content: privateText } };
  const call = { type: 'message', timestamp, message: { role: 'assistant', model: 'deepseek-v4', stopReason: 'toolUse',
    content: [{ type: 'toolCall', name: 'bash', arguments: {} }] } };
  write(header, user, call);
  expect(read()).toEqual({ session_id: id, harness: 'pi', actual_model: 'deepseek-v4' });
  const routed = 'group/deepseek-v4.1-flash';
  write(header, user, { ...call, message: { ...call.message, model: routed } });
  expect(read()).toEqual({ session_id: id, harness: 'pi', actual_model: routed });
  for (const headers of [[], [header, header], [{ ...header, id: 'other' }], [{ ...header, cwd: '/' }]]) {
    write(...headers, user, call);
    expect(read).toThrow();
  }
});

test('Codex refuses foreign rollouts, mixed evidence and a stale turn after completion, abort or a new start', () => {
  const { path, cwd, input, ports, terminal, session, write, read } = fixture('codex');
  const meta = { type: 'session_meta', payload: { id, cwd, source: 'cli' } };
  const event = (type: string, turn_id = 'current') => ({ type: 'event_msg', timestamp, payload: { type, turn_id } });
  const turn = [event('task_started'), { type: 'turn_context', timestamp, payload: { turn_id: 'current', model: 'gpt-6' } },
    { type: 'response_item', timestamp, payload: { type: 'message', role: 'user', content: [] } },
    { type: 'response_item', timestamp, payload: { type: 'function_call', name: 'exec_command', arguments: privateText } }];
  write(meta, event('task_started', 'prior'), { type: 'turn_context', payload: { turn_id: 'prior', model: 'gpt-5' } },
    event('task_complete', 'prior'), ...turn);
  expect(read()).toEqual({ session_id: id, harness: 'codex', actual_model: 'gpt-6' });
  const labels = { [SEAT_ENV]: 'orchestrator', [SEAT_REPOSITORY_ENV]: '42', [SEAT_MODEL_ENV]: model };
  const withEnv = (env: NodeJS.ProcessEnv) => readCosignInitiator({ ...input, env: { ...input.env, ...env } }, ports);
  expect(withEnv(labels)).toEqual({ session_id: id, harness: 'codex', actual_model: 'gpt-6' });
  for (const env of [{ [SEAT_ENV]: 'worker' }, { [SEAT_REPOSITORY_ENV]: '43' },
    { ...labels, CODEX_THREAD_ID: undefined }, { CODEX_THREAD_ID: 'other' }]) {
    expect(() => withEnv(env)).toThrow();
  }
  for (const response of [{ ok: false, error: 'mail_caller_unbound' },
    ...[{ role: 'worker' }, { repository_id: '43' }, { thread_id: 'issue:1' }].map(change =>
      ({ ok: true, result: { ...caller, ...change } } as const))] as const) {
    expect(() => readCosignInitiator({ ...input, callerAssignment: () => response }, ports)).toThrow();
  }
  for (const change of [{ labels: {} }, { labels: { ...terminal.labels, [RH_LABEL.seat]: 'worker' } },
    { labels: { ...terminal.labels, [RH_LABEL.repository]: '43' } }, { status_ms: Date.parse(timestamp) + 1 }]) {
    expect(() => readCosignInitiator(input, { ...ports, hcGet: () => ({ ...terminal, ...change }) })).toThrow();
  }
  for (const record of [null, { ...session, sessionId: 'other' }, { ...session, startedAt: '2026-01-01T00:00:00.001Z' },
    { ...session, transcriptPath: join(cwd, basename(path)) }]) {
    expect(() => readCosignInitiator(input, { ...ports, readSeatSession: () => record })).toThrow();
  }
  write(meta, turn[0], ...turn.slice(2));
  expect(() => withEnv(labels)).toThrow();
  for (const change of [{ id: undefined }, { cwd: '/' }, { source: { subagent: 'review' } }]) {
    write({ ...meta, payload: { ...meta.payload, ...change } }, ...turn);
    expect(read).toThrow();
  }
  for (const next of [event('task_complete'), event('turn_aborted'), event('task_started', 'next'),
    { type: 'response_item', timestamp, payload: { type: 'unrecognized' } },
    { type: 'token_usage_record', payload: { turn_id: 'current', model: 'gpt-5' } }]) {
    write(meta, ...turn, next);
    expect(read).toThrow();
  }
  write(meta, ...turn);
  writeFileSync(path.replace('T00-00-00', 'T00-00-01'), '');
  expect(read).toThrow();
});

test('requires the same explicit orchestrator, repository, local working terminal, assignment and session host', () => {
  const { input, ports, terminal, session, write, user, call } = fixture();
  write(user, call);
  for (const env of [{ [SEAT_ENV]: 'advisor' }, { [SEAT_REPOSITORY_ENV]: '43' }, { HC_TERMINAL_ID: 'remote/t5' },
    { [SEAT_ENV]: undefined }, { [SEAT_REPOSITORY_ENV]: undefined }]) {
    expect(() => readCosignInitiator({ ...input, env: { ...input.env, ...env } }, ports)).toThrow();
  }
  for (const result of [null, { ...caller, role: 'worker' }, { ...caller, thread_id: 'issue:1' }, { ...caller, repository_id: '43' }]) {
    expect(() => readCosignInitiator({ ...input, callerAssignment: () => ({ ok: true, result }) }, ports)).toThrow();
  }
  for (const change of [{ address: 't6' }, { state: 'finished' }, { status: { state: 'idle', app: 'claude-code' } },
    { status: { state: 'working', app: 'claude' } },
    { status: { state: 'working', app: 'pi' } }, { foreground: null }, { labels: { ...terminal.labels, [RH_LABEL.seat]: 'worker' } },
    { foreground: { ...terminal.foreground!, name: 'codex' } }, { status_ms: null }, { status_ms: Date.parse(timestamp) + 1 },
    { labels: { ...terminal.labels, [RH_LABEL.repository]: '43' } }] as const) {
    expect(() => readCosignInitiator(input, { ...ports, hcGet: () => ({ ...terminal, ...change }) })).toThrow();
  }
  for (const record of [null, { ...session, sessionId: null }, { ...session, host: 'antigravity' as const }]) {
    expect(() => readCosignInitiator(input, { ...ports, readSeatSession: () => record })).toThrow();
  }
  expect(() => readCosignInitiator({ ...input, callerAssignment: () => ({ ok: false, error: 'unbound' }) }, ports)).toThrow();
  const error = new Error(privateText + ' ' + session.transcriptPath);
  let failure: unknown;
  try { readCosignInitiator({ ...input, callerAssignment: () => { throw error; } }, ports); } catch (e) { failure = e; }
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).not.toContain(privateText);
  expect(String(failure)).not.toContain(session.transcriptPath);
});

test('refuses a redirected or linked transcript even when the contents match', () => {
  const { home, path, user, call, write, read, input, ports, session } = fixture();
  write(user, call);
  const outside = join(home, basename(path));
  renameSync(path, outside);
  expect(() => readCosignInitiator(input, { ...ports, readSeatSession: () => ({ ...session, transcriptPath: outside }) })).toThrow();
  symlinkSync(outside, path);
  expect(read).toThrow();
  rmSync(path);
  linkSync(outside, path);
  expect(read).toThrow();
});
