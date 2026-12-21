import { Canvas, Path2D } from "nsh";
import { officePalette } from "../../theme/office-palette";
import { resolvedColorScheme } from "../../theme/theme";
import type { ScenePath } from "./office-scene-primitives";

export interface PixelSceneCanvasProps {
  readonly width: number;
  readonly height: number;
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly paths: () => readonly ScenePath[];
  readonly night?: boolean | (() => boolean);
  readonly testID?: string;
}

/**
 * Renders an indexed framebuffer (`ScenePath[]`) onto a native `<Canvas>` at
 * exact scaled grid coordinates using the Day/Night pixel-art palette.
 */
export function PixelSceneCanvas(props: PixelSceneCanvasProps) {
  const isNight = () =>
    typeof props.night === "function" ? props.night() : Boolean(props.night);

  return (
    <Canvas
      testID={props.testID}
      style={{ width: props.displayWidth, height: props.displayHeight }}
      draw={(cx, size) => {
        const list = props.paths();
        const palette = officePalette(isNight() || resolvedColorScheme() === "dark");
        cx.clearRect(0, 0, size.width, size.height);
        cx.save();
        cx.scale(size.width / props.width, size.height / props.height);
        for (const entry of list) {
          cx.fillStyle = palette[entry.color];
          cx.fill(new Path2D(entry.d));
        }
        cx.restore();
      }}
    />
  );
}
