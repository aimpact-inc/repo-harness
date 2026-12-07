import { Clipboard, computed, effect, Scroll, signal, Text, View, type Accessor, type JSX } from "nsh";
import { OperatorHost } from "repo-harness-native";
import type { WorkspaceLocation } from "../../api/location";
import {
  ageWords,
  fetchReportingLanguage,
  REPORTING_PRESETS,
  writeReportingLanguage,
  type ReportingHost,
  type ReportingPreset,
} from "../../api/reads";
import skillManifest from "@rh/assets/skill-commands/manifest.json";
import type { QuotaReport, QuotaAccountReport } from "@rh/core/board/quota";
import {
  isSurfaceOwner,
  SKILL_TIERS,
  skillTierForOwner,
  type SkillTier,
} from "@rh/core/skill-surface/plugin-manifest";
import {
  SETUP_HOSTS,
  type SetupCheck,
  type SetupCheckStatus,
  type SetupFleetRole,
  type SetupHookMismatch,
  type SetupHost,
  type SetupHostFacts,
  type SetupInstallSelection,
  type SetupSkill,
  type SetupSnapshotV2,
} from "@rh/core/setup/types";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import type { SemanticTone } from "../../theme/tokens";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleTrigger,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Separator,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  type IconName,
} from "../../ui";
import { createQuotaController, type QuotaController } from "../board/quota-api";
import {
  createSeatOverridesController,
  createSeatsSettingsForm,
  type SeatOverridesController,
  type SeatsSettingsForm,
} from "../board/seats-api";
import {
  QuotaUnavailable,
  QuotaWindow,
  QUOTA_TONE,
  SeatsSection,
} from "../board/SeatsPage";
import { AgentSettings, HostRuntimeControls } from "../settings/SettingsPage";
import { createAgentsSettingsForm, type AgentsSettingsForm } from "../settings/settings-api";
import { ToolGroup } from "../tools/ToolsPage";
import {
  hostCommand,
  hostSentence,
  orderChecks,
  orderSkills,
  SETUP_CHECK_COMMAND,
  SKILL_UPDATE_COMMAND,
  skillAbnormal,
  skillCell,
  type SkillCell,
} from "./setup-api";

export type SetupPageKind = "agents" | "skills" | "hooks";

const SETUP_PAGE_ICON: Readonly<Record<SetupPageKind, IconName>> = {
  agents: "bot",
  skills: "sparkles",
  hooks: "webhook",
};

const CHECK_TONE: Readonly<Record<SetupCheckStatus, SemanticTone>> = {
  ok: "ok",
  warn: "warning",
  fail: "danger",
  needs_agent: "warning",
  na: "neutral",
};

const SKILL_CELL: Readonly<
  Record<SkillCell, { readonly key: OperatorMessageKey; readonly tone: SemanticTone }>
> = {
  "ok link": { key: "setup.skillState.okLink", tone: "ok" },
  "ok copy": { key: "setup.skillState.okCopy", tone: "ok" },
  drift: { key: "setup.skillState.drift", tone: "warning" },
  missing: { key: "setup.skillState.missing", tone: "warning" },
  "stale copy": { key: "setup.skillState.staleCopy", tone: "warning" },
  "dangling link": { key: "setup.skillState.danglingLink", tone: "danger" },
  "wrong link": { key: "setup.skillState.wrongLink", tone: "danger" },
  "invalid path type": { key: "setup.skillState.invalidPathType", tone: "danger" },
  "source missing": { key: "setup.skillState.sourceMissing", tone: "danger" },
  "unowned real directory": {
    key: "setup.skillState.unownedRealDirectory",
    tone: "danger",
  },
  not_supported: { key: "setup.skillState.notSupported", tone: "neutral" },
  not_installed: { key: "setup.skillState.notInstalled", tone: "unknown" },
  not_judged: { key: "setup.skillState.notJudged", tone: "unknown" },
};

const SKILL_PROJECTION_CHECK = "doctor.skill-projection";
const CHECK_PREVIEW = 3;
const skillOwners = new Map(skillManifest.packages.map((pkg) => [pkg.name, pkg.owner]));

const hostName = (host: SetupHost) => t(`setup.host.${host}`);

function mismatchText(mismatch: SetupHookMismatch): string {
  const kind =
    mismatch.kind === "field-mismatch"
      ? t("setup.mismatch.field", {
          field: mismatch.field ?? t("setup.mismatch.someField"),
        })
      : t(`setup.mismatch.${mismatch.kind}`);
  return `${mismatch.event} · ${mismatch.route_id ?? t("setup.mismatch.unnamed")} · ${kind}`;
}

function sentenceText(facts: SetupHostFacts): string {
  const sentence = hostSentence(facts);
  switch (sentence.kind) {
    case "package":
      return t(`setup.host.piPackage.${sentence.status}`);
    case "not_reported":
      return t("setup.host.notReported", { host: hostName(facts.host) });
    case "not_detected":
      return t("setup.host.notDetected");
    case "not_inspected":
      return t("setup.host.notInspected");
    case "not_configured":
      return t("setup.host.notConfigured", {
        managed: sentence.managed,
        expected: sentence.expected,
      });
    case "connected": {
      const parts = [
        t("setup.host.connected", {
          managed: sentence.managed,
          expected: sentence.expected,
        }),
      ];
      if (sentence.mismatches > 0) {
        parts.push(
          sentence.mismatches === 1
            ? t("setup.host.mismatchOne")
            : t("setup.host.mismatches", { count: sentence.mismatches }),
        );
      } else if (sentence.projection === null) {
        parts.push(t("setup.host.notCompared"));
      }
      return parts.join(" · ");
    }
  }
}

function hostTone(facts: SetupHostFacts): SemanticTone {
  if (facts.host === "pi") {
    return facts.package_check === null ? "neutral" : CHECK_TONE[facts.package_check];
  }
  return facts.adapter_check === null ? "neutral" : CHECK_TONE[facts.adapter_check];
}

// A status mark is a Lucide icon in the status's text step, so it holds 4.5:1 beside its words.
const TONE_MARK: Readonly<Record<SemanticTone, { readonly icon: IconName; readonly class: string }>> = {
  ok: { icon: "circle-check", class: "text-success-text" },
  warning: { icon: "triangle-alert", class: "text-warning-text" },
  danger: { icon: "circle-x", class: "text-danger-text" },
  neutral: { icon: "minus", class: "text-muted-foreground" },
  unknown: { icon: "circle-alert", class: "text-muted-foreground" },
  info: { icon: "info", class: "text-info-text" },
  codex: { icon: "info", class: "text-info-text" },
  accent: { icon: "info", class: "text-brand-text" },
  claude: { icon: "info", class: "text-brand-text" },
};

function StatusMark(props: { readonly tone: SemanticTone }) {
  return <Icon name={TONE_MARK[props.tone].icon} class={`size-3.5 ${TONE_MARK[props.tone].class}`} />;
}

/** A list row under a hairline rule. */
function Row(props: { readonly class?: string; readonly children?: JSX.Element }) {
  return (
    <View>
      <Separator />
      <View class={props.class}>{props.children}</View>
    </View>
  );
}

function SectionHeading(props: {
  readonly title: string;
  readonly subtitle?: string;
  readonly right?: JSX.Element;
}) {
  return (
    <CardHeader class="flex-row items-center justify-between gap-3">
      <View class="flex-1 min-w-0 gap-1.5">
        <CardTitle>{props.title}</CardTitle>
        <If when={props.subtitle}>{(sub) => <CardDescription>{sub()}</CardDescription>}</If>
      </View>
      {props.right}
    </CardHeader>
  );
}

/** A shell command on one `muted` line, `$`-prompted in the mono face, with its copy button. */
function CommandLine(props: { readonly command: string }) {
  const status = signal<"idle" | "copied" | "failed">("idle");
  const settle = (next: "copied" | "failed") => {
    status.set(next);
    setTimeout(() => status.set("idle"), 1800);
  };
  const copy = () => {
    void Clipboard.writeText(props.command).then(
      (res) => settle(res === "failed" ? "failed" : "copied"),
      () => settle("failed"),
    );
  };
  return (
    <Card variant="muted" size="xs" class="flex-row items-center justify-between gap-2 py-1 pl-3 pr-1">
      <Text class="font-mono text-xs text-muted-foreground">$</Text>
      <Text class="min-w-0 flex-1 font-mono text-xs text-foreground">{props.command}</Text>
      <Button variant="ghost" size="sm" onPress={copy}>
        <Icon name={status() === "copied" ? "check" : "copy"} />
        {status() === "copied"
          ? t("copy.copied")
          : status() === "failed"
            ? t("copy.failed")
            : t("copy.idle")}
      </Button>
    </Card>
  );
}

function CheckRow(props: { readonly check: SetupCheck }) {
  const open = signal(false);
  return (
    <Row class="px-3 py-2">
      <Collapsible
        open={open()}
        class="gap-1.5"
        trigger={
          <View class="gap-1.5">
            <View class="flex-row flex-wrap items-center justify-between gap-2">
              <View class="flex-row items-center gap-2 flex-1 min-w-0">
                <StatusMark tone={CHECK_TONE[props.check.status]} />
                <Text class="text-sm font-medium text-strong">{props.check.title}</Text>
                <Text class="text-xs text-muted-foreground">
                  {t(`setup.check.status.${props.check.status}`)}
                </Text>
              </View>
              <CollapsibleTrigger open={open()} onOpenChange={(next) => open.set(next)}>
                {t("setup.check.details")}
              </CollapsibleTrigger>
            </View>
            <If
              when={props.check.command}
              else={
                <Text class="text-xs text-muted-foreground pl-6">{t("setup.check.noCommand")}</Text>
              }
            >
              {(cmd) => (
                <View class="pl-6">
                  <CommandLine command={cmd()} />
                </View>
              )}
            </If>
          </View>
        }
      >
        <View class="pl-6">
          <Card variant="muted" size="xs">
            <Text class="font-mono text-sm text-foreground">{props.check.detail}</Text>
          </Card>
        </View>
      </Collapsible>
    </Row>
  );
}

function SetupFrame(props: {
  readonly page: SetupPageKind;
  readonly snapshot: SetupSnapshotV2 | null;
  readonly loading: boolean;
  readonly failedReason: string | null;
  readonly refreshFailed: boolean;
  readonly children: (snapshot: Accessor<SetupSnapshotV2 | null>) => JSX.Element;
}) {
  const now = () => Date.now();
  const readySnapshot = computed(() =>
    props.snapshot && props.snapshot.status !== "unavailable" ? props.snapshot : null,
  );
  const age = computed(() => {
    const s = readySnapshot();
    return s?.collected_at ? ageWords(s.collected_at, now()) : null;
  });

  return (
    <Scroll
      testID={`setup-page-${props.page}`}
      class="flex-1"
      contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl"
    >
      <View class="gap-4">
        <Text class="text-xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
          {t(`nav.${props.page}`)}
        </Text>
        <Separator />
      </View>

      <If when={props.loading && readySnapshot() === null}>
        <Spinner label={t("setup.pending.title")} />
      </If>

      <If when={!props.loading && props.failedReason && readySnapshot() === null}>
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Icon name={SETUP_PAGE_ICON[props.page]} class="size-5 text-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle>{t("setup.failed.title")}</EmptyTitle>
            <EmptyDescription>
              {t("setup.failed.body", {
                reason: t(`setup.reason.${props.failedReason!}` as OperatorMessageKey),
              })}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <View class="w-full">
              <CommandLine command={SETUP_CHECK_COMMAND} />
            </View>
          </EmptyContent>
        </Empty>
      </If>

      <If when={readySnapshot()?.status === "stale" && readySnapshot()?.reason}>
        <Alert variant="warning">
          <AlertTitle>
            {age() ? t("setup.stale.title", { age: age()! }) : t("setup.stale.titleUnknown")}
          </AlertTitle>
          <AlertDescription>
            {t("setup.stale.body", {
              reason: t(`setup.reason.${readySnapshot()!.reason!}` as OperatorMessageKey),
            })}
          </AlertDescription>
        </Alert>
      </If>

      <If when={readySnapshot()?.status !== "stale" && props.refreshFailed}>
        <Alert variant="warning">
          <AlertTitle>{t("setup.refreshFailed.title")}</AlertTitle>
          <AlertDescription>
            {age()
              ? t("setup.refreshFailed.body", { age: age()! })
              : t("setup.refreshFailed.bodyUnknown")}
          </AlertDescription>
        </Alert>
      </If>

      {props.children(readySnapshot)}
    </Scroll>
  );
}

function ReportingLanguageCard(props: {
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly initialHosts?: readonly ReportingHost[];
}) {
  const hosts = signal<readonly ReportingHost[] | null>(props.initialHosts ?? null);
  const saveState = signal<"idle" | "saving" | "saved" | "error">("idle");
  const errorText = signal<string | null>(null);

  effect(() => {
    const o = props.origin;
    const _tick = props.refreshTick;
    if (!o || props.initialHosts) return;
    const ctrl = new AbortController();
    void fetchReportingLanguage(o, ctrl.signal)
      .then((list) => {
        if (!ctrl.signal.aborted) {
          hosts.set(list);
          errorText.set(null);
        }
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) {
          errorText.set(err instanceof Error ? err.message : String(err));
        }
      });
    return () => ctrl.abort();
  });

  const sharedPreset = computed<ReportingPreset | "custom" | null | undefined>(() => {
    const list = hosts();
    if (!list || list.length === 0) return undefined;
    const first = list[0]!.preset;
    return list.every((h) => h.preset === first) ? first : "custom";
  });

  const savePreset = async (preset: ReportingPreset) => {
    if (!props.origin || saveState() === "saving") return;
    saveState.set("saving");
    errorText.set(null);
    const res = await writeReportingLanguage(preset, OperatorHost.randomUuid());
    if (!res.ok) {
      saveState.set("error");
      errorText.set(`${res.code}: ${res.message}`);
      return;
    }
    saveState.set("saved");
    if (!props.initialHosts) {
      try {
        hosts.set(await fetchReportingLanguage(props.origin));
      } catch {
        // Keep saved status.
      }
    }
  };

  return (
    <Card size="sm">
      <SectionHeading
        title={t("language.report.title")}
        right={<Badge variant="secondary">{sharedPreset() ?? t("language.option.unknown")}</Badge>}
      />
      <Tabs
        value={
          sharedPreset() === "follow" || sharedPreset() === "zh-CN" || sharedPreset() === "en"
            ? (sharedPreset() as ReportingPreset)
            : "follow"
        }
        onValueChange={(value) => {
          const preset = REPORTING_PRESETS.find((p) => p === value);
          if (preset) void savePreset(preset);
        }}
      >
        <TabsList accessibilityLabel={t("language.report.title")}>
          <Each of={REPORTING_PRESETS} key={(p) => p}>
            {(p) => <TabsTrigger value={p()}>{t(`language.option.${p()}`)}</TabsTrigger>}
          </Each>
        </TabsList>
      </Tabs>
      <If when={saveState() === "saved"}>
        <Text class="text-sm font-medium text-success-text">{t("language.saved")}</Text>
      </If>
      <If when={errorText()}>
        {(err) => (
          <Alert variant="destructive">
            <AlertTitle>{t("settings.refused.title")}</AlertTitle>
            <AlertDescription>{err()}</AlertDescription>
          </Alert>
        )}
      </If>
      <If when={hosts()}>
        {(list) => (
          <View class="gap-1">
            <Each of={list()} key={(h) => h.host}>
              {(h) => (
                <Text class="font-mono text-xs text-muted-foreground">
                  {`${h().host} · ${t(
                    h().preset === null ? "language.option.unknown" : `language.option.${h().preset!}`,
                  )} · ${h().state}`}
                </Text>
              )}
            </Each>
          </View>
        )}
      </If>
    </Card>
  );
}

function QuotaSectionCard(props: { readonly quota: QuotaController }) {
  const now = () => Date.now();
  const readyReport = computed(() => {
    const v = props.quota.view();
    return v.kind === "ready" ? v.report : null;
  });
  const unavailReason = computed(() => {
    const v = props.quota.view();
    return v.kind === "unavailable" ? v.reason : null;
  });

  return (
    <Card size="sm">
      <SectionHeading
        title={t("setup.quota.title")}
        subtitle={
          readyReport()
            ? t("setup.quota.readAt", { age: ageWords(readyReport()!.read_at, now()) })
            : undefined
        }
        right={
          <Button
            testID="quota-refresh-btn"
            size="sm"
            variant="secondary"
            loading={props.quota.reading()}
            onPress={props.quota.refresh}
          >
            <If when={!props.quota.reading()}>
              <Icon name="refresh-cw" />
            </If>
            {t("setup.quota.refresh")}
          </Button>
        }
      />

      <If when={props.quota.view().kind === "loading"}>
        <Spinner label={t("setup.quota.reading")} />
      </If>

      <If when={unavailReason()}>
        {(r) => <QuotaUnavailable reason={r()} />}
      </If>

      <If when={readyReport()}>
        {(report) => (
          <If
            when={report().accounts.length > 0}
            else={
              <Text class="text-sm text-muted-foreground">{t("setup.quota.empty")}</Text>
            }
          >
            <View>
              <Each of={report().accounts} key={(a) => a.account}>
                {(account) => (
                  <Row class="px-3 py-3 gap-2">
                    <View class="flex-row flex-wrap items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2">
                        <Text class="text-sm font-medium text-strong">
                          {t(`setup.quota.account.${account().account}`)}
                        </Text>
                        <StatusMark tone={QUOTA_TONE[account().state]} />
                        <Text class="text-sm font-medium text-foreground">
                          {t(`setup.quota.state.${account().state}`)}
                        </Text>
                      </View>
                      <If when={account().observed_at !== null}>
                        <Text class="text-xs text-muted-foreground">
                          {t("setup.quota.observed", {
                            age: ageWords(account().observed_at!, now()),
                          })}
                        </Text>
                      </If>
                    </View>
                    <If when={account().reason !== null}>
                      <Text class="text-xs text-muted-foreground">{account().reason!}</Text>
                    </If>
                    <Each of={account().windows} key={(w) => w.window}>
                      {(win) => <QuotaWindow window={win()} />}
                    </Each>
                  </Row>
                )}
              </Each>
            </View>
          </If>
        )}
      </If>
    </Card>
  );
}

export interface AgentsPageProps {
  readonly snapshot: SetupSnapshotV2 | null;
  readonly loading: boolean;
  readonly failedReason: string | null;
  readonly refreshFailed: boolean;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly onOpen: (next: WorkspaceLocation) => void;
  readonly agentsForm?: AgentsSettingsForm;
  readonly seatsForm?: SeatsSettingsForm;
  readonly seatOverrides?: SeatOverridesController;
  readonly quota?: QuotaController;
  readonly initialReportingHosts?: readonly ReportingHost[];
}

export function AgentsPage(props: AgentsPageProps) {
  const expandedChecks = signal(false);
  const dummySharedSaves = signal(0);
  const agentsForm =
    props.agentsForm ??
    createAgentsSettingsForm(
      () => props.origin,
      () => props.refreshTick,
      dummySharedSaves,
      () => true,
    );
  const seatsForm =
    props.seatsForm ??
    createSeatsSettingsForm(
      () => props.origin,
      () => props.refreshTick,
      agentsForm.saves,
      () => true,
    );
  const seatOverrides =
    props.seatOverrides ??
    createSeatOverridesController(
      () => props.origin,
      () => props.refreshTick,
      () => seatsForm.saves() + agentsForm.saves(),
      () => true,
    );
  const quota =
    props.quota ??
    createQuotaController(
      () => props.origin,
      () => (props.origin ? `${props.origin}:${props.refreshTick}` : null),
    );

  return (
    <SetupFrame
      page="agents"
      snapshot={props.snapshot}
      loading={props.loading}
      failedReason={props.failedReason}
      refreshFailed={props.refreshFailed}
    >
      {(snap) => {
        const checks = computed(() => (snap() ? orderChecks(snap()!.checks) : []));
        const shownChecks = computed(() =>
          expandedChecks() ? checks() : checks().slice(0, CHECK_PREVIEW),
        );
        const checkTone = computed<SemanticTone>(() =>
          checks().some((c) => c.status === "fail")
            ? "danger"
            : checks().length > 0
              ? "warning"
              : "ok",
        );

        return (
          <View class="gap-5">
            <If when={snap()}>
              {(s) => (
                <Card size="sm">
                  <View class="flex-row flex-wrap items-center gap-2.5">
                    <StatusMark tone={checkTone()} />
                    <Text class="text-base font-semibold text-strong">
                      {checks().length === 0
                        ? t("setup.agents.clear")
                        : checks().length === 1
                          ? t("setup.agents.attentionOne")
                          : t("setup.agents.attention", { count: checks().length })}
                    </Text>
                    <If when={s().summary}>
                      {(sum) => (
                        <Text class="text-xs text-muted-foreground">
                          {t("setup.agents.summary", {
                            ok: sum().ok,
                            warn: sum().warn,
                            fail: sum().fail,
                            needs_agent: sum().needs_agent,
                            na: sum().na,
                          })}
                        </Text>
                      )}
                    </If>
                  </View>
                  <If when={checks().length > 0}>
                    <View>
                      <Each of={shownChecks()} key={(c) => c.id}>
                        {(check) => <CheckRow check={check()} />}
                      </Each>
                    </View>
                  </If>
                  <If when={checks().length > CHECK_PREVIEW}>
                    <Button
                      size="sm"
                      variant="ghost"
                      class="self-start"
                      onPress={() => expandedChecks.set(!expandedChecks())}
                    >
                      {expandedChecks()
                        ? t("setup.agents.less")
                        : t("setup.agents.more", { count: checks().length - CHECK_PREVIEW })}
                    </Button>
                  </If>
                </Card>
              )}
            </If>

            <Button
              size="sm"
              variant="outline"
              class="self-start"
              onPress={() =>
                props.onOpen({ workspace: "antigravity-acp", module: null, item: null })
              }
            >
              <Icon name="orbit" />
              {t("acp.agents.link")}
            </Button>

            <Card size="sm">
              <SectionHeading title={t("setup.hosts.title")} />
              <If when={snap()}>
                {(s) => (
                  <View>
                    <Each of={s().hosts} key={(h) => h.host}>
                      {(facts) => {
                        const repair = () => hostCommand(s().checks, facts().host);
                        return (
                          <Row class="px-3 py-3 gap-2">
                            <View class="flex-row flex-wrap items-center justify-between gap-2">
                              <View class="flex-row items-center gap-2">
                                <Text class="text-base font-semibold text-strong">
                                  {hostName(facts().host)}
                                </Text>
                                <If when={facts().cli_version}>
                                  {(v) => (
                                    <Text class="font-mono text-xs text-muted-foreground">
                                      {t("setup.host.version", { version: v() })}
                                    </Text>
                                  )}
                                </If>
                              </View>
                              <HostRuntimeControls form={agentsForm} id={facts().host} />
                            </View>
                            <View class="flex-row items-center gap-2">
                              <StatusMark tone={hostTone(facts())} />
                              <Text class="text-sm text-foreground">{sentenceText(facts())}</Text>
                            </View>
                            <If when={repair()?.command}>
                              {(cmd) => <CommandLine command={cmd()} />}
                            </If>
                          </Row>
                        );
                      }}
                    </Each>
                  </View>
                )}
              </If>
              <AgentSettings
                form={agentsForm}
                hostRows={snap() ? snap()!.hosts.map((f) => f.host) : []}
              />
            </Card>

            <ReportingLanguageCard
              origin={props.origin}
              refreshTick={props.refreshTick}
              initialHosts={props.initialReportingHosts}
            />

            <If when={snap()}>
              {(s) => (
                <Card size="sm">
                  <SectionHeading
                    title={t("setup.fleet.title")}
                    right={<Badge variant="secondary">{String(s().fleet.length)}</Badge>}
                  />
                  <If
                    when={s().fleet.length > 0}
                    else={
                      <Text class="text-sm text-muted-foreground">
                        {t("setup.fleet.empty")}
                      </Text>
                    }
                  >
                    <View>
                      <Each of={s().fleet} key={(r) => r.name}>
                        {(role) => (
                          <Row class="px-3 py-2.5 gap-1.5">
                            <View class="flex-row flex-wrap items-center justify-between gap-2">
                              <View class="flex-row items-center gap-2">
                                <Text class="font-mono text-sm font-medium text-strong">
                                  {role().name}
                                </Text>
                                <Text class="text-xs text-muted-foreground">
                                  {`${role().model ?? t("setup.unknown")} · ${
                                    role().effort ?? t("setup.unknown")
                                  }`}
                                </Text>
                              </View>
                              <View class="flex-row flex-wrap items-center gap-2.5">
                                {SETUP_HOSTS.map((h) => {
                                  const st = () => role().hosts[h];
                                  return (
                                    <View class="flex-row items-center gap-1">
                                      <StatusMark
                                        tone={
                                          st() === null
                                            ? "neutral"
                                            : st() === "installed"
                                              ? "ok"
                                              : "warning"
                                        }
                                      />
                                      <Text class="text-xs text-muted-foreground">
                                        {`${hostName(h)}: ${t(
                                          st() === null
                                            ? "setup.fleet.notReported"
                                            : `setup.fleet.${st()!}`,
                                        )}`}
                                      </Text>
                                    </View>
                                  );
                                })}
                              </View>
                            </View>
                            <Text class="text-xs text-muted-foreground">
                              {role().description ?? t("setup.fleet.noDescription")}
                            </Text>
                          </Row>
                        )}
                      </Each>
                    </View>
                  </If>
                </Card>
              )}
            </If>

            <SeatsSection
              form={seatsForm}
              overrides={seatOverrides}
              agents={agentsForm}
              setup={snap()}
              quota={quota}
            />

            <QuotaSectionCard quota={quota} />
          </View>
        );
      }}
    </SetupFrame>
  );
}

export interface SkillsPageProps {
  readonly snapshot: SetupSnapshotV2 | null;
  readonly loading: boolean;
  readonly failedReason: string | null;
  readonly refreshFailed: boolean;
  readonly onOpenTool: (id: string) => void;
}

export function SkillsPage(props: SkillsPageProps) {
  return (
    <SetupFrame
      page="skills"
      snapshot={props.snapshot}
      loading={props.loading}
      failedReason={props.failedReason}
      refreshFailed={props.refreshFailed}
    >
      {(snap) => (
        <View class="gap-5">
          <If when={snap()}>
            {(s) => {
              const skills = () => orderSkills(s().skills);
              const abnormal = () => skills().filter(skillAbnormal).length;
              const projection = () =>
                s().checks.find((c) => c.id === SKILL_PROJECTION_CHECK) ?? null;

              const groupedByTier = () => {
                const groups = new Map<SkillTier | null, SetupSkill[]>();
                for (const sk of skills()) {
                  const owner = skillOwners.get(sk.name);
                  const tier = isSurfaceOwner(owner) ? skillTierForOwner(owner) : null;
                  const g = groups.get(tier) ?? [];
                  g.push(sk);
                  groups.set(tier, g);
                }
                return [...SKILL_TIERS, null]
                  .map((tier) => ({ tier, rows: groups.get(tier) ?? [] }))
                  .filter((g) => g.rows.length > 0);
              };

              return (
                <View class="gap-4">
                  <Card size="sm">
                    <SectionHeading
                      title={t("setup.skills.title")}
                      right={
                        <View class="flex-row items-center gap-2">
                          <Badge variant="secondary">{String(skills().length)}</Badge>
                          <If when={skills().length > 0}>
                            <StatusMark tone={abnormal() > 0 ? "warning" : "ok"} />
                            <Text class="text-xs text-muted-foreground">
                              {abnormal() === 0
                                ? t("setup.skills.allOk")
                                : t("setup.skills.abnormal", { count: abnormal() })}
                            </Text>
                          </If>
                        </View>
                      }
                    />

                    <If when={projection()}>
                      {(proj) => (
                        <View>
                          <CheckRow check={proj()} />
                        </View>
                      )}
                    </If>

                    <If when={abnormal() > 0 && s().install_selection !== null}>
                      <View class="gap-1.5">
                        <Text class="text-sm text-foreground">
                          {t("setup.skills.repair", {
                            selection:
                              s().install_selection === "all"
                                ? t("setup.skills.selectionAll")
                                : (s().install_selection as string[]).length === 0
                                  ? t("setup.skills.selectionCore")
                                  : (s().install_selection as string[]).join(", "),
                          })}
                        </Text>
                        <CommandLine command={SKILL_UPDATE_COMMAND} />
                      </View>
                    </If>

                    <If
                      when={skills().length > 0}
                      else={
                        <Text class="text-sm text-muted-foreground">
                          {t("setup.skills.empty")}
                        </Text>
                      }
                    >
                      <View class="gap-3">
                        <Each
                          of={groupedByTier()}
                          key={(g) => g.tier ?? "unknown"}
                        >
                          {(group) => (
                            <View class="gap-1.5">
                              <Text class="text-sm font-semibold text-strong">
                                {t(
                                  group().tier === null
                                    ? "setup.skills.unknownTier"
                                    : `skills.tier.${group().tier!}`,
                                )}
                              </Text>
                              <View>
                                <Each of={group().rows} key={(sk) => sk.name}>
                                  {(skill) => (
                                    <Row class="px-3 py-2.5 gap-1.5">
                                      <View class="flex-row flex-wrap items-center justify-between gap-2">
                                        <Text class="font-mono text-sm font-medium text-strong">
                                          {skill().name}
                                        </Text>
                                        <View class="flex-row flex-wrap items-center gap-3">
                                          {SETUP_HOSTS.map((h) => {
                                            const c = () => skillCell(skill(), h);
                                            const info = () => SKILL_CELL[c()];
                                            return (
                                              <View class="flex-row items-center gap-1">
                                                <StatusMark tone={info().tone} />
                                                <Text class="text-xs text-muted-foreground">
                                                  {`${hostName(h)}: ${t(info().key)}`}
                                                </Text>
                                              </View>
                                            );
                                          })}
                                        </View>
                                      </View>
                                      <Text class="text-xs text-muted-foreground">
                                        {skill().summary ?? t("setup.skills.noSummary")}
                                      </Text>
                                    </Row>
                                  )}
                                </Each>
                              </View>
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>
                  </Card>

                  <Card size="sm">
                    <SectionHeading
                      title={t("setup.skills.other")}
                      right={
                        <Badge variant="secondary">
                          {String(
                            s().skill_roots.reduce(
                              (sum, r) => sum + (r.other_skills?.length ?? 0),
                              0,
                            ),
                          )}
                        </Badge>
                      }
                    />
                    <If
                      when={s().skill_roots.length > 0}
                      else={
                        <Text class="text-sm text-muted-foreground">
                          {t("setup.skills.otherUnknown")}
                        </Text>
                      }
                    >
                      <View class="gap-3">
                        <Text class="text-xs text-muted-foreground">
                          {t("setup.skills.otherNote")}
                        </Text>
                        <Each of={s().skill_roots} key={(r) => r.host}>
                          {(root) => (
                            <View class="gap-1.5">
                              <View class="flex-row flex-wrap items-center gap-2">
                                <Text class="text-sm font-semibold text-strong">
                                  {hostName(root().host)}
                                </Text>
                                <Text class="font-mono text-xs text-muted-foreground">
                                  {root().root}
                                </Text>
                              </View>
                              <If
                                when={
                                  root().other_skills !== null &&
                                  root().other_skills!.length > 0
                                }
                                else={
                                  <Text class="text-xs text-muted-foreground">
                                    {t(
                                      root().other_skills === null
                                        ? "setup.skills.rootMissing"
                                        : "setup.skills.noOther",
                                    )}
                                  </Text>
                                }
                              >
                                <View>
                                  <Each
                                    of={root().other_skills ?? []}
                                    key={(name) => name}
                                  >
                                    {(name) => (
                                      <Row class="px-3 py-2 flex-row flex-wrap items-center gap-3">
                                        <Text class="font-mono text-sm text-strong w-52">
                                          {name()}
                                        </Text>
                                        <Text class="font-mono text-xs text-muted-foreground">
                                          {`${root().root}/${name()}`}
                                        </Text>
                                      </Row>
                                    )}
                                  </Each>
                                </View>
                              </If>
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>
                  </Card>
                </View>
              );
            }}
          </If>

          <ToolGroup kind="skill" onOpen={props.onOpenTool} />
        </View>
      )}
    </SetupFrame>
  );
}

export interface HooksPageProps {
  readonly snapshot: SetupSnapshotV2 | null;
  readonly loading: boolean;
  readonly failedReason: string | null;
  readonly refreshFailed: boolean;
}

export function HooksPage(props: HooksPageProps) {
  return (
    <SetupFrame
      page="hooks"
      snapshot={props.snapshot}
      loading={props.loading}
      failedReason={props.failedReason}
      refreshFailed={props.refreshFailed}
    >
      {(snap) => (
        <If when={snap()}>
          {(s) => (
            <View class="gap-4">
              <Card size="sm">
                <SectionHeading title={t("setup.hooks.managed")} />
                <View>
                  <Each of={s().hosts} key={(h) => h.host}>
                    {(facts) => (
                      <Row class="px-3 py-2.5 gap-1">
                        <View class="flex-row flex-wrap items-center gap-2">
                          <Text class="text-sm font-medium text-strong w-40">
                            {hostName(facts().host)}
                          </Text>
                          <StatusMark tone={hostTone(facts())} />
                          <Text class="text-sm text-foreground">
                            {sentenceText(facts())}
                          </Text>
                        </View>
                        <If when={(facts().adapter?.mismatches.length ?? 0) > 0}>
                          <View class="pl-4 gap-0.5">
                            <Each
                              of={facts().adapter?.mismatches ?? []}
                              key={(m) => `${m.event}:${m.route_id ?? ""}:${m.kind}`}
                            >
                              {(m) => (
                                <Text class="font-mono text-xs text-muted-foreground">
                                  {mismatchText(m())}
                                </Text>
                              )}
                            </Each>
                          </View>
                        </If>
                      </Row>
                    )}
                  </Each>
                </View>
              </Card>

              <Card size="sm">
                <SectionHeading title={t("setup.hooks.usage")} />
                <If
                  when={s().hook_usage}
                  else={
                    <Text class="text-sm text-muted-foreground">
                      {t("setup.hooks.usageUnknown")}
                    </Text>
                  }
                >
                  {(usage) => (
                    <View class="gap-3">
                      <Text class="text-xs text-muted-foreground">
                        {t("setup.hooks.usageScope", { hours: usage().window_hours })}
                      </Text>
                      <If
                        when={usage().routes.length > 0}
                        else={
                          <Text class="text-sm text-muted-foreground">
                            {t("setup.hooks.noCalls")}
                          </Text>
                        }
                      >
                        <View class="gap-1.5">
                          <Each
                            of={usage().routes}
                            key={(r) => `${r.host}:${r.event}:${r.route_id}`}
                          >
                            {(row) => (
                              <Row class="flex-row flex-wrap items-center justify-between gap-2 py-1">
                                <Text class="font-mono text-sm text-strong">
                                  {`${row().event}.${row().route_id} · ${hostName(row().host)}`}
                                </Text>
                                <Text class="text-xs text-muted-foreground">
                                  {t(
                                    row().calls === 1
                                      ? "setup.hooks.countsOne"
                                      : "setup.hooks.counts",
                                    { calls: row().calls, blocked: row().blocked },
                                  )}
                                </Text>
                              </Row>
                            )}
                          </Each>
                        </View>
                      </If>

                      <Text class="text-sm font-medium text-strong">
                        {t("setup.hooks.denials")}
                      </Text>
                      <If
                        when={usage().recent_denials.length > 0}
                        else={
                          <Text class="text-sm text-muted-foreground">
                            {t("setup.hooks.noDenials")}
                          </Text>
                        }
                      >
                        <View class="gap-2">
                          <Each
                            of={usage().recent_denials}
                            key={(d) => `${d.at}:${d.guard}`}
                          >
                            {(denial) => (
                              <Row class="py-1.5 gap-0.5">
                                <Text class="text-xs text-muted-foreground">
                                  {`${denial().at} · ${denial().guard}`}
                                </Text>
                                <Text class="text-sm text-foreground">
                                  {denial().reason}
                                </Text>
                              </Row>
                            )}
                          </Each>
                        </View>
                      </If>
                    </View>
                  )}
                </If>
              </Card>

              <Card size="sm">
                <SectionHeading
                  title={t("setup.hooks.routes")}
                  right={
                    <Badge variant="secondary">
                      {String(s().hooks.reduce((sum, ev) => sum + ev.routes.length, 0))}
                    </Badge>
                  }
                />
                <If
                  when={s().hooks.length > 0}
                  else={
                    <Text class="text-sm text-muted-foreground">
                      {t("setup.hooks.empty")}
                    </Text>
                  }
                >
                  <View class="gap-3">
                    <Each of={s().hooks} key={(ev) => ev.event}>
                      {(event) => (
                        <View class="gap-1.5">
                          <View class="flex-row items-center gap-2">
                            <Text class="font-mono text-sm font-semibold text-strong">
                              {event().event}
                            </Text>
                            <Badge variant="secondary">{String(event().routes.length)}</Badge>
                          </View>
                          <View>
                            <Each of={event().routes} key={(r) => r.route_id}>
                              {(route) => (
                                <Row class="px-3 py-2 gap-1">
                                  <View class="flex-row flex-wrap items-center justify-between gap-2">
                                    <Text class="font-mono text-sm text-strong">
                                      {route().route_id}
                                    </Text>
                                    <View class="flex-row flex-wrap items-center gap-2.5">
                                      {SETUP_HOSTS.map((h) => (
                                        <Badge
                                          variant={route().hosts.includes(h) ? "success" : "secondary"}
                                        >
                                          {`${hostName(h)}: ${t(
                                            route().hosts.includes(h)
                                              ? "setup.hooks.supported"
                                              : "setup.hooks.unsupported",
                                          )}`}
                                        </Badge>
                                      ))}
                                    </View>
                                  </View>
                                  <Text class="text-xs text-muted-foreground">
                                    {route().matcher ?? t("setup.hooks.allTools")}
                                  </Text>
                                </Row>
                              )}
                            </Each>
                          </View>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>
              </Card>
            </View>
          )}
        </If>
      )}
    </SetupFrame>
  );
}
