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

/** Eight desks: the front row first, then the back row. */
export const ROOM_DESKS: readonly { readonly hit: PictureRect; readonly worker: { readonly x: number; readonly y: number } }[] =
  DESK_ROW_Y.flatMap(y => DESK_X.map(x => ({
    hit: { x: x * 2 - 4, y: y * 2 - 34, width: 96, height: 66 },
    worker: { x: (x + 22) * 2 - 13, y: y * 2 - 30 },
  })));

export const ROOM_ORCHESTRATOR = { hit: { x: 222, y: 110, width: 132, height: 66 }, worker: { x: 275, y: 114 } } as const;
export const ROOM_GATEKEEPER = { hit: { x: 144, y: 56, width: 40, height: 48 }, worker: { x: 150, y: 62 } } as const;

export const ROOM_THINGS: Readonly<Record<"mailbox" | "phone" | "bench" | "batch" | "door", PictureRect>> = {
  mailbox: { x: 370, y: 138, width: 76, height: 52 },
  phone: { x: 288, y: 140, width: 28, height: 18 },
  bench: { x: 478, y: 182, width: 84, height: 50 },
  batch: { x: 494, y: 266, width: 70, height: 52 },
  door: { x: 510, y: 6, width: 58, height: 84 },
};

/** Rooms of the building picture by floor (0 is the top floor) and room. */
export const BUILDING_ROOMS: Readonly<Record<string, PictureRect>> = {
  "0:0": { x: 102, y: 74, width: 242, height: 56 },
  "0:1": { x: 350, y: 74, width: 124, height: 56 },
  "1:0": { x: 102, y: 138, width: 372, height: 56 },
  "2:0": { x: 102, y: 202, width: 372, height: 56 },
  "3:0": { x: 102, y: 266, width: 372, height: 56 },
  "4:0": { x: 102, y: 330, width: 372, height: 56 },
  "5:0": { x: 102, y: 394, width: 372, height: 56 },
};

/** The most rooms one floor of the building picture holds. */
export const BUILDING_ROOMS_PER_FLOOR = Math.max(
  ...Object.values(Object.keys(BUILDING_ROOMS).reduce<Record<string, number>>((count, key) => {
    const floor = key.split(":")[0]!;
    count[floor] = (count[floor] ?? 0) + 1;
    return count;
  }, {})),
);

/** Each floor strip of the building picture starts here and is this wide; see build-office-art.py. */
export const BUILDING_FLOOR_X = 102;
export const BUILDING_DESK_WIDTH = 40;
const BUILDING_DESKS = 8;

/** The desks of one building room, left to right: where each desk tile is drawn. */
export function buildingDesks(rect: PictureRect): readonly { readonly x: number; readonly y: number }[] {
  return Array.from({ length: BUILDING_DESKS }, (_, slot) => BUILDING_FLOOR_X + slot * BUILDING_DESK_WIDTH)
    .filter(x => x + 12 >= rect.x && x + BUILDING_DESK_WIDTH <= rect.x + rect.width)
    .map(x => ({ x, y: rect.y }));
}
