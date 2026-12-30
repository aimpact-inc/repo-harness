// Reads the text of a direction board: the goal, the open matters and the entries. The text is the authority, so the
// drawing comes from the entries. The board's own Mermaid graph is only compared with them.
import type { Decider, DirectionGroup, DirectionSpec, Standing } from "./graph";

/** The id of the goal, which every overall entry hangs on. */
export const GOAL = "G";

export interface BoardEntry {
  readonly id: string;
  readonly standing: Standing;
  readonly decidedBy?: Decider;
  readonly parent: string;
  readonly title: string;
  readonly source: string;
  readonly sentence: string;
}

export interface DirectionBoard {
  readonly goal: { readonly source: string; readonly sentence: string };
  /** The Markdown of the "Open & Disputed" section. */
  readonly open: string;
  readonly entries: readonly BoardEntry[];
  /** Entries and lines where the board's Mermaid graph says something else than the text. */
  readonly graphFaults: readonly string[];
}

const GOAL_LINE = /^\*\*\[[^\]]+\]\((https:\/\/[^\s)]+)\)\*\*\s+(\S.*)$/u;
const SECTION = /^## (.+?)(?: v([1-9]\d*))?\s*$/u;
const ENTRY =
  /^- \*\*([A-Za-z][A-Za-z0-9-]*)\*\* \[(?:Decided · (Owner|PM)|(Assumed)|(Open))\] ([A-Za-z][A-Za-z0-9-]*) · \[([^\]]+)\]\((https:\/\/[^\s)]+)\) — (\S.*)$/u;
const FENCE = /^```(\w*)\s*$/u;

const NODE = String.raw`([A-Za-z][A-Za-z0-9-]*?)(?:\["([^"]*)"\]|\(\["([^"]*)"\]\))?`;
const GRAPH_EDGE = new RegExp(`^${NODE} (-->|-\\.->) ${NODE}$`, "u");
const GRAPH_NODE = new RegExp(`^${NODE}$`, "u");
const GRAPH_HEAD = /^flowchart (?:TD|TB|LR)$/u;

type Kind = "open" | "entries";
interface Section {
  readonly kind: Kind;
  readonly entries: BoardEntry[];
  readonly graph: { readonly line: number; readonly text: string }[];
}

function sectionKind(name: string): Kind | null {
  if (name === "Open & Disputed") return "open";
  return name === "Overall" || name.startsWith("Expansion · ") ? "entries" : null;
}

/** Throws an error that names the first fault, with its line. A board with a fault has no drawing. */
export function readBoardText(text: string): DirectionBoard {
  let goal: DirectionBoard["goal"] | null = null;
  const open: string[] = [];
  const sections: Section[] = [];
  const lines = new Map<string, number>();
  let section: Section | null = null;
  let started = false;
  let fence: string | null = null;

  text.split(/\r?\n/u).forEach((raw, index) => {
    const line = index + 1;
    const fault = (what: string): never => {
      throw new Error(`line ${line}: ${what}`);
    };
    const mark = FENCE.exec(raw);
    if (mark) {
      fence = fence === null ? mark[1]! : null;
      if (section?.kind === "open") open.push(raw);
      return;
    }
    if (fence !== null) {
      if (section?.kind === "open") open.push(raw);
      else if (fence === "mermaid" && raw.trim()) section?.graph.push({ line, text: raw.trim() });
      return;
    }
    const head = SECTION.exec(raw);
    if (head) {
      const kind = sectionKind(head[1]!);
      if (kind && !head[2]) fault(`the section "${head[1]}" has no version`);
      if (!kind && head[2]) fault(`"${head[1]}" is not a section of a board`);
      started = true;
      section = kind && { kind, entries: [], graph: [] };
      if (section) sections.push(section);
      return;
    }
    if (!started) {
      const found = goal ? null : GOAL_LINE.exec(raw);
      if (found) goal = { source: found[1]!, sentence: found[2]! };
      return;
    }
    if (section?.kind === "open") open.push(raw);
    if (section?.kind !== "entries" || !raw.trim()) return;
    if (/^\s+\S/u.test(raw)) {
      const last = section.entries.pop();
      if (!last) fault("a text that belongs to no entry");
      section.entries.push({ ...last!, sentence: `${last!.sentence} ${raw.trim()}` });
      return;
    }
    if (!/^[-*+] /u.test(raw)) return;
    const found = ENTRY.exec(raw);
    if (!found) return fault("this is not an entry: id, standing, parent, linked title and sentence");
    const [, id, decider, assumed, , parent, title, source, sentence] = found;
    if (id === GOAL) fault(`"${GOAL}" is the goal and cannot be an entry`);
    if (lines.has(id!)) fault(`the entry ${id} is already on line ${lines.get(id!)}`);
    lines.set(id!, line);
    section.entries.push({
      id: id!,
      standing: decider ? "decided" : assumed ? "assumed" : "open",
      ...(decider ? { decidedBy: decider === "Owner" ? "owner" : "pm" } : {}),
      parent: parent!,
      title: title!,
      source: source!,
      sentence: sentence!,
    });
  });

  if (fence !== null) throw new Error("a code block has no end");
  if (!goal) throw new Error("the board has no goal line before its first section");
  const entries = sections.flatMap((each) => each.entries);
  if (!entries.length) throw new Error("the board has no entries");
  const parents = new Map(entries.map((entry) => [entry.id, entry.parent]));
  for (const entry of entries) {
    if (entry.parent !== GOAL && !parents.has(entry.parent)) {
      throw new Error(`line ${lines.get(entry.id)}: the parent ${entry.parent} of ${entry.id} is not on the board`);
    }
    const passed = new Set<string>();
    for (let at = entry.id; at !== GOAL; at = parents.get(at)!) {
      if (passed.has(at)) throw new Error(`line ${lines.get(entry.id)}: the parents of ${entry.id} lead in a circle`);
      passed.add(at);
    }
  }
  return { goal, open: open.join("\n").trim(), entries, graphFaults: sections.flatMap(graphFaults) };
}

/** Compares each entry of a section with its own node and edge in the section's graph. No graph is no fault. */
function graphFaults({ entries, graph }: Section): string[] {
  if (!graph.length) return [];
  const labels = new Map<string, string>();
  const edges = new Map<string, string[]>();
  const faults: string[] = [];
  const see = (id: string, label: string | undefined) => {
    if (label !== undefined) labels.set(id, label);
  };
  for (const { line, text } of graph) {
    const edge = GRAPH_EDGE.exec(text);
    const node = edge ? null : GRAPH_NODE.exec(text);
    if (edge) {
      see(edge[1]!, edge[2] ?? edge[3]);
      see(edge[5]!, edge[6] ?? edge[7]);
      edges.set(edge[5]!, [...(edges.get(edge[5]!) ?? []), `${edge[1]} ${edge[4]}`]);
    } else if (node?.[2] ?? node?.[3]) see(node![1]!, node![2] ?? node![3]);
    else if (!GRAPH_HEAD.test(text)) faults.push(`line ${line}`);
  }
  for (const entry of entries) {
    const expected = entry.standing === "open" ? "" : `${entry.parent} ${entry.standing === "decided" ? "-->" : "-.->"}`;
    if (labels.get(entry.id) !== `${entry.id} ${entry.title}` || (edges.get(entry.id) ?? []).join() !== expected) {
      faults.push(entry.id);
    }
  }
  const known = new Set(entries.map((entry) => entry.id));
  for (const id of edges.keys()) if (!known.has(id)) faults.push(id);
  return faults;
}

/**
 * The graph to draw. A module is an entry of the goal with everything below it; the entries of the goal that nothing
 * hangs on share one frame. An open entry has no edge, because nobody has settled where it leads. Everything is listed
 * from the last to the first: dagre settles a tie by turning the order around, so the drawing reads in text order.
 */
export function boardSpec(board: DirectionBoard, names: { readonly goal: string; readonly shared: string }): DirectionSpec {
  const parents = new Map(board.entries.map((entry) => [entry.id, entry.parent]));
  const modules = new Map<string, string[]>();
  for (const { id } of board.entries) {
    let top = id;
    while (parents.get(top) !== GOAL) top = parents.get(top)!;
    modules.set(top, [...(modules.get(top) ?? []), id]);
  }
  const title = new Map(board.entries.map((entry) => [entry.id, entry.title]));
  const groups: DirectionGroup[] = [];
  const shared: string[] = [];
  for (const [top, nodes] of modules) {
    if (nodes.length > 1) groups.push({ label: title.get(top)!, nodes });
    else shared.push(top);
  }
  if (groups.length && shared.length) groups.push({ label: names.shared, nodes: shared });
  return {
    direction: "right",
    nodes: [
      { id: GOAL, label: names.goal, source: board.goal.source },
      ...board.entries.map(({ id, title: label, standing, decidedBy, source }) => ({
        id, label, standing, source, ...(decidedBy ? { decidedBy } : {}),
      })),
    ].reverse(),
    edges: board.entries.filter((entry) => entry.standing !== "open")
      .map((entry) => ({ from: entry.parent, to: entry.id })).reverse(),
    groups: groups.reverse(),
  };
}
