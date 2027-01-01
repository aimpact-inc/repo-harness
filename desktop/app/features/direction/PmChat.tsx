import { List, openUrl, platform, Text, View } from "nsh";
import { boardContext, PM_CHAT_TEXT_MAX_CHARS, type PmChatAction, type PmChatChange, type PmChatQuote, type PmChatTurnV1 } from "@rh/core/operator/pm-chat";
import { FEATURE_LABEL_PREFIX } from "@rh/core/operator/feature-tree-view";
import { GOAL, type BoardEntry, type BoardNote, type DirectionBoard } from "@rh/core/operator/whiteboard";
import { refusalText } from "../../api/refusal-text";
import type { OperatorWriteFailure } from "../../api/write-result";
import { CopyButton } from "../../components/CommandLine";
import { ExternalLink } from "../../components/ExternalLink";
import { t, type OperatorMessageKey } from "../../i18n";
import {
  Alert,
  AlertTitle,
  Badge,
  Button,
  Card,
  Icon,
  InputGroup,
  InputGroupAddon,
  InputGroupTextarea,
  Markdown,
  Spinner,
  Tooltip,
} from "../../ui";
import type { EntryPlan } from "../architecture/architecture-plan";
import type { FeatureTreeRead } from "../feature-tree/feature-tree-api";
import { FeatureQuote } from "../feature-tree/FeatureTreeView";
import { pmChatText, pmChatTooLong, type PmChat } from "./pm-chat-api";

const OWN_REFUSALS = [
  "turn_active", "no_active_turn", "runtime_unavailable", "runtime_not_enabled", "agents_config_unavailable", "quote_missing",
  "history_unreadable", "goal_changed", "goal_same", "goal_invalid", "goal_private",
] as const;
const REFUSALS: Readonly<Record<string, OperatorMessageKey>> = {
  ...Object.fromEntries(OWN_REFUSALS.map((code) => [code, `pm.refused.${code}` as OperatorMessageKey])),
  ...Object.fromEntries(["github_unknown", "github_unavailable", "report_failed", "write_failed", "direction_pending"].map((code) => [code, "pm.refused.github" as OperatorMessageKey])),
};

function failureText(failure: OperatorWriteFailure): string {
  if (failure.state === "reload_required") return `${t("write.reload.title")} ${t("write.reload.body")}`;
  return refusalText(failure.state === "refused" ? failure.error.code : "server_unavailable", REFUSALS);
}

const openLink = (url: string) => {
  if (url.startsWith("https://")) void openUrl(url).catch(() => {});
};

const quoteText = ({ id, title }: PmChatQuote) =>
  id === GOAL ? `${t("direction.goal")}: ${title}` : id.startsWith(FEATURE_LABEL_PREFIX) ? title : `${id} ${title}`;

/** The board writes the standing in its own words, the page in the language of the reader. */
const STANDINGS = { "Decided · Owner": "owner", "Decided · PM": "pm", Assumed: "assumed", Open: "open" } as const;
const boardWords = (text: string) =>
  text.replace(/^\[(Decided · (?:Owner|PM)|Assumed|Open)\] /u, (_all, own: keyof typeof STANDINGS) => `${t(`direction.standing.${STANDINGS[own]}`)} · `);

function ChangeNote(props: { readonly change: PmChatChange; readonly onSelect: (id: string) => void }) {
  return (
    <View class="items-start gap-0.5 border-l-2 border-success pl-2">
      <Text class="text-xs text-success-text">{t("pm.changed")}</Text>
      <Each of={props.change.entries} key={(entry) => entry.id}>
        {(entry) => (
          <View class="items-start gap-0.5">
            <Button
              testID={`pm-changed-${entry().id}`}
              size="sm"
              variant="link"
              class="h-auto px-0"
              onPress={() => props.onSelect(entry().id)}
            >
              {quoteText(entry())}
            </Button>
            <If when={entry().before}>
              {(before) => <Text class="text-xs text-muted-foreground">{t("direction.changes.before", { text: boardWords(before()) })}</Text>}
            </If>
          </View>
        )}
      </Each>
      <ExternalLink href={props.change.report} label={t("pm.report")} />
    </View>
  );
}

/** What the PM did outside the whiteboard, with the words that it wrote. */
function ActionNote(props: { readonly action: PmChatAction }) {
  return (
    <View testID={`pm-action-${props.action.kind}-${props.action.number}`} class="items-start gap-0.5 border-l-2 border-success pl-2">
      <ExternalLink href={props.action.url} label={t(`pm.action.${props.action.kind}` as OperatorMessageKey, { number: props.action.number })} />
      <If when={props.action.kind === "merged"}>
        <Text class="text-xs text-muted-foreground">{t(props.action.text === "" ? "pm.accepted.none" : "pm.accepted.by")}</Text>
      </If>
      <If when={props.action.text !== ""}>
        <Markdown markdown={props.action.text} onLinkPress={openLink} />
      </If>
    </View>
  );
}

const SOURCE_TITLES = { goal: "pm.goal.changed", note: "pm.note.due", work: "pm.work.news" } as const;

function Turn(props: { readonly turn: PmChatTurnV1; readonly onSelect: (id: string) => void }) {
  const state = () => props.turn.state;
  return (
    <View testID={`pm-turn-${props.turn.turn_id}`} class="gap-2 pb-4">
      <Card variant="muted" size="xs" class="max-w-xs self-end gap-1.5">
        <If when={props.turn.source !== "typed"}>
          <Text class="text-xs text-muted-foreground">{t(SOURCE_TITLES[props.turn.source as keyof typeof SOURCE_TITLES])}</Text>
        </If>
        <Each of={props.turn.quotes} key={(quote) => quote.id}>
          {(quote) => <Badge variant="outline" class="self-start">{quoteText(quote())}</Badge>}
        </Each>
        <Text class="text-sm text-foreground">{props.turn.prompt}</Text>
      </Card>
      <If when={props.turn.reply !== ""}>
        <Markdown markdown={props.turn.reply} onLinkPress={openLink} />
      </If>
      <Each of={props.turn.changes} key={(change) => change.report}>
        {(change) => <ChangeNote change={change()} onSelect={props.onSelect} />}
      </Each>
      <Each of={props.turn.actions ?? []} key={(action) => `${action.kind} ${action.number} ${action.url} ${action.text}`}>
        {(action) => <ActionNote action={action()} />}
      </Each>
      <If when={state() === "running"}>
        <Spinner label={t(props.turn.tool === null ? "pm.state.running" : (`pm.tool.${props.turn.tool}` as OperatorMessageKey))} />
      </If>
      <If when={state() === "aborted" || state() === "failed"}>
        <Text class="text-xs text-muted-foreground">{t(`pm.state.${state()}` as OperatorMessageKey)}</Text>
      </If>
    </View>
  );
}

function GoalEditor(props: { readonly chat: PmChat; readonly goal: string; readonly onSaved: () => void }) {
  const chat = props.chat;
  const draft = () => chat.goalDraft()!;
  return (
    <View testID="pm-goal-editor" class="gap-2">
      <If when={draft().from !== props.goal}>
        <Text class="text-xs text-warning-text">{t("pm.goal.now", { text: props.goal })}</Text>
      </If>
      <InputGroup disabled={chat.busy()}>
        <InputGroupTextarea
          testID="pm-goal-input"
          autoCorrect={platform.os !== "windows"}
          value={draft().text}
          autoFocus
          accessibilityLabel={t("direction.goal")}
          accessibilityHint={t("pm.goal.hint")}
          disabled={chat.busy()}
          class="min-h-32 max-h-72"
          onChange={(event) => chat.editGoal({ from: draft().from, text: event.value })}
        />
      </InputGroup>
      <Text class="text-xs text-muted-foreground">{t("pm.goal.hint")}</Text>
      <View class="flex-row justify-end gap-2">
        <Button testID="pm-goal-cancel" size="sm" variant="ghost" disabled={chat.busy()} onPress={() => chat.editGoal(null)}>
          {t("pm.goal.cancel")}
        </Button>
        <Button
          testID="pm-goal-save"
          size="sm"
          loading={chat.busy()}
          disabled={chat.busy() || pmChatText(draft().text) === "" || pmChatText(draft().text) === props.goal}
          onPress={() => void chat.saveGoal(props.goal).then((saved) => { if (saved) props.onSaved(); })}
        >
          {t("pm.goal.save")}
        </Button>
      </View>
    </View>
  );
}

/** Names an entry, or the whole board. */
function pinnedTo(board: DirectionBoard, on: string | null): string {
  if (on === null) return t("pm.note.whole");
  const title = board.entries.find((entry) => entry.id === on)?.title;
  return t("pm.note.on", { name: on === GOAL ? t("direction.goal") : `${on} ${title ?? ""}`.trim() });
}

/** What the owner points at: the whole entry while it is the last pressed one, else one line. */
function Quoted(props: Omit<PmChatPanelProps, "tree"> & { readonly id: string; readonly board: DirectionBoard }) {
  const chat = props.chat;
  const entry = (): BoardEntry | null => props.board.entries.find((each) => each.id === props.id) ?? null;
  const below = (id: string): number =>
    props.board.entries.filter((each) => each.parent === id).reduce((sum, each) => sum + 1 + below(each.id), 0);
  const note = (): BoardNote | null => props.board.notes.find((each) => each.id === props.id) ?? null;
  const isGoal = () => props.id === GOAL;
  const name = () => (isGoal() ? t("direction.goal") : `${props.id} ${note() !== null ? t("pm.note") : (entry()?.title ?? "")}`);
  const open = () => props.selected === props.id || chat.quotes().length === 1;
  const source = () => (isGoal() ? props.board.goal.source : entry()?.source);
  const places = () => (props.onPlan === undefined ? null : (entry()?.places ?? null));
  return (
    <Card testID={`pm-quote-${props.id}`} size="xs" class="gap-1.5 border-primary">
      <View class="flex-row items-center gap-2">
        <Button size="sm" variant="ghost" class="min-w-0 flex-1 justify-start px-0" onPress={() => props.onSelect(props.id)}>
          <Text class="min-w-0 shrink text-sm font-medium text-foreground line-clamp-1">{name()}</Text>
        </Button>
        <Button
          testID={`pm-unquote-${props.id}`}
          size="icon-sm"
          variant="ghost"
          accessibilityLabel={t("pm.quote.remove", { id: props.id })}
          onPress={() => {
            chat.unquote(props.id);
            if (props.selected === props.id) props.onSelect(null);
          }}
        >
          <Icon name="x" class="text-muted-foreground" />
        </Button>
      </View>
      <If when={open()}>
        <View testID="direction-entry" class="gap-1.5">
          <If
            when={isGoal() && chat.goalDraft() !== null}
            else={
              <View class="gap-1.5">
                <Markdown
                  markdown={isGoal() ? props.board.goal.sentence.replaceAll("\n", "  \n") : (entry()?.sentence ?? note()?.text ?? "")}
                  onLinkPress={openLink}
                />
                <If when={note()}>
                  {(own) => (
                    <View class="items-start gap-1">
                      <Text class="text-xs text-muted-foreground">{pinnedTo(props.board, own().on)}</Text>
                      <If when={own().when}>
                        {(when) => <Text class="text-xs text-muted-foreground">{t("pm.note.when.line", { when: when() })}</Text>}
                      </If>
                    </View>
                  )}
                </If>
                <If when={!isGoal() && below(props.id) > 0}>
                  <Text class="text-xs text-muted-foreground">{t("pm.quote.below", { count: below(props.id) })}</Text>
                </If>
                <View class="flex-row flex-wrap items-center gap-3">
                  <If when={source()}>
                    {(href) => <ExternalLink testID="direction-source" href={href()} label={t("direction.source")} />}
                  </If>
                  <If when={places()}>
                    {(own) => (
                      <Button
                        testID="direction-show-plan"
                        size="sm"
                        variant="link"
                        class="h-auto px-0"
                        onPress={() => props.onPlan!({ id: props.id, title: entry()!.title, ...own() })}
                      >
                        {t("direction.places.show")}
                      </Button>
                    )}
                  </If>
                  <CopyButton testID="direction-copy-context" variant="ghost" label={t("pm.quote.copy")} value={boardContext(props.board, props.id)} />
                  <If when={isGoal()}>
                    <Button
                      testID="pm-goal-edit"
                      size="sm"
                      variant="outline"
                      onPress={() => chat.editGoal({ from: props.board.goal.sentence, text: props.board.goal.sentence })}
                    >
                      {t("pm.goal.edit")}
                    </Button>
                  </If>
                </View>
              </View>
            }
          >
            <GoalEditor
              chat={chat}
              goal={props.board.goal.sentence}
              onSaved={() => {
                chat.unquote(GOAL);
                props.onSelect(null);
              }}
            />
          </If>
        </View>
      </If>
    </Card>
  );
}

export interface PmChatPanelProps {
  readonly chat: PmChat;
  /** Null while the text has a fault. The PM can repair it, and there is nothing to point at. */
  readonly board: DirectionBoard | null;
  readonly tree: FeatureTreeRead | null;
  readonly selected: string | null;
  readonly onSelect: (id: string | null) => void;
  readonly onPlan?: (plan: EntryPlan) => void;
}

/** Shows or hides the conversation, as the button of the navigation rail does on the other side. */
export function PmChatToggle(props: { readonly onPress: () => void }) {
  return (
    <Tooltip content={t("pm.toggle")} placement="bottom">
      <Button testID="pm-toggle" variant="ghost" size="icon-sm" accessibilityLabel={t("pm.toggle")} onPress={props.onPress}>
        <Icon name="panel-right" class="text-muted-foreground" />
      </Button>
    </Tooltip>
  );
}

/**
 * The conversation with the PM beside the graph. A press on a box points at it here and sends nothing. A turn shows
 * which entries it changed, and the graph marks the same ones.
 */
export function PmChatPanel(props: PmChatPanelProps & {
  /** Set while the panel lies over the page and covers the button there. */
  readonly onFold?: () => void;
}) {
  const chat = props.chat;
  const running = () => chat.view()?.active_turn != null;
  const tooLong = () => pmChatTooLong(chat.draft());
  const canSend = () => !chat.busy() && !running() && !tooLong() && pmChatText(chat.draft()) !== "";
  const send = () => void chat.send().then((sent) => { if (sent) props.onSelect(null); });
  return (
    <View testID="pm-chat" role="region" accessibilityLabel={t("pm.title")} class="min-h-0 flex-1 gap-3">
      <View class="flex-row items-center justify-between">
        <Text role="header" class="text-base font-semibold text-strong">{t("pm.title")}</Text>
        <If when={props.onFold !== undefined}><PmChatToggle onPress={() => props.onFold?.()} /></If>
      </View>
      <List
        each={[...(chat.view()?.turns ?? [])]}
        keyExtractor={(turn) => turn.turn_id}
        estimatedItemSize={120}
        initialScrollAtEnd
        maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 48 }}
        class="min-h-0 flex-1"
        empty={
          <If when={chat.view() !== null}>
            <Text class="text-sm text-muted-foreground">{t("pm.empty")}</Text>
          </If>
        }
      >
        {(turn) => <Turn turn={turn()} onSelect={props.onSelect} />}
      </List>
      <If when={chat.unread()}>
        <Text testID="pm-unread" class="text-xs text-warning-text">{t("pm.unread")}</Text>
      </If>
      <Each of={chat.quotes()} key={(id) => id}>
        {(id) => (
          <If
            when={id().startsWith(FEATURE_LABEL_PREFIX)}
            else={
              <If when={props.board}>
                {(board) => (
                  <Quoted chat={chat} board={board()} selected={props.selected} onSelect={props.onSelect} onPlan={props.onPlan} id={id()} />
                )}
              </If>
            }
          >
            <FeatureQuote
              id={id().slice(FEATURE_LABEL_PREFIX.length)}
              tree={props.tree}
              open={chat.quotes().at(-1) === id()}
              onRemove={() => chat.unquote(id())}
            />
          </If>
        )}
      </Each>
      <If when={chat.failure()}>
        {(failure) => (
          <Alert testID="pm-failure" variant="destructive" live>
            <AlertTitle>{failureText(failure())}</AlertTitle>
          </Alert>
        )}
      </If>
      <InputGroup invalid={tooLong()} disabled={chat.busy()}>
        <InputGroupTextarea
          testID="pm-input"
          autoCorrect={platform.os !== "windows"}
          value={chat.draft()}
          placeholder={t("pm.field")}
          accessibilityLabel={t("pm.field")}
          disabled={chat.busy()}
          invalid={tooLong()}
          class="min-h-16 max-h-40"
          onChange={(event) => chat.setDraft(event.value)}
        />
        <InputGroupAddon align="block-end" class="justify-end">
          <If when={running()}>
            <Button testID="pm-stop" size="sm" variant="outline" disabled={chat.busy()} onPress={chat.stop}>{t("pm.stop")}</Button>
          </If>
          <Button testID="pm-send" size="sm" loading={chat.busy()} disabled={!canSend()} onPress={send}>{t("pm.send")}</Button>
        </InputGroupAddon>
      </InputGroup>
      <If when={tooLong()}>
        <Text class="text-xs text-danger-text">{t("pm.tooLong", { max: PM_CHAT_TEXT_MAX_CHARS })}</Text>
      </If>
    </View>
  );
}
