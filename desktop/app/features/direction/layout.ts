// Places a direction graph. dagre gives each node its layer and its place across the layer, and each edge its place in
// every layer that it passes. The edges then run straight through the layers and turn only in the gaps between them,
// where each has its own track, and each gap is as long as its tracks need. So no line runs through a box.
//
// Everything here is for a chart that leads down: `across` is x and `along` is y. A chart that leads right is the same
// with the two exchanged.
import "../../contracts/shims/runtime-polyfills";
import * as dagre from "@dagrejs/dagre";
import type { Point } from "nsh";
import { arrange, type Item, type Join } from "./arrange";
import type { DirectionGraph } from "./graph";
import { rowsFor, zoomIn } from "./room";
import { arrowhead, corners, hides, linePath, PORT_GAP, TIP_GAP, TRACK, tracks, type Crossing } from "./route";

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface Rect extends Point, Size {}

export interface EdgeLayout {
  /** The corners of the line from its start to the arrow's tip. */
  readonly turns: readonly Point[];
  /** SVG path data of the line, with round corners. */
  readonly path: string;
  /** The open arrowhead: a wing, the tip, a wing. */
  readonly arrow: readonly [Point, Point, Point];
  readonly label?: Rect;
}

export interface GroupLayout {
  /** The frame. It holds the nodes of the group and no other; edges can cross it. */
  readonly rect: Rect;
  /** The title, clear of the edges where the frame has room for that. */
  readonly label: Rect;
}

/** Where everything goes, in the order of the graph. The top left corner is the origin. */
export interface DirectionLayout {
  readonly size: Size;
  /** Each box is at least as large as its measure; one where many edges meet is longer. */
  readonly nodes: readonly Rect[];
  readonly edges: readonly EdgeLayout[];
  /** The groups lie under the rest. */
  readonly groups: readonly GroupLayout[];
}

/** The sizes of the parts in the fonts that the caller draws with. */
export interface Measure {
  node(index: number): Size;
  /** Asked only for an edge with a label. */
  edge(index: number): Size;
  group(index: number): Size;
}

const NODE_GAP = 28;
const EDGE_GAP = 16;
/** Least gap between two layers of boxes. */
const BOX_GAP = 36;
/** Least gap between a layer of boxes and one of labels. */
const LABEL_GAP = 18;
/** From a box or a label to the first track: a straight piece and a corner. */
const LEAD_OUT = 10;
/** The same with room for an arrow. */
const LEAD_IN = 18;
/** Least distance of an edge from the boxes, labels and edges beside it in a layer. */
const CLEAR = 8;
/** Least distance of a line's end from the corner of its box. */
const INSET = 12;
/** Space between a group's frame and its nodes. */
const FRAME = 14;
/** Space above and below a group's title. */
const TITLE_PAD = 6;
/** Least gap between a group's frame and the next layer or frame. */
const FRAME_GAP = 12;
/** Least gap between two boxes that a line joins side by side. */
const BESIDE_GAP = 44;
/** How often lines that lie on one another get another place on their boxes. */
const ROUNDS = 4;

const NONE: Size = { width: 0, height: 0 };
const turned = (size: Size): Size => ({ width: size.height, height: size.width });
const sum = (all: readonly number[]) => all.reduce((a, b) => a + b, 0);
const most = (all: readonly number[]) => all.reduce((a, b) => Math.max(a, b), 0);

/** A box, or the place where an edge passes a layer: as wide as its label, or a line. */
interface Stop {
  readonly layer: number;
  across: number;
  readonly size: Size;
}
const lowOf = (stop: Stop) => stop.across - stop.size.width / 2;
const highOf = (stop: Stop) => stop.across + stop.size.width / 2;

type Pair = [upper: number, lower: number];

/** An edge from the box in its upper layer to the one in its lower layer, whichever of the two it starts from. */
interface Edge {
  readonly upper: number;
  readonly lower: number;
  /** The arrow is at the upper box. */
  readonly up: boolean;
  /** There is an arrow at each box. */
  readonly both: boolean;
  /** One for each layer between the boxes. An edge of a box to itself has one, beside it. */
  readonly stops: Stop[];
  /** Where dagre leads it across next to the upper and the lower box: the order of the edges at a box. */
  leads: Pair;
  /** Where it meets the upper and the lower box. */
  ports: Pair;
}

interface Group {
  /** Its first and last layer. */
  readonly first: number;
  readonly last: number;
  low: number;
  high: number;
  /** Across and along, as every size here. */
  readonly title: Size;
}

interface Chart {
  /** The chart leads right: a group's title is at the lower side of its frame, across. */
  readonly right: boolean;
  readonly boxes: readonly Stop[];
  readonly groupOf: DirectionGraph["groupOf"];
  readonly edges: readonly Edge[];
  readonly groups: readonly Group[];
  readonly layerCount: number;
}

/** The order across of what each layer holds, and of the edges at the lower and the upper side of each box. */
interface Order {
  readonly layers: readonly (readonly Stop[])[];
  readonly sides: readonly [upper: readonly number[][], lower: readonly number[][]];
}

/** A line's crossing of the gap below a layer; `own` counts the gaps of the line. */
interface GapCrossing extends Crossing {
  readonly link: number;
  readonly own: number;
}

/** Where the layers, the turns of the lines and the frames are along the chart. */
interface Along {
  readonly center: readonly number[];
  readonly turns: readonly (readonly number[])[];
  readonly frames: readonly { readonly top: number; readonly bottom: number }[];
}

/** How much smaller a chart may be to save one crossing. */
const CROSSING_COST = 0.04;
/** How much smaller a chart may be to save one turn of a line. */
const TURN_COST = 0.002;

/**
 * The same graph and sizes always give the same layout. It throws when a part has no size or no place. With `room`, a
 * chart without groups and labels gets the rows that show it largest there, and a line can join two boxes side by side.
 */
export function layoutDirectionGraph(graph: DirectionGraph, measure: Measure, room?: Size): DirectionLayout {
  const right = graph.direction === "right";
  const turn = (size: Size) => (right ? turned(size) : size);
  const sized = (part: string, size: Size) => {
    if (!(size.width > 0 && size.height > 0 && Number.isFinite(size.width + size.height))) throw new Error(`${part} has no size`);
    return turn(size);
  };
  const chart = place(graph, right, {
    node: index => sized(`nodes[${index}]`, measure.node(index)),
    edge: index => sized(`the label of edges[${index}]`, measure.edge(index)),
    group: index => sized(`the title of groups[${index}]`, measure.group(index)),
  });
  const free = !chart.groups.length;
  if (free) tidy(chart);
  if (room === undefined || !free || graph.edges.some(edge => edge.label !== undefined)) return draw(graph, chart);
  let best = draw(graph, chart);
  let worth = worthOf(best, room);
  for (const layer of rowsFor({
    sizes: chart.boxes.map(box => box.size), links: graph.links, both: graph.edges.map(edge => edge.both === true),
    start: chart.boxes.map(box => box.layer), room: turn(room),
    gaps: { box: NODE_GAP, joined: BESIDE_GAP, line: EDGE_GAP, row: BOX_GAP, track: TRACK },
  })) {
    const other = inRows(graph, chart, layer);
    if (!tidy(other)) continue;
    const next = draw(graph, other);
    const own = worthOf(next, room);
    if (own > worth + 1e-9) [best, worth] = [next, own];
  }
  return best;
}

/** A whole part of a pixel, so a line that starts on the side of a box is not a rounding error inside it. */
const exact = (at: number) => Math.floor(at * 16) / 16;

/** How well a layout fills the room: its zoom there, less for each crossing and turn. */
function worthOf({ size, edges }: DirectionLayout, room: Size): number {
  const runs = edges.map(edge => edge.turns.slice(1).map((b, at) => {
    const a = edge.turns[at]!;
    return { flat: a.y === b.y, x: [Math.min(a.x, b.x), Math.max(a.x, b.x)] as const, y: [Math.min(a.y, b.y), Math.max(a.y, b.y)] as const };
  }));
  const inside = (at: number, [low, high]: readonly [number, number]) => low < at && at < high;
  let crossings = 0;
  runs.forEach((one, at) => runs.slice(at + 1).forEach(other => one.forEach(a => other.forEach(b => {
    if (a.flat === b.flat) return;
    const [level, upright] = a.flat ? [a, b] : [b, a];
    crossings += Number(inside(upright.x[0], level.x) && inside(level.y[0], upright.y));
  }))));
  const turns = sum(runs.map(one => one.length - 1));
  return zoomIn(size, room) * (1 - CROSSING_COST * crossings - TURN_COST * turns);
}

/** The chart with its boxes in other rows. The lines start straight between their boxes. */
function inRows(graph: DirectionGraph, chart: Chart, layer: readonly number[]): Chart {
  const boxes = chart.boxes.map((box, node): Stop => ({ ...box, layer: layer[node]! }));
  const edges = graph.links.map(([from, to], link): Edge => {
    if (from === to) return { ...chart.edges[link]!, stops: chart.edges[link]!.stops.map(stop => ({ ...stop, layer: layer[from]! })) };
    const up = layer[from]! > layer[to]!;
    const [upper, lower] = up ? [to, from] : [from, to];
    const [one, other] = [boxes[upper]!, boxes[lower]!];
    const steps = other.layer - one.layer;
    return {
      upper, lower, up, both: chart.edges[link]!.both,
      stops: Array.from({ length: Math.max(steps - 1, 0) }, (_, at) => ({
        layer: one.layer + at + 1, across: one.across + (other.across - one.across) * (at + 1) / steps, size: NONE,
      })),
      leads: [other.across, one.across],
      ports: [0, 0],
    };
  });
  return { ...chart, boxes, edges, layerCount: most(layer) + 1 };
}

/** A line that joins its boxes side by side, or a box to itself: it takes no way through the layers. */
const level = ({ boxes }: Pick<Chart, "boxes">, edge: Edge) => boxes[edge.upper]!.layer === boxes[edge.lower]!.layer;

/** Gives every part of a chart its place. */
function draw(graph: DirectionGraph, chart: Chart): DirectionLayout {
  const { right } = chart;
  const turn = (size: Size) => (right ? turned(size) : size);
  makeRoom(chart);
  pushApart(chart);
  const order = sort(chart);
  straighten(chart, order);
  const along = stack(chart, order, separate(chart, order));

  const rect = (across: number, center: number, own: Size): Rect => {
    const size = turn(own);
    const [x, y] = right ? [center, across] : [across, center];
    return { x: x - size.width / 2, y: y - size.height / 2, ...size };
  };
  const nodes = chart.boxes.map(box => rect(box.across, along.center[box.layer]!, box.size));
  const routes = chart.edges.map((_, link) => {
    const points = route(chart, link, along);
    return corners(right ? points.map(at => ({ x: at.y, y: at.x })) : points);
  });
  const labels = chart.edges.map((edge, link) => {
    const stop = graph.edges[link]!.label === undefined ? undefined : edge.stops.find(own => own.size !== NONE);
    return stop && rect(stop.across, along.center[stop.layer]!, stop.size);
  });
  const groups = chart.groups.map((own, index) => {
    const { top, bottom } = along.frames[index]!;
    const frame = rect((own.low + own.high) / 2, (top + bottom) / 2, { width: own.high - own.low, height: bottom - top });
    return { rect: frame, label: title(frame, turn(own.title), routes) };
  });

  const covered = [
    ...nodes, ...labels.filter(label => label !== undefined), ...groups.map(group => group.rect),
    ...routes.flat().map(at => ({ ...at, ...NONE })),
  ];
  const x = exact(Math.min(...covered.map(own => own.x)));
  const y = exact(Math.min(...covered.map(own => own.y)));
  const moved = <T extends Point>(at: T): T => ({ ...at, x: at.x - x, y: at.y - y });
  return {
    size: {
      width: Math.max(...covered.map(own => own.x + own.width)) - x,
      height: Math.max(...covered.map(own => own.y + own.height)) - y,
    },
    nodes: nodes.map(moved),
    edges: routes.map((points, link) => {
      const turns = points.map(moved);
      const label = labels[link];
      return { turns, path: linePath(turns), arrow: arrowhead(turns), ...(label && { label: moved(label) }) };
    }),
    groups: groups.map(group => ({ rect: moved(group.rect), label: moved(group.label) })),
  };
}

/** The place of a group's title at the top of its frame: the first from the left that no line runs through. */
function title(frame: Rect, size: Size, routes: readonly (readonly Point[])[]): Rect {
  const y = frame.y + TITLE_PAD;
  const first = frame.x + FRAME;
  const last = frame.x + frame.width - FRAME - size.width;
  const taken = routes.flatMap(points => points.slice(1).flatMap((b, index) => {
    const a = points[index]!;
    const level = Math.min(a.y, b.y) < y + size.height && Math.max(a.y, b.y) > y;
    return level ? [{ low: Math.min(a.x, b.x) - TITLE_PAD, high: Math.max(a.x, b.x) + TITLE_PAD }] : [];
  }));
  const free = [first, ...taken.map(run => run.high)]
    .filter(x => first <= x && x <= last && taken.every(run => x + size.width <= run.low || run.high <= x));
  return { x: free.length ? Math.min(...free) : first, y, ...size };
}

/** Asks dagre for the places across, and sorts out what is in each layer. */
function place(graph: DirectionGraph, right: boolean, measure: Measure): Chart {
  const { links, groupOf } = graph;
  const plan = new dagre.graphlib.Graph({ directed: true, multigraph: true, compound: graph.groups.length > 0 });
  plan.setGraph({ rankdir: "TB", nodesep: NODE_GAP, edgesep: EDGE_GAP, ranksep: 50 });
  const sizes = graph.nodes.map((_, index) => {
    const size = measure.node(index);
    const ends = (end: 0 | 1) => links.filter(link => link[0] !== link[1] && link[end] === index).length;
    return { width: Math.max(size.width, (Math.max(ends(0), ends(1)) + 1) * PORT_GAP), height: size.height };
  });
  sizes.forEach((size, index) => plan.setNode(String(index), { ...size }));
  graph.groups.forEach((_, group) => plan.setNode(`group ${group}`, {}));
  groupOf.forEach((group, index) => {
    if (group !== undefined) plan.setParent(String(index), `group ${group}`);
  });
  const labels = links.map(([from, to], link) => {
    const size = graph.edges[link]!.label === undefined ? NONE : measure.edge(link);
    plan.setEdge(String(from), String(to), { ...size, labelpos: "c" }, String(link));
    return size;
  });
  dagre.layout(plan);

  // dagre centers everything of a layer on one line, and passes each layer once.
  const point = (part: string, at: { x?: number; y?: number } | undefined): Point => {
    if (at === undefined || !Number.isFinite(at.x) || !Number.isFinite(at.y)) throw new Error(`the layout has no place for ${part}`);
    return { x: at.x!, y: at.y! };
  };
  const placed = sizes.map((_, index) => point(`nodes[${index}]`, plan.node(String(index))));
  const passes = links.map(([from, to], link) => {
    const own = plan.edge(String(from), String(to), String(link));
    const part = `edges[${link}]`;
    const label = labels[link] === NONE && from !== to ? undefined : point(part, own);
    const inner: Point[] = from === to ? [label!] : (own.points ?? []).slice(1, -1).map((at: Point) => point(part, at));
    if (!inner.length) throw new Error(`the layout has no place for ${part}`);
    if (placed[from]!.y > placed[to]!.y) inner.reverse();
    return { label, inner };
  });
  // Only the layers with boxes or labels count; the lines pass the others freely.
  const lines: number[] = [];
  const centers = [...placed, ...passes.flatMap(({ label }, link) => (label && labels[link] !== NONE ? [label] : []))];
  for (const y of centers.map(at => at.y).sort((a, b) => a - b)) {
    if (!lines.length || y - lines.at(-1)! >= 0.5) lines.push(y);
  }
  const layerAt = (y: number) => lines.findIndex(line => Math.abs(line - y) < 0.5);

  const boxes = placed.map((at, index): Stop => ({ layer: layerAt(at.y), across: at.x, size: sizes[index]! }));
  const edges = links.map(([from, to], link): Edge => {
    const { label, inner } = passes[link]!;
    const up = placed[from]!.y > placed[to]!.y;
    return {
      upper: up ? to : from,
      lower: up ? from : to,
      up,
      both: graph.edges[link]!.both === true,
      stops: inner.map(at => ({
        layer: layerAt(at.y),
        across: at.x,
        size: label && Math.abs(label.y - at.y) < 0.5 ? labels[link]! : NONE,
      })).filter(stop => stop.layer >= 0),
      leads: [inner[0]!.x, inner.at(-1)!.x],
      ports: [0, 0],
    };
  });
  const groups = graph.groups.map((_, group): Group => {
    const own = boxes.filter((_, node) => groupOf[node] === group);
    const within = edges.filter(edge => groupOf[edge.upper] === group && groupOf[edge.lower] === group).flatMap(edge => edge.stops);
    const layers = own.map(stop => stop.layer);
    return {
      first: Math.min(...layers),
      last: Math.max(...layers),
      low: Math.min(...[...own, ...within].map(lowOf)) - FRAME,
      high: Math.max(...[...own, ...within].map(highOf)) + FRAME,
      title: measure.group(group),
    };
  });
  return { right, boxes, groupOf, edges, groups, layerCount: lines.length };
}

/** Puts the boxes and lines of a chart without groups in a better order and closer together. */
function tidy(chart: Chart): boolean {
  const { boxes, edges, layerCount } = chart;
  const beside = edges.flatMap(edge => (level(chart, edge) && edge.upper !== edge.lower ? [[edge.upper, edge.lower] as const] : []));
  const items: Item[] = boxes.map((box, node) => {
    // The lines of a box to itself stay beside it.
    const loops = edges.filter(edge => edge.upper === node && edge.lower === node).flatMap(edge => edge.stops);
    const high = most([highOf(box), ...loops.map(stop => highOf(stop) + CLEAR)]) - box.across;
    const gap = beside.some(pair => pair.includes(node)) ? BESIDE_GAP : NODE_GAP;
    return { layer: box.layer, across: box.across, low: (box.size.width + gap) / 2, high: high + gap / 2 };
  });
  const joins: Join[] = [];
  const passes = edges.map((edge): number[] => {
    if (level(chart, edge)) return [];
    const own = edge.stops.map(stop => items.push({
      layer: stop.layer, across: stop.across, low: (stop.size.width + EDGE_GAP) / 2, high: (stop.size.width + EDGE_GAP) / 2,
    }) - 1);
    const all = [edge.upper, ...own, edge.lower];
    all.slice(1).forEach((lower, at) => {
      const ends = Number(at === 0) + Number(at === own.length);
      joins.push({ upper: all[at]!, lower, weight: [8, 2, 1][ends]! });
    });
    return own;
  });
  const before = boxes.map(box => box.across);
  arrange(items, joins, beside, layerCount);
  boxes.forEach((box, node) => { box.across = exact(items[node]!.across); });
  edges.forEach((edge, link) => {
    edge.stops.forEach((stop, at) => {
      stop.across = edge.upper === edge.lower ? stop.across + boxes[edge.upper]!.across - before[edge.upper]! : items[passes[link]![at]!]!.across;
    });
    edge.leads = [(edge.stops[0] ?? boxes[edge.lower]!).across, (edge.stops.at(-1) ?? boxes[edge.upper]!).across];
  });
  // Nothing may stand between two boxes that a line joins side by side.
  const all = [...boxes, ...edges.flatMap(edge => edge.stops)];
  return beside.every(([a, b]) => {
    const [low, high] = [boxes[a]!.across, boxes[b]!.across].sort((one, other) => one - other);
    return !all.some(stop => stop.layer === boxes[a]!.layer && low! < stop.across && stop.across < high!);
  });
}

/** Moves everything beyond a place across to make room there for the groups' titles. */
function makeRoom({ right, boxes, edges, groups }: Chart): void {
  const room = groups.map(({ low, high, title: own }) => (right
    ? { from: low, by: own.width + 2 * TITLE_PAD - FRAME }
    : { from: high, by: Math.max(own.width + 2 * FRAME - (high - low), 0) }));
  const moved = (at: number, but?: number) =>
    at + sum(room.filter((own, group) => group !== but && own.from <= at).map(own => own.by));
  for (const stop of [...boxes, ...edges.flatMap(edge => edge.stops)]) stop.across = moved(stop.across);
  for (const edge of edges) edge.leads = [moved(edge.leads[0]), moved(edge.leads[1])];
  groups.forEach((group, index) => {
    // The room at its lower side is inside the frame.
    group.low = moved(group.low, index);
    group.high = moved(group.high);
  });
}

/**
 * Moves boxes and lines up across until each frame holds its own boxes only: dagre keeps a group together in each layer,
 * but its sides can differ from layer to layer.
 */
function pushApart({ right, boxes, groupOf, edges, groups, layerCount }: Chart): void {
  if (!groups.length) return;
  // Each group has a column of its own, and there is one before, between and after them for the rest. Everything only
  // moves away from a lower column, so it ends.
  const middle = (group: Group) => (group.low + group.high) / 2;
  const middles = groups.map(middle);
  const byPlace = groups.map((_, group) => group).sort((a, b) => middles[a]! - middles[b]!);
  const column = groups.map((_, group) => 2 * byPlace.indexOf(group) + 1);
  const between = (at: number) => 2 * middles.filter(own => own < at).length;

  interface Held { column: number; readonly stop: Stop; readonly box: boolean; readonly grouped: boolean }
  const layers: Held[][] = Array.from({ length: layerCount }, () => []);
  boxes.forEach((stop, node) => {
    const group = groupOf[node];
    layers[stop.layer]!.push({ column: group === undefined ? between(stop.across) : column[group]!, stop, box: true, grouped: group !== undefined });
  });
  for (const edge of edges) {
    for (const stop of edge.stops) {
      // An edge within a group stays in its frame, any other where it is.
      const [one, other] = [groupOf[edge.upper], groupOf[edge.lower]];
      const around = groups.findIndex(group =>
        group.low <= stop.across && stop.across < group.high && group.first <= stop.layer && stop.layer <= group.last);
      const held = one !== undefined && one === other ? one : around;
      layers[stop.layer]!.push({ column: held < 0 ? between(stop.across) : column[held]!, stop, box: false, grouped: false });
    }
  }
  for (const layer of layers) {
    layer.sort((a, b) => a.stop.across - b.stop.across);
    // A box without a group stays on its side of the groups in its layer.
    layer.forEach((own, at) => {
      if (!own.box || own.grouped) return;
      const before = layer.slice(0, at).findLast(other => other.grouped);
      const after = layer.slice(at + 1).find(other => other.grouped);
      own.column = Math.max(Math.min(own.column, after ? after.column - 1 : Infinity), before ? before.column + 1 : 0);
    });
    layer.sort((a, b) => a.column - b.column);
  }

  const beside = groups.map((group, index) => {
    const level = layers.slice(group.first, group.last + 1).flat();
    return {
      within: level.filter(own => own.column === column[index]).map(own => own.stop),
      before: level.filter(own => own.column < column[index]!).map(own => own.stop),
      after: level.filter(own => own.column > column[index]!).map(own => own.stop),
      next: groups.filter((other, at) => column[index]! < column[at]! && group.first <= other.last && other.first <= group.last),
      head: right ? group.title.width + 2 * TITLE_PAD : FRAME,
      least: right ? 0 : group.title.width + 2 * FRAME,
    };
  });
  let moved = true;
  const raise = (stop: Stop, low: number) => {
    const across = low + stop.size.width / 2;
    if (across <= stop.across + 1e-6) return;
    stop.across = across;
    moved = true;
  };
  const raiseSide = (group: Group, side: "low" | "high", to: number) => {
    if (to <= group[side] + 1e-6) return;
    group[side] = to;
    moved = true;
  };
  while (moved) {
    moved = false;
    for (const layer of layers) {
      for (let at = 1; at < layer.length; at++) raise(layer[at]!.stop, highOf(layer[at - 1]!.stop) + CLEAR);
    }
    groups.forEach((group, index) => {
      const own = beside[index]!;
      for (const stop of own.within) {
        raise(stop, group.low + own.head);
        raiseSide(group, "high", highOf(stop) + FRAME);
      }
      raiseSide(group, "high", group.low + own.least);
      for (const stop of own.after) raise(stop, group.high + FRAME_GAP);
      for (const stop of own.before) raiseSide(group, "low", highOf(stop) + FRAME_GAP);
      for (const next of own.next) raiseSide(next, "low", group.high + FRAME_GAP);
    });
  }
}

/** Fills the layers and the sides of the boxes, and spreads the ports. */
function sort(chart: Chart): Order {
  const { right, boxes, edges, groups, layerCount } = chart;
  const layers: Stop[][] = Array.from({ length: layerCount }, () => []);
  for (const stop of boxes) layers[stop.layer]!.push(stop);
  for (const group of groups) {
    // The sides of a frame, one with its title, keep the lines away.
    const head = right ? group.title.width + TITLE_PAD : 0;
    const sides = [
      { layer: group.first, across: group.low + head / 2, size: { width: head, height: 0 } },
      { layer: group.first, across: group.high, size: NONE },
    ];
    for (const layer of layers.slice(group.first, group.last + 1)) layer.push(...sides);
  }
  for (const stop of edges.flatMap(edge => edge.stops)) layers[stop.layer]!.push(stop);
  for (const layer of layers) layer.sort((a, b) => a.across - b.across);

  const side = (end: 0 | 1) => boxes.map((box, node) => {
    const own = edges.flatMap((edge, link) => (!level(chart, edge) && (end ? edge.lower : edge.upper) === node ? [link] : []));
    own.sort((a, b) => edges[a]!.leads[end] - edges[b]!.leads[end]);
    own.forEach((link, at) => { edges[link]!.ports[end] = lowOf(box) + box.size.width * (at + 1) / (own.length + 1); });
    return own;
  });
  return { layers, sides: [side(0), side(1)] };
}

type Room = readonly [low: number, high: number];

/** Where a stop of an edge can go between its neighbours in the layer. */
function stopRoom(stop: Stop, { layers }: Order): Room {
  const layer = layers[stop.layer]!;
  const at = layer.indexOf(stop);
  const half = stop.size.width / 2 + CLEAR;
  const [before, after] = [layer[at - 1], layer[at + 1]];
  return [
    Math.min(before ? highOf(before) + half : -Infinity, stop.across),
    Math.max(after ? lowOf(after) - half : Infinity, stop.across),
  ];
}

/** Where an edge can meet its upper (0) or lower (1) box, between its neighbours. */
function portRoom({ boxes, edges }: Chart, { sides }: Order, link: number, end: 0 | 1, corner = INSET): Room {
  const edge = edges[link]!;
  const node = end ? edge.lower : edge.upper;
  const box = boxes[node]!;
  const side = sides[end][node]!;
  const at = side.indexOf(link);
  const inset = Math.min(corner, box.size.width / 2);
  // The ends start evenly apart, and stay so for the most part.
  const apart = Math.max(PORT_GAP, box.size.width / (side.length + 1) * 0.6);
  const [before, after] = [side[at - 1], side[at + 1]];
  const port = edge.ports[end];
  return [
    Math.min(before === undefined ? lowOf(box) + inset : edges[before]!.ports[end] + apart, port),
    Math.max(after === undefined ? highOf(box) - inset : edges[after]!.ports[end] - apart, port),
  ];
}

/**
 * Gives each edge as few turns as the boxes and layers leave room for: it keeps its place across until something is in
 * the way.
 */
function straighten(chart: Chart, order: Order): void {
  chart.edges.forEach((edge, link) => {
    if (level(chart, edge)) return;
    const rooms = [portRoom(chart, order, link, 0), ...edge.stops.map(stop => stopRoom(stop, order)), portRoom(chart, order, link, 1)];
    const across: number[] = [];
    while (across.length < rooms.length) {
      const start = across.length;
      let [low, high] = rooms[start]!;
      let end = start + 1;
      for (; end < rooms.length; end++) {
        const [nextLow, nextHigh] = rooms[end]!;
        if (Math.max(low, nextLow) > Math.min(high, nextHigh)) break;
        [low, high] = [Math.max(low, nextLow), Math.min(high, nextHigh)];
      }
      const done = end === rooms.length;
      const wish = start === 0
        ? (done ? (edge.ports[0] + edge.ports[1]) / 2 : edge.ports[0])
        : (done ? edge.ports[1] : across[start - 1]!);
      const at = Math.min(Math.max(wish, low), high);
      while (across.length < end) across.push(at);
    }
    edge.ports = [across[0]!, across.at(-1)!];
    edge.stops.forEach((stop, at) => { stop.across = across[at + 1]!; });
  });
}

/** Where an edge passes: its upper box, each layer between, and its lower box. */
const passesOf = (edge: Edge) => [edge.ports[0], ...edge.stops.map(stop => stop.across), edge.ports[1]];

function gapsOf(chart: Chart): GapCrossing[][] {
  const { boxes, edges, layerCount } = chart;
  const gaps: GapCrossing[][] = Array.from({ length: layerCount }, () => []);
  edges.forEach((edge, link) => {
    if (level(chart, edge)) return;
    const passes = passesOf(edge);
    edge.stops.concat(boxes[edge.lower]!).forEach((_, own) => {
      const [from, to] = [passes[own]!, passes[own + 1]!];
      if (from !== to) gaps[boxes[edge.upper]!.layer + own]!.push({ link, own, from, to });
    });
  });
  return gaps;
}

/**
 * The crossings of each gap. Two edges that change places across lie on one another whichever turns first, so one of
 * them moves a little on its box.
 */
function separate(chart: Chart, order: Order): GapCrossing[][] {
  for (let round = 0; round < ROUNDS; round++) {
    const gaps = gapsOf(chart);
    let moved = false;
    for (const gap of gaps) {
      gap.forEach((one, at) => {
        for (const other of gap.slice(at + 1)) {
          if (hides(one, other) && hides(other, one)) {
            moved = stepAside(chart, order, one, gap) || stepAside(chart, order, other, gap) || moved;
          }
        }
      });
    }
    if (!moved) return gaps;
  }
  return gapsOf(chart);
}

/** Moves the end that an edge has in one gap to a free place on its box. */
function stepAside(chart: Chart, order: Order, { link, own }: GapCrossing, gap: readonly GapCrossing[]): boolean {
  const edge = chart.edges[link]!;
  for (const end of [0, 1] as const) {
    if (own !== (end ? edge.stops.length : 0)) continue;
    const port = edge.ports[end];
    const free = (at: number) =>
      gap.every(other => other.link === link || Math.abs((end ? other.from : other.to) - at) >= PORT_GAP / 2);
    const near = Array.from({ length: 12 }, (_, step) => [port + (step + 1) * 2, port - (step + 1) * 2]).flat().filter(free);
    // A small box can have a free place only nearer to its corner.
    const at = [INSET, INSET / 2].map(corner => {
      const [low, high] = portRoom(chart, order, link, end, corner);
      return near.find(next => low <= next && next <= high);
    }).find(found => found !== undefined);
    if (at !== undefined) {
      edge.ports[end] = at;
      return true;
    }
  }
  return false;
}

/** Stacks the layers, with the gaps that the tracks between them need. */
function stack(chart: Chart, { layers }: Order, gaps: readonly GapCrossing[][]): Along {
  const { right, boxes, edges, groups } = chart;
  const top: number[] = [];
  const center: number[] = [];
  const bottom: number[] = [];
  const turns = edges.map(edge => new Array<number>(edge.stops.length + 1).fill(0));
  // From the start of a group's frame to its first layer.
  const head = (group: Group) => (right ? FRAME : group.title.height + 2 * TITLE_PAD);
  // From its last layer to the end of its frame. A chart that leads right has the titles along the frames, which are at
  // least as long.
  const foot = (group: Group) =>
    right ? Math.max(FRAME, group.title.height + FRAME - (bottom[group.last]! - top[group.first]!)) : FRAME;
  const boxed = (layer: number) => boxes.some(box => box.layer === layer);
  let at = 0;
  layers.forEach((layer, index) => {
    const height = most(layer.map(stop => stop.size.height));
    top.push(at);
    center.push(at + height / 2);
    at += height;
    bottom.push(at);
    if (index + 1 === layers.length) return;

    // The lines turn between the frames that end here and those that start next.
    const gap = gaps[index]!;
    const after = most(groups.filter(group => group.last === index).map(foot));
    const before = most(groups.filter(group => group.first === index + 1).map(head));
    const { track, count } = tracks(gap);
    // A line that runs straight on has an arrow here too.
    const arrowAt = (end: 0 | 1) => edges.some(edge => !level(chart, edge) && (end
      ? (edge.both || !edge.up) && boxes[edge.lower]!.layer === index + 1
      : (edge.both || edge.up) && boxes[edge.upper]!.layer === index));
    const lead = (end: 0 | 1) => (arrowAt(end) ? LEAD_IN : LEAD_OUT);
    const first = at + after + lead(0);
    gap.forEach(({ link, own }, line) => { turns[link]![own] = first + TRACK * track[line]!; });
    const turnedAt = count ? first + TRACK * (count - 1) + lead(1) : at + after;
    const least = boxed(index) && boxed(index + 1) ? BOX_GAP : LABEL_GAP;
    const framed = after + before > 0 ? FRAME_GAP : 0;
    at = Math.max(turnedAt + before, at + least, at + after + framed + before);
  });
  const frames = groups.map(group => ({ top: top[group.first]! - head(group), bottom: bottom[group.last]! + foot(group) }));
  return { center, turns, frames };
}

/** The points of an edge from its start to its arrow's tip. */
function route(chart: Chart, link: number, along: Along): Point[] {
  const edge = chart.edges[link]!;
  const [upper, lower] = [chart.boxes[edge.upper]!, chart.boxes[edge.lower]!];
  if (edge.upper === edge.lower) return around(chart, link, along.center[upper.layer]!);
  if (level(chart, edge)) {
    const y = along.center[upper.layer]!;
    const way = upper.across < lower.across ? 1 : -1;
    return [
      { x: upper.across + way * (upper.size.width / 2 + (edge.both ? TIP_GAP : 0)), y },
      { x: lower.across - way * (lower.size.width / 2 + TIP_GAP), y },
    ];
  }
  const passes = passesOf(edge);
  const points = [
    { x: passes[0]!, y: along.center[upper.layer]! + upper.size.height / 2 },
    ...along.turns[link]!.flatMap((y, own) =>
      passes[own] === passes[own + 1] ? [] : [{ x: passes[own]!, y }, { x: passes[own + 1]!, y }]),
    { x: passes.at(-1)!, y: along.center[lower.layer]! - lower.size.height / 2 },
  ];
  if (edge.up) points.reverse();
  points.at(-1)!.y += edge.up ? TIP_GAP : -TIP_GAP;
  if (edge.both) points[0]!.y += edge.up ? -TIP_GAP : TIP_GAP;
  return points;
}

/** The way of an edge from a box around to the same side of it. The edges of one box to itself lie within one another. */
function around({ boxes, edges }: Chart, link: number, center: number): Point[] {
  const node = edges[link]!.upper;
  const box = boxes[node]!;
  const loops = (end: number) => edges.slice(0, end).filter(edge => edge.upper === node && edge.lower === node).length;
  const reach = box.size.height / 2 * (loops(link) + 1) / (loops(edges.length) + 1);
  const across = edges[link]!.stops[0]!.across;
  return [
    { x: highOf(box), y: center - reach },
    { x: across, y: center - reach },
    { x: across, y: center + reach },
    { x: highOf(box) + TIP_GAP, y: center + reach },
  ];
}
