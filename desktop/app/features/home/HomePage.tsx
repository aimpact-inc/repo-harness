import { computed, effect, Scroll, signal, Text, View } from "nsh";
import {
  DEV_ACTIVITY_COLUMNS,
  type DevActivityItem,
  type DevActivitySnapshotV2,
} from "@rh/core/dev-activity/types";
import type { WorktreesSnapshot } from "@rh/core/public-projections/worktrees";
import type { WorkspaceLocation } from "../../api/location";
import {
  ageWords,
  attentionItem,
  failedSources,
  fetchCiRepairs,
  fetchExecution,
  itemOwner,
  ownerAgents,
  repositoryLabel,
  truncatedCategories,
  type CiRepairsRead,
  type ExecutionRead,
} from "../../api/reads";
import { t } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardAction,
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
import { StatusMark } from "../../components/StatusMark";
import { reclaimableSpace, spaceWords } from "../worktrees/worktrees-api";

const WAITING_PREVIEW = 5;
const CONTINUE_PREVIEW = 4;
const TODAY_PREVIEW = 3;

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

function githubGaps(snapshot: DevActivitySnapshotV2) {
  const github = snapshot.repositories.filter((r) => r.github !== null);
  const failed = github.filter((r) => failedSources(r).some((s) => s.kind === "github"));
  const mergedDropped = github.filter((r) =>
    r.sources.some((s) => s.kind === "github" && (truncatedCategories(s)?.includes("merged") ?? false)),
  );
  return {
    github,
    failed,
    mergedDropped,
    allFailed: github.length > 0 && failed.length === github.length,
  };
}

/** One figure of the Today card: its name, its value, a hairline under it. */
function TodayRow(props: { readonly label: string; readonly value: string; readonly mono?: boolean }) {
  return (
    <View>
      <View class="flex-row items-baseline justify-between gap-4 py-2">
        <Text class="text-sm text-muted-foreground">{props.label}</Text>
        <Text class={`shrink text-sm text-strong ${props.mono ? "font-mono" : ""}`}>{props.value}</Text>
      </View>
      <Separator />
    </View>
  );
}

export interface HomePageProps {
  readonly devActivity: DevActivitySnapshotV2 | null;
  readonly devActivityError: string | null;
  readonly worktrees: WorktreesSnapshot | null;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly onNavigate: (next: WorkspaceLocation) => void;
}

export function HomePage(props: HomePageProps) {
  const waitingExpanded = signal(false);
  const continueExpanded = signal(false);
  const repairs = signal<readonly CiRepairsRead[] | null>(null);
  const executions = signal<readonly ExecutionRead[] | null>(null);

  effect(() => {
    const snap = props.devActivity;
    const o = props.origin;
    const _tick = props.refreshTick;
    if (!o || !snap) return;

    const githubIds = snap.repositories
      .filter((r) => r.github !== null)
      .map((r) => r.repository_id);
    const repoIds = snap.repositories.map((r) => r.repository_id);

    const ctrl = new AbortController();
    void Promise.all(githubIds.map((id) => fetchCiRepairs(o, id, ctrl.signal)))
      .then((rows) => {
        if (!ctrl.signal.aborted) repairs.set(rows);
      })
      .catch(() => {});

    void Promise.all(repoIds.map((id) => fetchExecution(o, id, ctrl.signal)))
      .then((rows) => {
        if (!ctrl.signal.aborted) executions.set(rows);
      })
      .catch(() => {});

    return () => ctrl.abort();
  });

  const now = () => Date.now();
  const lead = computed(() => t(greetingKey(now())));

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

          const openPrs = () =>
            ready().items.filter(
              (item) => item.hidden === null && item.pull_request?.state === "open",
            );

          const gaps = () => githubGaps(ready());
          const mergedToday = () => {
            const since = startOfToday(now());
            return ready().items.filter(
              (item) =>
                item.pull_request?.state === "merged" &&
                parseTime(item.pull_request.merged_at) >= since,
            );
          };
          const failedChecks = () =>
            ready().items.filter(
              (item) =>
                item.hidden === null &&
                item.pull_request?.state === "open" &&
                item.pull_request.ci === "failure",
            );
          const repairIssues = () =>
            repairs()?.flatMap((r) => (r.state === "ok" ? r.issues : [])) ?? [];

          return (
            <View class="gap-5">
              <If when={ready().status === "unavailable"}>
                <Alert variant="warning">
                  <AlertTitle>{t("board.unavailable.title")}</AlertTitle>
                  <AlertDescription>{t("board.unavailable.body")}</AlertDescription>
                </Alert>
              </If>

              <If when={props.devActivityError}>
                {(err) => (
                  <Alert variant="warning">
                    <AlertTitle>{t("board.refreshFailed.title")}</AlertTitle>
                    <AlertDescription>{err()}</AlertDescription>
                    <Button
                      size="sm"
                      variant="outline"
                      class="mt-1 self-start"
                      onPress={() =>
                        props.onNavigate({ workspace: "system", module: null, item: null })
                      }
                    >
                      {t("home.systemLink")}
                    </Button>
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

              <View class="gap-2">
                <Text class="text-xs font-semibold text-muted-foreground uppercase">
                  {t("board.columns")}
                </Text>
                <View class="flex-row flex-wrap gap-2.5">
                  {DEV_ACTIVITY_COLUMNS.map((column) => (
                    <Card size="xs" class="flex-1 min-w-36 gap-1">
                      <Text class="text-xs text-muted-foreground">
                        {t(`column.${column}`)}
                      </Text>
                      <Text class="font-mono text-xl font-semibold text-strong">
                        {String(
                          ready().items.filter(
                            (item) => item.hidden === null && item.column === column,
                          ).length,
                        )}
                      </Text>
                    </Card>
                  ))}
                </View>
              </View>

              <Card size="sm" class="gap-3">
                <CardHeader>
                  <CardTitle>{t("attention.title")}</CardTitle>
                  <CardAction>
                    <Badge variant={waiting().length > 0 ? "default" : "secondary"}>{String(waiting().length)}</Badge>
                  </CardAction>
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
                            <View class="flex-row items-start gap-2.5 flex-1 min-w-0">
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
                <CardHeader>
                  <CardTitle>{t("home.continue")}</CardTitle>
                  <CardAction>
                    <Badge variant="secondary">{String(continuing().length)}</Badge>
                  </CardAction>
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

              <Card size="sm" class="gap-2.5">
                <CardHeader>
                  <CardTitle>{t("home.today")}</CardTitle>
                </CardHeader>
                <TodayRow
                  label={t("home.today.merged")}
                  value={
                    gaps().allFailed
                      ? t("home.today.unavailable")
                      : t("home.today.mergedCount", { count: mergedToday().length })
                  }
                />
                <TodayRow
                  label={t("home.today.failed")}
                  value={
                    gaps().allFailed
                      ? t("home.today.unavailable")
                      : t("home.today.failedCount", { count: failedChecks().length })
                  }
                />
                <TodayRow
                  label={t("home.today.repairs")}
                  value={
                    gaps().github.length === 0
                      ? t("home.today.notConfigured")
                      : repairs() === null
                        ? t("home.today.loading")
                        : t("home.today.repairsCount", { count: repairIssues().length })
                  }
                />
                <TodayRow
                  label={t("home.today.reclaimable")}
                  mono
                  value={
                    props.worktrees
                      ? spaceWords(reclaimableSpace(props.worktrees))
                      : t("home.today.loading")
                  }
                />
              </Card>

              <If when={openPrs().length > 0}>
                <Card size="sm" class="gap-2.5">
                  <CardHeader>
                    <CardTitle>Open Pull Requests</CardTitle>
                    <CardAction>
                      <Badge variant="secondary">{String(openPrs().length)}</Badge>
                    </CardAction>
                  </CardHeader>
                  <View class="gap-1">
                    <Each of={openPrs().slice(0, TODAY_PREVIEW * 3)} key={(item) => item.id}>
                      {(item) => (
                        <View class="py-2 flex-row items-center justify-between gap-3">
                          <View class="flex-1 min-w-0">
                            <Text class="text-sm font-medium text-strong">
                              {`#${item().pull_request?.number ?? ""} ${item().title}`}
                            </Text>
                            <Text class="text-xs text-muted-foreground">
                              {itemWhere(ready(), item(), item().repository_id)}
                            </Text>
                          </View>
                          <If when={item().pull_request?.url}>
                            {(url) => <ExternalLink href={url()!} label={t("attention.openLink")} />}
                          </If>
                        </View>
                      )}
                    </Each>
                  </View>
                </Card>
              </If>
            </View>
          );
        }}
      </If>
    </Scroll>
  );
}
