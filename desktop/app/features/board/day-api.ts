import { effect, signal, type Accessor } from "nsh";
import type { BoardDayV2 } from "@rh/core/board/day";
import { BOARD_DAY_READ_FAILURES, decodeBoardDayView, type BoardDayReadFailure } from "@rh/core/operator/board-day";
import { getConditionalJson } from "../../api/client";
import { t } from "../../i18n";

export type DayReason = BoardDayReadFailure | "unreachable";
export type DayRead =
  | { readonly state: "pending" }
  | { readonly state: "ok" | "stale"; readonly day: BoardDayV2 }
  | { readonly state: "unavailable"; readonly reason: DayReason };

/** Line and Campus measure different facts. An unavailable writer source is
 * unknown, not a zero denominator and not a reason to hide the Line. */
export function recordedCoverageWords(day: BoardDayV2): string {
  const { coverage } = day;
  if (coverage.status === 'unmeasurable') return [
    t('factory.replay.coverageUnknown', { reason: t(`factory.replay.coverage.${coverage.reason}`) }),
    ...(day.missing.some(gap => gap.source === 'writers' && gap.reason === 'not_read') ? [t('factory.replay.coverageCampusUnknown')] : []),
  ].join(' · ');
  return [
    t('factory.replay.coverageLine', { facts: coverage.github_facts, merged: coverage.merged }),
    coverage.complete === null || coverage.work_start === null
      ? t('factory.replay.coverageCampusUnknown')
      : t('factory.replay.coverageCampus', { starts: coverage.work_start, complete: coverage.complete, merged: coverage.merged }),
  ].join(' · ');
}

const PENDING_POLL_MS = 3_000;
/** The server reads GitHub at most once in two minutes; this only asks its memory. */
const READY_POLL_MS = 30_000;

/** A local calendar day as `YYYY-MM-DD`. */
export function localDay(at: number, daysBack = 0): string {
  const now = new Date(at);
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}

/** Keep a single subscription per visible repository when switching between the campus and a line. */
export function createDayFeeds(options: {
  readonly origin: Accessor<string | null>;
  readonly ids: Accessor<readonly string[]>;
  readonly date: Accessor<string | null>;
}) {
  const reads = signal<ReadonlyMap<string, DayRead>>(new Map());
  effect(() => {
    const origin = options.origin();
    const date = options.date();
    const active = new Map<string, () => void>();
    reads.set(new Map());
    if (!origin) return;
    effect(() => {
      const ids = new Set(options.ids());
      for (const [id, stop] of active) {
        if (!ids.has(id)) {
          stop();
          active.delete(id);
          reads.update((prev) => {
            const next = new Map(prev);
            next.delete(id);
            return next;
          });
        }
      }
      for (const id of ids) {
        if (!active.has(id)) {
          active.set(id, watchDay(origin, id, date, (read) => reads.update((prev) => new Map(prev).set(id, read))));
        }
      }
    });
    return () => { for (const stop of active.values()) stop(); };
  });
  return reads;
}

/** Only retain a good read when server explicitly reports same-scope stale data. */
function watchDay(origin: string, repositoryId: string, chosen: string | null, publish: (value: DayRead) => void) {
  const ended = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let shown: { readonly date: string; readonly etag: string | null } | null = null;
  const next = async (): Promise<void> => {
    const date = chosen ?? localDay(Date.now());
    if (shown !== null && shown.date !== date) {
      shown = null;
      publish({ state: "pending" });
    }
    const answer = await getConditionalJson(
      origin, `/api/v1/repositories/${encodeURIComponent(repositoryId)}/board/day?date=${date}`, shown?.etag ?? null, ended.signal,
    );
    if (ended.signal.aborted) return;
    let wait = READY_POLL_MS;
    if (answer.status === 200) {
      try {
        const view = decodeBoardDayView(answer.body);
        shown = { date, etag: answer.etag };
        publish({ state: view.state === "ready" ? "ok" : "stale", day: view.day });
      } catch {
        shown = null;
        publish({ state: "unavailable", reason: "day_invalid" });
      }
    } else if (answer.status === "refused" && answer.code === "day_pending") {
      wait = PENDING_POLL_MS;
      shown = null;
      publish({ state: "pending" });
    } else if (answer.status !== 304) {
      shown = null;
      const code = answer.status === "refused" ? answer.code : "unreachable";
      publish({ state: "unavailable", reason: BOARD_DAY_READ_FAILURES.find((reason) => reason === code) ?? "unreachable" });
    }
    timer = setTimeout(() => void next(), wait);
  };
  void next();
  return () => {
    clearTimeout(timer);
    ended.abort();
  };
}
