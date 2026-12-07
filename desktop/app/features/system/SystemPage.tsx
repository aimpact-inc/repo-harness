import { computed, effect, Scroll, signal, Text, View } from "nsh";
import type { DevActivitySnapshotV2, DevActivitySourceHealth } from "@rh/core/dev-activity/types";
import type { NotifyStatusV1 } from "@rh/core/operator/notify-status";
import type { RuntimeOverlay } from "@rh/core/operator/runtime-status";
import {
  ageWords,
  fetchReportingLanguage,
  repositoryLabel,
  REPORTING_PRESETS,
  sourceHealth,
  writeReportingLanguage,
  type ReportingHost,
  type ReportingPreset,
} from "../../api/reads";
import { operatorLocale, t, toggleOperatorLocale, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import { cycleThemePreference, themePreference } from "../../theme/theme";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  Icon,
  Separator,
  Tabs,
  TabsList,
  TabsTrigger,
  type BadgeVariant,
  type IconName,
} from "../../ui";
import { KeyValue } from "../tools/ToolsPage";
import { NotifyStatusCard } from "./NotifyStatusCard";
import { RuntimeBadges } from "./RuntimeBadges";

const SNAPSHOT_BADGE: Readonly<Record<DevActivitySnapshotV2["status"], BadgeVariant>> = {
  ready: "success",
  partial: "warning",
  unavailable: "danger",
};

/** The mark before a source's name: a Lucide icon in its status's text step. */
const SOURCE_MARK: Readonly<Record<DevActivitySourceHealth["status"], { readonly icon: IconName; readonly class: string }>> = {
  ok: { icon: "circle-check", class: "text-success-text" },
  stale: { icon: "triangle-alert", class: "text-warning-text" },
  unavailable: { icon: "circle-x", class: "text-danger-text" },
  not_configured: { icon: "minus", class: "text-muted-foreground" },
};

const BOUNDARY_KEYS: readonly OperatorMessageKey[] = [
  "system.boundary.readOnly",
  "system.boundary.authority",
  "system.boundary.agents",
  "system.boundary.runtime",
  "system.boundary.evidence",
  "system.boundary.privacy",
];

export interface SystemPageProps {
  readonly devActivity: DevActivitySnapshotV2 | null;
  readonly origin: string | null;
  readonly version: string | null;
  readonly refreshTick: number;
  readonly initialNotifyStatus?: NotifyStatusV1;
  readonly initialRuntimeOverlay?: RuntimeOverlay;
  readonly initialReportingHosts?: readonly ReportingHost[];
}

export function SystemPage(props: SystemPageProps) {
  const hosts = signal<readonly ReportingHost[] | null>(props.initialReportingHosts ?? null);
  const langReadError = signal<string | null>(null);
  const langSaveState = signal<"idle" | "saving" | "saved" | "error">("idle");
  const langSaveError = signal<string | null>(null);

  const loadLanguages = async (origin: string) => {
    try {
      const next = await fetchReportingLanguage(origin);
      hosts.set(next);
      langReadError.set(null);
    } catch (err) {
      langReadError.set(err instanceof Error ? err.message : String(err));
    }
  };

  effect(() => {
    const o = props.origin;
    const _tick = props.refreshTick;
    if (o && !props.initialReportingHosts) {
      void loadLanguages(o);
    }
  });

  const sharedPreset = computed<ReportingPreset | "custom" | null | undefined>(() => {
    const list = hosts();
    if (!list || list.length === 0) return undefined;
    const first = list[0]!.preset;
    return list.every((h) => h.preset === first) ? first : undefined;
  });

  const chooseReportingPreset = async (preset: ReportingPreset) => {
    langSaveState.set("saving");
    langSaveError.set(null);
    const res = await writeReportingLanguage(preset);
    if (res.ok) {
      langSaveState.set("saved");
      if (props.origin) await loadLanguages(props.origin);
    } else {
      langSaveState.set("error");
      langSaveError.set(`${res.code}: ${res.message}${res.nextAction ? ` — ${res.nextAction}` : ""}`);
    }
  };

  const now = () => Date.now();

  const sortedRepos = computed(() => {
    const snap = props.devActivity;
    if (!snap) return [];
    const rank = (sources: readonly DevActivitySourceHealth[]) =>
      sources.filter((s) => s.status !== "ok" && s.status !== "not_configured").length;
    return snap.repositories
      .slice()
      .sort(
        (left, right) =>
          rank(right.sources) - rank(left.sources) ||
          left.display_name.localeCompare(right.display_name),
      );
  });

  return (
    <Scroll testID="system-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <Text class="text-xl font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
        {t("nav.system")}
      </Text>

      <Card size="sm">
        <If
          when={props.devActivity}
          else={
            <CardHeader>
              <CardTitle>{t("system.collector")}</CardTitle>
              <Text class="text-sm text-muted-foreground">{t("board.loading.title")}</Text>
            </CardHeader>
          }
        >
          {(snap) => {
            const counts = () => sourceHealth(snap().repositories);
            return (
              <View class="gap-3">
                <CardHeader class="flex-row items-center justify-between gap-3">
                  <CardTitle>{t("system.collector")}</CardTitle>
                  <Badge variant={SNAPSHOT_BADGE[snap().status]}>{t(`system.snapshot.${snap().status}`)}</Badge>
                </CardHeader>
                <Text class="text-xs text-muted-foreground">
                  {`${
                    snap().collected_at
                      ? t("system.collectedAt", { age: ageWords(snap().collected_at!, now()) })
                      : t("system.neverCollected")
                  } · ${t("system.sourceCounts", {
                    ok: counts().ok,
                    stale: counts().stale,
                    unavailable: counts().unavailable,
                    off: counts().not_configured,
                  })}`}
                </Text>
                <If when={sortedRepos().length > 0}>
                  <View>
                    <Each of={sortedRepos()} key={(r) => r.repository_id}>
                      {(repo) => (
                        <View>
                          <Separator />
                          <View class="px-3 py-2.5 flex-row flex-wrap items-center justify-between gap-3">
                            <Text class="text-sm font-medium text-strong w-52">
                              {repositoryLabel(snap().repositories, repo().repository_id)}
                            </Text>
                            <View class="flex-row flex-wrap items-center gap-3">
                              <Each of={repo().sources} key={(s) => s.kind}>
                                {(src) => (
                                  <View class="flex-row items-center gap-1.5">
                                    <Icon
                                      name={SOURCE_MARK[src().status].icon}
                                      class={`size-3.5 ${SOURCE_MARK[src().status].class}`}
                                    />
                                    <Text class="text-sm text-foreground">{t(`source.kind.${src().kind}`)}</Text>
                                    <If when={src().status !== "ok"}>
                                      <Text class="text-xs text-muted-foreground">
                                        {t(`source.status.${src().status}`)}
                                      </Text>
                                    </If>
                                  </View>
                                )}
                              </Each>
                            </View>
                          </View>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            );
          }}
        </If>
      </Card>

      <Card size="sm">
        <CardHeader class="flex-row items-center justify-between gap-3">
          <CardTitle>{t("language.report.title")}</CardTitle>
          <Badge variant="secondary">{sharedPreset() ?? t("language.option.unknown")}</Badge>
        </CardHeader>
        <View class="flex-row flex-wrap items-center justify-between gap-3">
          <Tabs
            value={
              sharedPreset() === "follow" || sharedPreset() === "zh-CN" || sharedPreset() === "en"
                ? (sharedPreset() as ReportingPreset)
                : "follow"
            }
            onValueChange={(preset) => void chooseReportingPreset(preset as ReportingPreset)}
          >
            <TabsList accessibilityLabel={t("language.report.title")}>
              <Each of={REPORTING_PRESETS} key={(preset) => preset}>
                {(preset) => <TabsTrigger value={preset()}>{t(`language.option.${preset()}`)}</TabsTrigger>}
              </Each>
            </TabsList>
          </Tabs>
          <View class="flex-row items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onPress={() => {
                cycleThemePreference();
              }}
            >
              {`Theme: ${t(`theme.${themePreference()}`)}`}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onPress={() => {
                toggleOperatorLocale();
              }}
            >
              {operatorLocale() === "en" ? "UI: EN -> 中" : "UI: 中 -> EN"}
            </Button>
          </View>
        </View>
        <If when={langSaveState() === "saved"}>
          <Text class="text-sm font-medium text-success-text">{t("language.saved")}</Text>
        </If>
        <If when={langSaveError() || langReadError()}>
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
                  <Text class="text-xs text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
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

      <View class="flex-row gap-4">
        <View class="flex-1 min-w-0">
          <NotifyStatusCard
            origin={props.origin}
            refreshTick={props.refreshTick}
            initialStatus={props.initialNotifyStatus}
          />
        </View>
        <View class="flex-1 min-w-0">
          <Card size="sm">
            <CardHeader class="flex-row items-center justify-between gap-3">
              <CardTitle>{t("system.boundaries")}</CardTitle>
              <Badge variant="outline">{t("desktop.protocolBadge")}</Badge>
            </CardHeader>
            <View class="gap-2">
              <KeyValue label="Origin" mono value={props.origin ?? "—"} />
              <KeyValue label="CLI Version" mono value={props.version ?? "—"} />
            </View>
            <View class="gap-1.5">
              {BOUNDARY_KEYS.map((key) => (
                <Text class="text-sm text-foreground">{`• ${t(key)}`}</Text>
              ))}
            </View>
          </Card>
        </View>
      </View>

      <RuntimeBadges
        origin={props.origin}
        refreshTick={props.refreshTick}
        initialOverlay={props.initialRuntimeOverlay}
      />
    </Scroll>
  );
}
