// Reads the text of a whiteboard issue in the format of docs/reference-configs/whiteboard.md. The text is the authority, so the
// drawing comes from the entries. The board's own Mermaid graph is only compared with them.

export type Standing = 'decided' | 'assumed' | 'open';
export type Decider = 'owner' | 'pm';

/** The id of the goal, which every overall entry hangs on. */
export const GOAL = 'G';

export interface BoardEntry {
  readonly id: string;
  readonly standing: Standing;
  readonly decidedBy?: Decider;
  /** Null for an open matter that has no place yet. */
  readonly parent: string | null;
  readonly title: string;
  readonly source: string;
  readonly sentence: string;
  /** What settles an open entry, as its sentence says after "Settled when:". */
  readonly settles?: string;
  /** The PM put this entry in the place of a choice of the owner, who has not answered yet. */
  readonly replacesOwner?: true;
  /** Where the entry sits in the architecture model, when the board says so. */
  readonly places?: { readonly lands: string | null; readonly meets: readonly string[] };
}

/** A reminder beside the chart. It is no decision, and nobody acts on it. */
export interface BoardNote {
  readonly id: string;
  /** The entry that it is pinned to, or null for the whole board. */
  readonly on: string | null;
  readonly text: string;
  /** When it moves into the chart; null for a note that stays until someone removes it. */
  readonly when: string | null;
}

export interface DirectionBoard {
  /** The one writer of the board, as its first line names it. */
  readonly pm: string | null;
  /** A few short sentences. Each line of the text is one. */
  readonly goal: { readonly source?: string; readonly sentence: string };
  /** What comes first and what follows, in one line. */
  readonly order: string | null;
  /** The entries of the graph that the current work serves. */
  readonly now: readonly string[];
  /** The Markdown of the "Open & Disputed" section without its open entries. */
  readonly open: string;
  readonly entries: readonly BoardEntry[];
  readonly notes: readonly BoardNote[];
  /** The Markdown of "Earlier options": what was dropped, why, and when to look again. */
  readonly earlier: string;
  /** Entries and lines where the board's Mermaid graph says something else than the text. */
  readonly graphFaults: readonly string[];
}

const GOAL_LINE = /^\*\*Goal\*\* (\S.*)$/u;
/** The source of the goal ends one of its lines. */
const GOAL_SOURCE = / \[Source\]\((https:\/\/[^\s)]+)\)$/u;
const ORDER_LINE = /^\*\*Order\*\* (\S.*?)\s*$/u;
const NOW_LINE = /^\*\*Now\*\*(?: (.*?))?\s*$/u;
const NOW_LIST = /^[A-Za-z][A-Za-z0-9-]*(?:, [A-Za-z][A-Za-z0-9-]*)*$/u;
const SETTLES = /(?:^|\s)Settled when: (\S.*)$/u;
const REPLACES_OWNER = /\breplaces the owner's choice: /u;
const PM_LINE = /^PM: (\S.*?)(?: · .*)?$/u;
const EARLIER = 'Earlier options';
const SECTION = /^## (.+?)(?: v([1-9]\d*))?\s*$/u;
const ENTRY =
  /^- (\*\*)?([A-Za-z][A-Za-z0-9-]*)\1 \[(?:Decided · (Owner|PM)|(Assumed)|(Open))\](?: ([A-Za-z][A-Za-z0-9-]*))? · \[([^\]]+)\]\((https:\/\/[^\s)]+)\): (\S.*)$/u;
const NOTE = /^- (\*\*)?([A-Za-z][A-Za-z0-9-]*)\1(?: ([A-Za-z][A-Za-z0-9-]*))?: (\S.*)$/u;
const NOTE_WHEN = /^(\S.*?)\s+When: (\S.*)$/u;
const OPEN_ENTRY = /^- (\*\*)?[A-Za-z][A-Za-z0-9-]*\1 \[Open\]/u;
// A line under an entry: "Lands in `node`; meets `node`, `node`." or "Meets `node`." for a new module.
const PLACE = "`([A-Za-z0-9][A-Za-z0-9._:-]*)`";
const PLACES = new RegExp(`^(?:Lands in ${PLACE}(?:; meets (.+))?|Meets (.+))\\.$`, 'u');
const PLACE_LIST = new RegExp(`^${PLACE}(?:, ${PLACE})*$`, 'u');
const FENCE = /^```(\w*)\s*$/u;

const NODE = String.raw`([A-Za-z][A-Za-z0-9-]*?)(?:\["([^"]*)"\]|\(\["([^"]*)"\]\))?`;
const GRAPH_EDGE = new RegExp(`^${NODE} (-->|-\\.->) ${NODE}$`, 'u');
const GRAPH_NODE = new RegExp(`^${NODE}$`, 'u');
const GRAPH_HEAD = /^flowchart (?:TD|TB|LR)$/u;

type Kind = 'open' | 'entries' | 'notes';
interface Section {
  readonly kind: Kind;
  readonly entries: BoardEntry[];
  readonly graph: { readonly line: number; readonly text: string }[];
}

/** The entry or the note of one item of a board, without a check against the rest of the board. */
export function readBoardItem(text: string): { readonly entry: BoardEntry } | { readonly note: BoardNote } | null {
  const [first, ...rest] = text.split('\n');
  const entry = ENTRY.exec(first!);
  if (entry) {
    const [, , id, decider, assumed, , parent, title, source, sentence] = entry;
    return { entry: {
      id: id!, standing: decider ? 'decided' : assumed ? 'assumed' : 'open', ...(decider ? { decidedBy: decider === 'Owner' ? 'owner' as const : 'pm' as const } : {}),
      parent: parent ?? null, title: title!, source: source!, sentence: [sentence!, ...rest.map((line) => line.trim())].join(' '),
    } };
  }
  const note = NOTE.exec(first!);
  if (!note) return null;
  const parts = NOTE_WHEN.exec(note[4]!);
  return { note: { id: note[2]!, on: note[3] ?? null, text: parts?.[1] ?? note[4]!, when: parts?.[2] ?? null } };
}

function sectionKind(name: string): Kind | null {
  if (name === 'Open & Disputed') return 'open';
  if (name === 'Notes') return 'notes';
  return name === 'Overall' || name.startsWith('Expansion: ') ? 'entries' : null;
}

function goalWith(goal: DirectionBoard['goal'], sentence: string): DirectionBoard['goal'] {
  const source = goal.source === undefined ? GOAL_SOURCE.exec(sentence)?.[1] : undefined;
  return source === undefined ? { ...goal, sentence } : { source, sentence: sentence.replace(GOAL_SOURCE, '') };
}

/** Throws an error that names the first fault, with its line. A board with a fault has no drawing. */
export function readBoardText(text: string): DirectionBoard {
  let goal: DirectionBoard['goal'] | null = null;
  let goalLines = false;
  let order: string | null = null;
  let pm: string | null = null;
  let now: { readonly line: number; readonly ids: readonly string[] } | null = null;
  const open: string[] = [];
  const earlier: string[] = [];
  const notes: BoardNote[] = [];
  let dropped = false;
  const sections: Section[] = [];
  const lines = new Map<string, number>();
  let section: Section | null = null;
  let started = false;
  let prose = false;
  let fence: string | null = null;

  text.split(/\r?\n/u).forEach((raw, index) => {
    const line = index + 1;
    const fault = (what: string): never => {
      throw new Error(`line ${line}: ${what}`);
    };
    const mark = FENCE.exec(raw);
    if (mark) {
      fence = fence === null ? mark[1]! : null;
      if (section?.kind === 'open') open.push(raw);
      return;
    }
    if (fence !== null) {
      if (section?.kind === 'open') open.push(raw);
      else if (fence === 'mermaid' && raw.trim()) section?.graph.push({ line, text: raw.trim() });
      return;
    }
    const head = SECTION.exec(raw);
    if (head) {
      const kind = sectionKind(head[1]!);
      if (kind && !head[2]) fault(`the section "${head[1]}" has no version`);
      if (!kind && head[2]) fault(`"${head[1]}" is not a section of a board`);
      started = true;
      dropped = head[1] === EARLIER;
      section = kind && { kind, entries: [], graph: [] };
      if (section) sections.push(section);
      return;
    }
    if (!started) {
      const found = goal ? null : GOAL_LINE.exec(raw.trimEnd());
      // The goal goes on up to a blank line.
      if (goal && goalLines && raw.trim() && !ORDER_LINE.test(raw) && !NOW_LINE.test(raw)) goal = goalWith(goal, `${goal.sentence}\n${raw.trim()}`);
      else goalLines = found !== null;
      if (found) goal = goalWith({ sentence: '' }, found[1]!);
      order ??= ORDER_LINE.exec(raw)?.[1] ?? null;
      pm ??= PM_LINE.exec(raw)?.[1] ?? null;
      const work = NOW_LINE.exec(raw);
      if (work) {
        if (now) fault('the board already says what is in work');
        if (!NOW_LIST.test(work[1] ?? '')) fault('this does not name entries as: **Now** M1, P2');
        now = { line, ids: work[1]!.split(', ') };
      }
      return;
    }
    if (dropped) {
      earlier.push(raw);
      return;
    }
    // Beside its open entries, this section takes proposals, objections and pauses in free words.
    if (section?.kind === 'open' && !OPEN_ENTRY.test(raw) && (prose || !/^\s+\S/u.test(raw))) {
      open.push(raw);
      prose = true;
      return;
    }
    if (!section || !raw.trim()) return;
    if (section.kind === 'notes') {
      const found = NOTE.exec(raw);
      if (!found) return fault('this is not a note: id, the entry that it is pinned to, colon and text');
      const [, , id, on, words] = found;
      if (id === GOAL || lines.has(id!)) fault(`the id ${id} is already in use`);
      lines.set(id!, line);
      const parts = NOTE_WHEN.exec(words!);
      notes.push({ id: id!, on: on ?? null, text: parts?.[1] ?? words!, when: parts?.[2] ?? null });
      return;
    }
    prose = false;
    if (/^\s+\S/u.test(raw)) {
      const last = section.entries.pop();
      if (!last) fault('a text that belongs to no entry');
      if (/^\s+(?:Lands in|Meets) `/u.test(raw)) {
        const found = PLACES.exec(raw.trim());
        const list = found?.[2] ?? found?.[3];
        const meets = list === undefined ? [] : [...list.matchAll(/`([^`]+)`/gu)].map((match) => match[1]!);
        const lands = found?.[1] ?? null;
        if (!found || (list !== undefined && !PLACE_LIST.test(list))) {
          fault("this does not name its places as: Lands in `node`; meets `node`, `node`.");
        }
        if (last!.places) fault(`the entry ${last!.id} already names its places`);
        if (new Set([lands, ...meets]).size !== meets.length + 1) fault(`the entry ${last!.id} names a place twice`);
        section.entries.push({ ...last!, places: { lands, meets } });
        return;
      }
      section.entries.push({ ...last!, sentence: `${last!.sentence} ${raw.trim()}` });
      return;
    }
    if (!/^[-*+] /u.test(raw)) return;
    const found = ENTRY.exec(raw);
    if (!found) return fault('this is not an entry: id, standing, parent, linked title, colon and sentence');
    const [, , id, decider, assumed, unsettled, parent, title, source, sentence] = found;
    if (id === GOAL) fault(`"${GOAL}" is the goal and cannot be an entry`);
    if (lines.has(id!)) fault(`the entry ${id} is already on line ${lines.get(id!)}`);
    if (!parent && !unsettled) fault(`the entry ${id} has no parent`);
    lines.set(id!, line);
    section.entries.push({
      id: id!,
      standing: decider ? 'decided' : assumed ? 'assumed' : 'open',
      ...(decider ? { decidedBy: decider === 'Owner' ? 'owner' : 'pm' } : {}),
      parent: parent ?? null,
      title: title!,
      source: source!,
      sentence: sentence!,
    });
  });

  if (fence !== null) throw new Error('a code block has no end');
  if (!goal) throw new Error('the board has no goal line before its first section');
  const entries = sections.flatMap((each) => each.entries).map((entry): BoardEntry => {
    const settles = entry.standing === 'open' ? SETTLES.exec(entry.sentence)?.[1] : undefined;
    return {
      ...entry,
      ...(settles === undefined ? {} : { settles }),
      ...(entry.decidedBy === 'pm' && REPLACES_OWNER.test(entry.sentence) ? { replacesOwner: true as const } : {}),
    };
  });
  if (!entries.length) throw new Error('the board has no entries');
  const parents = new Map(entries.map((entry) => [entry.id, entry.parent]));
  for (const entry of entries) {
    if (entry.parent !== null && entry.parent !== GOAL && !parents.has(entry.parent)) {
      throw new Error(`line ${lines.get(entry.id)}: the parent ${entry.parent} of ${entry.id} is not on the board`);
    }
    const passed = new Set<string>();
    for (let at: string | null = entry.id; at !== null && at !== GOAL; at = parents.get(at)!) {
      if (passed.has(at)) throw new Error(`line ${lines.get(entry.id)}: the parents of ${entry.id} lead in a circle`);
      passed.add(at);
    }
  }
  // TypeScript does not see that the loop above can set it.
  const work = now as { readonly line: number; readonly ids: readonly string[] } | null;
  for (const id of work?.ids ?? []) {
    let at: string | null | undefined = id;
    while (at !== null && at !== undefined && at !== GOAL) at = parents.get(at);
    if (id === GOAL || at !== GOAL) throw new Error(`line ${work!.line}: ${id} is not in the graph`);
  }
  for (const { id, on } of notes) {
    if (on !== null && on !== GOAL && !parents.has(on)) throw new Error(`line ${lines.get(id)}: the entry ${on} of the note ${id} is not on the board`);
  }
  const loose = entries.filter((entry) => entry.parent === null);
  return {
    pm, goal, order, now: work?.ids ?? [], open: open.join('\n').trim(), entries, notes, earlier: earlier.join('\n').trim(),
    graphFaults: sections.flatMap((each) => graphFaults(each, loose)),
  };
}

/**
 * Compares each entry of a section with its own node and edge in the section's graph. No graph is no fault. A graph may
 * also show `loose` entries, which have no parent.
 */
function graphFaults({ entries: own, graph }: Section, loose: readonly BoardEntry[]): string[] {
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
  const entries = [...own, ...loose.filter(({ id }) => !own.some((entry) => entry.id === id) && (labels.has(id) || edges.has(id)))];
  for (const entry of entries) {
    const expected = entry.standing === 'open' ? '' : `${entry.parent} ${entry.standing === "decided" ? "-->" : "-.->"}`;
    if (labels.get(entry.id) !== `${entry.id} ${entry.title}` || (edges.get(entry.id) ?? []).join() !== expected) {
      faults.push(entry.id);
    }
  }
  const known = new Set(entries.map((entry) => entry.id));
  for (const id of edges.keys()) if (!known.has(id)) faults.push(id);
  return faults;
}
