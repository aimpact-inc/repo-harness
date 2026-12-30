import { computed, Text, View } from "nsh";
import { ageWords } from "../../api/reads";
import { hcRepairCommands } from "../../api/hc-repair";
import { NOTIFY_CHANNELS, NOTIFY_INSTALL_COMMAND, NOTIFY_START_COMMAND } from "@rh/core/decision/notify-relay-record";
import type { BotAccessSnapshotV1, HcTerminalStatus } from "@rh/core/operator/bot-access";
import type { NotifyDeliveryState } from "@rh/core/operator/notify-status";
import { t } from "../../i18n";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Card,
  CardHeader,
  CardTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Separator,
  Spinner,
} from "../../ui";
import { CommandLine } from "../../components/CommandLine";
import { StatusMark, type StatusTone } from "../../components/StatusMark";
import type { BotAccessReason, BotAccessState } from "./bots-api";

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

type Notify = BotAccessSnapshotV1["notify"];
type Hc = BotAccessSnapshotV1["hc"];
type Ok<T> = Extract<T, { readonly state: "ok" }>;
type Unavailable<T> = Extract<T, { readonly state: "unavailable" }>;

const okOf = <T extends { readonly state: string }>(part: T) => (part.state === "ok" ? (part as Ok<T>) : null);
const failureOf = <T extends { readonly state: string }>(part: T) =>
  part.state === "unavailable" ? (part as Unavailable<T>) : null;

function StatusLine(props: { readonly tone: StatusTone; readonly children: string }) {
  return (
    <View class="flex-row items-center gap-2">
      <StatusMark tone={props.tone} />
      <Text class="flex-1 min-w-0 text-sm text-foreground">{props.children}</Text>
    </View>
  );
}

/** The wait, failure and failed refresh of the Bot access read. */
function BotAccessNotice(props: { readonly access: BotAccessState }) {
  const pending = () =>
    props.access.kind === "loading" ||
    (props.access.kind === "unavailable" && props.access.reason === "bot_access_pending");
  const failure = computed<Exclude<BotAccessReason, "bot_access_pending"> | null>(() =>
    props.access.kind === "unavailable" && props.access.reason !== "bot_access_pending" ? props.access.reason : null,
  );
  const stale = computed(() =>
    props.access.kind === "ready" && props.access.refreshFailed ? props.access.snapshot : null,
  );
  return (
    <>
      <If when={pending()}>
        <Spinner label={t("bots.pending.title")} />
      </If>
      <If when={failure()}>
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
      <If when={stale()}>
        {(snapshot) => (
          <Alert variant="warning">
            <AlertTitle>{t("bots.refreshFailed.title")}</AlertTitle>
            <AlertDescription>
              {t("bots.refreshFailed.body", { age: ageWords(snapshot().observed_at, Date.now()) })}
            </AlertDescription>
          </Alert>
        )}
      </If>
    </>
  );
}

/** Every other reason is a failure. */
const NOTIFY_FAILURE_TONE: Partial<Readonly<Record<Unavailable<Notify>["reason"], StatusTone>>> = {
  notify_status_pending: "muted",
  relay_stopped: "warning",
};

const NOTIFY_REPAIR: Partial<Readonly<Record<Unavailable<Notify>["reason"], string>>> = {
  relay_stopped: NOTIFY_START_COMMAND,
  notify_session_missing: NOTIFY_INSTALL_COMMAND,
  notify_session_invalid: NOTIFY_INSTALL_COMMAND,
};

/** The notify relay and the newest delivery of each channel. */
function NotifySection(props: { readonly snapshot: BotAccessSnapshotV1 }) {
  return (
    <Card testID="notify-section" size="sm" class="gap-3">
      <CardHeader>
        <CardTitle>{t("bots.notify.title")}</CardTitle>
      </CardHeader>
      <If when={failureOf(props.snapshot.notify)}>
        {(failure) => (
          <View class="gap-2">
            <StatusLine tone={NOTIFY_FAILURE_TONE[failure().reason] ?? "destructive"}>
              {t(`bots.notify.reason.${failure().reason}`)}
            </StatusLine>
            <If when={NOTIFY_REPAIR[failure().reason]}>
              {(command) => <CommandLine command={command()} />}
            </If>
          </View>
        )}
      </If>
      <If when={okOf(props.snapshot.notify)}>
        {(notify) => (
          <View class="gap-2">
            <StatusLine tone="success">{t("bots.notify.relay")}</StatusLine>
            <View>
              <Each of={NOTIFY_CHANNELS} key={(channel) => channel}>
                {(channel) => {
                  const configured = () => notify().channels[channel()] === "configured";
                  const delivery = () => notify().deliveries[channel()];
                  return (
                    <View>
                      <Separator />
                      <View class="px-3 py-2 flex-row flex-wrap items-center gap-3">
                        <Text class="text-sm font-medium text-strong w-28">
                          {t(`bots.notify.channel.${channel()}`)}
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
                                  ? ` · ${t("bots.ago", { age: ageWords(delivery().at!, Date.now()) })}`
                                  : ""
                              }`}
                            </Text>
                          </View>
                        </If>
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>
        )}
      </If>
    </Card>
  );
}

function HcTerminals(props: { readonly terminals: Ok<Hc>["terminals"] }) {
  return (
    <View class="gap-1.5">
      <If when={props.terminals.state === "unavailable" && props.terminals.reason === "hc_terminals_failed"}>
        <StatusLine tone="destructive">{t("bots.hc.reason.hc_terminals_failed")}</StatusLine>
      </If>
      <If when={okOf(props.terminals)}>
        {(terminals) => (
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-muted-foreground">
              {`${t("bots.hc.terminals")} (${terminals().value.length})`}
            </Text>
            <If
              when={terminals().value.length > 0}
              else={<Text class="text-sm text-muted-foreground">{t("bots.hc.terminalsEmpty")}</Text>}
            >
              <View>
                <Each of={terminals().value} key={(terminal) => terminal.address}>
                  {(terminal) => (
                    <View>
                      <Separator />
                      <View class="px-3 py-2 flex-row flex-wrap items-center gap-3">
                        <View class="flex-row items-center gap-1.5 w-28 shrink-0">
                          <StatusMark tone={HC_STATUS_TONE[terminal().status]} />
                          <Text class="text-sm text-foreground">{t(`bots.hc.status.${terminal().status}`)}</Text>
                        </View>
                        <Text class="font-mono text-xs text-muted-foreground">{terminal().address}</Text>
                        <If when={terminal().name}>
                          {(name) => <Text class="font-mono text-sm text-foreground">{name()}</Text>}
                        </If>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
        )}
      </If>
    </View>
  );
}

/** The hc version against the one that repo-harness needs, and its task terminals. */
function HcSection(props: { readonly snapshot: BotAccessSnapshotV1 }) {
  return (
    <Card testID="hc-section" size="sm" class="gap-3">
      <CardHeader>
        <CardTitle>{t("bots.hc.title")}</CardTitle>
      </CardHeader>
      <If when={failureOf(props.snapshot.hc)}>
        {(failure) => (
          <StatusLine tone={failure().reason === "hc_missing" ? "destructive" : "warning"}>
            {t(`bots.hc.reason.${failure().reason}`)}
          </StatusLine>
        )}
      </If>
      <If when={okOf(props.snapshot.hc)}>
        {(hc) => {
          const version = () => hc().version.value;
          const words = () => ({ version: version().actual.version, min: version().expected.min_version });
          return (
            <View class="gap-2.5">
              <If
                when={version().state === "aligned"}
                else={
                  <View class="gap-2">
                    <StatusLine tone="warning">{t("bots.hc.mismatch", words())}</StatusLine>
                    <Each of={hcRepairCommands(version().expected.min_version)} key={(command) => command}>
                      {(command) => <CommandLine command={command()} />}
                    </Each>
                  </View>
                }
              >
                <StatusLine tone="success">{t("bots.hc.aligned", words())}</StatusLine>
              </If>
              <HcTerminals terminals={hc().terminals} />
            </View>
          );
        }}
      </If>
    </Card>
  );
}

/** Notifications and the hc task terminals that receive them. */
export function BotAccessSection(props: { readonly access: BotAccessState }) {
  const snapshot = computed(() => (props.access.kind === "ready" ? props.access.snapshot : null));
  return (
    <View testID="bot-access-section" class="gap-4">
      <BotAccessNotice access={props.access} />
      <If when={snapshot()}>
        {(shown) => (
          <View class="gap-4">
            <NotifySection snapshot={shown()} />
            <HcSection snapshot={shown()} />
          </View>
        )}
      </If>
    </View>
  );
}
