import { AskQuestionError, questionCard, questionFingerprint, type AskQuestionV1 } from '../../core/board/attention-inbox/ask-question';
import { githubRemoteRepository } from '../../core/board/source';
import type { JsonValue } from '../../core/evidence/types';
import {
  OPERATOR_QUESTION_ANSWER_KIND,
  OPERATOR_QUESTION_ANSWERS_ROUTE,
  OPERATOR_QUESTIONS_KIND,
  OPERATOR_QUESTIONS_PROTOCOL,
  OPERATOR_QUESTIONS_ROUTE,
  decodeOperatorQuestionAnswerRequest,
  type OperatorQuestionAnswerV1,
  type OperatorQuestionAnswerRequestV1,
  type OperatorQuestionsV1,
} from '../../core/operator/questions';
import { answerAskQuestionFromCard, readAskQuestionStore } from '../board/attention-inbox/ask-question';
import { selectLocalGitHubRepository } from '../board/github-reads';
import { errorBody, rejectQuery, sendJson, sendRefusal, type OperatorRead } from './http-helpers';
import { registeredRepositoryPath } from './repository-policy';
import type { PmSupervisorClient } from './pm-supervisor-client';
import type { OperatorWriteRoute } from './write-channel';
import { OperatorWriteRefusal } from './write-run';

const DISPLAY_ID_TTL_MS = 5 * 60_000;
type QuestionQuery = { kind: 'list' } | { kind: 'answer'; questionId: string };

export interface OperatorQuestionsOptions {
  /** The state home of the server: the registry and the question store. */
  readonly env?: NodeJS.ProcessEnv;
  /** The environment of the git and gh children. */
  readonly child_env: NodeJS.ProcessEnv;
  readonly queue?: PmSupervisorClient;
}

export function createOperatorQuestions(options: OperatorQuestionsOptions) {
  const env = options.env ?? process.env;
  const lifecycle = new AbortController();
  const displayIds = new Map<string, { remotesDigest: string; expiresAt: number; id: Promise<number> }>();

  const githubId = async (path: string, purpose: QuestionQuery['kind']): Promise<number | null> => {
    const repository = await selectLocalGitHubRepository(
      { repo_root: path, env: options.child_env, signal: lifecycle.signal }, url => githubRemoteRepository(url) !== null,
    );
    if (repository === null) {
      displayIds.delete(path);
      return null;
    }
    // GitHub can reuse a repository name. Limit display reuse and always resolve an answer against GitHub.
    const known = displayIds.get(path);
    const now = Date.now();
    if (purpose === 'list' && known?.remotesDigest === repository.remotesDigest && now < known.expiresAt) return known.id;
    const id = repository.readId();
    displayIds.set(path, { remotesDigest: repository.remotesDigest, expiresAt: now + DISPLAY_ID_TTL_MS, id });
    id.catch(() => { if (displayIds.get(path)?.id === id) displayIds.delete(path); });
    return id;
  };

  const storedQuestions = (): readonly AskQuestionV1[] => {
    try { return readAskQuestionStore(env).store.questions; }
    catch (error) {
      if (!(error instanceof AskQuestionError)) throw error;
      throw new OperatorWriteRefusal(503, error.code, 'The question store could not be read.', 'Repair the question store, then retry.');
    }
  };

  const repositoryQuestions = async (repositoryId: string, query: QuestionQuery): Promise<readonly AskQuestionV1[]> => {
    const path = registeredRepositoryPath(repositoryId, options.env);
    const selected = storedQuestions().filter(question =>
      query.kind === 'list' ? question.state === 'open' : question.question_id === query.questionId);
    if (selected.length === 0) return [];
    let id: number | null;
    try { id = await githubId(path, query.kind); }
    catch { throw new OperatorWriteRefusal(503, 'github_unavailable', 'GitHub did not return the numeric id of this repository.', 'Check `gh auth status` in the repository, then retry.'); }
    return id === null ? [] : selected.filter(question => question.repository_id === String(id));
  };

  const read = async (input: OperatorRead): Promise<boolean> => {
    const route = OPERATOR_QUESTIONS_ROUTE.exec(input.url.pathname);
    if (route === null) return false;
    if (rejectQuery(input, 'The questions route accepts no query parameters.')) return true;
    const repositoryId = route[1]!;
    try {
      const open = await repositoryQuestions(repositoryId, { kind: 'list' });
      const body: OperatorQuestionsV1 = {
        protocol: OPERATOR_QUESTIONS_PROTOCOL, kind: OPERATOR_QUESTIONS_KIND, repository_id: repositoryId, questions: open.map(questionCard),
      };
      sendJson(input.response, 200, body, input.headOnly);
    } catch (error) {
      if (!(error instanceof OperatorWriteRefusal)) throw error;
      sendRefusal(input.request, input.response, error.status, errorBody(error.code, error.message, error.next_action), input.headOnly);
    }
    return true;
  };

  const answer = async (repositoryId: string, request:OperatorQuestionAnswerRequestV1): Promise<OperatorQuestionAnswerV1> => {
    const questionId=request.question_id;
    const [question] = await repositoryQuestions(repositoryId, { kind: 'answer', questionId });
    if (question === undefined) throw new OperatorWriteRefusal(404, 'ask_question_not_found', 'This repository has no question with this id.', 'Refresh the questions.');
    if(question.delivery==='pm_inbox'){
      if(!options.queue)throw new OperatorWriteRefusal(503,'supervisor_unavailable','The logical question owner service is unavailable.','Retry after the Supervisor is running.');
      if(!('decision' in request))throw new OperatorWriteRefusal(409,'pm_question_refused','This logical question requires an exact displayed decision.','Read the current question again.');
      if(questionFingerprint(questionCard(question))!==request.expected_sha256)throw new OperatorWriteRefusal(409,'pm_question_refused','The displayed question changed.','Read the current question again.');
      const receipt=await options.queue.answerQuestion(repositoryId,questionId,request.expected_sha256,request.decision);
      return {protocol:OPERATOR_QUESTIONS_PROTOCOL,kind:OPERATOR_QUESTION_ANSWER_KIND,repository_id:repositoryId,...receipt};
    }
    const choiceId='choice_id' in request?request.choice_id:'choice_id' in request.decision?request.decision.choice_id:null;
    if(choiceId===null)throw new OperatorWriteRefusal(409,'ask_card_out_of_scope','Historical questions require the original ordinary choice.','Select an offered ordinary choice.');
    try {
      // The Operator has no mailbox binding and never borrows the key of a seat that started it.
      // The seat that asked finishes the pending close.
      const result = answerAskQuestionFromCard({ question_id: questionId, choice_id: choiceId, env, mailbox: null });
      return {
        protocol: OPERATOR_QUESTIONS_PROTOCOL, kind: OPERATOR_QUESTION_ANSWER_KIND, repository_id: repositoryId,
        outcome: result.outcome, card: questionCard(result.question),
      };
    } catch (error) {
      // Only these two codes prove that no answer was stored. A store failure can follow the stored
      // answer, so it stays an uncertain outcome of the write run.
      if (error instanceof AskQuestionError && error.code === 'ask_card_out_of_scope') {
        throw new OperatorWriteRefusal(409, error.code, error.message, 'This historical question cannot authorize the action. Ask again through the project PM, then record your explicit owner decision in Questions.');
      }
      if (error instanceof AskQuestionError && error.code === 'ask_card_choice_invalid') {
        throw new OperatorWriteRefusal(422, error.code, error.message, 'Select one of the offered choices.');
      }
      throw error;
    }
  };

  const write_route: OperatorWriteRoute = {
    id: 'question_answers',
    path: OPERATOR_QUESTION_ANSWERS_ROUTE,
    decode(fields, params) {
      const request = decodeOperatorQuestionAnswerRequest(fields);
      const repositoryId = params[0]!;
      return {
        operation: 'question_answer', target: `question_answers:${repositoryId}`, input: { ...request },
        execute: async () => ({ status: 200, body: await answer(repositoryId, request) as unknown as JsonValue }),
        ...('decision' in request?{reconcile:async()=>{
          const [current]=await repositoryQuestions(repositoryId,{kind:'answer',questionId:request.question_id});
          if(!current||current.delivery!=='pm_inbox'||current.state!=='answered'||questionFingerprint(questionCard(current))!==request.expected_sha256)return null;
          return {status:200,body:{protocol:OPERATOR_QUESTIONS_PROTOCOL,kind:OPERATOR_QUESTION_ANSWER_KIND,repository_id:repositoryId,
            outcome:'already_answered',card:questionCard(current),delivery:'unknown'} as unknown as JsonValue};
        }}:{}),
      };
    },
  };

  return { read, write_route, close: () => lifecycle.abort() };
}
