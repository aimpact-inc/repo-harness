import { batch, cleanup, computed, effect, signal } from "nsh";
import type { OperatorPageEntryV1 } from "@rh/core/operator/pages-read";
import { BOARD_CACHE_POLL_MS, fetchBoard, fetchBoardSeats } from "../board/board-api";
import { fetchPages } from "../pages/pages-api";
import { fetchQuestions } from "../questions/questions-api";
import type { ThreadSeat } from "./thread-list";

/** Titles and pages change rarely, and each is a larger answer. */
const SLOW_READ_MS = 30_000;

/** What the console knows about the threads apart from their messages. A failed read keeps nothing that it cannot prove. */
export interface ThreadFacts {
  /** The issues with an open question for the owner. Null: the questions cannot be read. */
  readonly waits: ReadonlySet<number> | null;
  /** Null: the seats were not read, so no thread has a state. */
  readonly seats: readonly ThreadSeat[] | null;
  /** Why `seats` is null: the first read still runs, or the last one failed. */
  readonly seatsRead: "reading" | "ready" | "unavailable";
  readonly titles: ReadonlyMap<number, string>;
  /** Newest first. Null: the pages were not read. */
  readonly pages: readonly OperatorPageEntryV1[] | null;
}

export interface ThreadFactsSources {
  readonly origin: () => string | null;
  readonly repositoryId: () => string | null;
  readonly refreshTick: () => number;
}

export const newestVersion = (page: OperatorPageEntryV1) =>
  page.versions.reduce((last, version) => (version.version > last.version ? version : last));

const byNewest = (left: OperatorPageEntryV1, right: OperatorPageEntryV1) =>
  Date.parse(newestVersion(right).created_at) - Date.parse(newestVersion(left).created_at);

/** The live reads behind the sidebar's chats and the thread list. None of them needs a conversation grant: the local service answers each from its own cache. */
export function createThreadFacts(source: ThreadFactsSources): () => ThreadFacts {
  const waits = signal<ThreadFacts["waits"]>(new Set());
  const seats = signal<ThreadFacts["seats"]>(null);
  const seatsRead = signal<ThreadFacts["seatsRead"]>("reading");
  const titles = signal<ThreadFacts["titles"]>(new Map());
  const pages = signal<ThreadFacts["pages"]>(null);
  const parents = computed(() =>
    [...new Set((seats() ?? []).flatMap((seat) => (seat.parent === null ? [] : [seat.parent])))].sort().join());

  /** Runs `read` at once and again after each answer, until the repository or the connection changes. */
  const poll = (everyMs: number, read: (origin: string, id: string, abort: AbortSignal) => Promise<void>) => {
    const origin = source.origin();
    const id = source.repositoryId();
    source.refreshTick();
    if (origin === null || id === null) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      await read(origin, id, abort.signal);
      if (!abort.signal.aborted) timer = setTimeout(() => void run(), everyMs);
    };
    void run();
    cleanup(() => {
      abort.abort();
      clearTimeout(timer);
    });
  };

  effect(() => {
    source.repositoryId();
    batch(() => {
      waits.set(new Set());
      seats.set(null);
      seatsRead.set("reading");
      titles.set(new Map());
      pages.set(null);
    });
  });

  effect(() => poll(BOARD_CACHE_POLL_MS, async (origin, id, abort) => {
    const [cards, terminals] = await Promise.all([fetchQuestions(origin, id, abort), fetchBoardSeats(origin, id, abort)]);
    if (abort.aborted) return;
    batch(() => {
      waits.set(cards.ok
        ? new Set(cards.data.questions.flatMap((card) => (card.status === "open" && card.issue !== null ? [card.issue] : [])))
        : null);
      seats.set(terminals.state === "ok"
        ? terminals.seats.seats.flatMap((seat) => (seat.seat_status === "observed" ? [seat] : []))
        : null);
      seatsRead.set(terminals.state === "ok" ? "ready" : terminals.state === "pending" ? "reading" : "unavailable");
    });
  }));

  effect(() => poll(SLOW_READ_MS, async (origin, id, abort) => {
    const answer = await fetchPages(origin, id, abort);
    if (!abort.aborted) pages.set(answer.state === "ok" ? [...answer.value.pages].sort(byNewest) : null);
  }));

  effect(() => {
    const wanted = parents();
    if (wanted === "") return;
    poll(SLOW_READ_MS, async (origin, id, abort) => {
      const boards = await Promise.all(wanted.split(",").map((parent) =>
        fetchBoard(origin, { repository_id: id, parent: Number(parent) }, abort)));
      if (abort.aborted) return;
      titles.set(new Map(boards.flatMap((read) =>
        read.state === "ok" ? read.board.items.map((item) => [item.number, item.title] as const) : [])));
    });
  });

  return computed(() => ({ waits: waits(), seats: seats(), seatsRead: seatsRead(), titles: titles(), pages: pages() }));
}
