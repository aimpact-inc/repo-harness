import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { version } from '../../../../package.json';
import { MESSAGE_STATES, ORCHESTRATOR_THREAD_ID, PURPOSES, ROLES } from '../../../core/board/mailbox';
import { mailboxClientRequest, type MailboxClientResponse } from '../../../effects/board/mailbox-client';
import { seatMailboxKey } from '../../../effects/seat-mailbox-key';

export interface MailboxMcpOptions {
  readonly env?: NodeJS.ProcessEnv;
}

interface ToolResult {
  readonly content: Array<{ readonly type: 'text'; readonly text: string }>;
  readonly isError?: boolean;
}

const TOOLS = [
  {
    name: 'mail_read',
    description: 'Read one mailbox message by id, or list queued messages for this seat.',
    inputSchema: {
      type: 'object',
      properties: {
        message_id: { type: 'string' },
        cursor: { type: 'integer', minimum: 0 },
        state: { type: 'string', enum: [...MESSAGE_STATES] },
        all: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mail_send',
    description: 'Send one mailbox message to a recipient seat address. The orchestrator role always uses its one thread and refuses a thread argument.',
    inputSchema: {
      type: 'object',
      properties: {
        repository_id: { type: 'string' },
        thread_id: { type: 'string' },
        role: { type: 'string', enum: [...ROLES] },
        purpose: { type: 'string', enum: [...PURPOSES] },
        body: { type: 'string' },
        message_id: { type: 'string' },
      },
      required: ['repository_id', 'role', 'purpose', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'mail_send_pm',
    description: 'Send a report to the activated logical PM inbox. No native seat or session.',
    inputSchema: { type: 'object', properties: { repository_id: { type: 'string' }, purpose: { type: 'string', enum: ['report','review_result'] },
      body: { type: 'string' }, message_id: { type: 'string' } }, required: ['repository_id','purpose','body'], additionalProperties: false },
  },
  {
    name: 'mail_ack',
    description: 'Acknowledge receipt of one mailbox message.',
    inputSchema: {
      type: 'object',
      properties: { message_id: { type: 'string' } },
      required: ['message_id'],
      additionalProperties: false,
    },
  },
] as const;

function keyOf(): string {
  return seatMailboxKey() ?? '';
}

function stringArg(args: Record<string, unknown>, name: string): string | null {
  const value = args[name];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function callService(env: NodeJS.ProcessEnv, request: Readonly<Record<string, unknown>>): MailboxClientResponse {
  return mailboxClientRequest(env, keyOf(), request);
}

function toolResult(response: MailboxClientResponse): ToolResult {
  if (!response.ok) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: response.error }) }], isError: true };
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, result: response.result }) }] };
}

function callTool(env: NodeJS.ProcessEnv, name: string, rawArgs: Record<string, unknown>): ToolResult {
  if (name === 'mail_ack') {
    const messageId = stringArg(rawArgs, 'message_id');
    if (messageId === null) return toolResult({ ok: false, error: 'mail_request_invalid' });
    return toolResult(callService(env, { op: 'acknowledge', message_id: messageId }));
  }
  if (name === 'mail_send_pm') {
    const repositoryId = stringArg(rawArgs, 'repository_id'), purpose = stringArg(rawArgs, 'purpose'), body = stringArg(rawArgs, 'body');
    if (repositoryId === null || body === null || (purpose !== 'report' && purpose !== 'review_result')) return toolResult({ ok: false, error: 'mail_request_invalid' });
    return toolResult(callService(env, { op: 'send_pm', repository_id: repositoryId, purpose, body,
      message_id: stringArg(rawArgs, 'message_id') ?? randomUUID() }));
  }
  if (name === 'mail_send') {
    const repositoryId = stringArg(rawArgs, 'repository_id');
    const role = stringArg(rawArgs, 'role');
    const purpose = stringArg(rawArgs, 'purpose');
    const body = stringArg(rawArgs, 'body');
    if (repositoryId === null || role === null || purpose === null || body === null
      || !(ROLES as readonly string[]).includes(role) || !(PURPOSES as readonly string[]).includes(purpose)) {
      return toolResult({ ok: false, error: 'mail_request_invalid' });
    }
    const threadArg = Object.hasOwn(rawArgs, 'thread_id');
    const threadId = role === 'orchestrator'
      ? (threadArg ? null : ORCHESTRATOR_THREAD_ID)
      : stringArg(rawArgs, 'thread_id');
    if (threadId === null) return toolResult({ ok: false, error: 'mail_request_invalid' });
    const messageId = stringArg(rawArgs, 'message_id') ?? randomUUID();
    return toolResult(callService(env, {
      op: 'send',
      message_id: messageId,
      recipient: { repository_id: repositoryId, thread_id: threadId, role },
      purpose,
      body,
    }));
  }
  if (name === 'mail_read') {
    const messageId = stringArg(rawArgs, 'message_id');
    if (messageId !== null) return toolResult(callService(env, { op: 'read', message_id: messageId }));
    const payload: Record<string, unknown> = { op: 'list_messages' };
    if (typeof rawArgs.cursor === 'number' && Number.isSafeInteger(rawArgs.cursor) && rawArgs.cursor >= 0) payload.cursor = rawArgs.cursor;
    if (rawArgs.all !== true) {
      const state = stringArg(rawArgs, 'state') ?? 'queued';
      if (!(MESSAGE_STATES as readonly string[]).includes(state)) return toolResult({ ok: false, error: 'mail_request_invalid' });
      payload.state = state;
    }
    return toolResult(callService(env, payload));
  }
  return toolResult({ ok: false, error: 'mail_request_invalid' });
}

export function createMailboxMcpServer(options: MailboxMcpOptions = {}): Server {
  const env = options.env ?? process.env;
  const server = new Server(
    { name: 'repo-harness-mailbox', version },
    {
      capabilities: { tools: {} },
      instructions: 'Manage Supervisor seat mailbox messages. A wake reminder is not a receipt; acknowledge each handled message with mail_ack.',
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    return callTool(env, request.params.name, args) as never;
  });
  return server;
}

export async function startMailboxMcpStdio(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const server = createMailboxMcpServer({ env });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
