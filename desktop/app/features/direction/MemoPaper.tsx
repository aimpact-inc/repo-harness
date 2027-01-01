import { Canvas, token } from "nsh";

const FOLD = 18;
const PIN = 6;
/** Room above the paper for the pin, and below it for the shadow. */
const MEMO_TOP = 6;
const MEMO_BOTTOM = 6;

/** A sheet of memo paper behind its text: a pin at the top and a folded corner at the lower right. */
export function MemoPaper(props: { readonly marked: boolean }) {
  return (
    <Canvas
      class="absolute inset-0"
      draw={(cx, { width, height }) => {
        cx.clearRect(0, 0, width, height);
        const [left, right, top, bottom] = [3, width - 3, MEMO_TOP, height - MEMO_BOTTOM];
        const sheet = () => {
          cx.beginPath();
          cx.moveTo(left, top);
          cx.lineTo(right, top);
          cx.lineTo(right, bottom - FOLD);
          cx.lineTo(right - FOLD, bottom);
          cx.lineTo(left, bottom);
          cx.closePath();
        };
        // Two soft steps of shadow, so that the paper lies on the board also in the dark appearance.
        cx.fillStyle = token("memo-foreground");
        for (const [drop, alpha] of [[4, 0.06], [2, 0.12]] as const) {
          cx.save();
          cx.globalAlpha = alpha;
          cx.translate(0, drop);
          sheet();
          cx.fill();
          cx.restore();
        }
        cx.fillStyle = token("memo");
        sheet();
        cx.fill();
        if (props.marked) {
          cx.strokeStyle = token("primary");
          cx.lineWidth = 2;
          cx.stroke();
        }
        cx.fillStyle = token("memo-fold");
        cx.beginPath();
        cx.moveTo(right, bottom - FOLD);
        cx.quadraticCurveTo(right - FOLD * 0.55, bottom - FOLD * 0.9, right - FOLD * 0.95, bottom - FOLD * 0.95);
        cx.quadraticCurveTo(right - FOLD * 0.9, bottom - FOLD * 0.55, right - FOLD, bottom);
        cx.closePath();
        cx.fill();

        const [x, y] = [width / 2, PIN + 1];
        const dot = (cxX: number, cxY: number, radius: number) => {
          cx.beginPath();
          cx.arc(cxX, cxY, radius, 0, Math.PI * 2);
          cx.fill();
        };
        cx.save();
        cx.globalAlpha = 0.25;
        cx.fillStyle = token("memo-foreground");
        dot(x + 1, y + 2.5, PIN);
        cx.restore();
        cx.fillStyle = token("destructive");
        dot(x, y, PIN);
        cx.save();
        cx.globalAlpha = 0.7;
        cx.fillStyle = token("memo");
        dot(x - 2, y - 2, 1.7);
        cx.restore();
      }}
    />
  );
}
