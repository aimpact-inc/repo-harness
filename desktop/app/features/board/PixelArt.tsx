import { Canvas } from "nsh";
import { OFFICE_ART, OFFICE_ART_PALETTE, type OfficeArtName } from "../../theme/office-art";
import type { PictureRect } from "./office-layout";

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

export function pixelArtSize(name: OfficeArtName, scale = 1): { readonly width: number; readonly height: number } {
  return { width: OFFICE_ART[name].width * scale, height: OFFICE_ART[name].height * scale };
}

/**
 * Draws one office picture with solid rectangles at an integer scale, so no pixel is smoothed.
 * A flipped picture faces the other way.
 */
export function PixelArt(props: {
  readonly name: OfficeArtName;
  readonly scale?: number;
  readonly flip?: boolean;
  readonly testID?: string;
}) {
  const scale = () => Math.max(1, Math.round(props.scale ?? 1));
  const size = () => pixelArtSize(props.name, scale());
  return (
    <Canvas
      testID={props.testID}
      style={{ width: size().width, height: size().height }}
      draw={(cx, canvas) => {
        const picture = OFFICE_ART[props.name];
        const rects = rectsOf(props.name);
        const k = canvas.width / picture.width;
        cx.clearRect(0, 0, canvas.width, canvas.height);
        for (let i = 0; i < rects.length; i += 5) {
          const x = props.flip ? picture.width - rects[i]! - rects[i + 2]! : rects[i]!;
          cx.fillStyle = OFFICE_ART_PALETTE[rects[i + 4]!]!;
          cx.fillRect(x * k, rects[i + 1]! * k, rects[i + 2]! * k, rects[i + 3]! * k);
        }
      }}
    />
  );
}

/** One picture placed in a scene, in scene pixels. A clipped layer draws only inside `clip`. */
export interface PixelLayer {
  readonly name: OfficeArtName;
  readonly x: number;
  readonly y: number;
  readonly clip?: PictureRect;
}

/** Draws pictures over each other in one canvas, in order, at an integer scale. */
export function PixelScene(props: {
  readonly width: number;
  readonly height: number;
  readonly layers: readonly PixelLayer[];
  readonly testID?: string;
}) {
  return (
    <Canvas
      testID={props.testID}
      style={{ width: props.width, height: props.height }}
      draw={(cx, canvas) => {
        const k = canvas.width / props.width;
        cx.clearRect(0, 0, canvas.width, canvas.height);
        for (const layer of props.layers) {
          const rects = rectsOf(layer.name);
          // An unclipped layer is clipped to the scene. Infinite bounds would add up to NaN and draw nothing.
          const clip = layer.clip ?? { x: 0, y: 0, width: props.width, height: props.height };
          for (let i = 0; i < rects.length; i += 5) {
            const left = Math.max(layer.x + rects[i]!, clip.x);
            const top = Math.max(layer.y + rects[i + 1]!, clip.y);
            const right = Math.min(layer.x + rects[i]! + rects[i + 2]!, clip.x + clip.width);
            const bottom = Math.min(layer.y + rects[i + 1]! + rects[i + 3]!, clip.y + clip.height);
            if (right <= left || bottom <= top) continue;
            cx.fillStyle = OFFICE_ART_PALETTE[rects[i + 4]!]!;
            cx.fillRect(left * k, top * k, (right - left) * k, (bottom - top) * k);
          }
        }
      }}
    />
  );
}
