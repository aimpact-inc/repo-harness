import { computed, effect, signal, type Accessor } from "nsh";
import { decodeFactoryDay, type FactoryDayV1 } from "@rh/core/dev-activity/factory-day";
import { getConditionalJson } from "../../api/client";
import { localDay } from "../board/day-api";
import { hasRecords, type HomeDayRead } from "./home-day";

/** The service answers from its own records. This never makes it read GitHub. */
const POLL_MS = 30_000;
const NONE: HomeDayRead = { state: "unavailable" };

export interface HomeDayFeed {
  readonly read: Accessor<HomeDayRead>;
  /** The newest earlier day with a record, and if it is the day that is shown. */
  readonly earlier: Accessor<string | null>;
  readonly showsEarlier: Accessor<boolean>;
  /** Null lets the page choose: today, or the last day with a record while today is still empty. */
  readonly pick: (day: "today" | "earlier") => void;
  /** Today has no record yet. */
  readonly todayIsEmpty: Accessor<boolean>;
}

/** The recorded day of all projects. `origin` is null while the local service has no address. `start` is a moment of the day to open, if that day can show. */
export function createHomeDayFeed(origin: Accessor<string | null>, start: number | null): HomeDayFeed {
  let opening = start === null ? null : localDay(start);
  const days = signal<ReadonlyMap<string, FactoryDayV1>>(new Map());
  const failed = signal(false);
  const today = signal(localDay(Date.now()));
  const chosen = signal<"today" | "earlier" | null>(null);
  const current = computed(() => days().get(today()) ?? null);
  const earlier = computed(() => current()?.previous ?? null);
  const todayIsEmpty = computed(() => current() !== null && !hasRecords(current()!));
  const showsEarlier = computed(() => earlier() !== null && (chosen() === null ? todayIsEmpty() : chosen() === "earlier"));

  effect(() => {
    const address = origin();
    days.set(new Map());
    failed.set(false);
    if (address === null) return;
    const ended = new AbortController();
    const etags = new Map<string, string | null>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async (date: string): Promise<FactoryDayV1 | null> => {
      const answer = await getConditionalJson(address, `/api/v1/factory/day?date=${date}`, etags.get(date) ?? null, ended.signal);
      if (ended.signal.aborted) return null;
      if (answer.status === 304) return days().get(date) ?? null;
      if (answer.status !== 200) return null;
      try {
        const day = decodeFactoryDay(answer.body);
        etags.set(date, answer.etag);
        days.update(map => new Map(map).set(date, day));
        return day;
      } catch { return null; }
    };
    const run = async (): Promise<void> => {
      const date = localDay(Date.now());
      if (date !== today()) { today.set(date); chosen.set(null); }
      const day = await ask(date);
      if (ended.signal.aborted) return;
      failed.set(day === null);
      if (day !== null && opening !== null) {
        if (chosen() === null && (opening === date || opening === day.previous)) chosen.set(opening === date ? "today" : "earlier");
        opening = null;
      }
      // New observations may contain late merges for an earlier day too.
      // Revalidate it with the existing ETag without another GitHub read.
      if (day?.previous != null) await ask(day.previous);
      if (!ended.signal.aborted) timer = setTimeout(() => void run(), POLL_MS);
    };
    void run();
    return () => { clearTimeout(timer); ended.abort(); };
  });

  const read = computed((): HomeDayRead => {
    if (origin() === null) return NONE;
    const day = showsEarlier() ? days().get(earlier()!) ?? null : current();
    if (day !== null) return { state: "ok", day, stopped: failed() && !showsEarlier() };
    return failed() ? NONE : { state: "pending" };
  });
  return { read, earlier, showsEarlier, todayIsEmpty, pick: day => chosen.set(day) };
}
