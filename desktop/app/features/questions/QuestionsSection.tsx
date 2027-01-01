import { questionFingerprint, type LogicalQuestionDecision, type LogicalQuestionDelivery } from '@rh/core/board/attention-inbox/ask-question';
import { batch, computed, effect, signal, Text, View } from "nsh";
import type { DecisionPromptCardV1 } from "@rh/core/board/cards";
import type { OperatorWriteFailure } from "../../api/write-result";
import { refusalText } from "../../api/refusal-text";
import { t, type OperatorMessageKey } from "../../i18n";
import { Alert, AlertDescription, AlertTitle, Card, CardHeader, CardTitle, Input, Button } from "../../ui";
import { pollBoardCache } from "../board/board-api";
import { CardView } from "../cards/CardView";
import { answerQuestion, answerLogicalQuestion, fetchQuestions } from "./questions-api";

export interface QuestionsSectionProps {
  readonly origin: string | null;
  readonly repositoryId: string | null;
  /** Only the questions of this issue, without the note on a failed read. */
  readonly issue?: number;
  readonly refreshTick: number;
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
  const open = signal<readonly DecisionPromptCardV1[]>([]);
  const readFailed = signal(false);
  const settled = signal<Readonly<Record<string, SettledCard>>>({});
  const failures = signal<Readonly<Record<string, QuestionFailure>>>({});
  const reread = signal(0);
  let shownRepositoryId: string | null = null;

  effect(() => {
    const origin = props.origin;
    const repositoryId = props.repositoryId;
    const _tick = props.refreshTick;
    const _reread = reread();
    if (repositoryId !== shownRepositoryId) {
      shownRepositoryId = repositoryId;
      batch(() => {
        open.set([]);
        readFailed.set(false);
        settled.set({});
        failures.set({});
      });
    }
    if (origin === null || repositoryId === null) return;
    return pollBoardCache((signal) => {
      void fetchQuestions(origin, repositoryId, signal).then((answer) => {
        if (signal.aborted) return;
        const { issue } = props;
        if (answer.ok) open.set(answer.data.questions.filter((card) => issue === undefined || card.issue === issue));
        readFailed.set(!answer.ok && issue === undefined);
      });
    });
  });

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
    const repositoryId = props.repositoryId;
    if (repositoryId === null) return;
    const answer=card.delivery==='pm_inbox'?await answerLogicalQuestion(repositoryId,questionId,questionFingerprint(card),decision)
      :'choice_id' in decision?await answerQuestion(repositoryId,questionId,decision.choice_id):null;
    if(answer===null)return;
    if (repositoryId !== shownRepositoryId) return;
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
      reread.update((count) => count + 1);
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
