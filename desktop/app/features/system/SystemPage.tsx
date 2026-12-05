import { computed, effect, Scroll, signal, Text, View } from "nsh";
import type { DevActivitySnapshotV2, DevActivitySourceHealth } from "../../contracts/src/core/dev-activity/types";
import type { NotifyStatusV1 } from "../../contracts/src/core/operator/notify-status";
import type { RuntimeOverlay } from "../../contracts/src/core/operator/runtime-status";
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
  RhBadge,
  RhButton,
  RhCard,
  RhErrorBanner,
  RhKeyValue,
  RhSectionHeader,
  RhStatusDot,
  RhTabs,
  type SemanticTone,
} from "../../ui";
import { NotifyStatusCard } from "./NotifyStatusCard";
import { RuntimeBadges } from "./RuntimeBadges";

const SNAPSHOT_TONE: Readonly<Record<DevActivitySnapshotV2["status"], SemanticTone>> = {
  ready: "ok",
  partial: "warning",
  unavailable: "danger",
};

const SOURCE_TONE: Readonly<Record<DevActivitySourceHealth["status"], SemanticTone>> = {
  ok: "ok",
  stale: "warning",
  unavailable: "danger",
  not_configured: "unknown",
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
      <Text class="text-[20px] font-semibold text-strong" style={{ fontFamily: FONT_DISPLAY }}>
        {t("nav.system")}
      </Text>

      <RhCard class="gap-3">
        <If
          when={props.devActivity}
          else={
            <View class="gap-1">
              <Text class="text-[15px] font-semibold text-strong">{t("system.collector")}</Text>
              <Text class="text-[14px] text-muted-foreground">{t("board.loading.title")}</Text>
            </View>
          }
        >
          {(snap) => {
            const counts = () => sourceHealth(snap().repositories);
            return (
              <View class="gap-3">
                <RhSectionHeader
                  title={t("system.collector")}
                  right={
                    <RhBadge
                      tone={SNAPSHOT_TONE[snap().status]}
                      label={t(`system.snapshot.${snap().status}`)}
                    />
                  }
                />
                <Text class="text-[12px] text-muted-foreground">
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
                  <View class="border-t border-hairline gap-0">
                    <Each of={sortedRepos()} key={(r) => r.repository_id}>
                      {(repo) => (
                        <View class="px-3 py-2.5 flex-row flex-wrap items-center justify-between gap-3">
                          <Text class="text-[14px] font-medium text-strong w-52">
                            {repositoryLabel(snap().repositories, repo().repository_id)}
                          </Text>
                          <View class="flex-row flex-wrap items-center gap-3">
                            <Each of={repo().sources} key={(s) => s.kind}>
                              {(src) => (
                                <View class="flex-row items-center gap-1.5">
                                  <RhStatusDot tone={SOURCE_TONE[src().status]} />
                                  <Text class="text-[13px] text-foreground">
                                    {t(`source.kind.${src().kind}`)}
                                  </Text>
                                  <If when={src().status !== "ok"}>
                                    <Text class="text-[11px] text-muted-foreground">
                                      {t(`source.status.${src().status}`)}
                                    </Text>
                                  </If>
                                </View>
                              )}
                            </Each>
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
      </RhCard>

      <RhCard class="gap-3">
        <RhSectionHeader
          title={t("language.report.title")}
          right={<RhBadge tone="neutral" mono label={sharedPreset() ?? t("language.option.unknown")} />}
        />
        <View class="flex-row flex-wrap items-center justify-between gap-3">
          <RhTabs
            items={REPORTING_PRESETS.map((preset) => ({
              id: preset,
              label: t(`language.option.${preset}`),
            }))}
            selected={
              (sharedPreset() === "follow" || sharedPreset() === "zh-CN" || sharedPreset() === "en"
                ? sharedPreset()
                : "follow") as ReportingPreset
            }
            onSelect={(preset) => void chooseReportingPreset(preset)}
          />
          <View class="flex-row items-center gap-2">
            <RhButton
              size="sm"
              variant="outline"
              label={`Theme: ${t(`theme.${themePreference()}`)}`}
              onPress={() => {
                cycleThemePreference();
              }}
            />
            <RhButton
              size="sm"
              variant="outline"
              label={operatorLocale() === "en" ? "UI: EN -> 中" : "UI: 中 -> EN"}
              onPress={() => {
                toggleOperatorLocale();
              }}
            />
          </View>
        </View>
        <If when={langSaveState() === "saved"}>
          <Text class="text-[13px] font-medium text-success-text">{t("language.saved")}</Text>
        </If>
        <If when={langSaveError() || langReadError()}>
          {(err) => <RhErrorBanner title={t("settings.refused.title")} detail={err()} />}
        </If>
        <If when={hosts()}>
          {(list) => (
            <View class="gap-1 pt-1">
              <Each of={list()} key={(h) => h.host}>
                {(h) => (
                  <Text class="text-[12px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                    {`${h().host} · ${t(
                      h().preset === null ? "language.option.unknown" : `language.option.${h().preset!}`,
                    )} · ${h().state}`}
                  </Text>
                )}
              </Each>
            </View>
          )}
        </If>
      </RhCard>

      <View class="flex-row gap-4">
        <View class="flex-1 min-w-0">
          <NotifyStatusCard
            origin={props.origin}
            refreshTick={props.refreshTick}
            initialStatus={props.initialNotifyStatus}
          />
        </View>
        <RhCard class="flex-1 min-w-0 gap-2.5">
          <RhSectionHeader
            title={t("system.boundaries")}
            right={<RhBadge tone="accent" mono label={t("desktop.protocolBadge")} />}
          />
          <RhKeyValue label="Origin" mono value={props.origin ?? "—"} />
          <RhKeyValue label="CLI Version" mono value={props.version ?? "—"} />
          <View class="gap-1.5 pt-1">
            {BOUNDARY_KEYS.map((key) => (
              <Text class="text-[13px] text-foreground">{`• ${t(key)}`}</Text>
            ))}
          </View>
        </RhCard>
      </View>

      <RuntimeBadges
        origin={props.origin}
        refreshTick={props.refreshTick}
        initialOverlay={props.initialRuntimeOverlay}
      />
    </Scroll>
  );
}
