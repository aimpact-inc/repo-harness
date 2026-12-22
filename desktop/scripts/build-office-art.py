#!/usr/bin/env python3
"""Packs the office pixel art (desktop/assets/office/*.png) into app/theme/office-art.ts.

Each picture becomes a list of solid rectangles over one shared palette, so a native Canvas draws it with
fillRect at integer scale and never smooths it. Run after you change a PNG:

    python3 desktop/scripts/build-office-art.py
"""
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "assets" / "office"
TARGET = ROOT / "app" / "theme" / "office-art.ts"
NAMES = ["room", "building", "claude", "claude-headset", "codex", "pi", "cat", "cat-standing",
         "boss", "bug", "sign", "ring", "lamp-on", "alert-dot", "door-lamp", "room-lamp"]
# Pictures cut from building.png, so the app can light floors and seat workers from live data.
DERIVED = ["wall", "floor-lit", "floor-dark", "asleep", "desk-claude", "desk-codex", "desk-pi", "desk-cat"]
FLOOR_X, FLOOR_W, FLOOR_H = 102, 372, 56
FLOOR_Y = [74, 138, 202, 266, 330, 394]
SLOT_W = 40
# The wall between the two rooms that building.png draws on its top floor. The app puts it on each floor with two rooms.
WALL_X, WALL_Y, WALL_W, WALL_H = 344, 72, 6, 60
# The sleeping carrot of a drawn dark floor, inside the floor, and the width of one wall panel.
CARROT_X, CARROT_W, PANEL_W = 160, 48, 24
# Which drawn floor and desk slot holds each worker in building.png.
DESK_SOURCE = {"desk-codex": (0, 0), "desk-claude": (0, 1), "desk-pi": (0, 3), "desk-cat": (3, 0)}
DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz"


def b36(value: int) -> str:
    if not 0 <= value < 36 * 36:
        raise ValueError(f"value out of range: {value}")
    return DIGITS[value // 36] + DIGITS[value % 36]


def rects(image: Image.Image, palette: dict) -> list:
    """Horizontal runs merged down while the run below is identical."""
    width, height = image.size
    px = image.load()
    out, open_runs = [], {}
    for y in range(height):
        current, x = {}, 0
        while x < width:
            color, start = px[x, y], x
            while x < width and px[x, y] == color:
                x += 1
            if color[3] == 0:
                continue
            if color[3] != 255:
                raise ValueError(f"partial alpha at {start},{y}")
            key = (start, x - start, color[:3])
            if key in open_runs:
                current[key] = open_runs[key]
            else:
                current[key] = [start, y, x - start, 1, color[:3]]
                out.append(current[key])
        for key, run in current.items():
            run[3] = y - run[1] + 1
        open_runs = current
    for run in out:
        run[4] = palette.setdefault(run[4], len(palette))
    return out


def floor(image: Image.Image, index: int) -> Image.Image:
    y = FLOOR_Y[index]
    return image.crop((FLOOR_X, y, FLOOR_X + FLOOR_W, y + FLOOR_H))


def part_wall(building: Image.Image) -> Image.Image:
    """Cuts the wall out of the top floor of `building`, which then has one full-width room, as the floor below."""
    wall = building.crop((WALL_X, WALL_Y, WALL_X + WALL_W, WALL_Y + WALL_H))
    below = WALL_Y + FLOOR_Y[1] - FLOOR_Y[0]
    building.paste(building.crop((WALL_X, below, WALL_X + WALL_W, below + WALL_H)), (WALL_X, WALL_Y))
    return wall


def part_carrot(dark: Image.Image) -> Image.Image:
    """Cuts the sleeping carrot out of a dark floor: the wall panels to its left are the same without it."""
    clean = dark.crop((CARROT_X - 2 * PANEL_W, 0, CARROT_X - 2 * PANEL_W + CARROT_W, FLOOR_H))
    carrot = dark.crop((CARROT_X, 0, CARROT_X + CARROT_W, FLOOR_H))
    cp, bare = carrot.load(), clean.load()
    for y in range(FLOOR_H):
        for x in range(CARROT_W):
            if cp[x, y] == bare[x, y]:
                cp[x, y] = (0, 0, 0, 0)
    dark.paste(clean, (CARROT_X, 0))
    return carrot


def derived(building: Image.Image) -> dict:
    """The wall between two rooms, an empty lit floor, a dark floor, the sleeping carrot, and each worker at a desk with everything but the worker transparent."""
    lit = floor(building, 2)
    # Slot 0 of every drawn floor has a worker. Rebuild it from slot 1: desk pixels from slot 1, wall pixels
    # from slot 0's own top row, because the wall stripes depend on x only.
    px = lit.load()
    for y in range(FLOOR_H):
        for x in range(SLOT_W):
            source = px[x + SLOT_W, y]
            wall = px[x + SLOT_W, 0]
            px[x, y] = px[x, 0] if source == wall and y < 44 else source
    dark = floor(building, 4)
    out = {"wall": part_wall(building), "floor-lit": lit, "floor-dark": dark, "asleep": part_carrot(dark)}
    empty = lit.load()
    # Wall stripes, lamp glow and steam differ between floors too; only the worker and its screen are kept.
    backdrop = {empty[x, y] for x in range(FLOOR_W) for y in range(14)}
    for name, (index, slot) in DESK_SOURCE.items():
        drawn = floor(building, index).load()
        tile = Image.new("RGBA", (SLOT_W, FLOOR_H), (0, 0, 0, 0))
        tp = tile.load()
        for y in range(FLOOR_H):
            for x in range(SLOT_W):
                at = slot * SLOT_W + x
                # Steam floats above the screen (x >= 32, y < 24); a worker also covers the closed laptop.
                inside = y >= 16 and x >= 12 and not (x >= 32 and y < 24)
                if inside and drawn[at, y] != empty[at, y] and (drawn[at, y] not in backdrop or empty[at, y] not in backdrop):
                    tp[x, y] = drawn[at, y]
        out[name] = tile
    return out


def main() -> None:
    palette: dict = {}
    pictures = []
    images = {name: Image.open(SOURCE / f"{name}.png").convert("RGBA") for name in NAMES}
    images.update(derived(images["building"]))
    for name in [*NAMES, *DERIVED]:
        image = images[name]
        packed = "".join(b36(x) + b36(y) + b36(w) + b36(h) + b36(c) for x, y, w, h, c in rects(image, palette))
        pictures.append((name, image.size, packed))
    colors = ", ".join(f'"#{r:02X}{g:02X}{b:02X}"' for (r, g, b), _ in sorted(palette.items(), key=lambda item: item[1]))
    lines = [
        "// Generated by desktop/scripts/build-office-art.py from desktop/assets/office/*.png. Do not edit.",
        "// Each picture is a run of 10-character rectangles: x, y, width, height and palette index, two base-36 digits each.",
        "",
        "export type OfficeArtName =",
        *[f'  | "{name}"' for name in [*NAMES, *DERIVED][:-1]],
        f'  | "{DERIVED[-1]}";',
        "",
        "export interface OfficeArtPicture {",
        "  readonly width: number;",
        "  readonly height: number;",
        "  readonly rects: string;",
        "}",
        "",
        f"export const OFFICE_ART_PALETTE: readonly string[] = [{colors}];",
        "",
        "export const OFFICE_ART: Readonly<Record<OfficeArtName, OfficeArtPicture>> = {",
    ]
    for name, (width, height), packed in pictures:
        lines.append(f'  "{name}": {{ width: {width}, height: {height}, rects: "{packed}" }},')
    lines += ["};", ""]
    TARGET.write_text("\n".join(lines))
    print(f"{TARGET.relative_to(ROOT)}: {len(palette)} colors, {sum(len(p) for *_, p in pictures) // 10} rectangles")


if __name__ == "__main__":
    main()
