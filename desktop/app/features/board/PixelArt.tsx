import { Canvas, pixelRatio } from "nsh";
import { OFFICE_ART, type OfficeArtName } from "../../theme/office-art";
import { paintLayers, type PixelLayer } from "./pixel-paint";

export function pixelArtSize(name: OfficeArtName): { readonly width: number; readonly height: number } {
  return { width: OFFICE_ART[name].width, height: OFFICE_ART[name].height };
}

/** Draws pictures over each other in one canvas, in order, with solid rectangles, so no pixel is smoothed. */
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
        cx.clearRect(0, 0, canvas.width, canvas.height);
        for (const rect of paintLayers({ width: props.width, height: props.height }, props.layers, pixelRatio())) {
          cx.fillStyle = rect.color;
          cx.fillRect(rect.x, rect.y, rect.width, rect.height);
        }
      }}
    />
  );
}

/** One office picture at its own size. */
export function PixelArt(props: { readonly name: OfficeArtName; readonly testID?: string }) {
  const size = () => pixelArtSize(props.name);
  return (
    <PixelScene
      testID={props.testID} width={size().width} height={size().height} layers={[{ name: props.name, x: 0, y: 0 }]}
    />
  );
}
