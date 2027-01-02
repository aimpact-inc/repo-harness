import { Text, View } from "nsh";
import { refusalText } from "../../api/refusal-text";
import { t } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Badge,
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  ResizablePanel,
  ResizablePanelGroup,
  Spinner,
} from "../../ui";
import {
  conversationStopped,
  type ActionState,
  type ConversationProblem,
} from "./conversation-state";
import { ConversationThread } from "./ConversationThread";
import { CONVERSATION_REFUSALS, FocusNote, OpenPaneButton } from "./PaneFocus";
import { HOST_NAME } from "./thread-list";
import { ThreadsPane, type ThreadsPaneProps } from "./ThreadsPane";

/** Both panes still hold a line of text beside each other in the smallest window. */
const PANE_MIN_WIDTH = 280;

export interface ConversationViewProps extends ThreadsPaneProps {
  /** Why there is no conversation. Null without a conversation means that the first read still runs. */
  readonly problem: ConversationProblem | null;
  readonly stale: boolean;
  readonly focus: ActionState;
  readonly canFocus: boolean;
  readonly onReconnect: () => void;
  readonly onOpenPane: () => void;
}

function PaneNote(props: { readonly text: string }) {
  return (
    <Empty class="flex-1">
      <EmptyHeader>
        <EmptyDescription>{props.text}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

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
        <OpenPaneButton
          testID="conversation-open-pane"
          label="conversation.pane"
          focus={props.focus}
          canFocus={props.canFocus}
          onPress={props.onOpenPane}
        />
      </View>
      <FocusNote testID="conversation-focus-note" done="conversation.pane.done" focus={props.focus} />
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
          />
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
        <ThreadsPane {...props} />
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}
