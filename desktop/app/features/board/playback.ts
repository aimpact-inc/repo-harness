import { computed, effect, signal, type Accessor } from "nsh";
import type { BoardDayV1 } from "@rh/core/board/day";

export const SPEEDS = [1, 2, 4] as const;
export type Speed = (typeof SPEEDS)[number];

/** At speed 1, a full day plays in one minute. */
const DAY_RATE = 24 * 60;
const STEP_MS = 50;
/** Playback starts this long before the first event of the day, not at midnight. */
const LEAD_MS = 10 * 60_000;

/**
 * The time that the page shows. Null is the end of what was read, so a new read moves it forward; a chosen time is
 * absolute, so a new read leaves it alone.
 */
export function createPlayback(day: Accessor<Pick<BoardDayV1, "from" | "to" | "events"> | null>) {
  const chosen = signal<number | null>(null);
  const playing = signal(false);
  const dragging = signal(false);
  const speed = signal<Speed>(1);
  const from = computed(() => Date.parse(day()?.from ?? "") || 0);
  const to = computed(() => Date.parse(day()?.to ?? "") || 0);
  const at = computed(() => Math.min(Math.max(chosen() ?? to(), from()), to()));
  const start = (): number => {
    const first = day()?.events.find((event) => Date.parse(event.at) >= from());
    return first === undefined ? from() : Math.max(from(), Date.parse(first.at) - LEAD_MS);
  };
  const live = (): void => {
    playing.set(false);
    chosen.set(null);
  };
  effect(() => {
    if (!playing()) return;
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      const next = at() + (now - last) * DAY_RATE * speed();
      last = now;
      if (next >= to()) live(); else chosen.set(next);
    }, STEP_MS);
    return () => clearInterval(timer);
  });
  return {
    at, from, to, playing, dragging, speed, live,
    atEnd: computed(() => chosen() === null),
    toggle: (): void => {
      if (!playing() && at() >= to()) chosen.set(start());
      playing.set(!playing());
    },
    seek: (time: number): void => {
      playing.set(false);
      chosen.set(time >= to() ? null : time);
    },
  };
}
