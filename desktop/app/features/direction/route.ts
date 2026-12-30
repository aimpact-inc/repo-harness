// Lines of horizontal and vertical runs with round corners, and the tracks that keep the lines of one gap apart.
import type { Point } from "nsh";

/** Space between an arrow's tip and the box that it points at. */
export const TIP_GAP = 3;
/** Distance between two lines side by side. */
export const TRACK = 8;
/** Least distance between the ends of lines on one side of a box. */
export const PORT_GAP = 8;
const CORNER = 6;
const ARROW_LENGTH = 4;
const ARROW_HALF_WIDTH = 3.5;
/** Two lines nearer than this look like one. */
const APART = 4;

const same = (a: Point, b: Point) => a.x === b.x && a.y === b.y;

/** The points where a line turns, without the ones that it passes straight. */
export function corners(points: readonly Point[]): Point[] {
  const out: Point[] = [];
  for (const at of points) {
    const a = out.at(-2);
    const b = out.at(-1);
    if (a && b && ((a.x === b.x && b.x === at.x) || (a.y === b.y && b.y === at.y))) out.pop();
    const last = out.at(-1);
    if (!last || !same(last, at)) out.push(at);
  }
  return out;
}

/** SVG path data of the line through `turns`, with round corners. */
export function linePath(turns: readonly Point[]): string {
  const long = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);
  const toward = (from: Point, to: Point, by: number): Point => {
    const part = Math.min(by / long(from, to), 0.5);
    return { x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part };
  };
  const put = (at: Point) => `${at.x} ${at.y}`;
  let path = `M${put(turns[0]!)}`;
  for (let i = 1; i + 1 < turns.length; i++) {
    const [before, at, after] = [turns[i - 1]!, turns[i]!, turns[i + 1]!];
    const round = Math.min(CORNER, Math.min(long(before, at), long(at, after)) / 2);
    path += `L${put(toward(at, before, round))}Q${put(at)} ${put(toward(at, after, round))}`;
  }
  return path + `L${put(turns.at(-1)!)}`;
}

/** The open arrowhead at the end of a line: a wing, the tip, a wing. */
export function arrowhead(turns: readonly Point[]): readonly [Point, Point, Point] {
  const tip = turns.at(-1)!;
  const from = turns.at(-2)!;
  const long = Math.hypot(tip.x - from.x, tip.y - from.y);
  const ux = (tip.x - from.x) / long;
  const uy = (tip.y - from.y) / long;
  const base = { x: tip.x - ux * ARROW_LENGTH, y: tip.y - uy * ARROW_LENGTH };
  const wing = { x: -uy * ARROW_HALF_WIDTH, y: ux * ARROW_HALF_WIDTH };
  return [{ x: base.x + wing.x, y: base.y + wing.y }, tip, { x: base.x - wing.x, y: base.y - wing.y }];
}

/** One line's way across a gap: it enters at `from`, runs along the gap on its track, and leaves at `to`. */
export interface Crossing {
  readonly from: number;
  readonly to: number;
}

const low = (c: Crossing) => Math.min(c.from, c.to);
const high = (c: Crossing) => Math.max(c.from, c.to);
const covers = (c: Crossing, at: number) => low(c) < at && at < high(c);
const meets = (a: Crossing, b: Crossing) => low(a) - TRACK < high(b) && low(b) - TRACK < high(a);

/** Whether one line lies on the other where `first` has the earlier track. */
export const hides = (first: Crossing, later: Crossing) => Math.abs(first.to - later.from) < APART;

/** How bad it is to give `first` the earlier track: lines that cross, or worse, lie on one another. */
const cost = (first: Crossing, later: Crossing) =>
  Number(covers(first, later.from)) + Number(covers(later, first.to)) + 1000 * Number(hides(first, later));

/** The track of each crossing, counted from the side where the lines enter, and how many tracks there are. */
export function tracks(crossings: readonly Crossing[]): { readonly track: readonly number[]; readonly count: number } {
  const order: number[] = [];
  /** Puts a crossing at its best place among the others, but at `now` when no place is better. */
  const put = (index: number, now: number): boolean => {
    const own = crossings[index]!;
    // The cost of the place before every other one, then of each next place.
    let sum = order.reduce((all, other) => all + cost(own, crossings[other]!), 0);
    const sums = [sum, ...order.map(other => (sum += cost(crossings[other]!, own) - cost(own, crossings[other]!)))];
    const best = Math.min(...sums);
    const place = sums[now] === best ? now : sums.indexOf(best);
    order.splice(place, 0, index);
    return place !== now;
  };
  crossings.forEach((_, index) => put(index, 0));
  // A line that came early can have a better place among the later ones. Each move lowers the cost, so it ends.
  for (let moved = true; moved;) {
    moved = false;
    for (const index of [...order]) {
      const now = order.indexOf(index);
      order.splice(now, 1);
      moved = put(index, now) || moved;
    }
  }
  const track = crossings.map(() => 0);
  order.forEach((index, at) => {
    for (const before of order.slice(0, at)) {
      if (meets(crossings[before]!, crossings[index]!)) track[index] = Math.max(track[index]!, track[before]! + 1);
    }
  });
  return { track, count: track.reduce((most, own) => Math.max(most, own + 1), 0) };
}
