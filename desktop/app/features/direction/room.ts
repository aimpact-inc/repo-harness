// Finds rows of boxes that fill a view. dagre gives every line its own step down, so a chart with many lines gets many
// short rows and is small on the screen. Here two boxes that a line joins can stand side by side in one row, and each
// box can stand in another row, as long as no line that leads down then leads up.
import type { Size } from "./layout";

/** What the search needs to know of the chart, in the sizes across and along. */
export interface Rows {
  readonly sizes: readonly Size[];
  readonly links: readonly (readonly [from: number, to: number])[];
  /** The lines with an arrow at each end: they can lead either way. */
  readonly both: readonly boolean[];
  /** The row of each box that dagre gives. */
  readonly start: readonly number[];
  readonly room: Size;
  /** Least gaps: between boxes of a row, between boxes that a line joins in it, beside a line that passes, between rows. */
  readonly gaps: { readonly box: number; readonly joined: number; readonly line: number; readonly row: number; readonly track: number };
}

/** How many plans go from one step of the search to the next, and how many it returns. */
const BEAM = 8;
const STEPS = 12;
/**
 * How many boxes and lines the search looks at, over all plans. The script engine cuts off a call that runs for 2 s, so
 * the work must have an end that the size of the chart does not move. A count gives the same rows on every machine.
 */
const WORK = 150_000;
/** The same for the layouts of the best plans: a chart with many parts gets fewer, and a very large one none. */
const DRAWN = 12_000;
/** The canvas draws no chart larger than this. */
const MOST_ZOOM = 1.25;

/** How large a chart is drawn in the room. */
export const zoomIn = (size: Size, room: Size) => Math.min(MOST_ZOOM, room.width / size.width, room.height / size.height);

/** The best rows by an estimate, best first. The layout of each tells which is really the best. */
export function rowsFor(rows: Rows): (readonly number[])[] {
  const { sizes, start } = rows;
  const parts = sizes.length + rows.links.length;
  const plans = Math.min(BEAM, Math.floor(DRAWN / parts ** 2));
  if (!plans) return [];
  const most = WORK / parts;
  const seen = new Map<string, { readonly layer: readonly number[]; readonly worth: number }>();
  const visit = (raw: readonly number[]) => {
    if (seen.size >= most) return [];
    const used = [...new Set(raw)].sort((a, b) => a - b);
    const at = new Map(used.map((own, index) => [own, index]));
    const layer = raw.map(own => at.get(own)!);
    const key = layer.join();
    if (seen.has(key)) return [];
    const own = { layer, worth: allowed(rows, layer) ? worth(rows, layer) : -Infinity };
    seen.set(key, own);
    return own.worth > -Infinity ? [own] : [];
  };
  let beam = visit(start);
  if (!beam.length) return [];
  for (let step = 0; step < STEPS; step++) {
    const next = beam.flatMap(({ layer }) => {
      const count = Math.max(...layer) + 1;
      return [
        // A row joins the one above it.
        ...Array.from({ length: count - 1 }, (_, at) => layer.map(own => (own > at ? own - 1 : own))),
        // A box goes to another row, or to a new one between two.
        ...sizes.flatMap((_, box) => Array.from({ length: 2 * count + 1 }, (_, at) => at / 2 - 0.5)
          .filter(to => to !== layer[box]).map(to => layer.map((own, index) => (index === box ? to : own)))),
      ].flatMap(visit);
    });
    const best = [...beam, ...next].sort((a, b) => b.worth - a.worth).slice(0, BEAM);
    if (best.every((own, at) => own === beam[at])) break;
    beam = best;
  }
  return beam.slice(0, plans).map(own => own.layer);
}

/** No line changes from down to up, and the lines inside a row can join neighbours only. */
function allowed({ links, both, start }: Rows, layer: readonly number[]): boolean {
  const next = layer.map((): number[] => []);
  for (const [index, [from, to]] of links.entries()) {
    if (from === to) continue;
    if (!both[index] && start[from]! < start[to]! && layer[from]! > layer[to]!) return false;
    if (layer[from] !== layer[to]) continue;
    next[from]!.push(to);
    next[to]!.push(from);
  }
  // Rows of neighbours are chains: no box has three neighbours, and no chain closes.
  const met = new Set<number>();
  const closes = (box: number, came: number): boolean => {
    if (met.has(box)) return true;
    met.add(box);
    return next[box]!.some(other => other !== came && closes(other, box));
  };
  return next.every((own, box) => own.length <= 2 && new Set(own).size === own.length && (met.has(box) || !closes(box, -1)));
}

/** The zoom that the chart will have, less for the lines that pass rows. */
function worth({ sizes, links, room, gaps }: Rows, layer: readonly number[]): number {
  const count = Math.max(...layer) + 1;
  const width = new Array<number>(count).fill(0), height = new Array<number>(count).fill(0), turns = new Array<number>(count).fill(0);
  sizes.forEach((size, box) => {
    const row = layer[box]!;
    width[row]! += size.width + gaps.box;
    height[row] = Math.max(height[row]!, size.height);
  });
  let passes = 0;
  for (const [from, to] of links) {
    const [upper, lower] = layer[from]! < layer[to]! ? [layer[from]!, layer[to]!] : [layer[to]!, layer[from]!];
    if (upper === lower) width[upper]! += gaps.joined - gaps.box;
    for (let row = upper; row < lower; row++) turns[row]!++;
    for (let row = upper + 1; row < lower; row++) {
      width[row]! += gaps.line;
      passes++;
    }
  }
  const along = height.reduce((all, own) => all + own, 0)
    + turns.slice(0, -1).reduce((all, own) => all + gaps.row + gaps.track * own / 3, 0);
  return zoomIn({ width: Math.max(...width) - gaps.box, height: along }, room) * (1 - 0.01 * passes);
}
