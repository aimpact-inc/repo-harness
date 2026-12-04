import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { ageWords } from "../../api/reads";
import { NOTIFY_CHANNELS, NOTIFY_INSTALL_COMMAND, NOTIFY_START_COMMAND } from "../../contracts/src/core/decision/notify-relay-record";
import type {
  BotAccessSnapshotV1,
  HcTerminalStatus,
  McpAuditProjection,
  RegistryRepoProjection,
} from "../../contracts/src/core/operator/bot-access";
import type { NotifyDeliveryState } from "../../contracts/src/core/operator/notify-status";
import type {
  SlackReviewReason,
  SlackReviewState,
  SlackReviewsSnapshotV1,
  SlackReviewThreadV1,
} from "../../contracts/src/core/operator/slack-review";
import { t } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  CommandLine,
  ExternalLink,
  RhBadge,
  RhButton,
  RhCard,
  RhEmptyState,
  RhErrorBanner,
  RhSectionHeader,
  RhSpinner,
  RhStatusDot,
  type SemanticTone,
} from "../../ui";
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

const AUDIT_TONE: Readonly<Record<McpAuditProjection["status"], SemanticTone>> = {
  ok: "ok",
  blocked: "warning",
  failed: "danger",
};

const DELIVERY_TONE: Readonly<Record<NotifyDeliveryState, SemanticTone>> = {
  succeeded: "ok",
  failed: "danger",
  unavailable: "neutral",
  missing: "neutral",
};

const HC_STATUS_TONE: Readonly<Record<HcTerminalStatus, SemanticTone>> = {
  idle: "neutral",
  working: "info",
  blocked: "warning",
  done: "ok",
  error: "danger",
  unknown: "neutral",
};

const REVIEW_TONE: Readonly<Record<SlackReviewState, SemanticTone>> = {
  waiting: "neutral",
  acknowledged: "info",
  result: "ok",
  rejected: "warning",
  head_mismatch: "warning",
  request_invalid: "danger",
};

const reviewReasonTone = (reason: SlackReviewReason): SemanticTone =>
  reason === "slack_pending" ? "neutral" : reason === "slack_rate_limited" ? "warning" : "danger";

function ReviewThreadRow(props: { readonly thread: SlackReviewThreadV1 }) {
  const expanded = signal(false);
  const now = () => Date.now();
  const count = () => props.thread.finding_count;

  return (
    <View class="px-3 py-2.5 gap-2 border-b border-hairline">
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row flex-wrap items-center gap-2.5 flex-1 min-w-0">
          <RhStatusDot tone={REVIEW_TONE[props.thread.state]} />
          <Text class="text-[13px] font-medium text-strong">
            {t(`bots.reviews.state.${props.thread.state}`)}
          </Text>
          <If when={count() !== null}>
            <Text class="text-[12px] text-muted-foreground">
              {`· ${t(count() === 1 ? "bots.reviews.findingsOne" : "bots.reviews.findings", {
                count: count()!,
              })}`}
            </Text>
          </If>
          <If
            when={props.thread.repo !== null && props.thread.pr !== null}
            else={<Text class="text-[12px] text-muted-foreground">{t("bots.reviews.noPr")}</Text>}
          >
            <ExternalLink
              href={`https://github.com/${props.thread.repo!}/pull/${props.thread.pr!}`}
              label={`${props.thread.repo!}#${props.thread.pr!}`}
            />
          </If>
          <If when={props.thread.head}>
            {(head) => (
              <Text class="text-[12px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                {head().slice(0, 7)}
              </Text>
            )}
          </If>
          <Text class="text-[12px] text-muted-foreground">
            {t("bots.ago", { age: ageWords(props.thread.requested_at, now()) })}
          </Text>
        </View>
        <RhButton
          size="sm"
          variant="ghost"
          label={expanded() ? "▾ Hide text" : "▸ Show text"}
          onPress={() => expanded.set(!expanded())}
        />
      </View>

      <If when={expanded()}>
        <View class="pl-4">
          <If when={props.thread.text.state === "none"}>
            <Text class="text-[12px] text-muted-foreground">{t("bots.reviews.text.none")}</Text>
          </If>
          <If when={props.thread.text.state === "text_withheld"}>
            <Text class="text-[12px] text-warning-text">{t("bots.reviews.text.withheld")}</Text>
          </If>
          <If when={props.thread.text.state === "shown"}>
            <View class="rounded-md bg-recessed p-3 gap-1">
              <Text class="text-[12px] text-foreground" style={{ fontFamily: FONT_MONO }}>
                {props.thread.text.state === "shown" ? props.thread.text.value : ""}
              </Text>
              <If
                when={
                  props.thread.text.state === "shown" && props.thread.text.truncated
                }
              >
                <Text class="text-[11px] text-muted-foreground">
                  {t("bots.reviews.text.truncated")}
                </Text>
              </If>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

function McpOkView(props: { readonly mcp: Extract<BotAccessSnapshotV1["mcp"], { state: "ok" }> }) {
  return (
    <View class="gap-2">
      <View class="flex-row items-center gap-2">
        <RhStatusDot tone={props.mcp.doctor.status === "not_adopted" ? "warning" : "ok"} />
        <Text class="text-[13px] font-medium text-strong">
          {t(props.mcp.doctor.status === "not_adopted" ? "bots.mcp.notAdopted" : "bots.mcp.ready")}
        </Text>
        <If when={props.mcp.doctor.package_version}>
          {(ver) => (
            <Text class="text-[12px] text-muted-foreground">{`· repo-harness ${ver()}`}</Text>
          )}
        </If>
      </View>
      <If when={props.mcp.doctor.legacy_full_disk_read}>
        <Text class="text-[12px] text-warning-text">{t("bots.mcp.warn.legacyFullDisk")}</Text>
      </If>
      <If when={props.mcp.doctor.unsafe_allowed_root_count > 0}>
        <Text class="text-[12px] text-warning-text">
          {t("bots.mcp.warn.unsafeRoots", { count: props.mcp.doctor.unsafe_allowed_root_count })}
        </Text>
      </If>
      <If when={!props.mcp.doctor.config_version_ok}>
        <Text class="text-[12px] text-warning-text">{t("bots.mcp.warn.configVersion")}</Text>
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
      <RhStatusDot tone={AUDIT_TONE[props.entry.entry.status]} />
      <Text class="text-[12px] text-muted-foreground">{t("bots.mcp.lastCall")}</Text>
      <Text class="text-[12px] text-foreground" style={{ fontFamily: FONT_MONO }}>
        {props.entry.entry.tool}
      </Text>
      <Text class="text-[12px] text-muted-foreground">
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
              <RhStatusDot tone="warning" />
              <Text class="text-[13px] font-medium text-strong">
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
          <RhStatusDot tone="ok" />
          <Text class="text-[13px] text-foreground">
            {t("bots.hc.aligned", {
              version: ver().actual.version,
              min: ver().expected.min_version,
            })}
          </Text>
        </View>
      </If>

      <Text class="text-[12px] text-muted-foreground">{t("bots.hc.herdrApp")}</Text>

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
              <RhStatusDot tone="danger" />
              <Text class="text-[13px] text-foreground">
                {t("bots.hc.reason.hc_terminals_failed")}
              </Text>
            </View>
          </If>
        }
      >
        <View class="gap-1.5">
          <Text class="text-[12px] font-medium text-muted-foreground">
            {`${t("bots.hc.terminals")} (${
              props.hc.terminals.state === "ok" ? props.hc.terminals.value.length : 0
            })`}
          </Text>
          <If
            when={props.hc.terminals.state === "ok" && props.hc.terminals.value.length > 0}
            else={
              <Text class="text-[13px] text-muted-foreground">{t("bots.hc.terminalsEmpty")}</Text>
            }
          >
            <View class="rounded-md border border-hairline">
              <Each
                of={props.hc.terminals.state === "ok" ? props.hc.terminals.value : []}
                key={(term) => term.address}
              >
                {(term) => (
                  <View class="px-3 py-2 flex-row flex-wrap items-center gap-3 border-b border-hairline">
                    <View class="flex-row items-center gap-1.5 w-28 shrink-0">
                      <RhStatusDot tone={HC_STATUS_TONE[term().status]} />
                      <Text class="text-[13px] text-foreground">
                        {t(`bots.hc.status.${term().status}`)}
                      </Text>
                    </View>
                    <Text class="text-[12px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                      {term().address}
                    </Text>
                    <If when={term().name}>
                      {(name) => (
                        <Text class="text-[12px] text-foreground" style={{ fontFamily: FONT_MONO }}>
                          {name()}
                        </Text>
                      )}
                    </If>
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
    <Scroll testID="bots-page" class="flex-1 bg-background" contentClass="p-6 gap-5 max-w-6xl">
      <View class="border-b border-hairline pb-4">
        <Text class="text-[20px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {t("nav.bots")}
        </Text>
      </View>

      <If when={pendingAccess()}>
        <RhSpinner label={t("bots.pending.title")} />
      </If>

      <If when={failedAccessReason()}>
        {(reason) => (
          <RhEmptyState
            icon="bots"
            title={t("bots.failed.title")}
            body={t(`bots.reason.${reason()}`)}
          />
        )}
      </If>

      <If when={readyAccess()}>
        {(snap) => (
          <View class="gap-4">
            <If when={accessState().kind === "ready" && (accessState() as { refreshFailed: boolean }).refreshFailed}>
              <RhErrorBanner
                tone="warning"
                title={t("bots.refreshFailed.title")}
                detail={t("bots.refreshFailed.body", {
                  age: ageWords(snap().observed_at, now()),
                })}
              />
            </If>

            <RhCard class="gap-3">
              <RhSectionHeader title={t("bots.mcp.title")} />
              <If
                when={snap().mcp.state === "ok"}
                else={
                  <View class="gap-2">
                    <View class="flex-row items-center gap-2">
                      <RhStatusDot tone="danger" />
                      <Text class="text-[13px] text-foreground">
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

              <RhSectionHeader
                title={t("bots.mcp.repositories")}
                right={
                  <If when={snap().registry.state === "ok"}>
                    <RhBadge
                      tone="neutral"
                      mono
                      label={String(
                        snap().registry.state === "ok"
                          ? (snap().registry as Extract<BotAccessSnapshotV1["registry"], { state: "ok" }>).repos.length
                          : 0,
                      )}
                    />
                  </If>
                }
              />

              <If
                when={snap().registry.state === "ok"}
                else={
                  <View class="flex-row items-center gap-2">
                    <RhStatusDot tone="danger" />
                    <Text class="text-[13px] text-foreground">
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
                  else={<Text class="text-[13px] text-muted-foreground">{t("bots.mcp.repositoriesEmpty")}</Text>}
                >
                  <View class="rounded-md border border-hairline">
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
                          <View class="px-3 py-2.5 flex-row flex-wrap items-center justify-between gap-2 border-b border-hairline">
                            <View class="flex-row items-center gap-2">
                              <Text class="text-[13px] font-medium text-strong">
                                {repo().label ?? repo().repo_id}
                              </Text>
                              <RhBadge tone="neutral" label={t(`bots.mcp.mode.${repo().access_mode}`)} />
                            </View>
                            <If when={audit().state === "missing"}>
                              <Text class="text-[12px] text-muted-foreground">{t("bots.mcp.noCall")}</Text>
                            </If>
                            <If when={audit().state === "unavailable"}>
                              <Text class="text-[12px] text-warning-text">{t("bots.mcp.auditUnreadable")}</Text>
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
                        );
                      }}
                    </Each>
                  </View>
                </If>
                <CommandLine command={MCP_ACCESS_COMMAND} />
              </If>
            </RhCard>

            <RhCard class="gap-3">
              <RhSectionHeader title={t("bots.notify.title")} />
              <If
                when={snap().notify.state === "ok"}
                else={
                  <View class="gap-2">
                    <View class="flex-row items-center gap-2">
                      <RhStatusDot
                        tone={
                          snap().notify.state === "unavailable" &&
                          (snap().notify as Extract<BotAccessSnapshotV1["notify"], { state: "unavailable" }>).reason === "relay_stopped"
                            ? "warning"
                            : "danger"
                        }
                      />
                      <Text class="text-[13px] text-foreground">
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
                    <RhStatusDot tone="ok" />
                    <Text class="text-[13px] text-foreground">{t("bots.notify.relay")}</Text>
                  </View>
                  <View class="rounded-md border border-hairline">
                    {NOTIFY_CHANNELS.map((ch) => {
                      const n = () =>
                        snap().notify as Extract<BotAccessSnapshotV1["notify"], { state: "ok" }>;
                      const configured = () => n().channels[ch] === "configured";
                      const delivery = () => n().deliveries[ch];
                      return (
                        <View class="px-3 py-2 flex-row flex-wrap items-center gap-3 border-b border-hairline">
                          <Text class="text-[13px] font-medium text-strong w-28">
                            {t(`bots.notify.channel.${ch}`)}
                          </Text>
                          <Text class="text-[12px] text-muted-foreground w-28">
                            {t(configured() ? "bots.notify.configured" : "bots.notify.notConfigured")}
                          </Text>
                          <If when={configured() || delivery().result !== "missing"}>
                            <View class="flex-row items-center gap-1.5">
                              <RhStatusDot tone={DELIVERY_TONE[delivery().result]} />
                              <Text class="text-[12px] text-foreground">
                                {`${t(`notify.delivery.${delivery().result}`)}${
                                  delivery().at
                                    ? ` · ${t("bots.ago", { age: ageWords(delivery().at!, now()) })}`
                                    : ""
                                }`}
                              </Text>
                            </View>
                          </If>
                        </View>
                      );
                    })}
                  </View>
                </View>
              </If>
            </RhCard>

            <RhCard class="gap-3">
              <RhSectionHeader title={t("bots.hc.title")} />
              <If
                when={snap().hc.state === "ok"}
                else={
                  <View class="flex-row items-center gap-2">
                    <RhStatusDot
                      tone={
                        snap().hc.state === "unavailable" &&
                        (snap().hc as Extract<BotAccessSnapshotV1["hc"], { state: "unavailable" }>).reason === "hc_missing"
                          ? "danger"
                          : "warning"
                      }
                    />
                    <Text class="text-[13px] text-foreground">
                      {snap().hc.state === "unavailable"
                        ? t(`bots.hc.reason.${(snap().hc as Extract<BotAccessSnapshotV1["hc"], { state: "unavailable" }>).reason}`)
                        : ""}
                    </Text>
                  </View>
                }
              >
                <HcOkView hc={snap().hc as Extract<BotAccessSnapshotV1["hc"], { state: "ok" }>} />
              </If>
            </RhCard>
          </View>
        )}
      </If>

      <RhCard class="gap-3">
        <RhSectionHeader
          title={t("bots.reviews.title")}
          right={
            <If when={readyReviews()}>
              {(rv) => <RhBadge tone="neutral" mono label={String(rv().threads.length)} />}
            </If>
          }
        />
        <If
          when={readyReviews()}
          else={
            <If
              when={reviewsState().kind === "loading"}
              else={
                <Text class="text-[13px] text-danger-text">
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
              <RhSpinner label={t("bots.reviews.loading")} />
            </If>
          }
        >
          {(rv) => (
            <View class="gap-2.5">
              <If when={rv().reason}>
                {(reason) => (
                  <View class="flex-row items-center gap-2">
                    <RhStatusDot tone={reviewReasonTone(reason())} />
                    <Text class="text-[13px] text-foreground">
                      {t(`bots.reviews.reason.${reason()}`)}
                    </Text>
                  </View>
                )}
              </If>
              <If when={rv().stale && rv().collected_at !== null}>
                <Text class="text-[12px] text-warning-text">
                  {t("bots.reviews.stale", { age: ageWords(rv().collected_at!, now()) })}
                </Text>
              </If>
              <If
                when={(rv().reason === null || rv().stale) && rv().threads.length > 0}
                else={<Text class="text-[13px] text-muted-foreground">{t("bots.reviews.empty")}</Text>}
              >
                <View class="rounded-md border border-hairline">
                  <Each of={rv().threads} key={(th) => th.thread_ts}>
                    {(thread) => <ReviewThreadRow thread={thread()} />}
                  </Each>
                </View>
              </If>
            </View>
          )}
        </If>
      </RhCard>
    </Scroll>
  );
}
