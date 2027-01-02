import { computed, effect, Scroll, signal, Text, View } from "nsh";
import {
  boardRepository,
  boardRepositoryLocation,
  boardLocation,
  boardPlace,
  type BoardPlace,
  type WorkspaceLocation,
} from "../../api/location";
import {
  ageWords,
} from "../../api/reads";
import type { BoardItemV1, BoardPullRequestV1, BoardV1 } from "@rh/core/board/board-contract";
import { joinBoardParents, type BoardParentV1 } from "@rh/core/board/board-snapshot/parents";
import { primaryPullRequest } from "@rh/core/board/pull-requests";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { t, type OperatorMessageKey } from "../../i18n";
import { PageHeader } from "../../components/PageHeader";
import { CommandLine } from "../../components/CommandLine";
import { ExternalLink } from "../../components/ExternalLink";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Input,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemSeparator,
  ItemTitle,
  Spinner,
  StatusIcon,
  Tabs,
  TabsList,
  TabsTrigger,
  type BadgeVariant,
  type StatusTone,
} from "../../ui";
import { QuestionsSection } from "../questions/QuestionsSection";
import type { HomeView } from "../home/home-view";
import type { QuestionFeedView } from "../questions/question-feed";
import {
  BOARD_STAGES,
  boardListRepository,
  fetchBoard,
  fetchBoardParents,
  fetchBoardSeats,
  pollBoardCache,
  itemHoldState,
  itemSeatUnknown,
  itemStage,
  itemTerminals,
  shippedToday,
  type BoardParentsReason,
  type BoardParentsRead,
  type BoardRead,
  type BoardRepositoryOption,
  type BoardSeatsRead,
  type BoardStage,
} from "./board-api";
import { TaskMap, TaskMapTabs, type TaskMapMode } from "./TaskMap";
import { TaskDrawer } from "./TaskDrawer";
import { FactoryLine } from "./FactoryLine";
import { FactoryLive } from "./FactoryLive";

const INFLIGHT_PREVIEW = 4;
const SKILL_UPDATE_COMMAND = "rh update";
type BoardTab = "all" | Exclude<BoardStage, "closed">;

const STAGE_TONE: Readonly<Record<BoardStage, StatusTone>> = {
  building: "info",
  verifying: "warning",
  ready: "success",
  closed: "muted",
};

const STAGE_BADGE: Readonly<Record<BoardStage, BadgeVariant>> = {
  building: "info",
  verifying: "warning",
  ready: "success",
  closed: "secondary",
};

/** A centered empty or failed state of the board, with the board's icon. */
function BoardEmpty(props: { readonly title: string; readonly body: string }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon name="square-kanban" class="size-5 text-muted-foreground" />
        </EmptyMedia>
        <EmptyTitle>{props.title}</EmptyTitle>
        <EmptyDescription>{props.body}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function pullRequestLabel(pr: BoardPullRequestV1 | null): string {
  if (pr === null) return t("board.pr.none");
  if (pr.state === "merged") return t("board.pr.merged", { number: pr.number });
  return t(pr.is_draft ? "board.pr.draft" : "board.pr.open", { number: pr.number });
}

function rowTime(item: BoardItemV1, pr: BoardPullRequestV1 | null): string | null {
  if (pr !== null) return pr.head_committed_at;
  return item.claim_status.status_kind === "observed"
    ? item.claim_status.created_at
    : null;
}

/** One source banner for a seats read that ended `unavailable`: the parents stay readable without seats. */
function SeatsUnavailableBanner(props: { readonly reason: BoardParentsReason }) {
  return (
    <Alert variant="warning">
      <AlertTitle>{t("board.seats.unavailable.title")}</AlertTitle>
      <AlertDescription>{t(`board.reason.${props.reason}` as OperatorMessageKey)}</AlertDescription>
      <CommandLine command={SKILL_UPDATE_COMMAND} />
    </Alert>
  );
}

export interface BoardPageProps {
  readonly locationItem: string | null;
  readonly repositories: readonly OperatorRepositoryV1[];
  readonly selectedRepoId: string | null;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly questions: QuestionFeedView;
  readonly home?: HomeView;
  readonly onFactoryLiveActive?: (active:boolean)=>void;
  readonly onOpen: (next: WorkspaceLocation) => void;
  readonly initialParents?: BoardParentsRead;
  readonly initialSeats?: BoardSeatsRead;
  readonly initialBoard?: BoardRead;
}

export function BoardPage(props: BoardPageProps) {
  return (
    <If when={props.locationItem === "replay"} else={<LiveBoardPage {...props} />}>
      <RecordedBoardPage {...props} />
    </If>
  );
}

/** This is a distinct Home destination, not a mode of the live factory. */
function RecordedBoardPage(props: BoardPageProps) {
  const campus = signal(false);
  const repositories = computed(() => props.repositories.map(r => ({ id: r.repository_id, label: r.display_name || r.repository_id })));
  const selected = computed(() => boardListRepository(repositories(), props.selectedRepoId));
  return (
    <Scroll testID="board-replay-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <PageHeader title={t("factory.mode.replay")} actions={<Button testID="replay-home" variant="outline" size="sm"
        onPress={() => props.onOpen({ workspace: "home", module: null, item: null })}>{t("factory.replay.home")}</Button>} />
      <Tabs value={campus() ? "campus" : "line"} onValueChange={next => campus.set(next === "campus")}>
        <TabsList accessibilityLabel={t("board.view.label")}>
          <TabsTrigger value="campus" testID="board-view-campus">{t("board.view.campus")}</TabsTrigger>
          <TabsTrigger value="line" testID="board-view-line">{t("board.view.line")}</TabsTrigger>
        </TabsList>
      </Tabs>
      <If when={selected() !== null} else={<BoardEmpty title={t("home.problem.none")} body={t("home.problem.none.body")} />}>
        <FactoryLine origin={props.origin} repositoryId={selected()} repositories={repositories()} campus={campus()} onLine={() => campus.set(false)} />
      </If>
    </Scroll>
  );
}

function LiveBoardPage(props: BoardPageProps) {
  const parentQuery = signal("");
  const mapMode = signal<TaskMapMode>("list");
  const boardTab = signal<BoardTab>("all");
  const boardQuery = signal("");
  const inflightExpanded = signal(false);
  const shippedOpen = signal(false);
  const view = signal<"list" | "line" | "campus">("list");

  const parentsRead = signal<{ readonly key: string; readonly read: BoardParentsRead } | null>(
    null,
  );
  const seatsRead = signal<{ readonly key: string; readonly read: BoardSeatsRead } | null>(
    null,
  );
  const boardRead = signal<{ readonly key: string; readonly read: BoardRead } | null>(
    null,
  );
  const place = computed<BoardPlace | null>(() => boardPlace(props.locationItem));
  // One Home feed changes cadence only while a current-facts Factory view is visible.
  effect(() => {
    props.onFactoryLiveActive?.(place() === null && view() !== "list");
    return () => props.onFactoryLiveActive?.(false);
  });

  const repoOptions = computed<readonly BoardRepositoryOption[]>(() =>
    props.repositories.map((r) => ({
      id: r.repository_id,
      label: r.display_name || r.repository_id,
    })),
  );
  const listRepository = computed(() =>
    boardRepository(props.locationItem) ?? boardListRepository(repoOptions(), props.selectedRepoId),
  );
  const activeRepoId = computed(
    () => place()?.repository_id ?? listRepository(),
  );

  // Effects for Parents + Seats
  effect(() => {
    const o = props.origin;
    const rid = activeRepoId();
    const _tick = props.refreshTick;
    if (!o || !rid || (props.initialParents && props.initialSeats)) {
      return;
    }
    return pollBoardCache((signal) => {
      void fetchBoardParents(o, rid, signal).then((res) => {
        if (!signal.aborted) parentsRead.set({ key: rid, read: res });
      });
      void fetchBoardSeats(o, rid, signal).then((res) => {
        if (!signal.aborted) seatsRead.set({ key: rid, read: res });
      });
    });
  });

  const curParents = computed<BoardParentsRead | null>(() => {
    if (props.initialParents) return props.initialParents;
    const rid = activeRepoId();
    const cur = parentsRead();
    return cur && cur.key === rid ? cur.read : null;
  });
  const curSeats = computed<BoardSeatsRead | null>(() => {
    if (props.initialSeats) return props.initialSeats;
    const rid = activeRepoId();
    const cur = seatsRead();
    return cur && cur.key === rid ? cur.read : null;
  });

  const activeBoardTarget = computed<{ readonly repository_id: string; readonly parent: number } | null>(() => {
    const p = place();
    return p === null ? null : { repository_id: p.repository_id, parent: p.parent };
  });

  // Effect for active Board
  effect(() => {
    const o = props.origin;
    const sub = activeBoardTarget();
    const _tick = props.refreshTick;
    if (!o || !sub || props.initialBoard) return;
    const key = `${sub.repository_id}#${sub.parent}`;
    return pollBoardCache((signal) => {
      void fetchBoard(o, sub, signal).then((res) => {
        if (!signal.aborted) boardRead.set({ key, read: res });
      });
    });
  });

  // TaskDrawer reads the active board.
  const activeBoard = computed<BoardV1 | null>(() => {
    if (props.initialBoard?.state === "ok") return props.initialBoard.board;
    const sub = activeBoardTarget();
    const b = boardRead();
    if (!sub || !b || b.key !== `${sub.repository_id}#${sub.parent}`) return null;
    return b.read.state === "ok" ? b.read.board : null;
  });
  const drawerItem = computed<BoardItemV1 | null>(() => {
    const b = activeBoard();
    const p = place();
    if (!b || !p || p.issue === null) return null;
    return b.items.find((item) => item.number === p.issue) ?? null;
  });
  const seatsUnavailable = computed<BoardParentsReason | null>(() => {
    const s = curSeats();
    return s?.state === "unavailable" ? s.reason : null;
  });

  // `seats: null` marks a parent whose seats were not read; no count is synthesized.
  const joinedParents = computed<readonly (BoardParentV1 & { readonly seats: number | null })[]>(() => {
    const p = curParents();
    const s = curSeats();
    if (!p || p.state !== "ok" || !s || s.state === "pending") return [];
    const rows =
      s.state === "ok"
        ? joinBoardParents(p.list, s.seats).parents
        : p.list.parents.map((parent) => ({ ...parent, seats: null }));
    const q = parentQuery().trim().toLowerCase();
    const num = q.replace(/^#/u, "");
    return rows.filter((row) => {
      if (q === "") return true;
      return (
        (/^[0-9]+$/u.test(num) && String(row.number).startsWith(num)) ||
        row.title.toLowerCase().includes(q)
      );
    });
  });

  // Home owns the already-read BBS owner waits. Do not infer them from CI, review or idle terminals.
  const waits = () => props.home?.waits.filter(wait => wait.repository === activeRepoId()) ?? [];
  const now = () => Date.now();
  return (
    <Scroll testID="board-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <PageHeader title={t("nav.board")} />

      <QuestionsSection repositoryId={activeRepoId()} questions={props.questions} />
      <If when={waits().length > 0}>
        <Button testID="board-owner-waits" variant="secondary"
          onPress={() => props.onOpen({ workspace: "home", module: null, item: null })}>
          {t("home.known", { count: waits().length })}
        </Button>
      </If>

      <If when={place() === null}>
        <Tabs value={view()} onValueChange={(next) => view.set(next === "campus" || next === "line" ? next : "list")}>
          <TabsList accessibilityLabel={t("board.view.label")}>
            <TabsTrigger value="list">{t("board.view.list")}</TabsTrigger>
            <TabsTrigger value="campus" testID="board-view-campus">{t("board.view.campus")}</TabsTrigger>
            <TabsTrigger value="line" testID="board-view-line">{t("board.view.line")}</TabsTrigger>
          </TabsList>
        </Tabs>
      </If>

      <If when={place() === null && view() !== "list"}>
        <FactoryLive campus={view() === "campus"} repositoryId={listRepository()} repositories={repoOptions()} home={props.home} seats={curSeats()}
          onLine={id => { props.onOpen(boardRepositoryLocation(id)); view.set("line"); }} />
      </If>

      <If when={place() === null && view() === "list"}>
        <View class="gap-4">
          <View class="flex-row flex-wrap items-center justify-between gap-3">
            <Text class="text-lg font-semibold text-foreground">{t("board.subject.title")}</Text>
            <View class="flex-row flex-wrap items-center gap-2">
              <Input
                testID="board-parents-filter"
                autoCorrect={false}
                class="w-60"
                value={parentQuery()}
                placeholder={t("board.parents.filterPlaceholder")}
                onChange={(e) => parentQuery.set(e.value)}
              />
            </View>
          </View>

          <If
            when={listRepository()}
            else={
              <BoardEmpty title={t("board.parents.noRepository.title")} body={t("board.parents.noRepository.body")} />
            }
          >
            <If when={curParents() && curSeats()} else={<Spinner label={t("board.parents.loading.title")} />}>
              <If
                when={curParents()!.state === "ok"}
                else={
                  <BoardEmpty
                    title={t("board.parents.failed.title")}
                    body={t(
                      `board.reason.${
                        (curParents() as Extract<BoardParentsRead, { state: "unavailable" }>).reason
                      }` as OperatorMessageKey,
                    )}
                  />
                }
              >
                <If when={curSeats()!.state !== "pending"} else={<Spinner label={t("board.loading.title")} />}>
                  <View class="gap-4">
                    <If when={seatsUnavailable()}>
                      {(reason) => <SeatsUnavailableBanner reason={reason()} />}
                    </If>
                    <If
                      when={(curParents() as Extract<BoardParentsRead, { state: "ok" }>).list.parents.length > 0}
                      else={<BoardEmpty title={t("board.parents.empty.title")} body={t("board.parents.empty.body")} />}
                    >
                      <If
                        when={joinedParents().length > 0}
                        else={
                          <BoardEmpty
                            title={t("board.parents.noMatch.title")}
                            body={t("board.parents.noMatch.body", { query: parentQuery().trim() })}
                          />
                        }
                      >
                        <Card size="xs" class="gap-0 overflow-hidden p-0">
                          <Each of={joinedParents()} key={(p) => p.number}>
                            {(p, idx) => (
                              <View>
                                <If when={idx() > 0}>
                                  <ItemSeparator />
                                </If>
                                <Item
                                  testID={`board-parent-row-${p().number}`}
                                  size="sm"
                                  onPress={() =>
                                    props.onOpen(
                                      boardLocation({
                                        repository_id: listRepository()!,
                                        parent: p().number,
                                        issue: null,
                                      }),
                                    )
                                  }
                                >
                                  <ItemMedia>
                                    <StatusIcon
                                      tone={p().seats === null ? "unknown" : p().seats! > 0 ? "info" : "muted"}
                                    />
                                  </ItemMedia>
                                  <ItemContent class="flex-row items-center gap-2.5">
                                    <Text class="shrink-0 font-mono text-xs text-muted-foreground">
                                      {`#${p().number}`}
                                    </Text>
                                    <ItemTitle wrap>{p().title}</ItemTitle>
                                  </ItemContent>
                                  <ItemActions>
                                    <Text class="text-sm text-foreground">
                                      {`${p().sub_issues.completed}/${p().sub_issues.total}`}
                                    </Text>
                                    <If when={p().seats !== null}>
                                      <Text class="text-xs text-muted-foreground">
                                        {p().seats === 0
                                          ? t("board.parents.seatsNone")
                                          : p().seats === 1
                                            ? t("board.parents.seatsOne")
                                            : t("board.parents.seats", { count: p().seats! })}
                                      </Text>
                                    </If>
                                    <Text class="text-xs text-muted-foreground">{ageWords(p().updated_at, now())}</Text>
                                  </ItemActions>
                                </Item>
                              </View>
                            )}
                          </Each>
                        </Card>
                      </If>
                    </If>
                  </View>
                </If>
              </If>
            </If>
          </If>
        </View>
      </If>

      <If when={place() !== null}>
        <If
          when={activeBoard()}
          else={
            <If
              when={
                (props.initialBoard && props.initialBoard.state === "unavailable") ||
                (boardRead() && boardRead()!.read.state === "unavailable")
              }
              else={<Spinner label={t("board.loading.parentBody", { number: place()!.parent })} />}
            >
              <BoardEmpty
                title={t("board.failed.title", { number: place()!.parent })}
                body={t(
                  `board.reason.${
                    props.initialBoard?.state === "unavailable"
                      ? props.initialBoard.reason
                      : boardRead()?.read.state === "unavailable"
                        ? (boardRead()!.read as Extract<BoardRead, { state: "unavailable" }>)
                            .reason
                        : "unreachable"
                  }` as OperatorMessageKey,
                )}
              />
            </If>
          }
        >
          {() => {
            const b = () => activeBoard()!;
            const p = () => place()!;
            const needle = () => boardQuery().trim().toLowerCase();
            const openItems = () => b().items.filter((i) => i.state === "open");
            const matches = (item: BoardItemV1) => {
              const q = needle();
              if (!q) return true;
              const pr = primaryPullRequest(b(), item);
              return [
                item.title,
                `#${item.number}`,
                pr?.head_ref ?? "",
                pr ? `#${pr.number}` : "",
              ].some((s) => s.toLowerCase().includes(q));
            };
            const inflight = () => openItems().filter(it =>
              (boardTab() === "all" || itemStage(b(), it) === boardTab()) && matches(it));
            const shownInflight = () =>
              inflightExpanded() ? inflight() : inflight().slice(0, INFLIGHT_PREVIEW);
            const shipped = () => shippedToday(b(), now());
            const drawerOrder = inflight;

            return (
              <View class="gap-4">
                <View class="flex-row flex-wrap items-center justify-between gap-3">
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Text class="text-lg font-semibold text-foreground">
                      {t("board.parent", { number: b().parent.number })}
                    </Text>
                    <ExternalLink href={b().parent.url} label={b().parent.title} />
                    <Text class="text-xs text-muted-foreground">{b().repository}</Text>
                  </View>
                  <TaskMapTabs mode={mapMode()} onChange={mode => mapMode.set(mode)} />
                  <Button size="sm" variant="ghost" onPress={() => props.onOpen(boardRepositoryLocation(p().repository_id))}>
                    {t("board.subject.title")}
                  </Button>
                </View>

                <View class="flex-row flex-wrap items-center justify-between gap-3">
                  <Tabs
                    value={boardTab()}
                    onValueChange={(next) => {
                      boardTab.set(next as BoardTab);
                      inflightExpanded.set(false);
                    }}
                  >
                    <TabsList>
                      <TabsTrigger value="all">{`${t("board.tab.all")} (${openItems().length})`}</TabsTrigger>
                      {BOARD_STAGES.map((st) => (
                        <TabsTrigger value={st}>
                          {`${t(`board.stage.${st}` as OperatorMessageKey)} (${
                            openItems().filter((it) => itemStage(b(), it) === st).length
                          })`}
                        </TabsTrigger>
                      ))}
                    </TabsList>
                  </Tabs>
                  <Input
                    testID="board-search-input"
                    autoCorrect={false}
                    class="w-64"
                    value={boardQuery()}
                    placeholder={t("board.searchPlaceholder")}
                    onChange={(e) => boardQuery.set(e.value)}
                  />
                </View>

                <If when={mapMode() !== "list" && drawerOrder().length > 0}>
                  <TaskMap
                    mode={mapMode() === "workflow" ? "workflow" : "whiteboard"}
                    board={b()}
                    items={drawerOrder()}
                    selected={p().issue}
                    onOpen={issue => props.onOpen(boardLocation({ ...p(), issue }))}
                  />
                </If>

                <If when={inflight().length > 0}>
                  <Card size="xs" class="gap-0 overflow-hidden p-0">
                    <View class="flex-row items-center justify-between px-4 py-3">
                      <Text class="text-base font-semibold text-foreground">{t("board.inflight.title")}</Text>
                      <Badge variant="secondary">{String(inflight().length)}</Badge>
                    </View>
                    <Each of={shownInflight()} key={(it) => it.number}>
                      {(it) => {
                        const pr = () => primaryPullRequest(b(), it());
                        const st = () => itemStage(b(), it());
                        const term = () => itemTerminals(b(), it())[0] ?? null;
                        const at = () => rowTime(it(), pr());
                        const hold = () => itemHoldState(b(), it());
                        return (
                          <View>
                            <ItemSeparator />
                            <Item
                              testID={`board-item-row-${it().number}`}
                              size="sm"
                              onPress={() => props.onOpen(boardLocation({ ...p(), issue: it().number }))}
                            >
                              <ItemMedia>
                                <StatusIcon tone={STAGE_TONE[st()]} />
                              </ItemMedia>
                              <ItemContent>
                                <ItemTitle wrap>{it().title}</ItemTitle>
                                <ItemDescription class="text-xs">
                                  {`${b().repository}#${it().number} · ${pullRequestLabel(pr())}`}
                                </ItemDescription>
                              </ItemContent>
                              <ItemActions>
                                <Badge variant={STAGE_BADGE[st()]}>
                                  {t(`board.stage.${st()}` as OperatorMessageKey)}
                                </Badge>
                                <If when={hold() !== "none"}>
                                  <Badge variant="warning">{t(hold() === "held" ? "board.hold.held" : "board.hold.unknown")}</Badge>
                                </If>
                                <If when={it().blocked_by.some(blocker => blocker.state === "open")}>
                                  <Badge variant="warning">{t("board.drawer.blockedBy")}</Badge>
                                </If>
                                <Text class="text-xs text-muted-foreground">
                                  {term() ? term()!.name ?? term()!.seat : t(itemSeatUnknown(b()) ? "board.seat.unknown" : "board.seat.none")}
                                </Text>
                                <If when={at()}>
                                  {(tm) => <Text class="text-xs text-muted-foreground">{ageWords(tm(), now())}</Text>}
                                </If>
                              </ItemActions>
                            </Item>
                          </View>
                        );
                      }}
                    </Each>
                    <If when={inflight().length > INFLIGHT_PREVIEW}>
                      <ItemSeparator />
                      <Button
                        size="sm"
                        variant="ghost"
                        class="self-stretch"
                        onPress={() => inflightExpanded.set(!inflightExpanded())}
                      >
                        {inflightExpanded()
                          ? t("board.inflight.less", { count: INFLIGHT_PREVIEW })
                          : t("board.inflight.more", { count: inflight().length - INFLIGHT_PREVIEW })}
                      </Button>
                    </If>
                  </Card>
                </If>

                <If when={inflight().length === 0}>
                  <BoardEmpty title={t("board.empty.title")} body={t("board.empty.parentBody")} />
                </If>

                <If when={shipped().length > 0}>
                  <View class="gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      class="self-start"
                      expanded={shippedOpen()}
                      onPress={() => shippedOpen.set(!shippedOpen())}
                    >
                      <Icon name={shippedOpen() ? "chevron-down" : "chevron-right"} />
                      {t("board.shipped", { count: shipped().length })}
                    </Button>
                    <If when={shippedOpen()}>
                      <Card size="xs" class="gap-0 overflow-hidden p-0">
                        <Each of={shipped()} key={(pr) => pr.number}>
                          {(pr, idx) => (
                            <View>
                              <If when={idx() > 0}>
                                <ItemSeparator />
                              </If>
                              <Item size="sm">
                                <ItemMedia>
                                  <StatusIcon tone="muted" />
                                </ItemMedia>
                                <ItemContent>
                                  <ItemTitle wrap>
                                    {b().items.find((it) => pr().closes.includes(it.number))?.title ?? pr().head_ref}
                                  </ItemTitle>
                                </ItemContent>
                                <ItemActions>
                                  <ExternalLink href={pr().url} label={`#${pr().number}`} />
                                </ItemActions>
                              </Item>
                            </View>
                          )}
                        </Each>
                      </Card>
                    </If>
                  </View>
                </If>

                <TaskDrawer
                  board={b()}
                  item={drawerItem()}
                  issue={p().issue}
                  order={drawerOrder()}
                  place={p()}
                  onOpen={props.onOpen}
                />
              </View>
            );
          }}
        </If>
      </If>
    </Scroll>
  );
}
