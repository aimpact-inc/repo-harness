import { computed, Text, View } from "nsh";
import { boardLocation, type BoardPlace, type WorkspaceLocation } from "../../api/location";
import {
  ageWords,
  type ItemOwner,
  type VerifiedTask,
} from "../../api/reads";
import type { BoardAttentionV1 } from "../../contracts/src/core/board/attention";
import type {
  BoardItemV1,
  BoardPullRequestV1,
  BoardV1,
} from "../../contracts/src/core/board/board";
import {
  itemPullRequests,
  primaryPullRequest,
} from "../../contracts/src/core/board/pull-requests";
import { newestTaskMessageFirst } from "../../contracts/src/core/fleet/task-message-order";
import type { TaskMessageReceiptView, TaskMessageView } from "../../contracts/src/core/operator/task-messages";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_MONO } from "../../theme/fonts";
import {
  CommandLine,
  CopyButton,
  ExternalLink,
  RhBadge,
  RhButton,
  RhCard,
  RhDrawer,
  RhKeyValue,
  RhStatusDot,
  type SemanticTone,
} from "../../ui";
import {
  itemFindings,
  itemStage,
  itemTerminals,
  type BoardStage,
  type TaskMessagesResult,
} from "./board-api";

const STEPS = ["plan", "build", "verify", "ready", "shipped"] as const;
const STEP_OF_STAGE: Readonly<Record<Exclude<BoardStage, "closed">, number>> = {
  building: 1,
  verifying: 2,
  ready: 3,
};
const TEST_PATH = /(^|\/)tests?\//u;

const RECEIPT_TONE: Readonly<Record<string, SemanticTone>> = {
  none: "neutral",
  pending: "info",
  delivered: "ok",
  acknowledged: "neutral",
  superseded: "neutral",
};

function VerifiedSessionView(props: { readonly task: VerifiedTask }) {
  const terminal = () => props.task.follow_up.hc_terminal;
  const resume = () => props.task.follow_up.resume;
  const taskId = () => props.task.follow_up.task_id;
  return (
    <RhCard class="p-3 gap-2">
      <View class="flex-row flex-wrap items-center gap-2">
        <RhStatusDot tone="info" />
        <Text class="text-[13px] font-semibold text-strong">
          {t(`setup.host.${props.task.agent}`)}
        </Text>
        <Text class="text-[12px] text-muted-foreground">
          {`${t("drawer.followUp.verified")} · ${props.task.role}`}
        </Text>
        <RhBadge tone="neutral" label={t("drawer.followUp.readOnly")} />
      </View>
      <If when={terminal()}>
        {(term) => (
          <View class="gap-1.5">
            <View class="flex-row items-center justify-between gap-2">
              <RhKeyValue label={t("drawer.followUp.terminal")} mono value={term().address} />
              <CopyButton label={t("drawer.followUp.terminal")} value={term().address} />
            </View>
            <CommandLine command={term().open_command} />
          </View>
        )}
      </If>
      <If when={resume()}>
        {(r) => <CommandLine command={r().command} />}
      </If>
      <View class="flex-row items-center justify-between gap-2">
        <RhKeyValue label={t("drawer.followUp.handoff")} mono value={taskId()} />
        <CopyButton label={t("drawer.followUp.taskId")} value={taskId()} />
      </View>
    </RhCard>
  );
}

function InboxRowView(props: { readonly message: TaskMessageView }) {
  const now = () => Date.now();
  const sender = () =>
    props.message.sender_id ?? t(`drawer.inbox.sender.${props.message.sender_kind}`);
  const receipts = (): readonly (TaskMessageReceiptView | null)[] =>
    props.message.receipts.length === 0 ? [null] : props.message.receipts;

  return (
    <View class="px-3 py-2.5 border-b border-hairline gap-1.5">
      <Text class="text-[13px] text-strong">{props.message.body}</Text>
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <Text class="text-[11px] text-muted-foreground">
          {`${sender()} -> ${t(`drawer.inbox.audience.${props.message.audience}`)} · ${ageWords(
            props.message.created_at,
            now(),
          )}`}
        </Text>
        <View class="flex-row flex-wrap gap-1">
          <Each of={receipts()} key={(_, idx) => idx}>
            {(r) => (
              <RhBadge
                tone={RECEIPT_TONE[r()?.delivery_state ?? "none"] ?? "neutral"}
                label={t(`drawer.inbox.receipt.${r()?.delivery_state ?? "none"}`)}
              />
            )}
          </Each>
        </View>
      </View>
    </View>
  );
}

function requiredCheckDetail(check: BoardPullRequestV1["required_check"]): string {
  switch (check.status) {
    case "unavailable":
      return check.reason;
    default:
      return check.contexts.map((c) => c.name).join(", ");
  }
}

function acceptanceLabel(acceptance: BoardPullRequestV1["acceptance"]): string {
  switch (acceptance.status) {
    case "accepted":
      return t(`board.acceptance.${acceptance.via}` as OperatorMessageKey);
    case "unknown":
      return t(`board.acceptance.${acceptance.reason}` as OperatorMessageKey);
    case "not_accepted":
      return t("board.acceptance.not_accepted");
  }
}

export interface TaskDrawerProps {
  readonly board: BoardV1;
  readonly attention: BoardAttentionV1;
  readonly item: BoardItemV1 | null;
  readonly issue: number | null;
  readonly owner: ItemOwner;
  readonly inboxReads: readonly TaskMessagesResult[] | null;
  readonly showInbox: boolean;
  readonly order: readonly BoardItemV1[];
  readonly place: BoardPlace;
  readonly onOpen: (next: WorkspaceLocation) => void;
}

export function TaskDrawer(props: TaskDrawerProps) {
  const now = () => Date.now();
  const close = () => props.onOpen(boardLocation({ ...props.place, issue: null }));
  const stepItem = (delta: number) => {
    if (props.issue === null) return;
    const idx = props.order.findIndex((entry) => entry.number === props.issue);
    const target = props.order[Math.min(props.order.length - 1, Math.max(0, idx + delta))];
    if (target && target.number !== props.issue) {
      props.onOpen(boardLocation({ ...props.place, issue: target.number }));
    }
  };

  const pr = computed<BoardPullRequestV1 | null>(() =>
    props.item ? primaryPullRequest(props.board, props.item) : null,
  );
  const stage = computed<BoardStage | null>(() =>
    props.item ? itemStage(props.board, props.item) : null,
  );
  const findings = computed(() =>
    props.item ? itemFindings(props.board, props.attention, props.item) : [],
  );
  const terminals = computed(() =>
    props.item ? itemTerminals(props.board, props.item) : [],
  );
  const testFiles = computed(
    () => pr()?.files?.filter((path) => TEST_PATH.test(path)) ?? null,
  );
  const stepIndex = computed(() => {
    const p = pr();
    const st = stage();
    if (!props.item || st === null) return null;
    if (p?.state === "merged") return 4;
    return st === "closed" ? null : STEP_OF_STAGE[st];
  });

  const failedInbox = computed(
    () => props.inboxReads?.flatMap((r) => (r.state === "unavailable" ? [r] : [])) ?? [],
  );
  const okViews = computed(
    () => props.inboxReads?.flatMap((r) => (r.state === "ok" ? [r.view] : [])) ?? [],
  );
  const sortedMessages = computed(() =>
    okViews()
      .flatMap((v) => v.messages)
      .sort(newestTaskMessageFirst),
  );
  const inboxComplete = computed(() => okViews().every((v) => v.complete));

  return (
    <RhDrawer
      open={props.issue !== null}
      title={
        props.item
          ? props.item.title
          : props.issue !== null
            ? t("board.drawer.missing", { number: props.issue })
            : ""
      }
      subtitle={
        props.issue !== null ? `${props.board.repository}#${props.issue}` : undefined
      }
      onClose={close}
      width={620}
      footer={
        <View class="flex-row items-center gap-2">
          <RhButton
            size="sm"
            variant="outline"
            label="Prev"
            disabled={props.order.length < 2}
            onPress={() => stepItem(-1)}
          />
          <RhButton
            size="sm"
            variant="outline"
            label="Next"
            disabled={props.order.length < 2}
            onPress={() => stepItem(1)}
          />
          <RhButton size="sm" variant="secondary" label={t("drawer.close")} onPress={close} />
        </View>
      }
    >
      <If
        when={props.item}
        else={
          <If when={props.issue !== null}>
            <Text class="text-[13px] text-muted-foreground">
              {t("board.drawer.missingBody", { parent: props.board.parent.number })}
            </Text>
          </If>
        }
      >
        {(item) => (
          <View testID="task-drawer-body" class="gap-4">
            <View class="flex-row flex-wrap items-center gap-2">
              <If when={findings()[0]}>
                {(f) => <RhBadge tone="warning" label={t(`board.rule.${f().rule}`)} />}
              </If>
              <If when={stage()}>
                {(st) => (
                  <RhBadge tone="neutral" label={t(`board.stage.${st()}` as OperatorMessageKey)} />
                )}
              </If>
            </View>

            <View class="flex-row gap-1.5">
              {STEPS.map((name, idx) => {
                const active = () => stepIndex() === idx;
                const passed = () => stepIndex() !== null && idx < stepIndex()!;
                return (
                  <RhBadge
                    tone={passed() ? "ok" : active() ? "accent" : "neutral"}
                    label={t(`board.drawer.step.${name}` as OperatorMessageKey)}
                  />
                );
              })}
            </View>

            <If when={pr()}>
              {(pullReq) => (
                <View class="gap-3">
                  <RhCard class="p-3 gap-1.5">
                    <View class="flex-row items-center justify-between gap-2">
                      <RhKeyValue label={t("board.drawer.branch")} mono value={pullReq().head_ref} />
                      <CopyButton label={t("board.drawer.branch")} value={pullReq().head_ref} />
                    </View>
                    <View class="flex-row items-center justify-between gap-2">
                      <RhKeyValue
                        label={t("board.drawer.head")}
                        mono
                        value={pullReq().head_sha.slice(0, 12)}
                      />
                      <CopyButton
                        label={t("board.drawer.head")}
                        value={pullReq().head_sha.slice(0, 12)}
                      />
                    </View>
                    <View class="flex-row items-center justify-between gap-2">
                      <RhKeyValue label={t("board.drawer.base")} mono value={pullReq().base_ref} />
                      <CopyButton label={t("board.drawer.base")} value={pullReq().base_ref} />
                    </View>
                  </RhCard>

                  <RhCard class="p-3 gap-2">
                    <Text class="text-[12px] font-medium text-muted-foreground">
                      {t("board.drawer.checks")}
                    </Text>
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <RhStatusDot
                          tone={
                            pullReq().required_check.status === "success"
                              ? "ok"
                              : pullReq().required_check.status === "failure"
                                ? "danger"
                                : "neutral"
                          }
                        />
                        <Text
                          class="text-[12px] text-strong flex-1 min-w-0"
                          style={{ fontFamily: FONT_MONO }}
                        >
                          {requiredCheckDetail(pullReq().required_check)}
                        </Text>
                      </View>
                      <Text class="text-[12px] text-muted-foreground">
                        {t(`board.check.${pullReq().required_check.status}` as OperatorMessageKey)}
                      </Text>
                    </View>

                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2">
                        <RhStatusDot
                          tone={pullReq().acceptance.status === "accepted" ? "ok" : "neutral"}
                        />
                        <Text class="text-[12px] text-strong">{t("board.drawer.acceptance")}</Text>
                      </View>
                      <Text class="text-[12px] text-muted-foreground">
                        {acceptanceLabel(pullReq().acceptance)}
                      </Text>
                    </View>

                    <If when={pullReq().merge_readiness}>
                      {(mr) => (
                        <If
                          when={mr().ready}
                          else={
                            <View class="gap-1">
                              <Each of={mr().blockers} key={(b) => b.code}>
                                {(blocker) => (
                                  <View class="flex-row items-center gap-2">
                                    <RhStatusDot tone="warning" />
                                    <Text class="text-[12px] text-foreground">
                                      {t(`blocker.${blocker().code}` as OperatorMessageKey)}
                                    </Text>
                                  </View>
                                )}
                              </Each>
                            </View>
                          }
                        >
                          <View class="flex-row items-center gap-2">
                            <RhStatusDot tone="ok" />
                            <Text class="text-[12px] font-medium text-success-text">
                              {t("board.drawer.mergeReady")}
                            </Text>
                          </View>
                        </If>
                      )}
                    </If>
                  </RhCard>
                </View>
              )}
            </If>

            <If when={item().blocked_by.length > 0}>
              <View class="gap-1.5">
                <Text class="text-[12px] font-medium text-muted-foreground">
                  {t("board.drawer.blockedBy")}
                </Text>
                <View class="flex-row flex-wrap gap-1.5">
                  <Each of={item().blocked_by} key={(b) => b.number}>
                    {(b) => (
                      <RhBadge
                        tone={b().state === "closed" ? "neutral" : "warning"}
                        mono
                        label={`#${b().number}`}
                      />
                    )}
                  </Each>
                </View>
              </View>
            </If>

            <If when={testFiles() !== null}>
              <View class="gap-1.5">
                <Text class="text-[12px] font-medium text-muted-foreground">
                  {t("board.drawer.tests")}
                </Text>
                <If
                  when={testFiles()!.length > 0}
                  else={
                    <Text class="text-[12px] text-muted-foreground">
                      {t("board.drawer.testsNone")}
                    </Text>
                  }
                >
                  <RhCard class="p-2.5 gap-1">
                    <Each of={testFiles()!} key={(p) => p}>
                      {(path) => (
                        <Text class="text-[12px] text-foreground" style={{ fontFamily: FONT_MONO }}>
                          {path()}
                        </Text>
                      )}
                    </Each>
                  </RhCard>
                </If>
              </View>
            </If>

            <View class="gap-2">
              <ExternalLink
                href={pr()?.url ?? item().url}
                label={t("board.drawer.openGitHub")}
              />
              <If when={pr()?.state === "open" && pr()?.merge_readiness?.ready === true}>
                <CommandLine
                  command={`gh pr merge ${pr()!.url} --squash --match-head-commit ${pr()!.head_sha}`}
                />
              </If>
            </View>

            <View class="gap-2 border-t border-hairline pt-3">
              <Text class="text-[12px] font-medium text-muted-foreground">
                {t("board.drawer.owner")}
              </Text>
              <If
                when={terminals().length > 0}
                else={<Text class="text-[12px] text-muted-foreground">{t("board.seat.none")}</Text>}
              >
                <Each of={terminals()} key={(term) => term.address}>
                  {(term) => (
                    <View class="rounded-md bg-recessed px-3 py-2 flex-row flex-wrap items-center justify-between gap-2">
                      <Text class="text-[12px] font-medium text-strong">
                        {`${term().name ?? term().address} (${term().seat})`}
                      </Text>
                      <View class="flex-row items-center gap-1.5">
                        <Text class="text-[12px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                          {term().address}
                        </Text>
                        <CopyButton label={t("board.drawer.terminal")} value={term().address} />
                      </View>
                    </View>
                  )}
                </Each>
              </If>
              <Text class="text-[11px] text-muted-foreground">{t("board.drawer.readOnly")}</Text>
            </View>

            <View class="gap-2">
              <Text class="text-[12px] font-medium text-muted-foreground">
                {t("drawer.followUp")}
              </Text>
              <If when={props.owner.state === "verified"}>
                <Each
                  of={
                    props.owner.state === "verified" ? props.owner.tasks : []
                  }
                  key={(tsk) => `${tsk.task}:${tsk.role}`}
                >
                  {(tsk) => <VerifiedSessionView task={tsk()} />}
                </Each>
              </If>
              <If when={props.owner.state === "none"}>
                <Text class="text-[12px] text-muted-foreground">{t("drawer.followUp.none")}</Text>
              </If>
              <If when={props.owner.state === "reading"}>
                <Text class="text-[12px] text-muted-foreground">{t("drawer.followUp.reading")}</Text>
              </If>
              <If when={props.owner.state === "unavailable"}>
                <Text class="text-[12px] text-danger-text">
                  {props.owner.state === "unavailable" &&
                  props.owner.reason === "execution_state_pending"
                    ? t("execution.reason.execution_state_pending")
                    : props.owner.state === "unavailable"
                      ? t("drawer.followUp.unavailable", {
                          reason: t(`execution.reason.${props.owner.reason}`),
                        })
                      : ""}
                </Text>
              </If>
            </View>

            <If when={props.showInbox}>
              <View class="gap-2">
                <Text class="text-[12px] font-medium text-muted-foreground">
                  {`${t("drawer.inbox")} · ${t("drawer.inbox.readOnly")}`}
                </Text>
                <If
                  when={props.inboxReads !== null}
                  else={<Text class="text-[12px] text-muted-foreground">{t("drawer.followUp.reading")}</Text>}
                >
                  <Each of={failedInbox()} key={(r) => r.task_id}>
                    {(r) => (
                      <Text class="text-[12px] text-danger-text">
                        {t("drawer.inbox.unavailable", {
                          reason: t(
                            `drawer.inbox.reason.${
                              (r() as Extract<TaskMessagesResult, { state: "unavailable" }>).reason
                            }` as OperatorMessageKey,
                          ),
                        })}
                      </Text>
                    )}
                  </Each>
                  <If
                    when={sortedMessages().length > 0}
                    else={
                      <If when={failedInbox().length === 0 && inboxComplete()}>
                        <Text class="text-[12px] text-muted-foreground">
                          {t("drawer.inbox.empty")}
                        </Text>
                      </If>
                    }
                  >
                    <RhCard class="p-0 overflow-hidden gap-0">
                      <Each of={sortedMessages()} key={(m) => m.message_id}>
                        {(msg) => <InboxRowView message={msg()} />}
                      </Each>
                    </RhCard>
                  </If>
                </If>
              </View>
            </If>

            <View class="gap-1.5 border-t border-hairline pt-3">
              <Text class="text-[12px] font-medium text-muted-foreground">
                {t("board.drawer.claim")}
              </Text>
              <If
                when={item().claim_status.status_kind === "observed"}
                else={
                  <Text class="text-[12px] text-muted-foreground">
                    {t(
                      item().claim_status.status_kind === "none"
                        ? "board.drawer.claimNone"
                        : "board.drawer.claimUnknown",
                    )}
                  </Text>
                }
              >
                <View class="flex-row flex-wrap items-center gap-2">
                  <Text class="text-[13px] font-medium text-strong">
                    {(item().claim_status as { status: string }).status}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground">
                    {ageWords((item().claim_status as { created_at: string }).created_at, now())}
                  </Text>
                  <ExternalLink
                    href={(item().claim_status as { url: string }).url}
                    label={t("board.drawer.comment")}
                  />
                </View>
              </If>
            </View>

            <If when={itemPullRequests(props.board, item()).length > 1}>
              <View class="gap-1.5">
                <Text class="text-[12px] font-medium text-muted-foreground">
                  {t("board.drawer.pullRequests")}
                </Text>
                <View class="flex-row flex-wrap gap-3">
                  <Each of={itemPullRequests(props.board, item())} key={(p) => p.number}>
                    {(p) => <ExternalLink href={p().url} label={`#${p().number}`} />}
                  </Each>
                </View>
              </View>
            </If>
          </View>
        )}
      </If>
    </RhDrawer>
  );
}
