import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { SEAT_MAILBOX_KEY_ENV } from '../../core/board/seats-dispatch/seat-reset';
import { mailboxClientRequest, type MailboxClientResponse } from '../../effects/board/mailbox-client';
import { mailboxClientRequestAsync } from '../hook/mailbox-client-async';
import { orchestratorThreadId } from '../hook/mailbox-orchestrator';
import { MAILBOX_WAKE_MESSAGE } from '../hook/mailbox-wake';
import { repoHarnessPackageVersion } from './version';

const ROLES = ['worker', 'orchestrator', 'gatekeeper'] as const;
const PURPOSES = ['report', 'coordinate', 'review_result', 'feedback'] as const;
const MESSAGE_STATES = ['queued', 'acknowledged', 'processed', 'superseded'] as const;
const CHANNEL_METHOD = 'notifications/claude/channel';

export interface MailboxMcpOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly channelPollMs?: number;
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
    description: 'Send one mailbox message to a recipient seat address.',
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

function keyOf(env: NodeJS.ProcessEnv): string {
  const key = env[SEAT_MAILBOX_KEY_ENV];
  return typeof key === 'string' ? key : '';
}

function stringArg(args: Record<string, unknown>, name: string): string | null {
  const value = args[name];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function callService(env: NodeJS.ProcessEnv, request: Readonly<Record<string, unknown>>): MailboxClientResponse {
  return mailboxClientRequest(env, keyOf(env), request);
}

function toolResult(response: MailboxClientResponse): ToolResult {
  if (!response.ok) return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: response.error }) }], isError: true };
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, result: response.result }) }] };
}

async function callTool(env: NodeJS.ProcessEnv, name: string, rawArgs: Record<string, unknown>): Promise<ToolResult> {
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
    const threadId = role === 'orchestrator' ? orchestratorThreadId() : stringArg(rawArgs, 'thread_id');
    if (repositoryId === null || threadId === null || role === null || purpose === null || body === null
      || !(ROLES as readonly string[]).includes(role) || !(PURPOSES as readonly string[]).includes(purpose)) {
      return toolResult({ ok: false, error: 'mail_request_invalid' });
    }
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

interface ListedMessages { readonly messages: readonly unknown[]; readonly cursor: number }

function parseListed(value: unknown): ListedMessages | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.messages)) return null;
  return {
    messages: record.messages,
    cursor: typeof record.cursor === 'number' && Number.isSafeInteger(record.cursor) ? record.cursor : 0,
  };
}

export function claudeChannelNotification(count: number): { method: string; params: Record<string, unknown> } {
  return {
    method: CHANNEL_METHOD,
    params: {
      content: MAILBOX_WAKE_MESSAGE,
      meta: { messages: String(count) },
    },
  };
}

/** Poll queued mail while the Claude Channel server is connected and emit one wake reminder per new batch. */
function startClaudeChannel(server: Server, env: NodeJS.ProcessEnv, pollMs: number): () => void {
  if (keyOf(env).length === 0) return () => {};
  let cursor = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => { void poll(); }, pollMs);
    timer.unref?.();
  };
  const poll = async () => {
    if (stopped) return;
    const response = await mailboxClientRequestAsync(env, keyOf(env), { op: 'list_messages', state: 'queued', cursor });
    if (response.ok) {
      const listed = parseListed(response.result);
      if (listed !== null) {
        if (listed.messages.length > 0) {
          const next = listed.cursor >= cursor ? listed.cursor : cursor;
          cursor = next;
          try {
            await server.notification(claudeChannelNotification(listed.messages.length) as never);
          } catch {
            // A closed or uninitialized client cannot receive the wake reminder.
          }
        } else if (listed.cursor > cursor) {
          cursor = listed.cursor;
        }
      }
    }
    schedule();
  };
  schedule();
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
  };
}

export function createMailboxMcpServer(options: MailboxMcpOptions = {}): Server {
  const env = options.env ?? process.env;
  const pollMs = options.channelPollMs ?? 750;
  const server = new Server(
    { name: 'repo-harness-mailbox', version: repoHarnessPackageVersion() },
    {
      capabilities: {
        tools: {},
        experimental: { 'claude/channel': {} },
      } as never,
      instructions: 'Manage Supervisor seat mailbox messages. A wake reminder is not a receipt; acknowledge each handled message with mail_ack.',
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    return (await callTool(env, request.params.name, args)) as never;
  });
  let stopChannel: (() => void) | null = null;
  server.oninitialized = () => {
    if (stopChannel === null) stopChannel = startClaudeChannel(server, env, pollMs);
  };
  server.onclose = () => {
    stopChannel?.();
    stopChannel = null;
  };
  return server;
}
