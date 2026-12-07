import { Clipboard, signal, Text, View, token } from "nsh";
import type { HostStatus } from "repo-harness-native";
import { t } from "../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../theme/fonts";
import { RhBadge, RhButton, RhCard } from "../legacy-ui";
import { BrandMark } from "../components/BrandMark";

export interface StartupErrorViewProps {
  readonly status: HostStatus;
  readonly onRetry: () => void;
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
    <View testID="startup-error-view" class="flex-1 bg-background items-center justify-center p-8">
      <RhCard class="w-full max-w-xl gap-4 p-6">
        <View class="flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-3 flex-1 min-w-0">
            <BrandMark />
            <View class="flex-1 min-w-0 gap-0.5">
              <Text
                class="text-[18px] font-semibold text-strong"
                style={{ fontFamily: FONT_DISPLAY }}
              >
                {t("desktop.startupFailedTitle")}
              </Text>
              <Text class="text-[12px] text-muted-foreground">
                {t("desktop.startupFailedSubtitle")}
              </Text>
            </View>
          </View>
          <RhBadge
            class="shrink-0"
            tone="danger"
            mono
            label={props.status.errorCode ?? "unknown_error"}
          />
        </View>

        <View class="rounded-md border border-border bg-recessed p-3.5 gap-1.5">
          <Text class="text-[13px] font-semibold text-strong">
            {t("desktop.nextActionLabel")}
          </Text>
          <Text class="text-[14px] text-foreground">
            {props.status.nextAction ?? ""}
          </Text>
        </View>

        <If when={props.status.detail}>
          {(detail) => (
            <View class="rounded-md bg-terminal p-3 gap-1">
              <Text
                class="text-[11px] font-medium"
                style={{ color: token("terminal-foreground"), fontFamily: FONT_MONO }}
              >
                {detail()}
              </Text>
            </View>
          )}
        </If>

        <View class="flex-row items-center justify-end gap-2.5 pt-1">
          <RhButton
            testID="startup-copy-diagnostics"
            variant="outline"
            icon={copied() ? "check" : "copy"}
            label={copied() ? t("desktop.copied") : t("desktop.copyDiagnostics")}
            onPress={handleCopy}
          />
          <RhButton
            testID="startup-retry"
            variant="primary"
            icon="refresh-cw"
            busy={retrying()}
            disabled={retrying()}
            label={t("desktop.retry")}
            onPress={handleRetry}
          />
        </View>
      </RhCard>
    </View>
  );
}
