// The checked graph of a direction board: entries, the lines between them and the modules that hold them.
// The board text stays the authority. This data is a copy for drawing, so a graph with a fault is refused, not repaired.

/** With `MAX_EDGES`, keeps a layout within a few frames. */
export const MAX_NODES = 60;
export const MAX_EDGES = 80;
export const MAX_GROUPS = 12;

export type Standing = "decided" | "assumed" | "open";
export type Decider = "owner" | "pm";

export interface DirectionNode {
  readonly id: string;
  readonly label: string;
  /** Absent on a node that is no entry, such as the goal. */
  readonly standing?: Standing;
  /** Who made the choice. A decided entry has it and no other node does. */
  readonly decidedBy?: Decider;
  /** Address of the record that the entry comes from. An entry has one. */
  readonly source?: string;
}

export interface DirectionEdge {
  readonly from: string;
  readonly to: string;
  readonly label?: string;
  /** The line has an arrow at each end. */
  readonly both?: boolean;
}

/** A module: a frame with a title around its nodes. */
export interface DirectionGroup {
  readonly label: string;
  /** A node is in one group at most. */
  readonly nodes: readonly string[];
}

export interface DirectionSpec {
  /** Where the edges lead. */
  readonly direction: "down" | "right";
  readonly nodes: readonly DirectionNode[];
  readonly edges: readonly DirectionEdge[];
  readonly groups: readonly DirectionGroup[];
}

export interface DirectionGraph extends DirectionSpec {
  /** The ends of each edge as places in `nodes`. */
  readonly links: readonly (readonly [from: number, to: number])[];
  /** The place in `groups` of each node's group. */
  readonly groupOf: readonly (number | undefined)[];
}

const STANDINGS: readonly unknown[] = ["decided", "assumed", "open"] satisfies Standing[];
const DECIDERS: readonly unknown[] = ["owner", "pm"] satisfies Decider[];

/** Checks the rules across the fields. Throws an error that names the first fault. */
export function checkDirectionGraph(spec: DirectionSpec): DirectionGraph {
  const { nodes, edges, groups } = spec;
  if (nodes.length < 1 || nodes.length > MAX_NODES) {
    throw new Error(`a direction graph has 1 to ${MAX_NODES} nodes, not ${nodes.length}`);
  }
  if (edges.length > MAX_EDGES) throw new Error(`a direction graph has at most ${MAX_EDGES} edges, not ${edges.length}`);
  if (groups.length > MAX_GROUPS) throw new Error(`a direction graph has at most ${MAX_GROUPS} groups, not ${groups.length}`);

  const places = new Map<string, number>();
  nodes.forEach((node, index) => {
    if (!node.id.trim()) throw new Error(`nodes[${index}] has no id`);
    if (places.has(node.id)) throw new Error(`node id "${node.id}" appears twice`);
    places.set(node.id, index);
    if (!node.label.trim()) throw new Error(`node "${node.id}" has no label`);
    checkStanding(node);
  });
  const find = (owner: string, id: string): number => {
    const place = places.get(id);
    if (place === undefined) throw new Error(`${owner} names "${id}", which is not a node`);
    return place;
  };

  const links = edges.map((edge, index) => {
    if (edge.label !== undefined && !edge.label.trim()) throw new Error(`edges[${index}] has an empty label`);
    return [find(`edges[${index}].from`, edge.from), find(`edges[${index}].to`, edge.to)] as const;
  });
  const groupOf: (number | undefined)[] = nodes.map(() => undefined);
  groups.forEach((group, index) => {
    if (!group.label.trim()) throw new Error(`groups[${index}] has no label`);
    if (!group.nodes.length) throw new Error(`groups[${index}] has no nodes`);
    for (const id of group.nodes) {
      const node = find(`groups[${index}].nodes`, id);
      if (groupOf[node] !== undefined) throw new Error(`groups name node "${id}" twice; a node is in one group at most`);
      groupOf[node] = index;
    }
  });
  return { ...spec, links, groupOf };
}

function checkStanding({ id, standing, decidedBy, source }: DirectionNode): void {
  if (standing !== undefined && !STANDINGS.includes(standing)) throw new Error(`node "${id}" has an unknown standing "${standing}"`);
  if (decidedBy !== undefined && !DECIDERS.includes(decidedBy)) throw new Error(`node "${id}" has an unknown decider "${decidedBy}"`);
  if (standing === "decided" && decidedBy === undefined) throw new Error(`node "${id}" is decided and names no decider`);
  if (standing !== "decided" && decidedBy !== undefined) throw new Error(`node "${id}" names a decider and is not decided`);
  if (standing !== undefined && !source?.trim()) throw new Error(`node "${id}" has a standing and no source`);
}
