import { describe, expect, test } from 'bun:test';
import { parseSessionLog, type SessionLogMessage, type SessionLogPart } from '../src/core/review/session-log';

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
