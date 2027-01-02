import cat from "../../assets/factory/live/cat.png";
import claude from "../../assets/factory/live/claude.png";
import codex from "../../assets/factory/live/codex.png";
import dsh from "../../assets/factory/live/dsh.png";
import grok from "../../assets/factory/live/grok.png";
import part from "../../assets/factory/live/part.png";
import pi from "../../assets/factory/live/pi.png";

/**
 * The cast in motion. Each sheet has one row for each action and one cell for each frame, and the table gives how many
 * milliseconds each frame stays. `part` is the work itself, for a card whose worker no record names. The still pictures
 * are in factory-art.ts.
 */
export const LIVE_CELL = { width: 68, height: 52, columns: 16 } as const;
export const LIVE_ACTIONS = ["working", "testing", "reviewing", "stuck", "idle", "happy"] as const;
export type LiveAction = (typeof LIVE_ACTIONS)[number];

export const LIVE_ART = {
  claude: { sheet: claude, frames: {
    working: [150, 110, 70, 110, 45, 80, 70, 70, 80],
    testing: [90, 90, 90, 90, 90, 90, 120, 260, 120, 260, 100],
    reviewing: [150, 110, 110, 110, 90, 150, 110, 110, 90, 420, 110, 90],
    stuck: [240, 110, 90, 90, 110, 80, 80, 80, 80, 110, 200, 200],
    idle: [700, 220, 420, 220, 110, 600, 220, 620, 110, 620, 110],
    happy: [140, 70, 60, 80, 120, 80, 60, 80, 70, 60, 90, 60, 80, 260, 400],
  } },
  codex: { sheet: codex, frames: {
    working: [150, 100, 70, 110, 50, 60, 90, 80, 90],
    testing: [90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90],
    reviewing: [130, 130, 130, 130, 130, 260, 130, 130],
    stuck: [170, 170, 70, 70, 170, 170, 70, 170, 170, 170],
    idle: [240, 240, 240, 240, 240, 240, 240, 240, 240, 240, 240, 240, 240, 240, 240, 240],
    happy: [120, 60, 80, 120, 80, 60, 80, 70, 100, 100, 100, 100, 260],
  } },
  pi: { sheet: pi, frames: {
    working: [140, 110, 70, 110, 50, 90, 80, 90, 110],
    testing: [90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90],
    reviewing: [170, 170, 170, 170, 170, 170, 170, 170, 110, 110, 110, 110],
    stuck: [220, 90, 90, 110, 110, 80, 80, 80, 80, 300],
    idle: [700, 110, 600, 400, 500, 420, 420, 420, 420, 90],
    happy: [130, 60, 80, 120, 80, 70, 80, 60, 110, 70, 90, 300],
  } },
  cat: { sheet: cat, frames: {
    working: [70, 70, 70, 70, 70, 70, 70, 110, 60, 110, 50, 90, 90],
    testing: [260, 90, 70, 90, 80, 80, 240, 70, 80, 80, 80, 110],
    reviewing: [200, 100, 100, 200, 100, 90, 70, 70, 70, 110, 420, 110],
    stuck: [200, 90, 60, 90, 110, 90, 60, 90, 110, 320],
    idle: [500, 300, 110, 500, 300, 500, 400, 500, 400, 120, 400, 300],
    happy: [110, 60, 110, 60, 90, 130, 80, 130, 80, 130, 80, 130, 80],
  } },
  dsh: { sheet: dsh, frames: {
    working: [90, 70, 90, 70, 110, 60, 90, 80, 80],
    testing: [160, 90, 90, 150, 120, 120, 120, 120, 120, 90, 90, 120],
    reviewing: [200, 130, 200, 130, 200, 130, 110, 200, 130, 200, 130, 380],
    stuck: [110, 110, 110, 110, 110, 110, 110, 110, 110, 110],
    idle: [600, 300, 110, 400, 300, 300, 300, 300, 300, 110, 500, 110, 400],
    happy: [120, 60, 80, 120, 80, 60, 80, 90, 100, 100, 100, 100, 240],
  } },
  grok: { sheet: grok, frames: {
    working: [200, 110, 110, 50, 50, 60, 110, 90, 70, 80],
    testing: [90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90],
    reviewing: [170, 130, 130, 420, 110, 130, 200, 130, 130, 130],
    stuck: [200, 110, 70, 70, 70, 70, 90, 160, 260],
    idle: [330, 330, 330, 330, 330, 110, 330, 110, 330, 330, 330, 330],
    happy: [120, 60, 50, 50, 50, 50, 50, 50, 50, 50, 60, 80, 90, 320],
  } },
  part: { sheet: part, frames: {
    working: [4000],
    testing: [4000],
    reviewing: [4000],
    stuck: [260, 100, 90, 90, 130, 260],
    idle: [4000],
    happy: [120, 60, 80, 120, 80, 60, 90, 90, 90, 300],
  } },
} as const satisfies Record<string, { sheet: typeof claude; frames: Record<LiveAction, readonly number[]> }>;

export type LiveArtName = keyof typeof LIVE_ART;
