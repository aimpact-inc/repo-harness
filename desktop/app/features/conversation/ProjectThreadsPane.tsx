import { signal, Text, View, type Accessor } from "nsh";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import type { CodeSelection, ThreadPick } from "../../api/client";
import { WorkerTile } from "../../components/WorkerTile";
import { t } from "../../i18n";
import { Button, Empty, EmptyDescription, EmptyHeader, Icon, Item, ItemContent, ScrollArea } from "../../ui";
import { QuestionsSection } from "../questions/QuestionsSection";
import type { QuestionFeedView } from "../questions/question-feed";
import { createConversation } from "./conversation-state";
import { ProblemNote } from "./ConversationView";
import { ThreadsPane } from "./ThreadsPane";
import type { ThreadFacts } from "./thread-facts";
import { chatRows } from "./thread-list";

export interface ProjectThreadsPaneProps {
  readonly repositoryId: string;
  readonly facts: ThreadFacts;
  readonly activity: DevActivitySnapshotV2 | null;
  readonly questions: QuestionFeedView;
  readonly onCode: (selection: CodeSelection) => void;
  readonly onQuote: (who: string, text: string) => void;
  readonly onOpenPage: (name: string | null) => void;
}

/** An explicit seat pick owns the existing repository conversation lease. Unmount releases only that lease. */
function ProjectWorker(props: ProjectThreadsPaneProps & {
  readonly pick: Accessor<ThreadPick | null>;
  readonly onPick: (next: ThreadPick | null) => void;
}) {
  const chat = createConversation(() => props.repositoryId, { current: props.pick, pick: props.onPick });
  return (
    <If when={chat.workerId() !== null} else={
      <View class="flex-1 min-h-0 gap-3">
        <Button testID="project-thread-back" size="sm" variant="ghost" class="self-start" onPress={() => props.onPick(null)}>
          <Icon name="arrow-left" />{t("conversation.back")}
        </Button>
        <If when={chat.problem()} else={
          <Empty class="flex-1"><EmptyHeader><EmptyDescription>
            {t(chat.conversation() === null ? "conversation.loading" : "conversation.worker.unavailable")}
          </EmptyDescription></EmptyHeader></Empty>
        }>
          {(problem) => <ProblemNote problem={problem()} onReconnect={chat.reconnect}/>}
        </If>
      </View>
    }>
      <ThreadsPane
        conversation={chat.conversation()} facts={props.facts} activity={props.activity}
        workerId={chat.workerId()} workerFocus={chat.workerFocus()}
        canObserveWorker={chat.canObserveWorker()} canFocusWorker={chat.canFocusWorker()}
        departedWorkerFocus={chat.departedWorkerFocus()}
        questions={issue => <QuestionsSection repositoryId={props.repositoryId} issue={issue} questions={props.questions}/>}
        onPickWorker={chat.pickWorker} onOpenWorkerPane={chat.openWorkerPane}
        onDismissDepartedWorkerFocus={chat.dismissDepartedWorkerFocus}
        onQuote={props.onQuote} onOpenPage={props.onOpenPage}
        onCode={selection => { props.onPick(null); props.onCode(selection); }}
      />
    </If>
  );
}

/** Shows project-scoped cached seat facts without opening a transcript grant. Selecting a thread mounts its viewer. */
export function ProjectThreadsPane(props: ProjectThreadsPaneProps) {
  const pick = signal<ThreadPick | null>(null);
  const rows = () => chatRows(props.repositoryId, props.facts).filter(row => row.seat_ref !== null);
  return (
    <View testID="project-threads-pane" role="region" accessibilityLabel={t("conversation.workers")} class="flex-1 min-h-0 gap-3">
      <If when={pick() !== null} else={
        <>
          <Text role="header" class="text-base font-semibold text-foreground">{t("conversation.workers")}</Text>
          <ScrollArea class="flex-1 min-h-0" contentClass="gap-2">
            <Each of={rows()} key={row => row.seat_ref!}>
              {row => <Item testID={`project-thread-${row().address}`} size="sm" class="gap-2"
                accessibilityLabel={[row().name, row().address, row().host, t(`conversation.state.${row().state}`)].join(", ")}
                onPress={() => { const ref = row().seat_ref; if (ref !== null) pick.set({ thread_id: null, seat_ref: ref }); }}>
                <If when={row().family}>{family => <WorkerTile family={family()} label={row().host}/>}</If>
                <ItemContent class="gap-1">
                  <Text class="text-sm text-foreground line-clamp-1">{row().name}</Text>
                  <Text class="text-xs text-muted-foreground line-clamp-1">{row().host} · {t(`conversation.state.${row().state}`)}</Text>
                </ItemContent>
              </Item>}
            </Each>
            <If when={rows().length === 0}>
              <Empty><EmptyHeader><EmptyDescription>{t(
                props.facts.seatsRead === "reading" ? "conversation.loading" :
                props.facts.seatsRead === "unavailable" ? "rail.chats.unread" : "conversation.workers.none"
              )}</EmptyDescription></EmptyHeader></Empty>
            </If>
          </ScrollArea>
        </>
      }>
        <ProjectWorker {...props} pick={pick} onPick={pick.set}/>
      </If>
    </View>
  );
}
