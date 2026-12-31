// Places the feature tree: the goal in the middle and the user needs to the left and to the right of it. One branch is
// open at a time. Its levels stand in columns, and the columns farthest from its end leave when the room is too narrow.
import { findFeature, type FeatureNeedNode, type FeatureNode } from "@rh/core/operator/feature-tree-view";
import { elbow, type PlacedBoard, type Rect, type Side } from "../direction/board-layout";

export type TreeNode = FeatureNeedNode | FeatureNode;

export const GOAL_BOX = "goal";
/** The control on the outer edge of a box that opens or closes it. */
export const toggleOf = (id: string) => `open:${id}`;
/** The box that stands for the cancelled features of a box. */
export const cancelledOf = (id: string) => `cancelled:${id}`;

export interface TreeView {
  /** The open boxes from the need down. Empty: nothing is open. */
  readonly path: readonly string[];
  /** With nothing open: only the needs, or the needs with their features. */
  readonly levels: 1 | 2;
  /** The boxes whose cancelled features are shown. */
  readonly cancelled: ReadonlySet<string>;
}

export interface TreeMeasure {
  readonly width: number;
  /** The height of a box, and of the goal for null. */
  readonly height: (node: TreeNode | null, width: number) => number;
}

export interface PlacedTree extends Pick<PlacedBoard, "boxes" | "edges"> {
  /** The visible boxes with their nodes. */
  readonly nodes: ReadonlyMap<string, TreeNode>;
  readonly sides: ReadonlyMap<string, Side>;
}

export const GOAL_WIDTH = 216;
export const BOX_WIDTH = 212;
export const TOGGLE = 28;
const COLUMN_GAP = 48;
const ROW_GAP = 10;
const NEED_GAP = 20;
const CHIP = 30;

const isCancelled = (node: TreeNode) => "state" in node && node.state === "cancelled";
export const cancelledIn = (node: TreeNode) => node.features.filter(isCancelled);

/** The needs in the order of the file: the first half to the left. */
export const needSide = (needs: readonly FeatureNeedNode[], id: string): Side =>
  needs.findIndex((need) => need.id === id) < Math.ceil(needs.length / 2) ? "left" : "right";

/** The part of the path that the tree still has. */
export function keptPath(needs: readonly FeatureNeedNode[], path: readonly string[]): readonly string[] {
  const last = path.findLast((id) => (findFeature(needs, id)?.node.features.length ?? 0) > 0);
  if (last === undefined) return [];
  return [...findFeature(needs, last)!.above.map((node) => node.id), last];
}

export function layoutTree(needs: readonly FeatureNeedNode[], view: TreeView, measure: TreeMeasure): PlacedTree {
  const boxes = new Map<string, Rect>();
  const nodes = new Map<string, TreeNode>();
  const sides = new Map<string, Side>();
  const edges: PlacedBoard["edges"][number][] = [];
  const heightOf = (node: TreeNode) => measure.height(node, BOX_WIDTH);
  const shown = (parent: TreeNode) => parent.features.filter((node) => view.cancelled.has(parent.id) || !isCancelled(node));
  const chip = (parent: TreeNode) => (cancelledIn(parent).length > 0 ? CHIP + ROW_GAP : 0);

  const place = (node: TreeNode, side: Side, x: number, y: number) => {
    const box = { x, y, width: BOX_WIDTH, height: heightOf(node) };
    boxes.set(node.id, box);
    nodes.set(node.id, node);
    sides.set(node.id, side);
    if (node.features.length > 0) {
      boxes.set(toggleOf(node.id), { x: (side === "right" ? x + BOX_WIDTH : x) - TOGGLE / 2, y: y + (box.height - TOGGLE) / 2, width: TOGGLE, height: TOGGLE });
    }
  };
  /** One column from `top` down; returns its lower end. */
  const column = (own: readonly TreeNode[], side: Side, x: number, top: number, gap: number, parent: TreeNode | null) => {
    let y = top;
    for (const node of own) {
      place(node, side, x, y);
      y += heightOf(node) + gap;
    }
    if (parent !== null && chip(parent) > 0) {
      boxes.set(cancelledOf(parent.id), { x: x + (side === "right" ? 0 : BOX_WIDTH - 140), y, width: 140, height: CHIP });
      y += CHIP + gap;
    }
    return y - gap;
  };
  const stack = (own: readonly TreeNode[], gap: number, parent: TreeNode | null = null) =>
    own.reduce((sum, node) => sum + heightOf(node), Math.max(0, own.length - 1) * gap) + (parent === null ? 0 : chip(parent));
  const middle = (id: string) => boxes.get(id)!.y + boxes.get(id)!.height / 2;
  const join = (from: string, to: string, side: Side) => {
    const [start, end] = [boxes.get(from), boxes.get(to)];
    if (start && end) edges.push({ from, to, points: elbow(start, end, side) });
  };
  const goal = (x: number) => {
    const height = measure.height(null, GOAL_WIDTH);
    boxes.set(GOAL_BOX, { x, y: -height / 2, width: GOAL_WIDTH, height });
  };
  const needsOn = (side: Side) => needs.filter((need) => needSide(needs, need.id) === side);
  /** The left end of the next box after a box from `x`, `width` wide, on the way outwards. */
  const beyond = (x: number, width: number, side: Side) => (side === "right" ? x + width + COLUMN_GAP : x - COLUMN_GAP - BOX_WIDTH);

  const path = keptPath(needs, view.path);
  if (path.length === 0) {
    goal(-GOAL_WIDTH / 2);
    for (const side of ["left", "right"] as const) {
      const own = needsOn(side);
      const x = beyond(-GOAL_WIDTH / 2, GOAL_WIDTH, side);
      if (view.levels === 1) column(own, side, x, -stack(own, NEED_GAP) / 2, NEED_GAP, null);
      else {
        const room = (need: TreeNode) => Math.max(heightOf(need), stack(shown(need), ROW_GAP, need));
        let y = -(own.reduce((sum, need) => sum + room(need), Math.max(0, own.length - 1) * NEED_GAP)) / 2;
        for (const need of own) {
          place(need, side, x, y + (room(need) - heightOf(need)) / 2);
          column(shown(need), side, beyond(x, BOX_WIDTH, side), y + (room(need) - stack(shown(need), ROW_GAP, need)) / 2, ROW_GAP, need);
          for (const node of shown(need)) join(need.id, node.id, side);
          y += room(need) + NEED_GAP;
        }
      }
      for (const need of own) join(GOAL_BOX, need.id, side);
    }
    return { boxes, nodes, sides, edges };
  }

  const side = needSide(needs, path[0]!);
  const other: Side = side === "left" ? "right" : "left";
  const parents = path.map((id) => findFeature(needs, id)!.node);
  // From the far end: the other needs, the goal, the needs of this side, then one column for each open box.
  const widths = [BOX_WIDTH, GOAL_WIDTH, BOX_WIDTH, ...parents.map(() => BOX_WIDTH)];
  let first = 0;
  const total = () => widths.slice(first).reduce((sum, width) => sum + width + COLUMN_GAP, TOGGLE - COLUMN_GAP);
  // The last open box and what it holds always stay.
  while (first < widths.length - 2 && total() > measure.width) first += 1;

  const half = Math.max(stack(needsOn(side), NEED_GAP), ...parents.map((parent) => stack(shown(parent), ROW_GAP, parent))) / 2;
  if (first <= 1) goal(-GOAL_WIDTH / 2);
  if (first === 0) {
    column(needsOn(other), other, beyond(-GOAL_WIDTH / 2, GOAL_WIDTH, other), -stack(needsOn(other), NEED_GAP) / 2, NEED_GAP, null);
    for (const need of needsOn(other)) join(GOAL_BOX, need.id, other);
  }
  let x = beyond(-GOAL_WIDTH / 2, GOAL_WIDTH, side);
  if (first <= 2) {
    column(needsOn(side), side, x, -stack(needsOn(side), NEED_GAP) / 2, NEED_GAP, null);
    for (const need of needsOn(side)) join(GOAL_BOX, need.id, side);
  }
  parents.forEach((parent, index) => {
    x = beyond(x, BOX_WIDTH, side);
    if (index + 3 < first) return;
    const own = shown(parent);
    const height = stack(own, ROW_GAP, parent);
    // Beside its parent, but inside the height of the highest column.
    const centre = boxes.has(parent.id) ? middle(parent.id) : 0;
    column(own, side, x, Math.max(-half, Math.min(centre - height / 2, half - height)), ROW_GAP, parent);
    for (const node of own) join(parent.id, node.id, side);
  });
  return { boxes, nodes, sides, edges };
}
