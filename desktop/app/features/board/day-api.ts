import { effect, signal, type Accessor } from "nsh";
import type { BoardDayV1 } from "@rh/core/board/day";
import { BOARD_DAY_READ_FAILURES, decodeBoardDay, type BoardDayReadFailure } from "@rh/core/operator/board-day";
import { getConditionalJson } from "../../api/client";

export type DayReason = BoardDayReadFailure | "unreachable";
export type DayRead =
  | { readonly state: "pending" }
  | { readonly state: "ok"; readonly day: BoardDayV1 }
  | { readonly state: "unavailable"; readonly reason: DayReason };

const PENDING_POLL_MS = 3_000;
/** The server reads GitHub at most once in two minutes; this only asks its memory. */
const READY_POLL_MS = 30_000;

/** A local calendar day as `YYYY-MM-DD`. */
export function localDay(at: number, daysBack = 0): string {
  const now = new Date(at);
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}

/**
 * The day of one repository while the calling view is open. `date` null is today, also after midnight.
 * A day that is read stays when a later read fails; its `observed_at` shows the age.
 */
export function createDayFeed(options: {
  readonly origin: Accessor<string | null>;
  readonly repositoryId: Accessor<string | null>;
  readonly date: Accessor<string | null>;
}): Accessor<DayRead> {
  const read = signal<DayRead>({ state: "pending" });
  effect(() => {
    const origin = options.origin();
    const repositoryId = options.repositoryId();
    const chosen = options.date();
    read.set({ state: "pending" });
    if (origin === null || repositoryId === null) return;
    const ended = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let shown: { readonly date: string; readonly etag: string | null } | null = null;
    const next = async (): Promise<void> => {
      const date = chosen ?? localDay(Date.now());
      if (shown !== null && shown.date !== date) {
        shown = null;
        read.set({ state: "pending" });
      }
      const answer = await getConditionalJson(
        origin, `/api/v1/repositories/${encodeURIComponent(repositoryId)}/board/day?date=${date}`, shown?.etag ?? null, ended.signal,
      );
      if (ended.signal.aborted) return;
      let wait = READY_POLL_MS;
      if (answer.status === 200) {
        try {
          const day = decodeBoardDay(answer.body);
          shown = { date, etag: answer.etag };
          read.set({ state: "ok", day });
        } catch {
          if (shown === null) read.set({ state: "unavailable", reason: "day_invalid" });
        }
      } else if (answer.status === "refused" && answer.code === "day_pending") {
        wait = PENDING_POLL_MS;
      } else if (answer.status !== 304 && shown === null) {
        const code = answer.status === "refused" ? answer.code : "unreachable";
        read.set({ state: "unavailable", reason: BOARD_DAY_READ_FAILURES.find((reason) => reason === code) ?? "unreachable" });
      }
      timer = setTimeout(() => void next(), wait);
    };
    void next();
    return () => {
      clearTimeout(timer);
      ended.abort();
    };
  });
  return read;
}
