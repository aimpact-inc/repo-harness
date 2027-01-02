// The placed scene of an architecture view: boxes, point routes and label
// boxes in canvas pixels. `ArchitectureDiagram` draws it and `sceneSvg` writes
// it as a file. Both take the line of a route from `routePath` of Dev UI, so
// the file matches the screen. `placeLayered` places a free graph with the
// layout engine of the direction board.

import { routeGeometry, routePath } from 'dev-ui';
import type { Point } from 'nsh';
import {
  SCENE_SVG_ARROW_FILL,
  SCENE_SVG_BG_FILL,
  SCENE_SVG_STYLE,
  SCENE_SVG_VIEW_STYLE,
} from '../../theme/architecture-palette';
import { layoutDirectionGraph } from '../direction/layout';

export interface SceneBox {
  readonly id: string;
  /** The box that holds this box; null at the top level. */
  readonly parent: string | null;
  /** Top-left corner on the canvas. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** The drawing classes of the box in the SVG file, separated by spaces. */
  readonly kind: string;
}

export interface SceneRoute {
  readonly id: string;
  /** The box ids of the two ends. */
  readonly source: string;
  readonly target: string;
  /** Two or more points; the first is on the source border and the last on the target border. */
  readonly points: readonly Point[];
  readonly arrows: { readonly start: boolean; readonly end: boolean };
  readonly kind: string;
  readonly dashed: boolean;
  /** Stroke width in px. */
  readonly width: number;
}

export interface SceneLabel {
  readonly text: string;
  /** Top-left corner of the label box. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** The route that the label names; the label may sit on that route. */
  readonly route: string | null;
}

export interface PlacedScene {
  readonly boxes: readonly SceneBox[];
  readonly routes: readonly SceneRoute[];
  readonly labels: readonly SceneLabel[];
  readonly extent: { readonly width: number; readonly height: number };
}

/** The estimate of one narrow character: the checks have no font metrics. */
const LABEL_CHAR = 7;
const LABEL_HEIGHT = 16;
/** The bold 13 px box title is the largest text that a box draws in the file; it gets this factor over the label estimate. */
const TITLE_FACTOR = 1.5;
/** Latin glyphs that a proportional font draws at almost 1 em; in the monospace label font every ASCII glyph has one width. */
const WIDE_LATIN = new Set(['M', 'W', 'm', 'w', '@', '%']);

/**
 * The estimated width of `text` in px: 7 px for each narrow character, 2 for a wide one such as CJK. `label` is the
 * monospace route label; `title` is a box title, where `M`, `W`, `m`, `w`, `@` and `%` also count 2 and the sum gets
 * `TITLE_FACTOR`. Each holder of text in a scene takes its width from here.
 */
export function textWidth(text: string, font: 'label' | 'title'): number {
  let units = 0;
  for (const char of text) units += char.charCodeAt(0) >= 128 || (font === 'title' && WIDE_LATIN.has(char)) ? 2 : 1;
  return Math.ceil(units * LABEL_CHAR * (font === 'title' ? TITLE_FACTOR : 1));
}
/** A detour runs over box corners grown by this many px on both axes. */
const DETOUR_GAP = 12;

const round1 = (value: number) => Math.round(value * 10) / 10;

const pairs = (line: readonly Point[]) => line.slice(1).map((point, index) => [line[index]!, point] as const);

/** The label box of `text` centred on `at`. */
export function labelAt(text: string, at: Point, route: string | null): SceneLabel {
  const width = textWidth(text, 'label');
  return { text, x: round1(at.x - width / 2), y: round1(at.y - LABEL_HEIGHT / 2), width, height: LABEL_HEIGHT, route };
}

/** The point at half the length of a route's polyline. */
export function routeMiddle(points: readonly Point[]): Point {
  const lengths = pairs(points).map(([a, b]) => distance(a, b));
  let rest = lengths.reduce((sum, length) => sum + length, 0) / 2;
  for (const [index, length] of lengths.entries()) {
    if (rest <= length && length > 0) {
      const [a, b] = [points[index]!, points[index + 1]!];
      return { x: round1(a.x + ((b.x - a.x) * rest) / length), y: round1(a.y + ((b.y - a.y) * rest) / length) };
    }
    rest -= length;
  }
  return points[points.length - 1]!;
}

type Rect = Pick<SceneBox, 'x' | 'y' | 'width' | 'height'>;

/** The point where the ray from the centre of `box` toward `toward` leaves the box. */
export function borderPoint(box: Rect, toward: Point): Point {
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  const dx = toward.x - cx, dy = toward.y - cy;
  if (dx === 0 && dy === 0) return { x: round1(cx), y: round1(box.y) };
  const scale = Math.min(dx === 0 ? Infinity : box.width / 2 / Math.abs(dx), dy === 0 ? Infinity : box.height / 2 / Math.abs(dy));
  return { x: round1(cx + dx * scale), y: round1(cy + dy * scale) };
}

/** The part of segment a-b inside `rect` grown by `grow` px, as a parameter range, or null (Liang-Barsky). */
function clip(a: Point, b: Point, rect: Rect, grow: number): readonly [number, number] | null {
  const dx = b.x - a.x, dy = b.y - a.y;
  let low = 0, high = 1;
  const sides: readonly (readonly [number, number])[] = [
    [-dx, a.x - (rect.x - grow)], [dx, rect.x + rect.width + grow - a.x],
    [-dy, a.y - (rect.y - grow)], [dy, rect.y + rect.height + grow - a.y],
  ];
  for (const [p, q] of sides) {
    if (p === 0) { if (q < 0) return null; continue; }
    const t = q / p;
    if (p < 0) low = Math.max(low, t); else high = Math.min(high, t);
    if (low > high) return null;
  }
  return [low, high];
}

/** Segment a-b passes through the inside of `rect`; touching or running along its border does not count. */
function enters(a: Point, b: Point, rect: Rect): boolean {
  const range = clip(a, b, rect, -0.5);
  return range !== null && (range[1] - range[0]) * distance(a, b) > 0.01;
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** The corners of `box`, each `DETOUR_GAP` px outside it on both axes. */
const corners = (box: Rect): readonly Point[] => [
  { x: box.x - DETOUR_GAP, y: box.y - DETOUR_GAP }, { x: box.x + box.width + DETOUR_GAP, y: box.y - DETOUR_GAP },
  { x: box.x - DETOUR_GAP, y: box.y + box.height + DETOUR_GAP }, { x: box.x + box.width + DETOUR_GAP, y: box.y + box.height + DETOUR_GAP },
];

/** `point` lies inside `box`, more than 0.5 px from its border. */
const inside = (point: Point, box: Rect) => point.x > box.x + 0.5 && point.x < box.x + box.width - 0.5 && point.y > box.y + 0.5 && point.y < box.y + box.height - 0.5;

/**
 * The shortest path from `from` to `to` over the corners of every obstacle grown by `DETOUR_GAP`, where each step goes
 * through no obstacle; null when no such path exists. It is Dijkstra on a finite node set, so it ends.
 */
function shortestDetour(from: Point, to: Point, obstacles: readonly Rect[]): Point[] | null {
  const nodes: Point[] = [from, to, ...obstacles.flatMap(corners).filter(point => !obstacles.some(box => inside(point, box)))];
  const cost = nodes.map(() => Infinity);
  const previous = nodes.map(() => -1);
  const settled = nodes.map(() => false);
  cost[0] = 0;
  for (;;) {
    let next = -1;
    for (const [index, value] of cost.entries()) if (!settled[index] && value < Infinity && (next < 0 || value < cost[next]!)) next = index;
    if (next < 0) return null;
    if (next === 1) break;
    settled[next] = true;
    for (const [index, node] of nodes.entries()) {
      const value = cost[next]! + distance(nodes[next]!, node);
      if (!settled[index] && value < cost[index]! && !obstacles.some(box => enters(nodes[next]!, node, box))) { cost[index] = value; previous[index] = next; }
    }
  }
  const path: Point[] = [];
  for (let index = 1; index >= 0; index = previous[index]!) path.unshift(nodes[index]!);
  return path;
}

/** Replaces each straight segment that goes through an obstacle with its shortest detour; a segment with no detour stays. */
function detour(points: readonly Point[], obstacles: readonly Rect[]): Point[] {
  return points.flatMap((point, index) => {
    const next = points[index + 1];
    if (next === undefined || !obstacles.some(box => enters(point, next, box))) return [point];
    return (shortestDetour(point, next, obstacles) ?? [point, next]).slice(0, -1);
  });
}

/** Removes each loop: when a point comes back, the points between its two visits go. The ends stay. */
function withoutRepeats(points: readonly Point[]): Point[] {
  const route: Point[] = [];
  for (const point of points) {
    const seen = route.findIndex(item => item.x === point.x && item.y === point.y);
    if (seen >= 0) route.length = seen;
    route.push(point);
  }
  return route;
}

/** The point `length` px from `from` toward `to`, at most a quarter of the way. */
function toward(from: Point, to: Point, length: number): Point {
  const share = Math.min(length / Math.max(distance(from, to), 0.01), 0.25);
  return { x: round1(from.x + (to.x - from.x) * share), y: round1(from.y + (to.y - from.y) * share) };
}

/**
 * The curve at an inner point cuts the corner between the two segment middles. When that curve enters a box, two
 * points on the segments close to the inner point make the curve hug the corner; a box that the straight segments
 * clear then stays clear. Each round halves the distance.
 */
function tighten(points: readonly Point[], obstacles: readonly Rect[]): Point[] {
  let route = [...points];
  for (let round = 0, length = 8; round < 6; round++, length /= 2) {
    const cuts = (index: number) => index > 0 && index < route.length - 1
      && pairs(routeGeometry(route.slice(index - 1, index + 2)).slice(1, -1)).some(([a, b]) => obstacles.some(box => enters(a, b, box)));
    if (!route.some((_, index) => cuts(index))) break;
    route = route.flatMap((point, index) => cuts(index) ? [toward(point, route[index - 1]!, length), point, toward(point, route[index + 1]!, length)] : [point]);
  }
  return route;
}

/**
 * Repairs a route so that the line `routePath` draws goes through none of `obstacles`: the shortest corner detour for
 * each straight segment that goes through one, then tighter curves, with no repeated point. The ends stay.
 */
export function repairRoute(points: readonly Point[], obstacles: readonly Rect[]): Point[] {
  return withoutRepeats(tighten(detour(points, obstacles), obstacles));
}

/** The bounding box of everything that a scene draws: its boxes, its route points and its label boxes. */
function sceneBounds(scene: Pick<PlacedScene, 'boxes' | 'routes' | 'labels'>): Rect {
  const rects: Rect[] = [...scene.boxes, ...scene.labels, ...scene.routes.flatMap(route => route.points.map(point => ({ ...point, width: 0, height: 0 })))];
  if (rects.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  const left = Math.min(...rects.map(rect => rect.x)), top = Math.min(...rects.map(rect => rect.y));
  return { x: left, y: top, width: Math.max(...rects.map(rect => rect.x + rect.width)) - left, height: Math.max(...rects.map(rect => rect.y + rect.height)) - top };
}

/** The size of the canvas that holds everything that the scene draws, with `margin` px on the right and at the bottom. */
export function sceneExtent(boxes: readonly SceneBox[], routes: readonly SceneRoute[], margin: number, labels: readonly SceneLabel[] = []): PlacedScene['extent'] {
  const bounds = sceneBounds({ boxes, routes, labels });
  return { width: Math.max(0, bounds.x + bounds.width) + margin, height: Math.max(0, bounds.y + bounds.height) + margin };
}

/** The size in px of the view that a scene should fill. With it, two boxes that an edge joins can stand side by side. */
export type Room = Pick<SceneBox, 'width' | 'height'>;

export interface LayeredGraph {
  readonly nodes: readonly Omit<SceneBox, 'x' | 'y' | 'parent'>[];
  readonly edges: readonly Omit<SceneRoute, 'points'>[];
  /** Where the edges lead. */
  readonly direction?: 'down' | 'right';
  readonly margin: number;
  readonly room?: Room;
}

/** Space between the graph and the boxes that no edge joins, and between those boxes. */
const LOOSE_GAP = 24;
/** The width that a row of loose boxes fills when the graph is not wider. */
const LOOSE_WIDTH = 1040;
/** `routePath` rounds a corner halfway to the next point, so the points beside a corner stand at twice the radius. */
const CORNER_REACH = 12;

/** The turns of a line with a point close to each side of a corner, so that `routePath` draws straight runs and small corners. */
function roundTurns(turns: readonly Point[]): Point[] {
  return turns.flatMap((at, index) => {
    const before = turns[index - 1], after = turns[index + 1];
    if (before === undefined || after === undefined) return [at];
    const beside = (other: Point): Point => {
      const share = Math.min(CORNER_REACH / distance(at, other), 1 / 3);
      return { x: at.x + (other.x - at.x) * share, y: at.y + (other.y - at.y) * share };
    };
    return [beside(before), at, beside(after)];
  });
}

/**
 * Places a free graph in layers with the engine of the direction board: every node is a top-level box, and every edge
 * runs in straight pieces on a track of its own, through no box. The boxes that no edge joins fill rows below the graph.
 */
export function placeLayered(input: LayeredGraph): PlacedScene {
  const joined = new Set(input.edges.flatMap(edge => [edge.source, edge.target]));
  const nodes = input.nodes.filter(node => joined.has(node.id));
  const loose = input.nodes.filter(node => !joined.has(node.id));
  // One row of loose boxes, which most graphs have at most.
  const below = loose.length === 0 ? 0 : 2 * LOOSE_GAP + Math.max(...loose.map(node => node.height));
  const place = new Map(nodes.map((node, index) => [node.id, index]));
  const layout = nodes.length === 0 ? null : layoutDirectionGraph({
    direction: input.direction ?? 'down', groups: [], groupOf: nodes.map(() => undefined),
    nodes: nodes.map(node => ({ id: node.id, label: node.id })),
    edges: input.edges.map(edge => ({ from: edge.source, to: edge.target, both: edge.arrows.start && edge.arrows.end })),
    links: input.edges.map(edge => [place.get(edge.source)!, place.get(edge.target)!] as const),
  }, {
    node: index => nodes[index]!,
    edge: () => ({ width: 0, height: 0 }),
    group: () => ({ width: 0, height: 0 }),
  }, input.room && { width: input.room.width, height: Math.max(input.room.height - below, input.room.height / 2) });
  const moved = (at: Point): Point => ({ x: round1(at.x + input.margin), y: round1(at.y + input.margin) });
  const boxOf = (node: LayeredGraph['nodes'][number], at: Point, size: Rect | null): SceneBox =>
    ({ id: node.id, parent: null, ...moved(at), width: round1(size?.width ?? node.width), height: round1(size?.height ?? node.height), kind: node.kind });
  const placed = new Map(nodes.map((node, index) => [node.id, boxOf(node, layout!.nodes[index]!, layout!.nodes[index]!)]));

  const limit = Math.max(LOOSE_WIDTH, layout?.size.width ?? 0);
  let x = 0, y = layout === null ? 0 : layout.size.height + 2 * LOOSE_GAP, row = 0;
  for (const node of loose) {
    if (x > 0 && x + node.width > limit) { x = 0; y += row + LOOSE_GAP; row = 0; }
    placed.set(node.id, boxOf(node, { x, y }, null));
    x += node.width + LOOSE_GAP;
    row = Math.max(row, node.height);
  }
  const boxes = input.nodes.map(node => placed.get(node.id)!);
  const routes = input.edges.map((edge, index): SceneRoute => ({ ...edge, points: roundTurns(layout!.edges[index]!.turns).map(moved) }));
  return { boxes, routes, labels: [], extent: sceneExtent(boxes, routes, input.margin) };
}

const escape = (value: string) => value.replace(/[&<>"]/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!);

/** The text lines of a box in the file: the first line is its title. A box lower than two lines holds one centred line. */
function boxText(box: SceneBox, lines: readonly string[]): string {
  if (box.kind.startsWith('sequence-fragment ') || box.kind.startsWith('sequence-terminal ')) {
    const baseline = box.y + (box.height - lines.length * 16) / 2 + 12;
    return lines.map((line, index) => `<text class="title" x="${box.x + 12}" y="${baseline + index * 16}">${escape(line)}</text>`).join('');
  }
  if (box.height < 32) return lines.length === 0 ? '' : `<text class="title" x="${box.x + 8}" y="${box.y + box.height / 2 + 4}">${escape(lines[0]!)}</text>`;
  return lines.map((line, index) => `<text class="${index === 0 ? 'title' : 'detail'}" x="${box.x + 12}" y="${box.y + 20 + index * 16}">${escape(line)}</text>`).join('');
}

/**
 * The scene as a standalone SVG file, with no stylesheet of the console. A box draws its `lines`, clipped at the box;
 * a route is one path whose `d` is `routePath(points)`; a label draws on a white box.
 */
export function sceneSvg(scene: PlacedScene, lines: (box: SceneBox) => readonly string[]): string {
  const { width, height } = scene.extent;
  const parts: string[] = [];
  for (const [index, box] of scene.boxes.entries()) {
    const radius = box.kind.startsWith('sequence-fragment ') ? 0 : box.kind.startsWith('sequence-terminal ') || box.kind === 'sequence-frame' ? 3 : 10;
    parts.push(
      `<clipPath id="clip-${index}"><rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="${radius}"/></clipPath>`,
      `<rect class="${box.kind}" x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="${radius}"/>`,
      `<g clip-path="url(#clip-${index})">${boxText(box, lines(box))}</g>`,
    );
  }
  for (const route of scene.routes) {
    const markers = `${route.arrows.start ? ' marker-start="url(#arrow)"' : ''}${route.arrows.end ? ' marker-end="url(#arrow)"' : ''}`;
    parts.push(`<path class="route${route.dashed ? ' dashed' : ''}" stroke-width="${route.width}" d="${routePath(route.points)}"${markers}/>`);
  }
  for (const label of scene.labels) {
    parts.push(`<rect class="label-box" x="${label.x}" y="${label.y}" width="${label.width}" height="${label.height}" rx="3"/>`,
      `<text class="label" x="${label.x + label.width / 2}" y="${label.y + 12}" text-anchor="middle">${escape(label.text)}</text>`);
  }
  const used = new Set(scene.boxes.flatMap(box => box.kind.split(' ')));
  const viewStyle = Object.entries(SCENE_SVG_VIEW_STYLE).filter(([name]) => used.has(name)).map(([, rule]) => rule).join('');
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<style>${SCENE_SVG_STYLE}${viewStyle}</style>`,
    `<defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0L8 4L0 8z" fill="${SCENE_SVG_ARROW_FILL}"/></marker></defs>`,
    `<rect width="${width}" height="${height}" fill="${SCENE_SVG_BG_FILL}"/>`,
    ...parts,
    '</svg>',
  ].join('\n');
}
