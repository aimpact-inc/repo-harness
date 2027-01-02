import { computed, effect, signal, type Accessor } from "nsh";
import type { BoardDayV1 } from "@rh/core/board/day";
import { dayReel, MOMENT_MS } from "../home/home-reel";
import { FLIGHT_MS } from "./MergeRocket";

export const SPEEDS = [1, 2, 0.5] as const;
export type Speed = (typeof SPEEDS)[number];

const STEP_MS = 50;

/**
 * The time that the page shows, on the same reel as Home. Null is the end of what was read, so a new read moves it
 * forward; a chosen time is absolute, so a new read leaves it alone.
 */
export function createPlayback(day: Accessor<Pick<BoardDayV1, "from" | "to" | "events"> | null>) {
  /** `after` is the part of the reel that follows the last time of the day, where the last moment ends. */
  const chosen = signal<{ readonly time: number; readonly after: number } | null>(null);
  const playing = signal(false);
  const dragging = signal(false);
  const speed = signal<Speed>(1);
  const from = computed(() => Date.parse(day()?.from ?? "") || 0);
  const to = computed(() => Date.parse(day()?.to ?? "") || 0);
  const reel = computed(() => dayReel(from(), to(), (day()?.events ?? []).map((event) => Date.parse(event.at))));
  const at = computed(() => Math.min(Math.max(chosen()?.time ?? to(), from()), to()));
  const atEnd = computed(() => chosen() === null);
  const length = computed(() => reel().length);
  const place = computed(() => (atEnd() ? length() : Math.min(length(), reel().positionOf(at()) + chosen()!.after)));
  const live = (): void => {
    playing.set(false);
    chosen.set(null);
  };
  const move = (next: number): void => {
    const time = reel().timeAt(Math.max(0, next));
    chosen.set({ time, after: Math.max(0, next - reel().positionOf(time)) });
  };
  effect(() => {
    if (!playing()) return;
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      const next = place() + (now - last) * speed();
      last = now;
      if (next >= length()) live(); else move(next);
    }, STEP_MS);
    return () => clearInterval(timer);
  });
  return {
    at, from, playing, dragging, speed, live, atEnd, place, length,
    placeOf: (time: number): number => reel().positionOf(time),
    /** How long ago `time` was, as a part of the show: `FLIGHT_MS` is one whole moment. Nothing is new at rest. */
    age: (time: number): number =>
      (atEnd() || time < from() ? FLIGHT_MS * 2 : ((place() - reel().positionOf(time)) / MOMENT_MS) * FLIGHT_MS),
    toggle: (): void => {
      if (!playing() && atEnd()) move(0);
      playing.set(!playing());
    },
    show: (next: number): void => {
      playing.set(false);
      if (next >= length()) live(); else move(next);
    },
    seek: (time: number): void => {
      playing.set(false);
      chosen.set(time >= to() ? null : { time, after: 0 });
    },
  };
}
