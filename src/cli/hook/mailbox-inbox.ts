import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SEAT_MAILBOX_KEY_ENV } from '../../core/board/seats-dispatch/seat-reset';
import { mailboxClientRequest } from '../../effects/board/mailbox-client';
import type { HookHandlerContext, HookHandlerResult } from './handler-contract';
import { formatMailboxInboxDelta, type MailboxMessageView } from './mailbox-format';
import { consumeAntigravitySoftWarnAdvisory } from './stop-handler';

interface InboxCursorFile { readonly cursor?: unknown }

function cursorDirectory(env: NodeJS.ProcessEnv): string {
  return join(env.TMPDIR && env.TMPDIR.length > 0 ? env.TMPDIR : tmpdir(), 'repo-harness-mailbox-inbox');
}

function cursorPath(context: HookHandlerContext): string {
  const seat = context.env.REPO_HARNESS_SEAT ?? '';
  const repository = context.env.REPO_HARNESS_SEAT_REPOSITORY ?? '';
  const scope = createHash('sha256')
    .update(`${context.identity.host}\0${context.identity.sessionId ?? ''}\0${context.repoRoot}\0${seat}\0${repository}`)
    .digest('hex')
    .slice(0, 40);
  return join(cursorDirectory(context.env), `${scope}.json`);
}

function readCursor(path: string): number {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) return 0;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as InboxCursorFile;
    return typeof parsed.cursor === 'number' && Number.isSafeInteger(parsed.cursor) && parsed.cursor >= 0 ? parsed.cursor : 0;
  } catch {
    return 0;
  }
}

function writeCursor(path: string, cursor: number): void {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, `${JSON.stringify({ cursor })}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    try { unlinkSync(temporary); } catch {}
  }
}

function listResult(value: unknown): { messages: readonly MailboxMessageView[]; cursor: number } | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.messages)) return null;
  const messages = record.messages.filter((entry): entry is MailboxMessageView =>
    entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    && typeof (entry as MailboxMessageView).message_id === 'string'
    && typeof (entry as MailboxMessageView).body === 'string'
    && typeof (entry as MailboxMessageView).purpose === 'string'
    && typeof (entry as MailboxMessageView).state === 'string');
  const cursor = typeof record.cursor === 'number' && Number.isSafeInteger(record.cursor) && record.cursor >= 0
    ? record.cursor
    : 0;
  return { messages, cursor };
}

/** Read the queued delta after the persisted cursor and advance it once delivered. */
export function mailboxInboxAdditionalContext(context: HookHandlerContext): string | null {
  const key = context.env[SEAT_MAILBOX_KEY_ENV];
  if (typeof key !== 'string' || key.length === 0) return null;
  const path = cursorPath(context);
  const cursor = readCursor(path);
  const response = mailboxClientRequest(context.env, key, { op: 'list_messages', state: 'queued', cursor });
  if (!response.ok) return null;
  const parsed = listResult(response.result);
  if (parsed === null) return null;
  if (parsed.messages.length > 0) {
    const next = parsed.cursor >= cursor ? parsed.cursor : cursor;
    writeCursor(path, next);
    return formatMailboxInboxDelta(parsed.messages);
  }
  if (parsed.cursor > cursor) writeCursor(path, parsed.cursor);
  return null;
}

/**
 * UserPromptSubmit.inbox route: prepend the new-message delta and keep the
 * Antigravity soft-watermark Stop advisory in the same output.
 */
export function runMailboxInbox(context: HookHandlerContext): HookHandlerResult {
  const sections: string[] = [];
  const mailbox = mailboxInboxAdditionalContext(context);
  if (mailbox !== null) sections.push(mailbox);
  const advisory = consumeAntigravitySoftWarnAdvisory(context);
  if (advisory.additionalContext !== undefined && advisory.additionalContext.length > 0) {
    sections.push(advisory.additionalContext);
  }
  return sections.length === 0 ? { exitCode: 0 } : { exitCode: 0, additionalContext: sections.join('\n\n') };
}
