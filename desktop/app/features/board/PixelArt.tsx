import { Canvas, pixelRatio } from "nsh";
import { FACTORY_ART, FACTORY_PALETTE, type FactoryArtName } from "../../theme/factory-art";

/** Left, top, width and height of a part of a picture, in its cells. */
export type ArtCrop = readonly [x: number, y: number, width: number, height: number];

/** One picture of the cast `scale` whole times its own size. Every edge falls on a device pixel, so nothing is smoothed. */
export function PixelArt(props: {
  readonly name: FactoryArtName;
  readonly scale?: 1 | 2 | 3;
  /** Shows only this part, in cells: a portrait. */
  readonly crop?: ArtCrop;
  readonly testID?: string;
}) {
  const art = () => FACTORY_ART[props.name];
  const scale = () => props.scale ?? 1;
  const part = (): ArtCrop => props.crop ?? [0, 0, art().width, art().height];
  return (
    <Canvas
      testID={props.testID}
      accessibilityElementsHidden
      style={{ width: part()[2] * scale(), height: part()[3] * scale() }}
      draw={(cx, size) => {
        const density = pixelRatio();
        const snap = (value: number) => Math.round(value * scale() * density) / density;
        const rects: readonly number[] = art().rects;
        const [x, y] = part();
        cx.clearRect(0, 0, size.width, size.height);
        for (let i = 0; i < rects.length; i += 5) {
          const [left, top] = [snap(rects[i]! - x), snap(rects[i + 1]! - y)];
          cx.fillStyle = FACTORY_PALETTE[rects[i + 4]!]!;
          cx.fillRect(left, top, snap(rects[i]! - x + rects[i + 2]!) - left, snap(rects[i + 1]! - y + rects[i + 3]!) - top);
        }
      }}
    />
  );
}
