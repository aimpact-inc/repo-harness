import { computed, signal, Text, View } from "nsh";
import { localTimeWords } from "../../api/reads";
import { t, type OperatorMessageKey } from "../../i18n";
import { Badge, Button, Card, Tabs, TabsList, TabsTrigger, Spinner, type BadgeVariant } from "../../ui";
import type { HomeRepository, HomeView } from "../home/home-view";
import type { BoardRepositoryOption, BoardSeatsRead } from "./board-api";
import { factoryLiveRows, type FactoryProjectFact } from "./factory-live";
import { FactoryLiveCampus } from "./FactoryLiveCampus";

const badgeTone: Readonly<Record<HomeRepository["state"], BadgeVariant>> = {
  active: "secondary", idle: "ghost", waits: "warning", running: "success", stuck: "danger",
  stale: "outline", unobserved: "outline", unknown: "outline",
};

function observationLabel(row: HomeRepository | null): string {
  if (row === null || row.count === null && (row.state === "active" || row.state === "waits" || row.state === "running" || row.state === "stuck")) return t("factory.live.unknown");
  return t(`factory.live.state.${row.state}` as OperatorMessageKey, { count: row.count ?? 0 });
}

function FactoryFactDetails(props:{readonly facts:FactoryProjectFact|null}) {
  return <View class="gap-1">
    <Text testID="factory-live-pm-state" class="text-xs text-foreground">{t(`factory.live.pm.${props.facts?.pm.state ?? "unobserved"}` as OperatorMessageKey)}</Text>
    <If when={props.facts?.pm.observed_at}>{at=><Text class="text-xs text-muted-foreground">{t("factory.live.lastObserved",{time:localTimeWords(at(),Date.now())})}</Text>}</If>
    <Text testID="factory-live-workers-state" class="text-xs text-muted-foreground">{props.facts?.workers_observed_at ? t("factory.live.workersCount",{count:props.facts.workers.filter(worker=>worker.state==="observed").length}) : t("factory.live.workersUnknown")}</Text>
    <If when={props.facts?.workers_observed_at}>{at=><Text class="text-xs text-muted-foreground">{t("factory.live.terminalsRead",{time:localTimeWords(at(),Date.now())})}</Text>}</If>
    <Each of={props.facts?.workers ?? []} key={worker=>worker.id}>{worker=><View testID="factory-live-worker" class="flex-row gap-2 items-center flex-wrap">
      <Text class="flex-1 text-xs text-foreground">{[worker().seat,worker().agent,worker().issue!==null?`#${worker().issue}`:null].filter(Boolean).join(" · ") || t("factory.live.unknownAgent")}</Text>
      <Text class="text-xs text-muted-foreground">{t(`factory.live.worker.${worker().state}` as OperatorMessageKey)}{worker().status?` · ${worker().status}`:""}</Text>
    </View>}</Each>
  </View>;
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
  const campusView=signal<"map"|"list">("map");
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
      <If when={props.campus}>
        <Tabs value={campusView()} onValueChange={next=>campusView.set(next==="list"?"list":"map")}>
          <TabsList accessibilityLabel={t("factory.live.map")}><TabsTrigger value="map" testID="factory-live-show-map">{t("factory.live.map")}</TabsTrigger><TabsTrigger value="list" testID="factory-live-show-list">{t("factory.live.list")}</TabsTrigger></TabsList>
        </Tabs>
        <If when={campusView()==="map"}><FactoryLiveCampus rows={rows()} onOpen={props.onLine} /></If>
      </If>
      <If when={!props.campus||campusView()==="list"}>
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
            <FactoryFactDetails facts={row().facts} />
            <If when={row().observation?.observed}>
              {(time) => <Text class="text-xs text-muted-foreground">{t("factory.live.lastObserved", { time: time() })}</Text>}
            </If>
          </Card>}
        </Each>
      </View>
      </If>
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
