import { questionFingerprint, type LogicalQuestionDecision, type LogicalQuestionDelivery } from '@rh/core/board/attention-inbox/ask-question';
import { batch, computed, effect, signal, Text, View } from "nsh";
import type { DecisionPromptCardV1 } from "@rh/core/board/cards";
import type { OperatorWriteFailure } from "../../api/write-result";
import { refusalText } from "../../api/refusal-text";
import { t, type OperatorMessageKey } from "../../i18n";
import { Alert, AlertDescription, AlertTitle, Card, CardHeader, CardTitle, Input, Button } from "../../ui";
import type { QuestionFeedView, QuestionFeedScope } from "./question-feed";
import { CardView } from "../cards/CardView";
import { answerQuestion, answerLogicalQuestion } from "./questions-api";

export interface QuestionsSectionProps {
  readonly repositoryId: string | null;
  /** Only the questions of this issue, without the note on a failed read. */
  readonly issue?: number;
  readonly questions: QuestionFeedView;
}

/** A card whose answer the service returned in this view. */
interface SettledCard {
  readonly card: DecisionPromptCardV1;
  readonly already: boolean;
  readonly delivery?:LogicalQuestionDelivery;
}

interface QuestionFailure {
  /** Each failure gives the prompt a new key, because DecisionPrompt keeps its submitted page. */
  readonly attempt: number;
  readonly text: string;
}

const REFUSALS: Readonly<Record<string, OperatorMessageKey>> = {
  ask_card_choice_invalid: "questions.refused.choice",
  ask_card_out_of_scope: "questions.refused.window",
  ask_question_not_found: "questions.refused.gone",
};

function failureText(failure: OperatorWriteFailure): string {
  if (failure.state === "refused") {
    return refusalText(failure.error.code, REFUSALS);
  }
  return failure.state === "reload_required" ? t("write.reload.body") : t("questions.unconfirmed");
}

/**
 * The open `rh ask` questions of the current repository. An ordinary choice goes
 * to the question service, which keeps the first answer; every other card shows
 * the terminal pane that can answer it. No open question renders nothing.
 */
export function QuestionsSection(props: QuestionsSectionProps) {
  const settled = signal<Readonly<Record<string, SettledCard>>>({});
  const failures = signal<Readonly<Record<string, QuestionFailure>>>({});
  let shownRepositoryId: string | null = null;
  let shownScope: QuestionFeedScope | null = null;

  effect(() => {
    const repositoryId=props.repositoryId,scope=props.questions.scope();
    if (repositoryId !== shownRepositoryId || scope !== shownScope) {
      shownRepositoryId=repositoryId;
      shownScope=scope;
      batch(()=>{settled.set({});failures.set({});});
    }
  });
  const observation=()=>props.repositoryId===null?undefined:props.questions.rows().get(props.repositoryId);
  const readFailed=()=>observation()?.state==="unavailable"&&props.issue===undefined;
  const open=()=> (observation()?.cards ?? []).filter(card=>props.issue===undefined||card.issue===props.issue);

  // A read that started before an answer still lists its question as open, so the settled card wins.
  const cards = computed<readonly DecisionPromptCardV1[]>(() => {
    const answered = settled();
    const listed = open();
    const listedIds = new Set(listed.map((card) => card.question_id));
    return [
      ...listed.map((card) => answered[card.question_id]?.card ?? card),
      ...Object.values(answered).map((entry) => entry.card).filter((card) => !listedIds.has(card.question_id)),
    ];
  });

  const submit = async (card:DecisionPromptCardV1, decision:LogicalQuestionDecision) => {
    const questionId=card.question_id;
    const repositoryId = props.repositoryId, scope=props.questions.scope();
    if (repositoryId === null || scope===null || !scope.registered.includes(repositoryId)) return;
    const answer=card.delivery==='pm_inbox'?await answerLogicalQuestion(repositoryId,questionId,questionFingerprint(card),decision)
      :'choice_id' in decision?await answerQuestion(repositoryId,questionId,decision.choice_id):null;
    if(answer===null)return;
    if (repositoryId !== shownRepositoryId || repositoryId !== props.repositoryId || scope!==shownScope || scope!==props.questions.scope()) return;
    if (answer.state === "ok") {
      const { card, outcome, delivery } = answer.value;
      settled.update((current) => ({ ...current, [questionId]: { card, already: outcome === "already_answered", delivery } }));
      return;
    }
    batch(() => {
      failures.update((current) => ({
        ...current,
        [questionId]: { attempt: (current[questionId]?.attempt ?? 0) + 1, text: failureText(answer) },
      }));
      props.questions.reload(repositoryId);
    });
  };

  return (
    <If when={cards().length > 0 || readFailed()}>
      <Card testID="questions-section" size="sm" class="gap-4">
        <CardHeader>
          <CardTitle>{t("questions.title")}</CardTitle>
        </CardHeader>
        <If when={readFailed()}>
          <Alert variant="warning">
            <AlertTitle>{t("questions.unavailable.title")}</AlertTitle>
            <AlertDescription>{t("questions.unavailable.body")}</AlertDescription>
          </Alert>
        </If>
        <Each
          of={cards()}
          key={(card) => `${card.question_id}:${card.status}:${failures()[card.question_id]?.attempt ?? 0}`}
        >
          {(card) => {
            const id = card().question_id;
            const decisionText=signal('');
            return (
              <View testID={`question-${id}`} class="gap-2">
                <CardView card={card()} onAnswer={(choiceId) => void submit(card(), {choice_id:choiceId})} />
                <If when={card().delivery==='pm_inbox'&&card().status==='open'&&!card().answerable_by_card}>
                  <Input testID={`question-decision-${id}`} value={decisionText()} onChange={event=>decisionText.set(event.value)} placeholder={t('questions.ownerDecision')} />
                  <Button testID={`question-owner-submit-${id}`} size="sm" disabled={decisionText().trim()===''} onPress={()=>void submit(card(),{text:decisionText()})}>{t('questions.recordDecision')}</Button>
                </If>
                <If when={settled()[id]?.delivery}>
                  {delivery=><Text class="text-sm text-muted-foreground">{t(delivery()==='acknowledged'?'questions.deliveryAcknowledged':delivery()==='queued'?'questions.deliveryQueued':'questions.deliveryPending')}</Text>}
                </If>
                <If when={settled()[id]?.already}>
                  <Text class="text-sm text-muted-foreground">{t("questions.firstAnswerStays")}</Text>
                </If>
                <If when={card().status === "open" ? failures()[id] : undefined}>
                  {(failure) => (
                    <Alert variant="destructive" live>
                      <AlertTitle>{t("questions.refused.title")}</AlertTitle>
                      <AlertDescription>{failure().text}</AlertDescription>
                    </Alert>
                  )}
                </If>
              </View>
            );
          }}
        </Each>
      </Card>
    </If>
  );
}
