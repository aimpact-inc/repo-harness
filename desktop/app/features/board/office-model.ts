import { computed, effect, signal, type Accessor } from "nsh";
import {
  evaluateBoardAttention,
  type BoardAttentionV1,
} from "@rh/core/board/attention";
import type { BoardAcceptanceMergeV1, BoardItemV1, BoardV1 } from "@rh/core/board/board-contract";
import {
  deskState,
  hasDesk,
  isQueued,
  liveSeats,
  parentWorkerCounts,
  seatItem,
  seatPullRequest,
  workerLimit,
  type BoardSeatTerminal,
  type DeskState,
} from "@rh/core/board/seats-dispatch/desk";
import {
  joinBoardParents,
  type BoardParentsV1,
  type BoardSeatsV1,
} from "@rh/core/board/board-snapshot/parents";
import { planOrderIssues } from "@rh/core/board/plan-block";
import {
  BOARD_CACHE_POLL_MS,
  fetchBoard,
  fetchBoardParents,
  fetchBoardSeats,
  type BoardParentsRead,
  type BoardParentsReason,
  type BoardRead,
  type BoardSeatsRead,
} from "./board-api";

export type BoardParentsView =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly list: BoardParentsV1 }
  | { readonly kind: "failed"; readonly reason: BoardParentsReason };

export type BoardSeatsView =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly seats: BoardSeatsV1 }
  | { readonly kind: "failed"; readonly reason: BoardParentsReason };

const FEED_MAX = 5;

export interface OfficeDesk {
  readonly address: string;
  readonly seat: string;
  readonly agent: string | null;
  readonly status: string | null;
  readonly status_msg: string | null;
  /** The mailbox runs a turn in this seat, whatever word its terminal reports. */
  readonly held: boolean;
  readonly state: DeskState;
  readonly issue: number | null;
  readonly pr: number | null;
  readonly title: string | null;
  readonly branch: string | null;
  readonly queued: number | null;
  readonly drawerIssue: number | null;
}

export interface OfficeQueueEntry {
  readonly pr: number;
  readonly title: string;
  readonly issue: number | null;
  readonly agent: string | null;
  readonly messages: readonly { readonly address: string; readonly text: string }[];
}

export interface OfficeBacklogEntry {
  readonly issue: number;
  readonly title: string;
}

export interface OfficeHold {
  readonly issue: number;
  readonly title: string | null;
  readonly reason: string;
}

export type OfficePlan =
  | {
      readonly status: "observed";
      readonly created_at: string;
      readonly revision: number | null;
      readonly merge_order: readonly number[];
      readonly worker_limit: number;
    }
  | { readonly status: "none" };

export interface OfficeLead {
  readonly address: string;
  readonly agent: string | null;
  readonly status: string | null;
  readonly status_msg: string | null;
}

export type OfficeFeedEvent =
  | { readonly kind: "plan"; readonly at: string }
  | { readonly kind: "ci_failed"; readonly at: string; readonly pr: number }
  | { readonly kind: "queued"; readonly at: string; readonly pr: number }
  | { readonly kind: "accepted"; readonly at: string; readonly pr: number };

export interface OfficeRoom {
  readonly plan: OfficePlan;
  readonly orchestrator: OfficeLead | null;
  readonly desks: readonly OfficeDesk[];
  readonly busy_workers: number;
  readonly live_workers: number;
  readonly limit: number;
  readonly queue: readonly OfficeQueueEntry[];
  readonly backlog: readonly OfficeBacklogEntry[];
  readonly holds: readonly OfficeHold[];
  readonly merge_waits: number;
  readonly merge_policy: BoardAcceptanceMergeV1 | null;
  readonly feed: readonly OfficeFeedEvent[];
}

function lead(seats: readonly BoardSeatTerminal[], seat: string): OfficeLead | null {
  const terminal = seats.find((entry) => entry.seat === seat);
  return terminal === undefined
    ? null
    : {
        address: terminal.address,
        agent: terminal.agent,
        status: terminal.status,
        status_msg: terminal.status_msg,
      };
}

function desk(board: BoardV1 | null, terminal: BoardSeatTerminal): OfficeDesk {
  const item = board === null ? null : seatItem(board, terminal);
  const pr = board === null ? null : seatPullRequest(board, terminal, item);
  const state = deskState(terminal, item, pr);
  return {
    address: terminal.address,
    seat: terminal.seat,
    agent: terminal.agent,
    status: terminal.status,
    status_msg: terminal.status_msg,
    held: terminal.execution_slot === "held",
    state,
    issue: terminal.issue,
    pr: pr?.number ?? terminal.pr,
    title: item?.title ?? pr?.head_ref ?? null,
    branch: terminal.branch,
    queued: state === "acceptance_queue" ? pr!.number : null,
    drawerIssue: item?.number ?? null,
  };
}

function feed(board: BoardV1): readonly OfficeFeedEvent[] {
  const events: OfficeFeedEvent[] =
    board.plan.status === "observed"
      ? [{ kind: "plan", at: board.plan.created_at }]
      : [];
  for (const pr of board.pull_requests) {
    if (pr.required_check.status === "failure" && pr.state === "open") {
      events.push({ kind: "ci_failed", at: pr.required_check.completed_at, pr: pr.number });
    }
    if (pr.required_check.status === "success" && isQueued(pr)) {
      events.push({ kind: "queued", at: pr.required_check.completed_at, pr: pr.number });
    }
    if (pr.acceptance.status === "accepted") {
      events.push({ kind: "accepted", at: pr.acceptance.accepted_at, pr: pr.number });
    }
  }
  return events
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at))
    .slice(0, FEED_MAX);
}

export function officeRoom(
  document: BoardSeatsV1,
  active: { readonly board: BoardV1; readonly attention: BoardAttentionV1 } | null,
): OfficeRoom {
  const seats = liveSeats(document.seats);
  const board = active?.board ?? null;
  const workerCounts = parentWorkerCounts(
    document.seats.filter((seat) => seat.seat_status === "observed"),
    board === null ? null : String(board.parent.number),
  );
  const desks = seats.filter(hasDesk).map((seat) => desk(board, seat));
  const plan = board?.plan.status === "observed" ? board.plan : null;
  const open = board?.items.filter((item) => item.state === "open") ?? [];
  const order = plan === null ? [] : planOrderIssues(plan.block);
  const planned = new Set(order);
  const held = new Map((plan?.block.holds ?? []).map((hold) => [hold.issue, hold.reason]));
  const seated = (item: BoardItemV1) =>
    seats.some(
      (seat) =>
        seat.issue === item.number ||
        (seat.pr !== null && item.pull_requests.includes(seat.pr)),
    );
  return {
    plan:
      plan === null
        ? { status: "none" }
        : {
            status: "observed",
            created_at: plan.created_at,
            revision: plan.revision,
            merge_order: order,
            worker_limit: plan.block.seat_limits.worker,
          },
    orchestrator: lead(seats, "orchestrator"),
    desks,
    busy_workers: workerCounts.busy,
    live_workers: workerCounts.live,
    limit: workerLimit(board),
    queue: (board?.pull_requests ?? []).filter(isQueued).map((pr) => {
      const item = board!.items.find((entry) => entry.pull_requests.includes(pr.number)) ?? null;
      const owners = seats.filter(
        (seat) => seatPullRequest(board!, seat, seatItem(board!, seat))?.number === pr.number,
      );
      return {
        pr: pr.number,
        title: item?.title ?? pr.head_ref,
        issue: item?.number ?? null,
        agent: owners[0]?.agent ?? null,
        messages: owners.flatMap((seat) =>
          seat.status_msg === null ? [] : [{ address: seat.address, text: seat.status_msg }],
        ),
      };
    }),
    backlog: open
      .filter(
        (item) =>
          !planned.has(item.number) &&
          !held.has(item.number) &&
          item.pull_requests.length === 0 &&
          !seated(item),
      )
      .map((item) => ({ issue: item.number, title: item.title })),
    holds: [...held].map(([issue, reason]) => ({
      issue,
      title: board!.items.find((item) => item.number === issue)?.title ?? null,
      reason,
    })),
    merge_waits: active?.attention.findings.filter((f) => f.rule === "A1").length ?? 0,
    merge_policy: board?.acceptance_merge ?? null,
    feed: board === null ? [] : feed(board),
  };
}

export function activeParent(list: BoardParentsV1, seats: BoardSeatsV1): number | null {
  return joinBoardParents(list, seats).active_parent;
}

const PARENT = /^[1-9][0-9]{0,9}$/u;

/** The parent that a seat's label names. A label that is no issue number names none. */
export const parentNumber = (parent: string | null): number | null =>
  (parent !== null && PARENT.test(parent) ? Number(parent) : null);

/** The parents with a live seat, first the active one: the listed ones in list order, then the ones that the list does not name. */
export function officeParents(list: BoardParentsV1 | null, seats: BoardSeatsV1): readonly number[] {
  const live = new Set(seats.seats.flatMap(seat =>
    (seat.seat_status === "observed" && seat.state === "live" ? parentNumber(seat.parent) ?? [] : [])));
  const listed = list === null ? [] : joinBoardParents(list, seats).parents.map(parent => parent.number).filter(number => live.has(number));
  return [...new Set([...listed, ...[...live].sort((left, right) => right - left)])];
}

export const officeLit = (
  room: Pick<OfficeRoom, "orchestrator" | "desks">,
): boolean =>
  room.orchestrator !== null || room.desks.length > 0;

export type OfficeRepositoryView =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly reason: BoardParentsReason }
  | {
      readonly kind: "ready";
      readonly parents: BoardParentsView;
      readonly seats: BoardSeatsV1;
      /** Board reads of the parents at work, by parent number. A parent with no entry is not read yet. */
      readonly boards: ReadonlyMap<number, BoardRead>;
    };

const LOADING: OfficeRepositoryView = { kind: "loading" };

export const officeRepositoryView = (
  views: ReadonlyMap<string, OfficeRepositoryView>,
  id: string,
): OfficeRepositoryView => views.get(id) ?? LOADING;

export type OfficeCardBoard =
  | { readonly status: "no_parent" }
  | { readonly status: "loading" }
  | { readonly status: "not_read" }
  | { readonly status: "unavailable"; readonly reason: string }
  | {
      readonly status: "observed";
      readonly observed_at: string;
      readonly needs_you: number;
      readonly ci_failures: number;
    };

export interface OfficeCard {
  readonly room: OfficeRoom;
  readonly lit: boolean;
  readonly parent: number | null;
  readonly parents: BoardParentsView;
  readonly board: OfficeCardBoard;
}

type CardRead =
  | Exclude<OfficeCardBoard, { readonly status: "observed" }>
  | { readonly status: "read"; readonly board: BoardV1 };

function cardRead(
  view: Extract<OfficeRepositoryView, { readonly kind: "ready" }>,
  parent: number | null,
): CardRead {
  if (view.parents.kind === "failed") return { status: "unavailable", reason: view.parents.reason };
  if (view.parents.kind === "loading") return { status: "loading" };
  if (parent === null) return { status: "no_parent" };
  const board = view.boards.get(parent);
  if (board === undefined) return { status: "loading" };
  if (board.state === "ok") return { status: "read", board: board.board };
  return board.reason === "board_pending"
    ? { status: "not_read" }
    : { status: "unavailable", reason: board.reason };
}

export function officeCard(
  view: Extract<OfficeRepositoryView, { readonly kind: "ready" }>,
): OfficeCard {
  const { parents } = view;
  const parent = parents.kind === "ready" ? activeParent(parents.list, view.seats) : null;
  const read = cardRead(view, parent);
  if (read.status !== "read") {
    const room = officeRoom(view.seats, null);
    return { room, lit: officeLit(room), parent, parents, board: read };
  }
  const attention = evaluateBoardAttention(read.board);
  const room = officeRoom(view.seats, { board: read.board, attention });
  return {
    room,
    lit: officeLit(room),
    parent,
    parents,
    board: {
      status: "observed",
      observed_at: read.board.observed_at,
      needs_you: attention.findings.filter((f) => f.route === "orchestrator").length,
      ci_failures: read.board.pull_requests.filter(
        (pr) => pr.state === "open" && pr.required_check.status === "failure",
      ).length,
    },
  };
}

export function officeCardRank(card: OfficeCard | null): number {
  if (card === null) return 2;
  if (!card.lit) return 3;
  if (card.board.status !== "observed") return 2;
  return card.board.needs_you > 0 ? 0 : card.board.ci_failures > 0 ? 1 : 2;
}

export interface OfficeTotals {
  readonly rooms: number;
  readonly workers: number;
  readonly queue: number;
  readonly ci_failures: number;
  readonly needs_you: number;
  readonly unread: number;
}

export function officeTotals(cards: readonly (OfficeCard | null)[]): OfficeTotals {
  const totals = { rooms: cards.length, workers: 0, queue: 0, ci_failures: 0, needs_you: 0, unread: 0 };
  for (const card of cards) {
    if (card === null) {
      totals.unread += 1;
      continue;
    }
    totals.workers += card.room.desks.length;
    if (card.board.status === "observed") {
      totals.queue += card.room.queue.length;
      totals.ci_failures += card.board.ci_failures;
      totals.needs_you += card.board.needs_you;
    } else if (card.board.status !== "no_parent") {
      totals.unread += 1;
    }
  }
  return totals;
}

export function createOfficeOverviewLoader(
  origin: Accessor<string | null>,
  repositoryIds: Accessor<readonly string[]>,
  refreshTick: Accessor<number>,
  initialViews?: ReadonlyMap<string, OfficeRepositoryView>,
): Accessor<ReadonlyMap<string, OfficeRepositoryView>> {
  const parents = signal<ReadonlyMap<string, BoardParentsView>>(new Map());
  const seats = signal<ReadonlyMap<string, BoardSeatsView>>(new Map());
  const boards = signal<ReadonlyMap<string, ReadonlyMap<number, BoardRead>>>(new Map());

  effect(() => {
    const o = origin();
    const ids = repositoryIds();
    const _tick = refreshTick();
    if (initialViews) return;
    if (!o || ids.length === 0) return;

    const ctrl = new AbortController();
    const sig = ctrl.signal;
    let next: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      for (const id of ids) {
        const res: BoardParentsRead = await fetchBoardParents(o, id, sig);
        if (sig.aborted) return;
        const next = new Map(parents());
        next.set(
          id,
          res.state === "ok"
            ? { kind: "ready", list: res.list }
            : { kind: "failed", reason: res.reason },
        );
        parents.set(next);
      }
      for (const id of ids) {
        const res: BoardSeatsRead = await fetchBoardSeats(o, id, sig);
        if (sig.aborted) return;
        const next = new Map(seats());
        next.set(
          id,
          res.state === "pending"
            ? { kind: "loading" }
            : res.state === "ok"
              ? { kind: "ready", seats: res.seats }
              : { kind: "failed", reason: res.reason },
        );
        seats.set(next);
      }
      const pMap = parents();
      const sMap = seats();
      for (const id of ids) {
        const pv = pMap.get(id);
        const sv = sMap.get(id);
        if (sv?.kind !== "ready") continue;
        // Every parent with a room, so that each room gets its titles and its question waits.
        const working = officeParents(pv?.kind === "ready" ? pv.list : null, sv.seats);
        const keep = (reads: Iterable<readonly [number, BoardRead]>) => {
          const next = new Map(boards());
          next.set(id, new Map([...reads].filter(([number]) => working.includes(number))));
          boards.set(next);
        };
        keep(boards().get(id) ?? []);
        for (const parent of working) {
          const read = await fetchBoard(o, { repository_id: id, parent }, sig);
          if (sig.aborted) return;
          keep([...(boards().get(id) ?? []), [parent, read]]);
        }
      }
    };

    // The next round starts after this one ends. A fixed clock would cut a slow round and never reach the last repository.
    const poll = async () => {
      await read();
      if (!sig.aborted) next = setTimeout(() => void poll(), BOARD_CACHE_POLL_MS);
    };
    void poll();
    return () => {
      ctrl.abort();
      clearTimeout(next);
    };
  });

  return computed(() => {
    if (initialViews) return initialViews;
    const pMap = parents();
    const sMap = seats();
    const bMap = boards();
    return new Map(
      repositoryIds().map((id): [string, OfficeRepositoryView] => {
        const list = pMap.get(id);
        const document = sMap.get(id);
        if (document?.kind === "failed") return [id, document];
        if (document?.kind !== "ready") return [id, LOADING];
        return [
          id,
          {
            kind: "ready",
            seats: document.seats,
            parents: list ?? { kind: "loading" },
            boards: bMap.get(id) ?? new Map(),
          },
        ];
      }),
    );
  });
}
