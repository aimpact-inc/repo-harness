import { computed, signal, Text, View } from "nsh";
import { ageWords } from "../../api/reads";
import { hcRepairCommands } from "../../api/hc-repair";
import { NOTIFY_CHANNELS, NOTIFY_INSTALL_COMMAND, NOTIFY_START_COMMAND } from "@rh/core/decision/notify-relay-record";
import type {
  BotAccessSnapshotV1,
  HcTerminalStatus,
  McpAuditProjection,
  McpDoctorProjection,
  RegistryRepoProjection,
} from "@rh/core/operator/bot-access";
import type { NotifyDeliveryState } from "@rh/core/operator/notify-status";
import { t } from "../../i18n";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleTrigger,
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
import {
  botLabel,
  MCP_ACCESS_COMMAND,
  MCP_DOCTOR_COMMAND,
  MCP_SERVE_COMMAND,
  type BotAccessReason,
  type BotAccessState,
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

type Registry = BotAccessSnapshotV1["registry"];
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

function mcpProblems(doctor: McpDoctorProjection): readonly string[] {
  return [
    ...(doctor.legacy_full_disk_read ? [t("bots.mcp.warn.legacyFullDisk")] : []),
    ...(doctor.unsafe_allowed_root_count > 0
      ? [t("bots.mcp.warn.unsafeRoots", { count: doctor.unsafe_allowed_root_count })]
      : []),
    ...(doctor.config_version_ok ? [] : [t("bots.mcp.warn.configVersion")]),
  ];
}

function LastCall(props: { readonly snapshot: BotAccessSnapshotV1; readonly entry: McpAuditProjection }) {
  const bot = () => {
    const label = botLabel(props.snapshot, props.entry.bot);
    return label.kind === "registered"
      ? label.name
      : t(label.kind === "unregistered" ? "bots.bot.unregistered" : "bots.bot.unknown");
  };
  return (
    <View class="flex-row flex-wrap items-center gap-1.5">
      <StatusMark tone={AUDIT_TONE[props.entry.status]} />
      <Text class="font-mono text-sm text-foreground">{props.entry.tool}</Text>
      <Text class="text-xs text-muted-foreground">
        {`· ${t(`bots.mcp.call.${props.entry.status}`)} · ${t("bots.ago", {
          age: ageWords(props.entry.at, Date.now()),
        })} · ${bot()}`}
      </Text>
    </View>
  );
}

const repoName = (repo: RegistryRepoProjection) => repo.label ?? repo.repo_id;
/** A read-only repository without a call is the default state; only its name matters. */
const isDefaultRepo = (repo: RegistryRepoProjection) =>
  repo.access_mode === "read_only" && repo.last_audit.state === "missing";
/** The path is gone, so the stale registration row owns it. */
const isGone = (repo: RegistryRepoProjection) =>
  repo.last_audit.state === "unavailable" && repo.last_audit.reason === "repository_missing";

function RepositoryAccess(props: { readonly snapshot: BotAccessSnapshotV1; readonly registry: Ok<Registry> }) {
  const open = signal(false);
  const live = () => props.registry.repos.filter((repo) => !isGone(repo));
  const shown = () => live().filter((repo) => !isDefaultRepo(repo));
  const quiet = () => live().filter(isDefaultRepo);
  return (
    <View class="gap-3">
      <If when={live().length === 0}>
        <Text class="text-sm text-muted-foreground">{t("bots.mcp.repositoriesEmpty")}</Text>
      </If>
      <View>
        <Each of={shown()} key={(repo) => repo.repo_id}>
          {(repo) => (
            <View>
              <Separator />
              <View class="px-3 py-2.5 flex-row flex-wrap items-center justify-between gap-2">
                <View class="flex-row items-center gap-2">
                  <Text class="text-sm font-medium text-strong">{repoName(repo())}</Text>
                  <Badge variant={repo().access_mode === "read_write" ? "warning" : "secondary"}>
                    {t(`bots.mcp.mode.${repo().access_mode}`)}
                  </Badge>
                </View>
                <If when={repo().last_audit.state === "missing"}>
                  <Text class="text-xs text-muted-foreground">{t("bots.mcp.noCall")}</Text>
                </If>
                <If when={repo().last_audit.state === "unavailable"}>
                  <Text class="text-sm text-warning-text">{t("bots.mcp.auditUnreadable")}</Text>
                </If>
                <If when={okOf(repo().last_audit)}>
                  {(audit) => <LastCall snapshot={props.snapshot} entry={audit().entry} />}
                </If>
              </View>
            </View>
          )}
        </Each>
        <If when={quiet().length > 0}>
          <View>
            <Separator />
            <Collapsible
              open={open()}
              class="py-2"
              trigger={
                <CollapsibleTrigger
                  testID="mcp-quiet-repositories"
                  open={open()}
                  onOpenChange={(next) => open.set(next)}
                >
                  {t("bots.mcp.quiet", { count: quiet().length })}
                </CollapsibleTrigger>
              }
            >
              <View class="flex-row flex-wrap gap-1.5 px-3 pt-1 pb-1">
                <Each of={quiet()} key={(repo) => repo.repo_id}>
                  {(repo) => <Badge variant="outline">{repoName(repo())}</Badge>}
                </Each>
              </View>
            </Collapsible>
          </View>
        </If>
      </View>
      <View class="gap-1.5">
        <Text class="text-xs text-muted-foreground">{t("bots.mcp.changeAccess")}</Text>
        <CommandLine command={MCP_ACCESS_COMMAND} />
      </View>
    </View>
  );
}

/** What MCP is for, the command that a client runs, and which repositories a client can read or write. */
function McpSection(props: { readonly snapshot: BotAccessSnapshotV1 | null }) {
  return (
    <View testID="mcp-section" class="gap-4">
      <Card size="sm" class="gap-3">
        <CardHeader class="gap-1.5">
          <CardTitle>{t("bots.mcp.title")}</CardTitle>
          <CardDescription>{t("bots.mcp.lead")}</CardDescription>
        </CardHeader>
        <CommandLine command={MCP_SERVE_COMMAND} />
        <If when={props.snapshot && failureOf(props.snapshot.mcp)}>
          {(failure) => (
            <View class="gap-2">
              <StatusLine tone="destructive">{t(`bots.mcp.reason.${failure().reason}`)}</StatusLine>
              <CommandLine command={MCP_DOCTOR_COMMAND} />
            </View>
          )}
        </If>
        <If when={props.snapshot && okOf(props.snapshot.mcp)}>
          {(mcp) => (
            <Each of={mcpProblems(mcp().doctor)} key={(problem) => problem}>
              {(problem) => <StatusLine tone="warning">{problem()}</StatusLine>}
            </Each>
          )}
        </If>
      </Card>

      <If when={props.snapshot}>
        {(snapshot) => (
          <Card size="sm" class="gap-3">
            <CardHeader>
              <CardTitle>{t("bots.mcp.repositories")}</CardTitle>
            </CardHeader>
            <If when={failureOf(snapshot().registry)}>
              {(failure) => (
                <StatusLine tone="destructive">{t(`bots.mcp.registry.${failure().reason}`)}</StatusLine>
              )}
            </If>
            <If when={okOf(snapshot().registry)}>
              {(registry) => <RepositoryAccess snapshot={snapshot()} registry={registry()} />}
            </If>
          </Card>
        )}
      </If>
    </View>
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

/** What a Bot can reach on this machine: the MCP server, or the notifications and the terminals that get them. */
export function BotAccessSection(props: { readonly access: BotAccessState; readonly area: "mcp" | "notify" }) {
  const snapshot = computed(() => (props.access.kind === "ready" ? props.access.snapshot : null));
  return (
    <View testID="bot-access-section" class="gap-4">
      <BotAccessNotice access={props.access} />
      <If when={props.area === "mcp"}>
        <McpSection snapshot={snapshot()} />
      </If>
      <If when={props.area === "notify" ? snapshot() : null}>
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
