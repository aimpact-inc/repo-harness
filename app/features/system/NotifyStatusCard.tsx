import { effect, Text, View } from "nsh";
import { createSnapshotLoader } from "../../api/observation";
import { fetchNotifyStatus } from "../../api/reads";
import {
  NOTIFY_STATUS_KEYS,
  type NotifyStatusV1,
} from "../../contracts/src/core/operator/notify-status";
import { t } from "../../i18n";
import { RhBadge, RhCard, RhKeyValue, RhSpinner } from "../../ui";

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
    <RhCard class="gap-3">
      <View class="flex-row items-center justify-between gap-2">
        <View class="gap-0.5">
          <Text class="text-[11px] font-medium text-muted-foreground uppercase">
            {t("notify.eyebrow")}
          </Text>
          <Text class="text-[15px] font-semibold text-strong">{t("notify.title")}</Text>
        </View>
        <RhBadge
          tone={
            status() !== null
              ? "ok"
              : loader.state() === "error"
                ? "warning"
                : "neutral"
          }
          label={status() !== null ? t("rail.status.ready") : loader.state() === "error" ? t("notify.unavailable") : t("notify.loading")}
        />
      </View>

      <If
        when={status()}
        else={
          <If
            when={loader.state() === "error"}
            else={<RhSpinner label={t("notify.loading")} />}
          >
            <Text class="text-[14px] text-muted-foreground">{t("notify.unavailable")}</Text>
          </If>
        }
      >
        {(ready) => (
          <View class="gap-1">
            <Each of={NOTIFY_STATUS_KEYS} key={(key) => key}>
              {(key) => (
                <RhKeyValue
                  label={key()}
                  mono
                  value={t(`notify.presence.${ready().config[key()]}`)}
                />
              )}
            </Each>
            <RhKeyValue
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
    </RhCard>
  );
}
