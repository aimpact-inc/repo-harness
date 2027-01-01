/**
 * Public projection of the durable `rh ask` questions for the Desktop app.
 * A question crosses this boundary only as its question card; the thread, the
 * delivery layers and the text of a pane answer stay in the question store.
 */
import {
  QUESTION_CARD_COMPONENT,
  QUESTION_CARD_KIND,
  QUESTION_CARD_PROTOCOL,
  isQuestionBoundary,
  type AskQuestionAnswerResultV1,
  type QuestionCardV1,
  type LogicalQuestionAnswerReceipt,
  type LogicalQuestionDecision,
  type LogicalQuestionDelivery,
} from '../board/attention-inbox/ask-question';

export const OPERATOR_QUESTIONS_PROTOCOL = 1 as const;
export const OPERATOR_QUESTIONS_KIND = 'operator_questions' as const;
export const OPERATOR_QUESTION_ANSWER_KIND = 'operator_question_answer' as const;

export const OPERATOR_QUESTIONS_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/questions$/u;
export const OPERATOR_QUESTION_ANSWERS_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/questions\/answers$/u;

export interface OperatorQuestionsV1 {
  readonly protocol: typeof OPERATOR_QUESTIONS_PROTOCOL;
  readonly kind: typeof OPERATOR_QUESTIONS_KIND;
  /** The registered repository of the route. Each card keeps the GitHub repository id that its question records. */
  readonly repository_id: string;
  readonly questions: readonly QuestionCardV1[];
}

export type OperatorQuestionAnswerRequestV1 = {readonly question_id:string;readonly choice_id:string}
  | {readonly question_id:string;readonly expected_sha256:string;readonly decision:LogicalQuestionDecision};

export interface OperatorQuestionAnswerV1 {
  readonly protocol: typeof OPERATOR_QUESTIONS_PROTOCOL;
  readonly kind: typeof OPERATOR_QUESTION_ANSWER_KIND;
  readonly repository_id: string;
  /** `already_answered` returns the card of the first answer. */
  readonly outcome: AskQuestionAnswerResultV1['outcome'];
  readonly card: QuestionCardV1;
  readonly delivery?: LogicalQuestionDelivery;
}

function fail(what: string): never {
  throw new Error(`operator questions invalid: ${what}`);
}

function record(value: unknown, keys: readonly string[], what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(what);
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) fail(what);
  return value as Record<string, unknown>;
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '') fail(what);
  return value;
}

function decodeQuestionCard(value: unknown): QuestionCardV1 {
  const card = record(value, [
    'protocol', 'kind', 'component', 'question_id', 'repository_id', 'issue', 'question',
    'boundary', 'choices', 'answerable_by_card', 'status', 'selected_choice_id',
    ...(typeof value==='object'&&value!==null&&'delivery' in value?['delivery']:[]),
  ], 'card');
  if('delivery' in card&&card.delivery!=='pm_inbox')fail('card delivery');
  if (card.protocol !== QUESTION_CARD_PROTOCOL || card.kind !== QUESTION_CARD_KIND || card.component !== QUESTION_CARD_COMPONENT) fail('card identity');
  for (const key of ['question_id', 'repository_id', 'question'] as const) text(card[key], `card ${key}`);
  if (card.issue !== null && !Number.isSafeInteger(card.issue)) fail('card issue');
  if (!isQuestionBoundary(card.boundary) || typeof card.answerable_by_card !== 'boolean') fail('card boundary');
  if (card.status !== 'open' && card.status !== 'answered') fail('card status');
  if (!Array.isArray(card.choices)) fail('card choices');
  const choices = card.choices.map((choice: unknown) => {
    const { id, label } = record(choice, ['id', 'label'], 'card choice');
    text(label, 'card choice label');
    return text(id, 'card choice id');
  });
  if (card.selected_choice_id !== null && !choices.includes(card.selected_choice_id as string)) fail('card selected choice');
  return value as QuestionCardV1;
}

export function decodeOperatorQuestions(value: unknown): OperatorQuestionsV1 {
  const envelope = record(value, ['protocol', 'kind', 'repository_id', 'questions'], 'questions envelope');
  if (envelope.protocol !== OPERATOR_QUESTIONS_PROTOCOL || envelope.kind !== OPERATOR_QUESTIONS_KIND) fail('questions identity');
  text(envelope.repository_id, 'repository_id');
  if (!Array.isArray(envelope.questions)) fail('questions');
  envelope.questions.forEach(decodeQuestionCard);
  return value as OperatorQuestionsV1;
}

export function decodeOperatorQuestionAnswer(value: unknown): OperatorQuestionAnswerV1 {
  const envelope = record(value, typeof value==='object'&&value!==null&&'delivery' in value
    ?['protocol','kind','repository_id','outcome','card','delivery']:['protocol','kind','repository_id','outcome','card'],'answer envelope');
  if (envelope.protocol !== OPERATOR_QUESTIONS_PROTOCOL || envelope.kind !== OPERATOR_QUESTION_ANSWER_KIND) fail('answer identity');
  text(envelope.repository_id, 'repository_id');
  if (envelope.outcome !== 'answered' && envelope.outcome !== 'already_answered') fail('answer outcome');
  if (decodeQuestionCard(envelope.card).status !== 'answered') fail('answer card');
  if ('delivery' in envelope && !validDelivery(envelope.delivery)) fail('answer delivery');
  return value as OperatorQuestionAnswerV1;
}

export function decodeOperatorQuestionAnswerRequest(value: unknown): OperatorQuestionAnswerRequestV1 {
  if(typeof value==='object'&&value!==null&&'decision' in value){
    const request=record(value,['question_id','expected_sha256','decision'],'answer request');
    const expected=text(request.expected_sha256,'expected_sha256');
    if(!/^[a-f0-9]{64}$/u.test(expected))fail('question fingerprint');
    const decision=typeof request.decision==='object'&&request.decision!==null&&'choice_id' in request.decision
      ?{choice_id:text(record(request.decision,['choice_id'],'decision').choice_id,'choice_id')}
      :{text:text(record(request.decision,['text'],'decision').text,'answer')};
    return {question_id:text(request.question_id,'question_id'),expected_sha256:expected,decision};
  }
  const request = record(value, ['question_id', 'choice_id'], 'answer request');
  return { question_id: text(request.question_id, 'question_id'), choice_id: text(request.choice_id, 'choice_id') };
}

function validDelivery(value:unknown):boolean {return value==='pending'||value==='queued'||value==='acknowledged'||value==='unknown';}
export function decodeLogicalQuestionAnswerReceipt(value:unknown):LogicalQuestionAnswerReceipt {
  const receipt=record(value,['outcome','card','delivery'],'logical answer');
  if((receipt.outcome!=='answered'&&receipt.outcome!=='already_answered')||!validDelivery(receipt.delivery)
    ||decodeQuestionCard(receipt.card).status!=='answered')fail('logical receipt');
  return value as LogicalQuestionAnswerReceipt;
}

/** `GET /api/v1/repositories/<id>/questions`. */
export function questionsRoutePath(repositoryId: string): string {
  return `/api/v1/repositories/${encodeURIComponent(repositoryId)}/questions`;
}

/** `POST /api/v1/repositories/<id>/questions/answers`. */
export function questionAnswersRoutePath(repositoryId: string): string {
  return `${questionsRoutePath(repositoryId)}/answers`;
}
