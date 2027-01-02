import { platform, Scroll, signal, Text, View } from "nsh";
import {
  ENVIRONMENT_CHAT_MODELS,
  ENVIRONMENT_CHAT_TEXT_MAX_CHARS,
  type EnvironmentChatToolV1,
  type EnvironmentChatTurnState,
  type EnvironmentChatTurnV1,
} from "@rh/core/operator/environment-chat";
import type { OperatorApiErrorV1, OperatorWriteFailure } from "../../api/write-result";
import { refusalText } from "../../api/refusal-text";
import { t, type OperatorMessageKey } from "../../i18n";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  DropdownMenu,
  DropdownMenuItem,
  Icon,
  InputGroup,
  InputGroupAddon,
  InputGroupTextarea,
  Markdown,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Spinner,
  ThreadItem,
  type BadgeVariant,
} from "../../ui";
import type { AgentsSettingsForm } from "../settings/settings-api";
import {
  environmentChatTextTooLongForSend,
  RECHECK_BADGE,
  runtimeName,
  type EnvironmentChatController,
  type EnvironmentChatViewRead,
} from "./environment-chat-api";

const TURN_BADGE: Readonly<Record<EnvironmentChatTurnState, BadgeVariant>> = {
  running: "info",
  completed: "success",
  aborted: "outline",
  failed: "danger",
};

const NOTICE_CODES: readonly string[] = [
  "session_not_found",
  "turn_active",
  "no_active_turn",
  "cleanup_unverified",
  "runtime_not_restrictable",
  "action_not_repairable",
  "text_too_long",
  "runtime_unavailable",
  "invalid_body",
];

function chatRefusal(error: OperatorApiErrorV1): string {
  return NOTICE_CODES.includes(error.code)
    ? t(`environment.chat.notice.${error.code}` as OperatorMessageKey)
    : refusalText(error.code);
}

function failureText(failure: Exclude<OperatorWriteFailure, { readonly state: "reload_required" }>): string {
  if (failure.state !== "refused") {
    return t(`environment.chat.notice.${failure.state}` as OperatorMessageKey);
  }
  return chatRefusal(failure.error);
}

function ToolRow(props: { readonly tool: EnvironmentChatToolV1 }) {
  const suffix = () =>
    props.tool.refusal !== null
      ? t("environment.chat.tool.refused", { code: props.tool.refusal })
      : props.tool.state === "failed"
        ? t("environment.chat.tool.failed")
        : null;
  return (
    <View class="flex-row flex-wrap items-center gap-2">
      <Text class="text-xs text-muted-foreground">
        {t(`environment.chat.tool.${props.tool.category}` as OperatorMessageKey)}
      </Text>
      <Text class="font-mono text-xs text-foreground">{props.tool.name}</Text>
      <If when={props.tool.file}>
        {(file) => <Text class="font-mono text-xs text-foreground">{file()}</Text>}
      </If>
      <If when={suffix()}>{(text) => <Text class="text-xs text-danger-text">{text()}</Text>}</If>
    </View>
  );
}

function TurnRow(props: {
  readonly turn: EnvironmentChatTurnV1;
  readonly pendingConfirmation: boolean;
  readonly canPrepareConfirmation: boolean;
  readonly onPrepareConfirmation: () => void;
}) {
  // The calls show while the turn runs and fold when it ends; a press decides from then on.
  const pressed = signal<boolean | null>(null);
  const toolsShown = () => pressed() ?? props.turn.state === "running";
  const noRepair = () => props.turn.state === "completed" && props.turn.action_id !== null && props.turn.recheck === null;
  /** A finished turn that said something needs no word for it. */
  const finished = () => props.turn.state === "completed" && !noRepair() && props.turn.reply !== "";
  const uncleaned = () => props.turn.state !== "running" && props.turn.cleanup !== "confirmed";
  const stateShown = () => props.pendingConfirmation || !finished() || props.turn.launch === "unknown" || uncleaned();
  const results = (): readonly ("tools" | "recheck")[] =>
    [...(props.turn.tools.length > 0 ? ["tools" as const] : []), ...(props.turn.recheck !== null ? ["recheck" as const] : [])];
  return (
    <View testID={`environment-chat-turn-${props.turn.turn_id}`} class="gap-2">
      <Card variant="muted" size="xs">
        <Text class="text-sm text-foreground">{props.turn.prompt}</Text>
      </Card>
      <ThreadItem
        icon={<Icon name="bot" class="size-5 text-muted-foreground" />}
        results={results()}
        resultKey={(result) => result}
        result={(result) => (
          <If when={result() === "tools"} else={
            <If when={props.turn.recheck}>
              {(recheck) => (
                <View class="min-h-8 items-start justify-center">
                  <Badge testID={`environment-chat-recheck-${props.turn.turn_id}`} variant={RECHECK_BADGE[recheck().state]}>
                    {t(`environment.chat.recheck.${recheck().state}` as OperatorMessageKey)}
                  </Badge>
                </View>
              )}
            </If>
          }>
            <View class="items-start gap-1">
              <Button
                testID={`environment-chat-tools-${props.turn.turn_id}`}
                size="sm"
                variant="ghost"
                class="px-1"
                expanded={toolsShown()}
                onPress={() => pressed.set(!toolsShown())}
              >
                <Icon name={toolsShown() ? "chevron-down" : "chevron-right"} class="text-muted-foreground" />
                {t("console.env.tools", { count: props.turn.tools.length })}
              </Button>
              <If when={toolsShown()}>
                <Each of={props.turn.tools} key={(tool, idx) => `${idx}:${tool.name}`}>
                  {(tool) => <ToolRow tool={tool()} />}
                </Each>
              </If>
            </View>
          </If>
        )}
      >
        <View class="gap-2">
          <If when={props.turn.reply}>
            {(reply) => <View testID={`environment-chat-reply-${props.turn.turn_id}`} class="min-w-0"><Markdown markdown={reply()} /></View>}
          </If>
          <If when={stateShown()}>
            <View class="flex-row flex-wrap items-center gap-2">
              <If when={props.pendingConfirmation} else={
                <If when={!finished()}>
                  <Badge variant={noRepair() ? "outline" : TURN_BADGE[props.turn.state]}>
                    {t(props.turn.state === "running" && props.turn.launch === "pending" ? "environment.chat.launch.pending"
                      : noRepair() ? "environment.chat.turn.noRepair" : `environment.chat.turn.${props.turn.state}` as OperatorMessageKey)}
                  </Badge>
                </If>
              }>
                <Badge variant="warning">{t("environment.chat.confirmation.waiting")}</Badge>
                <Button testID={`environment-chat-confirm-${props.turn.turn_id}`} size="sm" variant="outline"
                  disabled={!props.canPrepareConfirmation} onPress={props.onPrepareConfirmation}>
                  {t("environment.chat.confirmation.prepare")}
                </Button>
              </If>
              <If when={props.turn.state!=="running"&&props.turn.launch==="unknown"}><Badge variant="warning">{t("environment.chat.launch.unknown")}</Badge></If>
              <If when={uncleaned()}>
                <Badge testID={`environment-chat-cleanup-${props.turn.turn_id}`} variant="warning">
                  {t(props.turn.cleanup==="pending"?"environment.chat.cleanup.pending":"environment.chat.cleanup.unknown")}
                </Badge>
              </If>
            </View>
          </If>
        </View>
      </ThreadItem>
    </View>
  );
}

export interface EnvironmentChatProps {
  readonly chat: EnvironmentChatController;
  /** The settings that the runtime menu comes from. */
  readonly agentsForm: AgentsSettingsForm;
}

/**
 * The environment chat panel (G40) on the right of the Environment page. It
 * takes its own column in a wide window and covers the page's right side in a
 * narrow one; the page stays in use. A prefill only fills the input; Send is the one write, and Abort ends the
 * running turn. The transcript shows each turn's prompt, reply, rh tool
 * calls, the `~` files that it wrote and the recheck.
 */
export function EnvironmentChat(props: EnvironmentChatProps) {
  const chat = props.chat;
  const view = () => {
    const read = chat.view();
    return read?.state === "ok" ? read.view : null;
  };
  /** The runtime of the open session, else the one that the next Send opens. */
  const current = () => view()?.runtime ?? chat.runtime();
  const currentName = () => {
    const id = current();
    return id === null ? t("environment.chat.runtime") : runtimeName(id);
  };
  /** The model labels of the current runtime. */
  const modelLabels = (): Readonly<Record<string, string>> => {
    const id = current();
    return id === null ? {} : ENVIRONMENT_CHAT_MODELS[id];
  };
  const models = (): readonly (string | null)[] => [null, ...Object.keys(modelLabels())];
  const modelName = (id: string | null) =>
    id === null ? t("environment.chat.model.default") : (modelLabels()[id] ?? id);
  /** Settings that cannot be read say nothing about which runtimes are enabled. */
  const settingsFailure = () => {
    const settings = props.agentsForm.view();
    return settings.kind === "unavailable" ? settings.reason : null;
  };
  const running = () => view()?.turns.some(turn=>turn.state==="running")===true;
  const busyTurn=()=>view()?.active_turn!=null||view()?.turns.some(turn=>turn.recheck?.state==="running")===true;
  const tooLong = () => environmentChatTextTooLongForSend(chat.draft());
  const canContinue=()=>!chat.historyMode() && !chat.historyBusy() && (chat.sessionId()===null||view()?.turns.at(-1)?.cleanup==="confirmed");
  const canPrepareConfirmation = () => canContinue() && !busyTurn() && !chat.sending() && chat.draft().trim() === "" && chat.repair() === null;
  const canSend = () =>
    !chat.sending() &&
    !busyTurn() &&
    canContinue() &&
    !tooLong() &&
    chat.draft().trim() !== "" &&
    (chat.sessionId() !== null || chat.runtime() !== null);

  return (
    <View
      testID="environment-chat"
      class="absolute inset-y-0 right-0 w-96 border-l border-border bg-background shadow-lg xl:relative xl:shrink-0 xl:shadow-none"
    >
      <View class="absolute right-3 top-3 z-10">
        <Button
          testID="environment-chat-close"
          variant="ghost"
          size="icon-sm"
          accessibilityLabel={t("ui.close")}
          onPress={() => chat.setOpen(false)}
        >
          <Icon name="x" class="text-muted-foreground" />
        </Button>
      </View>
      <SheetHeader>
        <SheetTitle>{t("environment.chat.title")}</SheetTitle>
        <SheetDescription>{t("environment.chat.description")}</SheetDescription>
      </SheetHeader>

      <SheetContent>
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2">
            <DropdownMenu
              align="start"
              trigger={
                <Button
                  testID="environment-chat-runtime"
                  size="sm"
                  variant="outline"
                  disabled={chat.sessionId() !== null || chat.runtimes().length === 0}
                  accessibilityLabel={`${t("environment.chat.runtime")} ${currentName()}`}
                >
                  {currentName()}
                  <Icon name="chevron-down" class="text-muted-foreground" />
                </Button>
              }
            >
              <Each of={chat.runtimes()} key={(choice) => choice.id}>
                {(choice) => (
                  <DropdownMenuItem
                    testID={`environment-chat-runtime-${choice().id}`}
                    disabled={choice().blocked !== null}
                    description={choice().blocked === null ? undefined : t(`environment.chat.blocked.${choice().blocked!}`)}
                    trailingIcon={choice().id === current() ? "check" : undefined}
                    onSelect={() => chat.setRuntime(choice().id)}
                  >
                    {runtimeName(choice().id)}
                  </DropdownMenuItem>
                )}
              </Each>
            </DropdownMenu>
            <If when={!chat.historyMode()}>
            <DropdownMenu
              align="start"
              trigger={
                <Button
                  testID="environment-chat-model"
                  size="sm"
                  variant="outline"
                  disabled={chat.sessionId() !== null || current() === null}
                  accessibilityLabel={`${t("environment.chat.model")} ${modelName(chat.model())}`}
                >
                  {modelName(chat.model())}
                  <Icon name="chevron-down" class="text-muted-foreground" />
                </Button>
              }
            >
              <Each of={models()} key={(id) => id ?? "default"}>
                {(id) => (
                  <DropdownMenuItem
                    testID={`environment-chat-model-${id() ?? "default"}`}
                    trailingIcon={id() === chat.model() ? "check" : undefined}
                    onSelect={() => chat.setModel(id())}
                  >
                    {modelName(id())}
                  </DropdownMenuItem>
                )}
              </Each>
            </DropdownMenu>
            </If>
          </View>
          <If when={chat.sessionId() !== null}>
            <Button
              testID="environment-chat-restart"
              size="sm"
              variant="ghost"
              disabled={chat.sending() || (!chat.historyMode() && running())}
              onPress={() => chat.restart()}
            >
              {t("environment.chat.restart")}
            </Button>
          </If>
        </View>
        <If when={chat.sessionId() === null}>
          <Button testID="environment-chat-history" size="sm" variant="outline"
            disabled={chat.sending() || chat.historyBusy() || chat.draft().trim() !== "" || chat.repair() !== null}
            onPress={() => chat.refreshHistory()}>
            {t("environment.chat.history")}
          </Button>
          <If when={chat.historyFailed()}>
            <Text class="text-sm text-muted-foreground">{t("environment.chat.history.unavailable")}</Text>
          </If>
          <If when={chat.history()}>
            {(history) => <Scroll testID="environment-chat-history-list" class="max-h-40 shrink-0" contentClass="gap-1">
              <If when={!history().complete}><Text class="text-xs text-muted-foreground">{t("environment.chat.history.partial")}</Text></If>
              <If when={history().complete && history().sessions.length === 0}><Text class="text-xs text-muted-foreground">{t("environment.chat.history.empty")}</Text></If>
              <Each of={history().sessions} key={(row) => row.session_id}>
                {(row) => <Button testID={`environment-chat-history-${row().session_id}`} size="sm" variant="ghost"
                  disabled={chat.historyBusy() || chat.draft().trim() !== "" || chat.repair() !== null}
                  onPress={() => chat.openHistory(row().session_id)}>
                  {runtimeName(row().runtime)} · {row().session_id.slice(0, 8)}
                </Button>}
              </Each>
            </Scroll>}
          </If>
        </If>
        <If when={chat.historyMode()}>
          <Text testID="environment-chat-history-readonly" class="text-sm text-muted-foreground">{t("environment.chat.history.readonly")}</Text>
        </If>
        <If when={current() === null && props.agentsForm.view().kind === "ready"}>
          <Alert variant="warning">
            <AlertTitle>{t("environment.chat.noRuntime")}</AlertTitle>
          </Alert>
        </If>
        <If when={settingsFailure()}>
          {(reason) => (
            <Alert testID="environment-chat-settings-failure" variant="destructive">
              <AlertTitle>{t("settings.failed.title")}</AlertTitle>
              <AlertDescription>{t(`settings.reason.${reason()}`)}</AlertDescription>
            </Alert>
          )}
        </If>

        <Scroll class="flex-1" contentClass="gap-4 py-2">
          <If when={chat.view()}>
            {(read) => (
              <If
                when={read().state === "ok"}
                else={
                  <Text class="text-sm text-muted-foreground">
                    {read().state === "refused"
                      ? chatRefusal((read() as Extract<EnvironmentChatViewRead, { state: "refused" }>).error)
                      : t(`environment.chat.read.${read().state}` as OperatorMessageKey)}
                  </Text>
                }
              >
                <Each of={view()?.turns ?? []} key={(turn) => turn.turn_id}>
                  {(turn) => (
                    <TurnRow turn={turn()}
                      pendingConfirmation={view()?.pending_seat_tiers_turn === turn().turn_id}
                      canPrepareConfirmation={canPrepareConfirmation()}
                      onPrepareConfirmation={() => {
                        if (view()?.pending_seat_tiers_turn === turn().turn_id && canPrepareConfirmation()) {
                          chat.setDraft(t("environment.chat.confirmation.message"), false);
                        }
                      }}
                    />
                  )}
                </Each>
              </If>
            )}
          </If>
          <If when={chat.sending()}>
            <Spinner label={t("environment.chat.sending")} />
          </If>
        </Scroll>
      </SheetContent>

      <SheetFooter>
        <If when={chat.failure()}>
          {(fail) => (
            <If
              when={fail().state === "reload_required"}
              else={
                <Alert testID="environment-chat-failure" variant="destructive" live>
                  <AlertTitle>
                    {failureText(fail() as Exclude<OperatorWriteFailure, { state: "reload_required" }>)}
                  </AlertTitle>
                  <AlertDescription>{t("environment.chat.notice.notSent")}</AlertDescription>
                </Alert>
              }
            >
              <Alert variant="warning" live>
                <AlertTitle>{t("write.reload.title")}</AlertTitle>
                <AlertDescription>{t("write.reload.body")}</AlertDescription>
              </Alert>
            </If>
          )}
        </If>
        <If when={chat.repair()}>
          {(repair) => (
            <Badge testID="environment-chat-repair" variant="secondary">
              {repair().title}
            </Badge>
          )}
        </If>
        <If when={chat.draftNote()}>
          {(note) => (
            <Text testID="environment-chat-draft-note" class="text-xs text-brand-text">
              {t(note() === "prefilled" ? "console.env.prefilled" : "console.env.draftKept")}
            </Text>
          )}
        </If>
        <View class="gap-1">
          <Button testID="environment-draft-review" size="sm" variant="outline" disabled={chat.sending() || chat.historyBusy()}
            onPress={() => chat.inspectDraft()}>{t("environment.chat.draft.review")}</Button>
          <If when={chat.draftRecoveryMessage()}>
            {(state) => <Text class="text-xs text-muted-foreground">{t(`environment.chat.draft.${state()}`)}</Text>}
          </If>
          <If when={chat.recoveredDraft()}>
            {(record) => <View class="gap-1 rounded border border-border p-2">
              <Text class="text-xs text-muted-foreground">{t("environment.chat.draft.explicit")}</Text>
              <Scroll class="max-h-36"><Text testID="environment-draft-text" class="text-sm text-foreground">{record().text}</Text></Scroll>
              <View class="flex-row gap-2">
                <Button testID="environment-draft-copy" size="sm" variant="outline" onPress={() => chat.copyDraft()}>{t("environment.chat.draft.copy")}</Button>
                <Button testID="environment-draft-discard" size="sm" variant="outline" disabled={chat.sending()} onPress={() => chat.discardDraft()}>{t("environment.chat.draft.discard")}</Button>
                <If when={!chat.historyMode() && !chat.draft().trim() && !chat.repair()}>
                  <Button testID="environment-draft-restore" size="sm" variant="outline" onPress={() => chat.restoreDraft()}>{t("environment.chat.draft.restore")}</Button>
                </If>
              </View>
            </View>}
          </If>
        </View>
        <InputGroup invalid={tooLong()} disabled={chat.sending() || chat.historyMode() || chat.historyBusy()}>
          <InputGroupTextarea
            testID="environment-chat-input"
            autoCorrect={platform.os !== "windows"}
            value={chat.draft()}
            autoFocus
            placeholder={t("environment.chat.field")}
            accessibilityLabel={t("environment.chat.field")}
            disabled={chat.sending() || chat.historyMode() || chat.historyBusy()}
            invalid={tooLong()}
            class="min-h-24"
            onChange={(e) => chat.setDraft(e.value)}
          />
          <InputGroupAddon align="block-end" class="justify-end">
            <If when={running() && !chat.historyMode()}>
              <Button
                testID="environment-chat-abort"
                size="sm"
                variant="outline"
                disabled={chat.aborting()}
                onPress={() => chat.abort()}
              >
                {t(chat.aborting() ? "environment.chat.aborting" : "environment.chat.abort")}
              </Button>
            </If>
            <Button testID="environment-chat-send" size="sm" disabled={!canSend()} onPress={() => chat.send()}>
              {t(chat.sending() ? "environment.chat.sending" : "environment.chat.send")}
            </Button>
          </InputGroupAddon>
        </InputGroup>
        <If when={tooLong()}>
          <Text class="text-xs text-danger-text">
            {t("environment.chat.tooLong", { max: ENVIRONMENT_CHAT_TEXT_MAX_CHARS })}
          </Text>
        </If>
      </SheetFooter>
    </View>
  );
}
