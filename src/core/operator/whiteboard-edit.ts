// Changes the text of a whiteboard in the format of docs/reference-configs/whiteboard.md. The writer changes the words;
// this module gives the changed sections their versions, draws the graphs from the text and words the change report, so
// none of these can differ from the change itself.
import { isPrivateBoardText } from '../security/public-board-text';
import { GOAL, readBoardText, type BoardEntry, type BoardNote, type DirectionBoard } from './whiteboard';

/** One exact replacement. `old_text` occurs once in the board. */
export interface BoardEdit {
  readonly old_text: string;
  readonly new_text: string;
}

/** Why a change cannot go on the board. `message` tells the writer what to correct. */
export class BoardEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BoardEditError';
  }
}

/** GitHub's limit of an issue body, in characters. */
const BODY_MAX_CHARS = 65_536;
/** Stands for the address of a report that is not posted yet. It is as long as an address can get. */
export const REPORT_TO_COME = '9'.repeat(20);
export const GOAL_MAX_CHARS = 600;
export const GOAL_MAX_LINES = 8;

export function applyBoardEdits(text: string, edits: readonly BoardEdit[]): string {
  if (edits.length === 0) throw new BoardEditError('The change has no edit.');
  return edits.reduce((now, { old_text: old, new_text: next }, index) => {
    const at = old === '' ? -1 : now.indexOf(old);
    if (at < 0) throw new BoardEditError(`Edit ${index + 1}: old_text is not in the board.`);
    if (now.indexOf(old, at + 1) >= 0) throw new BoardEditError(`Edit ${index + 1}: old_text is in the board more than once. Take more of the text around it.`);
    return now.slice(0, at) + next + now.slice(at + old.length);
  }, text);
}

const GOAL_START = /^\*\*Goal\*\* /u;

/** The goal as the board holds it: no blank lines and no spaces at the ends. */
export const goalText = (goal: string) => goal.replace(/\r\n?/gu, '\n').split('\n').map((line) => line.trim()).filter((line) => line !== '').join('\n');

/** Puts another goal on the board and links it to the report of this change. */
export function replaceGoal(text: string, goal: string, source: string): string {
  const lines = goalText(goal).split('\n').filter((line) => line !== '');
  if (lines.length === 0) throw new BoardEditError('The goal is empty.');
  if (lines.length > GOAL_MAX_LINES || [...lines.join('\n')].length > GOAL_MAX_CHARS) {
    throw new BoardEditError(`The goal is longer than ${GOAL_MAX_LINES} lines or ${GOAL_MAX_CHARS} characters.`);
  }
  const all = text.split('\n');
  const start = all.findIndex((line) => GOAL_START.test(line));
  if (start < 0) throw new BoardEditError('The board has no goal line.');
  let end = start + 1;
  while (end < all.length && all[end]!.trim() !== '' && !/^(?:\*\*(?:Order|Now)\*\* |## )/u.test(all[end]!)) end += 1;
  const next = [...all.slice(0, start), `**Goal** ${lines[0]} [Source](${source})`, ...lines.slice(1), ...all.slice(end)].join('\n');
  // A line that the board format reads as something else, such as a heading, does not come back as the goal.
  let read: string | null = null;
  try {
    read = readBoardText(next).goal.sentence;
  } catch { /* the check below names the fault */ }
  if (read !== lines.join('\n')) throw new BoardEditError('The board cannot hold this goal. Use plain sentences without headings or code blocks.');
  return next;
}

const NOTE_TEXT_MAX_CHARS = 280;
const NOTE_WHEN_MAX_CHARS = 160;

const noteText = ({ id, on, text, when }: BoardNote) => `- **${id}**${on === null ? '' : ` ${on}`}: ${text}${when === null ? '' : ` When: ${when}`}`;

/** Pins a note beside the chart. Its id is new: the version of the section grows with each change, so no id comes back. */
export function pinNote(text: string, note: Omit<BoardNote, 'id'>): string {
  const board = readable(text);
  if ([...note.text].length > NOTE_TEXT_MAX_CHARS || [...(note.when ?? '')].length > NOTE_WHEN_MAX_CHARS) {
    throw new BoardEditError(`The text of a note has at most ${NOTE_TEXT_MAX_CHARS} characters, and its condition ${NOTE_WHEN_MAX_CHARS}.`);
  }
  if (note.on !== null && note.on !== GOAL && !board.entries.some((entry) => entry.id === note.on)) throw new BoardEditError(`${note.on} is not on the board.`);
  const version = sectionsOf(text).find((section) => section.name === 'Notes')?.version ?? 0;
  const used = [...text.matchAll(/\bN(\d{1,6})\b/gu)].map((match) => Number(match[1]));
  const pinned: BoardNote = { ...note, id: `N${Math.max(version, ...used) + 1}` };
  const lines = text.trimEnd().split('\n');
  const head = lines.findIndex((line) => /^## Notes v\d+\s*$/u.test(line));
  const next = (from: number) => {
    const at = lines.findIndex((line, index) => index >= from && /^## /u.test(line));
    return at < 0 ? lines.length : at;
  };
  if (head >= 0) {
    let end = next(head + 1);
    while (lines[end - 1]!.trim() === '') end -= 1;
    lines.splice(end, 0, ...(end === head + 1 ? [''] : []), noteText(pinned));
  } else {
    const earlier = lines.findIndex((line) => /^## Earlier options/u.test(line));
    const at = earlier < 0 ? lines.length : earlier;
    lines.splice(at, 0, ...(earlier < 0 ? [''] : []), '## Notes v1', '', noteText(pinned), '');
  }
  const out = `${lines.join('\n').trimEnd()}\n`;
  const read = readable(out).notes.find((each) => each.id === pinned.id);
  // A text that the format reads as something else does not come back as the note.
  if (read === undefined || noteText(read) !== noteText(pinned) || read.text !== pinned.text) throw new BoardEditError('The board cannot hold this note. Use one plain line.');
  return out;
}

function readable(text: string): DirectionBoard {
  try {
    return readBoardText(text);
  } catch (error) {
    throw new BoardEditError(`The board has a fault: ${error instanceof Error ? error.message : String(error)}.`);
  }
}

interface Section {
  /** Null for the text before the first section. */
  readonly name: string | null;
  readonly version: number | null;
  readonly lines: readonly string[];
}

const HEAD = /^## (.+?)(?: v([1-9]\d*))?\s*$/u;

function sectionsOf(text: string): Section[] {
  const sections: { name: string | null; version: number | null; lines: string[] }[] = [{ name: null, version: null, lines: [] }];
  let fenced = false;
  for (const line of text.split('\n')) {
    if (/^```/u.test(line)) fenced = !fenced;
    const head = fenced ? null : HEAD.exec(line);
    if (head) sections.push({ name: head[1]!, version: head[2] ? Number(head[2]) : null, lines: [] });
    else sections.at(-1)!.lines.push(line);
  }
  return sections;
}

/** The lines of a section without its graph. */
function wordsOf(lines: readonly string[]): string[] {
  const words: string[] = [];
  let graph = false;
  for (const line of lines) {
    if (graph) graph = !/^```\s*$/u.test(line);
    else if (/^```mermaid\s*$/u.test(line)) graph = true;
    else words.push(line);
  }
  return words;
}

const hasEntries = (name: string | null) => name === 'Overall' || (name?.startsWith('Expansion: ') ?? false);
const ENTRY_ID = /^- (?:\*\*)?([A-Za-z][A-Za-z0-9-]*)(?:\*\*)? \[/u;

function graphOf(section: Section, board: DirectionBoard): string[] {
  const own = wordsOf(section.lines).flatMap((line) => board.entries.filter((entry) => entry.id === ENTRY_ID.exec(line)?.[1]));
  const ids = new Set(own.map((entry) => entry.id));
  // Overall also shows the open entries that hang on nothing yet.
  const loose = section.name === 'Overall' ? board.entries.filter((entry) => entry.parent === null && !ids.has(entry.id)) : [];
  const roots = [...new Set(own.flatMap((entry) => (entry.standing !== 'open' && !ids.has(entry.parent!) ? [entry.parent!] : [])))];
  const title = (id: string) => board.entries.find((entry) => entry.id === id)!.title;
  return [
    '```mermaid',
    section.name === 'Overall' ? 'flowchart TD' : 'flowchart LR',
    ...roots.map((id) => `  ${id}(["${id === GOAL ? "Goal" : title(id)}"])`),
    ...[...own, ...loose].map((entry) => {
      const box = `${entry.id}["${entry.id} ${entry.title}"]`;
      return entry.standing === 'open' ? `  ${box}` : `  ${entry.parent} ${entry.standing === "decided" ? "-->" : "-.->"} ${box}`;
    }),
    '```',
  ];
}

/** The text without the parts that this module writes itself. */
const plain = (lines: readonly string[]) => wordsOf(lines).filter((line) => !/^PM: /u.test(line)).join('\n').replace(/\n{2,}/gu, '\n\n').trim();

export interface BoardStamp {
  /** The writer that the first line names. */
  readonly pm: string;
  readonly checked: Date;
  /** The address of the change report. */
  readonly report: string;
}

/** The whole new text of the board: the words of `draft`, with a new version on each section that differs from `before`. */
export function finishBoard(before: string, draft: string, stamp: BoardStamp): string {
  let board: DirectionBoard;
  try {
    board = readBoardText(draft);
  } catch (error) {
    throw new BoardEditError(`The changed board is not in the board format: ${error instanceof Error ? error.message : String(error)}.`);
  }
  const old = new Map(sectionsOf(before).map((section) => [section.name, section]));
  const out: string[] = [];
  for (const section of sectionsOf(draft)) {
    if (section.name === null) {
      const head = `PM: ${stamp.pm} · Checked: ${stamp.checked.toISOString().slice(0, 16)}Z · Last report: ${stamp.report}`;
      const at = section.lines.findIndex((line) => /^PM: /u.test(line));
      out.push(...(at < 0 ? [head, '', ...section.lines] : section.lines.map((line, index) => (index === at ? head : line))));
      continue;
    }
    const last = old.get(section.name);
    if (section.version === null) {
      out.push(`## ${section.name}`, ...section.lines);
      continue;
    }
    const version = last === undefined ? 1 : (last.version ?? 0) + (plain(last.lines) === plain(section.lines) ? 0 : 1);
    out.push(`## ${section.name} v${version}`);
    if (hasEntries(section.name)) {
      const words = wordsOf(section.lines);
      while (words.at(-1)?.trim() === '') words.pop();
      out.push(...words, '', ...graphOf(section, board), '');
    } else out.push(...section.lines);
  }
  const text = `${out.join("\n").trimEnd()}\n`;
  if ([...text].length > BODY_MAX_CHARS) throw new BoardEditError('The board is longer than an issue can hold.');
  const faults = readBoardText(text).graphFaults;
  if (faults.length > 0) throw new BoardEditError(`The graph cannot show ${faults.join(", ")}. A title holds no double quote.`);
  return text;
}

const standing = ({ standing: own, decidedBy }: BoardEntry) =>
  own === 'decided' ? `Decided · ${decidedBy === "owner" ? "Owner" : "PM"}` : own === 'assumed' ? 'Assumed' : 'Open';

function entryText(entry: BoardEntry): string {
  const { lands, meets } = entry.places ?? { lands: null, meets: [] };
  const places = [...(lands === null ? [] : [`lands in ${lands}`]), ...(meets.length === 0 ? [] : [`meets ${meets.join(", ")}`])];
  return `[${standing(entry)}]${entry.parent === null ? "" : ` ${entry.parent}`} · [${entry.title}](${entry.source}): ${entry.sentence}${places.length === 0 ? "" : ` (${places.join('; ')})`}`;
}

export interface ChangedEntry {
  readonly id: string;
  readonly title: string;
  /** What it said before; null for a new entry. */
  readonly before: string | null;
}

/** What a reader finds changed: the goal, and each entry and note that is new, different or gone. */
export function changedEntries(before: string, after: string): ChangedEntry[] {
  const now = readBoardText(after);
  let old: DirectionBoard | null = null;
  try {
    old = readBoardText(before);
  } catch { /* every entry of a repaired board is new */ }
  const last = new Map(old?.entries.map((entry) => [entry.id, entry]));
  const notes = new Map(old?.notes.map((note) => [note.id, noteText(note)]));
  const noteWords = (note: BoardNote | undefined) => (note === undefined ? null : `${note.text}${note.when === null ? '' : ` When: ${note.when}`}`);
  const words = (entry: BoardEntry | undefined) => (entry === undefined ? null : `[${standing(entry)}] ${entry.title}: ${entry.sentence}`);
  const left = new Set(now.entries.map((entry) => entry.id));
  return [
    ...(old?.goal.sentence === now.goal.sentence ? [] : [{ id: GOAL, title: now.goal.sentence.split('\n')[0]!, before: old?.goal.sentence ?? null }]),
    ...[
      ...now.entries.filter((entry) => { const own = last.get(entry.id); return own === undefined || entryText(own) !== entryText(entry); }),
      ...(old?.entries.filter((entry) => !left.has(entry.id)) ?? []),
    ].map(({ id, title }) => ({ id, title, before: words(last.get(id)) })),
    ...[...now.notes.filter((note) => notes.get(note.id) !== noteText(note)), ...(old?.notes.filter((note) => !now.notes.some(({ id }) => id === note.id)) ?? [])]
      .map((note) => ({ id: note.id, title: note.text, before: noteWords(old?.notes.find(({ id }) => id === note.id)) })),
  ];
}

const WITHHELD = '[withheld]';

export interface BoardReason {
  readonly why: string;
  readonly decided_by: 'owner' | 'pm';
  readonly affects: string;
}

/** The lines that a writer can change: no first line, no version, no drawn graph and no blank line. */
const ownLines = (text: string): string[] => sectionsOf(text)
  .flatMap(({ name, lines }) => (name === null ? lines.filter((line) => !/^PM: /u.test(line)) : [`## ${name}`, ...(hasEntries(name) ? wordsOf(lines) : lines)]))
  .filter((line) => line.trim() !== '');

/** The exact lines that differ, in order, each group below the line before it. Read backwards, it gives the old text. */
export function lineDifferences(before: string, after: string): string[] {
  const [from, to] = [ownLines(before), ownLines(after)];
  // common[a][b] is the longest common part of from[a..] and to[b..].
  const common = Array.from({ length: from.length + 1 }, () => new Uint32Array(to.length + 1));
  for (let a = from.length - 1; a >= 0; a -= 1) {
    for (let b = to.length - 1; b >= 0; b -= 1) common[a]![b] = from[a] === to[b] ? common[a + 1]![b + 1]! + 1 : Math.max(common[a + 1]![b]!, common[a]![b + 1]!);
  }
  const out: string[] = [];
  let same: string | null = null;
  for (let a = 0, b = 0; a < from.length || b < to.length;) {
    if (a < from.length && from[a] === to[b]) {
      same = ` ${from[a]}`;
      a += 1;
      b += 1;
      continue;
    }
    if (same !== null) out.push(same);
    same = null;
    if (b >= to.length || (a < from.length && common[a + 1]![b]! >= common[a]![b + 1]!)) out.push(`-${from[a++]}`);
    else out.push(`+${to[b++]}`);
  }
  return out;
}

/** What differs between two boards in the words of the format. Null when one text has a fault, so it has no entries. */
function entryDifferences(before: string, after: string, quote: (text: string) => string = JSON.stringify): readonly string[] | null {
  const lines: string[] = [];
  const changed = (name: string, from: string, to: string) => {
    if (from !== to) lines.push(`Changed: ${name} from ${quote(from)} to ${quote(to)}`);
  };
  let old: DirectionBoard;
  let now: DirectionBoard;
  try {
    old = readBoardText(before);
    now = readBoardText(after);
  } catch {
    return null;
  }
  changed('goal', old.goal.sentence, now.goal.sentence);
  changed('order', old.order ?? '', now.order ?? '');
  changed('now', old.now.join(', '), now.now.join(', '));
  const left = new Map(old.entries.map((entry) => [entry.id, entryText(entry)]));
  for (const entry of now.entries) {
    const text = entryText(entry);
    const last = left.get(entry.id);
    left.delete(entry.id);
    if (last === undefined) lines.push(`Added: ${entry.id} ${quote(text)}`);
    else changed(entry.id, last, text);
  }
  for (const [id, text] of left) lines.push(`Removed: ${id} ${quote(text)}`);
  const notes = new Map(old.notes.map((note) => [note.id, noteText(note)]));
  for (const note of now.notes) {
    const last = notes.get(note.id);
    notes.delete(note.id);
    if (last === undefined) lines.push(`Pinned: ${quote(noteText(note))}`);
    else changed(`the note ${note.id}`, last, noteText(note));
  }
  for (const text of notes.values()) lines.push(`Removed: the note ${quote(text)}`);
  changed('the text of Open & Disputed', old.open, now.open);
  changed('the text of Earlier options', old.earlier, now.earlier);
  return lines;
}

/** Each difference of two boards. Empty when they say the same. */
export function boardDifferences(before: string, after: string): readonly string[] {
  const entries = entryDifferences(before, after) ?? [];
  const lines = lineDifferences(before, after);
  return entries.length > 0 || lines.length === 0 ? entries : ['Changed lines:', ...lines];
}

/**
 * The change report, or null when the two texts say the same. It names each change in the words of the format, and then
 * holds the exact lines, because it is the way back: a source, an unknown section or a broken line is in no entry.
 * When the old board holds a text that cannot be public, the report names the entries and withholds the old text.
 */
export function boardReport(before: string, after: string, reason: BoardReason): string | null {
  const differences = lineDifferences(before, after);
  if (differences.length === 0) return null;
  // A part of a private text can look like nothing alone, so then the report repeats no old line. The writer checks the new ones.
  const old = isPrivateBoardText(before) ? new Set(ownLines(before)) : null;
  const exact = old === null ? differences : differences.map((line) => (line[0] !== '+' || old.has(line.slice(1)) ? `${line[0]}${WITHHELD}` : line));
  const lines = entryDifferences(before, after, old === null ? JSON.stringify : () => WITHHELD) ?? [];
  // Longer than each fence in the lines, so none of them ends this block.
  const fence = '`'.repeat(Math.max(3, ...exact.flatMap((line) => line.match(/`{3,}/gu) ?? []).map((run) => run.length)) + 1);
  const versions = new Map(sectionsOf(before).map((section) => [section.name, section.version]));
  const raised = sectionsOf(after).filter(({ name, version }) => version !== null && versions.get(name) !== version).map(({ name, version }) => `${name} v${version}`);
  return [
    `**Whiteboard change** · ${raised.length === 0 ? "goal and order" : raised.join(", ")}`,
    ...lines,
    `Why: ${reason.why}`,
    `Decided by: ${reason.decided_by === "owner" ? "owner" : "PM"}`,
    `Affects: ${reason.affects}`,
    '', '<details><summary>Exact lines</summary>', '', `${fence}diff`, ...exact, fence, '', '</details>',
  ].join('\n').replace(new RegExp(`https://github\\.com/[^\\s)]+#issuecomment-${REPORT_TO_COME}`, 'gu'), 'this report');
}
