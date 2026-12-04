import { effect, Text, View } from "nsh";
import { createSnapshotLoader } from "../../api/observation";
import { fetchRuntimeOverlay } from "../../api/reads";
import type { NativeRuntimeState } from "../../contracts/src/core/operator/runtime-capture";
import {
  nativeRuntimeFreshness,
  unavailableRuntimeOverlay,
  type RuntimeOverlay,
} from "../../contracts/src/core/operator/runtime-status";
import { formatRelativeAge, t, type OperatorMessageKey } from "../../i18n";
import { FONT_MONO } from "../../theme/fonts";
import { CommandLine, RhBadge, RhCard, type SemanticTone } from "../../ui";

export const HC_RESTART_COMMAND = "hc server restart";
export const hcRepairCommands = (min: string) =>
  [`hc update --version ${min}`, HC_RESTART_COMMAND] as const;

const STATE_LABEL: Readonly<Record<NativeRuntimeState, OperatorMessageKey>> = {
  unknown: "runtimeObservation.state.unknown",
  idle: "runtimeObservation.state.idle",
  working: "runtimeObservation.state.working",
  blocked: "runtimeObservation.state.blocked",
  settled: "runtimeNative.settled",
  error: "runtimeObservation.state.error",
  cancelled: "runtimeObservation.state.cancelled",
};

function stateTone(state: NativeRuntimeState): SemanticTone {
  if (state === "blocked" || state === "error") return "danger";
  if (state === "working") return "info";
  if (state === "settled") return "ok";
  return "neutral";
}

export interface RuntimeBadgesProps {
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly initialOverlay?: RuntimeOverlay;
  readonly now?: number;
}

export function RuntimeBadges(props: RuntimeBadgesProps) {
  const loader = createSnapshotLoader((signal) => fetchRuntimeOverlay(props.origin!, signal));

  effect(() => {
    const o = props.origin;
    const tick = props.refreshTick;
    if (o) {
      void loader.load(`${o}:${tick}`);
    }
  });

  const overlay = () => props.initialOverlay ?? loader.data() ?? unavailableRuntimeOverlay();
  const failed = () => !props.initialOverlay && loader.error() !== null;
  const now = () => props.now ?? Date.now();

  return (
    <RhCard class="gap-3">
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <Text class="text-[15px] font-semibold text-strong">{t("runtimeNative.heading")}</Text>
        <RhBadge
          tone={failed() ? "danger" : overlay().status === "unavailable" ? "warning" : "ok"}
          label={t(
            failed()
              ? "runtimeObservation.refreshFailed"
              : overlay().status === "unavailable"
                ? "runtimeObservation.unavailable"
                : "runtimeObservation.readOnly",
          )}
        />
      </View>

      <Text class="text-[12px] text-muted-foreground">{t("runtimeNative.boundary")}</Text>

      <If when={overlay().reason?.code === "hc_version_mismatch"}>
        {() => {
          const reason = overlay().reason;
          if (!reason || reason.code !== "hc_version_mismatch") return null;
          return (
            <View class="gap-2 rounded-md border border-border bg-recessed p-3">
              <Text class="text-[12px] text-foreground">
                {t("runtimeObservation.reason.hc_version_mismatch", {
                  version: reason.actual.version,
                  min: reason.expected.min_version,
                })}
              </Text>
              <For fallback={null} cmds={hcRepairCommands(reason.expected.min_version)} />
            </View>
          );
        }}
      </If>

      <View class="flex-row flex-wrap items-center gap-3">
        <If when={overlay().native_sources.length === 0}>
          <Text class="text-[12px] text-muted-foreground">
            {t("runtimeObservation.unclaimed", { count: overlay().unclaimed })}
          </Text>
        </If>
        <If when={overlay().observed_at}>
          {(at) => (
            <Text class="text-[12px] text-muted-foreground">
              {formatRelativeAge(at(), now())}
            </Text>
          )}
        </If>
      </View>

      <If when={overlay().native_sources.length > 0}>
        <View class="gap-2.5">
          <Each of={overlay().native_sources} key={(s) => s.source_id}>
            {(source) => {
              const freshness = () =>
                source().freshness === "fresh"
                  ? nativeRuntimeFreshness(source(), now())
                  : source().freshness;
              return (
                <View class="rounded-md border border-hairline p-3 gap-2">
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Text class="text-[12px] font-semibold text-strong" style={{ fontFamily: FONT_MONO }}>
                      {`${source().provider} · ${source().source_id}`}
                    </Text>
                    <RhBadge
                      tone="neutral"
                      label={t(`runtimeNative.capture.${source().capture_status}`)}
                    />
                    <RhBadge
                      tone={freshness() === "fresh" ? "ok" : "danger"}
                      label={t(`runtimeNative.freshness.${freshness()}`)}
                    />
                  </View>
                  <Text class="text-[12px] text-muted-foreground">
                    {`${t("runtimeNative.heartbeat")}: ${
                      source().heartbeat_at ? formatRelativeAge(source().heartbeat_at!, now()) : t("field.none")
                    }`}
                  </Text>
                  <If
                    when={source().observations.length > 0}
                    else={
                      <Text class="text-[12px] text-muted-foreground">{t("runtimeNative.empty")}</Text>
                    }
                  >
                    <View class="gap-1.5">
                      <Each of={source().observations} key={(obs) => `${obs.scope}:${obs.session_id}:${obs.turn_id}`}>
                        {(obs) => (
                          <View class="rounded-sm bg-recessed px-2.5 py-2 gap-1">
                            <View class="flex-row flex-wrap items-center gap-2">
                              <Text class="text-[12px] text-foreground">
                                {t(`runtimeNative.scope.${obs().scope}`)}
                              </Text>
                              <If when={obs().session_id}>
                                {(sid) => (
                                  <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                                    {sid()}
                                  </Text>
                                )}
                              </If>
                              <RhBadge tone={stateTone(obs().state)} label={t(STATE_LABEL[obs().state])} />
                              <If when={obs().state === "blocked"}>
                                <RhBadge tone="warning" label={t(`runtimeObservation.reason.${obs().reason}`)} />
                              </If>
                            </View>
                            <Text class="text-[11px] text-muted-foreground">
                              {`${t("runtimeNative.eventReceived")}: ${formatRelativeAge(obs().event_received_at, now())}`}
                            </Text>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </RhCard>
  );
}

function For(props: { readonly cmds: readonly string[]; readonly fallback: null }) {
  return (
    <View class="gap-1.5">
      <Each of={props.cmds} key={(cmd) => cmd}>
        {(cmd) => <CommandLine command={cmd()} />}
      </Each>
    </View>
  );
}
