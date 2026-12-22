import { OFFICE_ART, OFFICE_ART_PALETTE, type OfficeArtName } from "../../theme/office-art";
import type { PictureRect } from "./office-layout";

/** One picture placed in a scene, in scene pixels. A clipped layer draws only inside `clip`. */
export interface PixelLayer {
  readonly name: OfficeArtName;
  readonly x: number;
  readonly y: number;
  readonly clip?: PictureRect;
}

export interface PaintedRect extends PictureRect {
  readonly color: string;
}

const decoded = new Map<OfficeArtName, Uint16Array>();

/** Unpacks a picture's rectangles once: x, y, width, height and palette index per rectangle. */
function rectsOf(name: OfficeArtName): Uint16Array {
  const hit = decoded.get(name);
  if (hit) return hit;
  const packed = OFFICE_ART[name].rects;
  const out = new Uint16Array(packed.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(packed.slice(i * 2, i * 2 + 2), 36);
  decoded.set(name, out);
  return out;
}

/**
 * The solid rectangles of a scene, in paint order, cut to the scene and to each layer's clip. `density` is the number of
 * device pixels per point: every edge falls on a device pixel, so neighbours meet without a seam at 125 % or 150 %.
 */
export function paintLayers(
  scene: { readonly width: number; readonly height: number },
  layers: readonly PixelLayer[],
  density: number,
): readonly PaintedRect[] {
  const snap = (value: number) => Math.round(value * density) / density;
  const out: PaintedRect[] = [];
  for (const layer of layers) {
    const rects = rectsOf(layer.name);
    const clip = layer.clip ?? { x: 0, y: 0, ...scene };
    for (let i = 0; i < rects.length; i += 5) {
      const left = snap(Math.max(layer.x + rects[i]!, clip.x, 0));
      const top = snap(Math.max(layer.y + rects[i + 1]!, clip.y, 0));
      const right = snap(Math.min(layer.x + rects[i]! + rects[i + 2]!, clip.x + clip.width, scene.width));
      const bottom = snap(Math.min(layer.y + rects[i + 1]! + rects[i + 3]!, clip.y + clip.height, scene.height));
      if (right <= left || bottom <= top) continue;
      out.push({ x: left, y: top, width: right - left, height: bottom - top, color: OFFICE_ART_PALETTE[rects[i + 4]!]! });
    }
  }
  return out;
}
