import { sha256Hex } from '../../evidence/sha256';
import {
  canTransitionMailboxMessage,
  nextMailboxActionState,
  type MailboxActionState,
  type MailboxMessageState,
  type MailboxWakeState,
} from '../mailbox';

export const ASK_QUESTION_PROTOCOL = 1 as const;
export const ASK_QUESTION_KIND = 'repo-harness.ask-question' as const;
export const ASK_QUESTION_STORE_PROTOCOL = 1 as const;
export const ASK_QUESTION_STORE_KIND = 'repo-harness.ask-questions' as const;
export const QUESTION_CARD_PROTOCOL = 1 as const;
export const QUESTION_CARD_KIND = 'repo-harness.question-card' as const;
export const QUESTION_CARD_COMPONENT = 'DecisionPrompt' as const;

export const QUESTION_BOUNDARIES = ['ordinary', 'i1', 'i2', 'wider_scope', 'release', 'deployment'] as const;
export type QuestionBoundaryV1 = typeof QUESTION_BOUNDARIES[number];

export type AskQuestionErrorCode =
  | 'ask_question_not_found'
  | 'ask_question_invalid'
  | 'ask_card_out_of_scope'
  | 'ask_card_choice_invalid'
  | 'ask_owner_decision_required'
  | 'ask_store_invalid'
  | 'ask_store_failed'
  | 'ask_mailbox_failed';

export class AskQuestionError extends Error {
  constructor(readonly code: AskQuestionErrorCode, message: string) {
    super(message);
    this.name = 'AskQuestionError';
  }
}

export interface QuestionChoiceV1 {
  readonly id: string;
  readonly label: string;
}

export type AskQuestionState = 'open' | 'answered';
export type AskQuestionAnswerSource = 'pane' | 'card' | 'pm' | 'owner';

export interface AskQuestionAnswerV1 {
  readonly source: AskQuestionAnswerSource;
  readonly value: string;
  readonly answered_at: string;
  readonly choice_id?: string;
  /** A card answer remains available to the asking thread until its inbox claims it. */
  readonly inbox_claimed?: true;
}

export type AskQuestionActionKindV1 = 'send_question' | 'void_request';

export interface AskQuestionActionV1 {
  readonly action_id: string;
  readonly kind: AskQuestionActionKindV1;
  readonly state: MailboxActionState;
}

export const ASK_DELIVERY_PENDING_REASONS = ['pending_report_match', 'pending_supervisor_check', 'pending_wake_confirmation'] as const;
type AskDeliveryPendingReason = typeof ASK_DELIVERY_PENDING_REASONS[number];

/** The three mailbox state layers that a question owns: message, wake and business action. */
export interface AskQuestionLayersV1 {
  readonly message: {
    readonly message_id: string;
    readonly state: MailboxMessageState;
    readonly recovery?: 'replacement_ready' | AskDeliveryPendingReason;
  };
  readonly wake: { readonly wake_id: string; readonly state: MailboxWakeState; readonly submission_unknown?: true };
  readonly actions: readonly AskQuestionActionV1[];
}

export interface AskQuestionV1 {
  readonly protocol: typeof ASK_QUESTION_PROTOCOL;
  readonly kind: typeof ASK_QUESTION_KIND;
  readonly question_id: string;
  /** Logical inbox delivery; historic unmarked records retain their original native recipient. */
  readonly delivery?: 'pm_inbox';
  readonly repository_id: string;
  readonly thread_id: string;
  readonly issue: number | null;
  readonly question: string;
  readonly boundary: QuestionBoundaryV1;
  readonly choices: readonly QuestionChoiceV1[];
  readonly state: AskQuestionState;
  readonly created_at: string;
  readonly answer: AskQuestionAnswerV1 | null;
  readonly void_refusal: string | null;
  readonly layers: AskQuestionLayersV1;
}

export interface AskQuestionStoreV1 {
  readonly protocol: typeof ASK_QUESTION_STORE_PROTOCOL;
  readonly kind: typeof ASK_QUESTION_STORE_KIND;
  readonly questions: readonly AskQuestionV1[];
}

export interface QuestionCardV1 {
  readonly protocol: typeof QUESTION_CARD_PROTOCOL;
  readonly kind: typeof QUESTION_CARD_KIND;
  readonly component: typeof QUESTION_CARD_COMPONENT;
  readonly delivery?: 'pm_inbox';
  readonly question_id: string;
  readonly repository_id: string;
  readonly issue: number | null;
  readonly question: string;
  readonly boundary: QuestionBoundaryV1;
  readonly choices: readonly QuestionChoiceV1[];
  readonly answerable_by_card: boolean;
  readonly status: AskQuestionState;
  readonly selected_choice_id: string | null;
}

export interface CreateAskQuestionInputV1 {
  readonly question_id: string;
  /** Logical inbox delivery; historic unmarked records retain their original native recipient. */
  readonly delivery?: 'pm_inbox';
  readonly repository_id: string;
  readonly thread_id: string;
  readonly issue: number | null;
  readonly question: string;
  readonly boundary: QuestionBoundaryV1;
  readonly choices: readonly QuestionChoiceV1[];
  readonly created_at: string;
}

export function isQuestionBoundary(value: unknown): value is QuestionBoundaryV1 {
  return typeof value === 'string' && (QUESTION_BOUNDARIES as readonly string[]).includes(value);
}

function deliveryId(prefix: string, questionId: string): string {
  const id = `${prefix}:${questionId}`;
  return id.length <= 128 ? id : `${prefix}-long:${sha256Hex(questionId)}`;
}

export const askQuestionMessageId = (questionId: string): string => deliveryId('ask', questionId);
export const askQuestionWakeId = (questionId: string): string => deliveryId('ask-wake', questionId);
export const askQuestionSendActionId = (questionId: string): string => `ask-send:${questionId}`;
export const askQuestionVoidActionId = (questionId: string): string => `ask-void:${questionId}`;

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export function isQuestionIdentifier(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value);
}

function requireIdentifier(value: string, field: string): string {
  const trimmed = value.trim();
  if (!isQuestionIdentifier(trimmed)) throw new AskQuestionError('ask_question_invalid', `${field} is not a valid identifier`);
  return trimmed;
}

function requireText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed === '') throw new AskQuestionError('ask_question_invalid', `${field} is required`);
  return trimmed;
}

function freezeChoices(choices: readonly QuestionChoiceV1[]): readonly QuestionChoiceV1[] {
  const seen = new Set<string>();
  assertChoiceLimit(choices);
  return Object.freeze(choices.map((choice) => {
    const id = requireIdentifier(choice.id, 'choice id');
    const label = requireText(choice.label, 'choice label');
    if (seen.has(id)) throw new AskQuestionError('ask_question_invalid', `duplicate choice id ${id}`);
    seen.add(id);
    return Object.freeze({ id, label });
  }));
}

function assertChoiceLimit(choices: readonly QuestionChoiceV1[]): void {
  if (choices.length > 20) throw new AskQuestionError('ask_question_invalid', 'a card has at most 20 choices');
}

export function createAskQuestion(input: CreateAskQuestionInputV1): AskQuestionV1 {
  const questionId = requireIdentifier(input.question_id, 'question_id');
  const repositoryId = requireText(input.repository_id, 'repository_id');
  const threadId = requireText(input.thread_id, 'thread_id');
  const question = requireText(input.question, 'question');
  if (!isQuestionBoundary(input.boundary)) throw new AskQuestionError('ask_question_invalid', 'boundary is not recognized');
  if (input.issue !== null && (!Number.isSafeInteger(input.issue) || input.issue < 1)) {
    throw new AskQuestionError('ask_question_invalid', 'issue must be a positive integer');
  }
  const choices = freezeChoices(input.choices);
  return Object.freeze({
    protocol: ASK_QUESTION_PROTOCOL,
    kind: ASK_QUESTION_KIND,
    question_id: questionId,
    ...(input.delivery && { delivery: input.delivery }),
    repository_id: repositoryId,
    thread_id: threadId,
    issue: input.issue,
    question,
    boundary: input.boundary,
    choices,
    state: 'open',
    created_at: requireText(input.created_at, 'created_at'),
    answer: null,
    void_refusal: null,
    layers: Object.freeze({
      message: Object.freeze({ message_id: askQuestionMessageId(questionId), state: 'queued' }),
      wake: Object.freeze({ wake_id: askQuestionWakeId(questionId), state: 'pending' }),
      actions: Object.freeze([
        Object.freeze({
          action_id: askQuestionSendActionId(questionId),
          kind: 'send_question',
          state: 'pending',
        }),
      ]),
    }),
  });
}

export function questionCard(question: AskQuestionV1): QuestionCardV1 {
  const selected = question.answer?.source === 'card' ? question.answer.value : question.answer?.choice_id ?? null;
  return Object.freeze({
    protocol: QUESTION_CARD_PROTOCOL,
    kind: QUESTION_CARD_KIND,
    component: QUESTION_CARD_COMPONENT,
    ...(question.delivery&&{delivery:question.delivery}),
    question_id: question.question_id,
    repository_id: question.repository_id,
    issue: question.issue,
    question: question.question,
    boundary: question.boundary,
    choices: question.choices,
    answerable_by_card: question.boundary === 'ordinary' && question.choices.length > 0,
    status: question.state,
    selected_choice_id: selected !== null && question.choices.some(choice => choice.id === selected) ? selected : null,
  });
}

export interface AskQuestionAnswerResultV1 {
  readonly outcome: 'answered' | 'already_answered';
  readonly question: AskQuestionV1;
}


export type LogicalQuestionDecision = { readonly choice_id: string } | { readonly text: string };
export type LogicalQuestionDelivery = 'pending' | 'queued' | 'acknowledged' | 'unknown';
export interface LogicalQuestionAnswerReceipt {
  readonly outcome: AskQuestionAnswerResultV1['outcome'];
  readonly card: QuestionCardV1;
  readonly delivery: LogicalQuestionDelivery;
}

/** The digest includes only immutable displayed question content, never its changing answer. */
export function questionFingerprint(card: QuestionCardV1): string {
  return sha256Hex(JSON.stringify([card.question_id,card.repository_id,card.issue,card.question,card.boundary,card.choices.map(choice=>[choice.id,choice.label])]));
}

export function answerLogicalQuestion(question: AskQuestionV1, source: 'owner'|'pm', decision: LogicalQuestionDecision, answered_at: string): AskQuestionAnswerResultV1 {
  if (question.delivery !== 'pm_inbox' || (source === 'pm' && question.boundary !== 'ordinary'))
    throw new AskQuestionError('ask_card_out_of_scope', 'Only the owner may answer a restricted logical question.');
  if (question.state === 'answered') return {outcome:'already_answered',question};
  const choice = 'choice_id' in decision ? question.choices.find(each=>each.id===decision.choice_id) : undefined;
  if ('choice_id' in decision && !choice || source==='pm' && question.choices.length>0 && !choice)
    throw new AskQuestionError('ask_card_choice_invalid','Choose an offered choice.');
  const value = requireText(choice?.label ?? ('text' in decision ? decision.text : ''),'answer');
  if(value.length>4000) throw new AskQuestionError('ask_question_invalid','Answer is too long.');
  return {outcome:'answered',question:answeredQuestion(question,{source,value,answered_at:requireText(answered_at,'answered_at'),
    ...(choice && {choice_id:choice.id})})};
}

export const questionAnswerMessagePrefix = (questionId: string) => `ask-answer:${sha256Hex(questionId)}:`;
export const questionAnswerMessageId = (questionId: string, assignmentId: string) => `${questionAnswerMessagePrefix(questionId)}${sha256Hex(assignmentId).slice(0,32)}`;
export function renderLogicalQuestionAnswer(question: AskQuestionV1): string {
  const answer=question.answer;
  if(question.delivery!=='pm_inbox'||!answer) throw new AskQuestionError('ask_question_invalid','No logical answer exists.');
  const choice=answer.source==='card' ? question.choices.find(each=>each.id===answer.value) : undefined;
  return [`Question answer: ${question.question_id}`,`Decision source: ${answer.source}`,`Boundary: ${question.boundary}`,
    `Answer: ${choice?.label ?? answer.value}`,
    ...(answer.choice_id||choice ? [`Choice ID: ${answer.choice_id ?? choice!.id}`] : []),
    'This answers the recorded question; it grants no additional native harness permissions.'].join('\n');
}

function answeredQuestion(
  question: AskQuestionV1,
  answer: AskQuestionAnswerV1,
): AskQuestionV1 {
  const voidActionId = askQuestionVoidActionId(question.question_id);
  const actions = question.delivery === 'pm_inbox' || question.layers.actions.some(action => action.action_id === voidActionId)
    ? question.layers.actions
    : Object.freeze([
        ...question.layers.actions,
        Object.freeze({ action_id: voidActionId, kind: 'void_request' as const, state: 'pending' as const }),
      ]);
  return Object.freeze({
    ...question,
    state: 'answered',
    answer: Object.freeze(answer),
    layers: Object.freeze({ ...question.layers, actions }),
  });
}

/** Only an ordinary question settles in the asking worker pane; restricted questions use the logical PM owner decision. */
export function workerPaneMayAnswer(question: AskQuestionV1): boolean {
  return question.boundary === 'ordinary';
}

export function pendingCardAnswer(question: AskQuestionV1): AskQuestionAnswerV1 | null {
  const answer = question.answer;
  return question.delivery !== 'pm_inbox' && answer?.source === 'card' && !answer.inbox_claimed ? answer : null;
}

/** The owner's line in the answering pane records the first answer. */
export function answerQuestionInPane(
  question: AskQuestionV1,
  input: { readonly answer: string; readonly answered_at: string },
): AskQuestionAnswerResultV1 {
  const answer = requireText(input.answer, 'answer');
  if (question.state === 'answered') return Object.freeze({ outcome: 'already_answered', question });
  return Object.freeze({
    outcome: 'answered',
    question: answeredQuestion(question, {
      source: 'pane',
      value: answer,
      answered_at: requireText(input.answered_at, 'answered_at'),
    }),
  });
}

/**
 * A card answer is an ordinary choice inside the question's settled boundary.
 * Questions about I1, I2, wider scope, release or deployment stay open and refuse the card answer.
 */
export function answerQuestionFromCard(
  question: AskQuestionV1,
  input: { readonly choice_id: string; readonly answered_at: string },
): AskQuestionAnswerResultV1 {
  if (question.boundary !== 'ordinary') {
    throw new AskQuestionError(
      'ask_card_out_of_scope',
      `question ${question.question_id} requires an explicit owner decision (${question.boundary}). ${question.delivery === 'pm_inbox' ? 'Record it in Questions.' : 'Raise this historical question again in the project PM.'}`,
    );
  }
  if (question.state === 'answered') return Object.freeze({ outcome: 'already_answered', question });
  const choice = question.choices.find(candidate => candidate.id === input.choice_id);
  if (choice === undefined) {
    throw new AskQuestionError('ask_card_choice_invalid', `choice ${input.choice_id} is not offered by question ${question.question_id}`);
  }
  return Object.freeze({
    outcome: 'answered',
    question: answeredQuestion(question, {
      source: 'card',
      value: choice.id,
      answered_at: requireText(input.answered_at, 'answered_at'),
    }),
  });
}

export type AskQuestionEvidenceSourceV1 = 'github' | 'worktree' | 'run_state';
export type AskQuestionEvidenceResultV1 = 'completed' | 'not_run' | 'unknown';

export interface AskQuestionActionEvidenceV1 {
  readonly source: AskQuestionEvidenceSourceV1;
  readonly result: AskQuestionEvidenceResultV1;
}

export type AskQuestionMessageObservationV1 =
  | { readonly status: 'observed'; readonly state: MailboxMessageState }
  | { readonly status: 'absent' }
  | { readonly status: 'unknown'; readonly reason?: AskDeliveryPendingReason };

export type AskQuestionWakeObservationV1 =
  | { readonly status: 'observed'; readonly state: MailboxWakeState; readonly wake_id?: string; readonly submission_unknown?: true }
  | { readonly status: 'absent' }
  | { readonly status: 'unknown' };

export interface AskQuestionRecoveryObservationV1 {
  readonly message: AskQuestionMessageObservationV1;
  readonly wake: AskQuestionWakeObservationV1;
  readonly action_evidence: Readonly<Record<string, AskQuestionActionEvidenceV1 | undefined>>;
}

export type AskQuestionRecoveryEffectV1 =
  | { readonly kind: 'send_question'; readonly question_id: string; readonly action_id: string; readonly message_id: string }
  | { readonly kind: 'void_request'; readonly question_id: string; readonly action_id: string; readonly message_id: string }
  | { readonly kind: 'recheck_wake'; readonly question_id: string; readonly wake_id: string };

export interface AskQuestionRecoveryPlanV1 {
  readonly question: AskQuestionV1;
  readonly effects: readonly AskQuestionRecoveryEffectV1[];
}

export function observeAskQuestionWake(
  current: AskQuestionLayersV1['wake'],
  wake: AskQuestionWakeObservationV1,
): AskQuestionLayersV1['wake'] {
  if (wake.status !== 'observed') return current;
  return Object.freeze({
    wake_id: wake.wake_id ?? current.wake_id,
    state: wake.state,
    ...(wake.submission_unknown ? { submission_unknown: true as const } : {}),
  });
}

function mailboxActionResult(
  kind: AskQuestionActionKindV1,
  message: AskQuestionMessageObservationV1,
): AskQuestionEvidenceResultV1 {
  if (message.status === 'unknown') return 'unknown';
  if (message.status === 'absent') return kind === 'send_question' ? 'not_run' : 'unknown';
  if (kind === 'send_question') return 'completed';
  return message.state === 'superseded' || message.state === 'processed' ? 'completed' : 'not_run';
}

/** The answer settled, but its report can still be acted on. A running or unconfirmed close stays with its caller. */
export function answeredReportNeedsClose(question: AskQuestionV1, state: MailboxMessageState): boolean {
  if (question.delivery === 'pm_inbox' || question.state !== 'answered' || !canTransitionMailboxMessage(state, 'superseded')) return false;
  const close = question.layers.actions.find(action => action.kind === 'void_request');
  return close === undefined ? question.void_refusal !== null : close.state === 'pending';
}

/** Project confirmed delivery without issuing work or moving to a successor message. */
export function observeAskQuestionDelivery(
  question: AskQuestionV1,
  message: AskQuestionMessageObservationV1,
  wake: AskQuestionWakeObservationV1,
): AskQuestionV1 {
  const layers = question.layers;
  if (message.status !== 'observed') {
    if (message.status !== 'unknown' || !message.reason || question.state !== 'open') return question;
    return Object.freeze({
      ...question,
      layers: Object.freeze({
        ...layers,
        message: Object.freeze({ ...layers.message, recovery: message.reason }),
      }),
    });
  }
  const nextWake = observeAskQuestionWake(layers.wake, wake);
  let recovery: AskQuestionLayersV1['message']['recovery'];
  if (question.delivery !== 'pm_inbox' && question.state === 'open' && message.state === 'superseded') {
    // Only a matched report and a check of its wake records can authorize a successor.
    if (nextWake.submission_unknown) recovery = 'pending_wake_confirmation';
    else if (wake.status !== 'unknown' || layers.message.recovery === 'replacement_ready') recovery = 'replacement_ready';
    else recovery = 'pending_supervisor_check';
  }
  return Object.freeze({
    ...question,
    layers: Object.freeze({
      message: Object.freeze({ message_id: layers.message.message_id, state: message.state, ...(recovery && { recovery }) }),
      wake: nextWake,
      actions: Object.freeze(layers.actions.map(action =>
        mailboxActionResult(action.kind, message) === 'completed'
          ? Object.freeze({ ...action, state: 'completed' as const })
          : action)),
    }),
  });
}

/**
 * Recover a question's message, wake and business-action layers after a crash.
 * An unconfirmed action retries only after canonical evidence shows it did not run.
 * A sent wake is never repeated here; the wake adapter checks the session and turn.
 */
export function planAskQuestionRecovery(
  question: AskQuestionV1,
  observation: AskQuestionRecoveryObservationV1,
): AskQuestionRecoveryPlanV1 {
  interface MutableAction {
    action_id: string;
    kind: AskQuestionActionKindV1;
    state: MailboxActionState;
  }
  const observed = observeAskQuestionDelivery(question, observation.message, observation.wake);
  const actions: MutableAction[] = observed.layers.actions
    .filter(action => question.void_refusal === null || action.kind !== 'void_request')
    .map(action => ({
      action_id: action.action_id,
      kind: action.kind,
      state: action.state,
    }));
  if (question.delivery !== 'pm_inbox' && question.state === 'answered' && question.void_refusal === null && !actions.some(action => action.kind === 'void_request')) {
    actions.push({ action_id: askQuestionVoidActionId(question.question_id), kind: 'void_request', state: 'pending' });
  }

  for (const action of actions) {
    const result = observation.action_evidence[action.action_id]?.result ?? mailboxActionResult(action.kind, observation.message);
    if (action.state === 'running') {
      action.state = nextMailboxActionState(action.state, 'unconfirmed') ?? 'outcome_unknown';
    }
    if (result === 'completed') action.state = 'completed';
    else if (action.state === 'outcome_unknown' && result === 'not_run') action.state = 'pending';
  }

  const findAction = (kind: AskQuestionActionKindV1): MutableAction | undefined => actions.find(action => action.kind === kind);
  const effects: AskQuestionRecoveryEffectV1[] = [];
  const messageStatus = observation.message.status;
  const knownAbsent = messageStatus === 'absent';
  const knownObserved = messageStatus === 'observed';
  const answered = question.state === 'answered';
  let { message, wake } = observed.layers;

  const send = findAction('send_question');
  const replace = question.delivery !== 'pm_inbox' && knownObserved && message.state === 'superseded' && message.recovery === 'replacement_ready';
  if (!answered && send !== undefined && !wake.submission_unknown && (message.state !== 'superseded' || replace)) {
    if (send.state !== 'outcome_unknown' && (knownAbsent || replace)) {
      if (replace) {
        // The mailbox retains the old ID. Each terminal delivery has one deterministic successor.
        const successor = sha256Hex(message.message_id);
        message = Object.freeze({ message_id: `ask-retry:${successor}`, state: 'queued' });
        wake = Object.freeze({ wake_id: `ask-wake-retry:${successor}`, state: 'pending' });
      }
      send.state = 'pending';
    }
    if (send.state === 'pending'
      && (messageStatus !== 'unknown' || observation.action_evidence[send.action_id]?.result === 'not_run')) {
      effects.push(Object.freeze({
        kind: 'send_question',
        question_id: question.question_id,
        action_id: send.action_id,
        message_id: message.message_id,
      }));
    }
  }

  const voidAction = findAction('void_request');
  if (voidAction !== undefined && answered && question.void_refusal === null) {
    if (voidAction.state === 'pending'
      && (knownObserved || observation.action_evidence[voidAction.action_id]?.result === 'not_run')) {
      effects.push(Object.freeze({
        kind: 'void_request',
        question_id: question.question_id,
        action_id: voidAction.action_id,
        message_id: message.message_id,
      }));
    }
  }

  if (
    question.delivery !== 'pm_inbox'
    && !answered
    && observation.message.status === 'observed'
    && observation.message.state === 'queued'
    && observation.wake.status === 'observed'
    && observation.wake.state !== 'sent'
    && !wake.submission_unknown
  ) {
    effects.push(Object.freeze({
      kind: 'recheck_wake',
      question_id: question.question_id,
      wake_id: wake.wake_id,
    }));
  }

  return Object.freeze({
    question: Object.freeze({
      ...question,
      layers: Object.freeze({
        message,
        wake,
        actions: Object.freeze(actions.map(action => Object.freeze({
          action_id: action.action_id,
          kind: action.kind,
          state: action.state,
        }))),
      }),
    }),
    effects: Object.freeze(effects),
  });
}

/** Plain-text mailbox body that points at the durable question and carries its card data. */
export function renderAskQuestionMailBody(question: AskQuestionV1, card: QuestionCardV1 = questionCard(question)): string {
  // The on-wire original question body is immutable; newer presentation metadata is not part of its receipt.
  const {delivery:_delivery,...mailCard}=card;
  const choices = card.choices.length === 0
    ? '(no card choices; answer in the worker pane)'
    : card.choices.map(choice => `- ${choice.id}: ${choice.label}`).join('\n');
  const issueLine = question.issue === null ? '' : `\nIssue: #${question.issue}`;
  return [
    `Open question: ${question.question}`,
    `Question ID: ${question.question_id}`,
    `Boundary: ${question.boundary}${issueLine}`,
    ...(question.delivery === 'pm_inbox' && question.boundary !== 'ordinary'
      ? ['Owner decision required. This is a question, not authorization; do not settle it in the PM or worker pane.'] : []),
    'Choices:',
    choices,
    `Card: ${JSON.stringify(mailCard)}`,
  ].join('\n');
}
