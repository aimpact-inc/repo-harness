import { cleanup, computed, effect, signal } from "nsh";
import type { OperatorPageEntryV1 } from "@rh/core/operator/pages-read";
import { BOARD_CACHE_POLL_MS, fetchBoard, fetchBoardSeats } from "../board/board-api";
import { fetchPages } from "../pages/pages-api";
import type { QuestionObservation } from "../questions/question-feed";
import type { ThreadSeat } from "./thread-list";

/** Titles and pages change rarely, and each is a larger answer. */
const SLOW_READ_MS = 30_000;

/** What the console knows about the live seats of one repository. A failed read keeps nothing that it cannot prove. */
export interface ChatFacts {
  /** The issues with an open question for the owner. Null: the questions cannot be read. */
  readonly waits: ReadonlySet<number> | null;
  /** Null: the seats were not read, so no thread has a state. */
  readonly seats: readonly ThreadSeat[] | null;
  /** Why `seats` is null: the first read still runs, or the last one failed. */
  readonly seatsRead: "reading" | "ready" | "unavailable";
  readonly titles: ReadonlyMap<number, string>;
  /** Exact issue references from the same board read, for evidence attribution. */
  readonly issueEvidence?: readonly { readonly url: string; readonly title: string }[];
}

/** The facts of the selected repository, for the conversation. */
export interface ThreadFacts extends ChatFacts {
  /** Newest first. Null: the pages were not read. */
  readonly pages: readonly OperatorPageEntryV1[] | null;
}

export interface ThreadFactsSources {
  readonly origin: () => string | null;
  readonly repositoryId: () => string | null;
  readonly refreshTick: () => number;
  readonly questions: () => ReadonlyMap<string, QuestionObservation>;
}

export interface ThreadFactsReads {
  readonly selected: () => ThreadFacts;
  readonly of: (repositoryId: string) => ChatFacts;
}

const UNREAD: ChatFacts = { waits: null, seats: null, seatsRead: "reading", titles: new Map() };

export const newestVersion = (page: OperatorPageEntryV1) =>
  page.versions.reduce((last, version) => (version.version > last.version ? version : last));

const byNewest = (left: OperatorPageEntryV1, right: OperatorPageEntryV1) =>
  Date.parse(newestVersion(right).created_at) - Date.parse(newestVersion(left).created_at);

/** The live reads behind the sidebar's chats and the thread list. None of them needs a conversation grant: the local service answers each from its own cache. */
export function createThreadFacts(source: ThreadFactsSources): ThreadFactsReads {
  const chats = signal<ReadonlyMap<string, ChatFacts>>(new Map());
  const pages = signal<ThreadFacts["pages"]>(null);
  // Only the shown project's worker facts are needed by its threads and Code rail.
  const wanted = computed(() => source.repositoryId() ?? "");
  const parents = computed(() =>
    [...chats()].flatMap(([id, { seats }]) =>
      [...new Set((seats ?? []).flatMap((seat) => (seat.parent === null ? [] : [`${id}:${seat.parent}`])))]).sort().join());

  const of = (id: string):ChatFacts => {
    const cards=source.questions().get(id)?.cards;
    return { ...(chats().get(id) ?? UNREAD), waits: cards===undefined||cards===null?null:new Set(cards.flatMap(card=>card.status==="open"&&card.issue!==null?[card.issue]:[])) };
  };
  const keep = (id: string, part: Partial<ChatFacts>) =>
    chats.update((all) => new Map(all).set(id, { ...(all.get(id) ?? UNREAD), ...part }));

  /** Runs `read` for each repository at once and again after each answer, until the list or the connection changes. */
  const poll = (everyMs: number, ids: readonly string[], read: (origin: string, id: string, abort: AbortSignal) => Promise<void>) => {
    const origin = source.origin();
    source.refreshTick();
    if (origin === null) return;
    const abort = new AbortController();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const run = async (id: string) => {
      await read(origin, id, abort.signal);
      if (!abort.signal.aborted) timers.set(id, setTimeout(() => void run(id), everyMs));
    };
    for (const id of ids) void run(id);
    cleanup(() => {
      abort.abort();
      for (const timer of timers.values()) clearTimeout(timer);
    });
  };
  const list = (text: string) => (text === "" ? [] : text.split(","));

  effect(() => {
    const ids = new Set(list(wanted()));
    chats.update((all) => new Map([...all].filter(([id]) => ids.has(id))));
  });

  effect(() => {
    source.repositoryId();
    pages.set(null);
  });

  effect(() => poll(BOARD_CACHE_POLL_MS, list(wanted()), async (origin, id, abort) => {
    const terminals = await fetchBoardSeats(origin, id, abort);
    if (abort.aborted) return;
    keep(id, {
      seats: terminals.state === "ok"
        ? terminals.seats.seats.flatMap((seat) => (seat.seat_status === "observed" ? [seat] : []))
        : null,
      seatsRead: terminals.state === "ok" ? "ready" : terminals.state === "pending" ? "reading" : "unavailable",
    });
  }));

  effect(() => {
    const id = source.repositoryId();
    poll(SLOW_READ_MS, id === null ? [] : [id], async (origin, repository, abort) => {
      const answer = await fetchPages(origin, repository, abort);
      if (!abort.aborted) pages.set(answer.state === "ok" ? [...answer.value.pages].sort(byNewest) : null);
    });
  });

  effect(() => {
    const numbers = new Map<string, number[]>();
    for (const entry of list(parents())) {
      const [id, parent] = entry.split(":") as [string, string];
      numbers.set(id, [...(numbers.get(id) ?? []), Number(parent)]);
    }
    poll(SLOW_READ_MS, [...numbers.keys()], async (origin, id, abort) => {
      const boards = await Promise.all(numbers.get(id)!.map((parent) => fetchBoard(origin, { repository_id: id, parent }, abort)));
      if (abort.aborted) return;
      const items = boards.flatMap(read => read.state === "ok" ? read.board.items : []);
      keep(id, {
        titles: new Map(items.map(item => [item.number, item.title] as const)),
        issueEvidence: items.map(({ url, title }) => ({ url, title })),
      });
    });
  });

  const selected = computed((): ThreadFacts => {
    const id = source.repositoryId();
    return { ...(id === null ? UNREAD : of(id)), pages: pages() };
  });
  return { selected, of };
}
