// Merges two whiteboards that come from one older text. The unit is what a reader knows as one thing: the goal, the order,
// the work of now, one entry, one note, or the free words of a section. Two changes of different units both stay. A unit that
// both sides changed in different ways keeps the text of `theirs`, and the result names it, so no side is dropped in silence.
// The drawn graphs, the versions and the first line are no part of it: `finishBoard` writes them.

import { readBoardItem } from './whiteboard';

interface Unit {
  readonly key: string;
  /** Null before the first section. */
  readonly section: string | null;
  readonly text: string;
}
interface Section {
  readonly name: string | null;
  /** The heading as the text has it. */
  readonly head: string | null;
  readonly units: Unit[];
  readonly raw: readonly string[];
}

/** A unit that two sides changed differently. Null: that side took it off the board. */
export interface BoardClash {
  readonly key: string;
  /** The section that `mine` has it in, for a later choice. */
  readonly section: string | null;
  readonly mine: string | null;
}

export interface BoardMerge {
  readonly text: string;
  readonly clashes: readonly BoardClash[];
}

const HEAD = /^## (.+?)(?: v[1-9]\d*)?\s*$/u;
const ENTRY_ITEM = /^- (?:\*\*)?([A-Za-z][A-Za-z0-9-]*)(?:\*\*)? \[/u;
const NOTE_ITEM = /^- (?:\*\*)?([A-Za-z][A-Za-z0-9-]*)(?:\*\*)?(?: [A-Za-z][A-Za-z0-9-]*)?: /u;
const TOP = /^\*\*(Goal|Order|Now)\*\* /u;
const ITEM_KEY = 'item:';

const trimmed = (lines: readonly string[]): string => lines.join('\n').replace(/^\n+|\s+$/gu, '');

function sectionsOf(text: string): Section[] {
  const sections: { name: string | null; head: string | null; lines: string[] }[] = [{ name: null, head: null, lines: [] }];
  let fenced = false;
  for (const line of text.split('\n')) {
    if (/^```/u.test(line)) fenced = !fenced;
    const head = fenced ? null : HEAD.exec(line);
    if (head) sections.push({ name: head[1]!, head: line, lines: [] });
    else sections.at(-1)!.lines.push(line);
  }
  const used = new Map<string, number>();
  const unique = (key: string) => {
    const count = (used.get(key) ?? 0) + 1;
    used.set(key, count);
    return count === 1 ? key : `${key}~${count}`;
  };
  return sections.map(({ name, head, lines }) => ({ name, head, raw: lines, units: unitsOf(name, lines, unique) }));
}

const hasItems = (name: string) => name === 'Overall' || name === 'Open & Disputed' || name === 'Notes' || name.startsWith('Expansion: ');

function unitsOf(name: string | null, lines: readonly string[], unique: (key: string) => string): Unit[] {
  const units: { key: string; lines: string[] }[] = [];
  const free = `words:${name ?? ''}`;
  let open: { key: string; lines: string[] } | null = null;
  const words = (line: string) => {
    let own = units.find((unit) => unit.key === free);
    if (own === undefined) {
      if (line.trim() === '') return;
      units.push(own = { key: free, lines: [] });
    }
    own.lines.push(line);
  };
  let fence: 'graph' | 'words' | null = null;
  for (const line of lines) {
    if (fence !== null || /^```/u.test(line)) {
      const first = fence === null;
      fence ??= /^```mermaid\s*$/u.test(line) && name !== null && hasItems(name) && name !== 'Open & Disputed' ? 'graph' : 'words';
      if (fence === 'words') words(line);
      if (!first && /^```\s*$/u.test(line)) fence = null;
      open = null;
      continue;
    }
    const key = name === null ? TOP.exec(line)?.[1]?.toLowerCase() : hasItems(name) ? (name === 'Notes' ? NOTE_ITEM : ENTRY_ITEM).exec(line)?.[1] : undefined;
    if (key !== undefined) units.push(open = { key: unique(name === null ? key : `${ITEM_KEY}${key}`), lines: [line] });
    else if (name === null && /^PM: /u.test(line)) open = null;
    // The goal goes on up to a blank line, an entry on the indented lines under it.
    else if (open !== null && line.trim() !== '' && (name === null ? open.key === 'goal' : /^\s/u.test(line))) open.lines.push(line);
    // A blank line ends no entry.
    else if (open !== null && name !== null && line.trim() === '') continue;
    else {
      open = null;
      words(line);
    }
  }
  return units.map((unit) => ({ key: unit.key, section: name, text: trimmed(unit.lines) })).filter((unit) => unit.text !== '');
}

const same = (a: Unit | undefined, b: Unit | undefined) => a?.text === b?.text && a?.section === b?.section;
const unitsByKey = (sections: readonly Section[]) => new Map(sections.flatMap((section) => section.units).map((unit) => [unit.key, unit]));

/** Puts a unit after the nearest one that stands before it in `own` and is in `out`, or first. */
function insert<T>(out: T[], own: readonly T[], item: T, key: (item: T) => string | null): void {
  const at = own.findIndex((each) => key(each) === key(item));
  for (let before = at - 1; before >= 0; before -= 1) {
    const place = out.findIndex((each) => key(each) === key(own[before]!));
    if (place >= 0) {
      out.splice(place + 1, 0, item);
      return;
    }
  }
  out.unshift(item);
}

function render(sections: readonly Section[], theirs: readonly Section[]): string {
  const out: string[] = [];
  for (const section of sections) {
    const own = theirs.find((each) => each.name === section.name);
    if (section.head !== null) out.push(section.head);
    // A section that nobody changed here keeps its exact lines.
    if (own !== undefined && own.units.length === section.units.length && own.units.every((unit, index) => unit.key === section.units[index]!.key && unit.text === section.units[index]!.text)) {
      out.push(...own.raw);
      continue;
    }
    if (section.name === null) out.push(...(own?.raw.filter((line) => /^PM: /u.test(line)) ?? []));
    out.push('');
    section.units.forEach((unit, index) => {
      const next = section.units[index + 1];
      out.push(unit.text);
      if (next === undefined || section.name === null || !unit.key.startsWith(ITEM_KEY) || !next.key.startsWith(ITEM_KEY)) out.push('');
    });
  }
  return `${out.join('\n').replace(/\n{3,}/gu, '\n\n').trimEnd()}\n`;
}

export function mergeBoards(base: string, mine: string, theirs: string): BoardMerge {
  if (base === theirs) return { text: mine, clashes: [] };
  if (base === mine || mine === theirs) return { text: theirs, clashes: [] };
  const [b, m, t] = [sectionsOf(base), sectionsOf(mine), sectionsOf(theirs)];
  const [inBase, inMine, inTheirs] = [unitsByKey(b), unitsByKey(m), unitsByKey(t)];
  const clashes: BoardClash[] = [];
  /** What goes on the merged board, by key. */
  const taken = new Map<string, Unit>();
  for (const key of new Set([...inTheirs.keys(), ...inMine.keys(), ...inBase.keys()])) {
    const [old, own, other] = [inBase.get(key), inMine.get(key), inTheirs.get(key)];
    let unit = other;
    if (same(other, old)) unit = own;
    else if (!same(own, old) && !same(own, other)) clashes.push({ key, section: own?.section ?? old?.section ?? null, mine: own?.text ?? null });
    if (unit !== undefined) taken.set(key, unit);
  }
  const names = [...t];
  for (const section of m) if (!names.some((each) => each.name === section.name) && !b.some((each) => each.name === section.name)) insert(names, m, section, (each) => each.name);
  // A section that one side took off stays while the other side has something in it.
  for (const unit of taken.values()) {
    if (!names.some((each) => each.name === unit.section)) insert(names, m, m.find((each) => each.name === unit.section) ?? t.find((each) => each.name === unit.section)!, (each) => each.name);
  }
  const gone = (name: string | null) => name !== null && b.some((each) => each.name === name) && !m.some((each) => each.name === name);
  const sections = names.flatMap((section): Section[] => {
    const here = (unit: Unit) => taken.get(unit.key)?.section === section.name;
    const units = (t.find((each) => each.name === section.name)?.units ?? []).filter(here).map((unit) => taken.get(unit.key)!);
    const own = m.find((each) => each.name === section.name)?.units ?? [];
    for (const unit of own) {
      if (here(unit) && !units.some((each) => each.key === unit.key)) insert(units, own, taken.get(unit.key)!, (each) => each.key);
    }
    return units.length === 0 && gone(section.name) ? [] : [{ ...section, units }];
  });
  return { text: render(sections, t), clashes };
}

/** Puts one version of a unit on the board, or takes the unit off. */
export function placeUnit(text: string, { key, section, mine }: BoardClash): string {
  const sections = sectionsOf(text);
  const held = unitsByKey(sections).get(key)?.section === section;
  const next = sections.map((each) => ({
    ...each,
    units: each.units.flatMap((unit) => (unit.key !== key ? [unit] : mine === null || !held ? [] : [{ ...unit, text: mine }])),
  }));
  if (!held && mine !== null) {
    let home = next.find((each) => each.name === section);
    if (home === undefined) {
      home = { name: section, head: `## ${section} v1`, units: [], raw: [] };
      const earlier = next.findIndex((each) => each.name === 'Earlier options');
      next.splice(earlier < 0 ? next.length : earlier, 0, home);
    }
    home.units.push({ key, section, text: mine });
  }
  return render(next, sections);
}

/** What differs between two boards, each unit in the words of `after`. */
export function changedUnits(before: string, after: string): BoardClash[] {
  const [old, now] = [unitsByKey(sectionsOf(before)), unitsByKey(sectionsOf(after))];
  return [...new Set([...now.keys(), ...old.keys()])].filter((key) => !same(old.get(key), now.get(key)))
    .map((key) => ({ key, section: (now.get(key) ?? old.get(key))!.section, mine: now.get(key)?.text ?? null }));
}

/** The text that a board has now for a unit; null when it is not there. */
export const unitText = (text: string, key: string): string | null => unitsByKey(sectionsOf(text)).get(key)?.text ?? null;

/** One side of a unit in the words that the owner reads. */
export interface BoardUnitWords {
  readonly id: string | null;
  readonly title: string | null;
  readonly text: string;
  readonly standing: 'owner' | 'pm' | 'assumed' | 'open' | null;
  readonly parent: string | null;
}

export function unitWords(key: string, text: string): BoardUnitWords {
  const item = key.startsWith(ITEM_KEY) ? readBoardItem(text) : null;
  if (item !== null && 'entry' in item) {
    const { id, title, sentence, standing, decidedBy, parent } = item.entry;
    return { id, title, text: sentence, standing: decidedBy ?? (standing === 'open' ? 'open' : 'assumed'), parent };
  }
  if (item !== null) return { id: item.note.id, title: null, text: item.note.when === null ? item.note.text : `${item.note.text} (${item.note.when})`, standing: null, parent: item.note.on };
  const words = text.replace(/^\*\*(?:Goal|Order|Now)\*\* /u, '').replace(/ \[Source\]\(https:\/\/[^\s)]+\)$/gmu, '');
  return { id: null, title: null, text: words, standing: null, parent: null };
}
