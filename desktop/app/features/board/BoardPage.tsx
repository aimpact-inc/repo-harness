import { computed, effect, Scroll, signal, Text, View } from "nsh";
import {
  boardHomeLocation,
  boardLayout,
  boardLocation,
  boardPlace,
  boardRoom,
  boardRoomIsLoose,
  type BoardLayout,
  type BoardPlace,
  type WorkspaceLocation,
} from "../../api/location";
import {
  ageWords,
} from "../../api/reads";
import type { BoardFindingV1 } from "@rh/core/board/attention";
import type { BoardItemV1, BoardPullRequestV1, BoardV1 } from "@rh/core/board/board-contract";
import { joinBoardParents, type BoardParentV1 } from "@rh/core/board/board-snapshot/parents";
import { primaryPullRequest } from "@rh/core/board/pull-requests";
import type { BotAccessSnapshotV1 } from "@rh/core/operator/bot-access";
import type { BbsHomeV1 } from "@rh/core/board/bbs";
import type { QuestionCardV1 } from "@rh/core/board/attention-inbox/ask-question";
import { fetchBbsHome } from "../../api/client";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY } from "../../theme/fonts";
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
import { fetchBotAccess } from "../bots/bots-api";
import { QuestionsSection } from "../questions/QuestionsSection";
import {
  BOARD_CACHE_POLL_MS,
  BOARD_STAGES,
  boardListRepository,
  evaluateBoardAttention,
  fetchBoard,
  fetchBoardParents,
  fetchBoardSeats,
  findingItem,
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
import { OfficeBack, OfficeOverviewLive, OfficeRoomLive } from "./OfficeLive";
import { activeParent, officeLit, officeRoom, type OfficeRepositoryView } from "./office-model";
import {
  OfficeSetupChecklist,
  officeSetupRows,
  officeToolingFails,
  SKILL_UPDATE_COMMAND,
} from "./OfficeSetupChecklist";
import { TaskMap, TaskMapTabs, type TaskMapMode } from "./TaskMap";
import { TaskDrawer } from "./TaskDrawer";

const INFLIGHT_PREVIEW = 4;
type BoardTab = "all" | "attention" | Exclude<BoardStage, "closed">;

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

function BoardHeader(props: {
  readonly layout: BoardLayout;
  readonly onLayoutChange: (next: BoardLayout) => void;
}) {
  return (
    <View class="gap-4">
      <View class="flex-row flex-wrap items-center gap-3">
        <Text class="text-xl font-semibold text-foreground" style={{ fontFamily: FONT_DISPLAY }}>
          {t("nav.board")}
        </Text>
        <Tabs value={props.layout} onValueChange={(next) => props.onLayoutChange(next as BoardLayout)}>
          <TabsList>
            <TabsTrigger value="office">{t("board.office.layout.office")}</TabsTrigger>
            <TabsTrigger value="list">{t("board.office.layout.list")}</TabsTrigger>
          </TabsList>
        </Tabs>
      </View>
      <ItemSeparator />
    </View>
  );
}

export interface BoardPageProps {
  readonly locationItem: string | null;
  readonly repositories: readonly OperatorRepositoryV1[];
  readonly selectedRepoId: string | null;
  readonly devActivity: DevActivitySnapshotV2 | null;
  readonly devActivityError: string | null;
  readonly repositoriesError: string | null;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly onOpen: (next: WorkspaceLocation) => void;
  /** Opens the conversation of a room's repository, which can differ from the selected one. */
  readonly onOpenConversation?: (repositoryId: string) => void;
  readonly initialParents?: BoardParentsRead;
  readonly initialSeats?: BoardSeatsRead;
  readonly initialBoard?: BoardRead;
  readonly initialBotAccess?: BotAccessSnapshotV1;
  readonly initialOfficeViews?: ReadonlyMap<string, OfficeRepositoryView>;
  /** The BBS home read that names what waits for the owner; `null` reads none. */
  readonly initialBbs?: BbsHomeV1 | null;
  readonly readBbsHome?: typeof fetchBbsHome;
  readonly initialQuestions?: readonly QuestionCardV1[];
}

export function BoardPage(props: BoardPageProps) {
  const parentQuery = signal("");
  const mapMode = signal<TaskMapMode>("list");
  const boardTab = signal<BoardTab>("all");
  const boardQuery = signal("");
  const inflightExpanded = signal(false);
  const shippedOpen = signal(false);

  const parentsRead = signal<{ readonly key: string; readonly read: BoardParentsRead } | null>(
    null,
  );
  const seatsRead = signal<{ readonly key: string; readonly read: BoardSeatsRead } | null>(
    null,
  );
  const boardRead = signal<{ readonly key: string; readonly read: BoardRead } | null>(
    null,
  );
  const botAccess = signal<BotAccessSnapshotV1 | null>(props.initialBotAccess ?? null);
  const botAccessReason = signal<string | null>(null);

  const layout = computed(() => boardLayout(props.locationItem));
  const place = computed<BoardPlace | null>(() => boardPlace(props.locationItem));
  const room = computed<string | null>(() => boardRoom(props.locationItem));

  const repoOptions = computed<readonly BoardRepositoryOption[]>(() =>
    props.repositories.map((r) => ({
      id: r.repository_id,
      label: r.display_name || r.repository_id,
    })),
  );
  const listRepository = computed(() =>
    boardListRepository(repoOptions(), props.selectedRepoId),
  );
  const activeRepoId = computed(
    () => place()?.repository_id ?? room() ?? listRepository(),
  );

  // Effects for Parents + Seats
  effect(() => {
    const o = props.origin;
    const rid = activeRepoId();
    const _tick = props.refreshTick;
    if (!o || !rid || (props.initialParents && props.initialSeats)) {
      return;
    }
    const ctrl = new AbortController();
    const run = () => {
      void fetchBoardParents(o, rid, ctrl.signal).then((res) => {
        if (!ctrl.signal.aborted) parentsRead.set({ key: rid, read: res });
      });
      void fetchBoardSeats(o, rid, ctrl.signal).then((res) => {
        if (!ctrl.signal.aborted) seatsRead.set({ key: rid, read: res });
      });
    };
    run();
    const timer = setInterval(run, BOARD_CACHE_POLL_MS);
    return () => {
      clearInterval(timer);
      ctrl.abort();
    };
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

  const officeRoomParent = computed<number | null>(() => {
    const p = place();
    if (p) return p.parent;
    if (boardRoomIsLoose(props.locationItem)) return null;
    const cp = curParents();
    const cs = curSeats();
    if (cp?.state === "ok" && cs?.state === "ok") {
      return activeParent(cp.list, cs.seats);
    }
    return null;
  });

  const activeBoardTarget = computed<{ readonly repository_id: string; readonly parent: number } | null>(() => {
    const p = place();
    if (p) return { repository_id: p.repository_id, parent: p.parent };
    const r = room();
    const rp = officeRoomParent();
    return r !== null && rp !== null ? { repository_id: r, parent: rp } : null;
  });

  // Effect for active Board
  effect(() => {
    const o = props.origin;
    const sub = activeBoardTarget();
    const _tick = props.refreshTick;
    if (!o || !sub || props.initialBoard) return;
    const key = `${sub.repository_id}#${sub.parent}`;
    const ctrl = new AbortController();
    const run = () => {
      void fetchBoard(o, sub, ctrl.signal).then((res) => {
        if (!ctrl.signal.aborted) boardRead.set({ key, read: res });
      });
    };
    run();
    const timer = setInterval(run, BOARD_CACHE_POLL_MS);
    return () => {
      clearInterval(timer);
      ctrl.abort();
    };
  });

  // Effect for Office checklist bot-access
  effect(() => {
    const o = props.origin;
    const _tick = props.refreshTick;
    if (layout() !== "office" || props.initialBotAccess || !o) return;
    const ctrl = new AbortController();
    void fetchBotAccess(o, ctrl.signal).then((res) => {
      if (ctrl.signal.aborted) return;
      if (res.state === "ok") {
        botAccess.set(res.snapshot);
        botAccessReason.set(null);
      } else {
        botAccessReason.set(res.reason);
      }
    });
    return () => ctrl.abort();
  });

  // What waits for the owner, from the BBS home read. A failed read keeps nothing, so no stale wait is shown.
  const bbs = signal<BbsHomeV1 | null>(props.initialBbs ?? null);
  effect(() => {
    const _tick = props.refreshTick;
    if (layout() !== "office" || props.initialBbs !== undefined || !props.origin) return;
    const read = props.readBbsHome ?? fetchBbsHome;
    let live = true;
    const run = () => {
      void read().then(
        (home) => {
          if (live) bbs.set(home.state === "ok" ? home.home : null);
        },
        () => {
          if (live) bbs.set(null);
        },
      );
    };
    run();
    const timer = setInterval(run, BOARD_CACHE_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  });

  // TaskDrawer reads the active board and attention.
  const activeBoard = computed<BoardV1 | null>(() => {
    if (props.initialBoard?.state === "ok") return props.initialBoard.board;
    const sub = activeBoardTarget();
    const b = boardRead();
    if (!sub || !b || b.key !== `${sub.repository_id}#${sub.parent}`) return null;
    return b.read.state === "ok" ? b.read.board : null;
  });
  const activeAttention = computed(() =>
    activeBoard() ? evaluateBoardAttention(activeBoard()!) : null,
  );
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

  const now = () => Date.now();
  const handleLayoutChange = (next: BoardLayout) => {
    if (next === layout()) return;
    const p = place();
    if (p) {
      props.onOpen(boardLocation({ ...p, layout: next }));
    } else {
      props.onOpen(boardHomeLocation(next));
    }
  };

  return (
    <Scroll testID="board-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <BoardHeader layout={layout()} onLayoutChange={handleLayoutChange} />

      <QuestionsSection origin={props.origin} repositoryId={activeRepoId()} refreshTick={props.refreshTick} />

      <If when={layout() === "office"}>
        <If
          when={room() ?? place()?.repository_id ?? null}
          else={
            <OfficeOverviewLive
              repositories={repoOptions()}
              origin={props.origin}
              refreshTick={props.refreshTick}
              bbs={bbs()}
              setup={{
                repositories: props.repositories,
                repositoriesError: props.repositoriesError,
                devActivity: props.devActivity,
                devActivityError: props.devActivityError,
                botAccess: botAccess(),
                botAccessReason: botAccessReason(),
              }}
              onOpen={props.onOpen}
              initialViews={props.initialOfficeViews}
            />
          }
        >
          {(roomRepoId) => {
            const roomRepo = () =>
              props.repositories.find((r) => r.repository_id === roomRepoId());
            const repoName = () => roomRepo()?.display_name || roomRepoId();
            // A link can name a room of a repository that is not registered. It has no conversation to open.
            const openConversation = () => {
              const open = props.onOpenConversation;
              return open === undefined || roomRepo() === undefined ? undefined : () => open(roomRepoId());
            };
            const emptySeats = {
              protocol: 1 as const,
              kind: "repo-harness.board-seats" as const,
              observed_at: "",
              repository_id: "1",
              seats: [],
            };
            const seatDoc = () => {
              const s = curSeats();
              return s?.state === "ok" ? s.seats : emptySeats;
            };
            const active = () =>
              activeBoard() && activeAttention()
                ? { board: activeBoard()!, attention: activeAttention()! }
                : null;
            const roomModel = computed(() => officeRoom(seatDoc(), active()));
            const parentList = () => {
              const list = curParents();
              return list?.state === "ok" ? list.list : null;
            };
            // Why the board of the room's parent is not there. Without a word, the desks would only lack their titles.
            const boardProblem = () => {
              if (officeRoomParent() === null) return null;
              const cur = boardRead();
              const read = props.initialBoard ?? (cur?.key === `${roomRepoId()}#${officeRoomParent()}` ? cur.read : null);
              return read?.state === "unavailable" ? read.reason : null;
            };
            const reading = () =>
              officeRoomParent() !== null && activeBoard() === null && boardProblem() === null;
            const setupRowsList = computed(() =>
              officeSetupRows(
                {
                  repositories: props.repositories,
                  repositoriesError: props.repositoriesError,
                  devActivity: props.devActivity,
                  devActivityError: props.devActivityError,
                  botAccess: botAccess(),
                  botAccessReason: botAccessReason(),
                },
                {
                  repositoryId: roomRepoId(),
                  parent: officeRoomParent(),
                  parents: curParents(),
                  seats: curSeats(),
                  plan:
                    officeRoomParent() === null
                      ? "no_parent"
                      : activeBoard()
                        ? activeBoard()!.plan
                        : "unread",
                },
              ),
            );
            return (
              <View class="gap-4">
                <If
                  when={seatsUnavailable()}
                  else={
                    <OfficeRoomLive
                      repositoryId={roomRepoId()}
                      repository={repoName()}
                      repositories={repoOptions()}
                      parent={officeRoomParent()}
                      parents={parentList()}
                      seats={curSeats()?.state === "ok" ? (curSeats() as Extract<BoardSeatsRead, { state: "ok" }>).seats : null}
                      active={active()}
                      reading={reading()}
                      problem={boardProblem()}
                      bbs={bbs()}
                      origin={props.origin}
                      refreshTick={props.refreshTick}
                      setupRows={setupRowsList()}
                      showSetup={!officeLit(roomModel()) || officeToolingFails(setupRowsList())}
                      onOpen={props.onOpen}
                      onOpenConversation={openConversation()}
                      initialQuestions={props.initialQuestions}
                    />
                  }
                >
                  {(reason) => (
                    <View class="gap-4">
                      <OfficeBack onBack={() => props.onOpen(boardHomeLocation("office"))} />
                      <SeatsUnavailableBanner reason={reason()} />
                    </View>
                  )}
                </If>

                <If
                  when={
                    place() !== null &&
                    place()!.issue !== null &&
                    activeBoard() &&
                    activeAttention()
                  }
                >
                  <TaskDrawer
                    board={activeBoard()!}
                    attention={activeAttention()!}
                    item={drawerItem()}
                    issue={place()!.issue}
                    order={[]}
                    place={place()!}
                    onOpen={props.onOpen}
                  />
                </If>
              </View>
            );
          }}
        </If>
      </If>

      <If when={layout() === "list" && place() === null}>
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
                                        layout: "list",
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

      <If when={layout() === "list" && place() !== null}>
        <If
          when={activeBoard() && activeAttention()}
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
            const att = () => activeAttention()!;
            const p = () => place()!;
            const needle = () => boardQuery().trim().toLowerCase();
            const openItems = () => b().items.filter((i) => i.state === "open");
            const flagged = () =>
              new Set(
                att().findings.flatMap((f) => findingItem(b(), f)?.number ?? []),
              );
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
            const findings = () =>
              att().findings.filter((f) => {
                const it = findingItem(b(), f);
                if (
                  boardTab() !== "all" &&
                  boardTab() !== "attention" &&
                  (it === null || itemStage(b(), it) !== boardTab())
                ) {
                  return false;
                }
                return it === null
                  ? needle() === "" || f.message.toLowerCase().includes(needle())
                  : matches(it);
              });
            const inflight = () =>
              boardTab() === "attention"
                ? []
                : openItems().filter(
                    (it) =>
                      !flagged().has(it.number) &&
                      (boardTab() === "all" || itemStage(b(), it) === boardTab()) &&
                      matches(it),
                  );
            const shownInflight = () =>
              inflightExpanded() ? inflight() : inflight().slice(0, INFLIGHT_PREVIEW);
            const shipped = () => shippedToday(b(), now());
            const drawerOrder = () => [
              ...new Set([
                ...findings().flatMap((f) => findingItem(b(), f) ?? []),
                ...inflight(),
              ]),
            ];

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
                  <Button size="sm" variant="ghost" onPress={() => props.onOpen(boardHomeLocation("list"))}>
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
                      <TabsTrigger value="attention">
                        {`${t("board.tab.attention")} (${att().findings.length})`}
                      </TabsTrigger>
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

                <If when={findings().length > 0}>
                  <Card size="xs" class="gap-0 overflow-hidden p-0">
                    <View class="flex-row items-center justify-between px-4 py-3">
                      <Text class="text-base font-semibold text-foreground">{t("board.attention.title")}</Text>
                      <Badge variant="warning">{String(findings().length)}</Badge>
                    </View>
                    <Each of={findings()} key={(f, i) => `${f.rule}:${i}`}>
                      {(f) => {
                        const it = () => findingItem(b(), f());
                        const pr = () =>
                          b().pull_requests.find((e) => f().pull_requests.includes(e.number)) ??
                          (it() ? primaryPullRequest(b(), it()!) : null);
                        return (
                          <View>
                            <ItemSeparator />
                            <Item
                              testID={it() ? `board-finding-${it()!.number}` : undefined}
                              size="sm"
                              onPress={
                                it() ? () => props.onOpen(boardLocation({ ...p(), issue: it()!.number })) : undefined
                              }
                            >
                              <ItemMedia>
                                <StatusIcon tone={f().route === "orchestrator" ? "accent" : "warning"} />
                              </ItemMedia>
                              <ItemContent>
                                <ItemTitle wrap>{it() ? it()!.title : f().message}</ItemTitle>
                                <ItemDescription wrap class="text-xs">
                                  {it() ? f().message : pullRequestLabel(pr())}
                                </ItemDescription>
                              </ItemContent>
                              <ItemActions>
                                <Badge>{t(`board.rule.${f().rule}`)}</Badge>
                                <If when={pr()}>
                                  {(pull) => (
                                    <Badge
                                      variant={
                                        pull().required_check.status === "success"
                                          ? "success"
                                          : pull().required_check.status === "failure"
                                            ? "destructive"
                                            : "secondary"
                                      }
                                    >
                                      {t(`board.check.${pull().required_check.status}` as OperatorMessageKey)}
                                    </Badge>
                                  )}
                                </If>
                              </ItemActions>
                            </Item>
                          </View>
                        );
                      }}
                    </Each>
                  </Card>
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
                                <Text class="text-xs text-muted-foreground">
                                  {term() ? term()!.name ?? term()!.seat : t("board.seat.none")}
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

                <If when={findings().length === 0 && inflight().length === 0}>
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
                  attention={att()}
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
