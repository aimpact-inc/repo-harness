import { computed, Scroll, Text, View, type JSX } from "nsh";
import { boardLocation, type BoardPlace, type WorkspaceLocation } from "../../api/location";
import {
  ageWords,
} from "../../api/reads";
import type { BoardItemV1, BoardPullRequestV1, BoardV1 } from "@rh/core/board/board-contract";
import {
  itemPullRequests,
  primaryPullRequest,
} from "@rh/core/board/pull-requests";
import { t, type OperatorMessageKey } from "../../i18n";
import { CopyButton } from "../../components/CommandLine";
import { ExternalLink } from "../../components/ExternalLink";
import {
  Badge,
  Button,
  Card,
  Item,
  ItemActions,
  ItemContent,
  ItemTitle,
  Separator,
  Sheet,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  StatusIcon,
} from "../../ui";
import {
  itemHoldState,
  itemSeatUnknown,
  itemStage,
  itemTerminals,
  type BoardStage,
} from "./board-api";

const STEPS = ["plan", "build", "verify", "ready", "shipped"] as const;
const STEP_OF_STAGE: Readonly<Record<Exclude<BoardStage, "closed">, number>> = {
  building: 1,
  verifying: 2,
  ready: 3,
};
const TEST_PATH = /(^|\/)tests?\//u;

/** A label and its value on one row (`mono` for branches, SHAs and addresses), an optional action at the end. */
function KeyValueRow(props: {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
  readonly action?: JSX.Element;
}) {
  return (
    <View class="flex-row items-center justify-between gap-3 py-1">
      <Text class="text-sm text-muted-foreground">{props.label}</Text>
      <View class="min-w-0 shrink flex-row items-center gap-2">
        <Text class={`min-w-0 shrink text-sm text-foreground ${props.mono ? "font-mono" : ""}`}>{props.value}</Text>
        {props.action}
      </View>
    </View>
  );
}

/** A section's small heading in the drawer. */
function SectionLabel(props: { readonly children: string }) {
  return <Text class="text-xs font-medium text-muted-foreground">{props.children}</Text>;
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
  readonly item: BoardItemV1 | null;
  readonly issue: number | null;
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
  const hold = computed(() => props.item ? itemHoldState(props.board, props.item) : "none");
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

  const title = () =>
    props.item
      ? props.item.title
      : props.issue !== null
        ? t("board.drawer.missing", { number: props.issue })
        : "";

  return (
    <Sheet
      testID="drawer"
      open={props.issue !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      accessibilityLabel={title()}
      class="w-155 max-w-full gap-0"
    >
      <SheetHeader>
        <SheetTitle>{title()}</SheetTitle>
        <If when={props.issue !== null}>
          <SheetDescription>{`${props.board.repository}#${props.issue}`}</SheetDescription>
        </If>
      </SheetHeader>
      <Separator />

      <Scroll class="flex-1" contentClass="gap-4 p-4">
        <If
          when={props.item}
          else={
            <If when={props.issue !== null}>
              <Text class="text-sm text-muted-foreground">
                {t("board.drawer.missingBody", { parent: props.board.parent.number })}
              </Text>
            </If>
          }
        >
          {(item) => (
            <View testID="task-drawer-body" class="gap-4">
              <View class="flex-row flex-wrap items-center gap-2">
                <If when={hold() !== "none"}>
                  <Badge variant="warning">{t(hold() === "held" ? "board.hold.held" : "board.hold.unknown")}</Badge>
                </If>
                <If when={stage()}>
                  {(st) => (
                    <Badge variant="secondary">{t(`board.stage.${st()}` as OperatorMessageKey)}</Badge>
                  )}
                </If>
              </View>

              <View class="flex-row gap-1.5">
                {STEPS.map((name, idx) => {
                  const active = () => stepIndex() === idx;
                  const passed = () => stepIndex() !== null && idx < stepIndex()!;
                  return (
                    <Badge variant={passed() ? "success" : active() ? "default" : "secondary"}>
                      {t(`board.drawer.step.${name}` as OperatorMessageKey)}
                    </Badge>
                  );
                })}
              </View>

              <If when={pr()}>
                {(pullReq) => (
                  <View class="gap-3">
                    <Card size="xs" class="gap-0">
                      <KeyValueRow
                        label={t("board.drawer.branch")}
                        mono
                        value={pullReq().head_ref}
                        action={<CopyButton label={t("board.drawer.branch")} value={pullReq().head_ref} />}
                      />
                      <KeyValueRow
                        label={t("board.drawer.head")}
                        mono
                        value={pullReq().head_sha.slice(0, 12)}
                        action={
                          <CopyButton label={t("board.drawer.head")} value={pullReq().head_sha.slice(0, 12)} />
                        }
                      />
                      <KeyValueRow
                        label={t("board.drawer.base")}
                        mono
                        value={pullReq().base_ref}
                        action={<CopyButton label={t("board.drawer.base")} value={pullReq().base_ref} />}
                      />
                    </Card>

                    <Card size="xs">
                      <SectionLabel>{t("board.drawer.checks")}</SectionLabel>
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="min-w-0 flex-1 flex-row items-center gap-2">
                          <StatusIcon
                            tone={
                              pullReq().required_check.status === "success"
                                ? "success"
                                : pullReq().required_check.status === "failure"
                                  ? "destructive"
                                  : "muted"
                            }
                          />
                          <Text class="min-w-0 flex-1 font-mono text-sm text-foreground">
                            {requiredCheckDetail(pullReq().required_check)}
                          </Text>
                        </View>
                        <Text class="text-xs text-muted-foreground">
                          {t(`board.check.${pullReq().required_check.status}` as OperatorMessageKey)}
                        </Text>
                      </View>

                      <View class="flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-2">
                          <StatusIcon tone={pullReq().acceptance.status === "accepted" ? "success" : "muted"} />
                          <Text class="text-sm text-foreground">{t("board.drawer.acceptance")}</Text>
                        </View>
                        <Text class="text-xs text-muted-foreground">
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
                                      <StatusIcon tone="warning" />
                                      <Text class="text-sm text-foreground">
                                        {t(`blocker.${blocker().code}` as OperatorMessageKey)}
                                      </Text>
                                    </View>
                                  )}
                                </Each>
                              </View>
                            }
                          >
                            <View class="flex-row items-center gap-2">
                              <StatusIcon tone="success" />
                              <Text class="text-sm font-medium text-success-text">
                                {t(hold() === "none" ? "board.drawer.mergeReady" : "board.drawer.readinessPassed")}
                              </Text>
                            </View>
                          </If>
                        )}
                      </If>
                    </Card>
                  </View>
                )}
              </If>

              <If when={item().blocked_by.length > 0}>
                <View class="gap-1.5">
                  <SectionLabel>{t("board.drawer.blockedBy")}</SectionLabel>
                  <View class="flex-row flex-wrap gap-1.5">
                    <Each of={item().blocked_by} key={(b) => b.number}>
                      {(b) => (
                        <Badge variant={b().state === "closed" ? "secondary" : "warning"}>{`#${b().number}`}</Badge>
                      )}
                    </Each>
                  </View>
                </View>
              </If>

              <If when={testFiles() !== null}>
                <View class="gap-1.5">
                  <SectionLabel>{t("board.drawer.tests")}</SectionLabel>
                  <If
                    when={testFiles()!.length > 0}
                    else={<Text class="text-xs text-muted-foreground">{t("board.drawer.testsNone")}</Text>}
                  >
                    <Card size="xs" class="gap-1">
                      <Each of={testFiles()!} key={(p) => p}>
                        {(path) => <Text class="font-mono text-sm text-foreground">{path()}</Text>}
                      </Each>
                    </Card>
                  </If>
                </View>
              </If>

              <View class="gap-2">
                <ExternalLink href={pr()?.url ?? item().url} label={t("board.drawer.openGitHub")} />
              </View>

              <Separator />
              <View class="gap-2">
                <SectionLabel>{t("board.drawer.owner")}</SectionLabel>
                <If
                  when={terminals().length > 0}
                  else={<Text class="text-xs text-muted-foreground">{t(itemSeatUnknown(props.board) ? "board.seat.unknown" : "board.seat.none")}</Text>}
                >
                  <Each of={terminals()} key={(term) => term.address}>
                    {(term) => (
                      <Item variant="muted" size="sm">
                        <ItemContent>
                          <ItemTitle wrap>{`${term().name ?? term().address} (${term().seat})`}</ItemTitle>
                          <Text class="text-xs text-muted-foreground">{term().state === "finished" ? t("board.seat.finished") : term().execution_slot === "held" ? t("board.seat.slotHeld") : term().execution_slot === "unknown" || term().status === null ? t("board.seat.unknown") : term().status}</Text>
                        </ItemContent>
                        <ItemActions>
                          <Text class="font-mono text-xs text-muted-foreground">{term().address}</Text>
                          <CopyButton label={t("board.drawer.terminal")} value={term().address} />
                        </ItemActions>
                      </Item>
                    )}
                  </Each>
                </If>
                <Text class="text-xs text-muted-foreground">{t("board.drawer.readOnly")}</Text>
              </View>

              <Separator />
              <View class="gap-1.5">
                <SectionLabel>{t("board.drawer.claim")}</SectionLabel>
                <If
                  when={item().claim_status.status_kind === "observed"}
                  else={
                    <Text class="text-xs text-muted-foreground">
                      {t(
                        item().claim_status.status_kind === "none"
                          ? "board.drawer.claimNone"
                          : "board.drawer.claimUnknown",
                      )}
                    </Text>
                  }
                >
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Text class="text-sm font-medium text-foreground">
                      {(item().claim_status as { status: string }).status}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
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
                  <SectionLabel>{t("board.drawer.pullRequests")}</SectionLabel>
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
      </Scroll>

      <Separator />
      <SheetFooter>
        <View class="flex-row items-center justify-end gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={props.order.length < 2}
            onPress={() => stepItem(-1)}
          >
            {t("drawer.previous")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={props.order.length < 2}
            onPress={() => stepItem(1)}
          >
            {t("drawer.next")}
          </Button>
          <Button size="sm" variant="secondary" onPress={close}>
            {t("drawer.close")}
          </Button>
        </View>
      </SheetFooter>
    </Sheet>
  );
}
