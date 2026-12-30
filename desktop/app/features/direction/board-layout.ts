// Places a direction board: which entries share a frame, and in what order they stand.
import { GOAL, type DirectionBoard } from "./board-text";
import { checkDirectionGraph, type DirectionGraph, type DirectionGroup, type DirectionSpec } from "./graph";
import { layoutDirectionGraph, type DirectionLayout } from "./layout";

/** The names of the parts that the text does not name. */
export interface BoardNames {
  readonly goal: string;
  readonly shared: string;
  readonly open: string;
}

interface Size {
  readonly width: number;
  readonly height: number;
}

export interface BoardMeasure {
  readonly node: (id: string, title: string) => Size;
  readonly group: (label: string) => Size;
}

export interface PlacedBoard {
  readonly graph: DirectionGraph;
  readonly layout: DirectionLayout;
}

/**
 * The graph to draw, in text order. A module is an entry of the goal with everything below it; the entries of the goal
 * that nothing hangs on share one frame, and so do the open entries without a parent. An open entry has no edge,
 * because nobody has settled where it leads.
 */
export function boardSpec(board: DirectionBoard, names: BoardNames): DirectionSpec {
  const parents = new Map(board.entries.map((entry) => [entry.id, entry.parent]));
  const modules = new Map<string, string[]>();
  const loose: string[] = [];
  for (const { id } of board.entries) {
    let top = id;
    for (let up = parents.get(top)!; up !== null && up !== GOAL; up = parents.get(top)!) top = up;
    if (parents.get(top) === null) {
      loose.push(id);
      continue;
    }
    modules.set(top, [...(modules.get(top) ?? []), id]);
  }
  const title = new Map(board.entries.map((entry) => [entry.id, entry.title]));
  const groups: DirectionGroup[] = [];
  const shared: string[] = [];
  for (const [top, nodes] of modules) {
    if (nodes.length > 1) groups.push({ label: title.get(top)!, nodes });
    else shared.push(top);
  }
  if (loose.length) groups.push({ label: names.open, nodes: loose });
  if (groups.length && shared.length) groups.push({ label: names.shared, nodes: shared });
  return {
    direction: "right",
    nodes: [
      { id: GOAL, label: names.goal, ...(board.goal.source ? { source: board.goal.source } : {}) },
      ...board.entries.map(({ id, title: label, standing, decidedBy, source }) => ({
        id, label, standing, source, ...(decidedBy ? { decidedBy } : {}),
      })),
    ],
    edges: board.entries.filter((entry) => entry.standing !== "open")
      .map((entry) => ({ from: entry.parent!, to: entry.id })),
    groups,
  };
}

/** How many pairs of entries with one parent stand against the order of the text. */
function againstText(board: DirectionBoard, { graph, layout }: PlacedBoard): number {
  const y = new Map(graph.nodes.map((node, index) => [node.id, layout.nodes[index]!.y]));
  let count = 0;
  board.entries.forEach((entry, index) => {
    for (const later of board.entries.slice(index + 1)) {
      if (later.parent === entry.parent && y.get(entry.id)! > y.get(later.id)!) count += 1;
    }
  });
  return count;
}

/**
 * Lays the board out twice, from the first entry to the last and the other way, and keeps the drawing that follows the
 * text better: dagre settles a tie in the order of its input on one board and against it on the next.
 */
export function layoutBoard(board: DirectionBoard, names: BoardNames, measure: BoardMeasure): PlacedBoard {
  const place = ({ direction, nodes, edges, groups }: DirectionSpec): PlacedBoard => {
    const graph = checkDirectionGraph({ direction, nodes, edges, groups });
    return {
      graph,
      layout: layoutDirectionGraph(graph, {
        node: (index) => measure.node(graph.nodes[index]!.id, graph.nodes[index]!.label),
        edge: () => ({ width: 0, height: 0 }),
        group: (index) => measure.group(graph.groups[index]!.label),
      }),
    };
  };
  const spec = boardSpec(board, names);
  const first = place(spec);
  const turned = place({
    ...spec, nodes: [...spec.nodes].reverse(), edges: [...spec.edges].reverse(), groups: [...(spec.groups ?? [])].reverse(),
  });
  return againstText(board, turned) < againstText(board, first) ? turned : first;
}
