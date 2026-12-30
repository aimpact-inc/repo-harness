// Layout of the graph on the page of one module: the module with its components in the middle, what calls it on the
// left and what it calls on the right. One line joins each neighbour and the module, with an arrow at each end that the
// other one calls; the page lists every relation, those between components too. This module adds no fact to the graph.

import { isGroupNode, type GraphNode, type ModuleGraph } from '@rh/core/architecture/module-view';
import { placeLayered, type PlacedScene, type SceneBox } from './architecture-scene';

const CARD_WIDTH = 200;
const CARD_HEIGHT = 44;
const PART_WIDTH = 188;
const PART_HEIGHT = 24;
const PART_GAP = 4;
const PADDING = 12;
const HEADER = 32;
const MARGIN = 24;

export interface ModuleGraphLayout {
  readonly nodes: ReadonlyMap<string, GraphNode>;
  /** The relation kinds between the module and each neighbour, in the order of the graph. */
  readonly kinds: ReadonlyMap<string, readonly string[]>;
  readonly scene: PlacedScene;
}

export function layoutModuleGraph(graph: ModuleGraph): ModuleGraphLayout {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const parts = graph.nodes.filter(node => node.role === 'child');
  const inside = new Set([graph.center, ...parts.map(node => node.id)]);
  const ways = new Map<string, { calls: boolean; called: boolean; readonly kinds: string[] }>();
  for (const { source, target, relation_kind: kind } of graph.edges) {
    if (inside.has(source) === inside.has(target)) continue;
    const other = inside.has(source) ? target : source;
    if (!ways.has(other)) ways.set(other, { calls: false, called: false, kinds: [] });
    const way = ways.get(other)!;
    if (other === source) way.calls = true;
    else way.called = true;
    if (!way.kinds.includes(kind)) way.kinds.push(kind);
  }

  const card = (node: GraphNode) => ({ id: node.id, kind: 'box', width: CARD_WIDTH, height: CARD_HEIGHT });
  const side = (role: 'caller' | 'callee') => graph.nodes.filter(node => node.role === role);
  const columns = parts.length > 8 ? 2 : 1;
  const rows = Math.ceil(parts.length / columns);
  const middle = {
    id: graph.center, kind: 'frame', width: columns * (PART_WIDTH + PART_GAP) - PART_GAP + 2 * PADDING,
    height: rows === 0 ? CARD_HEIGHT : HEADER + rows * (PART_HEIGHT + PART_GAP) - PART_GAP + PADDING,
  };
  const placed = placeLayered({
    nodes: [...side('caller').map(card), middle, ...side('callee').map(card)],
    edges: [...ways].map(([id, way]) => {
      const caller = nodes.get(id)!.role === 'caller';
      const [source, target] = caller ? [id, graph.center] : [graph.center, id];
      return { id: `${source}->${target}`, source, target, kind: 'relation', dashed: false, width: 1.5, arrows: { start: way.calls && way.called, end: true } };
    }),
    direction: 'right', margin: MARGIN,
  });
  // The parts follow the module, so the shell can give each one a position inside it.
  const boxes = placed.boxes.flatMap(box => box.id !== graph.center ? [box] : [box, ...parts.map((node, index): SceneBox => ({
    id: node.id, parent: box.id, kind: 'member', width: PART_WIDTH, height: PART_HEIGHT,
    x: box.x + PADDING + (index % columns) * (PART_WIDTH + PART_GAP),
    y: box.y + HEADER + Math.floor(index / columns) * (PART_HEIGHT + PART_GAP),
  }))]);
  return { nodes, kinds: new Map([...ways].map(([id, way]) => [id, way.kinds])), scene: { ...placed, boxes } };
}
