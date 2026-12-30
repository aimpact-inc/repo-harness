import { Text } from "nsh";
import { refusalText } from "../../api/refusal-text";
import { t, type OperatorMessageKey } from "../../i18n";
import { Button, Icon } from "../../ui";
import type { ActionState } from "./conversation-state";

export const CONVERSATION_REFUSALS: Readonly<Record<string, OperatorMessageKey>> = {
  conversation_access_ended: "conversation.refused.ended",
  conversation_unavailable: "conversation.refused.service",
  conversation_pane_unavailable: "conversation.refused.pane",
  mail_recipient_relaunching: "conversation.refused.restarting",
};

export function OpenPaneButton(props: {
  readonly testID: string;
  readonly label: OperatorMessageKey;
  readonly focus: ActionState;
  readonly canFocus: boolean;
  readonly onPress: () => void;
}) {
  const running = () => props.focus.state === "running";
  return (
    <Button
      testID={props.testID}
      size="sm"
      variant="outline"
      loading={running()}
      disabled={!props.canFocus}
      onPress={props.onPress}
    >
      <If when={!running()}>
        <Icon name="square-terminal" />
      </If>
      {t(running() ? "conversation.pane.running" : props.label)}
    </Button>
  );
}

export function focusNoteText(focus: ActionState, done: OperatorMessageKey): string | null {
  if (focus.state === "done") return t(done);
  if (focus.state === "unknown") return t("conversation.pane.unknown");
  return focus.state === "refused"
    ? `${t("conversation.pane.refused")}. ${refusalText(focus.refusal.code, CONVERSATION_REFUSALS)}`
    : null;
}

export function FocusNote(props: {
  readonly testID: string;
  readonly done: OperatorMessageKey;
  readonly focus: ActionState;
}) {
  const note = () => focusNoteText(props.focus, props.done);
  return (
    <If when={note()}>
      {(text) => (
        <Text
          testID={props.testID}
          accessibilityLiveRegion="polite"
          class={`text-xs ${props.focus.state === "done" ? "text-muted-foreground" : "text-warning-text"}`}
        >
          {text()}
        </Text>
      )}
    </If>
  );
}
