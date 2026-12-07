import { effect, Text, View } from "nsh";
import { createSnapshotLoader } from "../../api/observation";
import { fetchRuntimeOverlay } from "../../api/reads";
import {
  unavailableRuntimeOverlay,
  type RuntimeOverlay,
} from "@rh/core/operator/runtime-status";
import { formatRelativeAge, t } from "../../i18n";
import { Alert, AlertDescription, AlertTitle, Badge, Card, CardHeader, CardTitle } from "../../ui";
import { CommandLine } from "../tools/ToolsPage";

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
    <Card size="sm">
      <CardHeader class="flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle>{t("runtimeNative.heading")}</CardTitle>
        <Badge variant={failed() ? "danger" : overlay().status === "unavailable" ? "warning" : "success"}>
          {t(
            failed()
              ? "runtimeObservation.refreshFailed"
              : overlay().status === "unavailable"
                ? "runtimeObservation.unavailable"
                : "runtimeObservation.readOnly",
          )}
        </Badge>
      </CardHeader>

      <Text class="text-xs text-muted-foreground">{t("runtimeNative.boundary")}</Text>

      <If when={overlay().reason?.code === "hc_version_mismatch"}>
        {() => {
          const reason = overlay().reason;
          if (!reason || reason.code !== "hc_version_mismatch") return null;
          return (
            <Alert variant="warning">
              <AlertTitle>
                {t("runtimeObservation.reason.hc_version_mismatch", {
                  version: reason.actual.version,
                  min: reason.expected.min_version,
                })}
              </AlertTitle>
              <AlertDescription>
                <View class="gap-1.5 pt-1">
                  <Each of={hcRepairCommands(reason.expected.min_version)} key={(cmd) => cmd}>
                    {(cmd) => <CommandLine command={cmd()} />}
                  </Each>
                </View>
              </AlertDescription>
            </Alert>
          );
        }}
      </If>

      <View class="flex-row flex-wrap items-center gap-3">
        <Text class="text-xs text-muted-foreground">
          {t("runtimeObservation.unclaimed", { count: overlay().unclaimed })}
        </Text>
        <If when={overlay().observed_at}>
          {(at) => <Text class="text-xs text-muted-foreground">{formatRelativeAge(at(), now())}</Text>}
        </If>
      </View>
    </Card>
  );
}
