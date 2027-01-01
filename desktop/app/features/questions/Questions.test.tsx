import { describe, expect, open, test } from "nsh/test";
import { answerLogicalQuestion, questionFingerprint, answerQuestionFromCard, answerQuestionInPane, createAskQuestion, questionCard, type QuestionBoundaryV1 } from "@rh/core/board/attention-inbox/ask-question";
import { translate } from "../../i18n";

const repositoryId = "repo_0123456789abcdef";
const path = `/api/v1/repositories/${repositoryId}/questions`;
const answered_at = "2026-12-20T00:01:00.000Z";

const ask = (question_id: string, question: string, boundary: QuestionBoundaryV1) =>
  createAskQuestion({
    question_id, question, boundary, repository_id: "42", thread_id: "issue:9", issue: 9,
    choices: [{ id: "left", label: "Left path" }, { id: "right", label: "Right path" }],
    created_at: "2026-12-20T00:00:00.000Z",
  });
const ordinary = ask("q-ordinary", "Which path?", "ordinary");
const release = ask("q-release", "Release it?", "release");

const openBoard = (write: (path: string, body: string) => unknown,cards=[questionCard(ordinary),questionCard(release)]) =>
  open("../../test-entries/QuestionCardsEntry.tsx", {
    width: 1100,
    height: 1000,
    network: {
      [`http://127.0.0.1:1${path}`]: {
        body: JSON.stringify({
          protocol: 1, kind: "operator_questions", repository_id: repositoryId,
          questions: cards,
        }),
      },
    },
    modules: { "repo-harness-native": { "OperatorHost.randomUuid": "request", "OperatorHost.postWrite": write } },
  });
const reply = (outcome: string, card: unknown) => ({
  status: 200,
  body: JSON.stringify({ protocol: 1, kind: "operator_question_answer", repository_id: repositoryId, outcome, card }),
});
const submit = `role:button[${translate("en", "questions.submit")}]`;
const choice = (id: string, label: string) => `id:question-${id} >> role:button[${label}]`;

describe("Desktop question cards", () => {
  test("an ordinary choice posts once and shows the stored answer; a restricted card offers no choice", async () => {
    const writes: unknown[] = [];
    const app = await openBoard((to, body) => {
      writes.push([to, JSON.parse(body)]);
      return reply("answered", questionCard(answerQuestionFromCard(ordinary, { choice_id: "right", answered_at }).question));
    });
    await app.waitFor("id:question-q-ordinary");
    expect(app.accessibility(choice("q-release", "Left path"))?.disabled).toBe(true);
    expect(app.texts()).toContain(translate("en", "questions.answerInOrchestratorPane", { id: "q-release" }));

    await app.press(choice("q-ordinary", "Right path"));
    expect(writes).toEqual([]);
    await app.press(submit);
    await app.waitFor(`text:${translate("en", "questions.answer", { answer: "Right path" })}`);
    expect(writes).toEqual([[`${path}/answers`, { request_id: "request", question_id: "q-ordinary", choice_id: "right" }]]);
    expect(app.shows("id:question-q-release")).toBe(true);
  });

  test("a logical restricted owner records explicit words with a separate pending delivery", async()=>{
    const logical={...release,delivery:'pm_inbox' as const};
    const writes:unknown[]=[];
    const app=await openBoard((to,body)=>{
      writes.push([to,JSON.parse(body)]);
      const answered=answerLogicalQuestion(logical,'owner',{text:'Do not release'},answered_at);
      return {status:200,body:JSON.stringify({protocol:1,kind:'operator_question_answer',repository_id:repositoryId,outcome:'answered',
        card:questionCard(answered.question),delivery:'pending'})};
    },[questionCard(logical)]);
    await app.waitFor('id:question-decision-q-release');
    expect(app.accessibility(choice('q-release','Left path'))?.disabled).toBe(true);
    await app.type('id:question-decision-q-release','Do not release');
    await app.press('id:question-owner-submit-q-release');
    await app.waitFor(`text:${translate('en','questions.deliveryPending')}`);
    expect(writes).toEqual([[`${path}/answers`,{request_id:'request',question_id:'q-release',expected_sha256:questionFingerprint(questionCard(logical)),decision:{text:'Do not release'}}]]);
  });

  test("a question that a pane answered first keeps that answer", async () => {
    const app = await openBoard(() =>
      reply("already_answered", questionCard(answerQuestionInPane(ordinary, { answer: "neither", answered_at }).question)));
    await app.waitFor("id:question-q-ordinary");
    await app.press(choice("q-ordinary", "Left path"));
    await app.press(submit);
    await app.waitFor(`text:${translate("en", "questions.firstAnswerStays")}`);
    expect(app.texts()).toContain(translate("en", "questions.answeredInPane"));
  });

  test("a refused answer shows the reason and the card takes a choice again", async () => {
    const app = await openBoard(() => ({
      status: 503,
      body: JSON.stringify({ error: { code: "busy", message: "Another write runs.", next_action: "Retry." } }),
    }));
    await app.waitFor("id:question-q-ordinary");
    await app.press(choice("q-ordinary", "Left path"));
    await app.press(submit);
    await app.waitFor(`text:${translate("en", "questions.refused.title")}`);
    expect(app.texts()).toContain(translate("en", "write.refused.busy"));
    expect(app.texts().join(" ")).not.toContain("Another write runs.");
    expect(app.accessibility(choice("q-ordinary", "Left path"))?.disabled ?? false).toBe(false);
  });
});
