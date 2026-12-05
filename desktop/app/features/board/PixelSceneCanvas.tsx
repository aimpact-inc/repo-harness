import { Canvas, Path2D } from "nsh";
import { bossIconColor, officePalette } from "../../theme/office-palette";
import { resolvedColorScheme } from "../../theme/theme";
import type { ScenePath } from "./office-scene-primitives";
import { BOSS_ICONS } from "./office-sprites";
import type { AdvisorBossCommand } from "../../contracts/src/core/board/advisor-boss-commands";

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

export function BossIconCanvas(props: {
  readonly command: AdvisorBossCommand;
  readonly night?: boolean;
}) {
  const icon = () => BOSS_ICONS[props.command];
  return (
    <Canvas
      style={{ width: icon().width * 2, height: icon().height * 2 }}
      draw={(cx, size) => {
        const spec = icon();
        const night = Boolean(props.night) || resolvedColorScheme() === "dark";
        cx.clearRect(0, 0, size.width, size.height);
        cx.save();
        cx.scale(size.width / spec.width, size.height / spec.height);
        for (const [x, y, w, h, tok] of spec.rects) {
          cx.fillStyle = bossIconColor(tok, night);
          cx.fillRect(x, y, w, h);
        }
        cx.restore();
      }}
    />
  );
}
