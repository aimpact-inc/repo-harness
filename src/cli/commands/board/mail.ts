import { randomUUID } from 'node:crypto';
import { Command, InvalidArgumentError } from 'commander';
import { MESSAGE_STATES, ORCHESTRATOR_THREAD_ID, PURPOSES, ROLES } from '../../../core/board/mailbox';
import { mailboxClientRequest, type MailboxClientResponse } from '../../../effects/board/mailbox-client';
import { declareCommandEnvironment } from '../../installer/command-environment';
import { formatMailboxMessage, type MailboxMessageView } from '../../hook/mailbox-format';
import { seatMailboxKey } from '../../../effects/seat-mailbox-key';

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

function respond(response: MailboxClientResponse, json: boolean | undefined, format: (result: unknown) => string): void {
  if (!response.ok) return fail(response.error);
  if (json === true) {
    process.stdout.write(`${JSON.stringify({ ok: true, result: response.result })}\n`);
    return;
  }
  process.stdout.write(`${format(response.result)}\n`);
}

function request(env: NodeJS.ProcessEnv, payload: Readonly<Record<string, unknown>>): MailboxClientResponse {
  return mailboxClientRequest(env, seatMailboxKey() ?? '', payload);
}

function messageList(value: unknown): { messages: readonly MailboxMessageView[]; cursor: number } | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.messages)) return null;
  const messages = record.messages.filter((entry): entry is MailboxMessageView =>
    entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    && typeof (entry as MailboxMessageView).message_id === 'string');
  return {
    messages,
    cursor: typeof record.cursor === 'number' ? record.cursor : 0,
  };
}

function messageOne(value: unknown): MailboxMessageView | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return typeof record.message_id === 'string' && typeof record.body === 'string' ? record as unknown as MailboxMessageView : null;
}

export function buildMailCommand(): Command {
  const mail = declareCommandEnvironment(new Command('mail'), 'local')
    .description('Serve the Supervisor seat mailbox, and read, send and acknowledge its messages');

  declareCommandEnvironment(mail.command('serve'), 'local')
    .description('Run the Supervisor mailbox service in the foreground until SIGINT or SIGTERM')
    .action(async () => {
      const { runMailboxDaemon } = await import('../../../effects/board/mailbox-daemon');
      await runMailboxDaemon(process.env);
    });

  declareCommandEnvironment(mail.command('read'), 'local')
    .description('Read one message or list new queued messages for this seat')
    .argument('[message-id]', 'Read one message by its ID')
    .option('--cursor <n>', 'List messages after this sequence cursor', parseNonNegativeInteger)
    .option('--state <state>', `Filter by message state (${MESSAGE_STATES.join(', ')})`, parseChoice(MESSAGE_STATES, 'state'))
    .option('--all', 'List every message state')
    .option('--json', 'Print the service result as one JSON line')
    .action((messageId: string | undefined, options: { cursor?: number; state?: string; all?: boolean; json?: boolean }) => {
      if (messageId !== undefined) {
        respond(request(process.env, { op: 'read', message_id: messageId }), options.json, value => {
          const message = messageOne(value);
          return message === null ? JSON.stringify(value) : formatMailboxMessage(message);
        });
        return;
      }
      const payload: Record<string, unknown> = { op: 'list_messages' };
      if (options.cursor !== undefined) payload.cursor = options.cursor;
      if (options.all !== true) payload.state = options.state ?? 'queued';
      else if (options.state !== undefined) payload.state = options.state;
      respond(request(process.env, payload), options.json, value => {
        const list = messageList(value);
        if (list === null) return JSON.stringify(value);
        if (list.messages.length === 0) return 'No new messages';
        return list.messages.map(formatMailboxMessage).join('\n');
      });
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

  return mail;
}
