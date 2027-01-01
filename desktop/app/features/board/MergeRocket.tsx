import { Canvas, reduceMotion } from "nsh";
import { rocket as color } from "../../theme/rocket";

export const FLIGHT_MS = 48 * 60_000;

/** The frame belongs to the playback cursor, including when a card is mounted again after a seek. */
export function MergeRocket(props: { readonly elapsed: number; readonly testID: string }) {
  return (
    <Canvas
      testID={props.testID}
      accessibilityElementsHidden
      style={{ width: 60, height: 112 }}
      draw={(cx, { width, height }) => {
        cx.clearRect(0, 0, width, height);
        const t = reduceMotion() ? 0 : props.elapsed / FLIGHT_MS;
        const frame = Math.floor(t * 40);
        const burn = Math.min(1, Math.max(0, (t - 0.16) * 6));
        const lift = Math.max(0, (t - 0.32) / 0.68);
        const x = Math.round(width / 2) + (burn > 0 && !lift ? frame % 3 - 1 : 0);
        const foot = height - 10 - Math.round(lift * lift * height * 1.4);
        const rect = (fill: string, left: number, top: number, w: number, h: number) => {
          cx.fillStyle = fill;
          cx.fillRect(Math.round(left), Math.round(top), w, h);
        };
        const band = (fill: string, radius: number, top: number, h: number) =>
          rect(fill, x - radius, foot + top, radius * 2, h);

        rect(color.steel, width / 2 - 24, height - 7, 48, 4);
        rect(color.edge, width / 2 - 20, height - 9, 40, 2);
        if (burn > 0) {
          for (const side of [-1, 1]) {
            for (let i = 0; i < 6; i++) {
              const p = (t - 0.16 - i * 0.055) * 2;
              if (p < 0 || p >= 1) continue;
              const r = Math.ceil(7 * (1 - p));
              const left = width / 2 + side * (6 + 22 * p) - r;
              const top = height - 10 - 20 * p * p - i % 3;
              rect(color.edge, left, top, r * 2, r);
              rect(color.smoke, left, top - r + 1, r * 2, r);
            }
          }
          for (let i = 0; i < 10; i++) {
            const y = i * 4 * burn;
            rect(i < 6 ? color.paint : color.ember, x - 10 + i + (frame + i) % 3 - 1, foot + y, 20 - i * 2, 5);
            if (i < 8) band(color.flame, 8 - i, y, 5);
            if (i < 5) band(color.core, 5 - i, y, 5);
          }
          for (let i = 0; i < 8; i++) {
            const p = (frame * 3 + i * 7) % 31;
            rect(i % 3 ? color.flame : color.paint, x + (i % 2 ? 1 : -1) * (7 + p % 8), foot + (13 + p) * burn, 2, 3);
          }
        }

        for (const side of [-1, 1]) {
          for (const inset of [0, 1]) {
            for (let i = 0; i < 4; i++) {
              rect(inset ? color.paint : color.ink, x + side * (12 + i * 2) - 3 + inset,
                foot - 23 + i * 4 + inset * 2, 6 - inset * 2, 24 - i * 4 - inset * 4);
            }
          }
        }
        band(color.ink, 10, -9, 11);
        band(color.steel, 8, -7, 7);
        band(burn ? color.core : color.edge, 7, -2, 2);
        band(color.ink, 13, -52, 45);
        band(color.hull, 11, -50, 41);
        rect(color.shadow, x + 6, foot - 50, 5, 41);
        rect(color.rim, x - 11, foot - 50, 2, 41);
        band(color.paint, 11, -18, 5);
        for (let i = 0; i < 5; i++) {
          band(color.ink, 13 - i * 2, -54 - i * 4, 6);
          band(color.paint, 11 - i * 2, -52 - i * 4, 5);
        }
        band(color.ink, 6, -44, 16);
        band(color.ink, 8, -42, 12);
        band(color.glass, 4, -42, 12);
        band(color.glass, 6, -40, 8);
        rect(color.reflection, x - 4, foot - 40, 7, 5);
        rect(color.light, x - 4, foot - 40, 3, 3);
      }}
    />
  );
}
