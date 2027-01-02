import { Clipboard, signal, Text, View } from "nsh";
import type { HostStatus } from "repo-harness-native";
import { t } from "../i18n";
import { Badge, Button, Card, CardDescription, CardHeader, CardTitle, Icon } from "../ui";
import { BrandMark } from "../components/BrandMark";

export interface StartupErrorViewProps {
  readonly status: HostStatus;
  readonly onRetry: () => void;
  readonly onRepair?: () => void;
}

export function formatDiagnosticsText(status: HostStatus): string {
  const lines = [
    "Repo Harness Desktop Startup Failure",
    `code: ${status.errorCode ?? "unknown"}`,
    `next_action: ${status.nextAction ?? ""}`,
  ];
  if (status.detail) lines.push(`detail: ${status.detail}`);
  return lines.join("\n");
}

export function StartupErrorView(props: StartupErrorViewProps) {
  const canRepair = () => props.onRepair !== undefined && props.status.phase === "error" &&
    (props.status.errorCode === "install_state_protocol_retired" || props.status.errorCode === "clean_install_failed");
  const copied = signal(false);
  const retrying = signal(false);

  const handleCopy = () => {
    void Clipboard.writeText(formatDiagnosticsText(props.status))
      .then(() => {
        copied.set(true);
        setTimeout(() => copied.set(false), 2000);
      })
      .catch(() => {});
  };

  const handleRetry = () => {
    retrying.set(true);
    props.onRetry();
    setTimeout(() => retrying.set(false), 400);
  };

  return (
    <View testID="startup-error-view" class="flex-1 items-center justify-center p-8">
      <Card class="w-full max-w-xl">
        <View class="flex-col gap-4">
          <View class="flex-row items-center justify-between gap-3">
            <View class="flex-row items-center gap-3 flex-1 min-w-0">
              <BrandMark />
              <CardHeader class="flex-1 min-w-0">
                <CardTitle>{t("desktop.startupFailedTitle")}</CardTitle>
                <CardDescription>{t("desktop.startupFailedSubtitle")}</CardDescription>
              </CardHeader>
            </View>
            <Badge variant="destructive">{props.status.errorCode ?? "unknown_error"}</Badge>
          </View>

          <View class="flex-col gap-3">
            <Card variant="muted" size="xs">
              <Text class="text-sm font-medium text-strong">{t("desktop.nextActionLabel")}</Text>
              <Text class="text-sm text-foreground">{canRepair() ? t(props.status.errorCode === "clean_install_failed" ? "desktop.repairFailed" : "desktop.repairBody") : props.status.nextAction ?? ""}</Text>
            </Card>

            <If when={props.status.detail}>
              {(detail) => (
                <Card variant="muted" size="xs">
                  <Text class="font-mono text-xs text-foreground">{detail()}</Text>
                </Card>
              )}
            </If>
          </View>

          <View class="flex-row items-center gap-2 justify-end">
            <Button testID="startup-copy-diagnostics" variant="outline" size="sm" onPress={handleCopy}>
              <Icon name={copied() ? "check" : "copy"} />
              {copied() ? t("desktop.copied") : t("desktop.copyDiagnostics")}
            </Button>
            <If when={!canRepair()}>
              <Button testID="startup-retry" size="sm" loading={retrying()} onPress={handleRetry}>
                <If when={!retrying()}><Icon name="refresh-cw" /></If>
                {t("desktop.retry")}
              </Button>
            </If>
            <If when={canRepair()}>
              <Button testID="startup-repair-installation" size="sm" onPress={() => props.onRepair?.()}>
                <Icon name="refresh-cw" />
                {t("desktop.repairInstallation")}
              </Button>
            </If>
          </View>
        </View>
      </Card>
    </View>
  );
}
