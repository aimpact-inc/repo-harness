import { computed, effect, Scroll, signal, Text, View } from "nsh";
import {
  DEV_ACTIVITY_COLUMNS,
  type DevActivityItem,
  type DevActivitySnapshotV2,
} from "@rh/core/dev-activity/types";
import type { SetupSnapshotV2 } from "@rh/core/setup/types";
import type { WorkspaceLocation } from "../../api/location";
import {
  ageWords,
  attentionItem,
  failedSources,
  fetchExecution,
  itemOwner,
  ownerAgents,
  repositoryLabel,
  type ExecutionRead,
} from "../../api/reads";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Separator,
  Spinner,
} from "../../ui";
import { CommandLine } from "../../components/CommandLine";
import { ExternalLink } from "../../components/ExternalLink";
import { Mascot } from "../../components/Mascot";
import { StatusMark, type StatusTone } from "../../components/StatusMark";
import {
  ARCHITECTURE_MAP_PENDING_RETRY_MS,
  fetchArchitectureMap,
  type ArchitectureMapRead,
  type ArchitectureMapReader,
} from "../architecture/architecture-api";
import { archctxCode, modulesLayerView } from "../architecture/architecture-map-layers";
import { readySetup } from "../setup/SetupSections";

const WAITING_PREVIEW = 5;
const CONTINUE_PREVIEW = 4;
/** The stages in which an item can stop; shipped work is done. */
const MOVING_COLUMNS: ReadonlySet<DevActivityItem["column"]> = new Set([
  "building",
  "verifying",
  "ready_to_merge",
]);

export type ExecutionReader = (
  origin: string,
  repositoryId: string,
  signal: AbortSignal,
) => Promise<ExecutionRead>;

function greetingKey(now: number): "home.greeting.morning" | "home.greeting.afternoon" | "home.greeting.evening" {
  const hour = new Date(now).getHours();
  if (hour >= 5 && hour < 12) return "home.greeting.morning";
  if (hour >= 12 && hour < 18) return "home.greeting.afternoon";
  return "home.greeting.evening";
}

function startOfToday(now: number): number {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

function parseTime(value: string | null | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

function itemWhere(
  snapshot: DevActivitySnapshotV2,
  item: DevActivityItem | null,
  repositoryId: string,
): string {
  const subject = item?.pull_request ? `PR #${item.pull_request.number}` : item?.branch;
  return [repositoryLabel(snapshot.repositories, repositoryId), subject].filter(Boolean).join(" · ");
}

/** One summary line: what the page behind it shows now. */
export interface SummaryLine {
  readonly tone: StatusTone;
  readonly value: string;
  readonly detail: string | null;
}

function SummaryRow(props: {
  readonly id: string;
  readonly line: SummaryLine;
  readonly page: OperatorMessageKey;
  readonly onOpen: () => void;
}) {
  return (
    <View testID={`home-summary-${props.id}`}>
      <View class="py-2.5 flex-row flex-wrap items-center justify-between gap-3">
        <View class="flex-row items-start gap-2.5 flex-1 min-w-60">
          <View class="pt-0.5">
            <StatusMark tone={props.line.tone} />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-sm font-medium text-strong">{props.line.value}</Text>
            <If when={props.line.detail}>
              {(detail) => <Text class="text-xs text-muted-foreground">{detail()}</Text>}
            </If>
          </View>
        </View>
        <Button testID={`home-summary-${props.id}-open`} size="sm" variant="ghost" onPress={props.onOpen}>
          {t(props.page)}
        </Button>
      </View>
      <Separator />
    </View>
  );
}

/** The environment line: the setup checks that need repair, from the setup snapshot of the Environment page. */
function environmentLine(
  snapshot: SetupSnapshotV2 | null,
  loading: boolean,
  failedReason: string | null,
  now: number,
): SummaryLine {
  const ready = readySetup(snapshot);
  if (ready === null) {
    if (failedReason === null || loading) {
      return { tone: "muted", value: t("setup.pending.title"), detail: null };
    }
    const reason = t("home.summary.reason", {
      reason: t(`setup.reason.${failedReason}` as OperatorMessageKey),
    });
    const collected = snapshot?.collected_at ?? null;
    return {
      tone: "warning",
      value: t("setup.failed.title"),
      detail: collected ? `${reason} · ${t("setup.stale.title", { age: ageWords(collected, now) })}` : reason,
    };
  }
  const count = ready.checks.length;
  return {
    tone: ready.checks.some((check) => check.status === "fail")
      ? "destructive"
      : count > 0
        ? "warning"
        : "success",
    value:
      count === 0
        ? t("setup.agents.clear")
        : count === 1
          ? t("setup.agents.attentionOne")
          : t("setup.agents.attention", { count }),
    detail:
      ready.status !== "stale"
        ? null
        : ready.collected_at
          ? t("setup.stale.title", { age: ageWords(ready.collected_at, now) })
          : t("setup.stale.titleUnknown"),
  };
}

/** The architecture line: what today's commits changed in the current repository, from the map's changes layer. */
function architectureLine(
  repositoryId: string | null,
  read: ArchitectureMapRead | null,
  where: string | null,
  now: number,
): SummaryLine {
  if (repositoryId === null) return { tone: "muted", value: t("repository.select"), detail: null };
  if (read === null) return { tone: "muted", value: t("home.summary.reading"), detail: where };
  if (read.state !== "ok") {
    return {
      tone: read.reason === "architecture_map_pending" ? "muted" : "warning",
      value: t(
        `architecture.map.unavailable.${read.reason}` as OperatorMessageKey,
        read.reason === "archctx_error" ? { code: archctxCode(read) } : undefined,
      ),
      detail: where,
    };
  }
  const { map } = read;
  const detail = [where, ageWords(map.collected_at, now)].filter(Boolean).join(" · ");
  const changes = map.layers.changes;
  if (changes.state !== "ok") {
    return {
      tone: "warning",
      value:
        changes.reason === "archctx_error"
          ? t("architecture.layer.changes.archctx_error", { code: archctxCode(changes) })
          : t(`architecture.layer.changes.${changes.reason}` as OperatorMessageKey),
      detail,
    };
  }
  const commits = changes.commits.length;
  const modules = [...modulesLayerView(map, "changes").marks.values()].filter(
    (mark) => mark.tone === "change",
  ).length;
  return {
    tone: commits > 0 ? "info" : "success",
    value:
      commits === 0
        ? t("home.summary.architecture.none")
        : t("home.summary.architecture.changed", { commits, modules }),
    detail,
  };
}

/**
 * The progress line: the item that has stayed longest in its stage (of the
 * items with a stage time). An item with no stage time, such as a branch with
 * no PR yet, is still work in progress: with no timed item, the line names the
 * first such item without an age. The Today card counts the failed checks.
 */
export function progressLine(snapshot: DevActivitySnapshotV2, now: number): SummaryLine {
  if (snapshot.status === "unavailable") {
    return { tone: "warning", value: t("board.unavailable.title"), detail: t("board.unavailable.body") };
  }
  const visible = snapshot.items.filter((item) => item.hidden === null);
  const moving = visible.filter((item) => MOVING_COLUMNS.has(item.column));
  const stuck = moving
    .filter(
      (item): item is DevActivityItem & { readonly column_since: string } => item.column_since !== null,
    )
    .sort((a, b) => parseTime(a.column_since) - parseTime(b.column_since) || (a.id < b.id ? -1 : 1))[0];
  if (stuck === undefined) {
    const untimed = [...moving].sort((a, b) => (a.id < b.id ? -1 : 1))[0];
    if (untimed === undefined) {
      return { tone: "success", value: t("home.summary.progress.clear"), detail: null };
    }
    return {
      tone: "info",
      value: untimed.title,
      detail: [t(`column.${untimed.column}`), itemWhere(snapshot, untimed, untimed.repository_id)]
        .filter(Boolean)
        .join(" · "),
    };
  }
  return {
    tone: "info",
    value: stuck.title,
    detail: [
      t("home.summary.progress.stuck", {
        column: t(`column.${stuck.column}`),
        age: ageWords(stuck.column_since, now),
      }),
      itemWhere(snapshot, stuck, stuck.repository_id),
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

/** The number of visible items in each stage, in stage order. */
export function stageCounts(
  snapshot: DevActivitySnapshotV2,
): readonly { readonly column: DevActivityItem["column"]; readonly count: number }[] {
  return DEV_ACTIVITY_COLUMNS.map((column) => ({
    column,
    count: snapshot.items.filter((item) => item.hidden === null && item.column === column).length,
  }));
}

/**
 * The Today card figures from the Dev Activity snapshot: the PRs merged since local midnight and the open PRs whose
 * checks failed. Null when every repository with a GitHub remote has a failed GitHub source, because then both
 * figures are unknown.
 */
export function todayCounts(
  snapshot: DevActivitySnapshotV2,
  now: number,
): { readonly merged: number; readonly failed: number } | null {
  const github = snapshot.repositories.filter((r) => r.github !== null);
  const failedGithub = github.filter((r) => failedSources(r).some((s) => s.kind === "github"));
  if (github.length > 0 && failedGithub.length === github.length) return null;
  const since = startOfToday(now);
  return {
    merged: snapshot.items.filter(
      (item) => item.pull_request?.state === "merged" && parseTime(item.pull_request.merged_at) >= since,
    ).length,
    failed: snapshot.items.filter(
      (item) =>
        item.hidden === null && item.pull_request?.state === "open" && item.pull_request.ci === "failure",
    ).length,
  };
}

/** One figure of the Today card: its name, its value, a hairline under it. */
function TodayRow(props: { readonly id: string; readonly label: string; readonly value: string }) {
  return (
    <View testID={`home-today-${props.id}`}>
      <View class="flex-row items-baseline justify-between gap-4 py-2">
        <Text class="text-sm text-muted-foreground">{props.label}</Text>
        <Text class="shrink text-sm text-strong">{props.value}</Text>
      </View>
      <Separator />
    </View>
  );
}

export interface HomePageProps {
  readonly devActivity: DevActivitySnapshotV2 | null;
  readonly devActivityError: string | null;
  readonly setup: SetupSnapshotV2 | null;
  readonly setupLoading: boolean;
  readonly setupFailedReason: string | null;
  /** The repository of the title bar's switch; the architecture line reads its map. */
  readonly repositoryId: string | null;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly onNavigate: (next: WorkspaceLocation) => void;
  readonly readExecution?: ExecutionReader;
  readonly readArchitectureMap?: ArchitectureMapReader;
}

/**
 * The summary of the console's two cores, then the items that wait on the user
 * (oldest wait first, so the preview starts with the longest waits) and the
 * work that continues, then the stage counts and the Today card at the bottom.
 * The summary has three lines: the environment (setup checks to repair), the
 * architecture (today's changes of the current repository) and the progress
 * (where work stays). The page reads Dev Activity, the setup snapshot, the
 * architecture map cache and the execution state, and no other data.
 */
export function HomePage(props: HomePageProps) {
  const waitingExpanded = signal(false);
  const continueExpanded = signal(false);
  const executions = signal<readonly ExecutionRead[] | null>(null);
  const mapRead = signal<ArchitectureMapRead | null>(null);
  const readExecution = props.readExecution ?? fetchExecution;
  const readArchitectureMap = props.readArchitectureMap ?? fetchArchitectureMap;

  effect(() => {
    const snap = props.devActivity;
    const o = props.origin;
    const _tick = props.refreshTick;
    if (!o || !snap) return;

    const ctrl = new AbortController();
    void Promise.all(snap.repositories.map((r) => readExecution(o, r.repository_id, ctrl.signal)))
      .then((rows) => {
        if (!ctrl.signal.aborted) executions.set(rows);
      })
      .catch(() => {});
    return () => ctrl.abort();
  });

  effect(() => {
    const o = props.origin;
    const id = props.repositoryId;
    const _tick = props.refreshTick;
    mapRead.set(null);
    if (!o || id === null) return;

    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    // A pending map reads again, as the Architecture page does, until the server has collected it.
    const loadOnce = () => {
      void readArchitectureMap(o, id, ctrl.signal)
        .then((read) => {
          if (ctrl.signal.aborted) return;
          mapRead.set(read);
          if (read.state === "unavailable" && read.reason === "architecture_map_pending") {
            timer = setTimeout(loadOnce, ARCHITECTURE_MAP_PENDING_RETRY_MS);
          }
        })
        .catch(() => {});
    };
    loadOnce();
    return () => {
      ctrl.abort();
      if (timer !== null) clearTimeout(timer);
    };
  });

  const now = () => Date.now();
  const lead = computed(() => t(greetingKey(now())));
  const environment = computed(() =>
    environmentLine(props.setup, props.setupLoading, props.setupFailedReason, now()),
  );
  const architecture = computed(() =>
    architectureLine(
      props.repositoryId,
      mapRead(),
      props.repositoryId !== null && props.devActivity
        ? repositoryLabel(props.devActivity.repositories, props.repositoryId)
        : null,
      now(),
    ),
  );

  return (
    <Scroll testID="home-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <If
        when={props.devActivity}
        else={
          <If
            when={props.devActivityError}
            else={<Spinner label={t("board.loading.title")} />}
          >
            <View class="gap-4">
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Icon name="house" class="size-5 text-muted-foreground" />
                  </EmptyMedia>
                  <EmptyTitle>{t("board.unreachable.title")}</EmptyTitle>
                  <EmptyDescription>{t("board.unreachable.body")}</EmptyDescription>
                </EmptyHeader>
              </Empty>
              <View class="w-full max-w-md self-center">
                <CommandLine command="rh operator serve" />
              </View>
            </View>
          </If>
        }
      >
        {(ready) => {
          const waiting = () => ready().attention;
          const continuing = () => {
            const subjects = new Set(waiting().map((r) => r.subject_id));
            return ready()
              .items.filter(
                (item) =>
                  item.hidden === null &&
                  (item.column === "building" || item.column === "verifying") &&
                  !subjects.has(item.id),
              )
              .sort(
                (a, b) =>
                  parseTime(b.pull_request?.updated_at) - parseTime(a.pull_request?.updated_at) ||
                  (a.id < b.id ? -1 : 1),
              );
          };

          const hasTrouble = () =>
            Boolean(props.devActivityError) ||
            ready().repositories.some((r) => failedSources(r).length > 0);
          const today = () => todayCounts(ready(), now());

          return (
            <View class="gap-5">
              <If when={props.devActivityError}>
                {(err) => (
                  <Alert variant="warning">
                    <AlertTitle>{t("board.refreshFailed.title")}</AlertTitle>
                    <AlertDescription>{err()}</AlertDescription>
                  </Alert>
                )}
              </If>

              <View class="flex-row items-center justify-between gap-4">
                <Text
                  role="header"
                  class="text-2xl font-semibold text-strong flex-1 min-w-0"
                  style={{ fontFamily: FONT_DISPLAY }}
                >
                  {waiting().length > 0
                    ? t("home.waiting", { greeting: lead(), count: waiting().length })
                    : t("home.clear", { greeting: lead() })}
                </Text>
                <Mascot name={hasTrouble() ? "cloud-off" : "buddy-happy"} size={64} />
              </View>

              <Card testID="home-summary" size="sm" class="gap-0">
                <SummaryRow
                  id="environment"
                  line={environment()}
                  page="nav.environment"
                  onOpen={() => props.onNavigate({ workspace: "environment", module: null, item: null })}
                />
                <SummaryRow
                  id="architecture"
                  line={architecture()}
                  page="nav.architecture"
                  onOpen={() => props.onNavigate({ workspace: "architecture", module: null, item: null })}
                />
                <SummaryRow
                  id="progress"
                  line={progressLine(ready(), now())}
                  page="nav.board"
                  onOpen={() => props.onNavigate({ workspace: "board", module: null, item: null })}
                />
              </Card>

              <Card size="sm" class="gap-3">
                <CardHeader
                  action={<Badge variant={waiting().length > 0 ? "default" : "secondary"}>{String(waiting().length)}</Badge>}
                >
                  <CardTitle>{t("attention.title")}</CardTitle>
                </CardHeader>
                <If
                  when={waiting().length > 0}
                  else={<Text class="text-sm text-muted-foreground">{t("attention.empty")}</Text>}
                >
                  <View class="gap-1">
                    <Each
                      of={waitingExpanded() ? waiting() : waiting().slice(0, WAITING_PREVIEW)}
                      key={(row) => `${row.kind}:${row.subject_id}`}
                    >
                      {(row) => {
                        const linked = () => attentionItem(ready(), row());
                        const owner = () =>
                          linked() ? itemOwner(executions(), linked()!) : null;
                        return (
                          <View class="py-2.5 flex-row flex-wrap items-center justify-between gap-3">
                            <View class="flex-row items-start gap-2.5 flex-1 min-w-60">
                              <View class="pt-0.5">
                                <StatusMark tone="accent" />
                              </View>
                              <View class="flex-1 min-w-0 gap-0.5">
                                <Text class="text-sm font-medium text-strong">
                                  {row().summary}
                                </Text>
                                <Text class="text-xs text-muted-foreground">
                                  {`${t(`attention.kind.${row().kind}`)} · ${itemWhere(
                                    ready(),
                                    linked(),
                                    row().repository_id,
                                  )}`}
                                </Text>
                              </View>
                            </View>
                            <View class="flex-row items-center gap-3 shrink-0">
                              <Text class="text-xs text-muted-foreground">
                                {owner()?.state === "verified"
                                  ? ownerAgents((owner() as Extract<ReturnType<typeof itemOwner>, { state: "verified" }>).tasks)
                                  : t("home.agentUnknown")}
                              </Text>
                              <Text class="font-mono text-xs text-muted-foreground">
                                {ageWords(row().waiting_since, now())}
                              </Text>
                              <Button
                                size="sm"
                                variant="ghost"
                                onPress={() =>
                                  props.onNavigate({
                                    workspace: "board",
                                    module: null,
                                    item: `office/${row().repository_id}`,
                                  })
                                }
                              >
                                {t("nav.board")}
                              </Button>
                              <If when={row().url}>
                                {(url) => <ExternalLink href={url()!} label={t("attention.openLink")} />}
                              </If>
                            </View>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                  <If when={waiting().length > WAITING_PREVIEW}>
                    <Button size="sm" variant="ghost" class="self-start" onPress={() => waitingExpanded.set(!waitingExpanded())}>
                      {waitingExpanded()
                        ? t("attention.less")
                        : t("attention.more", { count: waiting().length - WAITING_PREVIEW })}
                    </Button>
                  </If>
                </If>
              </Card>

              <Card size="sm" class="gap-3">
                <CardHeader action={<Badge variant="secondary">{String(continuing().length)}</Badge>}>
                  <CardTitle>{t("home.continue")}</CardTitle>
                </CardHeader>
                <If
                  when={continuing().length > 0}
                  else={<Text class="text-sm text-muted-foreground">{t("board.empty.title")}</Text>}
                >
                  <View class="gap-1">
                    <Each
                      of={continueExpanded() ? continuing() : continuing().slice(0, CONTINUE_PREVIEW)}
                      key={(item) => item.id}
                    >
                      {(item) => (
                        <View class="py-2.5 flex-row items-center justify-between gap-3">
                          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                            <StatusMark tone="info" />
                            <View class="flex-1 min-w-0">
                              <Text class="text-sm font-medium text-strong">{item().title}</Text>
                              <Text class="text-xs text-muted-foreground">
                                {itemWhere(ready(), item(), item().repository_id)}
                              </Text>
                            </View>
                          </View>
                          <View class="flex-row items-center gap-2 shrink-0">
                            <Badge variant="outline">{t(`column.${item().column}`)}</Badge>
                            <Button
                              size="sm"
                              variant="ghost"
                              onPress={() =>
                                props.onNavigate({
                                  workspace: "board",
                                  module: null,
                                  item: `office/${item().repository_id}`,
                                })
                              }
                            >
                              {t("nav.board")}
                            </Button>
                          </View>
                        </View>
                      )}
                    </Each>
                  </View>
                  <If when={continuing().length > CONTINUE_PREVIEW}>
                    <Button size="sm" variant="ghost" class="self-start" onPress={() => continueExpanded.set(!continueExpanded())}>
                      {continueExpanded()
                        ? t("attention.less")
                        : t("attention.more", { count: continuing().length - CONTINUE_PREVIEW })}
                    </Button>
                  </If>
                </If>
              </Card>

              <View testID="home-stages" class="gap-2">
                <Text class="text-xs font-semibold text-muted-foreground">
                  {t("board.columns")}
                </Text>
                <View class="flex-row flex-wrap gap-2.5">
                  <Each of={stageCounts(ready())} key={(stage) => stage.column}>
                    {(stage) => (
                      <Card testID={`home-stage-${stage().column}`} size="xs" class="flex-1 min-w-36 gap-1">
                        <Text class="text-xs text-muted-foreground">{t(`column.${stage().column}`)}</Text>
                        <Text class="font-mono text-xl font-semibold text-strong">{String(stage().count)}</Text>
                      </Card>
                    )}
                  </Each>
                </View>
              </View>

              <Card testID="home-today" size="sm" class="gap-2.5">
                <CardHeader>
                  <CardTitle>{t("home.today")}</CardTitle>
                </CardHeader>
                <TodayRow
                  id="merged"
                  label={t("home.today.merged")}
                  value={
                    today() === null
                      ? t("home.today.unavailable")
                      : t("home.today.mergedCount", { count: today()!.merged })
                  }
                />
                <TodayRow
                  id="failed"
                  label={t("home.today.failed")}
                  value={
                    today() === null
                      ? t("home.today.unavailable")
                      : t("home.today.failedCount", { count: today()!.failed })
                  }
                />
              </Card>
            </View>
          );
        }}
      </If>
    </Scroll>
  );
}
