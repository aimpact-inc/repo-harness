import { DEEP, shownAt, type BoardMeasure } from "./board-layout";
import { GOAL, type BoardEntry, type DirectionBoard } from "@rh/core/operator/whiteboard";

/** The width of `text` at 14 px in the UI font, estimated from above: a CJK glyph is 1 em. */
const textWidth = (text: string) => [...text].reduce((sum, glyph) => sum + (glyph.charCodeAt(0) >= 0x2e80 ? 14 : 7.5), 0);

const LINE = 20;
const SMALL_LINE = 16;
const PADDING_X = 12;
const PADDING_Y = 7;
/** The widths of the columns: the goal, what hangs on it, and the rest. */
const WIDTHS = [240, 184, 188] as const;
const SMALL_GOAL = 84;
/** The line of dots under a title. */
export const DOT_LINE = 26;
const TITLE_LINES = 2;

export const linesOf = (text: string, width: number) =>
  text.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(textWidth(line) / (width - 2 * PADDING_X))), 0);

/** The size of the dot that stands for an entry: it grows with the number of entries on it. */
export const dotSize = (below: number) => Math.min(22, 8 + 3 * below);
/** A settled entry on the goal shows only its title, unless the work is there. The others have a small line above it. */
export const hasHead = (entry: BoardEntry, depth: number, now: boolean) => depth !== 1 || now || entry.standing !== "decided";

/** Every box is as high as its text needs: a small line, the title, and the dots of what hangs on it. */
export function measureBoard(board: DirectionBoard, path: readonly string[]): BoardMeasure {
  const entries = new Map(board.entries.map((entry) => [entry.id, entry]));
  const now = shownAt(board, path, board.now);
  const parents = new Set(board.entries.map((entry) => entry.parent));
  return {
    box: (id, depth) => {
      if (id === GOAL && path.length >= DEEP) return { width: SMALL_GOAL, height: 2 * PADDING_Y + SMALL_LINE + LINE };
      const width = WIDTHS[Math.min(depth, WIDTHS.length - 1)]!;
      if (id === GOAL) return { width, height: 2 * PADDING_Y + SMALL_LINE + linesOf(board.goal.sentence, width) * LINE };
      const entry = entries.get(id)!;
      const lines = Math.min(TITLE_LINES, linesOf(entry.title, width));
      return { width, height: 2 * PADDING_Y + (hasHead(entry, depth, now.has(id)) ? SMALL_LINE : 0) + lines * LINE + (parents.has(id) ? DOT_LINE : 0) };
    },
  };
}
