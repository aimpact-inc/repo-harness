import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import { ADVISORY_ACK_DISPOSITIONS, isAdvisoryId } from '../../../core/board/advisory';
import { formatShadowAdvisoryErrorDetail, ShadowAdvisoryError } from '../../../core/board/shadow-advisory-config';
import { isMailboxMessageId, MESSAGE_STATES, ORCHESTRATOR_THREAD_ID, PURPOSES, ROLES } from '../../../core/board/mailbox';
import { isRecord } from '../../../core/evidence/is-record';
import { mailboxClientRequest, mailboxClientRequestAsync, type MailboxClientResponse } from '../../../effects/board/mailbox-client';
import type { MailboxMessageRecord, MailboxReadMessageRecord } from '../../../effects/board/mailbox-store';
import { runShadowAdvisoryObserver } from '../../../effects/board/shadow-advisory-observer';
import { readShadowAdvisoryConfig, writeShadowAdvisoryConfig } from '../../../effects/board/shadow-advisory-store';
import { isSeatContext, readSupervisorKey, SupervisorStartError } from '../../../effects/board/supervisor-start';
import { declareCommandEnvironment } from '../../installer/command-environment';
import { formatMailboxMessage, type MailboxReadView } from '../../hook/mailbox-format';
import { gitToplevel } from '../../../effects/git/runner';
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

  const advisories = declareCommandEnvironment(mail.command('advisories'), 'local')
    .description('Claim current code-anchored advisories, acknowledge one advisory, or manage opt-in shadow observation')
    .option('--ack <id>', 'Advisory ID to acknowledge')
    .option('--disposition <disposition>', `Optional disposition (${ADVISORY_ACK_DISPOSITIONS.join(', ')})`, parseChoice(ADVISORY_ACK_DISPOSITIONS, 'disposition'))
    .option('--json', 'Print the service result as one JSON line')
    .action((options: { ack?: string; disposition?: string; json?: boolean }) => {
      if (options.ack === undefined) {
        if (options.disposition !== undefined) return fail('mail_request_invalid');
        const worktreeRoot = gitToplevel(process.cwd(), 3_000);
        const payload = worktreeRoot !== null && isAbsolute(worktreeRoot) && !worktreeRoot.includes('\0')
          ? { op: 'claim_advisories', worktree_root: worktreeRoot }
          : { op: 'claim_advisories' };
        respond(request(process.env, payload), options.json, value => {
          if (!isRecord(value)) return JSON.stringify(value);
          return typeof value.rendered_context === 'string' && value.rendered_context.length > 0
            ? value.rendered_context
            : 'No advisories';
        });
        return;
      }
      if (!isAdvisoryId(options.ack)) return fail('mail_request_invalid');
      const payload: Record<string, unknown> = { op: 'ack_advisory', advisory_id: options.ack };
      if (options.disposition !== undefined) payload.disposition = options.disposition;
      respond(request(process.env, payload), options.json, value => {
        if (!isRecord(value) || typeof value.advisory_id !== 'string' || typeof value.delivery !== 'string') {
          return JSON.stringify(value);
        }
        const suffix = typeof value.disposition === 'string' && value.disposition !== 'open' ? ` (${value.disposition})` : '';
        return `${value.advisory_id} ${value.delivery}${suffix}`;
      });
    });

  const collectPrefixes = (value: string, previous: string[] = []) => [...previous, value];
  const parsePositiveInt = (flag: string) => (value: string): number => {
    if (!/^[1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new InvalidArgumentError(`${flag} must be a positive integer`);
    }
    return Number(value);
  };
  const failShadowError = (error: unknown): void => {
    if (error instanceof ShadowAdvisoryError || error instanceof SupervisorStartError) {
      const detail = error instanceof ShadowAdvisoryError ? formatShadowAdvisoryErrorDetail(error.message) : null;
      return fail(detail && detail !== error.code ? `${error.code}: ${detail}` : error.code);
    }
    throw error;
  };
  const rejectAckOptions = (options: { ack?: string; disposition?: string }): boolean => {
    if (options.ack !== undefined || options.disposition !== undefined) {
      fail('mail_request_invalid');
      return true;
    }
    return false;
  };

  advisories.command('enable')
    .description('Enable opt-in shadow advisory observation for this repository')
    .option('--model <observer-model>', 'Observer model identifier')
    .option('--include <prefix>', 'Include relative source directory prefix (repeatable)', collectPrefixes)
    .option('--exclude <prefix>', 'Exclude relative directory prefix (repeatable)', collectPrefixes)
    .option('--json', 'Print the config state as one JSON line')
    .action((_options: unknown, command: Command) => {
      const options = command.optsWithGlobals<{
        ack?: string;
        disposition?: string;
        model?: string;
        include?: string[];
        exclude?: string[];
        json?: boolean;
      }>();
      if (rejectAckOptions(options)) return;
      try {
        const result = writeShadowAdvisoryConfig({
          repoRoot: process.cwd(),
          enabled: true,
          observerModel: options.model,
          includePrefixes: options.include,
          excludePrefixes: options.exclude,
        });
        printResult(result, options.json, value => `enabled (${value.config.observer_model})`);
      } catch (error) {
        failShadowError(error);
      }
    });

  advisories.command('disable')
    .description('Disable opt-in shadow advisory observation for this repository')
    .option('--json', 'Print the config state as one JSON line')
    .action((_options: unknown, command: Command) => {
      const options = command.optsWithGlobals<{ ack?: string; disposition?: string; json?: boolean }>();
      if (rejectAckOptions(options)) return;
      try {
        const result = writeShadowAdvisoryConfig({ repoRoot: process.cwd(), enabled: false });
        printResult(result, options.json, () => 'disabled');
      } catch (error) {
        failShadowError(error);
      }
    });

  advisories.command('status')
    .description('Inspect opt-in shadow advisory configuration and optional Supervisor metrics')
    .option('--repository-id <id>', 'Repository identifier for Supervisor advisory metrics')
    .option('--assignment <assignment-id>', 'Worker assignment identifier for Supervisor advisory metrics')
    .option('--json', 'Print status and optional metrics as one JSON line')
    .action((_options: unknown, command: Command) => {
      const options = command.optsWithGlobals<{
        ack?: string;
        disposition?: string;
        repositoryId?: string;
        assignment?: string;
        json?: boolean;
      }>();
      if (rejectAckOptions(options)) return;
      const wantsMetrics = options.repositoryId !== undefined || options.assignment !== undefined;
      if (wantsMetrics && (options.repositoryId === undefined || options.assignment === undefined)) {
        return fail('mail_request_invalid');
      }
      try {
        const state = readShadowAdvisoryConfig(process.cwd());
        if (!wantsMetrics) {
          printResult(state, options.json, value => value.config.enabled ? `enabled (${value.config.observer_model})` : 'disabled');
          return;
        }
        if (isSeatContext(process.env)) return fail('shadow_advisory_caller_forbidden');
        const supervisorKey = readSupervisorKey(process.env);
        if (supervisorKey === null) return fail('supervisor_key_unreadable');
        const response = mailboxClientRequest(process.env, supervisorKey, {
          op: 'read_advisories',
          repository_id: options.repositoryId,
          assignment_id: options.assignment,
        });
        if (!response.ok) return fail(response.error);
        const combined: Record<string, unknown> = { ...state, ...(isRecord(response.result) ? response.result : {}) };
        printResult(combined, options.json, value => {
          const metrics = isRecord(value.metrics) ? JSON.stringify(value.metrics) : '{}';
          return `${state.config.enabled ? 'enabled' : 'disabled'} ${metrics}`;
        });
      } catch (error) {
        failShadowError(error);
      }
    });

  advisories.command('observe')
    .description('Run the opt-in local shadow advisory observer for one worker assignment')
    .requiredOption('--repository-id <id>', 'Repository identifier')
    .requiredOption('--assignment <assignment-id>', 'Target worker assignment identifier')
    .option('--worktree <path>', 'Target worktree directory (defaults to current directory)')
    .option('--spec <path>', 'Optional absolute path to specification markdown')
    .option('--model <observer-model>', 'Override observer model identifier')
    .option('--watch', 'Watch continuously until interrupted or --max-runs completes')
    .option('--poll-ms <ms>', 'Polling interval in milliseconds for --watch', parsePositiveInt('--poll-ms'))
    .option('--max-runs <n>', 'Maximum observer runs before exiting', parsePositiveInt('--max-runs'))
    .option('--force', 'Run even when repository opt-in state is disabled')
    .option('--json', 'Print the run summary as one JSON line')
    .action(async (_options: unknown, command: Command) => {
      const options = command.optsWithGlobals<{
        ack?: string;
        disposition?: string;
        repositoryId: string;
        assignment: string;
        worktree?: string;
        spec?: string;
        model?: string;
        watch?: boolean;
        pollMs?: number;
        maxRuns?: number;
        force?: boolean;
        json?: boolean;
      }>();
      if (rejectAckOptions(options)) return;
      const controller = new AbortController();
      const abort = () => controller.abort();
      process.once('SIGINT', abort);
      process.once('SIGTERM', abort);
      try {
        const result = await runShadowAdvisoryObserver({
          worktreeRoot: options.worktree ?? process.cwd(),
          repositoryId: options.repositoryId,
          assignmentId: options.assignment,
          specPath: options.spec,
          observerModel: options.model,
          watch: options.watch === true,
          pollMs: options.pollMs,
          maxRuns: options.maxRuns,
          force: options.force === true,
          signal: controller.signal,
        });
        printResult(result, options.json, value => `${value.status} runs=${value.runs} failed=${value.failed_runs} skipped=${value.skipped_unchanged} submitted=${value.submitted} dedup=${value.deduplicated}`);
      } catch (error) {
        failShadowError(error);
      } finally {
        process.removeListener('SIGINT', abort);
        process.removeListener('SIGTERM', abort);
      }
    });

  return mail;
}
