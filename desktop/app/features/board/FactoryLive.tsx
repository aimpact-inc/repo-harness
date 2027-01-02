import { computed, Text, View } from "nsh";
import { localTimeWords } from "../../api/reads";
import { t, type OperatorMessageKey } from "../../i18n";
import { Badge, Button, Card, Spinner, type BadgeVariant } from "../../ui";
import type { HomeRepository, HomeView } from "../home/home-view";
import type { BoardRepositoryOption, BoardSeatsRead } from "./board-api";
import { factoryLiveRows } from "./factory-live";

const badgeTone: Readonly<Record<HomeRepository["state"], BadgeVariant>> = {
  active: "secondary", idle: "ghost", waits: "warning", running: "success", stuck: "danger",
  stale: "outline", unobserved: "outline", unknown: "outline",
};

function observationLabel(row: HomeRepository | null): string {
  if (row === null || row.count === null && (row.state === "active" || row.state === "waits" || row.state === "running" || row.state === "stuck")) return t("factory.live.unknown");
  return t(`factory.live.state.${row.state}` as OperatorMessageKey, { count: row.count ?? 0 });
}

/** A genuine present-tense projection. No day events, inferred worker sprites,
 * per-repo polling, or extra GitHub reads are admitted here. */
export function FactoryLive(props: {
  readonly campus: boolean;
  readonly repositoryId: string | null;
  readonly repositories: readonly BoardRepositoryOption[];
  readonly home?: HomeView;
  readonly seats: BoardSeatsRead | null;
  readonly onLine: (repositoryId: string) => void;
}) {
  const rows = computed(() => factoryLiveRows(props.repositories, props.home));
  const shown = computed(() => props.campus ? rows() : rows().filter(row => row.repo.id === props.repositoryId));
  const seats = () => props.seats?.state === "ok" ? props.seats.seats : null;
  return (
    <View testID="factory-live" class="gap-3">
      <Text class="text-sm text-muted-foreground">{t("factory.live.note")}</Text>
      <If when={props.home?.updated}>
        {(updated) => <Text class="text-xs text-muted-foreground">{t("factory.live.bbsRead", { time: updated() })}</Text>}
      </If>
      <If when={props.home?.gap?.kind === "problem"}>
        <Text testID="factory-live-unavailable" class="text-sm text-warning-text">{t("factory.live.bbsUnavailable")}</Text>
      </If>
      <If when={shown().length === 0}>
        <Text class="text-sm text-muted-foreground">{t("campus.empty")}</Text>
      </If>
      <View class="gap-2">
        <Each of={shown()} key={row => row.repo.id}>
          {(row) => <Card size="sm" testID={`factory-live-repo-${row().repo.id}`} class="gap-2">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="flex-1 font-semibold text-foreground">{row().repo.label}</Text>
              <Badge variant={row().observation ? badgeTone[row().observation!.state] : "outline"}>{observationLabel(row().observation)}</Badge>
              <If when={props.campus}>
                <Button size="sm" variant="ghost" testID={`factory-live-open-${row().repo.id}`} onPress={() => props.onLine(row().repo.id)}>{t("factory.live.inspect")}</Button>
              </If>
            </View>
            <If when={row().observation?.observed}>
              {(time) => <Text class="text-xs text-muted-foreground">{t("factory.live.lastObserved", { time: time() })}</Text>}
            </If>
          </Card>}
        </Each>
      </View>
      <If when={!props.campus && props.repositoryId !== null}>
        <Card size="sm" testID="factory-live-seats" class="gap-2">
          <Text class="font-semibold text-foreground">{t("factory.live.terminals")}</Text>
          <If when={props.seats?.state === "unavailable"}>
            <Text testID="factory-live-seats-unavailable" class="text-warning-text text-sm">{t("factory.live.terminalsUnavailable")}</Text>
            <Text class="text-xs text-muted-foreground">{t(`board.reason.${(props.seats as { reason?: string }).reason ?? "unreachable"}` as OperatorMessageKey)}</Text>
          </If>
          <If when={props.seats === null || props.seats.state === "pending"}><Spinner label={t("factory.live.terminalsReading")} /></If>
          <If when={seats()}>
            {(read) => <View class="gap-2">
              <Text class="text-xs text-muted-foreground">{t("factory.live.terminalsRead", { time: localTimeWords(read().observed_at, Date.now()) })}</Text>
              <If when={read().seats.length === 0}><Text testID="factory-live-no-seats" class="text-sm text-muted-foreground">{t("factory.live.terminalsNone")}</Text></If>
              <Each of={read().seats} key={seat => seat.address}>
                {(seat) => {
                  const issue = () => { const observed = seat(); return observed.seat_status === "observed" ? observed.issue : null; };
                  return <View testID="factory-live-terminal" class="flex-row flex-wrap items-center gap-2">
                    <Text class="flex-1 font-medium text-foreground">{seat().seat} · {seat().agent ?? t("factory.live.unknownAgent")}</Text>
                    <Badge variant="outline">{seat().status ?? t("factory.live.unknownStatus")}</Badge>
                    <If when={issue()}>{number => <Text class="font-mono text-xs text-muted-foreground">{`#${number()}`}</Text>}</If>
                  </View>;
                }}
              </Each>
            </View>}
          </If>
        </Card>
      </If>
    </View>
  );
}
