import { randomUUID } from 'node:crypto';
import { Command, InvalidArgumentError } from 'commander';
import { isMailboxMessageId, MESSAGE_STATES, ORCHESTRATOR_THREAD_ID, PURPOSES, ROLES } from '../../../core/board/mailbox';
import { isRecord } from '../../../core/evidence/is-record';
import { mailboxClientRequest, mailboxClientRequestAsync, type MailboxClientResponse } from '../../../effects/board/mailbox-client';
import type { MailboxMessageRecord, MailboxReadMessageRecord } from '../../../effects/board/mailbox-store';
import { declareCommandEnvironment } from '../../installer/command-environment';
import { formatMailboxMessage, type MailboxReadView } from '../../hook/mailbox-format';
import { seatMailboxKey } from '../../../effects/seat-mailbox-key';
import { registerMailMatch } from './bbs';

const PROCESS_ERRORS = new Set([
  'mail_caller_unbound', 'mail_scope_denied', 'mail_state_transition_refused', 'mail_request_invalid',
  'mail_message_id_invalid', 'mail_assignment_not_current', 'mail_service_error',
  'mailbox_daemon_unavailable', 'mailbox_client_timeout',
]);

function parseNonNegativeInteger(value: string): number {
  if (!/^(0|[1-9][0-9]*)$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new InvalidArgumentError('cursor must be a non-negative integer');
  }
  return Number(value);
}

function parseChoice<T extends string>(values: readonly T[], flag: string): (value: string) => T {
  return (value: string) => {
    if (!(values as readonly string[]).includes(value)) throw new InvalidArgumentError(`${flag} must be one of ${values.join(', ')}`);
    return value as T;
  };
}

function fail(error: string): void {
  process.stderr.write(`${error}\n`);
  process.exitCode = 1;
}

function printResult<T>(result: T, json: boolean | undefined, format: (result: T) => string): void {
  if (json === true) {
    process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
    return;
  }
  process.stdout.write(`${format(result)}\n`);
}

function respond(response: MailboxClientResponse, json: boolean | undefined, format: (result: unknown) => string): void {
  if (!response.ok) return fail(response.error);
  printResult(response.result, json, format);
}

function request(env: NodeJS.ProcessEnv, payload: Readonly<Record<string, unknown>>): MailboxClientResponse {
  return mailboxClientRequest(env, seatMailboxKey() ?? '', payload);
}

function messageOne(value: unknown): MailboxReadMessageRecord | MailboxMessageRecord | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return typeof record.message_id === 'string' && typeof record.body === 'string'
    ? value as MailboxReadMessageRecord | MailboxMessageRecord
    : null;
}

// Full service records retain session evidence for recovery. Both CLI output modes use the recipient fields only.
function readView(value: unknown): MailboxReadView | null {
  const message = messageOne(value);
  if (message === null || !('sender_role' in message) || !('sender_thread_id' in message)) return null;
  const { seq, message_id, sender_assignment_id, sender_role, sender_thread_id, recipient, purpose, body, state, created_at } = message;
  return { seq, message_id, sender_assignment_id, sender_role, sender_thread_id, recipient, purpose, body, state, created_at };
}

function messageList(value: unknown): { messages: readonly MailboxReadView[]; cursor: number } | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.messages) || typeof record.cursor !== 'number') return null;
  const messages: MailboxReadView[] = [];
  for (const entry of record.messages) {
    const message = readView(entry);
    if (message === null) return null;
    messages.push(message);
  }
  return { messages, cursor: record.cursor };
}

export function buildMailCommand(): Command {
  const mail = declareCommandEnvironment(new Command('mail'), 'local')
    .description('Read, send, acknowledge and mark Supervisor seat mailbox messages as processed');

  registerMailMatch(mail);
  declareCommandEnvironment(mail.command('read'), 'local')
    .description('Read one message or list new queued messages for this seat')
    .argument('[message-id]', 'Read one message by its ID')
    .option('--cursor <n>', 'List messages after this sequence cursor', parseNonNegativeInteger)
    .option('--state <state>', `Filter by message state (${MESSAGE_STATES.join(', ')})`, parseChoice(MESSAGE_STATES, 'state'))
    .option('--all', 'List every message state')
    .option('--json', 'Print the service result as one JSON line')
    .action((messageId: string | undefined, options: { cursor?: number; state?: string; all?: boolean; json?: boolean }) => {
      if (messageId !== undefined) {
        const response = request(process.env, { op: 'read', message_id: messageId });
        if (!response.ok) return fail(response.error);
        const message = readView(response.result);
        if (message === null) return fail('mailbox_client_failed');
        return printResult(message, options.json, formatMailboxMessage);
      }
      const payload: Record<string, unknown> = { op: 'list_messages' };
      if (options.cursor !== undefined) payload.cursor = options.cursor;
      if (options.all !== true) payload.state = options.state ?? 'queued';
      else if (options.state !== undefined) payload.state = options.state;
      const response = request(process.env, payload);
      if (!response.ok) return fail(response.error);
      const list = messageList(response.result);
      if (list === null) return fail('mailbox_client_failed');
      printResult(list, options.json, ({ messages }) =>
        messages.length === 0 ? 'No new messages' : messages.map(formatMailboxMessage).join('\n'));
    });

  declareCommandEnvironment(mail.command('send'), 'local')
    .description('Send one mailbox message to a recipient seat address')
    .requiredOption('--repository-id <id>', 'Recipient repository ID')
    .option('--thread-id <id>', 'Recipient thread ID; must be omitted for the orchestrator role')
    .requiredOption('--role <role>', `Recipient role (${ROLES.join(', ')})`, parseChoice(ROLES, 'role'))
    .requiredOption('--purpose <purpose>', `Message purpose (${PURPOSES.join(', ')})`, parseChoice(PURPOSES, 'purpose'))
    .requiredOption('--body <text>', 'Message body')
    .option('--message-id <id>', 'Idempotency message ID; defaults to a fresh UUID')
    .option('--json', 'Print the service result as one JSON line')
    .action((options: {
      repositoryId: string; threadId?: string; role: string; purpose: string; body: string; messageId?: string; json?: boolean;
    }) => {
      if (options.role === 'orchestrator' && options.threadId !== undefined) {
        fail('mail_request_invalid');
        return;
      }
      const threadId = options.role === 'orchestrator' ? ORCHESTRATOR_THREAD_ID : options.threadId;
      if (threadId === undefined || threadId.length === 0) {
        fail('thread_id_required');
        return;
      }
      respond(request(process.env, {
        op: 'send',
        message_id: options.messageId ?? randomUUID(),
        recipient: { repository_id: options.repositoryId, thread_id: threadId, role: options.role },
        purpose: options.purpose,
        body: options.body,
      }), options.json, value => {
        const message = messageOne(value);
        return message === null ? JSON.stringify(value) : formatMailboxMessage(message);
      });
    });

  declareCommandEnvironment(mail.command('send-pm'), 'local')
    .description('Send a report to the activated logical PM inbox (no seat/session required)')
    .requiredOption('--repository-id <id>', 'Recipient project repository ID')
    .requiredOption('--purpose <purpose>', 'report (worker) or review_result (gatekeeper)', parseChoice(['report','review_result'] as const, 'purpose'))
    .requiredOption('--body <text>', 'Message body')
    .option('--message-id <id>', 'Idempotency message ID; defaults to a fresh UUID')
    .option('--json', 'Print the service result as one JSON line')
    .action((options: { repositoryId: string; purpose: string; body: string; messageId?: string; json?: boolean }) => {
      respond(request(process.env, { op: 'send_pm', repository_id: options.repositoryId, message_id: options.messageId ?? randomUUID(),
        purpose: options.purpose, body: options.body }), options.json, value => {
        const result = isRecord(value) ? value : null;
        return result && typeof result.message_id === 'string' ? `${result.message_id} ${String(result.state)} to PM inbox` : JSON.stringify(value);
      });
    });

  declareCommandEnvironment(mail.command('ack'), 'local')
    .description('Acknowledge receipt of one mailbox message')
    .argument('<message-id>', 'Message ID to acknowledge')
    .option('--json', 'Print the service result as one JSON line')
    .action((messageId: string, options: { json?: boolean }) => {
      respond(request(process.env, { op: 'acknowledge', message_id: messageId }), options.json, value => {
        const message = messageOne(value);
        return message === null ? JSON.stringify(value) : `${message.message_id} acknowledged`;
      });
    });

  declareCommandEnvironment(mail.command('processed'), 'local')
    .description('Mark an acknowledged message of the current orchestrator assignment as handled')
    .argument('<message-id>', 'ID of the message you handled')
    .option('--json', 'Print the processing receipt as one JSON line')
    .addHelpText('after', '\nIf the outcome is uncertain, check it with rh mail read <message-id>.')
    .exitOverride()
    .configureOutput({ outputError: (_error, write) => write('Usage: rh mail processed <message-id> [--json]\n') })
    .action(async (messageId: string, options: { json?: boolean }) => {
      if (!isMailboxMessageId(messageId)) return fail('mail_message_id_invalid');
      const key = seatMailboxKey();
      if (key === null) return fail('mail_caller_unbound');
      let response: MailboxClientResponse;
      try {
        response = await mailboxClientRequestAsync(process.env, key, { op: 'process_message', message_id: messageId });
      } catch {
        return fail('mailbox_client_failed');
      }
      if (!response.ok) return fail(PROCESS_ERRORS.has(response.error) ? response.error : 'mailbox_client_failed');
      const { result } = response;
      if (!isRecord(result) || result.message_id !== messageId || result.state !== 'processed') {
        return fail('mailbox_client_failed');
      }
      printResult({ message_id: result.message_id, state: result.state }, options.json,
        receipt => `${receipt.message_id} ${receipt.state}`);
    });

  return mail;
}
