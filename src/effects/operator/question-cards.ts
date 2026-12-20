import { AskQuestionError, questionCard, type AskQuestionV1 } from '../../core/board/attention-inbox/ask-question';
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
  type OperatorQuestionsV1,
} from '../../core/operator/questions';
import { answerAskQuestionFromCard, readAskQuestionStore } from '../board/attention-inbox/ask-question';
import { readLocalRepositoryIdAsync } from '../board/github-reads';
import { errorBody, rejectQuery, sendJson, sendRefusal, type OperatorRead } from './http-helpers';
import { registeredRepositoryPath } from './repository-policy';
import type { OperatorWriteRoute } from './write-channel';
import { OperatorWriteRefusal } from './write-run';

export interface OperatorQuestionsOptions {
  /** The state home of the server: the registry and the question store. */
  readonly env?: NodeJS.ProcessEnv;
  /** The environment of the git and gh children. */
  readonly child_env: NodeJS.ProcessEnv;
}

export function createOperatorQuestions(options: OperatorQuestionsOptions) {
  const env = options.env ?? process.env;
  const lifecycle = new AbortController();
  // A question records the GitHub numeric id of its seat; the registry id is a hash of the checkout path.
  const githubIds = new Map<string, Promise<number | null>>();

  const githubId = (path: string): Promise<number | null> => {
    const known = githubIds.get(path);
    if (known !== undefined) return known;
    const read = readLocalRepositoryIdAsync({ repo_root: path, env: options.child_env, signal: lifecycle.signal }, url => githubRemoteRepository(url) !== null);
    githubIds.set(path, read);
    read.catch(() => githubIds.delete(path));
    return read;
  };

  const storedQuestions = (): readonly AskQuestionV1[] => {
    try { return readAskQuestionStore(env).store.questions; }
    catch (error) {
      if (!(error instanceof AskQuestionError)) throw error;
      throw new OperatorWriteRefusal(503, error.code, 'The question store could not be read.', 'Repair the question store, then retry.');
    }
  };

  const repositoryQuestions = async (
    repositoryId: string, select: (question: AskQuestionV1) => boolean,
  ): Promise<readonly AskQuestionV1[]> => {
    const path = registeredRepositoryPath(repositoryId, options.env);
    const selected = storedQuestions().filter(select);
    if (selected.length === 0) return [];
    let id: number | null;
    try { id = await githubId(path); }
    catch { throw new OperatorWriteRefusal(503, 'github_unavailable', 'GitHub did not return the numeric id of this repository.', 'Check `gh auth status` in the repository, then retry.'); }
    return id === null ? [] : selected.filter(question => question.repository_id === String(id));
  };

  const read = async (input: OperatorRead): Promise<boolean> => {
    const route = OPERATOR_QUESTIONS_ROUTE.exec(input.url.pathname);
    if (route === null) return false;
    if (rejectQuery(input, 'The questions route accepts no query parameters.')) return true;
    const repositoryId = route[1]!;
    try {
      const open = await repositoryQuestions(repositoryId, question => question.state === 'open');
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

  const answer = async (repositoryId: string, questionId: string, choiceId: string): Promise<OperatorQuestionAnswerV1> => {
    const [question] = await repositoryQuestions(repositoryId, candidate => candidate.question_id === questionId);
    if (question === undefined) throw new OperatorWriteRefusal(404, 'ask_question_not_found', 'This repository has no question with this id.', 'Refresh the questions.');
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
        throw new OperatorWriteRefusal(409, error.code, error.message, `Answer in the orchestrator pane: ${questionId} <answer>`);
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
        execute: async () => ({ status: 200, body: await answer(repositoryId, request.question_id, request.choice_id) as unknown as JsonValue }),
      };
    },
  };

  return { read, write_route, close: () => lifecycle.abort() };
}
