// Places a whiteboard: the goal in the middle, and each module with its entries to the left or to the right of it.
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
  /** The boxes of the goal and of every entry. */
  readonly boxes: ReadonlyMap<string, Rect>;
  /** From a parent to its entry. An open entry has none, because nobody has settled where it leads. */
  readonly edges: readonly { readonly from: string; readonly to: string; readonly points: readonly Point[] }[];
}

export interface BoardMeasure {
  /** `depth` 0 is the goal and an entry below it, 1 a module, 2 and more what hangs on a module. */
  readonly box: (id: string, depth: number) => { readonly width: number; readonly height: number };
}

const COLUMN_GAP = 32;
const ROW_GAP = 8;
const MODULE_GAP = 20;
/** Of an entry under an open one, in the column below the goal. One indent stays clear of the lines beside the goal. */
const INDENT = 12;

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

export function layoutBoard(board: DirectionBoard, kept: Sides, measure: BoardMeasure): PlacedBoard {
  const children = childrenOf(board);
  const sides = boardSides(board, kept);
  const boxes = new Map<string, Rect>();
  const edges: { from: string; to: string; points: Point[] }[] = [];

  const goal = measure.box(GOAL, 0);
  boxes.set(GOAL, { ...goal, x: -goal.width / 2, y: -goal.height / 2 });

  // The widest box of each depth sets its column, so the boxes of a column start at one line.
  const widths: number[] = [];
  const widen = (id: string, depth: number) => {
    widths[depth] = Math.max(widths[depth] ?? 0, measure.box(id, depth).width);
    for (const entry of children.get(id) ?? []) widen(entry.id, depth + 1);
  };
  for (const { id } of children.get(GOAL) ?? []) widen(id, 1);

  const heightOf = (id: string, depth: number): number => {
    const below = children.get(id) ?? [];
    const stack = below.reduce((sum, entry) => sum + heightOf(entry.id, depth + 1), Math.max(0, below.length - 1) * ROW_GAP);
    return Math.max(measure.box(id, depth).height, stack);
  };
  const place = (entry: BoardEntry, depth: number, side: Side, near: number, top: number) => {
    const { width, height } = measure.box(entry.id, depth);
    const room = heightOf(entry.id, depth);
    const box = { width, height, x: side === "right" ? near : near - width, y: top + (room - height) / 2 };
    boxes.set(entry.id, box);
    if (entry.standing !== "open") edges.push({ from: entry.parent!, to: entry.id, points: elbow(boxes.get(entry.parent!)!, box, side) });
    const below = children.get(entry.id) ?? [];
    const next = near + (side === "right" ? 1 : -1) * (widths[depth]! + COLUMN_GAP);
    const stack = below.reduce((sum, each) => sum + heightOf(each.id, depth + 1), Math.max(0, below.length - 1) * ROW_GAP);
    let y = top + (room - stack) / 2;
    for (const each of below) {
      place(each, depth + 1, side, next, y);
      y += heightOf(each.id, depth + 1) + ROW_GAP;
    }
  };
  for (const side of ["left", "right"] as const) {
    const modules = (children.get(GOAL) ?? []).filter(({ id }) => sides[id] === side);
    const total = modules.reduce((sum, { id }) => sum + heightOf(id, 1), Math.max(0, modules.length - 1) * MODULE_GAP);
    let y = -total / 2;
    for (const entry of modules) {
      place(entry, 1, side, (side === "right" ? 1 : -1) * (goal.width / 2 + COLUMN_GAP), y);
      y += heightOf(entry.id, 1) + MODULE_GAP;
    }
  }

  // The open entries without a parent, and what hangs on them, stand in one column below the goal.
  // A deeper chain would reach the modules beside the goal, so the column then begins below them.
  const deep = (children.get(null) ?? []).some(({ id }) => (children.get(id) ?? []).some((each) => children.has(each.id)));
  const above = deep ? [...boxes.values()] : [boxes.get(GOAL)!];
  let y = Math.max(...above.map((box) => box.y + box.height)) + MODULE_GAP;
  const stand = (entry: BoardEntry, indent: number) => {
    const size = measure.box(entry.id, 0);
    const box = { ...size, x: indent - size.width / 2, y };
    boxes.set(entry.id, box);
    y += box.height + ROW_GAP;
    if (entry.parent !== null && entry.standing !== "open") {
      // Down from the parent, then into the entry. The indent keeps the line free of the boxes between them.
      const from = boxes.get(entry.parent)!;
      const x = from.x + INDENT / 2;
      const middle = box.y + box.height / 2;
      edges.push({ from: entry.parent, to: entry.id, points: [{ x, y: from.y + from.height }, { x, y: middle }, { x: box.x, y: middle }] });
    }
    for (const each of children.get(entry.id) ?? []) stand(each, indent + INDENT);
  };
  for (const entry of children.get(null) ?? []) stand(entry, 0);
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
