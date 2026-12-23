import { platform, Text, View } from "nsh";
import { MAILBOX_FEEDBACK_MAX_BYTES } from "@rh/core/board/mailbox";
import { refusalText } from "../../api/refusal-text";
import { t, type OperatorMessageKey } from "../../i18n";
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
  InputGroup,
  InputGroupAddon,
  InputGroupTextarea,
  ResizablePanel,
  ResizablePanelGroup,
  Spinner,
} from "../../ui";
import { feedbackProblem } from "./conversation-api";
import {
  conversationStopped,
  messageText,
  opening,
  type ActionState,
  type Composer,
  type ConversationProblem,
} from "./conversation-state";
import { ConversationThread } from "./ConversationThread";
import { HOST_NAME } from "./thread-list";
import { ThreadsPane, type ThreadsPaneProps } from "./ThreadsPane";

/** Both panes still hold a line of text beside each other in the smallest window. */
const PANE_MIN_WIDTH = 280;
const QUOTE_BAR_CHARS = 40;

export interface ConversationViewProps extends ThreadsPaneProps {
  /** Why there is no conversation. Null without a conversation means that the first read still runs. */
  readonly problem: ConversationProblem | null;
  readonly stale: boolean;
  readonly composer: Composer;
  readonly draftMoved: boolean;
  readonly canSend: boolean;
  readonly focus: ActionState;
  readonly canFocus: boolean;
  readonly onReconnect: () => void;
  readonly onDraft: (text: string) => void;
  readonly onAdoptDraft: () => void;
  readonly onClearDraft: () => void;
  readonly onSend: () => void;
  readonly onClearQuote: () => void;
  readonly onOpenPane: () => void;
}

const REFUSALS: Readonly<Record<string, OperatorMessageKey>> = {
  conversation_access_ended: "conversation.refused.ended",
  conversation_unavailable: "conversation.refused.service",
  mail_recipient_relaunching: "conversation.refused.restarting",
};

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
    const next = t(conversationStopped(problem) ? "conversation.problem.ended.body" : "conversation.problem.retry");
    return problem.state === "refused" ? `${refusalText(problem.refusal.code, REFUSALS)} ${next}` : next;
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

function FocusNote(props: { readonly focus: ActionState }) {
  const note = () => {
    const focus = props.focus;
    if (focus.state === "done") return t("conversation.pane.done");
    if (focus.state === "unknown") return t("conversation.pane.unknown");
    return focus.state === "refused" ? `${t("conversation.pane.refused")}. ${refusalText(focus.refusal.code, REFUSALS)}` : null;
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
            <AlertDescription>{refusalText(refusal().code, REFUSALS)}</AlertDescription>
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
    const problem = feedbackProblem(messageText(props.composer));
    return problem === "blank" || feedbackProblem(props.composer.text) === "blank" ? null : problem;
  };
  return (
    <View class="gap-2 border-t border-border pt-3">
      <ComposerNote {...props} />
      <If when={props.composer.quote}>
        {(quote) => (
          <View testID="conversation-quote" class="flex-row items-center gap-2 border-l-2 border-primary pl-2">
            <Text class="min-w-0 flex-1 text-xs text-muted-foreground line-clamp-1">
              {t("conversation.quote", { who: quote().who, text: opening(quote().text, QUOTE_BAR_CHARS) })}
            </Text>
            <Button
              testID="conversation-quote-clear"
              size="icon-sm"
              variant="ghost"
              accessibilityLabel={t("conversation.quote.clear")}
              disabled={held()}
              onPress={props.onClearQuote}
            >
              <Icon name="x" />
            </Button>
          </View>
        )}
      </If>
      <InputGroup invalid={invalid() !== null} disabled={held()}>
        <InputGroupTextarea
          testID="conversation-input"
          autoCorrect={platform.os !== "windows"}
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
        {(thread) => (
          <ConversationThread
            testID="conversation-orchestrator-thread"
            thread={thread()}
            workers={props.conversation?.workers ?? []}
            titles={props.facts.titles}
            onOpenThread={props.onPickWorker}
            onQuote={(text) => props.onQuote(t("conversation.orchestrator"), text)}
          />
        )}
      </If>
      <ComposerBox {...props} />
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
        <ThreadsPane {...props} />
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}
