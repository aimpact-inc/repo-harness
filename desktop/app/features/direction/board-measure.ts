import type { BoardMeasure } from "./board-layout";
import { GOAL, type DirectionBoard } from "@rh/core/operator/whiteboard";

/** The width of `text` at 14 px in the UI font, estimated from above: a CJK glyph is 1 em. */
const textWidth = (text: string) => [...text].reduce((sum, glyph) => sum + (glyph.charCodeAt(0) >= 0x2e80 ? 14 : 7.5), 0);

const LINE = 20;
const SMALL_LINE = 16;
const PADDING_X = 12;
const PADDING_Y = 7;
/** The widths of the columns: the goal, the modules, and what hangs on them. */
const WIDTHS = [240, 168, 188] as const;
const TITLE_LINES = 2;

export const linesOf = (text: string, width: number) =>
  text.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(textWidth(line) / (width - 2 * PADDING_X))), 0);

/** Every box is as high as its text needs: a small line, then the title, or the whole goal. */
export function measureBoard(board: DirectionBoard): BoardMeasure {
  const titles = new Map(board.entries.map((entry) => [entry.id, entry.title]));
  return {
    box: (id, depth) => {
      const width = WIDTHS[Math.min(depth, WIDTHS.length - 1)]!;
      const lines = id === GOAL ? linesOf(board.goal.sentence, width) : Math.min(TITLE_LINES, linesOf(titles.get(id)!, width));
      return { width, height: 2 * PADDING_Y + SMALL_LINE + lines * LINE };
    },
  };
}
