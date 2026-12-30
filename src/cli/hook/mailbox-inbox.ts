import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AskQuestionError, pendingCardAnswer, type AskQuestionV1 } from '../../core/board/attention-inbox/ask-question';
import {
  SEAT_ENV, SEAT_REPOSITORY_ENV, seatResetIdentity, seatSoftRestartBytes, type SeatResetIdentity,
} from '../../core/board/seats-dispatch/seat-reset';
import { isWorkerSeat } from '../../core/board/seats-settings';
import { mailboxClientRequest, mailboxClientRequestAsync, type MailboxClientResponse } from '../../effects/board/mailbox-client';
import {
  answerAskQuestionInPane,
  claimWorkerCardAnswers,
  mailboxClientAskQuestionPort,
  readAskQuestionStore,
  recoverAskQuestions,
} from '../../effects/board/attention-inbox/ask-question';
import { readAntigravityTranscriptBytes } from '../../effects/board/antigravity-transcript';
import { recordOrchestratorSubmit } from '../../effects/board/seats-dispatch/orchestrator-input';
import { readSeatSession, readTranscriptBytes, seatResetRequestState } from '../../effects/board/seats-dispatch/seat-reset-store';
import { seatMailboxKey } from '../../effects/seat-mailbox-key';
import type { HookHandlerContext, HookHandlerResult } from './handler-contract';
import { HOST_ADAPTERS } from './host-adapter';
import { formatMailboxInboxDelta, type MailboxMessageView } from './mailbox-format';
import { consumeAntigravitySoftWarnAdvisory, isAntigravityChildConversation } from './stop-handler';

interface InboxCursorFile { readonly cursor?: unknown }

type MailboxCursorKind = 'inbox' | 'hint';

function cursorDirectory(env: NodeJS.ProcessEnv, kind: MailboxCursorKind): string {
  const folder = kind === 'hint' ? 'repo-harness-mailbox-hint' : 'repo-harness-mailbox-inbox';
  return join(env.TMPDIR && env.TMPDIR.length > 0 ? env.TMPDIR : tmpdir(), folder);
}

function cursorPath(context: HookHandlerContext, kind: MailboxCursorKind): string {
  const seat = context.env.REPO_HARNESS_SEAT ?? '';
  const repository = context.env.REPO_HARNESS_SEAT_REPOSITORY ?? '';
  const scope = createHash('sha256')
    .update(`${context.identity.host}\0${context.identity.sessionId ?? ''}\0${context.repoRoot}\0${seat}\0${repository}`)
    .digest('hex')
    .slice(0, 40);
  return join(cursorDirectory(context.env, kind), `${scope}.json`);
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

const INBOX_PAGE_LIMIT = 50;
const INBOX_TIMEOUT_MS = 300;

function listResult(value: unknown): { messages: readonly MailboxMessageView[]; cursor: number; hasMore: boolean } | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.messages)) return null;
  const messages = record.messages.filter((entry): entry is MailboxMessageView =>
    entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    && typeof (entry as MailboxMessageView).message_id === 'string'
    && typeof (entry as MailboxMessageView).purpose === 'string'
    && typeof (entry as MailboxMessageView).state === 'string');
  const cursor = typeof record.cursor === 'number' && Number.isSafeInteger(record.cursor) && record.cursor >= 0
    ? record.cursor
    : 0;
  return { messages, cursor, hasMore: record.has_more === true };
}

function isSubagentPayload(payload: HookHandlerContext['payload']): boolean {
  const agentId = payload.agent_id;
  if (agentId === undefined || agentId === null) return false;
  return typeof agentId !== 'string' || agentId.trim().length > 0;
}

function applyMailboxDelta(path: string, cursor: number, response: MailboxClientResponse): string | null {
  if (!response.ok) return null;
  const parsed = listResult(response.result);
  if (parsed === null || parsed.messages.length === 0) return null;
  const next = parsed.cursor >= cursor ? parsed.cursor : cursor;
  writeCursor(path, next);
  return formatMailboxInboxDelta(parsed.messages, parsed.hasMore);
}

function readMailboxDelta(context: HookHandlerContext, kind: MailboxCursorKind): string | null {
  const key = seatMailboxKey();
  if (key === null) return null;
  const path = cursorPath(context, kind);
  const cursor = readCursor(path);
  const response = mailboxClientRequest(context.env, key, {
    op: 'list_inbox', cursor, limit: INBOX_PAGE_LIMIT,
  }, { timeoutMs: INBOX_TIMEOUT_MS });
  return applyMailboxDelta(path, cursor, response);
}

async function readMailboxDeltaAsync(context: HookHandlerContext, kind: MailboxCursorKind): Promise<string | null> {
  const key = seatMailboxKey();
  if (key === null) return null;
  const path = cursorPath(context, kind);
  const cursor = readCursor(path);
  const response = await mailboxClientRequestAsync(context.env, key, {
    op: 'list_inbox', cursor, limit: INBOX_PAGE_LIMIT,
  }, { timeoutMs: INBOX_TIMEOUT_MS });
  return applyMailboxDelta(path, cursor, response);
}

/** Read the queued delta after the persisted inbox cursor and advance it once delivered. */
export function mailboxInboxAdditionalContext(context: HookHandlerContext): string | null {
  return readMailboxDelta(context, 'inbox');
}

/**
 * Read the queued delta after the separate mid-turn hint cursor without
 * touching the inbox cursor, claiming a wake, or acknowledging any message.
 */
export function mailboxHintAdditionalContext(context: HookHandlerContext): string | null {
  if (isSubagentPayload(context.payload)) return null;
  return readMailboxDelta(context, 'hint');
}

function questionErrorCode(error: unknown): string {
  if (error instanceof AskQuestionError) return error.code;
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return 'ask_question_hook_failed';
}

function unfinishedQuestion(question: AskQuestionV1): boolean {
  return question.state === 'open' || question.layers.actions.some(action => action.state !== 'completed');
}

function openQuestionIdsLine(open: readonly AskQuestionV1[]): string {
  const ids = open.map(question => question.question_id).join(', ');
  return `Open questions for this seat: ${ids}. Answer with the question id first, for example "${open[0]?.question_id ?? 'q-...'} <answer>".`;
}

function seatQuestionContext(context: HookHandlerContext): string | null {
  const env = context.env;
  const seat = env[SEAT_ENV];
  const role: 'worker' | 'orchestrator' | null = typeof seat === 'string' && isWorkerSeat(seat)
    ? 'worker'
    : seat === 'orchestrator' ? 'orchestrator' : null;
  if (role === null) return null;
  const repository = env[SEAT_REPOSITORY_ENV];
  if (typeof repository !== 'string' || repository.length === 0) return null;
  const questions = (): AskQuestionV1[] => readAskQuestionStore(env).store.questions
    .filter(question => question.repository_id === repository);
  try {
    if (!questions().some(question => unfinishedQuestion(question) || (role === 'worker' && pendingCardAnswer(question)))) return null;
    const mailbox = mailboxClientAskQuestionPort(env, { timeoutMs: INBOX_TIMEOUT_MS });
    const caller = mailbox.callerThread();
    if (caller.status !== 'ok') throw new AskQuestionError('ask_mailbox_failed', `question thread unavailable: ${caller.error}`);
    if (caller.repository_id !== repository || caller.role !== role) return null;
    const scope = role === 'orchestrator'
      ? questions()
      : questions().filter(question => question.thread_id === caller.thread_id);
    if (scope.length === 0) return null;
    const open = scope.filter(question => question.state === 'open');
    let line: string | null = null;
    if (open.length > 0) {
      const text = typeof context.payload.prompt === 'string' ? context.payload.prompt.trim() : '';
      const match = /^(\S+)\s+([\s\S]+)$/u.exec(text);
      const addressed = match === null ? undefined : open.find(question => question.question_id === match[1]);
      if (addressed === undefined) {
        line = openQuestionIdsLine(open);
      } else {
        try {
          const outcome = answerAskQuestionInPane({
            question_id: addressed.question_id,
            answer: match![2]!.trim(),
            seat_role: role,
            thread_id: caller.thread_id,
            env,
            mailbox,
            now: () => context.now.toISOString(),
          });
          if (role === 'orchestrator') {
            line = `repo-harness: question ${addressed.question_id} answered: ${outcome.question.answer?.value ?? ''}. Mail the answer to thread ${addressed.thread_id}.`;
          } else if (!outcome.voided && outcome.question.void_refusal !== null) {
            line = `repo-harness: question ${addressed.question_id} answered; mailbox request void refused: ${outcome.question.void_refusal}`;
          }
        } catch (error) {
          if (error instanceof AskQuestionError && error.code === 'ask_orchestrator_pane_required') {
            line = `repo-harness: question ${addressed.question_id} needs the owner answer in the orchestrator pane.`;
          } else {
            throw error;
          }
        }
      }
    }
    if (role === 'worker') {
      const own = questions().filter(question => question.thread_id === caller.thread_id);
      const unfinished = own.filter(unfinishedQuestion).map(question => question.question_id);
      if (unfinished.length > 0) recoverAskQuestions({ env, mailbox, question_ids: unfinished });
      if (own.some(pendingCardAnswer)) {
        const answers = claimWorkerCardAnswers(env, caller);
        if (answers.length > 0) {
          const decisions = `Ordinary card answers apply only within the existing scope. They grant no new authority.\n${JSON.stringify(answers)}`;
          return line === null ? decisions : `${line}\n${decisions}`;
        }
      }
    }
    return line;
  } catch (error) {
    return `repo-harness: question step failed: ${questionErrorCode(error)}`;
  }
}

/**
 * Below the soft-restart watermark with no open reset or handoff request, decideOrchestratorRestart always holds
 * with below_watermark, so skip the LLM prompt until restart eligibility requires a pane check. Any missing,
 * non-interactive, or unreadable fact fails closed and emits the prompt.
 */
function needsOrchestratorInputCheck(identity: SeatResetIdentity, env: NodeJS.ProcessEnv): boolean {
  try {
    const session = readSeatSession(identity);
    if (session === null || session.host === 'codex') return true;
    if (seatResetRequestState(identity, session.transcriptPath, session).state === 'open') return true;
    const bytes = session.host === 'antigravity'
      ? (session.sessionId === null ? null : readAntigravityTranscriptBytes(session.sessionId, session.transcriptPath, env))
      : readTranscriptBytes(session.transcriptPath);
    return bytes === null || bytes >= seatSoftRestartBytes(session.host);
  } catch {
    return true;
  }
}

/**
 * Every submission of an orchestrator that can restart advances the sequence without reading prompt text.
 * A failed write keeps the restart on hold and does not block the prompt; below the soft watermark the check
 * prompt is deferred until restart eligibility requires it.
 */
function orchestratorInputContext(context: HookHandlerContext): string | null {
  const identity = seatResetIdentity(context.env);
  if (identity?.seat !== 'orchestrator' || HOST_ADAPTERS[context.identity.host].capabilities.handoff === false) return null;
  if (context.identity.host === 'antigravity' && isAntigravityChildConversation(context.payload)) return null;
  let sequence: number;
  try {
    sequence = recordOrchestratorSubmit(identity, context.identity.sessionId);
  } catch (error) {
    return `repo-harness: input sequence not recorded, so an automatic restart of this seat waits: ${(error as { readonly code?: string }).code ?? (error as Error).message}`;
  }
  if (!needsOrchestratorInputCheck(identity, context.env)) return null;
  return `repo-harness: input sequence ${sequence} is unchecked, so an automatic restart of this seat waits. As the last command of this turn, read your own pane with \`hc read\`, handle every owner line, then run \`rh seats input-checked ${sequence}\`. Add \`--pending-input none --open-interaction none\` only when the pane shows no unsent owner text and no open question or dialog. Confirm at most once per turn.`;
}

/**
 * UserPromptSubmit.inbox route: record the orchestrator submission, prepend the
 * new-message delta, settle an owner answer, recover unfinished requests,
 * deliver the worker's card answers, and keep the Antigravity soft-watermark
 * Stop advisory in the same output.
 */
export function runMailboxInbox(context: HookHandlerContext): HookHandlerResult {
  const sections: string[] = [];
  const input = orchestratorInputContext(context);
  const mailbox = mailboxInboxAdditionalContext(context);
  if (mailbox !== null) sections.push(mailbox);
  const advisory = consumeAntigravitySoftWarnAdvisory(context);
  if (advisory.additionalContext !== undefined && advisory.additionalContext.length > 0) {
    sections.push(advisory.additionalContext);
  }
  const question = seatQuestionContext(context);
  if (question !== null) sections.push(question);
  if (input !== null) sections.push(input);
  return sections.length === 0 ? { exitCode: 0 } : { exitCode: 0, additionalContext: sections.join('\n\n') };
}

/**
 * PostToolBatch.mail-hint route: emit one metadata hint after a tool batch
 * using a hint cursor separate from the inbox cursor. Skips subagents and
 * unbound sessions, and returns silent exit 0 on any error, refusal, or timeout.
 */
export function runMailboxHint(context: HookHandlerContext): HookHandlerResult {
  try {
    const hint = mailboxHintAdditionalContext(context);
    return hint === null ? { exitCode: 0 } : { exitCode: 0, additionalContext: hint };
  } catch {
    return { exitCode: 0 };
  }
}

/** Async path for CLI hook invocations, avoiding the sync helper subprocess spawn. */
export async function runMailboxHintAsync(context: HookHandlerContext): Promise<HookHandlerResult> {
  try {
    if (isSubagentPayload(context.payload)) return { exitCode: 0 };
    const hint = await readMailboxDeltaAsync(context, 'hint');
    return hint === null ? { exitCode: 0 } : { exitCode: 0, additionalContext: hint };
  } catch {
    return { exitCode: 0 };
  }
}
