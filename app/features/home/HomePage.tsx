import { computed, effect, Scroll, signal, Text, View } from "nsh";
import {
  DEV_ACTIVITY_COLUMNS,
  type DevActivityItem,
  type DevActivitySnapshotV2,
} from "../../contracts/src/core/dev-activity/types";
import type { WorktreesSnapshot } from "../../contracts/src/core/public-projections/worktrees";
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
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  CommandLine,
  ExternalLink,
  Mascot,
  RhBadge,
  RhButton,
  RhCard,
  RhEmptyState,
  RhErrorBanner,
  RhKeyValue,
  RhSectionHeader,
  RhSpinner,
  RhStatusDot,
} from "../../ui";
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
            else={<RhSpinner label={t("board.loading.title")} />}
          >
            <View class="gap-4">
              <RhEmptyState
                icon="home"
                title={t("board.unreachable.title")}
                body={t("board.unreachable.body")}
              />
              <CommandLine command="rh operator serve" class="max-w-md self-center" />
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
                <RhErrorBanner
                  tone="warning"
                  title={t("board.unavailable.title")}
                  detail={t("board.unavailable.body")}
                />
              </If>

              <If when={props.devActivityError}>
                {(err) => (
                  <RhErrorBanner
                    tone="warning"
                    title={t("board.refreshFailed.title")}
                    detail={err()}
                    action={
                      <RhButton
                        size="sm"
                        variant="outline"
                        label={t("home.systemLink")}
                        onPress={() =>
                          props.onNavigate({ workspace: "system", module: null, item: null })
                        }
                      />
                    }
                  />
                )}
              </If>

              <View class="flex-row items-center justify-between gap-4">
                <Text
                  class="text-[22px] font-semibold text-strong flex-1 min-w-0"
                  style={{ fontFamily: FONT_DISPLAY }}
                >
                  {waiting().length > 0
                    ? t("home.waiting", { greeting: lead(), count: waiting().length })
                    : t("home.clear", { greeting: lead() })}
                </Text>
                <Mascot name={hasTrouble() ? "cloud-off" : "buddy-happy"} size={64} />
              </View>

              <View class="gap-2">
                <Text class="text-[12px] font-semibold text-muted-foreground uppercase">
                  {t("board.columns")}
                </Text>
                <View class="flex-row flex-wrap gap-2.5">
                  {DEV_ACTIVITY_COLUMNS.map((column) => (
                    <RhCard class="flex-1 min-w-36 p-3 gap-1">
                      <Text class="text-[11px] text-muted-foreground">
                        {t(`column.${column}`)}
                      </Text>
                      <Text
                        class="text-[20px] font-semibold text-strong"
                        style={{ fontFamily: FONT_MONO }}
                      >
                        {String(
                          ready().items.filter(
                            (item) => item.hidden === null && item.column === column,
                          ).length,
                        )}
                      </Text>
                    </RhCard>
                  ))}
                </View>
              </View>

              <RhCard class="gap-3">
                <RhSectionHeader
                  title={t("attention.title")}
                  right={<RhBadge tone={waiting().length > 0 ? "accent" : "neutral"} mono label={String(waiting().length)} />}
                />
                <If
                  when={waiting().length > 0}
                  else={<Text class="text-[14px] text-muted-foreground">{t("attention.empty")}</Text>}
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
                              <RhStatusDot tone="accent" />
                              <View class="flex-1 min-w-0 gap-0.5">
                                <Text class="text-[14px] font-medium text-strong">
                                  {row().summary}
                                </Text>
                                <Text class="text-[11px] text-muted-foreground">
                                  {`${t(`attention.kind.${row().kind}`)} · ${itemWhere(
                                    ready(),
                                    linked(),
                                    row().repository_id,
                                  )}`}
                                </Text>
                              </View>
                            </View>
                            <View class="flex-row items-center gap-3 shrink-0">
                              <Text class="text-[11px] text-muted-foreground">
                                {owner()?.state === "verified"
                                  ? ownerAgents((owner() as Extract<ReturnType<typeof itemOwner>, { state: "verified" }>).tasks)
                                  : t("home.agentUnknown")}
                              </Text>
                              <Text class="text-[11px] text-muted-foreground" style={{ fontFamily: FONT_MONO }}>
                                {ageWords(row().waiting_since, now())}
                              </Text>
                              <RhButton
                                size="sm"
                                variant="ghost"
                                label={t("nav.board")}
                                onPress={() =>
                                  props.onNavigate({
                                    workspace: "board",
                                    module: null,
                                    item: `office/${row().repository_id}`,
                                  })
                                }
                              />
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
                    <RhButton
                      size="sm"
                      variant="ghost"
                      label={
                        waitingExpanded()
                          ? t("attention.less")
                          : t("attention.more", { count: waiting().length - WAITING_PREVIEW })
                      }
                      onPress={() => waitingExpanded.set(!waitingExpanded())}
                    />
                  </If>
                </If>
              </RhCard>

              <RhCard class="gap-3">
                <RhSectionHeader
                  title={t("home.continue")}
                  right={<RhBadge tone="neutral" mono label={String(continuing().length)} />}
                />
                <If
                  when={continuing().length > 0}
                  else={<Text class="text-[14px] text-muted-foreground">{t("board.empty.title")}</Text>}
                >
                  <View class="gap-1">
                    <Each
                      of={continueExpanded() ? continuing() : continuing().slice(0, CONTINUE_PREVIEW)}
                      key={(item) => item.id}
                    >
                      {(item) => (
                        <View class="py-2.5 flex-row items-center justify-between gap-3">
                          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                            <RhStatusDot tone="info" />
                            <View class="flex-1 min-w-0">
                              <Text class="text-[14px] font-medium text-strong">{item().title}</Text>
                              <Text class="text-[11px] text-muted-foreground">
                                {itemWhere(ready(), item(), item().repository_id)}
                              </Text>
                            </View>
                          </View>
                          <View class="flex-row items-center gap-2 shrink-0">
                            <RhBadge tone="info" label={t(`column.${item().column}`)} />
                            <RhButton
                              size="sm"
                              variant="ghost"
                              label={t("nav.board")}
                              onPress={() =>
                                props.onNavigate({
                                  workspace: "board",
                                  module: null,
                                  item: `office/${item().repository_id}`,
                                })
                              }
                            />
                          </View>
                        </View>
                      )}
                    </Each>
                  </View>
                  <If when={continuing().length > CONTINUE_PREVIEW}>
                    <RhButton
                      size="sm"
                      variant="ghost"
                      label={
                        continueExpanded()
                          ? t("attention.less")
                          : t("attention.more", { count: continuing().length - CONTINUE_PREVIEW })
                      }
                      onPress={() => continueExpanded.set(!continueExpanded())}
                    />
                  </If>
                </If>
              </RhCard>

              <RhCard class="gap-2.5">
                <RhSectionHeader title={t("home.today")} />
                <RhKeyValue
                  label={t("home.today.merged")}
                  value={
                    gaps().allFailed
                      ? t("home.today.unavailable")
                      : t("home.today.mergedCount", { count: mergedToday().length })
                  }
                />
                <RhKeyValue
                  label={t("home.today.failed")}
                  value={
                    gaps().allFailed
                      ? t("home.today.unavailable")
                      : t("home.today.failedCount", { count: failedChecks().length })
                  }
                />
                <RhKeyValue
                  label={t("home.today.repairs")}
                  value={
                    gaps().github.length === 0
                      ? t("home.today.notConfigured")
                      : repairs() === null
                        ? t("home.today.loading")
                        : t("home.today.repairsCount", { count: repairIssues().length })
                  }
                />
                <RhKeyValue
                  label={t("home.today.reclaimable")}
                  mono
                  value={
                    props.worktrees
                      ? spaceWords(reclaimableSpace(props.worktrees))
                      : t("home.today.loading")
                  }
                />
              </RhCard>

              <If when={openPrs().length > 0}>
                <RhCard class="gap-2.5">
                  <RhSectionHeader
                    title="Open Pull Requests"
                    right={<RhBadge tone="neutral" mono label={String(openPrs().length)} />}
                  />
                  <View class="gap-1">
                    <Each of={openPrs().slice(0, TODAY_PREVIEW * 3)} key={(item) => item.id}>
                      {(item) => (
                        <View class="py-2 flex-row items-center justify-between gap-3">
                          <View class="flex-1 min-w-0">
                            <Text class="text-[14px] font-medium text-strong">
                              {`#${item().pull_request?.number ?? ""} ${item().title}`}
                            </Text>
                            <Text class="text-[11px] text-muted-foreground">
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
                </RhCard>
              </If>
            </View>
          );
        }}
      </If>
    </Scroll>
  );
}
