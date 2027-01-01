import type { LogicalQuestionDecision } from '@rh/core/board/attention-inbox/ask-question';
import {
  decodeOperatorQuestionAnswer,
  decodeOperatorQuestions,
  questionAnswersRoutePath,
  questionsRoutePath,
  type OperatorQuestionAnswerV1,
  type OperatorQuestionsV1,
} from "@rh/core/operator/questions";
import { getJson, type ApiReadResult } from "../../api/client";
import { postDecodedWrite, type OperatorWriteAnswer } from "../../api/write-result";

export function fetchQuestions(
  origin: string,
  repositoryId: string,
  signalAbort?: AbortSignal,
): Promise<ApiReadResult<OperatorQuestionsV1>> {
  return getJson(origin, questionsRoutePath(repositoryId), decodeOperatorQuestions, signalAbort);
}

export function answerQuestion(
  repositoryId: string,
  questionId: string,
  choiceId: string,
  expected?: string,
): Promise<OperatorWriteAnswer<OperatorQuestionAnswerV1>> {
  return postDecodedWrite(
    questionAnswersRoutePath(repositoryId),
    expected?{question_id:questionId,expected_sha256:expected,decision:{choice_id:choiceId}}:{ question_id: questionId, choice_id: choiceId },
    decodeOperatorQuestionAnswer,
  );
}

export function answerLogicalQuestion(repositoryId:string,questionId:string,expected:string,decision:LogicalQuestionDecision):Promise<OperatorWriteAnswer<OperatorQuestionAnswerV1>> {
  return postDecodedWrite(questionAnswersRoutePath(repositoryId),{question_id:questionId,expected_sha256:expected,decision},decodeOperatorQuestionAnswer);
}
