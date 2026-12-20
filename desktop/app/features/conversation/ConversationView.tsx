import { Scroll, Text, View, windowSize } from "nsh";
import { MAILBOX_FEEDBACK_MAX_BYTES } from "@rh/core/board/mailbox";
import type { ConversationHost, ConversationThreadV1, OperatorConversationV1 } from "@rh/core/operator/conversation";
import { t } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Icon,
  type IconName,
  InputGroup,
  InputGroupAddon,
  InputGroupTextarea,
  Item,
  ItemContent,
  ResizablePanel,
  ResizablePanelGroup,
  Spinner,
} from "../../ui";
import { feedbackProblem, type ConversationRefusal } from "./conversation-api";
import type { ActionState, Composer, ConversationProblem } from "./conversation-state";
import { activityText, ConversationThread, TOOL_ICON } from "./ConversationThread";

/** Both panes still hold a line of text beside each other in the smallest window. */
const PANE_MIN_WIDTH = 280;
/** From this window height on, the worker list can show more rows and the thread still has its room. */
const TALL_WINDOW = 760;

const HOST_NAME: Readonly<Record<ConversationHost, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  agy: "Antigravity",
};

export interface ConversationViewProps {
  readonly conversation: OperatorConversationV1 | null;
  /** Why there is no conversation. Null without a conversation means that the first read still runs. */
  readonly problem: ConversationProblem | null;
  readonly stale: boolean;
  /** The chosen worker's thread. The first worker shows while the choice is not in the list. */
  readonly workerId: string | null;
  readonly composer: Composer;
  readonly draftMoved: boolean;
  readonly canSend: boolean;
  readonly focus: ActionState;
  readonly canFocus: boolean;
  readonly onPickWorker: (threadId: string) => void;
  readonly onReconnect: () => void;
  readonly onDraft: (text: string) => void;
  readonly onAdoptDraft: () => void;
  readonly onClearDraft: () => void;
  readonly onSend: () => void;
  readonly onOpenPane: () => void;
  readonly onOpenPages: () => void;
}

const refusalText = (refusal: ConversationRefusal) => `${refusal.message} ${refusal.next_action}`.trim();

function PaneNote(props: { readonly text: string }) {
  return (
    <Empty class="flex-1">
      <EmptyHeader>
        <EmptyDescription>{props.text}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function ProblemNote(props: { readonly problem: ConversationProblem; readonly onReconnect: () => void }) {
  const body = () => {
    const problem = props.problem;
    if (problem.state === "ended") return t("conversation.problem.ended.body");
    const retry = t("conversation.problem.retry");
    return problem.state === "refused" ? `${refusalText(problem.refusal)} ${retry}` : retry;
  };
  return (
    <Empty testID={`conversation-problem-${props.problem.state}`} class="flex-1">
      <EmptyHeader>
        <EmptyTitle>{t(`conversation.problem.${props.problem.state}`)}</EmptyTitle>
        <EmptyDescription>{body()}</EmptyDescription>
      </EmptyHeader>
      <If when={props.problem.state === "ended"}>
        <EmptyContent>
          <Button testID="conversation-reconnect" size="sm" onPress={props.onReconnect}>
            {t("conversation.reconnect")}
          </Button>
        </EmptyContent>
      </If>
    </Empty>
  );
}

function FocusNote(props: { readonly focus: ActionState }) {
  const note = () => {
    const focus = props.focus;
    if (focus.state === "done") return t("conversation.pane.done");
    if (focus.state === "unknown") return t("conversation.pane.unknown");
    return focus.state === "refused" ? `${t("conversation.pane.refused")}. ${refusalText(focus.refusal)}` : null;
  };
  return (
    <If when={note()}>
      {(text) => (
        <Text
          testID="conversation-focus-note"
          accessibilityLiveRegion="polite"
          class={`text-xs ${props.focus.state === "done" ? "text-muted-foreground" : "text-warning-text"}`}
        >
          {text()}
        </Text>
      )}
    </If>
  );
}

function ComposerNote(props: ConversationViewProps) {
  const send = () => props.composer.send;
  const refused = () => {
    const state = send();
    return state.state === "refused" && !props.draftMoved ? state.refusal : null;
  };
  // A result belongs to the session that got the message. A later session does not show it as its own.
  const sentHere = () =>
    send().state === "done" && props.composer.binding === props.conversation?.orchestrator?.binding;
  return (
    <View class="gap-2">
      <If when={props.draftMoved}>
        <Alert testID="conversation-draft-moved" variant="warning" live>
          <AlertTitle>{t("conversation.moved")}</AlertTitle>
          <AlertDescription>{t("conversation.moved.body")}</AlertDescription>
          <View class="flex-row flex-wrap gap-2">
            <Button testID="conversation-draft-keep" size="sm" variant="outline" onPress={props.onAdoptDraft}>
              {t("conversation.moved.keep")}
            </Button>
            <Button testID="conversation-draft-discard" size="sm" variant="ghost" onPress={props.onClearDraft}>
              {t("conversation.moved.clear")}
            </Button>
          </View>
        </Alert>
      </If>
      <If when={send().state === "unknown"}>
        <Alert testID="conversation-send-unknown" variant="warning" live>
          <AlertTitle>{t("conversation.send.unknown")}</AlertTitle>
          <AlertDescription>{t("conversation.send.unknown.body")}</AlertDescription>
          <Button
            testID="conversation-send-clear"
            size="sm"
            variant="outline"
            class="self-start"
            onPress={props.onClearDraft}
          >
            {t("conversation.send.clear")}
          </Button>
        </Alert>
      </If>
      <If when={refused()}>
        {(refusal) => (
          <Alert testID="conversation-send-refused" variant="destructive" live>
            <AlertTitle>{t("conversation.send.refused")}</AlertTitle>
            <AlertDescription>{refusalText(refusal())}</AlertDescription>
          </Alert>
        )}
      </If>
      <If when={sentHere()}>
        <Alert testID="conversation-sent" variant="success" live>
          <AlertTitle>{t("conversation.sent")}</AlertTitle>
        </Alert>
      </If>
    </View>
  );
}

function ComposerBox(props: ConversationViewProps) {
  const running = () => props.composer.send.state === "running";
  const held = () => running() || props.composer.send.state === "unknown";
  const invalid = () => {
    const problem = feedbackProblem(props.composer.text);
    return problem === "blank" ? null : problem;
  };
  return (
    <View class="gap-2 border-t border-border pt-3">
      <ComposerNote {...props} />
      <InputGroup invalid={invalid() !== null} disabled={held()}>
        <InputGroupTextarea
          testID="conversation-input"
          value={props.composer.text}
          placeholder={t("conversation.field")}
          accessibilityLabel={t("conversation.field")}
          accessibilityHint={t("conversation.field.hint")}
          disabled={held()}
          invalid={invalid() !== null}
          class="min-h-10 max-h-40"
          onChange={(event) => props.onDraft(event.value)}
        />
        <InputGroupAddon align="block-end" class="justify-end">
          <Button testID="conversation-send" size="sm" loading={running()} disabled={!props.canSend} onPress={props.onSend}>
            {t(running() ? "conversation.sending" : "conversation.send")}
          </Button>
        </InputGroupAddon>
      </InputGroup>
      <If
        when={invalid()}
        else={<Text class="text-xs text-muted-foreground">{t("conversation.field.hint")}</Text>}
      >
        {(problem) => (
          <Text role="alert" class="text-xs text-danger-text">
            {t(`conversation.field.${problem()}`, { max: MAILBOX_FEEDBACK_MAX_BYTES })}
          </Text>
        )}
      </If>
    </View>
  );
}

function PaneTitle(props: { readonly text: string; readonly badge: string | null }) {
  return (
    <View class="min-w-0 flex-row flex-wrap items-center gap-2">
      <Text role="header" class="text-base font-semibold text-foreground" style={{ fontFamily: FONT_DISPLAY }}>
        {props.text}
      </Text>
      <If when={props.badge}>{(badge) => <Badge variant="secondary">{badge()}</Badge>}</If>
    </View>
  );
}

function OrchestratorPane(props: ConversationViewProps) {
  const orchestrator = () => props.conversation?.orchestrator ?? null;
  const missing = () => {
    if (props.conversation !== null) return <PaneNote text={t("conversation.orchestrator.none")} />;
    if (props.problem !== null) return <ProblemNote problem={props.problem} onReconnect={props.onReconnect} />;
    return (
      <View class="flex-1 items-center justify-center">
        <Spinner label={t("conversation.loading")} />
      </View>
    );
  };
  return (
    <View
      testID="conversation-orchestrator"
      role="region"
      accessibilityLabel={t("conversation.orchestrator")}
      class="min-h-0 flex-1 gap-3 pr-4"
    >
      <View class="min-h-8 flex-row flex-wrap items-center justify-between gap-2">
        <PaneTitle
          text={t("conversation.orchestrator")}
          badge={orchestrator() === null ? null : HOST_NAME[orchestrator()!.host]}
        />
        <Button
          testID="conversation-open-pane"
          size="sm"
          variant="outline"
          loading={props.focus.state === "running"}
          disabled={!props.canFocus}
          onPress={props.onOpenPane}
        >
          <If when={props.focus.state !== "running"}>
            <Icon name="square-terminal" />
          </If>
          {t(props.focus.state === "running" ? "conversation.pane.running" : "conversation.pane")}
        </Button>
      </View>
      <FocusNote focus={props.focus} />
      <If when={props.stale && props.conversation !== null}>
        <Text testID="conversation-stale" accessibilityLiveRegion="polite" class="text-xs text-warning-text">
          {t("conversation.stale")}
        </Text>
      </If>
      <If when={orchestrator()} else={<View class="min-h-0 flex-1">{missing()}</View>}>
        {(thread) => <ConversationThread testID="conversation-orchestrator-thread" thread={thread()} />}
      </If>
      <ComposerBox {...props} />
    </View>
  );
}

function workerIssue(thread: ConversationThreadV1): string {
  return thread.issue === null ? t("conversation.worker.noIssue") : t("conversation.worker.issue", { issue: thread.issue });
}

const workerName = (thread: ConversationThreadV1): string => `${workerIssue(thread)} · ${HOST_NAME[thread.host]}`;

/** The last recorded step. Its icon never stands without the words. */
function workerActivity(thread: ConversationThreadV1): { readonly icon: IconName | null; readonly text: string } {
  if (thread.availability.state === "unavailable") {
    return { icon: "circle-dashed", text: t("conversation.worker.unavailable") };
  }
  const last = thread.activity.at(-1);
  return last === undefined
    ? { icon: null, text: t("conversation.worker.idle") }
    : { icon: TOOL_ICON[last.summary], text: activityText(last) };
}

function WorkerRow(props: { readonly worker: ConversationThreadV1; readonly selected: boolean; readonly onPick: () => void }) {
  const activity = () => workerActivity(props.worker);
  return (
    <Item
      testID={`conversation-worker-${props.worker.thread_id}`}
      size="sm"
      selected={props.selected}
      accessibilityLabel={`${workerName(props.worker)}. ${activity().text}`}
      onPress={props.onPick}
      class="min-h-8 gap-2 px-2 py-1"
    >
      <View class={`w-0.5 self-stretch rounded-full ${props.selected ? "bg-primary" : ""}`} />
      <ItemContent class="flex-row items-center gap-2">
        <Text class="shrink-0 text-sm font-medium text-foreground">{workerIssue(props.worker)}</Text>
        <Text class="shrink-0 text-xs text-muted-foreground">{HOST_NAME[props.worker.host]}</Text>
        <View class="min-w-0 flex-1 flex-row items-center justify-end gap-1">
          <If when={activity().icon}>
            {(icon) => <Icon name={icon()} class="size-3.5 shrink-0 text-muted-foreground" />}
          </If>
          <Text class="min-w-0 shrink text-xs text-muted-foreground line-clamp-1">{activity().text}</Text>
        </View>
      </ItemContent>
    </Item>
  );
}

function WorkersPane(props: ConversationViewProps) {
  const workers = () => props.conversation?.workers ?? [];
  const shown = () => workers().find((thread) => thread.thread_id === props.workerId) ?? workers()[0] ?? null;
  return (
    <View
      testID="conversation-workers"
      role="region"
      accessibilityLabel={t("conversation.workers")}
      class="min-h-0 flex-1 gap-3 pl-4"
    >
      <View class="min-h-8 flex-row flex-wrap items-center justify-between gap-2">
        <PaneTitle
          text={t("conversation.workers")}
          badge={props.conversation === null ? null : String(workers().length)}
        />
        <Button testID="conversation-open-pages" size="sm" variant="outline" onPress={props.onOpenPages}>
          <Icon name="file-text" />
          {t("conversation.pages")}
        </Button>
      </View>
      <If
        when={shown()}
        else={
          <If when={props.conversation !== null}>
            <PaneNote text={t("conversation.workers.none")} />
          </If>
        }
      >
        {(thread) => (
          <View class="min-h-0 flex-1 gap-3">
            {/* Four rows fit, and a part of the next one shows that the list goes on. */}
            <Scroll
              class={`shrink-0 ${windowSize().height >= TALL_WINDOW ? "max-h-64" : "max-h-38"}`}
              contentClass="gap-0.5"
            >
              <Each of={workers()} key={(worker) => worker.thread_id}>
                {(worker) => (
                  <WorkerRow
                    worker={worker()}
                    selected={worker().thread_id === thread().thread_id}
                    onPick={() => props.onPickWorker(worker().thread_id)}
                  />
                )}
              </Each>
            </Scroll>
            <View class="min-h-0 flex-1 border-t border-border pt-2">
              <ConversationThread testID="conversation-worker-thread" thread={thread()} />
            </View>
          </View>
        )}
      </If>
    </View>
  );
}

/** The orchestrator at the left, the workers at the right. Props in, callbacks out: no bridge call, timer or store. */
export function ConversationView(props: ConversationViewProps) {
  return (
    <ResizablePanelGroup
      testID="conversation-view"
      handleAccessibilityLabel={t("conversation.resize")}
      class="min-h-0 flex-1"
    >
      <ResizablePanel minSize={PANE_MIN_WIDTH}>
        <OrchestratorPane {...props} />
      </ResizablePanel>
      <ResizablePanel minSize={PANE_MIN_WIDTH}>
        <WorkersPane {...props} />
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}
