import { describe, expect, test } from 'bun:test';
import {
  beginConversationRequest, buildOperatorConversation, conversationBinding, conversationReport, conversationThreadId, createConversationView,
  CONVERSATION_MAX_BYTES, CONVERSATION_MAX_MESSAGES, decodeOperatorConversation, projectConversationAdvisoryPath,
  projectConversationAdvisoryText, projectConversationMessages, selectConversationRepository, settleConversationRequest,
  type ConversationAdvisoryItemV1, type ConversationAdvisoryMetricsV1, type ConversationLogMessage, type ConversationMessageV1,
  type ConversationProjectionV1, type ConversationThreadV1, type OperatorConversationV1,
} from '../src/core/operator/conversation';
import { publicConversationText } from '../src/core/operator/conversation-text';
import { parseSessionLog, type SessionLogHost } from '../src/core/review/session-log';

const REPOSITORY = 'repo_0123456789abcdef';
const jsonl = (values: readonly unknown[]) => values.map(value => JSON.stringify(value)).join('\n');
const project = (host: SessionLogHost, values: readonly unknown[], privateValues?: readonly string[]) => {
  const entries = new Map<number, ConversationLogMessage>();
  for (const [position, entry] of parseSessionLog(host, jsonl(values)).entries.entries()) {
    if (entry.kind === 'message') entries.set(position, { ...entry, at: null });
  }
  return projectConversationMessages({ source: 'log', log: { host, entries, source_truncated: false } }, privateValues);
};
const said = (text: string) => project('claude', [{ type: 'assistant', message: { role: 'assistant', content: text } }]);
const partsOf = (projection: ConversationProjectionV1) => projection.messages.flatMap(message => 'parts' in message ? message.parts : []);

const thread = (
  projection: ConversationProjectionV1,
  id = 'orchestrator',
  source: 'log' | 'pane' = 'log',
  extra: Pick<Partial<ConversationThreadV1>, 'advisories' | 'advisory_metrics'> = {},
): ConversationThreadV1 => ({
  thread_id: conversationThreadId(REPOSITORY, id),
  binding: conversationBinding({ repository_id: REPOSITORY, registration: 'r1', assignment_id: `assignment-${id}`, session_id: 'session' }),
  seat_ref: null, issue: id === 'orchestrator' ? null : 4358,
  host: 'claude', availability: { state: 'available', source }, ...projection,
  advisories: [], advisory_metrics: null, ...extra,
});
const page = (orchestrator: ConversationThreadV1 | null, workers: readonly ConversationThreadV1[] = []) =>
  buildOperatorConversation({ repository_id: REPOSITORY, orchestrator, workers });

/** A 1x1 PNG with an extra text chunk before its pixels. The projector reads the chunk layout, not the checksums. */
const chunk = (type: string, body: string) => `${String.fromCharCode(0, 0, 0, body.length)}${type}${body}\0\0\0\0`;
const png = (extra = '') => btoa(`\x89PNG\r\n\x1a\n${chunk('IHDR', '\0\0\0\x01\0\0\0\x01\x08\0\0\0\0')}${extra}${chunk('IDAT', 'pixels')}${chunk('IEND', '')}`);

describe('conversation projection', () => {
  test('Claude entries keep visible parts and drop hidden, tool and system records', () => {
    const out = project('claude', [
      { type: 'user', message: { role: 'user', content: 'Please fix the board.<system-reminder>HIDDEN_REMINDER</system-reminder>' } },
      { type: 'user', message: { role: 'user', content: '<command-name>HIDDEN_COMMAND</command-name>' } },
      { type: 'user', message: { role: 'user', content: '<hc from="HIDDEN_SENDER">HIDDEN_ENVELOPE</hc>' } },
      { type: 'system', message: { role: 'system', content: 'HIDDEN_SYSTEM' } },
      { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: 'HIDDEN_SIDECHAIN' } },
      {
        type: 'assistant', message: {
          role: 'assistant', content: [
            { type: 'thinking', thinking: 'HIDDEN_THOUGHT' },
            { type: 'text', text: 'I will edit it.' },
            { type: 'tool_use', id: 'HIDDEN_CALL', name: 'Bash', input: { command: 'HIDDEN_ARGUMENT' } },
            { type: 'tool_use', id: 'c2', name: 'Edit', input: { file_path: '/Users/synthetic/HIDDEN_DIR/board.ts', old_string: 'a\nb', new_string: 'a\nc' } },
            { type: 'tool_use', id: 'c3', name: 'Write', input: { file_path: '/Users/synthetic/.env', content: 'NAME=HIDDEN_ENV_VALUE' } },
            { type: 'future_kind', value: 'HIDDEN_UNKNOWN' },
          ],
        },
      },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'HIDDEN_RESULT' }] } },
    ]);
    expect(out.messages).toEqual([
      { id: 'm0', role: 'user', parts: [{ kind: 'text', text: 'Please fix the board.', truncated: false }] },
      {
        id: 'm5', role: 'assistant', parts: [
          { kind: 'thinking', status: 'recorded' },
          { kind: 'text', text: 'I will edit it.', truncated: false },
          { kind: 'tool_call', name: 'Bash', summary: 'run' },
          { kind: 'code_change', tool: 'Edit', file: 'board.ts', diff: ' a\n-b\n+c', additions: 1, deletions: 1, truncated: false },
          { kind: 'omitted', reason: 'sensitive' },
        ],
      },
    ]);
    expect(out.activity.map(row => [row.tool, row.summary, row.file])).toEqual([['Bash', 'run', null], ['Edit', 'edit', 'board.ts'], ['Write', 'edit', '.env']]);
    expect(out.plan).toBeNull();
    expect(JSON.stringify(page(thread(out)))).not.toContain('HIDDEN');
  });

  test('Codex reasoning, patches and the newest plan record', () => {
    const item = (payload: unknown) => ({ type: 'response_item', payload });
    const plan = (steps: unknown) => item({ type: 'function_call', name: 'update_plan', call_id: 'p', arguments: JSON.stringify({ plan: steps }) });
    const entries = [
      item({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'HIDDEN_DEVELOPER' }] }),
      item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for HIDDEN' }] }),
      item({ type: 'reasoning', summary: [{ type: 'summary_text', text: 'HIDDEN_SUMMARY' }], content: [{ type: 'reasoning_text', text: 'HIDDEN_REASONING' }] }),
      plan([{ step: 'Old step', status: 'pending' }]),
      plan([{ step: 'Read the parser', status: 'completed' }, { step: 'Use sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456', status: 'in_progress' }]),
      item({
        type: 'custom_tool_call', name: 'apply_patch', call_id: 'a',
        input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** Add File: /tmp/HIDDEN/b.ts\n+// Keep the order.\n*** End Patch',
      }),
      item({ type: 'custom_tool_call_output', call_id: 'a', output: 'HIDDEN_RESULT' }),
    ];
    const out = project('codex', entries);
    expect(partsOf(out).filter(part => part.kind === 'thinking' || part.kind === 'code_change')).toEqual([
      { kind: 'thinking', status: 'recorded' }, { kind: 'thinking', status: 'recorded' },
      { kind: 'code_change', tool: 'apply_patch', file: 'a.ts', diff: '@@\n-old\n+new', additions: 1, deletions: 1, truncated: false },
      { kind: 'code_change', tool: 'apply_patch', file: 'b.ts', diff: '+// Keep the order.', additions: 1, deletions: 0, truncated: false },
    ]);
    expect(out.plan).toEqual({
      message_id: 'm4', omitted_steps: 0,
      steps: [{ text: 'Read the parser', status: 'completed' }, { text: 'Use sk-[REDACTED]', status: 'in_progress' }],
    });
    expect(JSON.stringify(page(thread(out)))).not.toContain('HIDDEN');
    expect(project('codex', [...entries, plan([{ step: 'x', status: 'decided' }])]).plan).toBeNull();
  });

  test('Pi and agy entries use the same parts', () => {
    const pi = project('pi', [{
      type: 'message', message: {
        role: 'assistant', content: [
          { type: 'text', text: 'Done.' },
          { type: 'toolCall', id: 'c', name: 'edit', arguments: { path: 'src/x.ts', edits: [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'd' }] } },
        ],
      },
    }]);
    expect(partsOf(pi)).toEqual([
      { kind: 'text', text: 'Done.', truncated: false },
      { kind: 'code_change', tool: 'edit', file: 'x.ts', diff: null, additions: null, deletions: null, truncated: false },
    ]);
    const agy = project('agy', [
      { type: 'USER_INPUT', content: 'Inspect the file' },
      { type: 'PLANNER_RESPONSE', thinking: 'HIDDEN', content: 'I will.', tool_calls: [{ name: 'view_file', args: { Path: 'HIDDEN' } }] },
      { type: 'ERROR_MESSAGE', content: 'HIDDEN' },
    ]);
    expect(agy.messages).toMatchObject([
      { role: 'user', parts: [{ kind: 'text' }] },
      { role: 'assistant', parts: [{ kind: 'thinking' }, { kind: 'text' }, { kind: 'tool_call' }] },
    ]);
    expect(JSON.stringify(page(thread(pi), [thread(agy, 'issue:1')]))).not.toContain('HIDDEN');
  });

  test('an image crosses only as a PNG without metadata', () => {
    const image = (source: unknown) => ({ type: 'image', source });
    const base64 = (media_type: string, data: string) => image({ type: 'base64', media_type, data });
    const out = project('claude', [{
      type: 'user', message: {
        role: 'user', content: [
          base64('image/png', png(chunk('tEXt', 'HIDDEN_METADATA'))),
          image({ type: 'url', url: 'https://example.invalid/HIDDEN.png' }),
          image({ type: 'url', url: 'file:///Users/synthetic/HIDDEN.png' }),
          base64('image/svg+xml', btoa('<svg onload="HIDDEN"/>')),
          base64('image/png', btoa('HIDDEN payload, not a PNG')),
          base64('image/png', `iVBORw0KGgo${'A'.repeat(256 * 1024)}=`),
        ],
      },
    }]);
    expect(partsOf(out)).toEqual([
      { kind: 'image', media_type: 'image/png', data: png() },
      { kind: 'image_placeholder', reason: 'remote' },
      ...['unsupported', 'unsupported', 'unsupported', 'too_large'].map(reason => ({ kind: 'image_placeholder', reason })),
    ] as never);
    page(thread(out));
    const inline = project('codex', [{
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${png()}` }] },
    }]);
    expect(partsOf(inline)).toEqual([{ kind: 'image', media_type: 'image/png', data: png() }]);
  });

  test('pane text is one terminal message with no controls, envelopes, activity or plan', () => {
    const out = projectConversationMessages({
      source: 'pane',
      text: '\x1b]0;SECRET_TITLE\x07\x1b[31mTests pass\x1b[0m\n[rh-wake]\n<hc from="SECRET_SEAT">hi</hc>\nsynthetic@SECRET-HOST repo %\nexport API_TOKEN=SECRET_VALUE\nsecretwrappedtail0123\n\non studio-SECRET',
    }, ['studio-SECRET']);
    expect(out).toEqual({
      messages: [{ id: 'm0', role: 'terminal', parts: [{ kind: 'text', text: 'Tests pass\n[account] repo %\n[withheld]\n[withheld]\n\non [private]', truncated: false }] }],
      source_truncated: false, omitted_messages: 0, activity: [], plan: null,
    });
    expect(page(thread(out, 'orchestrator', 'pane')).orchestrator?.messages).toHaveLength(1);
  });
});

describe('conversation text filter', () => {
  const leaks = [
    'Authorization: Bearer SYNTH_VALUE', 'Proxy-Authorization: Digest username=synthetic, response=SYNTH_VALUE',
    '-----BEGIN PRIVATE KEY-----\nSYNTH_VALUE', 'SYNTH_VALUE\n-----END OPENSSH PRIVATE KEY-----', 'curl --api-key SYNTH_VALUE', 'tool --password "SYNTH_VALUE with spaces"',
    'curl -u user:SYNTH_VALUE', 'curl -H "X-Key: SYNTH_VALUE"', 'password: |\n  one\n  SYNTH_VALUE', 'DB_PASSWORD=SYNTH_VALUE',
    'postgres://user:SYNTH_VALUE@example.invalid/db', 'https://api.telegram.org/bot123456:SYNTH_VALUE/getMe', 'ghp_SYNTHVALUE0123456789ABCDEF',
    '/Users/SYNTH_VALUE/repo', '`/private/tmp/SYNTH_VALUE`', 'cc -I/Users/SYNTH_VALUE/include', '~/SYNTH_VALUE/file', '$HOME/SYNTH_VALUE', 'C:\\Users\\SYNTH_VALUE',
    '\\\\server\\SYNTH_VALUE', '"/Users/synthetic/My Files/SYNTH_VALUE"', '-Users-SYNTH_VALUE-repo',
    '![x](https://example.invalid/SYNTH_VALUE.png)', 'file:///SYNTH_VALUE', 'javascript:SYNTH_VALUE', 'data:text/html;base64,SYNTH_VALUE',
    'SYNTH_VALUE@example.invalid', 'git@SYNTH_VALUE:owner/repo.git', 'SYNTHVALUEabcdefghijklmnop0123456789ABCDEFGHIJ==',
  ];
  test.each(leaks)('masks %j in a message and in a pane', leak => {
    const text = `Before\n${leak}`;
    for (const out of [said(text), projectConversationMessages({ source: 'pane', text })]) {
      expect(JSON.stringify(out)).not.toMatch(/SYNTH_?VALUE/u);
      page(thread(out, 'orchestrator', out.messages[0]?.role === 'terminal' ? 'pane' : 'log'));
    }
    expect(publicConversationText(publicConversationText(text))).toBe(publicConversationText(text));
  });

  const PRIVATE_VALUES = ['t5', 't7k', 'a', 'jo', 'bob', '/Users/First Last', 'task-0b0b0b0b-1111-2222-3333-444444444444-w'];
  test.each([
    // A short value is masked as a complete token, also between path and plugin delimiters.
    ['visible item for t5 and t7k', 'visible item for [private] and [private]'],
    ['mcp__t5__send plugin:t5 seat-t5.log logs/t5 (t5) 在t5上', 'mcp__[private]__send plugin:[private] seat-[private].log logs/[private] ([private]) 在[private]上'],
    ['t5/src/a.ts', '[private][private path]'],
    ['a file by jo', 'a file by [private]'],
    // It is not masked in a longer word or before a combining mark.
    ['at5 t55 ét5 t5\u0301 major jovial яt5', 'at5 t55 ét5 t5\u0301 major jovial яt5'],
    // A value inside a path, link, account or token does not stop the mask of the whole.
    ['cd /tmp/t7k/SYNTH_VALUE', 'cd [private path]'],
    ['see https://t7k.example.invalid/SYNTH_VALUE', 'see [link]'],
    ['bob@SYNTH-VALUE repo %', '[account] repo %'],
    ['use ghp_SYNTHVALUE01bob456789ABCDEF', 'use ghp_[REDACTED]'],
    ['SYNTHVALUEabcdefghijt7klmnop0123456789ABCDEF', '[data]'],
    // A value that the shared filters change in part is still masked complete.
    ['in /Users/First Last now', 'in [private path] now'],
    ['id task-0b0b0b0b-1111-2222-3333-444444444444-w end', 'id [private] end'],
  ])('masks the private values of %j', (text, expected) => {
    const out = projectConversationMessages({ source: 'pane', text }, PRIVATE_VALUES);
    expect(partsOf(out)).toEqual([{ kind: 'text', text: expected, truncated: false }]);
    page(thread(out, 'orchestrator', 'pane'));
  });

  test.each([
    'open file:///Users/First Last/notes.txt', 'scp bob@host:/Users/First Last/x .', 'in /Users/First Last now',
    'cd /Users/First Last/docs/x', 'by First Last (owner)', 'see https://example.invalid/First Last/x',
  ])('a private value with a space is masked complete in %j', text => {
    const out = projectConversationMessages({ source: 'pane', text }, ['/Users/First Last', 'First Last']);
    expect(partsOf(out).map(part => part.kind)).toEqual(['text']);
    expect(JSON.stringify(out)).not.toMatch(/First|Last/u);
    page(thread(out, 'orchestrator', 'pane'));
  });

  test('private values stay out of tool names, file names, diffs and plans', () => {
    const tool = (name: string, input: unknown) => ({ type: 'tool_use', id: 'c', name, input });
    const out = project('claude', [{
      type: 'assistant', message: {
        role: 'assistant', content: [
          tool('mcp__t5__send', {}), tool('mcp__t7k__send', {}), tool('mcp__board__send', {}),
          tool('Edit', { file_path: 'logs/seat-t5.log', old_string: 't5', new_string: 't55' }),
          tool('TodoWrite', { todos: [{ content: 'Ask t5', status: 'pending' }] }),
        ],
      },
    }], ['t5', 't7k', 'Edit']);
    expect(partsOf(out)).toEqual([
      { kind: 'tool_call', name: 'other', summary: 'other' }, { kind: 'tool_call', name: 'other', summary: 'other' },
      { kind: 'tool_call', name: 'mcp__board__send', summary: 'other' },
      { kind: 'code_change', tool: 'Edit', file: null, diff: '-[private]\n+t55', additions: 1, deletions: 1, truncated: false },
      { kind: 'tool_call', name: 'TodoWrite', summary: 'plan' },
    ]);
    expect(out.activity.map(row => [row.tool, row.file])).toEqual([
      ['other', null], ['other', null], ['mcp__board__send', null], ['Edit', null], ['TodoWrite', null],
    ]);
    expect(out.plan?.steps).toEqual([{ text: 'Ask [private]', status: 'pending' }]);
    page(thread(out));
  });

  const changes = (host: SessionLogHost, rows: readonly unknown[]) => {
    const worker = { ...thread(project(host, rows), 'issue:4358'), host };
    expect(JSON.stringify(worker)).not.toContain('FUCHSIA');
    const decoded = decodeOperatorConversation(JSON.parse(JSON.stringify(page(null, [worker]))));
    expect(decoded.workers).toEqual([worker]);
    expect(worker.messages.map(message => message.id)).toEqual(rows.map((_, index) => `m${index}`));
    return partsOf(worker);
  };
  const omitted = { kind: 'omitted', reason: 'sensitive' } as const;

  test('writes and edits filter each full side with its shared prefix and suffix', () => {
    const block = 'db:\n  password: |\n    FUCHSIA';
    const plain = 'db:\n  color: |\n    FUCHSIA';
    const tool = (name: string, input: object) => ({ type: 'tool_use', name, input: { file_path: 'values.yaml', ...input } });
    expect(changes('claude', [{ type: 'assistant', message: { role: 'assistant', content: [
      tool('Write', { content: block }),
      tool('Edit', { old_string: block, new_string: plain }),
      tool('Edit', { old_string: plain, new_string: block }),
      tool('Edit', { old_string: 'db:\n  password: FUCHSIA', new_string: 'db:\n  color: green' }),
    ] } }])).toEqual([
      omitted, omitted, omitted,
      { kind: 'code_change', tool: 'Edit', file: 'values.yaml', diff: ' db:\n-[withheld]\n+  color: green', additions: 1, deletions: 1, truncated: false },
    ]);
    expect(changes('claude', [{ type: 'assistant', message: { role: 'assistant', content: [
      tool('Edit', { file_path: 'model.py', old_string: 'class Row:', new_string: '@dataclass\nclass Row:' }),
      tool('Write', { file_path: 'print.css', content: '@media print {\n  a { color: red }\n}' }),
    ] } }])).toEqual([
      { kind: 'code_change', tool: 'Edit', file: 'model.py', diff: '+@dataclass\n class Row:', additions: 1, deletions: 0, truncated: false },
      { kind: 'code_change', tool: 'Write', file: 'print.css', diff: '+@media print {\n+  a { color: red }\n+}', additions: 3, deletions: 0, truncated: false },
    ]);
    expect(changes('pi', [{ type: 'message', message: { role: 'assistant', content: [
      { type: 'toolCall', name: 'write', arguments: { path: 'values.yaml', content: block } },
      { type: 'toolCall', name: 'edit', arguments: { path: 'values.yaml', edits: [{ oldText: block, newText: block.replace('FUCHSIA', 'green') }] } },
    ] } }])).toEqual([omitted, omitted]);
  });

  test('patches filter both sides and omit a move when either path carries credentials', () => {
    const patch = (body: string) => '*** Begin Patch\n' + body + '\n*** End Patch';
    const unsafe = [
      '*** Update File: old.yaml\n@@\n db:\n-  password: |\n+  color: |\n     FUCHSIA',
      '*** Update File: new.yaml\n@@\n db:\n-  color: |\n+  password: |\n     FUCHSIA',
      '*** Update File: split.yaml\n@@\n db:\n   password: |\n@@ colors\n-    FUCHSIA\n+    green',
      '*** Update File: heading.yaml\n@@   password: |\n-    FUCHSIA\n+    green',
      '*** Update File: .env\n*** Move to: app.txt\n-COLOR=FUCHSIA',
      '*** Update File: app.txt\n*** Move to: .env\n+COLOR=FUCHSIA',
      '*** Update File: c.txt\n*** Move to: .env\n*** Move to: d.txt\n+COLOR=FUCHSIA',
      '*** Delete File: .env',
    ];
    const update = patch([
      ...unsafe,
      '*** Update File: a.txt', '*** Move to: b.txt', '@@ colors', '-blue', '', '+green',
    ].join('\n'));
    const add = patch('*** Add File: values.yaml\n+db:\n+  password: |\n+    FUCHSIA');
    expect(changes('codex', [
      { type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: update } },
      { type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', arguments: add } },
    ])).toEqual([
      ...unsafe.map(() => omitted),
      { kind: 'code_change', tool: 'apply_patch', file: 'b.txt', diff: '@@ colors\n-blue\n \n+green', additions: 1, deletions: 1, truncated: false },
      omitted,
    ]);
  });

  test('an unbroken run stays out of the quadratic label rule', () => {
    expect(partsOf(said(`Before ${'a-'.repeat(32_000)}`))).toEqual([{ kind: 'text', text: 'Before [data]', truncated: false }]);
  }, 5_000);

  test('keeps ordinary prose, code and repository paths', () => {
    const text = 'Read src/core/operator/conversation.ts (#4358).\n// Keep the order.\nreturn <View>{a / b}</View>;\nimport x from "../../y";\nuse nsh@1.2.3 at ce5151479';
    expect(partsOf(said(text))).toEqual([{ kind: 'text', text, truncated: false }]);
  });
});

describe('conversation page', () => {
  test('large log positions stay exact and identify the same message in activity and plans', () => {
    const entries = new Map<number, ConversationLogMessage>([
      [1_000_000_000, { kind: 'message', role: 'user', at: null, parts: [{ kind: 'text', text: 'Check the board' }] }],
      [1_000_000_100, { kind: 'message', role: 'assistant', at: null, parts: [{
        kind: 'tool_call', name: 'TodoWrite', callId: null, input: { todos: [{ content: 'Read the board', status: 'pending' }] },
      }] }],
    ]);
    const out = projectConversationMessages({ source: 'log', log: { host: 'claude', entries, source_truncated: true } });
    const main = thread(out);
    expect(page(main).orchestrator).toMatchObject({ source_truncated: true, omitted_messages: 0 });
    expect(page(main).orchestrator?.messages.map(message => message.id)).toEqual(['m1000000000', 'm1000000100']);
    expect(out.activity.map(row => row.message_id)).toEqual(['m1000000100']);
    expect(out.plan?.message_id).toBe('m1000000100');
    for (const id of ['m1000000000', 'm999999999', 'm01000000100', 'm9007199254740992']) {
      expect(() => page({ ...main, messages: [out.messages[0]!, { ...out.messages[1]!, id } as ConversationMessageV1] })).toThrow();
    }
  });

  test('a worker report is its own entry with the thread of its mailbox record, in the order of time', () => {
    const say = (at: number | null, text: string): ConversationLogMessage =>
      ({ kind: 'message', role: 'assistant', at, parts: [{ kind: 'text', text }] });
    // The records come newest first.
    const reports = ([['late', 'pr:9', 30], ['done', 'issue:4352:docs', 20], ['early', 'issue:7', 5]] as const)
      .map(([message_id, thread_id, at]) => conversationReport(REPOSITORY, { message_id, thread_id, at }));
    const read = (rows: readonly ConversationLogMessage[], source_truncated = false) => projectConversationMessages(
      { source: 'log', log: { host: 'claude', entries: new Map(rows.map((row, index) => [index + 1, row])), source_truncated } },
      [], undefined, reports);
    const order = (projection: ConversationProjectionV1) => projection.messages.map(message =>
      message.role === 'report' ? [message.thread_id, message.issue] : message.id);
    const [late, done, early] = [
      [conversationThreadId(REPOSITORY, 'pr:9'), null], [conversationThreadId(REPOSITORY, 'issue:4352:docs'), 4352],
      [conversationThreadId(REPOSITORY, 'issue:7'), 7],
    ];
    const rows = [say(10, '#4352 is done, see issue:4352 and thread #7'), say(20, 'Next.'), say(25, 'Wait.')];
    const out = read(rows);
    expect(order(out)).toEqual([early, 'm1', 'm2', done, 'm3', late]);
    // The text of a thread number is only text.
    expect(out.messages[1]).toEqual({ id: 'm1', role: 'assistant', parts: [
      { kind: 'text', text: '#4352 is done, see issue:4352 and thread #7', truncated: false }] });
    expect(page(thread(out)).orchestrator!.messages).toEqual(out.messages);
    // A report older than the part that was read has no place, and an untimed row gives none to any report.
    expect(order(read(rows, true))).toEqual(['m1', 'm2', done, 'm3', late]);
    expect(order(read([...rows, say(null, 'Untimed.')]))).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(order(read([]))).toEqual([early, done, late]);

    const report = reports[0]!.report;
    const shown = (messages: readonly unknown[]) => ({ ...page(thread(said('Hello'))), orchestrator: { ...thread(said('Hello')), messages } });
    for (const messages of [
      [report, report], [{ ...report, issue: 0 }], [{ ...report, thread_id: 'issue:4352' }], [{ ...report, id: 'done' }],
      [{ ...report, message_id: 'done' }], [{ ...report, parts: [] }],
    ]) expect(() => decodeOperatorConversation(shown(messages))).toThrow(/^operator conversation is invalid$/u);
    expect(() => page(null, [{ ...thread(said('Work'), 'issue:7'), messages: [report] }])).toThrow();
  });

  test('caps messages, text and page bytes, and keeps the newest', () => {
    const long = Array.from({ length: 400 }, (_, index) => ({ type: 'assistant', message: { role: 'assistant', content: `${index}\n${'漢字 '.repeat(5000)}` } }));
    const out = project('claude', long);
    expect(out.source_truncated).toBe(false);
    expect(out.messages.at(-1)).toMatchObject({ id: 'm399', parts: [{ truncated: true }] });
    expect(out.messages.length + out.omitted_messages).toBe(400);
    const built = page(thread(out), Array.from({ length: 32 }, (_, index) => thread(out, `issue:${index}`)));
    expect(new TextEncoder().encode(JSON.stringify(built)).length).toBeLessThanOrEqual(CONVERSATION_MAX_BYTES);
    expect([built.orchestrator!, ...built.workers].every(row => row.messages.at(-1)?.id === 'm399')).toBe(true);
    const short = project('claude', Array.from({ length: 250 }, () => ({ type: 'assistant', message: { role: 'assistant', content: 'ok' } })));
    expect([short.messages.length, short.omitted_messages]).toEqual([CONVERSATION_MAX_MESSAGES, 50]);
    // Rows that the page never shows are not omitted messages.
    const hidden = [{ type: 'assistant', message: { role: 'assistant', content: '  ' } },
      { type: 'user', message: { role: 'user', content: '<system-reminder>HIDDEN_REMINDER</system-reminder>' } }];
    const mixed = project('claude', [...Array.from({ length: 30 }, (_, i) => hidden[i % 2]), ...short.messages.map(() => ({
      type: 'assistant', message: { role: 'assistant', content: 'ok' } })), ...Array.from({ length: 50 }, () => ({
      type: 'assistant', message: { role: 'assistant', content: 'ok' } }))]);
    expect([mixed.messages.length, mixed.omitted_messages]).toEqual([CONVERSATION_MAX_MESSAGES, 50]);
  });

  test('the decoder refuses other fields, identities, sources and unfiltered text without quoting them', () => {
    const valid = page(thread(said('Hello')), [thread(said('Work'), 'issue:4358')]);
    expect(decodeOperatorConversation(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
    const main = valid.orchestrator!;
    const { source_truncated, ...missingFlag } = main;
    expect(source_truncated).toBe(false);
    const withText = (text: string) => ({ ...valid, orchestrator: { ...main, messages: [{ id: 'm0', role: 'assistant', parts: [{ kind: 'text', text, truncated: false }] }] } });
    const withDiff = (file: string, diff: string) => ({ ...valid, orchestrator: { ...main, messages: [{ id: 'm0', role: 'assistant', parts: [
      { kind: 'code_change', tool: 'Write', file, diff, additions: diff.split('\n').length, deletions: 0, truncated: false },
    ] }] } });
    const refused: unknown[] = [
      { ...valid, orchestrator: missingFlag }, { ...valid, orchestrator: { ...main, source_truncated: 'false' } },
      { ...valid, orchestrator: { ...main, messages: [], source_truncated: true, availability: { state: 'available', source: 'pane' } } },
      { ...valid, orchestrator: { ...main, messages: [], source_truncated: true, availability: { state: 'unavailable', reason: 'source_unavailable' } } },
      null, { ...valid, repository_id: '123456' }, { ...valid, root: '/Users/synthetic' }, { ...valid, workers: [main] },
      { ...valid, orchestrator: { ...main, session_id: 'native' } }, { ...valid, orchestrator: { ...main, seat_ref: 't7k' } }, { ...valid, orchestrator: { ...main, availability: { state: 'available', source: 'pane' } } },
      { ...valid, orchestrator: { ...main, availability: { state: 'unavailable', reason: 'source_unavailable' } } },
      withText('/Users/synthetic/repo'), withText('API_KEY=SYNTHETIC'), withText('\x1b[31mred'),
      withDiff('values.yaml', '+db:\n[withheld]\n+    FUCHSIA'), withDiff('colors.txt', '+/FUCHSIA'), withDiff('.env', '+COLOR=FUCHSIA'),
      { ...valid, orchestrator: { ...main, messages: [{ id: 'm0', role: 'assistant', parts: [{ kind: 'image', media_type: 'image/png', data: btoa('<svg/>') }] }] } },
    ];
    for (const value of refused) expect(() => decodeOperatorConversation(value)).toThrow(/^operator conversation is invalid$/u);
    const unavailable = { ...main, availability: { state: 'unavailable', reason: 'session_unbound' } as const, messages: [] };
    expect(page(unavailable).orchestrator?.availability).toEqual({ state: 'unavailable', reason: 'session_unbound' });
  });

  test('a binding changes with each part of its identity and names none of them', () => {
    const base = { repository_id: REPOSITORY, registration: 'r1', assignment_id: 'a1', session_id: 's1' };
    const bindings = [base, { ...base, registration: 'r2' }, { ...base, assignment_id: 'a2' }, { ...base, session_id: null }].map(conversationBinding);
    expect(new Set(bindings).size).toBe(4);
    expect(bindings.every(value => /^binding_[0-9a-f]{64}$/u.test(value))).toBe(true);
  });

  test('a stale response changes nothing, and a refusal clears the page', () => {
    const answer: OperatorConversationV1 = page(null);
    const first = beginConversationRequest(createConversationView(REPOSITORY));
    const second = beginConversationRequest(first.view);
    const shown = settleConversationRequest(second.view, second.request, answer);
    expect(shown.conversation).toBe(answer);
    expect(settleConversationRequest(shown, first.request, null)).toBe(shown);

    const pending = beginConversationRequest(shown);
    const back = selectConversationRepository(selectConversationRepository(pending.view, 'repo_fedcba9876543210'), REPOSITORY);
    expect(back.conversation).toBeNull();
    expect(settleConversationRequest(back, pending.request, answer)).toBe(back);

    const other = beginConversationRequest(shown);
    expect(settleConversationRequest(other.view, other.request, null).conversation).toBeNull();
    expect(settleConversationRequest(other.view, other.request, { ...answer, repository_id: 'repo_fedcba9876543210' }).conversation).toBeNull();
  });

  test('sanitizes and strictly validates worker shadow advisories and metrics', () => {
    const item: ConversationAdvisoryItemV1 = {
      advisory_id: 'adv-1',
      observer_model: 'gemini-4-neon-high',
      kind: 'counterexample',
      path: 'src/core/operator/conversation.ts',
      content_digest_short: '0123456789ab',
      invariant: 'Decode fails closed on invalid input',
      trigger: 'Null metrics payload',
      observed: 'Field defaulted to zero',
      applicability: 'superseded',
      delivery: 'pending',
      disposition: 'open',
      created_at: '2026-12-29T03:00:00.000Z',
    };
    const metrics: ConversationAdvisoryMetricsV1 = {
      total: 3, emitted: 1, acknowledged: 0, accepted: 0, superseded_before_delivery: 1, expired_before_delivery: 1,
    };
    const valid = page(thread(said('Hello')), [thread(said('Work'), 'issue:4358', 'log', { advisories: [item], advisory_metrics: metrics })]);
    expect(decodeOperatorConversation(JSON.parse(JSON.stringify(valid)))).toEqual(valid);

    // Control characters, fences, markdown headings, secrets, and private literals never leak.
    const dirty = '## Heading\n```ts\nAPI_KEY=SYNTHETIC native-session /Users/synthetic/repo\n```';
    const clean = projectConversationAdvisoryText(dirty, 160, ['native-session']);
    expect(clean).not.toMatch(/[\r\n\t\x00-\x1f\x7f]/u);
    expect(clean).not.toContain('```');
    expect(clean).not.toContain('## ');
    expect(clean).not.toContain('SYNTHETIC');
    expect(clean).not.toContain('native-session');
    expect(clean).not.toContain('/Users/synthetic');
    expect(projectConversationAdvisoryText('a'.repeat(250), 200)).toBe('[data]');
    expect(projectConversationAdvisoryText('word '.repeat(50), 200).length).toBeLessThanOrEqual(200);
    expect(projectConversationAdvisoryPath('.env')).toBe('[private path]');
    expect(projectConversationAdvisoryPath('src/core/operator/conversation.ts')).toBe('src/core/operator/conversation.ts');

    const withWorker = (advisories: readonly unknown[], advisory_metrics: unknown = metrics) => ({
      ...valid,
      workers: [{ ...valid.workers[0]!, advisories, advisory_metrics }],
    });
    const refused: unknown[] = [
      { ...valid, orchestrator: { ...valid.orchestrator!, advisories: [item] } },
      { ...valid, orchestrator: { ...valid.orchestrator!, advisory_metrics: metrics } },
      withWorker([{ ...item, content_digest_short: 'sha256:0123456789ab' }]),
      withWorker([{ ...item, path: '../secret.ts' }]),
      withWorker([{ ...item, path: '.env' }]),
      withWorker([{ ...item, invariant: 'line1\nline2' }]),
      withWorker([{ ...item, observed: 'API_KEY=SYNTHETIC' }]),
      withWorker([{ ...item, disposition: 'verified' }]),
      withWorker([item, item]),
      withWorker([item], { ...metrics, superseded_before_delivery: 4 }),
      withWorker([item], { ...metrics, extra: 1 }),
    ];
    for (const candidate of refused) {
      expect(() => decodeOperatorConversation(candidate)).toThrow(/^operator conversation is invalid$/u);
    }
    expect(decodeOperatorConversation(withWorker([]))).toBeDefined();

    // Extreme 32-worker pages trim oldest advisories to stay within CONVERSATION_MAX_BYTES while keeping metrics.
    const bulkAdvisories = Array.from({ length: 20 }, (_, i) => ({
      ...item,
      advisory_id: `adv-${i}`,
      created_at: new Date(Date.UTC(2026, 11, 29, 3, 0, i)).toISOString(),
      invariant: 'invariant '.repeat(14).trim(),
      trigger: 'trigger '.repeat(22).trim(),
      observed: 'observed '.repeat(22).trim(),
    }));
    const fullPage = page(
      thread(said('Orchestrator')),
      Array.from({ length: 32 }, (_, i) => thread(said('Work'), `issue:${i + 1}`, 'log', {
        advisories: bulkAdvisories,
        advisory_metrics: { ...metrics, total: 20 },
      })),
    );
    expect(new TextEncoder().encode(JSON.stringify(fullPage)).length).toBeLessThanOrEqual(CONVERSATION_MAX_BYTES);
    expect(fullPage.workers[0]!.advisory_metrics?.total).toBe(20);
    expect(fullPage.workers[0]!.advisories.at(-1)?.advisory_id).toBe('adv-19');
  });
});
