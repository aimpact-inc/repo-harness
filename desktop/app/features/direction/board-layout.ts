// Places a whiteboard: the goal in the middle, and what hangs on it to the left or to the right. One branch is open at a time.
import type { Point } from "nsh";
import { GOAL, type BoardEntry, type DirectionBoard } from "@rh/core/operator/whiteboard";

export type Side = "left" | "right";
/** The side of each module by its id. */
export type Sides = Readonly<Record<string, Side>>;

export interface Rect extends Point {
  readonly width: number;
  readonly height: number;
}

export interface PlacedBoard {
  readonly sides: Sides;
  /** The boxes of the goal and of every entry in view. */
  readonly boxes: ReadonlyMap<string, Rect>;
  /** From a parent to its entry. An open entry has none, because nobody has settled where it leads. */
  readonly edges: readonly { readonly from: string; readonly to: string; readonly points: readonly Point[] }[];
}

export interface BoardMeasure {
  /** `depth` 0 is the goal, 1 what hangs on it, 2 and more what hangs on that. */
  readonly box: (id: string, depth: number) => { readonly width: number; readonly height: number };
}

const COLUMN_GAP = 40;
const ROW_GAP = 10;
const MODULE_GAP = 28;

type Children = ReadonlyMap<string | null, readonly BoardEntry[]>;

const childrenOf = ({ entries }: DirectionBoard): Children =>
  new Map(entries.map(({ parent }) => [parent, entries.filter((entry) => entry.parent === parent)]));
const countOf = (children: Children, id: string): number =>
  (children.get(id) ?? []).reduce((sum, entry) => sum + countOf(children, entry.id), 1);

/**
 * A module keeps the side of `kept`, so the reader finds it where it was, and a new one goes to the side with fewer
 * entries. A board without kept sides is cut once, in text order, where both sides have the most equal number.
 */
export function boardSides(board: DirectionBoard, kept: Sides): Sides {
  const children = childrenOf(board);
  const modules = (children.get(GOAL) ?? []).map(({ id }) => ({ id, count: countOf(children, id) }));
  const sum = (own: typeof modules) => own.reduce((all, { count }) => all + count, 0);
  if (!modules.some(({ id }) => Object.hasOwn(kept, id))) {
    const uneven = (cut: number) => Math.abs(sum(modules.slice(0, cut)) - sum(modules.slice(cut)));
    const cut = modules.reduce((best, _, index) => (uneven(index + 1) < uneven(best) ? index + 1 : best), 0);
    return Object.fromEntries(modules.map(({ id }, index) => [id, index < cut ? "left" : "right"]));
  }
  const sides: Record<string, Side> = {};
  for (const { id } of modules) if (Object.hasOwn(kept, id)) sides[id] = kept[id]!;
  for (const { id } of modules) {
    if (Object.hasOwn(sides, id)) continue;
    const on = (side: Side) => sum(modules.filter((each) => sides[each.id] === side));
    sides[id] = on("left") < on("right") ? "left" : "right";
  }
  return sides;
}

/** The entries from the one on the goal down to `id`. Empty for the goal and for an entry that does not hang on it. */
export function pathTo(board: DirectionBoard, id: string): readonly string[] {
  const parents = new Map(board.entries.map((entry) => [entry.id, entry.parent]));
  const path: string[] = [];
  let at: string | null = id;
  for (; at !== null && at !== GOAL; at = parents.get(at) ?? null) path.unshift(at);
  return at === GOAL ? path : [];
}

/** The open boxes after a look at `id`: down to it when something hangs on it, else down to its parent. */
export const openedAt = (board: DirectionBoard, id: string): readonly string[] =>
  pathTo(board, id).filter((each) => board.entries.some((entry) => entry.parent === each));

/**
 * Where a mark of `ids` shows: on the entry itself, or on the closed box that hides it. An entry without a place in the
 * graph has none.
 */
export function shownAt(board: DirectionBoard, open: readonly string[], ids: Iterable<string>): ReadonlySet<string> {
  return new Set([...ids].flatMap((id) => {
    const path = pathTo(board, id);
    const at = path.find((each) => !open.includes(each)) ?? path.at(-1);
    return at === undefined ? [] : [at];
  }));
}

/** As `shownAt`, among the boxes in view. The goal leads back to the side that is away, so it carries the marks of that side. */
export const markedBoxes = ({ board, boxes, open }: Pick<PlacedBoard, "boxes"> & { readonly board: DirectionBoard; readonly open: readonly string[] }, ids: Iterable<string>): ReadonlySet<string> =>
  new Set([...shownAt(board, open, ids)].map((id) => (boxes.has(id) ? id : GOAL)));

/** The entries that the owner has to judge: first the own choices that the PM replaced, then what nobody has proven. */
export const entriesToCheck = ({ entries }: DirectionBoard): readonly BoardEntry[] =>
  [...entries.filter((entry) => entry.replacesOwner), ...entries.filter((entry) => entry.standing === "assumed")];

/** The entries that do not hang on the goal, each after the one that it hangs on, with its depth below the first. */
export function looseEntries(board: DirectionBoard): readonly { readonly entry: BoardEntry; readonly depth: number }[] {
  const children = childrenOf(board);
  const walk = (entry: BoardEntry, depth: number): { entry: BoardEntry; depth: number }[] =>
    [{ entry, depth }, ...(children.get(entry.id) ?? []).flatMap((each) => walk(each, depth + 1))];
  return (children.get(null) ?? []).flatMap((entry) => walk(entry, 0));
}

/** With a path this long the goal is a small box and the other side leaves, so that the open branch keeps its size. */
export const DEEP = 2;

/** `path` is the open branch from the goal down. Only its boxes show what hangs on them. */
export function layoutBoard(board: DirectionBoard, kept: Sides, path: readonly string[], measure: BoardMeasure): PlacedBoard {
  const children = childrenOf(board);
  const sides = boardSides(board, kept);
  const boxes = new Map<string, Rect>();
  const edges: { from: string; to: string; points: Point[] }[] = [];
  const goal = measure.box(GOAL, 0);
  boxes.set(GOAL, { ...goal, x: -goal.width / 2, y: -goal.height / 2 });

  /** Stands `own` in one column beside `parent`, with the middle of the column at the middle of the parent. */
  const column = (own: readonly BoardEntry[], parent: string, depth: number, side: Side) => {
    const from = boxes.get(parent)!;
    const gap = depth === 1 ? MODULE_GAP : ROW_GAP;
    const sizes = own.map(({ id }) => measure.box(id, depth));
    let y = from.y + from.height / 2 - sizes.reduce((sum, { height }) => sum + height + gap, -gap) / 2;
    own.forEach((entry, index) => {
      const { width, height } = sizes[index]!;
      const box = { width, height, x: side === "right" ? from.x + from.width + COLUMN_GAP : from.x - COLUMN_GAP - width, y };
      boxes.set(entry.id, box);
      if (entry.standing !== "open") edges.push({ from: parent, to: entry.id, points: elbow(from, box, side) });
      y += height + gap;
    });
    const open = own.find(({ id }) => path[depth - 1] === id);
    if (open) column(children.get(open.id) ?? [], open.id, depth + 1, side);
  };
  const first = children.get(GOAL) ?? [];
  const only = path.length >= DEEP ? sides[path[0]!] : undefined;
  for (const side of ["left", "right"] as const) {
    if (only === undefined || side === only) column(first.filter(({ id }) => sides[id] === side), GOAL, 1, side);
  }
  return { sides, boxes, edges };
}

/** From the side of the parent, over the middle of the gap, to the near side of the entry. */
export function elbow(from: Rect, to: Rect, side: Side): Point[] {
  const start = { x: side === "right" ? from.x + from.width : from.x, y: from.y + from.height / 2 };
  const end = { x: side === "right" ? to.x : to.x + to.width, y: to.y + to.height / 2 };
  const middle = side === "right" ? end.x - COLUMN_GAP / 2 : end.x + COLUMN_GAP / 2;
  return Math.abs(start.y - end.y) < 0.5
    ? [start, { x: end.x, y: start.y }]
    : [start, { x: middle, y: start.y }, { x: middle, y: end.y }, end];
}
