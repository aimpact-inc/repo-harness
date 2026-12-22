import { computed, effect, signal, Text, View } from "nsh";
import { OperatorHost } from "repo-harness-native";
import {
  ageWords,
  fetchReportingLanguage,
  writeReportingLanguage,
  type ReportingHost,
} from "../../api/reads";
import type { SetupHost, SetupSnapshotV2 } from "@rh/core/setup/types";
import { REPORTING_LANGUAGES, REPORTING_PRESETS } from "@rh/core/host-config/reporting-languages";
import { CommandLine } from "../../components/CommandLine";
import { HostMatrixHead, HostMatrixRow } from "../../components/HostMatrix";
import { settingRefusalText } from "../../api/refusal-text";
import { t, type OperatorMessageKey } from "../../i18n";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemTitle,
  Select,
  Spinner,
  type IconName,
} from "../../ui";
import type { QuotaController } from "../board/quota-api";
import {
  QuotaUnavailable,
  QuotaWindow,
  QUOTA_TONE,
} from "../board/SeatsPage";
import { hostName, Row, SectionHeading, StatusMark } from "./SetupParts";
import { fleetHosts, SETUP_CHECK_COMMAND } from "./setup-api";

export function readySetup(snapshot: SetupSnapshotV2 | null): SetupSnapshotV2 | null {
  return snapshot && snapshot.status !== "unavailable" ? snapshot : null;
}

/** The setup read's wait and failure, shown only in the blocks that need the setup snapshot. */
export function SetupNotice(props: {
  readonly snapshot: SetupSnapshotV2 | null;
  readonly loading: boolean;
  readonly failedReason: string | null;
  readonly icon: IconName;
}) {
  const ready = computed(() => readySetup(props.snapshot));
  return (
    <If when={ready() === null && (props.loading || props.failedReason !== null)}>
      <If when={!props.loading} else={<Spinner label={t("setup.pending.title")} />}>
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Icon name={props.icon} class="size-5 text-muted-foreground" />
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
    </If>
  );
}

/** The age notes of a shown setup snapshot: stale collection or a failed refresh. */
export function SetupFreshness(props: {
  readonly snapshot: SetupSnapshotV2 | null;
  readonly refreshFailed: boolean;
}) {
  const now = () => Date.now();
  const ready = computed(() => readySetup(props.snapshot));
  const age = computed(() => {
    const s = ready();
    return s?.collected_at ? ageWords(s.collected_at, now()) : null;
  });
  return (
    <If
      when={ready()?.status === "stale" && ready()?.reason}
      else={
        <If when={ready()?.status !== "stale" && props.refreshFailed}>
          <Alert variant="warning">
            <AlertTitle>{t("setup.refreshFailed.title")}</AlertTitle>
            <AlertDescription>
              {age()
                ? t("setup.refreshFailed.body", { age: age()! })
                : t("setup.refreshFailed.bodyUnknown")}
            </AlertDescription>
          </Alert>
        </If>
      }
    >
      <Alert variant="warning">
        <AlertTitle>
          {age() ? t("setup.stale.title", { age: age()! }) : t("setup.stale.titleUnknown")}
        </AlertTitle>
        <AlertDescription>
          {t("setup.stale.body", {
            reason: t(`setup.reason.${ready()!.reason!}` as OperatorMessageKey),
          })}
        </AlertDescription>
      </Alert>
    </If>
  );
}

const reportingOptions = () => [
  { value: "follow", title: t("language.option.follow") },
  ...REPORTING_LANGUAGES.map(({ id, name }) => ({ value: id, title: name })),
];

/** The reporting language of each supported host: one row and one choice per host, because each host has its own rules file. */
export function ReportingLanguageCard(props: {
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly initialHosts?: readonly ReportingHost[];
}) {
  const hosts = signal<readonly ReportingHost[]>(props.initialHosts ?? []);
  const save = signal<{ readonly host: SetupHost; readonly state: "saving" | "saved" } | null>(null);
  const failure = signal<{ readonly title: OperatorMessageKey; readonly text: string } | null>(null);

  effect(() => {
    const o = props.origin;
    const _tick = props.refreshTick;
    if (!o || props.initialHosts) return;
    const ctrl = new AbortController();
    void fetchReportingLanguage(o, ctrl.signal)
      .then((list) => {
        if (!ctrl.signal.aborted) {
          hosts.set(list);
          failure.set(null);
        }
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) {
          failure.set({ title: "language.readFailed", text: settingRefusalText(err instanceof Error ? err.message : "") });
        }
      });
    return () => ctrl.abort();
  });

  const choose = async (host: SetupHost, value: string | null) => {
    const preset = REPORTING_PRESETS.find((id) => id === value);
    if (!props.origin || preset === undefined || save()?.state === "saving") return;
    save.set({ host, state: "saving" });
    failure.set(null);
    const res = await writeReportingLanguage(host, preset, OperatorHost.randomUuid());
    if (!res.ok) {
      save.set(null);
      failure.set({ title: "settings.refused.title", text: `${hostName(host)}: ${settingRefusalText(res.code)}` });
      return;
    }
    save.set({ host, state: "saved" });
    try {
      hosts.set(await fetchReportingLanguage(props.origin));
    } catch {
      // The write is done; the next refresh reads the new value.
    }
  };

  const stateText = (entry: ReportingHost) => {
    const current = save();
    return current?.host === entry.host
      ? t(current.state === "saving" ? "language.saving" : "language.saved")
      : t(`language.hostState.${entry.state}`);
  };

  return (
    <Card testID="reporting-language-card" size="sm">
      <SectionHeading title={t("language.report.title")} />
      <ItemGroup>
        <Each of={hosts()} key={(entry) => entry.host}>
          {(entry) => (
            <Item size="sm" class="px-0 py-2">
              <ItemContent class="gap-0.5">
                <ItemTitle>{hostName(entry().host)}</ItemTitle>
                <Text class="text-xs text-muted-foreground">{stateText(entry())}</Text>
              </ItemContent>
              <ItemActions>
                <Select
                  testID={`reporting-language-${entry().host}`}
                  size="sm"
                  class="w-48"
                  items={reportingOptions()}
                  value={entry().preset}
                  placeholder={t(entry().preset === "custom" ? "language.option.custom" : "language.option.unset")}
                  disabled={entry().state === "not-set-up" || save()?.state === "saving"}
                  accessibilityLabel={`${t("language.report.title")} ${hostName(entry().host)}`}
                  onValueChange={(value) => void choose(entry().host, value)}
                />
              </ItemActions>
            </Item>
          )}
        </Each>
      </ItemGroup>
      <If when={failure()}>
        {(shown) => (
          <Alert testID="reporting-language-error" variant="destructive" live>
            <AlertTitle>{t(shown().title)}</AlertTitle>
            <AlertDescription>{shown().text}</AlertDescription>
          </Alert>
        )}
      </If>
    </Card>
  );
}

export function QuotaSectionCard(props: { readonly quota: QuotaController }) {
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
                    <If when={account().day}>
                      {(day) => (
                        <Text class="text-sm text-foreground">
                          {t("setup.quota.day", {
                            left: day().left_percent,
                            share: day().share_percent,
                            time: new Date(day().next_at).toLocaleString(),
                          })}
                        </Text>
                      )}
                    </If>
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

const FLEET_PURPOSE: Readonly<Record<string, OperatorMessageKey>> = {
  "deep-reasoner": "setup.fleet.purpose.deepReasoner",
  explorer: "setup.fleet.purpose.explorer",
  "harness-evaluator": "setup.fleet.purpose.harnessEvaluator",
};

/** The subagent roles that repo-harness installs, with the hosts that report them. */
export function FleetCard(props: { readonly setup: SetupSnapshotV2 | null }) {
  return (
    <If when={props.setup}>
      {(setup) => {
        const hosts = () => fleetHosts(setup().fleet);
        return (
          <Card testID="fleet-card" size="sm">
            <SectionHeading title={t("setup.fleet.title")} subtitle={t("setup.fleet.lead")} />
            <If
              when={setup().fleet.length > 0}
              else={<Text class="text-sm text-muted-foreground">{t("setup.fleet.empty")}</Text>}
            >
              <View class="gap-1.5">
                <HostMatrixHead hosts={hosts()} />
                <View>
                  <Each of={setup().fleet} key={(role) => role.name}>
                    {(role) => {
                      const purpose = () => FLEET_PURPOSE[role().name];
                      const missing = () => hosts().filter((host) => role().hosts[host] === "missing");
                      return (
                        <HostMatrixRow
                          name={role().name}
                          tag={`${role().model ?? t("setup.unknown")} · ${role().effort ?? t("setup.unknown")}`}
                          detail={purpose() ? t(purpose()!) : (role().description ?? t("setup.fleet.noDescription"))}
                          problems={
                            missing().length > 0
                              ? [`${missing().map(hostName).join(", ")}: ${t("setup.fleet.missing")}`]
                              : []
                          }
                          hosts={hosts()}
                          cell={(host) => {
                            const state = role().hosts[host];
                            if (state === null) return { tone: "muted", label: t("setup.fleet.notReported") };
                            return {
                              tone: state === "installed" ? "success" : "warning",
                              label: t(`setup.fleet.${state}`),
                            };
                          }}
                        />
                      );
                    }}
                  </Each>
                </View>
              </View>
            </If>
          </Card>
        );
      }}
    </If>
  );
}
