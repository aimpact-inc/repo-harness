import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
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

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SERVER_INSTRUCTIONS = 'Manage Supervisor seat mailbox messages. A wake reminder is not a receipt; acknowledge each handled message with mail_ack.';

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Lightweight MCP JSON-RPC 2.0 handler for the three mailbox tools. Avoiding
 * `@modelcontextprotocol/sdk` keeps each per-seat resident MCP proxy under
 * ~12 MB RSS instead of ~53 MB.
 */
export function handleMailboxMcpLine(env: NodeJS.ProcessEnv, line: string): string | null {
  const trimmed = line.trim();
  if (trimmed === '') return null;
  let message: unknown;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  if (!isPlainObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    if (isPlainObject(message) && Object.hasOwn(message, 'id')) {
      const id = typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null;
      return JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } });
    }
    return null;
  }
  // JSON-RPC notifications omit `id` and expect no reply.
  if (!Object.hasOwn(message, 'id')) return null;
  const id = typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null;
  const params = isPlainObject(message.params) ? message.params : {};
  switch (message.method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' && params.protocolVersion.length > 0
        ? params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
      return JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requested,
          capabilities: { tools: {} },
          serverInfo: { name: 'repo-harness-mailbox', version },
          instructions: SERVER_INSTRUCTIONS,
        },
      });
    }
    case 'ping':
      return JSON.stringify({ jsonrpc: '2.0', id, result: {} });
    case 'tools/list':
      return JSON.stringify({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const args = isPlainObject(params.arguments) ? params.arguments : {};
      return JSON.stringify({ jsonrpc: '2.0', id, result: callTool(env, name, args) });
    }
    default:
      return JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }
}

export async function startMailboxMcpStdio(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await new Promise<void>((resolve) => {
    const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
    reader.on('line', (line) => {
      const reply = handleMailboxMcpLine(env, line);
      if (reply !== null) process.stdout.write(`${reply}\n`);
    });
    reader.once('close', () => resolve());
  });
}
