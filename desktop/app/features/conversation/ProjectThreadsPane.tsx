import { Text, View, type Accessor } from "nsh";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import type { CodeSelection, ThreadPick } from "../../api/client";
import { WorkerTile } from "../../components/WorkerTile";
import { t } from "../../i18n";
import { Badge, Button, Empty, EmptyDescription, EmptyHeader, Icon, Item, ItemContent, ScrollArea } from "../../ui";
import { QuestionsSection } from "../questions/QuestionsSection";
import type { QuestionFeedView } from "../questions/question-feed";
import type { ConversationController } from "./conversation-state";
import { ProblemNote } from "./ProblemNote";
import { ConversationPages, ThreadsPane } from "./ThreadsPane";
import type { ThreadFacts } from "./thread-facts";
import { chatRows, pullOf, THREAD_GROUPS, type ChatRow, type ThreadRow } from "./thread-list";

export interface ProjectThreadsPaneProps {
  readonly repositoryId: string;
  readonly facts: ThreadFacts;
  readonly activity: DevActivitySnapshotV2 | null;
  readonly chat: ConversationController | null;
  readonly questions: QuestionFeedView;
  readonly onCode: (selection: CodeSelection) => void;
  readonly onQuote: (who: string, text: string) => void;
  readonly onOpenPage: (name: string | null) => void;
  /** The open thread. The page keeps it, so the panel stays while a thread is read. */
  readonly pick: Accessor<ThreadPick | null>;
  readonly onPick: (next: ThreadPick | null) => void;
  /** Closes the panel where it lies over the conversation. */
  readonly onClose: (() => void) | undefined;
}

/** The threads of a project that somebody works on. */
export const projectThreads = ({ repositoryId, facts }: Pick<ProjectThreadsPaneProps, "repositoryId" | "facts">): readonly ChatRow[] =>
  chatRows(repositoryId, facts);


/** Renders the selected Worker from the existing shared repository read. */
function ProjectWorker(props: ProjectThreadsPaneProps & { readonly chat: ConversationController }) {
  const chat = props.chat;
  return (
    <If when={chat.workerId() !== null || (chat.conversation() !== null && chat.departedWorkerFocus() !== null)} else={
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
      <If when={chat.stale()}><Text testID="conversation-stale" accessibilityLiveRegion="polite" class="text-xs text-warning-text">{t("conversation.stale")}</Text></If>
      <ThreadsPane
        conversation={chat.conversation()} facts={props.facts} activity={props.activity}
        workerId={chat.workerId()} workerFocus={chat.workerFocus()}
        canObserveWorker={chat.canObserveWorker()} canFocusWorker={chat.canFocusWorker()}
        departedWorkerFocus={chat.departedWorkerFocus()}
        questions={issue => <QuestionsSection repositoryId={props.repositoryId} issue={issue} questions={props.questions}/>}
        onPickWorker={chat.pickWorker} onOpenWorkerPane={chat.openWorkerPane}
        onDismissDepartedWorkerFocus={chat.dismissDepartedWorkerFocus}
        onQuote={props.onQuote} onOpenPage={props.onOpenPage}
        onCode={props.onCode}
      />
    </If>
  );
}

/** Shows project-scoped cached seat facts without opening a transcript grant. Selecting a thread mounts its viewer. */
export function ProjectThreadsPane(props: ProjectThreadsPaneProps) {
  const groups = () => THREAD_GROUPS.flatMap((id) => {
    const rows = projectThreads(props).filter((row) => (row.state === "stuck" ? "running" : row.state) === id);
    return rows.length === 0 ? [] : [{ id, rows }];
  });
  const pull = (row: ChatRow): ThreadRow["pull"] => {
    const number = props.facts.seats?.find((seat) => seat.address === row.address)?.pr ?? null;
    const item = props.activity?.items.find(({ repository_id, pull_request }) => repository_id === props.repositoryId && pull_request?.number === number);
    return number === null ? null : pullOf(number, item?.pull_request ?? null);
  };
  return (
    <View testID="project-threads-pane" role="region" accessibilityLabel={t("conversation.workers")} class="flex-1 min-h-0 gap-3">
      <If when={props.pick() !== null} else={
        <>
          <View class="min-h-8 flex-row items-center justify-between">
            <Text role="header" class="text-base font-semibold text-foreground">{t("conversation.workers")}</Text>
            <If when={props.onClose}>
              {(close) => <Button testID="project-threads-close" size="icon-sm" variant="ghost" accessibilityLabel={t("conversation.workers.toggle")} onPress={close()}>
                <Icon name="x" class="text-muted-foreground" />
              </Button>}
            </If>
          </View>
          <ScrollArea class="flex-1 min-h-0" contentClass="gap-4">
            <If when={props.facts.pages !== null && props.facts.pages.length > 0}><ConversationPages pages={props.facts.pages} onOpen={props.onOpenPage} /></If>
            <If when={props.facts.waits === null}><Text testID="conversation-waits-unread" class="px-2 text-xs text-muted-foreground">{t("conversation.waits.unread")}</Text></If>
            <Each of={groups()} key={(group) => group.id}>
              {(group) => <View class="gap-1">
                <Text role="header" class="px-2 text-xs font-medium text-muted-foreground">{t(`conversation.group.${group().id}`, { count: group().rows.length })}</Text>
                <Each of={group().rows} key={row => row.seat_ref!}>
                  {row => <Item testID={`project-thread-${row().address}`} size="sm" class="gap-2.5 px-2 py-1.5"
                    accessibilityLabel={[row().name, row().address, row().host, t(`conversation.state.${row().state}`), pull(row())?.text].filter(Boolean).join(", ")}
                    onPress={() => { const ref = row().seat_ref; if (ref !== null) props.onPick({ thread_id: null, seat_ref: ref }); }}>
                    <If when={row().family}>{family => <WorkerTile family={family()} label={row().host} running={row().state === "running"}/>}</If>
                    <ItemContent class="gap-0.5">
                      <Text class="text-sm font-medium text-foreground line-clamp-1">{row().name}</Text>
                      <View class="flex-row items-center gap-2">
                        <Text class={`min-w-0 flex-1 text-xs line-clamp-1 ${row().state === "stuck" ? "text-danger-text" : "text-muted-foreground"}`}>
                          {row().state === "stuck" ? `${row().host} · ${t("conversation.state.stuck")}` : row().host}
                        </Text>
                        <If when={pull(row())}>{(own) => <Badge variant={own().variant}>{own().text}</Badge>}</If>
                      </View>
                    </ItemContent>
                  </Item>}
                </Each>
              </View>}
            </Each>
            <If when={groups().length === 0}>
              <Empty><EmptyHeader><EmptyDescription>{t(
                props.facts.seatsRead === "reading" ? "conversation.loading" :
                props.facts.seatsRead === "unavailable" ? "rail.chats.unread" : "conversation.workers.none"
              )}</EmptyDescription></EmptyHeader></Empty>
            </If>
          </ScrollArea>
        </>
      }>
        <If when={props.chat} else={<Empty class="flex-1"><EmptyHeader><EmptyDescription>{t("conversation.loading")}</EmptyDescription></EmptyHeader></Empty>}>
          {chat => <ProjectWorker {...props} chat={chat()} />}
        </If>
      </If>
    </View>
  );
}
