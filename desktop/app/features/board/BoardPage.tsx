import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, type SelectItem } from "nsh/base";
import {
  boardHomeLocation,
  boardLayout,
  boardLocation,
  boardPlace,
  boardRoom,
  type BoardPlace,
  type WorkspaceLocation,
} from "../../api/location";
import {
  ageWords,
  fetchExecution,
  itemOwner,
  type ExecutionRead,
  type ItemOwner,
} from "../../api/reads";
import type { BoardFindingV1 } from "../../contracts/src/core/board/attention";
import type {
  BoardItemV1,
  BoardPullRequestV1,
  BoardV1,
} from "../../contracts/src/core/board/board";
import { joinBoardParents, type BoardParentV1 } from "../../contracts/src/core/board/parents";
import { primaryPullRequest } from "../../contracts/src/core/board/pull-requests";
import { isTaskMessagesTaskId } from "../../contracts/src/core/operator/task-messages";
import type { BotAccessSnapshotV1 } from "../../contracts/src/core/operator/bot-access";
import type { DevActivitySnapshotV2 } from "../../contracts/src/core/dev-activity/types";
import type { OperatorRepositoryV1 } from "../../contracts/src/core/operator/repositories";
import type { SetupSnapshotV2 } from "../../contracts/src/core/setup/types";
import { t, type OperatorMessageKey } from "../../i18n";
import { FONT_DISPLAY, FONT_MONO } from "../../theme/fonts";
import {
  CommandLine,
  ExternalLink,
  RhBadge,
  RhButton,
  RhCard,
  RhEmptyState,
  RhErrorBanner,
  RhInput,
  RhSectionHeader,
  RhSelect,
  RhSpinner,
  RhStatusDot,
  RhTabs,
  type SemanticTone,
} from "../../ui";
import { createAgentsSettingsForm } from "../settings/settings-api";
import { fetchBotAccess } from "../bots/bots-api";
import {
  BOARD_CACHE_POLL_MS,
  BOARD_STAGES,
  boardListRepository,
  evaluateBoardAttention,
  fetchBoard,
  fetchBoardParents,
  fetchBoardSeats,
  fetchTaskMessages,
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
  type TaskMessagesResult,
} from "./board-api";
import { BoardOfficeOverview, BoardOfficeRoom } from "./BoardOffice";
import { activeParent, officeLit, officeRoom, type OfficeRepositoryView } from "./office-model";
import type { BossCommandWriter } from "./office-boss";
import type {
  AdvisorMessageWriter,
  AdvisorTranscriptRead,
  AdvisorTranscriptReader,
} from "./OfficeAdvisorDialog";
import {
  OfficeSetupChecklist,
  officeSetupRows,
  officeToolingFails,
  SKILL_UPDATE_COMMAND,
} from "./OfficeSetupChecklist";
import { createQuotaController } from "./quota-api";
import {
  createSeatOverridesController,
  createSeatsSettingsForm,
} from "./seats-api";
import { SeatsSection } from "./SeatsPage";
import { TaskDrawer } from "./TaskDrawer";

const INFLIGHT_PREVIEW = 4;
type BoardTab = "all" | "attention" | Exclude<BoardStage, "closed">;

const STAGE_TONE: Readonly<Record<BoardStage, SemanticTone>> = {
  building: "info",
  verifying: "warning",
  ready: "ok",
  closed: "neutral",
};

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
    <RhErrorBanner
      tone="warning"
      title={t("board.seats.unavailable.title")}
      detail={t(`board.reason.${props.reason}` as OperatorMessageKey)}
      action={<CommandLine command={SKILL_UPDATE_COMMAND} />}
    />
  );
}

export interface BoardPageProps {
  readonly locationItem: string | null;
  readonly repositories: readonly OperatorRepositoryV1[];
  readonly selectedRepoId: string | null;
  readonly devActivity: DevActivitySnapshotV2 | null;
  readonly devActivityError: string | null;
  readonly repositoriesError: string | null;
  readonly setupSnapshot: SetupSnapshotV2 | null;
  readonly origin: string | null;
  readonly refreshTick: number;
  readonly onSelectRepo: (id: string) => void;
  readonly onOpen: (next: WorkspaceLocation) => void;
  readonly initialParents?: BoardParentsRead;
  readonly initialSeats?: BoardSeatsRead;
  readonly initialBoard?: BoardRead;
  readonly initialBotAccess?: BotAccessSnapshotV1;
  readonly initialOfficeViews?: ReadonlyMap<string, OfficeRepositoryView>;
  readonly initialAdvisorTranscript?: AdvisorTranscriptRead;
  readonly writeBoss?: BossCommandWriter;
  readonly readAdvisor?: AdvisorTranscriptReader;
  readonly writeAdvisor?: AdvisorMessageWriter;
}

export function BoardPage(props: BoardPageProps) {
  const parentQuery = signal("");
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
  const executions = signal<readonly ExecutionRead[] | null>(null);
  const inboxReads = signal<{
    readonly key: string;
    readonly rows: readonly TaskMessagesResult[];
  } | null>(null);
  const botAccess = signal<BotAccessSnapshotV1 | null>(props.initialBotAccess ?? null);
  const botAccessReason = signal<string | null>(null);
  const dummySharedSaves = signal(0);

  const isSeatsSubpage = computed(() => props.locationItem === "seats");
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
    if (isSeatsSubpage() || !o || !rid || (props.initialParents && props.initialSeats)) {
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
    if (isSeatsSubpage() || !o || !sub || props.initialBoard) return;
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

  // Effect for TaskDrawer execution + inbox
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
  const drawerOwner = computed<ItemOwner>(() => {
    const b = activeBoard();
    const p = place();
    const item = drawerItem();
    if (!b || !p || !item) return { state: "none" };
    const branch = primaryPullRequest(b, item)?.head_ref ?? null;
    return branch === null
      ? { state: "none" }
      : itemOwner(executions(), { repository_id: p.repository_id, branch });
  });
  const drawerTaskIds = computed(() => {
    const own = drawerOwner();
    return own.state === "verified"
      ? [...new Set(own.tasks.map((t) => t.task).filter(isTaskMessagesTaskId))]
      : [];
  });

  effect(() => {
    const o = props.origin;
    const p = place();
    const _tick = props.refreshTick;
    if (!o || !p || p.issue === null) return;
    const ctrl = new AbortController();
    void fetchExecution(o, p.repository_id, ctrl.signal).then((ex) => {
      if (!ctrl.signal.aborted) executions.set([ex]);
    });
    return () => ctrl.abort();
  });

  effect(() => {
    const o = props.origin;
    const p = place();
    const ids = drawerTaskIds();
    const _tick = props.refreshTick;
    if (!o || !p || p.issue === null || ids.length === 0) return;
    const ctrl = new AbortController();
    const key = `${p.repository_id}:${ids.join(",")}`;
    void Promise.all(
      ids.map(async (tid) => ({
        task_id: tid,
        ...(await fetchTaskMessages(
          o,
          { repository_id: p.repository_id, task_id: tid },
          ctrl.signal,
        )),
      })),
    ).then((rows) => {
      if (!ctrl.signal.aborted) inboxReads.set({ key, rows });
    });
    return () => ctrl.abort();
  });

  // Seats subpage controllers (enabled only when #board/seats is active)
  const agentsForm = createAgentsSettingsForm(
    () => props.origin,
    () => props.refreshTick,
    dummySharedSaves,
    isSeatsSubpage,
  );
  const seatsForm = createSeatsSettingsForm(
    () => props.origin,
    () => props.refreshTick,
    agentsForm.saves,
    isSeatsSubpage,
  );
  const seatOverrides = createSeatOverridesController(
    () => props.origin,
    () => props.refreshTick,
    () => seatsForm.saves() + agentsForm.saves(),
    isSeatsSubpage,
  );
  const quota = createQuotaController(
    () => props.origin,
    () => (isSeatsSubpage() && props.origin ? `${props.origin}:${props.refreshTick}` : null),
  );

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
  const modeTab = computed<"office" | "list" | "seats">(() =>
    isSeatsSubpage() ? "seats" : layout() === "office" ? "office" : "list",
  );
  const handleModeSwitch = (next: "office" | "list" | "seats") => {
    if (next === "seats") {
      props.onOpen({ workspace: "board", module: null, item: "seats" });
      return;
    }
    const p = place();
    if (p) {
      props.onOpen(boardLocation({ ...p, layout: next }));
    } else {
      props.onOpen(boardHomeLocation(next));
    }
  };

  return (
    <Scroll testID="board-page" class="flex-1 bg-background" contentClass="px-8 pt-6 pb-12 gap-6 max-w-6xl">
      <View class="flex-row flex-wrap items-center justify-between gap-3 border-b border-hairline pb-4">
        <View class="flex-row items-center gap-3">
          <Text
            class="text-[20px] font-semibold text-strong"
            style={{ fontFamily: FONT_DISPLAY }}
          >
            {t("nav.board")}
          </Text>
          <RhTabs<"office" | "list" | "seats">
            items={[
              { id: "office", label: t("board.office.layout.office") },
              { id: "list", label: t("board.office.layout.list") },
              { id: "seats", label: t("seats.title") },
            ]}
            selected={modeTab()}
            onSelect={handleModeSwitch}
          />
        </View>
      </View>

      <If when={isSeatsSubpage()}>
        <SeatsSection
          form={seatsForm}
          overrides={seatOverrides}
          agents={agentsForm}
          setup={props.setupSnapshot}
          quota={quota}
        />
      </If>

      <If when={!isSeatsSubpage() && layout() === "office"}>
        <If
          when={room()}
          else={
            <BoardOfficeOverview
              repositories={repoOptions()}
              origin={props.origin}
              refreshTick={props.refreshTick}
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
            const devRepo = () =>
              props.devActivity?.repositories.find(
                (r) => r.repository_id === roomRepoId(),
              );
            const defaultBranch = () => devRepo()?.default_branch ?? null;
            const cs = () => curSeats();
            const emptySeats = {
              protocol: 1 as const,
              kind: "repo-harness.board-seats" as const,
              observed_at: "",
              repository_id: "1",
              seats: [],
            };
            const seatDoc = () => {
              const s = cs();
              return s?.state === "ok" ? s.seats : emptySeats;
            };
            const roomModel = computed(() =>
              officeRoom(
                seatDoc(),
                activeBoard() && activeAttention()
                  ? { board: activeBoard()!, attention: activeAttention()! }
                  : null,
              ),
            );
            const curInboxReads = () => {
              const sub = activeBoardTarget();
              if (!sub) return null;
              const inboxKey = `${sub.repository_id}:${drawerTaskIds().join(",")}`;
              const cur = inboxReads();
              return cur && cur.key === inboxKey ? cur.rows : null;
            };
            const reading = () =>
              officeRoomParent() !== null &&
              activeBoard() === null &&
              !(
                props.initialBoard?.state === "unavailable" ||
                (boardRead()?.key === `${roomRepoId()}#${officeRoomParent()}` &&
                  boardRead()?.read.state === "unavailable")
              );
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
                    <BoardOfficeRoom
                      repository={repoName()}
                      repositoryId={roomRepoId()}
                      parent={officeRoomParent()}
                      defaultBranch={defaultBranch()}
                      room={roomModel()}
                      reading={reading()}
                      place={place()}
                      origin={props.origin}
                      setupRows={setupRowsList()}
                      showSetup={!officeLit(roomModel()) || officeToolingFails(setupRowsList())}
                      onOpen={props.onOpen}
                      writeBoss={props.writeBoss}
                      readAdvisor={props.readAdvisor}
                      writeAdvisor={props.writeAdvisor}
                      initialAdvisorTranscript={props.initialAdvisorTranscript}
                    />
                  }
                >
                  {(reason) => <SeatsUnavailableBanner reason={reason()} />}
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
                    owner={drawerOwner()}
                    inboxReads={curInboxReads()}
                    showInbox={drawerTaskIds().length > 0}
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

      <If when={!isSeatsSubpage() && layout() === "list" && place() === null}>
        <View class="gap-4">
          <View class="flex-row flex-wrap items-center justify-between gap-3">
            <Text class="text-[18px] font-semibold text-strong">
              {t("board.subject.title")}
            </Text>
            <View class="flex-row flex-wrap items-center gap-2">
              <RhSelect
                class="w-56"
                items={repoOptions().map<SelectItem>((r) => ({
                  value: r.id,
                  title: r.label,
                }))}
                value={listRepository()}
                accessibilityLabel={t("board.subject.repository")}
                onChange={(v) => {
                  if (v) props.onSelectRepo(v);
                }}
              />
              <RhInput
                testID="board-parents-filter"
                class="w-60"
                value={parentQuery()}
                placeholder={t("board.parents.filterPlaceholder")}
                onChangeText={(txt) => parentQuery.set(txt)}
              />
            </View>
          </View>

          <If
            when={listRepository()}
            else={
              <RhEmptyState
                icon="board"
                title={t("board.parents.noRepository.title")}
                body={t("board.parents.noRepository.body")}
              />
            }
          >
            <If
              when={curParents() && curSeats()}
              else={<RhSpinner label={t("board.parents.loading.title")} />}
            >
              <If
                when={curParents()!.state === "ok"}
                else={
                  <RhEmptyState
                    icon="board"
                    title={t("board.parents.failed.title")}
                    body={t(
                      `board.reason.${
                        (curParents() as Extract<BoardParentsRead, { state: "unavailable" }>)
                          .reason
                      }` as OperatorMessageKey,
                    )}
                  />
                }
              >
                <If
                  when={curSeats()!.state !== "pending"}
                  else={<RhSpinner label={t("board.loading.title")} />}
                >
                  <View class="gap-4">
                    <If when={seatsUnavailable()}>
                      {(reason) => <SeatsUnavailableBanner reason={reason()} />}
                    </If>
                    <If
                      when={
                        (curParents() as Extract<BoardParentsRead, { state: "ok" }>).list
                          .parents.length > 0
                      }
                      else={
                        <RhEmptyState
                          icon="board"
                          title={t("board.parents.empty.title")}
                          body={t("board.parents.empty.body")}
                        />
                      }
                    >
                      <If
                        when={joinedParents().length > 0}
                        else={
                          <RhEmptyState
                            icon="board"
                            title={t("board.parents.noMatch.title")}
                            body={t("board.parents.noMatch.body", {
                              query: parentQuery().trim(),
                            })}
                          />
                        }
                      >
                        <RhCard class="p-0 overflow-hidden gap-0">
                          <Each of={joinedParents()} key={(p) => p.number}>
                            {(p) => (
                              <Button
                                testID={`board-parent-row-${p().number}`}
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
                                class="px-4 py-3 border-b border-hairline flex-row flex-wrap items-center justify-between gap-3 hover:bg-fill-hover"
                              >
                                <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                                  <RhStatusDot
                                    tone={
                                      p().seats === null
                                        ? "unknown"
                                        : p().seats! > 0
                                          ? "info"
                                          : "neutral"
                                    }
                                  />
                                  <Text
                                    class="text-[12px] text-muted-foreground shrink-0"
                                    style={{ fontFamily: FONT_MONO }}
                                  >
                                    {`#${p().number}`}
                                  </Text>
                                  <Text class="text-[14px] font-medium text-strong flex-1 min-w-0">
                                    {p().title}
                                  </Text>
                                </View>
                                <View class="flex-row items-center gap-4 shrink-0">
                                  <Text class="text-[13px] text-foreground">
                                    {`${p().sub_issues.completed}/${p().sub_issues.total}`}
                                  </Text>
                                  <If when={p().seats !== null}>
                                    <Text class="text-[12px] text-muted-foreground">
                                      {p().seats === 0
                                        ? t("board.parents.seatsNone")
                                        : p().seats === 1
                                          ? t("board.parents.seatsOne")
                                          : t("board.parents.seats", { count: p().seats! })}
                                    </Text>
                                  </If>
                                  <Text class="text-[12px] text-muted-foreground">
                                    {ageWords(p().updated_at, now())}
                                  </Text>
                                </View>
                              </Button>
                            )}
                          </Each>
                        </RhCard>
                      </If>
                    </If>
                  </View>
                </If>
              </If>
            </If>
          </If>
        </View>
      </If>

      <If when={!isSeatsSubpage() && layout() === "list" && place() !== null}>
        <If
          when={activeBoard() && activeAttention()}
          else={
            <If
              when={
                (props.initialBoard && props.initialBoard.state === "unavailable") ||
                (boardRead() && boardRead()!.read.state === "unavailable")
              }
              else={
                <RhSpinner
                  label={t("board.loading.parentBody", { number: place()!.parent })}
                />
              }
            >
              <RhEmptyState
                icon="board"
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
            const inboxKey = () => `${p().repository_id}:${drawerTaskIds().join(",")}`;
            const curInboxReads = () => {
              const cur = inboxReads();
              return cur && cur.key === inboxKey() ? cur.rows : null;
            };

            return (
              <View class="gap-4">
                <View class="flex-row flex-wrap items-center justify-between gap-3">
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Text class="text-[18px] font-semibold text-strong">
                      {t("board.parent", { number: b().parent.number })}
                    </Text>
                    <ExternalLink href={b().parent.url} label={b().parent.title} />
                    <Text class="text-[12px] text-muted-foreground">{b().repository}</Text>
                  </View>
                  <RhButton
                    size="sm"
                    variant="ghost"
                    label={t("board.subject.title")}
                    onPress={() => props.onOpen(boardHomeLocation("list"))}
                  />
                </View>

                <View class="flex-row flex-wrap items-center justify-between gap-3">
                  <RhTabs<BoardTab>
                    items={[
                      { id: "all", label: `${t("board.tab.all")} (${openItems().length})` },
                      {
                        id: "attention",
                        label: `${t("board.tab.attention")} (${att().findings.length})`,
                      },
                      ...BOARD_STAGES.map((st) => ({
                        id: st,
                        label: `${t(`board.stage.${st}` as OperatorMessageKey)} (${
                          openItems().filter((it) => itemStage(b(), it) === st).length
                        })`,
                      })),
                    ]}
                    selected={boardTab()}
                    onSelect={(next) => {
                      boardTab.set(next);
                      inflightExpanded.set(false);
                    }}
                  />
                  <RhInput
                    testID="board-search-input"
                    class="w-64"
                    value={boardQuery()}
                    placeholder={t("board.searchPlaceholder")}
                    onChangeText={(txt) => boardQuery.set(txt)}
                  />
                </View>

                <If when={findings().length > 0}>
                  <RhCard class="p-0 overflow-hidden gap-0">
                    <View class="px-4 py-3 border-b border-hairline flex-row items-center justify-between">
                      <Text class="text-[15px] font-semibold text-strong">
                        {t("board.attention.title")}
                      </Text>
                      <RhBadge tone="warning" mono label={String(findings().length)} />
                    </View>
                    <Each of={findings()} key={(f, i) => `${f.rule}:${i}`}>
                      {(f) => {
                        const it = () => findingItem(b(), f());
                        const pr = () =>
                          b().pull_requests.find((e) => f().pull_requests.includes(e.number)) ??
                          (it() ? primaryPullRequest(b(), it()!) : null);
                        return (
                          <Button
                            testID={it() ? `board-finding-${it()!.number}` : undefined}
                            disabled={!it()}
                            onPress={() => {
                              if (it()) {
                                props.onOpen(boardLocation({ ...p(), issue: it()!.number }));
                              }
                            }}
                            class="px-4 py-3 border-b border-hairline flex-row flex-wrap items-center justify-between gap-3 hover:bg-fill-hover"
                          >
                            <View class="flex-row items-start gap-2.5 flex-1 min-w-0">
                              <RhStatusDot
                                tone={f().route === "orchestrator" ? "accent" : "warning"}
                              />
                              <View class="flex-1 min-w-0 gap-0.5">
                                <Text class="text-[14px] font-medium text-strong">
                                  {it() ? it()!.title : f().message}
                                </Text>
                                <Text class="text-[12px] text-muted-foreground">
                                  {it() ? f().message : pullRequestLabel(pr())}
                                </Text>
                              </View>
                            </View>
                            <View class="flex-row items-center gap-2 shrink-0">
                              <RhBadge tone="accent" label={t(`board.rule.${f().rule}`)} />
                              <If when={pr()}>
                                {(pull) => (
                                  <RhBadge
                                    tone={
                                      pull().required_check.status === "success"
                                        ? "ok"
                                        : pull().required_check.status === "failure"
                                          ? "danger"
                                          : "neutral"
                                    }
                                    label={t(
                                      `board.check.${pull().required_check.status}` as OperatorMessageKey,
                                    )}
                                  />
                                )}
                              </If>
                            </View>
                          </Button>
                        );
                      }}
                    </Each>
                  </RhCard>
                </If>

                <If when={inflight().length > 0}>
                  <RhCard class="p-0 overflow-hidden gap-0">
                    <View class="px-4 py-3 border-b border-hairline flex-row items-center justify-between">
                      <Text class="text-[15px] font-semibold text-strong">
                        {t("board.inflight.title")}
                      </Text>
                      <RhBadge tone="neutral" mono label={String(inflight().length)} />
                    </View>
                    <Each of={shownInflight()} key={(it) => it.number}>
                      {(it) => {
                        const pr = () => primaryPullRequest(b(), it());
                        const st = () => itemStage(b(), it());
                        const term = () => itemTerminals(b(), it())[0] ?? null;
                        const at = () => rowTime(it(), pr());
                        return (
                          <Button
                            testID={`board-item-row-${it().number}`}
                            onPress={() =>
                              props.onOpen(boardLocation({ ...p(), issue: it().number }))
                            }
                            class="px-4 py-3 border-b border-hairline flex-row flex-wrap items-center justify-between gap-3 hover:bg-fill-hover"
                          >
                            <View class="flex-row items-start gap-2.5 flex-1 min-w-0">
                              <RhStatusDot tone={STAGE_TONE[st()]} />
                              <View class="flex-1 min-w-0 gap-0.5">
                                <Text class="text-[14px] font-medium text-strong">
                                  {it().title}
                                </Text>
                                <Text class="text-[11px] text-muted-foreground">
                                  {`${b().repository}#${it().number} · ${pullRequestLabel(pr())}`}
                                </Text>
                              </View>
                            </View>
                            <View class="flex-row items-center gap-3 shrink-0">
                              <RhBadge
                                tone={STAGE_TONE[st()]}
                                label={t(`board.stage.${st()}` as OperatorMessageKey)}
                              />
                              <Text class="text-[12px] text-muted-foreground">
                                {term() ? term()!.name ?? term()!.seat : t("board.seat.none")}
                              </Text>
                              <If when={at()}>
                                {(tm) => (
                                  <Text class="text-[12px] text-muted-foreground">
                                    {ageWords(tm(), now())}
                                  </Text>
                                )}
                              </If>
                            </View>
                          </Button>
                        );
                      }}
                    </Each>
                    <If when={inflight().length > INFLIGHT_PREVIEW}>
                      <RhButton
                        size="sm"
                        variant="ghost"
                        class="self-stretch rounded-none border-t border-hairline"
                        label={
                          inflightExpanded()
                            ? t("board.inflight.less", { count: INFLIGHT_PREVIEW })
                            : t("board.inflight.more", {
                                count: inflight().length - INFLIGHT_PREVIEW,
                              })
                        }
                        onPress={() => inflightExpanded.set(!inflightExpanded())}
                      />
                    </If>
                  </RhCard>
                </If>

                <If
                  when={findings().length === 0 && inflight().length === 0}
                >
                  <RhEmptyState
                    icon="board"
                    title={t("board.empty.title")}
                    body={t("board.empty.parentBody")}
                  />
                </If>

                <If when={shipped().length > 0}>
                  <View class="gap-2">
                    <RhButton
                      size="sm"
                      variant="ghost"
                      class="self-start"
                      label={`${shippedOpen() ? "▾" : "▸"} ${t("board.shipped", {
                        count: shipped().length,
                      })}`}
                      onPress={() => shippedOpen.set(!shippedOpen())}
                    />
                    <If when={shippedOpen()}>
                      <RhCard class="p-0 overflow-hidden gap-0">
                        <Each of={shipped()} key={(pr) => pr.number}>
                          {(pr) => (
                            <View class="px-4 py-2.5 border-b border-hairline flex-row items-center justify-between gap-3">
                              <View class="flex-row items-center gap-2 flex-1 min-w-0">
                                <RhStatusDot tone="neutral" />
                                <Text class="text-[14px] text-foreground flex-1 min-w-0">
                                  {b().items.find((it) => pr().closes.includes(it.number))
                                    ?.title ?? pr().head_ref}
                                </Text>
                              </View>
                              <ExternalLink href={pr().url} label={`#${pr().number}`} />
                            </View>
                          )}
                        </Each>
                      </RhCard>
                    </If>
                  </View>
                </If>

                <TaskDrawer
                  board={b()}
                  attention={att()}
                  item={drawerItem()}
                  issue={p().issue}
                  owner={drawerOwner()}
                  inboxReads={curInboxReads()}
                  showInbox={drawerTaskIds().length > 0}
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
