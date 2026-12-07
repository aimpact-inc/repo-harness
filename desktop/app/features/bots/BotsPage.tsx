import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { ageWords } from "../../api/reads";
import { NOTIFY_CHANNELS, NOTIFY_INSTALL_COMMAND, NOTIFY_START_COMMAND } from "@rh/core/decision/notify-relay-record";
import type {
  BotAccessSnapshotV1,
  HcTerminalStatus,
  McpAuditProjection,
  RegistryRepoProjection,
} from "@rh/core/operator/bot-access";
import type { NotifyDeliveryState } from "@rh/core/operator/notify-status";
import type {
  SlackReviewReason,
  SlackReviewState,
  SlackReviewsSnapshotV1,
  SlackReviewThreadV1,
} from "@rh/core/operator/slack-review";
import { t } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardAction,
  CardHeader,
  CardTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  ItemHeader,
  Separator,
  Spinner,
} from "../../ui";
import { CommandLine } from "../../components/CommandLine";
import { ExternalLink } from "../../components/ExternalLink";
import { StatusMark, type StatusTone } from "../../components/StatusMark";
import { hcRepairCommands } from "../system/RuntimeBadges";
import {
  botLabel,
  fetchBotAccess,
  fetchBotReviews,
  MCP_ACCESS_COMMAND,
  MCP_DOCTOR_COMMAND,
  type BotAccessRead,
  type BotAccessReason,
  type BotReviewsRead,
  type BotReviewsReason,
} from "./bots-api";

const AUDIT_TONE: Readonly<Record<McpAuditProjection["status"], StatusTone>> = {
  ok: "success",
  blocked: "warning",
  failed: "destructive",
};

const DELIVERY_TONE: Readonly<Record<NotifyDeliveryState, StatusTone>> = {
  succeeded: "success",
  failed: "destructive",
  unavailable: "muted",
  missing: "muted",
};

const HC_STATUS_TONE: Readonly<Record<HcTerminalStatus, StatusTone>> = {
  idle: "muted",
  working: "info",
  blocked: "warning",
  done: "success",
  error: "destructive",
  unknown: "muted",
};

const REVIEW_TONE: Readonly<Record<SlackReviewState, StatusTone>> = {
  waiting: "muted",
  acknowledged: "info",
  result: "success",
  rejected: "warning",
  head_mismatch: "warning",
  request_invalid: "destructive",
};

const reviewReasonTone = (reason: SlackReviewReason): StatusTone =>
  reason === "slack_pending" ? "muted" : reason === "slack_rate_limited" ? "warning" : "destructive";

function ReviewThreadRow(props: { readonly thread: SlackReviewThreadV1 }) {
  const expanded = signal(false);
  const now = () => Date.now();
  const count = () => props.thread.finding_count;

  return (
    <View>
      <View class="px-3 py-2.5 gap-2">
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <View class="flex-row flex-wrap items-center gap-2.5 flex-1 min-w-0">
            <StatusMark tone={REVIEW_TONE[props.thread.state]} />
            <Text class="text-sm font-medium text-strong">
              {t(`bots.reviews.state.${props.thread.state}`)}
            </Text>
            <If when={count() !== null}>
              <Text class="text-xs text-muted-foreground">
                {`· ${t(count() === 1 ? "bots.reviews.findingsOne" : "bots.reviews.findings", {
                  count: count()!,
                })}`}
              </Text>
            </If>
            <If
              when={props.thread.repo !== null && props.thread.pr !== null}
              else={<Text class="text-xs text-muted-foreground">{t("bots.reviews.noPr")}</Text>}
            >
              <ExternalLink
                href={`https://github.com/${props.thread.repo!}/pull/${props.thread.pr!}`}
                label={`${props.thread.repo!}#${props.thread.pr!}`}
              />
            </If>
            <If when={props.thread.head}>
              {(head) => (
                <Text class="font-mono text-xs text-muted-foreground">
                  {head().slice(0, 7)}
                </Text>
              )}
            </If>
            <Text class="text-xs text-muted-foreground">
              {t("bots.ago", { age: ageWords(props.thread.requested_at, now()) })}
            </Text>
          </View>
          <Button size="sm" variant="ghost" expanded={expanded()} onPress={() => expanded.set(!expanded())}>
            <Icon name={expanded() ? "chevron-down" : "chevron-right"} />
            {expanded() ? "Hide text" : "Show text"}
          </Button>
        </View>

        <If when={expanded()}>
          <View class="pl-4">
            <If when={props.thread.text.state === "none"}>
              <Text class="text-xs text-muted-foreground">{t("bots.reviews.text.none")}</Text>
            </If>
            <If when={props.thread.text.state === "text_withheld"}>
              <Text class="text-sm text-warning-text">{t("bots.reviews.text.withheld")}</Text>
            </If>
            <If when={props.thread.text.state === "shown"}>
              <Card variant="muted" size="xs" class="gap-1">
                <Text class="font-mono text-sm text-foreground">
                  {props.thread.text.state === "shown" ? props.thread.text.value : ""}
                </Text>
                <If
                  when={
                    props.thread.text.state === "shown" && props.thread.text.truncated
                  }
                >
                  <Text class="text-xs text-muted-foreground">
                    {t("bots.reviews.text.truncated")}
                  </Text>
                </If>
              </Card>
            </If>
          </View>
        </If>
      </View>
      <Separator />
    </View>
  );
}

function McpOkView(props: { readonly mcp: Extract<BotAccessSnapshotV1["mcp"], { state: "ok" }> }) {
  return (
    <View class="gap-2">
      <View class="flex-row items-center gap-2">
        <StatusMark tone={props.mcp.doctor.status === "not_adopted" ? "warning" : "success"} />
        <Text class="text-sm font-medium text-strong">
          {t(props.mcp.doctor.status === "not_adopted" ? "bots.mcp.notAdopted" : "bots.mcp.ready")}
        </Text>
        <If when={props.mcp.doctor.package_version}>
          {(ver) => (
            <Text class="text-xs text-muted-foreground">{`· repo-harness ${ver()}`}</Text>
          )}
        </If>
      </View>
      <If when={props.mcp.doctor.legacy_full_disk_read}>
        <Text class="text-sm text-warning-text">{t("bots.mcp.warn.legacyFullDisk")}</Text>
      </If>
      <If when={props.mcp.doctor.unsafe_allowed_root_count > 0}>
        <Text class="text-sm text-warning-text">
          {t("bots.mcp.warn.unsafeRoots", { count: props.mcp.doctor.unsafe_allowed_root_count })}
        </Text>
      </If>
      <If when={!props.mcp.doctor.config_version_ok}>
        <Text class="text-sm text-warning-text">{t("bots.mcp.warn.configVersion")}</Text>
      </If>
    </View>
  );
}

function LastAuditView(props: {
  readonly snapshot: BotAccessSnapshotV1;
  readonly entry: Extract<RegistryRepoProjection["last_audit"], { readonly state: "ok" }>;
}) {
  const now = () => Date.now();
  const label = () => botLabel(props.snapshot, props.entry.entry.bot);
  const botText = () => {
    const l = label();
    return l.kind === "registered"
      ? l.name
      : t(l.kind === "unregistered" ? "bots.bot.unregistered" : "bots.bot.unknown");
  };
  return (
    <View class="flex-row flex-wrap items-center gap-1.5">
      <StatusMark tone={AUDIT_TONE[props.entry.entry.status]} />
      <Text class="text-xs text-muted-foreground">{t("bots.mcp.lastCall")}</Text>
      <Text class="font-mono text-sm text-foreground">
        {props.entry.entry.tool}
      </Text>
      <Text class="text-xs text-muted-foreground">
        {`· ${t(`bots.mcp.call.${props.entry.entry.status}`)} · ${t("bots.ago", {
          age: ageWords(props.entry.entry.at, now()),
        })} · ${botText()}`}
      </Text>
    </View>
  );
}

function HcOkView(props: { readonly hc: Extract<BotAccessSnapshotV1["hc"], { state: "ok" }> }) {
  const ver = () => props.hc.version.value;
  return (
    <View class="gap-2.5">
      <If
        when={ver().state === "aligned"}
        else={
          <View class="gap-2">
            <View class="flex-row items-center gap-2">
              <StatusMark tone="warning" />
              <Text class="text-sm font-medium text-strong">
                {t("bots.hc.mismatch", {
                  version: ver().actual.version,
                  min: ver().expected.min_version,
                })}
              </Text>
            </View>
            <Each of={hcRepairCommands(ver().expected.min_version)} key={(c) => c}>
              {(cmd) => <CommandLine command={cmd()} />}
            </Each>
          </View>
        }
      >
        <View class="flex-row items-center gap-2">
          <StatusMark tone="success" />
          <Text class="text-sm text-foreground">
            {t("bots.hc.aligned", {
              version: ver().actual.version,
              min: ver().expected.min_version,
            })}
          </Text>
        </View>
      </If>

      <Text class="text-xs text-muted-foreground">{t("bots.hc.herdrApp")}</Text>

      <If
        when={props.hc.terminals.state === "ok"}
        else={
          <If
            when={
              props.hc.terminals.state === "unavailable" &&
              props.hc.terminals.reason === "hc_terminals_failed"
            }
          >
            <View class="flex-row items-center gap-2">
              <StatusMark tone="destructive" />
              <Text class="text-sm text-foreground">
                {t("bots.hc.reason.hc_terminals_failed")}
              </Text>
            </View>
          </If>
        }
      >
        <View class="gap-1.5">
          <Text class="text-xs font-medium text-muted-foreground">
            {`${t("bots.hc.terminals")} (${
              props.hc.terminals.state === "ok" ? props.hc.terminals.value.length : 0
            })`}
          </Text>
          <If
            when={props.hc.terminals.state === "ok" && props.hc.terminals.value.length > 0}
            else={
              <Text class="text-sm text-muted-foreground">{t("bots.hc.terminalsEmpty")}</Text>
            }
          >
            <View>
              <Separator />
              <Each
                of={props.hc.terminals.state === "ok" ? props.hc.terminals.value : []}
                key={(term) => term.address}
              >
                {(term) => (
                  <View>
                    <View class="px-3 py-2 flex-row flex-wrap items-center gap-3">
                      <View class="flex-row items-center gap-1.5 w-28 shrink-0">
                        <StatusMark tone={HC_STATUS_TONE[term().status]} />
                        <Text class="text-sm text-foreground">
                          {t(`bots.hc.status.${term().status}`)}
                        </Text>
                      </View>
                      <Text class="font-mono text-xs text-muted-foreground">
                        {term().address}
                      </Text>
                      <If when={term().name}>
                        {(name) => (
                          <Text class="font-mono text-sm text-foreground">
                            {name()}
                          </Text>
                        )}
                      </If>
                    </View>
                    <Separator />
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

export interface BotsPageProps {
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly initialAccess?: BotAccessSnapshotV1;
  readonly initialReviews?: SlackReviewsSnapshotV1;
}

export function BotsPage(props: BotsPageProps) {
  const accessState = signal<
    | { readonly kind: "loading" }
    | { readonly kind: "unavailable"; readonly reason: BotAccessReason }
    | { readonly kind: "ready"; readonly snapshot: BotAccessSnapshotV1; readonly refreshFailed: boolean }
  >(
    props.initialAccess
      ? { kind: "ready", snapshot: props.initialAccess, refreshFailed: false }
      : { kind: "loading" },
  );

  const reviewsState = signal<
    | { readonly kind: "loading" }
    | { readonly kind: "unavailable"; readonly reason: BotReviewsReason }
    | { readonly kind: "ready"; readonly snapshot: SlackReviewsSnapshotV1; readonly refreshFailed: boolean }
  >(
    props.initialReviews
      ? { kind: "ready", snapshot: props.initialReviews, refreshFailed: false }
      : { kind: "loading" },
  );

  effect(() => {
    const o = props.origin;
    const _tick = props.refreshTick;
    if (props.initialAccess && props.initialReviews) return;
    if (!o) return;
    const ctrl = new AbortController();

    if (!props.initialAccess) {
      void fetchBotAccess(o, ctrl.signal).then((res: BotAccessRead) => {
        if (ctrl.signal.aborted) return;
        if (res.state === "ok") {
          accessState.set({ kind: "ready", snapshot: res.snapshot, refreshFailed: false });
        } else {
          const cur = accessState();
          accessState.set(
            cur.kind === "ready"
              ? { ...cur, refreshFailed: true }
              : { kind: "unavailable", reason: res.reason },
          );
        }
      });
    }

    if (!props.initialReviews) {
      void fetchBotReviews(o, ctrl.signal).then((res: BotReviewsRead) => {
        if (ctrl.signal.aborted) return;
        if (res.state === "ok") {
          reviewsState.set({ kind: "ready", snapshot: res.snapshot, refreshFailed: false });
        } else {
          const cur = reviewsState();
          reviewsState.set(
            cur.kind === "ready"
              ? { ...cur, refreshFailed: true }
              : { kind: "unavailable", reason: res.reason },
          );
        }
      });
    }

    return () => ctrl.abort();
  });

  const now = () => Date.now();
  const pendingAccess = computed(() => {
    const st = accessState();
    return st.kind === "loading" || (st.kind === "unavailable" && st.reason === "bot_access_pending");
  });
  const readyAccess = computed(() => {
    const st = accessState();
    return st.kind === "ready" ? st.snapshot : null;
  });
  const failedAccessReason = computed<Exclude<BotAccessReason, "bot_access_pending"> | null>(() => {
    const st = accessState();
    return st.kind === "unavailable" && st.reason !== "bot_access_pending" ? st.reason : null;
  });
  const readyReviews = computed(() => {
    const st = reviewsState();
    return st.kind === "ready" ? st.snapshot : null;
  });

  return (
    <Scroll testID="bots-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <View class="gap-4">
        <Text role="header" class="text-xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {t("nav.bots")}
        </Text>
        <Separator />
      </View>

      <If when={pendingAccess()}>
        <Spinner label={t("bots.pending.title")} />
      </If>

      <If when={failedAccessReason()}>
        {(reason) => (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Icon name="message-square" class="size-5 text-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle>{t("bots.failed.title")}</EmptyTitle>
              <EmptyDescription>{t(`bots.reason.${reason()}`)}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </If>

      <If when={readyAccess()}>
        {(snap) => (
          <View class="gap-4">
            <If when={accessState().kind === "ready" && (accessState() as { refreshFailed: boolean }).refreshFailed}>
              <Alert variant="warning">
                <AlertTitle>{t("bots.refreshFailed.title")}</AlertTitle>
                <AlertDescription>
                  {t("bots.refreshFailed.body", {
                    age: ageWords(snap().observed_at, now()),
                  })}
                </AlertDescription>
              </Alert>
            </If>

            <Card size="sm" class="gap-3">
              <CardHeader>
                <CardTitle>{t("bots.mcp.title")}</CardTitle>
              </CardHeader>
              <If
                when={snap().mcp.state === "ok"}
                else={
                  <View class="gap-2">
                    <View class="flex-row items-center gap-2">
                      <StatusMark tone="destructive" />
                      <Text class="text-sm text-foreground">
                        {snap().mcp.state !== "ok"
                          ? t(`bots.mcp.reason.${(snap().mcp as Extract<BotAccessSnapshotV1["mcp"], { state: "unavailable" }>).reason}`)
                          : ""}
                      </Text>
                    </View>
                    <CommandLine command={MCP_DOCTOR_COMMAND} />
                  </View>
                }
              >
                <McpOkView mcp={snap().mcp as Extract<BotAccessSnapshotV1["mcp"], { state: "ok" }>} />
              </If>

              <View class="flex-row items-center justify-between gap-3 pt-2">
                <ItemHeader>{t("bots.mcp.repositories")}</ItemHeader>
                <If when={snap().registry.state === "ok"}>
                  <Badge variant="secondary">
                    {String(
                      snap().registry.state === "ok"
                        ? (snap().registry as Extract<BotAccessSnapshotV1["registry"], { state: "ok" }>).repos.length
                        : 0,
                    )}
                  </Badge>
                </If>
              </View>

              <If
                when={snap().registry.state === "ok"}
                else={
                  <View class="flex-row items-center gap-2">
                    <StatusMark tone="destructive" />
                    <Text class="text-sm text-foreground">
                      {snap().registry.state !== "ok"
                        ? t(`bots.mcp.registry.${(snap().registry as Extract<BotAccessSnapshotV1["registry"], { state: "unavailable" }>).reason}`)
                        : ""}
                    </Text>
                  </View>
                }
              >
                <If
                  when={
                    snap().registry.state === "ok" &&
                    (snap().registry as Extract<BotAccessSnapshotV1["registry"], { state: "ok" }>).repos.length > 0
                  }
                  else={<Text class="text-sm text-muted-foreground">{t("bots.mcp.repositoriesEmpty")}</Text>}
                >
                  <View>
                    <Separator />
                    <Each
                      of={
                        snap().registry.state === "ok"
                          ? (snap().registry as Extract<BotAccessSnapshotV1["registry"], { state: "ok" }>).repos
                          : []
                      }
                      key={(r) => r.repo_id}
                    >
                      {(repo) => {
                        const audit = () => repo().last_audit;
                        return (
                          <View>
                            <View class="px-3 py-2.5 flex-row flex-wrap items-center justify-between gap-2">
                              <View class="flex-row items-center gap-2">
                                <Text class="text-sm font-medium text-strong">
                                  {repo().label ?? repo().repo_id}
                                </Text>
                                <Badge variant="secondary">{t(`bots.mcp.mode.${repo().access_mode}`)}</Badge>
                              </View>
                              <If when={audit().state === "missing"}>
                                <Text class="text-xs text-muted-foreground">{t("bots.mcp.noCall")}</Text>
                              </If>
                              <If when={audit().state === "unavailable"}>
                                <Text class="text-sm text-warning-text">{t("bots.mcp.auditUnreadable")}</Text>
                              </If>
                              <If when={audit().state === "ok"}>
                                <LastAuditView
                                  snapshot={snap()}
                                  entry={
                                    audit() as Extract<
                                      RegistryRepoProjection["last_audit"],
                                      { readonly state: "ok" }
                                    >
                                  }
                                />
                              </If>
                            </View>
                            <Separator />
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </If>
                <CommandLine command={MCP_ACCESS_COMMAND} />
              </If>
            </Card>

            <Card size="sm" class="gap-3">
              <CardHeader>
                <CardTitle>{t("bots.notify.title")}</CardTitle>
              </CardHeader>
              <If
                when={snap().notify.state === "ok"}
                else={
                  <View class="gap-2">
                    <View class="flex-row items-center gap-2">
                      <StatusMark
                        tone={
                          snap().notify.state === "unavailable" &&
                          (snap().notify as Extract<BotAccessSnapshotV1["notify"], { state: "unavailable" }>).reason === "relay_stopped"
                            ? "warning"
                            : "destructive"
                        }
                      />
                      <Text class="text-sm text-foreground">
                        {snap().notify.state === "unavailable"
                          ? t(`bots.notify.reason.${(snap().notify as Extract<BotAccessSnapshotV1["notify"], { state: "unavailable" }>).reason}`)
                          : ""}
                      </Text>
                    </View>
                    <If
                      when={
                        snap().notify.state === "unavailable" &&
                        ((snap().notify as Extract<BotAccessSnapshotV1["notify"], { state: "unavailable" }>).reason === "relay_stopped" ||
                          (snap().notify as Extract<BotAccessSnapshotV1["notify"], { state: "unavailable" }>).reason === "notify_session_missing" ||
                          (snap().notify as Extract<BotAccessSnapshotV1["notify"], { state: "unavailable" }>).reason === "notify_session_invalid")
                      }
                    >
                      <CommandLine
                        command={
                          snap().notify.state === "unavailable" &&
                          (snap().notify as Extract<BotAccessSnapshotV1["notify"], { state: "unavailable" }>).reason === "relay_stopped"
                            ? NOTIFY_START_COMMAND
                            : NOTIFY_INSTALL_COMMAND
                        }
                      />
                    </If>
                  </View>
                }
              >
                <View class="gap-2">
                  <View class="flex-row items-center gap-2">
                    <StatusMark tone="success" />
                    <Text class="text-sm text-foreground">{t("bots.notify.relay")}</Text>
                  </View>
                  <View>
                    <Separator />
                    {NOTIFY_CHANNELS.map((ch) => {
                      const n = () =>
                        snap().notify as Extract<BotAccessSnapshotV1["notify"], { state: "ok" }>;
                      const configured = () => n().channels[ch] === "configured";
                      const delivery = () => n().deliveries[ch];
                      return (
                        <View>
                          <View class="px-3 py-2 flex-row flex-wrap items-center gap-3">
                            <Text class="text-sm font-medium text-strong w-28">
                              {t(`bots.notify.channel.${ch}`)}
                            </Text>
                            <Text class="text-xs text-muted-foreground w-28">
                              {t(configured() ? "bots.notify.configured" : "bots.notify.notConfigured")}
                            </Text>
                            <If when={configured() || delivery().result !== "missing"}>
                              <View class="flex-row items-center gap-1.5">
                                <StatusMark tone={DELIVERY_TONE[delivery().result]} />
                                <Text class="text-sm text-foreground">
                                  {`${t(`notify.delivery.${delivery().result}`)}${
                                    delivery().at
                                      ? ` · ${t("bots.ago", { age: ageWords(delivery().at!, now()) })}`
                                      : ""
                                  }`}
                                </Text>
                              </View>
                            </If>
                          </View>
                          <Separator />
                        </View>
                      );
                    })}
                  </View>
                </View>
              </If>
            </Card>

            <Card size="sm" class="gap-3">
              <CardHeader>
                <CardTitle>{t("bots.hc.title")}</CardTitle>
              </CardHeader>
              <If
                when={snap().hc.state === "ok"}
                else={
                  <View class="flex-row items-center gap-2">
                    <StatusMark
                      tone={
                        snap().hc.state === "unavailable" &&
                        (snap().hc as Extract<BotAccessSnapshotV1["hc"], { state: "unavailable" }>).reason === "hc_missing"
                          ? "destructive"
                          : "warning"
                      }
                    />
                    <Text class="text-sm text-foreground">
                      {snap().hc.state === "unavailable"
                        ? t(`bots.hc.reason.${(snap().hc as Extract<BotAccessSnapshotV1["hc"], { state: "unavailable" }>).reason}`)
                        : ""}
                    </Text>
                  </View>
                }
              >
                <HcOkView hc={snap().hc as Extract<BotAccessSnapshotV1["hc"], { state: "ok" }>} />
              </If>
            </Card>
          </View>
        )}
      </If>

      <Card size="sm" class="gap-3">
        <CardHeader>
          <CardTitle>{t("bots.reviews.title")}</CardTitle>
          <If when={readyReviews()}>
            {(rv) => (
              <CardAction>
                <Badge variant="secondary">{String(rv().threads.length)}</Badge>
              </CardAction>
            )}
          </If>
        </CardHeader>
        <If
          when={readyReviews()}
          else={
            <If
              when={reviewsState().kind === "loading"}
              else={
                <Text class="text-sm text-danger-text">
                  {t(
                    `bots.reviews.read.${
                      reviewsState().kind === "unavailable"
                        ? (reviewsState() as Extract<typeof reviewsState extends never ? never : { kind: "unavailable"; reason: BotReviewsReason }, { kind: "unavailable" }>).reason
                        : "unreachable"
                    }`,
                  )}
                </Text>
              }
            >
              <Spinner label={t("bots.reviews.loading")} />
            </If>
          }
        >
          {(rv) => (
            <View class="gap-2.5">
              <If when={rv().reason}>
                {(reason) => (
                  <View class="flex-row items-center gap-2">
                    <StatusMark tone={reviewReasonTone(reason())} />
                    <Text class="text-sm text-foreground">
                      {t(`bots.reviews.reason.${reason()}`)}
                    </Text>
                  </View>
                )}
              </If>
              <If when={rv().stale && rv().collected_at !== null}>
                <Text class="text-sm text-warning-text">
                  {t("bots.reviews.stale", { age: ageWords(rv().collected_at!, now()) })}
                </Text>
              </If>
              <If
                when={(rv().reason === null || rv().stale) && rv().threads.length > 0}
                else={<Text class="text-sm text-muted-foreground">{t("bots.reviews.empty")}</Text>}
              >
                <View>
                  <Separator />
                  <Each of={rv().threads} key={(th) => th.thread_ts}>
                    {(thread) => <ReviewThreadRow thread={thread()} />}
                  </Each>
                </View>
              </If>
            </View>
          )}
        </If>
      </Card>
    </Scroll>
  );
}
