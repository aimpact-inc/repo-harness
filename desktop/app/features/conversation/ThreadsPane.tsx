import type { CodeSelection } from "../../api/client";
import { WorkerTerminal } from "repo-harness-native";
import { computed, type JSX, signal, Text, View } from "nsh";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import type { OperatorConversationV1 } from "@rh/core/operator/conversation";
import { ageWords } from "../../api/reads";
import { WorkerTile } from "../../components/WorkerTile";
import { t } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuItem,
  Empty,
  EmptyDescription,
  EmptyHeader,
  Icon,
  Input,
  Item,
  ItemContent,
  ScrollArea,
} from "../../ui";
import type { ActionState, DepartedWorkerFocus } from "./conversation-state";
import { ConversationThread, threadName } from "./ConversationThread";
import { FocusNote, focusNoteText } from "./PaneFocus";
import { newestVersion, type ThreadFacts } from "./thread-facts";
import { threadRows, type ThreadRow } from "./thread-list";

/** From this many threads on, a search is quicker than reading the list. */
const SEARCH_FROM = 6;
const RECENT_PAGES = 3;

export interface ThreadsPaneProps {
  readonly onCode: (selection: CodeSelection) => void;
  readonly conversation: OperatorConversationV1 | null;
  readonly facts: ThreadFacts;
  readonly activity: DevActivitySnapshotV2 | null;
  /** The open thread. Null, or a thread that left the conversation: the list shows. */
  readonly workerId: string | null;
  readonly workerFocus: ActionState;
  readonly canObserveWorker: boolean;
  readonly canFocusWorker: boolean;
  readonly departedWorkerFocus: DepartedWorkerFocus | null;
  /** The open questions of one issue, answered in place. */
  readonly questions: (issue: number) => JSX.Element;
  readonly onPickWorker: (threadId: string | null) => void;
  readonly onOpenWorkerPane: () => void;
  readonly onDismissDepartedWorkerFocus: () => void;
  readonly onQuote?: (who: string, text: string) => void;
  readonly onOpenPage: (name: string | null) => void;
}

function PaneTitle(props: { readonly text: string; readonly count?: number }) {
  return (
    <View class="min-w-0 flex-row items-center gap-2">
      <Text role="header" class="text-base font-semibold text-foreground" style={{ fontFamily: FONT_DISPLAY }}>
        {props.text}
      </Text>
      <If when={props.count !== undefined}>
        <Badge variant="secondary">{String(props.count)}</Badge>
      </If>
    </View>
  );
}

function PullBadge(props: { readonly row: ThreadRow }) {
  return <If when={props.row.pull}>{(pull) => <Badge variant={pull().variant}>{pull().text}</Badge>}</If>;
}

function Row(props: { readonly row: ThreadRow; readonly onPick: () => void }) {
  return (
    <Item
      testID={`conversation-worker-${props.row.thread.thread_id}`}
      size="sm"
      accessibilityLabel={[props.row.name, props.row.host, props.row.doing, props.row.pull?.text].filter(Boolean).join(". ")}
      onPress={props.onPick}
      class="gap-2.5 px-2 py-1.5"
    >
      <WorkerTile family={props.row.thread.host} label={props.row.host} running={props.row.group === "running" && !props.row.stuck} />
      <ItemContent class="gap-0.5">
        <View class="flex-row items-center gap-2">
          <Text class="min-w-0 flex-1 text-sm font-medium text-foreground line-clamp-1">{props.row.name}</Text>
          <If when={props.row.age}>
            {(age) => <Text class="shrink-0 text-xs text-muted-foreground">{age()}</Text>}
          </If>
        </View>
        <View class="flex-row items-center gap-2">
          <Text class={`min-w-0 flex-1 text-xs line-clamp-1 ${props.row.stuck ? "text-danger-text" : "text-muted-foreground"}`}>
            {props.row.doing}
          </Text>
          <PullBadge row={props.row} />
        </View>
      </ItemContent>
    </Item>
  );
}

export function ConversationPages(props: { readonly pages: ThreadFacts["pages"]; readonly onOpen: (name: string | null) => void }) {
  return (
    <View class="gap-1">
      <View class="flex-row items-center justify-between gap-2 px-2">
        <Text role="header" class="text-xs font-medium text-muted-foreground">{t("conversation.pages")}</Text>
        <Button testID="conversation-open-pages" size="sm" variant="ghost" class="-mr-3" onPress={() => props.onOpen(null)}>
          {t("conversation.pages.all")}
        </Button>
      </View>
      <Each of={(props.pages ?? []).slice(0, RECENT_PAGES)} key={(page) => page.name}>
        {(page) => (
          <Item
            testID={`conversation-page-${page().name}`}
            size="sm"
            accessibilityLabel={newestVersion(page()).title}
            onPress={() => props.onOpen(page().name)}
            class="min-h-8 gap-2 px-2 py-1"
          >
            <Icon name="file-text" class="size-4 shrink-0 text-muted-foreground" />
            <Text class="min-w-0 flex-1 text-sm text-foreground line-clamp-1">{newestVersion(page()).title}</Text>
            <Text class="shrink-0 text-xs text-muted-foreground">{ageWords(newestVersion(page()).created_at, Date.now())}</Text>
          </Item>
        )}
      </Each>
    </View>
  );
}

function ThreadList(props: ThreadsPaneProps & { readonly rows: readonly ThreadRow[] }) {
  const query = signal("");
  const searchable = () => props.rows.length >= SEARCH_FROM;
  const wanted = () => (searchable() ? query().trim().toLocaleLowerCase() : "");
  const groups = computed(() => {
    const rows = props.rows.filter((row) => `${row.name} ${row.host}`.toLocaleLowerCase().includes(wanted()));
    return [...new Set(rows.map((row) => row.group))].map((id) => ({ id, rows: rows.filter((row) => row.group === id) }));
  });
  return (
    <View class="min-h-0 flex-1 gap-3">
      <View class="min-h-8 flex-row items-center">
        <PaneTitle text={t("conversation.workers")} count={props.conversation === null ? undefined : props.rows.length} />
      </View>
      <If when={props.departedWorkerFocus}>
        {(notice) => (
          <Alert testID="conversation-worker-focus-departed" variant="warning" live>
            <View class="flex-row items-start justify-between gap-2">
              <View class="min-w-0 flex-1 gap-1">
                <AlertTitle>{threadName(notice().issue, props.facts.titles)}</AlertTitle>
                <AlertDescription>
                  {focusNoteText(notice().result, "conversation.worker.pane.done") ?? ""}
                </AlertDescription>
              </View>
              <Button
                testID="conversation-worker-focus-dismiss"
                size="icon-sm"
                variant="ghost"
                accessibilityLabel={t("conversation.pane.dismiss")}
                onPress={props.onDismissDepartedWorkerFocus}
              >
                <Icon name="x" />
              </Button>
            </View>
          </Alert>
        )}
      </If>
      <If when={searchable()}>
        <Input
          testID="conversation-search"
          autoCorrect={false}
          size="sm"
          placeholder={t("conversation.search")}
          accessibilityLabel={t("conversation.search")}
          value={query()}
          onChange={(event) => query.set(event.value)}
        />
      </If>
      <ScrollArea testID="conversation-threads" class="min-h-0 flex-1" contentClass="gap-4 pb-2">
        <If when={wanted() === ""}>
          <ConversationPages pages={props.facts.pages} onOpen={props.onOpenPage} />
        </If>
        <If when={props.facts.waits === null}>
          <Text testID="conversation-waits-unread" class="px-2 text-xs text-muted-foreground">
            {t("conversation.waits.unread")}
          </Text>
        </If>
        <Each of={groups()} key={(group) => group.id}>
          {(group) => (
            <View testID={`conversation-group-${group().id}`} class="gap-1">
              <Text role="header" class="px-2 text-xs font-medium text-muted-foreground">
                {t(`conversation.group.${group().id}`, { count: group().rows.length })}
              </Text>
              <Each of={group().rows} key={(row) => row.thread.thread_id}>
                {(row) => <Row row={row()} onPick={() => props.onPickWorker(row().thread.thread_id)} />}
              </Each>
            </View>
          )}
        </Each>
        <If when={props.conversation !== null && groups().length === 0}>
          <Empty>
            <EmptyHeader>
              <EmptyDescription>
                {t(props.rows.length === 0 ? "conversation.workers.none" : "conversation.search.none")}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </If>
      </ScrollArea>
    </View>
  );
}

function OpenThread(props: ThreadsPaneProps & { readonly row: ThreadRow }) {
  const observer = signal<string | null>(null);
  // Once mounted, only the native lease determines whether output remains visible.
  const observing = () => observer() === props.row.thread.binding;
  const state = () =>
    [props.row.host, t(`conversation.state.${props.row.stuck ? "stuck" : props.row.group}`), props.row.age]
      .filter(Boolean).join(" · ");
  // An answered question does not wait any more, but its card stays until the thread closes.
  let asked = false;
  const issue = computed(() => {
    asked ||= props.row.group === "waits";
    return asked ? props.row.thread.issue : null;
  });
  return (
    <View class="min-h-0 flex-1 gap-3">
      <View class="min-h-8 flex-row items-center gap-2">
        <Button
          testID="conversation-back"
          size="icon-sm"
          variant="ghost"
          accessibilityLabel={t("conversation.back")}
          onPress={() => props.onPickWorker(null)}
        >
          <Icon name="arrow-left" />
        </Button>
        <WorkerTile family={props.row.thread.host} label={props.row.host} />
        <View class="min-w-0 flex-1">
          <Text role="header" class="text-sm font-semibold text-foreground line-clamp-1">{props.row.name}</Text>
          <Text class={`text-xs line-clamp-1 ${props.row.stuck ? "text-danger-text" : "text-muted-foreground"}`}>{state()}</Text>
        </View>
      </View>
      <View class="flex-row flex-wrap items-center gap-2">
        <PullBadge row={props.row} />
        <View class="ml-auto flex-row items-center gap-1">
          <If when={observing()} else={
            <Button testID="worker-to-code" size="sm" variant="outline" disabled={!props.canObserveWorker}
              onPress={() => {
                if (props.conversation && props.canObserveWorker) {
                  props.onCode({ repositoryId: props.conversation.repository_id, binding: props.row.thread.binding });
                }
              }}>{t("code.open")}</Button>
          }>
            <Button testID="conversation-worker-messages" size="sm" variant="outline" onPress={() => observer.set(null)}>
              {t("conversation.worker.messages")}
            </Button>
          </If>
          <DropdownMenu
            align="end"
            trigger={
              <Button testID="conversation-worker-more" size="icon-sm" variant="ghost" loading={props.workerFocus.state === "running"}
                accessibilityLabel={t("conversation.worker.more")}>
                <If when={props.workerFocus.state !== "running"}><Icon name="ellipsis" class="text-muted-foreground" /></If>
              </Button>
            }
          >
            <DropdownMenuItem testID="conversation-worker-observe" icon="eye" disabled={observing() || !props.canObserveWorker}
              onSelect={() => observer.set(props.row.thread.binding)}>{t("conversation.worker.observe")}</DropdownMenuItem>
            <DropdownMenuItem testID="conversation-worker-open-pane" icon="square-terminal" disabled={!props.canFocusWorker}
              onSelect={props.onOpenWorkerPane}>{t("conversation.worker.pane")}</DropdownMenuItem>
          </DropdownMenu>
        </View>
      </View>
      <FocusNote
        testID="conversation-worker-focus-note"
        done="conversation.worker.pane.done"
        focus={props.workerFocus}
      />
      <If when={issue()}>
        {(asker) => (
          <ScrollArea testID="conversation-questions" class="max-h-72 shrink-0">{props.questions(asker())}</ScrollArea>
        )}
      </If>
      <If when={observing()} else={
        <ConversationThread
          testID="conversation-worker-thread"
          thread={props.row.thread}
          workers={props.conversation?.workers ?? []}
          titles={props.facts.titles}
          onOpenThread={props.onPickWorker}
          onQuote={props.onQuote ? text => props.onQuote?.(props.row.name, text) : undefined}
        />
      }>
        <WorkerTerminal
          repositoryId={props.conversation!.repository_id}
          threadId={props.row.thread.thread_id}
          binding={props.row.thread.binding}
          connecting={t("conversation.worker.connecting")}
          watching={t("conversation.worker.watching")}
          ended={t("conversation.worker.ended")}
        />
      </If>
    </View>
  );
}

/** The worker threads and the newest pages, or one open thread. */
export function ThreadsPane(props: ThreadsPaneProps) {
  const rows = computed(() => threadRows({
    threads: props.conversation?.workers ?? [],
    repositoryId: props.conversation?.repository_id ?? null,
    ...props.facts,
    activity: props.activity,
    now: Date.now(),
  }));
  const shown = () => rows().find((row) => row.thread.thread_id === props.workerId) ?? null;
  return (
    <View
      testID="conversation-workers"
      role="region"
      accessibilityLabel={t("conversation.workers")}
      class="min-h-0 flex-1 pl-4"
    >
      <If when={shown()} else={<ThreadList {...props} rows={rows()} />}>
        {(row) => <OpenThread {...props} row={row()} />}
      </If>
    </View>
  );
}
