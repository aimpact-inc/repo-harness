import { Canvas, pixelRatio } from "nsh";
import { FACTORY_ART, FACTORY_PALETTE, type FactoryArtName } from "../../theme/factory-art";

/** One picture of the cast, `scale` whole times its own size. Every edge falls on a device pixel, so nothing is smoothed. */
export function PixelArt(props: {
  readonly name: FactoryArtName;
  readonly scale?: 1 | 2 | 3;
  /** Shows only this many rows from the top: a portrait. */
  readonly rows?: number;
  readonly testID?: string;
}) {
  const art = () => FACTORY_ART[props.name];
  const scale = () => props.scale ?? 1;
  const height = () => props.rows ?? art().height;
  return (
    <Canvas
      testID={props.testID}
      accessibilityElementsHidden
      style={{ width: art().width * scale(), height: height() * scale() }}
      draw={(cx, size) => {
        const density = pixelRatio();
        const snap = (value: number) => Math.round(value * scale() * density) / density;
        const rects: readonly number[] = art().rects;
        cx.clearRect(0, 0, size.width, size.height);
        for (let i = 0; i < rects.length; i += 5) {
          const [left, top] = [snap(rects[i]!), snap(rects[i + 1]!)];
          cx.fillStyle = FACTORY_PALETTE[rects[i + 4]!]!;
          cx.fillRect(left, top, snap(rects[i]! + rects[i + 2]!) - left, snap(rects[i + 1]! + rects[i + 3]!) - top);
        }
      }}
    />
  );
}
