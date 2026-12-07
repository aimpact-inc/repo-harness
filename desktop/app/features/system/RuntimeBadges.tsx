import { effect, Text, View } from "nsh";
import { createSnapshotLoader } from "../../api/observation";
import { fetchRuntimeOverlay } from "../../api/reads";
import {
  unavailableRuntimeOverlay,
  type RuntimeOverlay,
} from "@rh/core/operator/runtime-status";
import { formatRelativeAge, t } from "../../i18n";
import { CommandLine, RhBadge, RhCard } from "../../legacy-ui";

export const HC_RESTART_COMMAND = "hc server restart";
export const hcRepairCommands = (min: string) =>
  [`hc update --version ${min}`, HC_RESTART_COMMAND] as const;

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
              <Text class="text-[13px] text-foreground">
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
        <Text class="text-[12px] text-muted-foreground">
          {t("runtimeObservation.unclaimed", { count: overlay().unclaimed })}
        </Text>
        <If when={overlay().observed_at}>
          {(at) => (
            <Text class="text-[12px] text-muted-foreground">
              {formatRelativeAge(at(), now())}
            </Text>
          )}
        </If>
      </View>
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
