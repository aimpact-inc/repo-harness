// Layout of the module map (the ArchModules artboard), at one of two levels of
// detail. The overview has one frame for each domain with its capability cards,
// one frame for the external systems, and one line for each pair of frames.
// The focus has one module in the middle: what only uses it on the left, what
// it uses on the right, one frame for each domain and one line for each frame.
// A capability in the middle shows its components. A line stands for the model
// relations and the measured imports between its frames, so a map without
// import counts has the same lines. This module adds no fact to the map.

import type { ArchitectureMapImportV1, ArchitectureMapNodeV1, ArchitectureMapV1 } from '@rh/core/operator/architecture-map';
import { capabilityOwners } from './architecture-map-layers';
import { placeLayered, type PlacedScene, type SceneBox, type SceneRoute } from './architecture-scene';

interface Grid { readonly width: number; readonly height: number; readonly gap: number; readonly columns: number }

const CARD_WIDTH = 188;
const CARD_HEIGHT = 44;
const EXTERNAL_HEIGHT = 28;
const EXTERNAL_WIDTH = 144;
const PART_HEIGHT = 24;
const FRAME_PADDING = 12;
const FRAME_HEADER = 32;
/** The title band of the middle frame, which has a second line. */
const FOCUS_HEADER = 50;
const MARGIN = 24;

/** How a card relates to the module in the middle: the module uses it (`out`), it uses the module (`in`), or both. */
export type Neighbour = 'in' | 'out' | 'both';

export interface ModulesFrame {
  readonly id: string;
  /** Null for the external systems and for the middle of the focus. */
  readonly domain: string | null;
  readonly nodes: readonly ArchitectureMapNodeV1[];
}

export interface ModulesLayout {
  /** The module in the middle; null in the overview. */
  readonly focus: string | null;
  readonly frames: ReadonlyMap<string, ModulesFrame>;
  /** The cards that relate to the module in the middle; empty in the overview. */
  readonly neighbours: ReadonlyMap<string, Neighbour>;
  /**
   * Boxes: each frame, then its cards with their node id. In the focus, the middle box has the id of its module.
   * Routes: one for each pair of joined frames, with an arrow at each frame that the other one uses.
   */
  readonly scene: PlacedScene;
}

export const EXTERNALS = 'externals';

/** What one card uses of another one, from the model relations of the cards' parts and from the measured imports. */
interface Use { readonly source: string; readonly target: string; imports: number }

interface Cards {
  readonly nodes: ReadonlyMap<string, ArchitectureMapNodeV1>;
  readonly uses: readonly Use[];
}

/** The capabilities and external systems, with the relations of a capability's parts lifted to it. */
function cardsOf(map: ArchitectureMapV1): Cards {
  const nodes = new Map(map.nodes.filter(node => node.kind === 'capability' || node.kind === 'external-system').map(node => [node.id, node]));
  const owners = capabilityOwners(map);
  const uses = new Map<string, Use>();
  const add = (source: string, target: string, imports: number) => {
    if (source === target || !nodes.has(source) || !nodes.has(target)) return;
    const key = `${source}\n${target}`;
    if (!uses.has(key)) uses.set(key, { source, target, imports: 0 });
    uses.get(key)!.imports += imports;
  };
  for (const relation of map.relations) add(owners.get(relation.source) ?? relation.source, owners.get(relation.target) ?? relation.target, 0);
  if (map.dependencies.state === 'ok') for (const edge of map.dependencies.edges) add(edge.source, edge.target, edge.imports);
  return { nodes, uses: [...uses.values()] };
}

/** The domains, the most capabilities first, then by name; the external systems last. The decoder gives every capability a domain. */
function framesOf(nodes: Iterable<ArchitectureMapNodeV1>, idOf: (domain: string | null) => string): ModulesFrame[] {
  const members = new Map<string | null, ArchitectureMapNodeV1[]>();
  for (const node of nodes) members.set(node.domain, [...(members.get(node.domain) ?? []), node]);
  return [...members]
    .sort(([a, one], [b, other]) => Number(a === null) - Number(b === null) || other.length - one.length || (a ?? '').localeCompare(b ?? ''))
    .map(([domain, own]) => ({ id: idOf(domain), domain, nodes: own }));
}

type Line = Pick<SceneRoute, 'source' | 'target' | 'arrows'> & { readonly width: number };

function placeFrames(
  frames: readonly { readonly frame: ModulesFrame; readonly grid: Grid; readonly header: number; readonly kind?: string }[],
  lines: readonly Line[],
  direction: 'down' | 'right',
): PlacedScene {
  const placed = placeLayered({
    nodes: frames.map(({ frame, grid, header, kind = 'frame' }) => {
      const columns = Math.max(1, Math.min(grid.columns, frame.nodes.length)), rows = Math.ceil(frame.nodes.length / columns);
      return {
        id: frame.id, kind, width: columns * (grid.width + grid.gap) - grid.gap + 2 * FRAME_PADDING,
        height: rows === 0 ? header : header + rows * (grid.height + grid.gap) - grid.gap + FRAME_PADDING,
      };
    }),
    edges: lines.map(line => ({ ...line, id: `${line.source}->${line.target}`, kind: 'relation', dashed: false })),
    direction, margin: MARGIN,
  });
  // A card follows its frame, so the shell can give each child a position inside its parent.
  const boxes = frames.flatMap(({ frame, grid, header }, at) => {
    const own = placed.boxes[at]!;
    return [own, ...frame.nodes.map((node, index): SceneBox => ({
      id: node.id, parent: own.id, width: grid.width, height: grid.height,
      kind: node.kind === 'external-system' ? 'external' : 'box',
      x: own.x + FRAME_PADDING + (index % grid.columns) * (grid.width + grid.gap),
      y: own.y + header + Math.floor(index / grid.columns) * (grid.height + grid.gap),
    }))];
  });
  return { ...placed, boxes };
}

const cardGrid = (columns: number): Grid => ({ width: CARD_WIDTH, height: CARD_HEIGHT, gap: 8, columns });
const externalGrid = (columns: number): Grid => ({ width: EXTERNAL_WIDTH, height: EXTERNAL_HEIGHT, gap: 8, columns });

/** Stroke width from 1 px to 2.5 px by the square root of the share of the largest import count. */
const importWidth = (imports: number, most: number) => Math.round((1 + 1.5 * Math.sqrt(imports / Math.max(1, most))) * 100) / 100;

function layoutOverview({ nodes, uses }: Cards): ModulesLayout {
  const frames = framesOf(nodes.values(), domain => domain === null ? EXTERNALS : `domain:${domain}`);
  const home = new Map(frames.flatMap(frame => frame.nodes.map(node => [node.id, frame.id] as const)));
  const order = new Map(frames.map((frame, index) => [frame.id, index]));
  const pairs = new Map<string, { readonly ends: readonly [string, string]; readonly uses: [number, number]; imports: number }>();
  for (const use of uses) {
    const [source, target] = [home.get(use.source)!, home.get(use.target)!];
    if (source === target) continue;
    const back = order.get(source)! > order.get(target)!;
    const ends = back ? [target, source] as const : [source, target] as const;
    const key = ends.join('\n');
    if (!pairs.has(key)) pairs.set(key, { ends, uses: [0, 0], imports: 0 });
    const pair = pairs.get(key)!;
    pair.uses[back ? 1 : 0] += 1;
    pair.imports += use.imports;
  }
  const most = Math.max(0, ...[...pairs.values()].map(pair => pair.imports));
  // A line leads from the frame that uses more of the other one, so most lines lead down.
  const lines = [...pairs.values()].map(({ ends: [a, b], uses: [there, back], imports }): Line => {
    const [source, target] = there >= back ? [a, b] : [b, a];
    return { source, target, arrows: { start: Math.min(there, back) > 0, end: true }, width: importWidth(imports, most) };
  });
  const columns = (count: number) => count === 1 ? 1 : count <= 4 ? 2 : 3;
  return {
    focus: null, frames: new Map(frames.map(frame => [frame.id, frame])), neighbours: new Map(),
    scene: placeFrames(frames.map(frame => ({
      frame, header: FRAME_HEADER, grid: frame.domain === null ? externalGrid(5) : cardGrid(columns(frame.nodes.length)),
    })), lines, 'down'),
  };
}

function layoutFocus(map: ArchitectureMapV1, { nodes, uses }: Cards, focus: string): ModulesLayout {
  const neighbours = new Map<string, Neighbour>();
  for (const { source, target } of uses) {
    if (source !== focus && target !== focus) continue;
    const [other, own] = source === focus ? [target, 'out'] as const : [source, 'in'] as const;
    neighbours.set(other, neighbours.has(other) && neighbours.get(other) !== own ? 'both' : own);
  }
  const owners = capabilityOwners(map);
  const parts = map.nodes.filter(node => node.id !== focus && owners.get(node.id) === focus);
  const middle: ModulesFrame = { id: focus, domain: null, nodes: parts };
  const side = (name: 'users' | 'used', own: (neighbour: Neighbour) => boolean) => {
    const cards = [...nodes.values()].filter(node => neighbours.has(node.id) && own(neighbours.get(node.id)!));
    const wide = cards.length > 6 ? 2 : 1;
    return framesOf(cards, domain => `${name}:${domain ?? EXTERNALS}`)
      .map(frame => ({ frame, header: FRAME_HEADER, grid: frame.domain === null ? { ...externalGrid(wide), width: CARD_WIDTH } : cardGrid(wide) }));
  };
  const users = side('users', own => own === 'in'), used = side('used', own => own !== 'in');
  const partGrid: Grid = { width: CARD_WIDTH, height: PART_HEIGHT, gap: 4, columns: parts.length > 8 ? 2 : 1 };
  const frames = [...users, { frame: middle, header: FOCUS_HEADER, grid: partGrid, kind: parts.length === 0 ? 'box' : 'frame' }, ...used];
  const lines = [
    ...users.map(({ frame }): Line => ({ source: frame.id, target: focus, arrows: { start: false, end: true }, width: 1.5 })),
    ...used.map(({ frame }): Line => ({ source: focus, target: frame.id, arrows: { start: frame.nodes.some(node => neighbours.get(node.id) === 'both'), end: true }, width: 1.5 })),
  ];
  // dagre settles a tie in the order of its input on one graph and against it on the next, so place both ways.
  const scenes = [placeFrames(frames, lines, 'right'), placeFrames([...frames].reverse(), [...lines].reverse(), 'right')] as const;
  const against = (scene: PlacedScene) => {
    const y = new Map(scene.boxes.map(box => [box.id, box.y]));
    return [users, used].flatMap(own => own.slice(1).filter((item, index) => y.get(item.frame.id)! < y.get(own[index]!.frame.id)!)).length;
  };
  return {
    focus, frames: new Map(frames.map(({ frame }) => [frame.id, frame])), neighbours,
    scene: against(scenes[1]) < against(scenes[0]) ? scenes[1] : scenes[0],
  };
}

/** The card that holds `id`: a capability for its parts, an external system for itself, else null. */
export function moduleOf(map: ArchitectureMapV1, id: string | null): string | null {
  if (id === null) return null;
  return capabilityOwners(map).get(id) ?? (map.nodes.some(node => node.id === id && node.kind === 'external-system') ? id : null);
}

/** The overview, or with `focus` (the id of a card) the focus on that card. */
export function layoutModules(map: ArchitectureMapV1, focus: string | null = null): ModulesLayout {
  const cards = cardsOf(map);
  return focus === null ? layoutOverview(cards) : layoutFocus(map, cards, focus);
}

/**
 * The undeclared imports (capability pairs) on the scene. An import between two frames marks their line, which then has
 * arrows only for the undeclared directions. An import inside one frame has no line, so it marks the two cards with
 * their direction: the card imports (`out`), it is imported (`in`), or both. The focus marks only the imports of the
 * module in the middle, and each on the other card too, because a line there stands for a whole frame.
 */
export function markUndeclared(layout: ModulesLayout, imports: readonly Pick<ArchitectureMapImportV1, 'source' | 'target'>[]): { readonly scene: PlacedScene; readonly cards: ReadonlyMap<string, Neighbour> } {
  const { focus, frames, scene } = layout;
  const home = new Map([...frames.values()].flatMap(frame => frame.nodes.map(node => [node.id, frame.id] as const)));
  if (focus !== null) home.set(focus, focus);
  const ways = new Set<string>();
  const cards = new Map<string, Neighbour>();
  const mark = (id: string, end: 'out' | 'in') => cards.set(id, cards.has(id) && cards.get(id) !== end ? 'both' : end);
  for (const { source, target } of imports) {
    if (focus !== null && source !== focus && target !== focus) continue;
    const [from, to] = [home.get(source)!, home.get(target)!];
    if (from !== to) ways.add(`${from}->${to}`);
    if (from === to || target === focus) mark(source, 'out');
    if (from === to || source === focus) mark(target, 'in');
  }
  if (ways.size === 0) return { scene, cards };
  const routes = scene.routes.map((route): SceneRoute => {
    const arrows = { start: ways.has(`${route.target}->${route.source}`), end: ways.has(`${route.source}->${route.target}`) };
    return arrows.start || arrows.end ? { ...route, arrows, kind: 'undeclared', dashed: true } : route;
  });
  return { scene: { ...scene, routes }, cards };
}
