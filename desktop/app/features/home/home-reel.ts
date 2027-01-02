import { computed, effect, signal, type Accessor } from "nsh";

/** One second of the reel is at least this much of the day, so a working day plays in about 25 seconds. */
const RATE = 24 * 60;
/** A quiet stretch plays no longer than this. */
const QUIET_MS = 1_600;
/** The longest reel. A busy day plays faster. */
export const REEL_MS = 26_000;
/** What a moment needs to be seen: a crate arrives, a rocket lifts off. */
export const MOMENT_MS = 2_000;
const LEAD_MS = 600;
const STEP_MS = 40;

/** Maps the day to a short film: the clock runs through the work and hurries through the quiet hours. */
export interface Reel {
  readonly length: number;
  readonly timeAt: (position: number) => number;
  readonly positionOf: (time: number) => number;
}

export function dayReel(from: number, to: number, times: readonly number[]): Reel {
  const inside = [...new Set(times.filter(time => time >= from && time <= to))].sort((a, b) => a - b);
  const first = inside[0];
  const start = first === undefined ? from : Math.max(from, first - LEAD_MS * RATE);
  const marks = [start, ...inside.filter(time => time > start), ...(to > (inside.at(-1) ?? start) ? [to] : [])];
  const weights = marks.slice(1).map((time, i) => Math.min(QUIET_MS, (time - marks[i]!) / RATE));
  const scale = Math.min(1, (REEL_MS - MOMENT_MS) / Math.max(1, weights.reduce((sum, weight) => sum + weight, 0)));
  const places = [0];
  for (const weight of weights) places.push(places.at(-1)! + weight * scale);
  // The last moment of the day also gets its time.
  const last = first === undefined ? 0 : places[marks.indexOf(inside.at(-1)!)]!;
  const length = Math.max(places.at(-1)!, last + MOMENT_MS);
  const between = (value: number, a: readonly number[], b: readonly number[]): number => {
    if (value <= a[0]!) return b[0]!;
    for (let i = 1; i < a.length; i += 1) {
      if (value < a[i]!) return b[i - 1]! + ((value - a[i - 1]!) / (a[i]! - a[i - 1]!)) * (b[i]! - b[i - 1]!);
    }
    return b.at(-1)!;
  };
  return { length, timeAt: position => between(position, places, marks), positionOf: time => between(time, marks, places) };
}

/** Null is the end: the present, or the end of the day that is shown. */
export function createReelPlayer(reel: Accessor<Reel>) {
  const place = signal<number | null>(null);
  const playing = signal(false);
  const at = computed(() => Math.min(place() ?? reel().length, reel().length));
  const rest = (): void => { playing.set(false); place.set(null); };
  effect(() => {
    if (!playing()) return;
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      const next = at() + (now - last);
      last = now;
      if (next >= reel().length) rest(); else place.set(next);
    }, STEP_MS);
    return () => clearInterval(timer);
  });
  return {
    at, playing, rest,
    atEnd: computed(() => place() === null),
    toggle: (): void => {
      if (!playing() && place() === null) place.set(0);
      playing.set(!playing());
    },
    seek: (position: number): void => {
      playing.set(false);
      place.set(position >= reel().length ? null : Math.max(0, position));
    },
  };
}
