import { CodeArea, type CodeLayouts } from "./CodeArea";
import type { CodeSelection } from "../../api/client";
import { Text, View } from "nsh";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import { t } from "../../i18n";
import {
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Icon,
} from "../../ui";
import { QuestionsSection } from "../questions/QuestionsSection";
import type { QuestionFeedView } from "../questions/question-feed";
import { createConversation, type OpenThread } from "./conversation-state";
import { ConversationView } from "./ConversationView";
import type { ThreadFacts } from "./thread-facts";

export interface ConversationPageProps {
  readonly layouts: CodeLayouts;
  readonly code: CodeSelection | null;
  readonly writable: boolean;
  readonly onCode: (selection: CodeSelection) => void;
  /** The repository that the user opened. Null: the page reads nothing. */
  readonly openedRepositoryId: string | null;
  readonly questions: QuestionFeedView;
  readonly activity: DevActivitySnapshotV2 | null;
  /** The seats, questions, titles and pages of the opened repository. The sidebar shows the same read. */
  readonly facts: ThreadFacts;
  readonly thread: OpenThread;
  /** The registered repository in the title bar. */
  readonly selection: { readonly id: string; readonly label: string } | null;
  readonly onConnect: (repositoryId: string) => void;
  /** Opens one page, or the list of all pages. */
  readonly onOpenPage: (name: string | null) => void;
}

/** Its mount opens the lease and its unmount closes it, so it exists only while the user's request holds. */
function OpenConversation(props: ConversationPageProps) {
  const chat = createConversation(() => props.openedRepositoryId, props.thread);
  return (
    <If when={props.code} else={
      <ConversationView
        onCode={props.onCode}
        conversation={chat.conversation()}
        problem={chat.problem()}
        stale={chat.stale()}
        workerId={chat.workerId()}
        facts={props.facts}
        activity={props.activity}
        questions={(issue) => (
          <QuestionsSection
            repositoryId={props.openedRepositoryId}
            issue={issue}
            questions={props.questions}
          />
        )}
        composer={chat.composer()}
        draftMoved={chat.draftMoved()}
        canSend={chat.canSend()}
        focus={chat.focus()}
        canFocus={chat.canFocus()}
        workerFocus={chat.workerFocus()}
        canObserveWorker={chat.canObserveWorker()}
        canFocusWorker={chat.canFocusWorker()}
        departedWorkerFocus={chat.departedWorkerFocus()}
        onPickWorker={chat.pickWorker}
        onReconnect={chat.reconnect}
        onDraft={chat.setDraft}
        onAdoptDraft={chat.adoptDraft}
        onClearDraft={chat.clearDraft}
        onQuote={(who, text) => chat.setQuote({ who, text })}
        onClearQuote={() => chat.setQuote(null)}
        onSend={chat.send}
        onOpenPane={chat.openPane}
        onOpenWorkerPane={chat.openWorkerPane}
        onDismissDepartedWorkerFocus={chat.dismissDepartedWorkerFocus}
        onOpenPage={props.onOpenPage}
      />
    }>
      <CodeArea layouts={props.layouts} chat={chat} selection={props.code!} writable={props.writable} />
    </If>
  );
}

/** The conversation of one registered repository. Without a user's request it offers one and asks for no grant. */
export function ConversationPage(props: ConversationPageProps) {
  return (
    <View testID="conversation-page" class={props.code ? "min-h-0 flex-1 bg-background p-3" : "min-h-0 flex-1 bg-background px-8 pt-6 pb-4"}>
      <If when={props.openedRepositoryId !== null}>
        <OpenConversation {...props} />
      </If>
      <If when={props.openedRepositoryId === null && props.selection === null}>
        <View testID="conversation-no-repository" class="flex-1 items-center justify-center">
          <Text class="text-sm text-muted-foreground">{t("conversation.noRepository")}</Text>
        </View>
      </If>
      <If when={props.openedRepositoryId === null ? props.selection : null}>
        {(selection) => (
          <Empty testID="conversation-connect-panel" class="flex-1">
            <EmptyHeader>
              <EmptyTitle>{t("conversation.connect.title", { repository: selection().label })}</EmptyTitle>
              <EmptyDescription>{t("conversation.connect.body")}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <View class="flex-row flex-wrap justify-center gap-2">
                <Button testID="conversation-connect" size="sm" onPress={() => props.onConnect(selection().id)}>
                  {t("conversation.connect")}
                </Button>
                <Button testID="conversation-open-pages" size="sm" variant="outline" onPress={() => props.onOpenPage(null)}>
                  <Icon name="file-text" />
                  {t("conversation.pages.all")}
                </Button>
              </View>
            </EmptyContent>
          </Empty>
        )}
      </If>
    </View>
  );
}
