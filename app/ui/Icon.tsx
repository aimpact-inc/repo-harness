import { Canvas, Image, token, type CanvasRenderingContext2D } from "nsh";
import CarrotMark from "../../assets/logos/repo-harness-carrot-mark-transparent.svg";

export type IconName =
  | "carrot"
  | "home"
  | "board"
  | "repositories"
  | "worktrees"
  | "docs"
  | "agents"
  | "antigravity-acp"
  | "skills"
  | "hooks"
  | "cli"
  | "bots"
  | "architecture"
  | "tests"
  | "rules"
  | "system"
  | "tools"
  | "desktop"
  | "sun"
  | "moon"
  | "globe"
  | "sidebar"
  | "chevron-down"
  | "chevron-right"
  | "refresh"
  | "alert"
  | "check"
  | "x"
  | "external-link"
  | "terminal"
  | "folder"
  | "copy"
  | "search"
  | "plus";

export interface IconProps {
  readonly name: IconName;
  readonly size?: number;
  readonly color?: string;
  readonly strokeWidth?: number;
  readonly class?: string;
}

function drawRoundedBox(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  cx.moveTo(x + r, y);
  cx.lineTo(x + w - r, y);
  cx.quadraticCurveTo(x + w, y, x + w, y + r);
  cx.lineTo(x + w, y + h - r);
  cx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  cx.lineTo(x + r, y + h);
  cx.quadraticCurveTo(x, y + h, x, y + h - r);
  cx.lineTo(x, y + r);
  cx.quadraticCurveTo(x, y, x + r, y);
  cx.closePath();
}

function drawIconPath(cx: CanvasRenderingContext2D, name: IconName): void {
  cx.beginPath();
  switch (name) {
    case "home":
      cx.moveTo(3, 9.5);
      cx.lineTo(10, 3.5);
      cx.lineTo(17, 9.5);
      cx.moveTo(5, 8.2);
      cx.lineTo(5, 16.5);
      cx.lineTo(15, 16.5);
      cx.lineTo(15, 8.2);
      cx.moveTo(8.5, 16.5);
      cx.lineTo(8.5, 11.5);
      cx.lineTo(11.5, 11.5);
      cx.lineTo(11.5, 16.5);
      break;

    case "board":
      drawRoundedBox(cx, 3, 3.5, 14, 13, 2);
      cx.moveTo(7.5, 3.5);
      cx.lineTo(7.5, 16.5);
      cx.moveTo(12.5, 3.5);
      cx.lineTo(12.5, 16.5);
      cx.moveTo(4.5, 7);
      cx.lineTo(6, 7);
      cx.moveTo(9.2, 10);
      cx.lineTo(10.8, 10);
      cx.moveTo(14, 8);
      cx.lineTo(15.5, 8);
      break;

    case "repositories":
    case "folder":
      cx.moveTo(3, 5.5);
      cx.lineTo(8, 5.5);
      cx.lineTo(9.5, 7.5);
      cx.lineTo(17, 7.5);
      cx.lineTo(17, 15.5);
      cx.lineTo(3, 15.5);
      cx.closePath();
      break;

    case "worktrees":
      cx.arc(5.5, 5, 1.8, 0, Math.PI * 2);
      cx.moveTo(7.3, 15);
      cx.arc(5.5, 15, 1.8, 0, Math.PI * 2);
      cx.moveTo(16.3, 7);
      cx.arc(14.5, 7, 1.8, 0, Math.PI * 2);
      cx.moveTo(5.5, 6.8);
      cx.lineTo(5.5, 13.2);
      cx.moveTo(5.5, 11);
      cx.quadraticCurveTo(10, 11, 13, 8.2);
      break;

    case "docs":
      cx.moveTo(3.5, 4.5);
      cx.quadraticCurveTo(7, 4, 10, 5.5);
      cx.quadraticCurveTo(13, 4, 16.5, 4.5);
      cx.lineTo(16.5, 15.5);
      cx.quadraticCurveTo(13, 14.5, 10, 16);
      cx.quadraticCurveTo(7, 14.5, 3.5, 15.5);
      cx.closePath();
      cx.moveTo(10, 5.5);
      cx.lineTo(10, 16);
      break;

    case "agents":
      drawRoundedBox(cx, 4, 6, 12, 9.5, 2.5);
      cx.moveTo(10, 6);
      cx.lineTo(10, 3.2);
      cx.moveTo(7.5, 10.2);
      cx.lineTo(7.5, 11);
      cx.moveTo(12.5, 10.2);
      cx.lineTo(12.5, 11);
      cx.moveTo(7.5, 13.2);
      cx.lineTo(12.5, 13.2);
      break;

    case "antigravity-acp":
      cx.arc(10, 10, 4.2, 0, Math.PI * 2);
      cx.moveTo(17.5, 7.5);
      cx.ellipse(10, 10, 8.2, 3, -0.35, 0, Math.PI * 2);
      break;

    case "skills":
      drawRoundedBox(cx, 3.5, 3.5, 5.5, 5.5, 1.2);
      drawRoundedBox(cx, 11, 3.5, 5.5, 5.5, 1.2);
      drawRoundedBox(cx, 3.5, 11, 5.5, 5.5, 1.2);
      cx.moveTo(13.8, 11);
      cx.lineTo(13.8, 16.5);
      cx.moveTo(11, 13.8);
      cx.lineTo(16.5, 13.8);
      break;

    case "hooks":
      cx.moveTo(7.5, 12.5);
      cx.lineTo(12.5, 7.5);
      cx.moveTo(9, 6);
      cx.lineTo(11.5, 3.5);
      cx.arc(14, 6, 2.5, -Math.PI * 0.75, Math.PI * 0.25);
      cx.lineTo(14, 11);
      cx.moveTo(11, 14);
      cx.lineTo(8.5, 16.5);
      cx.arc(6, 14, 2.5, Math.PI * 0.25, Math.PI * 1.25);
      cx.lineTo(6, 9);
      break;

    case "cli":
    case "terminal":
      drawRoundedBox(cx, 2.8, 3.8, 14.4, 12.4, 2);
      cx.moveTo(5.8, 8);
      cx.lineTo(8.5, 10);
      cx.lineTo(5.8, 12);
      cx.moveTo(10, 12.2);
      cx.lineTo(14, 12.2);
      break;

    case "bots":
      cx.arc(10, 10, 5.8, 0, Math.PI * 2);
      cx.moveTo(10, 4.2);
      cx.lineTo(10, 2.5);
      cx.moveTo(10, 17.5);
      cx.lineTo(10, 15.8);
      cx.moveTo(2.5, 10);
      cx.lineTo(4.2, 10);
      cx.moveTo(15.8, 10);
      cx.lineTo(17.5, 10);
      cx.moveTo(8, 10);
      cx.arc(7.5, 10, 0.7, 0, Math.PI * 2);
      cx.moveTo(13, 10);
      cx.arc(12.5, 10, 0.7, 0, Math.PI * 2);
      break;

    case "architecture":
      drawRoundedBox(cx, 7.2, 2.8, 5.6, 3.8, 1);
      drawRoundedBox(cx, 2.5, 13.2, 5.2, 3.8, 1);
      drawRoundedBox(cx, 12.3, 13.2, 5.2, 3.8, 1);
      cx.moveTo(10, 6.6);
      cx.lineTo(10, 10);
      cx.moveTo(5.1, 10);
      cx.lineTo(14.9, 10);
      cx.moveTo(5.1, 10);
      cx.lineTo(5.1, 13.2);
      cx.moveTo(14.9, 10);
      cx.lineTo(14.9, 13.2);
      break;

    case "tests":
      cx.moveTo(7.5, 3);
      cx.lineTo(12.5, 3);
      cx.moveTo(8.5, 3);
      cx.lineTo(8.5, 8);
      cx.lineTo(4.2, 15.5);
      cx.lineTo(15.8, 15.5);
      cx.lineTo(11.5, 8);
      cx.lineTo(11.5, 3);
      cx.moveTo(6.3, 12.2);
      cx.lineTo(13.7, 12.2);
      break;

    case "rules":
      cx.moveTo(10, 3);
      cx.lineTo(10, 16.5);
      cx.moveTo(6.5, 16.5);
      cx.lineTo(13.5, 16.5);
      cx.moveTo(4, 6);
      cx.lineTo(16, 6);
      cx.moveTo(4, 6);
      cx.lineTo(2.5, 10.5);
      cx.lineTo(5.5, 10.5);
      cx.closePath();
      cx.moveTo(16, 6);
      cx.lineTo(14.5, 10.5);
      cx.lineTo(17.5, 10.5);
      cx.closePath();
      break;

    case "system":
      drawRoundedBox(cx, 5.5, 5.5, 9, 9, 1.5);
      cx.moveTo(8, 5.5);
      cx.lineTo(8, 3);
      cx.moveTo(12, 5.5);
      cx.lineTo(12, 3);
      cx.moveTo(8, 17);
      cx.lineTo(8, 14.5);
      cx.moveTo(12, 17);
      cx.lineTo(12, 14.5);
      cx.moveTo(3, 8);
      cx.lineTo(5.5, 8);
      cx.moveTo(3, 12);
      cx.lineTo(5.5, 12);
      cx.moveTo(14.5, 8);
      cx.lineTo(17, 8);
      cx.moveTo(14.5, 12);
      cx.lineTo(17, 12);
      break;

    case "tools":
      cx.moveTo(13.2, 3.8);
      cx.arc(12.2, 6.2, 3.2, -0.4, Math.PI * 1.15);
      cx.lineTo(4.5, 13.8);
      cx.lineTo(6.2, 15.5);
      cx.lineTo(11.8, 9.8);
      break;

    case "desktop":
      drawRoundedBox(cx, 2.8, 3.5, 14.4, 10, 1.8);
      cx.moveTo(10, 13.5);
      cx.lineTo(10, 16.5);
      cx.moveTo(6.8, 16.5);
      cx.lineTo(13.2, 16.5);
      break;

    case "sun":
      cx.arc(10, 10, 3.2, 0, Math.PI * 2);
      cx.moveTo(10, 2.8);
      cx.lineTo(10, 4.5);
      cx.moveTo(10, 15.5);
      cx.lineTo(10, 17.2);
      cx.moveTo(2.8, 10);
      cx.lineTo(4.5, 10);
      cx.moveTo(15.5, 10);
      cx.lineTo(17.2, 10);
      cx.moveTo(4.9, 4.9);
      cx.lineTo(6.1, 6.1);
      cx.moveTo(13.9, 13.9);
      cx.lineTo(15.1, 15.1);
      cx.moveTo(15.1, 4.9);
      cx.lineTo(13.9, 6.1);
      cx.moveTo(6.1, 13.9);
      cx.lineTo(4.9, 15.1);
      break;

    case "moon":
      cx.arc(10.5, 10, 5.5, 0.55, Math.PI * 1.65);
      cx.quadraticCurveTo(10, 12.2, 15.2, 12.8);
      break;

    case "globe":
      cx.arc(10, 10, 6.8, 0, Math.PI * 2);
      cx.moveTo(3.4, 10);
      cx.lineTo(16.6, 10);
      cx.moveTo(13.2, 10);
      cx.ellipse(10, 10, 3.2, 6.8, 0, 0, Math.PI * 2);
      break;

    case "sidebar":
      drawRoundedBox(cx, 2.8, 3.5, 14.4, 13, 2);
      cx.moveTo(7.8, 3.5);
      cx.lineTo(7.8, 16.5);
      break;

    case "chevron-down":
      cx.moveTo(5.5, 7.5);
      cx.lineTo(10, 12.2);
      cx.lineTo(14.5, 7.5);
      break;

    case "chevron-right":
      cx.moveTo(7.5, 5.5);
      cx.lineTo(12.2, 10);
      cx.lineTo(7.5, 14.5);
      break;

    case "refresh":
      cx.arc(10, 10, 5.5, -Math.PI * 0.2, Math.PI * 1.35);
      cx.moveTo(13.5, 4);
      cx.lineTo(15.8, 6.8);
      cx.lineTo(12.5, 7.2);
      break;

    case "alert":
      cx.moveTo(10, 3.2);
      cx.lineTo(17, 16);
      cx.lineTo(3, 16);
      cx.closePath();
      cx.moveTo(10, 8);
      cx.lineTo(10, 11.5);
      cx.moveTo(10, 13.7);
      cx.lineTo(10, 14);
      break;

    case "check":
      cx.moveTo(4.5, 10.5);
      cx.lineTo(8.2, 14.2);
      cx.lineTo(15.8, 6.2);
      break;

    case "x":
      cx.moveTo(5, 5);
      cx.lineTo(15, 15);
      cx.moveTo(15, 5);
      cx.lineTo(5, 15);
      break;

    case "external-link":
      cx.moveTo(11.5, 4);
      cx.lineTo(16, 4);
      cx.lineTo(16, 8.5);
      cx.moveTo(9.5, 10.5);
      cx.lineTo(16, 4);
      cx.moveTo(9, 5.5);
      cx.lineTo(4.5, 5.5);
      cx.lineTo(4.5, 15.5);
      cx.lineTo(14.5, 15.5);
      cx.lineTo(14.5, 11);
      break;

    case "copy":
      drawRoundedBox(cx, 7.2, 7.2, 9.2, 9.2, 1.5);
      cx.moveTo(12.8, 7.2);
      cx.lineTo(12.8, 4.5);
      cx.lineTo(4.5, 4.5);
      cx.lineTo(4.5, 12.8);
      cx.lineTo(7.2, 12.8);
      break;

    case "search":
      cx.arc(8.8, 8.8, 4.8, 0, Math.PI * 2);
      cx.moveTo(12.4, 12.4);
      cx.lineTo(16.5, 16.5);
      break;

    case "plus":
      cx.moveTo(10, 4.5);
      cx.lineTo(10, 15.5);
      cx.moveTo(4.5, 10);
      cx.lineTo(15.5, 10);
      break;

    case "carrot":
      break;
  }
}

export function Icon(props: IconProps) {
  const size = () => props.size ?? 16;
  const strokeWidth = () => props.strokeWidth ?? 1.65;

  return (
    <If
      when={props.name === "carrot"}
      else={
        <Canvas
          class={props.class}
          style={{ width: size(), height: size(), flexShrink: 0 }}
          draw={(cx, canvasSize) => {
            const stroke = props.color ?? token("muted-foreground");
            cx.clearRect(0, 0, canvasSize.width, canvasSize.height);
            cx.save();
            cx.scale(canvasSize.width / 20, canvasSize.height / 20);
            cx.strokeStyle = stroke;
            cx.lineWidth = strokeWidth();
            cx.lineCap = "round";
            cx.lineJoin = "round";
            drawIconPath(cx, props.name);
            cx.stroke();
            cx.restore();
          }}
        />
      }
    >
      <Image
        src={CarrotMark}
        class={props.class}
        // Transparent 9 x 12 pixel mark (design system logo rule for in-app use).
        style={{ width: Math.round((size() * 3) / 4), height: size() }}
      />
    </If>
  );
}
