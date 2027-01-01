import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256Hex } from '../../../core/evidence/sha256';
import { isRecord } from '../../../core/evidence/is-record';
import {
  ASK_DELIVERY_PENDING_REASONS,
  ASK_QUESTION_KIND,
  ASK_QUESTION_PROTOCOL,
  ASK_QUESTION_STORE_KIND,
  ASK_QUESTION_STORE_PROTOCOL,
  AskQuestionError,
  answerQuestionFromCard,
  answerLogicalQuestion,
  questionFingerprint,
  questionCard,
  type LogicalQuestionDecision,
  answerQuestionInPane,
  answeredReportNeedsClose,
  createAskQuestion,
  isQuestionBoundary,
  isQuestionIdentifier,
  observeAskQuestionDelivery,
  observeAskQuestionWake,
  pendingCardAnswer,
  planAskQuestionRecovery,
  renderAskQuestionMailBody,
  workerPaneMayAnswer,
  type AskQuestionActionEvidenceV1,
  type AskQuestionActionKindV1,
  type AskQuestionActionV1,
  type AskQuestionAnswerSource,
  type AskQuestionAnswerResultV1,
  type AskQuestionLayersV1,
  type AskQuestionMessageObservationV1,
  type AskQuestionRecoveryEffectV1,
  type AskQuestionStoreV1,
  type AskQuestionV1,
  type AskQuestionWakeObservationV1,
  type QuestionBoundaryV1,
  type QuestionChoiceV1,
} from '../../../core/board/attention-inbox/ask-question';
import {
  ORCHESTRATOR_THREAD_ID,
  nextMailboxActionState,
  type MailboxActionState,
  type MailboxMessageState,
  type MailboxWakeState,
} from '../../../core/board/mailbox';
import { publishFileByRename } from '../../atomic-append';
import { mailboxClientRequest } from '../mailbox-client';
import { acquireExclusiveDirectoryLock } from '../../locking/exclusive-directory-lock';
import { repoHarnessHome } from '../../repo-harness-home';
import { seatMailboxKey } from '../../seat-mailbox-key';

const STORE_FILENAME = 'ask-questions.json';
const LOCK_FILENAME = 'ask-questions.json.lock';

export type AskMailboxCallResultV1 =
  | { readonly status: 'ok'; readonly message_state?: MailboxMessageState }
  | { readonly status: 'explicit_failure'; readonly error: string }
  | { readonly status: 'unknown'; readonly error: string };

export type AskCallerThreadResultV1 =
  | { readonly status: 'ok'; readonly repository_id: string; readonly thread_id: string; readonly role?: string }
  | { readonly status: 'explicit_failure'; readonly error: string }
  | { readonly status: 'unknown'; readonly error: string };

export interface AskQuestionMailboxPortV1 {
  send(input: { readonly question: AskQuestionV1; readonly message_id: string; readonly body: string }): AskMailboxCallResultV1;
  voidRequest(input: { readonly question: AskQuestionV1; readonly message_id: string }): AskMailboxCallResultV1;
  acknowledgeRequest(input: { readonly question: AskQuestionV1; readonly message_id: string }): AskMailboxCallResultV1;
  inspect(input: { readonly question: AskQuestionV1; readonly message_id: string }): AskQuestionMessageObservationV1;
  callerThread(): AskCallerThreadResultV1;
}

export interface AskQuestionWakePortV1 {
  inspect(input: { readonly question: AskQuestionV1; readonly wake_id: string }): AskQuestionWakeObservationV1;
  recheck(input: { readonly question: AskQuestionV1; readonly wake_id: string; readonly message_id: string }): AskQuestionWakeObservationV1;
}

/** Durable question state lives under `<repo-harness-home>/board/`, outside the mailbox directory. */
export function askQuestionStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(repoHarnessHome(env), 'board', STORE_FILENAME);
}

function emptyStore(): AskQuestionStoreV1 {
  return Object.freeze({
    protocol: ASK_QUESTION_STORE_PROTOCOL,
    kind: ASK_QUESTION_STORE_KIND,
    questions: Object.freeze([]),
  });
}

function assertSafeStorePath(path: string): void {
  const dir = dirname(path);
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat !== undefined && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) {
    throw new AskQuestionError('ask_store_failed', `question store directory is not a regular directory: ${dir}`);
  }
  const fileStat = lstatSync(path, { throwIfNoEntry: false });
  if (fileStat !== undefined && (!fileStat.isFile() || fileStat.isSymbolicLink())) {
    throw new AskQuestionError('ask_store_failed', `question store path is not a regular file: ${path}`);
  }
}

const MESSAGE_STATES: readonly MailboxMessageState[] = ['queued', 'acknowledged', 'processed', 'superseded'];
const WAKE_STATES: readonly MailboxWakeState[] = ['pending', 'sent', 'held', 'unavailable'];
const ACTION_STATES: readonly MailboxActionState[] = ['pending', 'running', 'completed', 'outcome_unknown'];
const ACTION_KINDS: readonly AskQuestionActionKindV1[] = ['send_question', 'void_request'];
const ANSWER_SOURCES: readonly AskQuestionAnswerSource[] = ['pane', 'card', 'pm', 'owner'];

function decodeChoice(value: unknown): QuestionChoiceV1 {
  if (!isRecord(value) || !isQuestionIdentifier(value.id) || typeof value.label !== 'string') {
    throw new AskQuestionError('ask_store_invalid', 'question store holds an invalid choice');
  }
  return Object.freeze({ id: value.id, label: value.label });
}

function decodeAction(value: unknown): AskQuestionActionV1 {
  if (!isRecord(value)
    || typeof value.action_id !== 'string'
    || !ACTION_KINDS.includes(value.kind as AskQuestionActionKindV1)
    || !ACTION_STATES.includes(value.state as MailboxActionState)) {
    throw new AskQuestionError('ask_store_invalid', 'question store holds an invalid action');
  }
  return Object.freeze({
    action_id: value.action_id,
    kind: value.kind as AskQuestionActionKindV1,
    state: value.state as MailboxActionState,
  });
}

function decodeLayers(value: unknown): AskQuestionLayersV1 {
  if (!isRecord(value) || !isRecord(value.message) || !isRecord(value.wake) || !Array.isArray(value.actions)) {
    throw new AskQuestionError('ask_store_invalid', 'question store holds invalid state layers');
  }
  const { message, wake, actions } = value;
  const recovery = message.recovery;
  if (typeof message.message_id !== 'string'
    || !MESSAGE_STATES.includes(message.state as MailboxMessageState)
    || (recovery === 'replacement_ready'
      ? message.state !== 'superseded' || wake.submission_unknown
      : recovery !== undefined && !ASK_DELIVERY_PENDING_REASONS.some(reason => reason === recovery))
    || typeof wake.wake_id !== 'string'
    || (wake.submission_unknown !== undefined && wake.submission_unknown !== true)
    || !WAKE_STATES.includes(wake.state as MailboxWakeState)) {
    throw new AskQuestionError('ask_store_invalid', 'question store holds invalid message or wake state');
  }
  return Object.freeze({
    message: Object.freeze({
      message_id: message.message_id,
      state: message.state as MailboxMessageState,
      ...(recovery !== undefined && { recovery: recovery as AskQuestionLayersV1['message']['recovery'] }),
    }),
    wake: Object.freeze({
      wake_id: wake.wake_id,
      state: wake.state as MailboxWakeState,
      ...(wake.submission_unknown ? { submission_unknown: true as const } : {}),
    }),
    actions: Object.freeze(actions.map(decodeAction)),
  });
}

function decodeQuestion(value: unknown): AskQuestionV1 {
  if (!isRecord(value)
    || value.protocol !== ASK_QUESTION_PROTOCOL
    || value.kind !== ASK_QUESTION_KIND
    || !isQuestionIdentifier(value.question_id)
    || (value.delivery !== undefined && value.delivery !== 'pm_inbox')
    || typeof value.repository_id !== 'string'
    || typeof value.thread_id !== 'string'
    || (value.issue !== null && !Number.isSafeInteger(value.issue))
    || typeof value.question !== 'string'
    || !isQuestionBoundary(value.boundary)
    || !Array.isArray(value.choices)
    || (value.state !== 'open' && value.state !== 'answered')
    || typeof value.created_at !== 'string'
    || (value.void_refusal !== null && typeof value.void_refusal !== 'string')) {
    throw new AskQuestionError('ask_store_invalid', 'question store holds an invalid question');
  }
  const choices = Object.freeze(value.choices.map(decodeChoice));
  let answer: AskQuestionV1['answer'] = null;
  if (value.answer !== null) {
    if (!isRecord(value.answer)
      || !ANSWER_SOURCES.includes(value.answer.source as AskQuestionAnswerSource)
      || typeof value.answer.value !== 'string'
      || typeof value.answer.answered_at !== 'string'
      || (value.answer.choice_id !== undefined && (typeof value.answer.choice_id !== 'string' || !choices.some(choice=>choice.id===(value.answer as Record<string,unknown>).choice_id)))
      || ((value.answer.source==='pm'||value.answer.source==='owner') && value.delivery!=='pm_inbox')
      || (value.answer.source==='pm' && value.boundary!=='ordinary')
      || (value.answer.inbox_claimed !== undefined && (value.answer.source !== 'card' || value.answer.inbox_claimed !== true))) {
      throw new AskQuestionError('ask_store_invalid', 'question store holds an invalid answer');
    }
    const choiceId = value.answer.value;
    if (value.answer.source === 'card' && (value.boundary !== 'ordinary' || !choices.some(choice => choice.id === choiceId))) {
      throw new AskQuestionError('ask_store_invalid', 'question store holds an invalid card choice');
    }
    answer = Object.freeze({
      source: value.answer.source as AskQuestionAnswerSource,
      value: value.answer.value,
      answered_at: value.answer.answered_at,
      ...(typeof value.answer.choice_id==='string' && {choice_id:value.answer.choice_id}),
      ...(value.answer.inbox_claimed && { inbox_claimed: true as const }),
    });
  }
  if ((value.state === 'answered') !== (answer !== null)) {
    throw new AskQuestionError('ask_store_invalid', 'question store holds a question with mismatched answer state');
  }
  return Object.freeze({
    protocol: ASK_QUESTION_PROTOCOL,
    kind: ASK_QUESTION_KIND,
    question_id: value.question_id,
    ...(value.delivery === 'pm_inbox' && { delivery: value.delivery }),
    repository_id: value.repository_id,
    thread_id: value.thread_id,
    issue: value.issue as number | null,
    question: value.question,
    boundary: value.boundary as QuestionBoundaryV1,
    choices,
    state: value.state,
    created_at: value.created_at,
    answer,
    void_refusal: value.void_refusal as string | null,
    layers: decodeLayers(value.layers),
  });
}

export interface AskQuestionStoreReadV1 {
  readonly path: string;
  readonly exists: boolean;
  readonly store: AskQuestionStoreV1;
}

export function readAskQuestionStoreAtPath(path: string): AskQuestionStoreReadV1 {
  assertSafeStorePath(path);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { path, exists: false, store: emptyStore() };
    }
    throw new AskQuestionError('ask_store_failed', `failed to read question store at ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AskQuestionError('ask_store_invalid', `question store at ${path} is not valid JSON`);
  }
  if (!isRecord(parsed)
    || parsed.protocol !== ASK_QUESTION_STORE_PROTOCOL
    || parsed.kind !== ASK_QUESTION_STORE_KIND
    || !Array.isArray(parsed.questions)) {
    throw new AskQuestionError('ask_store_invalid', `question store at ${path} has an invalid shape`);
  }
  const questions = parsed.questions.map(decodeQuestion);
  if (new Set(questions.map(question => question.question_id)).size !== questions.length) {
    throw new AskQuestionError('ask_store_invalid', `question store at ${path} repeats a question id`);
  }
  return Object.freeze({
    path,
    exists: true,
    store: Object.freeze({
      protocol: ASK_QUESTION_STORE_PROTOCOL,
      kind: ASK_QUESTION_STORE_KIND,
      questions: Object.freeze(questions),
    }),
  });
}

export function readAskQuestionStore(env: NodeJS.ProcessEnv = process.env): AskQuestionStoreReadV1 {
  return readAskQuestionStoreAtPath(askQuestionStorePath(env));
}

function writeAskQuestionStoreAtPath(path: string, store: AskQuestionStoreV1): void {
  assertSafeStorePath(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  publishFileByRename(path, Buffer.from(`${JSON.stringify(store, null, 2)}\n`, 'utf8'), temporary);
}

function withQuestionStore<T>(
  env: NodeJS.ProcessEnv,
  mutate: (store: AskQuestionStoreV1, path: string) => { readonly store: AskQuestionStoreV1; readonly value: T },
  waitTimeoutMs?: number,
): T {
  const path = askQuestionStorePath(env);
  assertSafeStorePath(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let lock;
  try {
    lock = acquireExclusiveDirectoryLock(realpathSync(dirname(path)), LOCK_FILENAME, { waitTimeoutMs });
  } catch (error) {
    throw new AskQuestionError('ask_store_failed', `cannot lock question store at ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    lock.assertOwned();
    const current = readAskQuestionStoreAtPath(path);
    const next = mutate(current.store, path);
    if (next.store !== current.store) writeAskQuestionStoreAtPath(path, next.store);
    return next.value;
  } finally {
    lock.release();
  }
}

/** Read existing questions under their writer lock; the callback must be synchronous and read-only on this store. */
export function withAskQuestionSnapshot<T>(env:NodeJS.ProcessEnv,read:(store:AskQuestionStoreV1)=>T):T {
  return withQuestionStore(env,store=>({store,value:read(store)}),1);
}

/** Claim the entire thread's pending choices under the same lock as first-answer settlement. */
export function claimWorkerCardAnswers(
  env: NodeJS.ProcessEnv,
  caller: Extract<AskCallerThreadResultV1, { status: 'ok' }>,
): readonly { readonly question_id: string; readonly choice_id: string }[] {
  if (caller.role !== 'worker') return [];
  return withQuestionStore(env, store => {
    const answers: { question_id: string; choice_id: string }[] = [];
    const questions = store.questions.map(question => {
      if (question.repository_id !== caller.repository_id || question.thread_id !== caller.thread_id) return question;
      const answer = pendingCardAnswer(question);
      if (answer === null) return question;
      answers.push({ question_id: question.question_id, choice_id: answer.value });
      return { ...question, answer: { ...answer, inbox_claimed: true as const } };
    });
    return { store: answers.length ? { ...store, questions } : store, value: answers };
  });
}

function replaceQuestion(store: AskQuestionStoreV1, question: AskQuestionV1): AskQuestionStoreV1 {
  return Object.freeze({
    ...store,
    questions: Object.freeze(store.questions.map(candidate => candidate.question_id === question.question_id ? question : candidate)),
  });
}

function findQuestion(store: AskQuestionStoreV1, questionId: string): AskQuestionV1 {
  const question = store.questions.find(candidate => candidate.question_id === questionId);
  if (question === undefined) {
    throw new AskQuestionError('ask_question_not_found', `open question ${questionId} does not exist`);
  }
  return question;
}

function setActionState(
  question: AskQuestionV1,
  actionId: string,
  state: MailboxActionState,
): AskQuestionV1 {
  return Object.freeze({
    ...question,
    layers: Object.freeze({
      ...question.layers,
      actions: Object.freeze(question.layers.actions.map(action => (
        action.action_id === actionId ? Object.freeze({ ...action, state }) : action
      ))),
    }),
  });
}

function setMessageState(question: AskQuestionV1, state: MailboxMessageState): AskQuestionV1 {
  return Object.freeze({
    ...question,
    layers: Object.freeze({
      ...question.layers,
      message: Object.freeze({ message_id: question.layers.message.message_id, state }),
    }),
  });
}

function updateQuestionById(
  env: NodeJS.ProcessEnv,
  questionId: string,
  update: (question: AskQuestionV1) => AskQuestionV1,
): AskQuestionV1 {
  return withQuestionStore(env, (store) => {
    const current = findQuestion(store, questionId);
    const next = update(current);
    return { store: replaceQuestion(store, next), value: next };
  });
}

function safeMailboxCall(call: () => AskMailboxCallResultV1): AskMailboxCallResultV1 {
  try {
    return call();
  } catch (error) {
    return { status: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }
}

function observeForRecovery(
  mailbox: AskQuestionMailboxPortV1,
  question: AskQuestionV1,
): AskQuestionMessageObservationV1 {
  try {
    const message = question.layers.message;
    if (question.state === 'open' && message.recovery === 'replacement_ready') {
      // The Supervisor checked the terminal report. A new sender can only act on its own thread.
      const caller = mailbox.callerThread();
      if (caller.status !== 'ok' || caller.role !== 'worker'
        || caller.repository_id !== question.repository_id || caller.thread_id !== question.thread_id) {
        return { status: 'unknown' };
      }
      return { status: 'observed', state: message.state };
    }
    return mailbox.inspect({ question, message_id: question.layers.message.message_id });
  } catch {
    return { status: 'unknown' };
  }
}

function safeWakeInspect(wake: AskQuestionWakePortV1, question: AskQuestionV1): AskQuestionWakeObservationV1 {
  try {
    return wake.inspect({ question, wake_id: question.layers.wake.wake_id });
  } catch {
    return { status: 'unknown' };
  }
}

function safeWakeRecheck(
  wake: AskQuestionWakePortV1,
  question: AskQuestionV1,
): AskQuestionWakeObservationV1 {
  try {
    return wake.recheck({
      question,
      wake_id: question.layers.wake.wake_id,
      message_id: question.layers.message.message_id,
    });
  } catch {
    return { status: 'unknown' };
  }
}

function settleActionAfterCall(
  question: AskQuestionV1,
  actionId: string,
  result: AskMailboxCallResultV1,
): AskQuestionV1 {
  if (result.status === 'ok' && result.message_state !== undefined) {
    const next = setActionState(question, actionId, 'completed');
    return setMessageState(next, result.message_state);
  }
  if (result.status === 'explicit_failure') {
    const unknown = nextMailboxActionState('running', 'unconfirmed') ?? 'outcome_unknown';
    const target = unknown === 'outcome_unknown' ? nextMailboxActionState(unknown, 'verified_not_run') : null;
    return setActionState(question, actionId, target ?? 'pending');
  }
  return setActionState(question, actionId, nextMailboxActionState('running', 'unconfirmed') ?? 'outcome_unknown');
}

function executeMailboxAction(
  env: NodeJS.ProcessEnv,
  effect: Exclude<AskQuestionRecoveryEffectV1, { kind: 'recheck_wake' }>,
  mailbox: AskQuestionMailboxPortV1,
  closeAs: 'sender' | 'recipient' = 'sender',
): AskQuestionV1 | null {
  const { question_id: questionId, action_id: actionId, message_id: messageId, kind } = effect;
  const running = withQuestionStore(env, store => {
    const question = findQuestion(store, questionId);
    const action = question.layers.actions.find(candidate => candidate.action_id === actionId);
    if (question.layers.message.message_id !== messageId || action?.state !== 'pending' || action.kind !== kind
      || question.state !== (kind === 'send_question' ? 'open' : 'answered')) {
      return { store, value: null };
    }
    const next = setActionState(question, actionId, 'running');
    return { store: replaceQuestion(store, next), value: next };
  });
  if (running === null) return null;
  const request = { question: running, message_id: messageId };
  const result = safeMailboxCall(() => {
    if (kind === 'send_question') return mailbox.send({ ...request, body: renderAskQuestionMailBody(running) });
    return closeAs === 'recipient' ? mailbox.acknowledgeRequest(request) : mailbox.voidRequest(request);
  });
  return updateQuestionById(env, questionId, question => {
    // Another recovery can settle this delivery or advance to its successor during the call.
    if (question.layers.message.message_id !== messageId
      || !question.layers.actions.some(action => action.action_id === actionId && action.state === 'running')) return question;
    if (question.state !== running.state && result.status === 'ok' && result.message_state !== undefined) {
      return setActionState(question, actionId, 'completed');
    }
    if (kind === 'void_request' && result.status === 'explicit_failure' && result.error === 'mail_scope_denied') {
      return refuseVoid(question, result.error);
    }
    return settleActionAfterCall(question, actionId, result);
  });
}

function refuseVoid(question: AskQuestionV1, error: string): AskQuestionV1 {
  const voidActionId = question.layers.actions.find(action => action.kind === 'void_request')?.action_id;
  return Object.freeze({
    ...question,
    void_refusal: error,
    layers: Object.freeze({
      ...question.layers,
      actions: Object.freeze(question.layers.actions.filter(action => action.action_id !== voidActionId)),
    }),
  });
}

function closeAnsweredQuestion(
  env: NodeJS.ProcessEnv,
  question: AskQuestionV1,
  mailbox: AskQuestionMailboxPortV1,
  closeAs: 'sender' | 'recipient',
): AskQuestionV1 {
  const action = question.layers.actions.find(candidate => candidate.kind === 'void_request');
  if (action?.state !== 'pending') return question;
  return executeMailboxAction(env, {
    kind: 'void_request',
    question_id: question.question_id,
    message_id: question.layers.message.message_id,
    action_id: action.action_id,
  }, mailbox, closeAs) ?? readQuestion(env, question.question_id);
}

export interface AskQuestionAnswerOutcomeV1 {
  readonly outcome: 'answered' | 'already_answered';
  readonly question: AskQuestionV1;
  readonly voided: boolean;
}

export interface OpenAskQuestionInputV1 {
  readonly question: string;
  readonly delivery?: 'pm_inbox';
  readonly boundary: QuestionBoundaryV1;
  readonly choices?: readonly QuestionChoiceV1[];
  readonly issue?: number | null;
  readonly repository_id: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly mailbox: AskQuestionMailboxPortV1;
  readonly now?: () => string;
  readonly question_id?: string;
}

const SHORT_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

function shortQuestionId(): string {
  const bytes = randomBytes(5);
  let id = 'q-';
  for (const byte of bytes) id += SHORT_ID_ALPHABET[byte % SHORT_ID_ALPHABET.length]!;
  return id;
}

/**
 * Record an open question durably, then mail its designated recipient once.
 * A crash before or during the send leaves the open question for recovery; the message id is deterministic.
 */
export function openAskQuestion(input: OpenAskQuestionInputV1): AskQuestionV1 {
  const env = input.env ?? process.env;
  const now = input.now ?? (() => new Date().toISOString());
  const caller = input.mailbox.callerThread();
  if (caller.status !== 'ok') {
    throw new AskQuestionError('ask_mailbox_failed', `question thread unavailable: ${caller.error}`);
  }
  if (input.delivery === 'pm_inbox' && caller.role !== 'worker') {
    throw new AskQuestionError('ask_question_invalid', 'logical PM questions require a current worker assignment');
  }
  if (caller.repository_id !== input.repository_id) {
    throw new AskQuestionError('ask_question_invalid', `repository ${input.repository_id} does not match the caller assignment`);
  }
  const question = withQuestionStore(env, (store) => {
    let questionId = input.question_id;
    if (questionId === undefined) {
      do { questionId = shortQuestionId(); } while (store.questions.some(candidate => candidate.question_id === questionId));
    } else if (store.questions.some(candidate => candidate.question_id === questionId)) {
      throw new AskQuestionError('ask_question_invalid', `question ${questionId} already exists`);
    }
    const created = createAskQuestion({
      question_id: questionId,
      ...(input.delivery && { delivery: input.delivery }),
      repository_id: caller.repository_id,
      thread_id: caller.thread_id,
      issue: input.issue ?? null,
      question: input.question,
      boundary: input.boundary,
      choices: input.choices ?? [],
      created_at: now(),
    });
    return {
      store: Object.freeze({ ...store, questions: Object.freeze([...store.questions, created]) }),
      value: created,
    };
  });
  const sendAction = question.layers.actions.find(action => action.kind === 'send_question');
  if (sendAction === undefined) throw new AskQuestionError('ask_question_invalid', 'question has no send action');
  const sent = executeMailboxAction(env, {
    kind: 'send_question',
    question_id: question.question_id,
    message_id: question.layers.message.message_id,
    action_id: sendAction.action_id,
  }, input.mailbox) ?? readQuestion(env, question.question_id);
  const finalSend = sent.layers.actions.find(action => action.action_id === sendAction.action_id);
  if (finalSend?.state !== 'completed') {
    throw new AskQuestionError(
      'ask_mailbox_failed',
      `question ${question.question_id} is recorded, but mail delivery failed (${finalSend?.state ?? 'unknown'})`,
    );
  }
  return sent;
}

export interface AnswerAskQuestionInPaneInputV1 {
  readonly question_id: string;
  readonly answer: string;
  readonly seat_role: 'worker' | 'orchestrator';
  readonly thread_id: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly mailbox: AskQuestionMailboxPortV1;
  readonly now?: () => string;
}

/**
 * Answer an open question from the worker pane or the orchestrator pane.
 * A worker pane settles only an ordinary question on its own thread and voids the sender request.
 * The orchestrator pane settles any open question of its repository and acknowledges the recipient request.
 * The first answer wins through the store lock; later answers keep the recorded answer.
 */
export function answerAskQuestionInPane(input: AnswerAskQuestionInPaneInputV1): AskQuestionAnswerOutcomeV1 {
  const env = input.env ?? process.env;
  const now = input.now ?? (() => new Date().toISOString());
  const transition = withQuestionStore(env, (store) => {
    const current = findQuestion(store, input.question_id);
    if (current.delivery === 'pm_inbox' && input.seat_role === 'orchestrator') {
      throw new AskQuestionError('ask_orchestrator_pane_required', 'logical PM questions require an authenticated owner decision; an orchestrator seat is not the owner');
    }
    if (input.seat_role === 'worker' && current.thread_id !== input.thread_id) {
      throw new AskQuestionError('ask_question_not_found', `question ${input.question_id} belongs to another seat`);
    }
    if (input.seat_role === 'worker' && !workerPaneMayAnswer(current)) {
      throw new AskQuestionError('ask_orchestrator_pane_required', `question ${input.question_id} requires the owner answer in the orchestrator pane (${current.boundary})`);
    }
    const answered: AskQuestionAnswerResultV1 = answerQuestionInPane(current, {
      answer: input.answer,
      answered_at: now(),
    });
    if (answered.outcome === 'already_answered') {
      return { store, value: answered };
    }
    return { store: replaceQuestion(store, answered.question), value: answered };
  });
  const afterClose = transition.outcome !== 'answered'
    ? transition.question
    : closeAnsweredQuestion(env, transition.question, input.mailbox, input.seat_role === 'orchestrator' ? 'recipient' : 'sender');
  const voidAction = afterClose.layers.actions.find(candidate => candidate.kind === 'void_request');
  return Object.freeze({
    outcome: transition.outcome,
    question: afterClose,
    voided: voidAction?.state === 'completed',
  });
}

export interface AnswerAskQuestionFromCardInputV1 {
  readonly question_id: string;
  readonly choice_id: string;
  readonly env?: NodeJS.ProcessEnv;
  /** An unbound Operator leaves the pending close for the asking seat. */
  readonly mailbox: AskQuestionMailboxPortV1 | null;
  readonly now?: () => string;
}

/** Card answer service: ordinary choices inside the boundary answer; restricted questions refuse and stay open. */
export function answerAskQuestionFromCard(input: AnswerAskQuestionFromCardInputV1): AskQuestionAnswerOutcomeV1 {
  const env = input.env ?? process.env;
  const now = input.now ?? (() => new Date().toISOString());
  const transition = withQuestionStore(env, (store) => {
    const current = findQuestion(store, input.question_id);
    const answered: AskQuestionAnswerResultV1 = answerQuestionFromCard(current, {
      choice_id: input.choice_id,
      answered_at: now(),
    });
    if (answered.outcome === 'already_answered') {
      return { store, value: answered };
    }
    return { store: replaceQuestion(store, answered.question), value: answered };
  });
  if (input.mailbox === null) return Object.freeze({ ...transition, voided: false });
  const afterVoid = transition.outcome !== 'answered'
    ? transition.question
    : closeAnsweredQuestion(env, transition.question, input.mailbox, 'sender');
  const voidAction = afterVoid.layers.actions.find(candidate => candidate.kind === 'void_request');
  return Object.freeze({
    outcome: transition.outcome,
    question: afterVoid,
    voided: voidAction?.state === 'completed',
  });
}

/** Single first-answer CAS, scoped to the exact immutable displayed question. The caller supplies verified authority. */
export function settleLogicalQuestion(input: {env:NodeJS.ProcessEnv,repository_id:string,question_id:string,expected_sha256:string,
  source:'owner'|'pm',decision:LogicalQuestionDecision,now?:()=>string}): AskQuestionAnswerResultV1 | null {
  return withQuestionStore(input.env,store=>{
    const question=store.questions.find(each=>each.question_id===input.question_id&&each.repository_id===input.repository_id);
    if(!question||question.delivery!=='pm_inbox'||questionFingerprint(questionCard(question))!==input.expected_sha256)
      return {store,value:null};
    const settled=answerLogicalQuestion(question,input.source,input.decision,(input.now??(()=>new Date().toISOString()))());
    return {store:settled.outcome==='answered'?replaceQuestion(store,settled.question):store,value:settled};
  });
}

export interface RecoverAskQuestionsInputV1 {
  readonly env?: NodeJS.ProcessEnv;
  readonly mailbox: AskQuestionMailboxPortV1;
  readonly question_ids?: readonly string[];
  readonly wake?: AskQuestionWakePortV1;
  /** Check the canonical result in GitHub, the worktree or run state before a retry. */
  readonly checkAction?: (input: {
    readonly question: AskQuestionV1;
    readonly action: AskQuestionActionV1;
  }) => AskQuestionActionEvidenceV1 | null;
}

export interface AskQuestionRecoveryOutcomeV1 {
  readonly question_id: string;
  readonly applied: readonly AskQuestionRecoveryEffectV1['kind'][];
  readonly question: AskQuestionV1;
}

function sameQuestionRevision(left: AskQuestionV1, right: AskQuestionV1): boolean {
  return left.state === right.state
    && left.thread_id === right.thread_id
    && left.void_refusal === right.void_refusal
    && left.layers.message.message_id === right.layers.message.message_id
    && left.layers.message.state === right.layers.message.state
    && left.layers.message.recovery === right.layers.message.recovery
    && left.layers.wake.wake_id === right.layers.wake.wake_id
    && left.layers.wake.state === right.layers.wake.state
    && left.layers.wake.submission_unknown === right.layers.wake.submission_unknown
    && left.answer?.source === right.answer?.source
    && left.answer?.value === right.answer?.value
    && left.answer?.answered_at === right.answer?.answered_at
    && left.answer?.inbox_claimed === right.answer?.inbox_claimed
    && left.layers.actions.length === right.layers.actions.length
    && left.layers.actions.every((action, index) => {
      const other = right.layers.actions[index];
      return action.action_id === other?.action_id && action.kind === other?.kind && action.state === other?.state;
    });
}

function readQuestion(env: NodeJS.ProcessEnv, questionId: string): AskQuestionV1 {
  return findQuestion(readAskQuestionStore(env).store, questionId);
}

export interface AskQuestionSupervisorMailboxV1 extends Pick<AskQuestionMailboxPortV1, 'inspect'> {
  /** Supersede a matched report whose sender was replaced. A current sender closes its own report. */
  closeReplacedSender(input: { readonly question: AskQuestionV1; readonly message_id: string }): AskQuestionMessageObservationV1;
}

/** Project delivery proof and close orphaned reports, without sending as a worker or moving to a successor. */
export function reconcileAskQuestionDeliveries(
  env: NodeJS.ProcessEnv,
  mailbox: AskQuestionSupervisorMailboxV1,
  wake: AskQuestionWakePortV1,
): void {
  if (!existsSync(askQuestionStorePath(env))) return;
  // A busy writer must not block the socket. The dispatcher retries a failed check.
  withQuestionStore(env, store => {
    let changed = false;
    const questions = store.questions.map(question => {
      const request = { question, message_id: question.layers.message.message_id };
      let message = mailbox.inspect(request);
      if (message.status === 'observed' && answeredReportNeedsClose(question, message.state)) {
        message = mailbox.closeReplacedSender(request);
      }
      if (message.status !== 'observed') return question;
      const observation = wake.inspect({ question, wake_id: question.layers.wake.wake_id });
      const next = observeAskQuestionDelivery(question, message, observation);
      if (!sameQuestionRevision(next, question)) changed = true;
      return next;
    });
    return { store: changed ? { ...store, questions } : store, value: undefined };
  }, 10);
}

/**
 * Recover every stored question across the message, wake and business-action layers.
 * Each effect checks canonical state first; an unconfirmed action retries only with negative evidence.
 */
export function recoverAskQuestions(input: RecoverAskQuestionsInputV1): readonly AskQuestionRecoveryOutcomeV1[] {
  const env = input.env ?? process.env;
  const initial = readAskQuestionStore(env);
  const outcomes: AskQuestionRecoveryOutcomeV1[] = [];
  const selected = input.question_ids === undefined
    ? initial.store.questions
    : initial.store.questions.filter(question => input.question_ids!.includes(question.question_id));
  for (const stored of selected) {
    let current = stored;
    let effects: readonly AskQuestionRecoveryEffectV1[] = [];
    let committed = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const latest = readQuestion(env, stored.question_id);
      const message = observeForRecovery(input.mailbox, latest);
      const wake: AskQuestionWakeObservationV1 = input.wake === undefined
        ? { status: 'unknown' }
        : safeWakeInspect(input.wake, latest);
      const evidence: Record<string, AskQuestionActionEvidenceV1 | undefined> = {};
      for (const action of latest.layers.actions) {
        evidence[action.action_id] = input.checkAction?.({ question: latest, action }) ?? undefined;
      }
      const plan = planAskQuestionRecovery(latest, { message, wake, action_evidence: evidence });
      committed = withQuestionStore(env, (store) => {
        const now = findQuestion(store, latest.question_id);
        if (!sameQuestionRevision(now, latest)) return { store, value: false };
        return { store: replaceQuestion(store, plan.question), value: true };
      });
      if (committed) {
        current = plan.question;
        effects = plan.effects;
        break;
      }
    }
    if (!committed) {
      outcomes.push(Object.freeze({
        question_id: stored.question_id,
        applied: Object.freeze([]),
        question: readQuestion(env, stored.question_id),
      }));
      continue;
    }
    const applied: AskQuestionRecoveryEffectV1['kind'][] = [];
    for (const effect of effects) {
      if (effect.kind !== 'recheck_wake') {
        const settled = executeMailboxAction(env, effect, input.mailbox);
        if (settled === null) {
          current = readQuestion(env, stored.question_id);
          continue;
        }
        current = settled;
      } else if (input.wake !== undefined) {
        const rechecked = safeWakeRecheck(input.wake, current);
        if (rechecked.status === 'observed') {
          current = updateQuestionById(env, stored.question_id, question => {
            if (!sameQuestionRevision(question, current)) return question;
            const wake = observeAskQuestionWake(question.layers.wake, rechecked);
            return Object.freeze({ ...question, layers: Object.freeze({ ...question.layers, wake }) });
          });
        }
      }
      applied.push(effect.kind);
    }
    outcomes.push(Object.freeze({
      question_id: stored.question_id,
      applied: Object.freeze(applied),
      question: current,
    }));
  }
  return Object.freeze(outcomes);
}

function isMessageState(value: unknown): value is MailboxMessageState {
  return typeof value === 'string' && MESSAGE_STATES.includes(value as MailboxMessageState);
}

// An ID-only receipt cannot link an unrelated report to a question. The send or Supervisor must confirm it.
function confirmedReport(question: AskQuestionV1, messageId: string): boolean {
  return question.layers.message.message_id === messageId
    && question.layers.actions.some(action => action.kind === 'send_question' && action.state === 'completed');
}

/** Bound worker reports to the logical inbox; historical unmarked records use their original native route. */
export function mailboxClientAskQuestionPort(env: NodeJS.ProcessEnv = process.env, options: { readonly timeoutMs?: number } = {}): AskQuestionMailboxPortV1 {
  const key = seatMailboxKey() ?? '';
  const requestOptions = options.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs };
  const call = (request: Readonly<Record<string, unknown>>): AskMailboxCallResultV1 => {
    if (key === '') return { status: 'explicit_failure', error: 'mail_caller_unbound' };
    const response = mailboxClientRequest(env, key, request, requestOptions);
    if (response.ok) {
      const result = isRecord(response.result) ? response.result : {};
      return result.message_id === request.message_id && isMessageState(result.state)
        ? { status: 'ok', message_state: result.state }
        : { status: 'unknown', error: 'mail_response_invalid' };
    }
    if (response.error === 'mailbox_daemon_unavailable'
      || response.error === 'mailbox_client_timeout'
      || response.error === 'mailbox_client_failed') {
      return { status: 'unknown', error: response.error };
    }
    return { status: 'explicit_failure', error: response.error };
  };
  return {
    send({ question, message_id, body }) {
      if (question.delivery === 'pm_inbox') {
        if (key === '') return { status: 'explicit_failure', error: 'mail_caller_unbound' };
        const response = mailboxClientRequest(env, key, { op: 'send_pm', repository_id: question.repository_id, message_id,
          purpose:'report',question_id:question.question_id,body },requestOptions);
        if (!response.ok) return ['mailbox_daemon_unavailable','mailbox_client_timeout','mailbox_client_failed'].includes(response.error)
          ? { status: 'unknown', error: response.error } : { status: 'explicit_failure', error: response.error };
        const result = response.result;
        return isRecord(result) && result.message_id === message_id && result.sender_role === 'worker'
          && result.sender_thread_id===question.thread_id&&result.purpose==='report'&&result.question_id===question.question_id&&result.body===body
          && isRecord(result.recipient) && result.recipient.kind === 'pm_inbox' && result.recipient.repository_id === question.repository_id
          && (result.state === 'queued' || result.state === 'processed')
          ? { status: 'ok', message_state: result.state } : { status: 'unknown', error: 'mail_response_invalid' };
      }
      return call({
        op: 'send',
        message_id,
        recipient: {
          repository_id: question.repository_id,
          thread_id: ORCHESTRATOR_THREAD_ID,
          role: 'orchestrator',
        },
        purpose: 'report',
        body,
      });
    },
    voidRequest({ question, message_id }) {
      if (question.delivery === 'pm_inbox') return { status: 'explicit_failure', error: 'mail_scope_denied' };
      if (!confirmedReport(question, message_id)) return { status: 'explicit_failure', error: 'pending_report_match' };
      return call({ op: 'supersede_message', message_id });
    },
    acknowledgeRequest({ question, message_id }) {
      if (question.delivery === 'pm_inbox') return { status: 'explicit_failure', error: 'mail_scope_denied' };
      if (!confirmedReport(question, message_id)) return { status: 'explicit_failure', error: 'pending_report_match' };
      const read = call({ op: 'read', message_id });
      return read.status === 'ok' && read.message_state === 'queued' ? call({ op: 'acknowledge', message_id }) : read;
    },
    callerThread() {
      if (key === '') return { status: 'explicit_failure', error: 'mail_caller_unbound' };
      const response = mailboxClientRequest(env, key, { op: 'caller_assignment' }, requestOptions);
      if (!response.ok) {
        return response.error === 'mailbox_daemon_unavailable' || response.error === 'mailbox_client_timeout' || response.error === 'mailbox_client_failed'
          ? { status: 'unknown', error: response.error }
          : { status: 'explicit_failure', error: response.error };
      }
      const result = isRecord(response.result) ? response.result : null;
      if (result === null || typeof result.repository_id !== 'string' || typeof result.thread_id !== 'string'
        || typeof result.role !== 'string') {
        return { status: 'unknown', error: 'mail_response_invalid' };
      }
      return { status: 'ok', repository_id: result.repository_id, thread_id: result.thread_id, role: result.role };
    },
    inspect({ question, message_id }) {
      if (key === '') return { status: 'unknown' };
      if (question.delivery === 'pm_inbox') {
        const body = renderAskQuestionMailBody({ ...question, state: 'open', answer: null });
        const response = mailboxClientRequest(env, key, { op: 'inspect_pm_question', message_id,
          repository_id:question.repository_id,thread_id:question.thread_id,question_id:question.question_id,body_sha256:sha256Hex(body) }, requestOptions);
        if (!response.ok || !isRecord(response.result)) return { status: 'unknown' };
        const result = response.result;
        if (result.exists === false && result.state === null) return { status: 'absent' };
        return result.exists === true && (result.state === 'queued' || result.state === 'processed')
          ? { status: 'observed', state: result.state } : { status: 'unknown' };
      }
      const response = mailboxClientRequest(env, key, { op: 'inspect_message', message_id }, requestOptions);
      if (!response.ok) {
        if (response.error === 'mail_scope_denied' && question.state === 'open' && !question.layers.wake.submission_unknown) {
          return { status: 'unknown', reason: 'pending_supervisor_check' };
        }
        return { status: 'unknown' };
      }
      const result = isRecord(response.result) ? response.result : {};
      if (result.exists === false) return { status: 'absent' };
      if (result.exists !== true) return { status: 'unknown' };
      if (!confirmedReport(question, message_id)) return { status: 'unknown', reason: 'pending_report_match' };
      return isMessageState(result.state) ? { status: 'observed', state: result.state } : { status: 'unknown' };
    },
  };
}
