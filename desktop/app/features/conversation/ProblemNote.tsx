import { refusalText } from "../../api/refusal-text";
import { t } from "../../i18n";
import { Button, Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../../ui";
import { conversationStopped, type ConversationProblem } from "./conversation-state";
import { CONVERSATION_REFUSALS } from "./PaneFocus";

export function ProblemNote(props: { readonly problem: ConversationProblem; readonly onReconnect: () => void }) {
  const body = () => {
    const problem = props.problem;
    const next = t(problem.state === "ended" ? "conversation.problem.ended.body" : conversationStopped(problem) ? "code.retry" : "conversation.problem.retry");
    return problem.state === "refused" ? `${refusalText(problem.refusal.code, CONVERSATION_REFUSALS)} ${next}` : next;
  };
  return (
    <Empty testID={`conversation-problem-${props.problem.state}`} class="flex-1">
      <EmptyHeader>
        <EmptyTitle>{t(`conversation.problem.${props.problem.state}`)}</EmptyTitle>
        <EmptyDescription>{body()}</EmptyDescription>
      </EmptyHeader>
      <If when={conversationStopped(props.problem)}>
        <EmptyContent>
          <Button testID="conversation-reconnect" size="sm" onPress={props.onReconnect}>
            {t("conversation.reconnect")}
          </Button>
        </EmptyContent>
      </If>
    </Empty>
  );
}
