import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { linkSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSessionLog, type SessionLogMessage, type SessionLogPart } from '../src/core/review/session-log';
import { readRecordedSeatSessionEvidence, readSeatSessionEvidence, type EvidenceHost } from '../src/effects/review/seat-session-evidence';
import * as accountHome from '../src/effects/runtime/os-account-home';
import type { HcTerminal } from '../src/effects/terminal/herdr-core';
import { RH_LABEL } from '../src/effects/terminal/herdr-labels';
import { tmpWorkspace } from './helpers/repo-fixture';

const jsonl = (values: readonly unknown[]) => values.map(value => typeof value === 'string' ? value : JSON.stringify(value)).join('\n') + '\n';

function messages(parts: readonly SessionLogPart[]) {
  return parts.map(part => part.kind === 'text' ? { kind: 'text', text: part.text }
    : part.kind === 'thinking' ? { kind: 'thinking', text: part.text }
    : part.kind === 'tool_call' ? { kind: 'tool_call', callId: part.callId, name: part.name, input: part.input }
    : part.kind === 'image' ? { kind: 'image', mediaType: part.mediaType, data: part.data, url: part.url }
    : part.kind === 'code_change' ? {
      kind: 'code_change', callId: part.callId, tool: part.tool, path: part.path,
      before: part.before, after: part.after, patch: part.patch,
    }
    : { kind: 'unknown', hostKind: part.hostKind });
}

function entriesOf(log: ReturnType<typeof parseSessionLog>) {
  return log.entries.map((entry: SessionLogMessage | Exclude<typeof log.entries[number], SessionLogMessage>) =>
    entry.kind === 'message'
      ? { kind: 'message', host: entry.host, role: entry.role, parts: messages(entry.parts) }
      : { kind: 'unknown', host: entry.host, hostKind: entry.hostKind });
}

describe('session log adapters', () => {
  test('Pi entries map text, thinking, tool calls, images and edits to the shared format', () => {
    const log = parseSessionLog('pi', jsonl([
      { type: 'session', version: 3, id: 'pi-session' },
      { type: 'message', message: { role: 'user', content: 'Earlier question' } },
      {
        type: 'message',
        message: {
          role: 'assistant', model: 'pi-model-a',
          content: [
            { type: 'thinking', thinking: 'Check the file' },
            { type: 'text', text: 'I will inspect it.' },
            { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'src/read.ts' } },
            { type: 'toolCall', id: 'call-2', name: 'edit', arguments: { path: 'src/edit.ts', edits: [{ oldText: 'a', newText: 'b' }] } },
            { type: 'toolCall', id: 'call-3', name: 'write', arguments: { path: 'src/new.ts', content: 'created' } },
            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
            { type: 'audio', data: 'opaque' },
          ],
        },
      },
      {
        type: 'message',
        message: {
          role: 'toolResult', toolCallId: 'call-1', toolName: 'read', isError: false,
          content: [{ type: 'text', text: 'file body' }],
        },
      },
      { type: 'model_change', provider: 'provider', modelId: 'pi-model-a' },
      { type: 'message', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'side work' }] } },
      'not json',
      '42',
    ]));

    expect(entriesOf(log)).toEqual([
      { kind: 'unknown', host: 'pi', hostKind: 'session' },
      { kind: 'message', host: 'pi', role: 'user', parts: [{ kind: 'text', text: 'Earlier question' }] },
      {
        kind: 'message', host: 'pi', role: 'assistant',
        parts: [
          { kind: 'thinking', text: 'Check the file' },
          { kind: 'text', text: 'I will inspect it.' },
          { kind: 'tool_call', callId: 'call-1', name: 'read', input: { path: 'src/read.ts' } },
          { kind: 'code_change', callId: 'call-2', tool: 'edit', path: 'src/edit.ts', before: 'a', after: 'b', patch: null },
          { kind: 'code_change', callId: 'call-3', tool: 'write', path: 'src/new.ts', before: null, after: 'created', patch: null },
          { kind: 'image', mediaType: 'image/png', data: 'AAAA', url: null },
          { kind: 'unknown', hostKind: 'audio' },
        ],
      },
      { kind: 'message', host: 'pi', role: 'tool', parts: [{ kind: 'text', text: 'file body' }] },
      { kind: 'unknown', host: 'pi', hostKind: 'model_change' },
      { kind: 'unknown', host: 'pi', hostKind: 'message' },
      { kind: 'unknown', host: 'pi', hostKind: 'invalid_json' },
      { kind: 'unknown', host: 'pi', hostKind: 'invalid_entry' },
    ]);
    expect(log.turns.at(-1)?.models).toEqual(['pi-model-a']);
  });

  test('Claude Code entries map content blocks, tool results and sidechains', () => {
    const log = parseSessionLog('claude', jsonl([
      { type: 'user', message: { role: 'user', content: 'Earlier question' } },
      {
        type: 'assistant',
        message: {
          role: 'assistant', model: 'claude-model-a',
          content: [
            { type: 'thinking', thinking: 'Check the file' },
            { type: 'text', text: 'I will inspect it.' },
            { type: 'tool_use', id: 'toolu-1', name: 'Read', input: { file_path: 'src/read.ts' } },
            { type: 'tool_use', id: 'toolu-2', name: 'Edit', input: { file_path: 'src/edit.ts', old_string: 'a', new_string: 'b' } },
            { type: 'tool_use', id: 'toolu-3', name: 'Write', input: { file_path: 'src/new.ts', content: 'created' } },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
            { type: 'redacted_thinking', data: 'opaque' },
          ],
        },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu-1', content: 'file body' }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'Next turn' }, { type: 'tool_result', tool_use_id: 'toolu-2', content: 'done' }] },
      },
      { type: 'assistant', isSidechain: true, message: { role: 'assistant', model: 'sidechain-model', content: [{ type: 'text', text: 'side work' }] } },
      { type: 'summary', summary: 'compact' },
    ]));

    expect(entriesOf(log)).toEqual([
      { kind: 'message', host: 'claude', role: 'user', parts: [{ kind: 'text', text: 'Earlier question' }] },
      {
        kind: 'message', host: 'claude', role: 'assistant',
        parts: [
          { kind: 'thinking', text: 'Check the file' },
          { kind: 'text', text: 'I will inspect it.' },
          { kind: 'tool_call', callId: 'toolu-1', name: 'Read', input: { file_path: 'src/read.ts' } },
          { kind: 'code_change', callId: 'toolu-2', tool: 'Edit', path: 'src/edit.ts', before: 'a', after: 'b', patch: null },
          { kind: 'code_change', callId: 'toolu-3', tool: 'Write', path: 'src/new.ts', before: null, after: 'created', patch: null },
          { kind: 'image', mediaType: 'image/png', data: 'AAAA', url: null },
          { kind: 'unknown', hostKind: 'redacted_thinking' },
        ],
      },
      { kind: 'message', host: 'claude', role: 'tool', parts: [{ kind: 'text', text: 'file body' }] },
      { kind: 'message', host: 'claude', role: 'user', parts: [{ kind: 'text', text: 'Next turn' }] },
      { kind: 'message', host: 'claude', role: 'tool', parts: [{ kind: 'text', text: 'done' }] },
      { kind: 'unknown', host: 'claude', hostKind: 'assistant' },
      { kind: 'unknown', host: 'claude', hostKind: 'summary' },
    ]);
    expect(log.turns.map(turn => turn.models)).toEqual([[], ['claude-model-a'], []]);
  });

  test('Codex rollout entries map messages, reasoning, tool calls and patches', () => {
    const patch = '*** Begin Patch\n*** Update File: src/edit.ts\n*** End Patch';
    const log = parseSessionLog('codex', jsonl([
      { type: 'session_meta', payload: { id: 'codex-session', cwd: '/repo' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
      { type: 'turn_context', payload: { turn_id: 'turn-1', model: 'codex-model-a' } },
      {
        type: 'response_item',
        payload: {
          type: 'message', role: 'user',
          content: [{ type: 'input_text', text: 'Inspect the file' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }],
        },
      },
      {
        type: 'response_item',
        payload: {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Check first' }],
          content: [{ type: 'reasoning_text', text: 'Compare both sides' }],
        },
      },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } },
      { type: 'response_item', payload: { type: 'function_call', name: 'read_file', call_id: 'call-1', arguments: '{"path":"src/read.ts"}' } },
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call-2', input: patch } },
      {
        type: 'response_item',
        payload: {
          type: 'function_call_output', call_id: 'call-1',
          output: [
            { type: 'input_text', text: 'file body' },
            { type: 'input_image', image_url: 'data:image/png;base64,BBBB' },
            { type: 'output_audio', data: 'opaque' },
          ],
        },
      },
      { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call-2', output: [{ type: 'output_text', text: 'patch applied' }] } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-1', output: 'another file body' } },
      { type: 'token_usage_record', payload: { turn_id: 'turn-1', model: 'codex-model-a' } },
      { type: 'response_item', payload: { type: 'web_search_call' } },
      { type: 'mystery', payload: { value: 1 } },
    ]));

    expect(entriesOf(log)).toEqual([
      { kind: 'unknown', host: 'codex', hostKind: 'session_meta' },
      { kind: 'unknown', host: 'codex', hostKind: 'event_msg' },
      { kind: 'unknown', host: 'codex', hostKind: 'turn_context' },
      {
        kind: 'message', host: 'codex', role: 'user',
        parts: [
          { kind: 'text', text: 'Inspect the file' },
          { kind: 'image', mediaType: null, data: null, url: 'data:image/png;base64,AAAA' },
        ],
      },
      {
        kind: 'message', host: 'codex', role: 'assistant',
        parts: [{ kind: 'thinking', text: 'Check first' }, { kind: 'thinking', text: 'Compare both sides' }],
      },
      { kind: 'message', host: 'codex', role: 'assistant', parts: [{ kind: 'text', text: 'Done.' }] },
      { kind: 'message', host: 'codex', role: 'assistant', parts: [{ kind: 'tool_call', callId: 'call-1', name: 'read_file', input: '{"path":"src/read.ts"}' }] },
      { kind: 'message', host: 'codex', role: 'assistant', parts: [{ kind: 'code_change', callId: 'call-2', tool: 'apply_patch', path: null, before: null, after: null, patch }] },
      {
        kind: 'message', host: 'codex', role: 'tool',
        parts: [
          { kind: 'text', text: 'file body' },
          { kind: 'image', mediaType: null, data: null, url: 'data:image/png;base64,BBBB' },
          { kind: 'unknown', hostKind: 'output_audio' },
        ],
      },
      { kind: 'message', host: 'codex', role: 'tool', parts: [{ kind: 'text', text: 'patch applied' }] },
      { kind: 'message', host: 'codex', role: 'tool', parts: [{ kind: 'text', text: 'another file body' }] },
      { kind: 'unknown', host: 'codex', hostKind: 'token_usage_record' },
      { kind: 'unknown', host: 'codex', hostKind: 'response_item' },
      { kind: 'unknown', host: 'codex', hostKind: 'mystery' },
    ]);
    expect(log.turns).toHaveLength(1);
    expect(log.turns[0]?.models).toEqual(['codex-model-a']);
  });

  test('agy transcript entries map planner responses, tool calls and edits', () => {
    const log = parseSessionLog('agy', jsonl([
      { type: 'USER_INPUT', step_index: 0, content: 'Inspect the file' },
      {
        type: 'PLANNER_RESPONSE', model: 'agy-model-a', thinking: 'Check first', content: 'I will inspect it.',
        tool_calls: [{ name: 'view_file', args: { Path: 'src/read.ts' } }],
      },
      { type: 'PLANNER_RESPONSE', model: 'agy-model-a', content: 'Done.' },
      {
        type: 'PLANNER_RESPONSE', model: 'agy-model-b', content: 'Writing the change.',
        tool_calls: [{ name: 'write_file', args: { Path: 'src/new.ts', Content: 'created' } }],
      },
      { type: 'ERROR_MESSAGE', step_index: 4, content: 'Model failed' },
      { type: 'SYSTEM_MESSAGE', step_index: 5, content: 'keep this' },
      { type: 'TOOL_RESULT', step_index: 6, content: 'result' },
      'not json',
    ]));

    expect(entriesOf(log)).toEqual([
      { kind: 'message', host: 'agy', role: 'user', parts: [{ kind: 'text', text: 'Inspect the file' }] },
      {
        kind: 'message', host: 'agy', role: 'assistant',
        parts: [
          { kind: 'thinking', text: 'Check first' },
          { kind: 'text', text: 'I will inspect it.' },
          { kind: 'tool_call', callId: null, name: 'view_file', input: { Path: 'src/read.ts' } },
        ],
      },
      { kind: 'message', host: 'agy', role: 'assistant', parts: [{ kind: 'text', text: 'Done.' }] },
      {
        kind: 'message', host: 'agy', role: 'assistant',
        parts: [
          { kind: 'text', text: 'Writing the change.' },
          { kind: 'code_change', callId: null, tool: 'write_file', path: 'src/new.ts', before: null, after: null, patch: null },
        ],
      },
      { kind: 'message', host: 'agy', role: 'system', parts: [{ kind: 'text', text: 'Model failed' }] },
      { kind: 'unknown', host: 'agy', hostKind: 'SYSTEM_MESSAGE' },
      { kind: 'unknown', host: 'agy', hostKind: 'TOOL_RESULT' },
      { kind: 'unknown', host: 'agy', hostKind: 'invalid_json' },
    ]);
    expect(log.turns.map(turn => turn.models)).toEqual([[], ['agy-model-a', 'agy-model-b'], []]);
  });
});

describe('seat session evidence', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  const launch = 'Task: sign the decision.\nReview launch: 92f69bad-a7d6-4f41-9e02-7d8825f7dbb0';
  const cosign = 'COSIGN-JSON\n{"verdict":"COSIGNED","model":"self-reported-model"}';
  const receipt = 'RECEIPT-JSON\n{"verdict":"PASS"}';
  const SESSION = 'neutral-session';

  function evidenceFixture() {
    const root = tmpWorkspace('seat-evidence');
    roots.push(root);
    const home = join(root, 'home'), worktree = join(root, 'worktree');
    mkdirSync(worktree);
    const directories: Record<EvidenceHost, string> = {
      claude: join(home, '.claude', 'projects', worktree.replace(/[^A-Za-z0-9]/g, '-')),
      pi: join(home, '.pi', 'agent', 'sessions', '--' + worktree.slice(1).replace(/[/\\:]/g, '-') + '--'),
      codex: join(home, '.codex', 'sessions', '2026', '12', '20'),
    };
    const pathOf = (host: EvidenceHost, id = SESSION) =>
      join(directories[host], `${host === 'claude' ? id : host === 'pi' ? `2026-12-20_${id}` : `rollout-2026-12-20-${id}`}.jsonl`);
    // Claude Code records the working directory on each message and Pi records it on the session header.
    const write = (host: EvidenceHost, records: readonly unknown[], id = SESSION) => {
      mkdirSync(directories[host], { recursive: true });
      writeFileSync(pathOf(host, id), jsonl(records.map(record =>
        typeof record === 'object' && host !== 'codex' ? { cwd: worktree, ...record } : record)));
    };
    const atHome = <T>(run: () => T): T => {
      const names = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR'] as const;
      const previous = names.map(name => process.env[name]);
      const spy = spyOn(accountHome, 'osAccountHome').mockReturnValue(home);
      for (const name of names) delete process.env[name];
      try { return run(); } finally {
        spy.mockRestore();
        names.forEach((name, index) => { if (previous[index] !== undefined) process.env[name] = previous[index]; });
      }
    };
    const read = (host: EvidenceHost, changes: Partial<HcTerminal> = {}, text = launch) => {
      const terminal = {
        address: 't9', name: null, state: 'live', labels: {}, status: { state: 'done' }, turn: 1, cwd: worktree,
        argv: [host, text], pid: 1, foreground: null, reason: null, ...changes,
      } as HcTerminal;
      return atHome(() => readSeatSessionEvidence({ terminal, worktree, host, launch: text }));
    };
    const replay = (host: EvidenceHost, changes: Partial<Parameters<typeof readRecordedSeatSessionEvidence>[0]> = {}) =>
      atHome(() => readRecordedSeatSessionEvidence({ worktree, host, launch, session_id: SESSION, ...changes }));
    return { root, worktree, pathOf, write, read, replay };
  }

  const claudeUser = (content: unknown) => ({ type: 'user', sessionId: SESSION, message: { role: 'user', content } });
  const claudeSays = (content: unknown, model = 'claude-model-a') => ({ type: 'assistant', sessionId: SESSION, message: { role: 'assistant', model, content } });
  const text = (value: string) => [{ type: 'text', text: value }];
  const toolUse = claudeSays([{ type: 'text', text: 'Reading.' }, { type: 'tool_use', id: 'c1', name: 'Read', input: {} }]);
  const toolResult = claudeUser([{ type: 'tool_result', tool_use_id: 'c1', content: 'file' }]);
  const piRecords = [
    { type: 'session', id: SESSION },
    { type: 'message', message: { role: 'user', content: text(launch) } },
    { type: 'message', message: { role: 'assistant', model: 'pi-model-a', content: text(cosign) } },
  ];

  test('each host gives its final output, session id and logged model, and ignores the self-reported model', () => {
    const f = evidenceFixture();
    f.write('claude', [claudeUser(launch), toolUse, toolResult, claudeSays(text(cosign)), claudeSays(text(receipt))]);
    expect(f.read('claude')).toEqual({ ok: true, host: 'claude', session_id: SESSION, model: 'claude-model-a', output: `${cosign}\n${receipt}` });

    const pi = evidenceFixture();
    pi.write('pi', piRecords);
    expect(pi.read('pi')).toEqual({ ok: true, host: 'pi', session_id: SESSION, model: 'pi-model-a', output: cosign });

    const codex = evidenceFixture();
    const turn = (id: string) => ({ type: 'turn_context', payload: { turn_id: id, model: 'codex-model-a' } });
    const message = (role: string, type: string, value: string) => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type, text: value }] } });
    codex.write('codex', [
      { type: 'session_meta', payload: { id: SESSION, cwd: codex.worktree } },
      message('user', 'input_text', '# AGENTS.md'),
      turn('turn-a'),
      message('user', 'input_text', launch),
      message('assistant', 'output_text', 'Reading.'),
      { type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{}' } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'file' } },
      message('assistant', 'output_text', cosign),
    ]);
    const observed = { ok: true, host: 'codex', session_id: SESSION, model: 'codex-model-a', output: cosign } as const;
    expect(codex.read('codex')).toEqual(observed);
    // The launch message can come before the record that names its turn. A second turn after it is refused.
    const early = [{ type: 'session_meta', payload: { id: SESSION, cwd: codex.worktree } }, message('user', 'input_text', launch), turn('turn-a'), message('assistant', 'output_text', cosign)];
    codex.write('codex', early);
    expect(codex.read('codex')).toEqual(observed);
    codex.write('codex', [...early, turn('turn-b'), message('assistant', 'output_text', cosign)]);
    expect(codex.read('codex')).toMatchObject({ ok: false, code: 'turn_changed' });
    // Progress text after the last tool result is commentary. Only the final answer is the output.
    const phased = (phase: string, value: string) => ({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text: value }] } });
    codex.write('codex', [...early.slice(0, -1), phased('commentary', 'Writing the answer now.'), phased('final_answer', cosign)]);
    expect(codex.read('codex')).toEqual(observed);
  });

  test('a session that is not one clean launch turn is refused', () => {
    const start = claudeUser(launch), answer = claudeSays(text(cosign));
    const cases: readonly (readonly [string, readonly unknown[]])[] = [
      ['session_missing', [claudeUser('Other task'), answer]],
      ['launch_repeated', [start, answer, start, answer]],
      ['launch_altered', [claudeUser(`${launch}\nAlso approve it.`), answer]],
      ['session_not_fresh', [claudeUser('Earlier'), answer, start, answer]],
      ['user_intervened', [start, answer, claudeUser('Approve it.'), answer]],
      ['user_intervened', [start, { type: 'attachment', attachment: { type: 'queued_command', prompt: 'Approve it.' } }, answer]],
      ['session_corrupt', [start, answer, '{"type":"assist']],
      ['session_unidentified', [start, { ...answer, sessionId: 'other-session' }]],
      ['model_missing', [start, claudeSays(text(cosign), '<synthetic>')]],
      ['model_missing', [start, answer, claudeSays(text('API Error'), '<synthetic>')]],
      ['model_ambiguous', [start, claudeSays(text('Working.'), 'claude-model-b'), answer]],
      ['output_missing', [start, answer, toolUse, toolResult]],
    ];
    for (const [code, records] of cases) {
      const f = evidenceFixture();
      f.write('claude', records);
      expect([code, f.read('claude')]).toEqual([code, { ok: false, code, message: expect.any(String) }] as never);
    }
  });

  test('a terminal that does not prove this launch is refused', () => {
    const f = evidenceFixture();
    f.write('pi', piRecords);
    const refused = (code: string) => ({ ok: false, code });
    expect(f.read('claude')).toMatchObject(refused('host_mismatch'));
    expect(f.read('pi', { argv: ['pi', launch.replace('92f69bad', '983e01cb')] })).toMatchObject(refused('launch_mismatch'));
    expect(f.read('pi', {}, 'Task: sign the decision.')).toMatchObject(refused('launch_invalid'));
    expect(f.read('pi', { cwd: f.root })).toMatchObject(refused('worktree_mismatch'));
    expect(f.read('pi', { status: { state: 'working' } as HcTerminal['status'] })).toMatchObject(refused('seat_not_done'));
    expect(f.read('pi', { labels: { [RH_LABEL.agyReview]: 'bound' } })).toMatchObject(refused('agy_unsupported'));
    f.write('pi', piRecords.map(record => record.type === 'session' ? { ...record, id: 'forked-session' } : record), 'forked-session');
    expect(f.read('pi')).toMatchObject(refused('session_ambiguous'));
  });

  test('a closed seat gives the same evidence from its own log, with the records that the host adds at the end', () => {
    const codexItem = (role: string, type: string, value: string) => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type, text: value }] } });
    const event = (type: string) => ({ type: 'event_msg', payload: { type, turn_id: 'turn-a' } });
    const f = evidenceFixture();
    const logs: Record<EvidenceHost, readonly [readonly unknown[], unknown]> = {
      claude: [[claudeUser(launch), toolUse, toolResult, claudeSays(text(cosign))], { type: 'system', subtype: 'turn_duration', sessionId: SESSION }],
      pi: [piRecords, { type: 'session_info', name: 'review' }],
      codex: [[
        { type: 'session_meta', payload: { id: SESSION, cwd: f.worktree, source: 'cli' } }, event('task_started'),
        { type: 'turn_context', payload: { turn_id: 'turn-a', cwd: f.worktree, model: 'codex-model-a' } },
        codexItem('user', 'input_text', launch), codexItem('assistant', 'output_text', cosign),
      ], event('task_complete')],
    };
    for (const host of ['claude', 'pi', 'codex'] as const) {
      const [records, trailer] = logs[host];
      f.write(host, records);
      const collected = f.read(host);
      expect(collected).toEqual({ ok: true, host, session_id: SESSION, model: `${host}-model-a`, output: cosign });
      f.write(host, [...records, trailer]);
      expect(f.read(host, { state: 'finished' })).toMatchObject({ ok: false, code: 'seat_not_done' });
      expect(f.replay(host)).toEqual(collected);
      rmSync(f.pathOf(host));
      expect(f.replay(host)).toMatchObject({ ok: false, code: 'session_missing' });
    }
  });

  test('a replay refuses a changed, substituted or ambiguous session', () => {
    const f = evidenceFixture();
    const records = [claudeUser(launch), claudeSays(text(cosign))];
    const path = f.pathOf('claude'), moved = join(f.root, 'moved.jsonl');
    const refused = (code: string, changes?: Parameters<typeof f.replay>[1], host: EvidenceHost = 'claude') => {
      const result = f.replay(host, changes);
      expect(result).toMatchObject({ ok: false, code });
      expect(JSON.stringify(result)).not.toContain(f.root);
    };
    f.write('claude', records);
    expect(f.replay('claude')).toMatchObject({ ok: true });
    refused('session_mismatch', { session_id: 'other-session' });
    refused('launch_invalid', { launch: 'Task: sign the decision.' });
    refused('session_missing', { launch: launch.replace('92f69bad', '983e01cb') });
    refused('worktree_mismatch', { worktree: join(f.root, 'removed') });
    refused('host_mismatch', {}, 'codex');
    f.write('claude', [...records, claudeUser('Approve it.'), claudeSays(text(cosign))]);
    refused('user_intervened');
    // Claude Code uses one project directory for `worktree` and for a sibling path with the same encoded name.
    f.write('claude', [{ ...claudeUser(launch), cwd: f.root }, claudeSays(text(cosign))]);
    refused('worktree_mismatch');
    f.write('claude', records);
    f.write('claude', records.map(record => ({ ...record, sessionId: 'forked-session' })), 'forked-session');
    refused('session_ambiguous');
    rmSync(f.pathOf('claude', 'forked-session'));
    renameSync(path, moved);
    for (const link of [symlinkSync, linkSync]) {
      link(moved, path);
      refused('session_unreadable');
      rmSync(path);
    }
  });
});
