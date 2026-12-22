// Where things sit in the office pictures (desktop/assets/office/room.png and building.png), in picture pixels.
// The pictures are drawn at twice the scene grid, so every value here is even.

export interface PictureRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const DESK_X = [10, 68, 126, 184] as const;
const DESK_ROW_Y = [124, 162] as const;

/** Eight desks: the front row first, then the back row. The press target holds the name tag, so its ring never crosses the name. */
export const ROOM_DESKS: readonly { readonly hit: PictureRect; readonly worker: { readonly x: number; readonly y: number } }[] =
  DESK_ROW_Y.flatMap(y => DESK_X.map(x => ({
    hit: { x: x * 2 - 4, y: y * 2 - 34, width: 96, height: 70 },
    worker: { x: (x + 22) * 2 - 13, y: y * 2 - 30 },
  })));

export const ROOM_ORCHESTRATOR = { hit: { x: 222, y: 110, width: 132, height: 66 }, worker: { x: 275, y: 114 } } as const;
export const ROOM_GATEKEEPER = { hit: { x: 144, y: 56, width: 40, height: 48 }, worker: { x: 150, y: 62 }, drop: 10 } as const;

export const ROOM_THINGS: Readonly<Record<"mailbox" | "phone" | "bench" | "batch" | "door", PictureRect>> = {
  mailbox: { x: 370, y: 138, width: 76, height: 52 },
  phone: { x: 288, y: 140, width: 28, height: 18 },
  bench: { x: 478, y: 182, width: 84, height: 50 },
  batch: { x: 494, y: 266, width: 70, height: 52 },
  door: { x: 510, y: 6, width: 58, height: 84 },
};

/** Where the small signs of a room go. The desk ones count from the desk's own corner. */
export const ROOM_SIGNS = {
  doorLamp: { x: 526, y: 2 },
  boss: { x: 524, y: 72 },
  ring: { x: 281, y: 145 },
  unread: { x: 426, y: 128 },
} as const;
export const DESK_SIGNS = {
  lamp: { x: 4, y: -18 },
  alert: { x: 78, y: -8 },
  question: { x: 66, y: -32 },
  bug: { x: 0, y: -42 },
} as const;
/** Only the desks of the front row have a monitor in the picture. */
export const ROOM_DESK_CORNERS = DESK_ROW_Y.flatMap((y, row) => DESK_X.map(x => ({ x: x * 2, y: y * 2, monitor: row === 0 })));

/** The building picture has six floors. A floor is one room, or two with a wall between them. */
const FLOOR_Y = [74, 138, 202, 266, 330, 394] as const;
export const BUILDING_FLOORS = FLOOR_Y.length;
export const BUILDING_ROOMS_PER_FLOOR = 2;
export const BUILDING_FLOOR = { x: 102, width: 372, height: 56 } as const;
const WALL_X = 344;
const WALL_WIDTH = 6;

export interface FloorPlan {
  readonly floor: PictureRect;
  readonly rooms: readonly PictureRect[];
  /** Null for one full-width room. */
  readonly wall: { readonly x: number; readonly y: number } | null;
}

/** The rooms of one floor, 0 is the top floor. */
export function floorPlan(index: number, rooms: number): FloorPlan {
  const floor = { ...BUILDING_FLOOR, y: FLOOR_Y[index]! };
  if (rooms < BUILDING_ROOMS_PER_FLOOR) return { floor, rooms: [floor], wall: null };
  const right = WALL_X + WALL_WIDTH;
  return {
    floor,
    rooms: [
      { ...floor, width: WALL_X - floor.x },
      { ...floor, x: right, width: floor.x + floor.width - right },
    ],
    wall: { x: WALL_X, y: floor.y - 2 },
  };
}

/** The sleeping carrot of a floor with nothing running, from the floor's corner. */
export const BUILDING_CARROT = { x: 160, y: 0 } as const;
/** The lamp of a floor whose wait has no known room: outside on the brick, from the floor's corner. */
export const BUILDING_FLOOR_LAMP = { x: 373, y: 20 } as const;
/** The sign over a building desk, from the desk tile's corner. */
export const BUILDING_DESK_SIGN = { x: 27, y: 9 } as const;
/** The next check, under the clock of the lobby. The width holds a check on another day, because a cut time is wrong. */
export const BUILDING_NEXT_CHECK = { x: 144, y: 486, width: 140 } as const;

const DESK_TILE = 40;
const DESKS = 8;

/** The desks of one building room, left to right: where each desk tile is drawn. */
export function buildingDesks(room: PictureRect): readonly { readonly x: number; readonly y: number }[] {
  return Array.from({ length: DESKS }, (_, slot) => BUILDING_FLOOR.x + slot * DESK_TILE)
    .filter(x => x + 12 >= room.x && x + DESK_TILE <= room.x + room.width)
    .map(x => ({ x, y: room.y }));
}

/** The width of a text in the small badge type, over-estimated a little: a CJK glyph is a full em. */
const BADGE_EM = 12;
const glyphWidth = (glyph: string) => (glyph.codePointAt(0)! >= 0x2e80 ? BADGE_EM : BADGE_EM * 0.58);
/** The padding and border of a badge, both sides. */
const BADGE_CHROME = 18;

const textWidth = (text: string) => [...text].reduce((sum, glyph) => sum + glyphWidth(glyph), 0);

/** Cuts a badge text so that the badge stays inside `width` pixels of the picture. */
export function fitBadge(text: string, width: number): string {
  const space = width - BADGE_CHROME;
  if (textWidth(text) <= space) return text;
  let used = BADGE_EM;
  let cut = "";
  for (const glyph of text) {
    used += glyphWidth(glyph);
    if (used > space) break;
    cut += glyph;
  }
  return `${cut.trimEnd()}…`;
}
