import { effect, Text, View } from "nsh";
import { createSnapshotLoader } from "../../api/observation";
import { fetchNotifyStatus } from "../../api/reads";
import {
  NOTIFY_STATUS_KEYS,
  type NotifyStatusV1,
} from "@rh/core/operator/notify-status";
import { t } from "../../i18n";
import { Badge, Card, CardHeader, CardTitle, Spinner } from "../../ui";
import { KeyValue } from "../tools/ToolsPage";

export interface NotifyStatusCardProps {
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly initialStatus?: NotifyStatusV1;
}

export function NotifyStatusCard(props: NotifyStatusCardProps) {
  const loader = createSnapshotLoader((signal) => fetchNotifyStatus(props.origin!, signal));

  effect(() => {
    const o = props.origin;
    const tick = props.refreshTick;
    if (o && !props.initialStatus) {
      void loader.load(`${o}:${tick}`);
    }
  });

  const status = () => props.initialStatus ?? loader.data();

  return (
    <Card size="sm">
      <CardHeader class="flex-row items-center justify-between gap-2">
        <View class="gap-0.5">
          <Text class="text-xs font-medium uppercase text-muted-foreground">{t("notify.eyebrow")}</Text>
          <CardTitle>{t("notify.title")}</CardTitle>
        </View>
        <Badge variant={status() !== null ? "success" : loader.state() === "error" ? "warning" : "secondary"}>
          {status() !== null
            ? t("rail.status.ready")
            : loader.state() === "error"
              ? t("notify.unavailable")
              : t("notify.loading")}
        </Badge>
      </CardHeader>

      <If
        when={status()}
        else={
          <If when={loader.state() === "error"} else={<Spinner label={t("notify.loading")} />}>
            <Text class="text-sm text-muted-foreground">{t("notify.unavailable")}</Text>
          </If>
        }
      >
        {(ready) => (
          <View class="gap-2">
            <Each of={NOTIFY_STATUS_KEYS} key={(key) => key}>
              {(key) => (
                <KeyValue label={key()} mono value={t(`notify.presence.${ready().config[key()]}`)} />
              )}
            </Each>
            <KeyValue
              label={t("notify.lastDelivery")}
              mono
              value={
                ready().last_delivery.at
                  ? `${ready().last_delivery.at} · ${t(`notify.delivery.${ready().last_delivery.result}`)}`
                  : t(`notify.delivery.${ready().last_delivery.result}`)
              }
            />
          </View>
        )}
      </If>
    </Card>
  );
}
