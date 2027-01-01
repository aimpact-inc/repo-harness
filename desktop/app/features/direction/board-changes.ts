// What changed on a board since the reader last looked: the text they saw then against the text of now.
import { Storage } from "nsh";
import type { BoardEntry, DirectionBoard } from "@rh/core/operator/whiteboard";

/** An entry that is new (`before` is null), changed, or gone (`after` is null). */
export interface EntryChange {
  readonly id: string;
  readonly before: BoardEntry | null;
  readonly after: BoardEntry | null;
}

export interface BoardChanges {
  /** The earlier goal, order and work, when they say something else now. An earlier board without them gives "". */
  readonly goal: string | null;
  readonly order: string | null;
  readonly now: string | null;
  readonly entries: readonly EntryChange[];
}

/** The parts of an entry that a reader judges. A new link or a new place in the model does not move the direction. */
const meaning = ({ title, sentence, standing, decidedBy, parent }: BoardEntry) =>
  JSON.stringify([title, sentence, standing, decidedBy, parent]);

/** The changes in text order, with the changed owner decisions first, because only the owner can confirm those. */
export function boardChanges(before: DirectionBoard, after: DirectionBoard): BoardChanges {
  const old = new Map(before.entries.map((entry) => [entry.id, entry]));
  const now = new Set(after.entries.map((entry) => entry.id));
  const changes: EntryChange[] = [];
  for (const entry of after.entries) {
    const last = old.get(entry.id) ?? null;
    if (last === null || meaning(last) !== meaning(entry)) changes.push({ id: entry.id, before: last, after: entry });
  }
  for (const entry of before.entries) if (!now.has(entry.id)) changes.push({ id: entry.id, before: entry, after: null });
  const owners = (change: EntryChange) => change.before?.decidedBy === "owner";
  return {
    goal: before.goal.sentence === after.goal.sentence ? null : before.goal.sentence,
    order: before.order === after.order ? null : before.order ?? "",
    now: before.now.join() === after.now.join() ? null : before.now.join(", "),
    entries: [...changes.filter(owners), ...changes.filter((change) => !owners(change))],
  };
}

export const hasChanges = ({ goal, order, now, entries }: BoardChanges) => goal !== null || order !== null || now !== null || entries.length > 0;

const seenKey = (issueUrl: string) => `repo-harness:direction-seen:${issueUrl}`;

/** The board text that the reader last marked as seen on this computer, or null before the first look. */
export const readSeen = async (issueUrl: string): Promise<string | null> => (await Storage.getItem(seenKey(issueUrl))) ?? null;

export const writeSeen = (issueUrl: string, text: string): Promise<void> => Storage.setItem(seenKey(issueUrl), text);
