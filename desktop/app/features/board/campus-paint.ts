import type { CanvasRenderingContext2D } from "nsh";
import { campus as c } from "../../theme/campus";
import { FACTORY_ART, FACTORY_PALETTE, type FactoryArtName } from "../../theme/factory-art";
import type { Point } from "./campus-layout";

export function campusTransform(width:number,height:number,layout:{width:number;height:number},zoom:number,pan:Point) {
  const scale = Math.min(width / layout.width, height / layout.height) * zoom;
  return { scale, tx:Math.round((width - layout.width * scale) / 2 + pan.x), ty:Math.round((height - layout.height * scale) / 2 + pan.y) };
}

/** Isometric ground, roofs, sprites, labels and route geometry shared by live and recorded campus views. */
export function campusPainter(cx:CanvasRenderingContext2D, frame:{scale:number;tx:number;ty:number;density:number;home:Point}) {
  const {scale,tx,ty,density,home}=frame;
  function rect(color: string, x: number, y: number, w: number, h: number) {
    cx.fillStyle = color;
    cx.fillRect(Math.round(x), Math.round(y), w, h);
  }
  function poly(color: string, ...points: [number, number][]) {
    cx.beginPath();
    for (const [i, [x, y]] of points.entries()) {
      if (!i) cx.moveTo(x, y);
      else cx.lineTo(x, y);
    }
    cx.closePath();
    cx.fillStyle = color;
    cx.fill();
  }
  function tile(x: number, y: number, r: number, paint: string) {
    poly(paint, [x - 2 * r, y], [x, y - r], [x + 2 * r, y], [x, y + r]);
  }
  function block(x: number, y: number, r: number, h: number, top: string, left: string, right: string) {
    poly(left, [x - 2 * r, y - h], [x, y + r - h], [x, y + r], [x - 2 * r, y]);
    poly(right, [x, y + r - h], [x + 2 * r, y - h], [x + 2 * r, y], [x, y + r]);
    tile(x, y - h, r, top);
  }
  function sprite(name: FactoryArtName, x: number, foot: number, size = 1) {
    const art = FACTORY_ART[name];
    const step = Math.max(1, Math.round(density * scale * size)) / density;
    const left = Math.round((tx + x * scale - (art.width * step) / 2) * density) / density;
    const top = Math.round((ty + foot * scale - art.height * step) * density) / density;
    cx.save();
    cx.scale(1 / scale, 1 / scale);
    const runs: readonly number[] = art.rects;
    for (let i = 0; i < runs.length; i += 5) {
      cx.fillStyle = FACTORY_PALETTE[runs[i + 4]!]!;
      cx.fillRect(left - tx + runs[i]! * step, top - ty + runs[i + 1]! * step, runs[i + 2]! * step, runs[i + 3]! * step);
    }
    cx.restore();
  }
  function plate(text: string, x: number, y: number, paint: string = c.paper) {
    const size = Math.max(11, 12 / scale);
    cx.font = "600 " + size + "px sans-serif";
    cx.textAlign = "center";
    const w = Math.min(126, cx.measureText(text).width + 12);
    rect(c.edge, x - w / 2 - 1, y - 1, w + 2, size + 9);
    rect(paint, x - w / 2, y, w, size + 7);
    cx.fillStyle = c.ink;
    cx.fillText(text, x, y + size + 1, w - 6);
  }
  // Aisles run between the blocks. In isometric coordinates u = x/2 + y, v = y - x/2.
  function route(a: Point, b: Point, lane = 0) {
    const u0 = a.x / 2 + a.y,
      u1 = b.x / 2 + b.y;
    const v0 = a.y - a.x / 2,
      v1 = b.y - b.x / 2;
    const point = (u: number, v: number) => ({ x: u - v, y: (u + v) / 2 });
    const middle = home.y - home.x / 2;
    const turn = Math.min(74, (u1 - u0) / 2);
    const path = [point(u0, v0 + lane), point(u0 + turn + lane, v0 + lane)];
    if (u1 - u0 > 165) path.push(point(u0 + turn + lane, middle + lane), point(u1 - turn + lane, middle + lane));
    path.push(point(u1 - turn + lane, v1 + lane), point(u1, v1 + lane));
    return path;
  }
  function path(points: Point[], color: string, weight: number) {
    cx.beginPath();
    for (const [i, p] of points.entries()) {
      if (i) cx.lineTo(p.x, p.y);
      else cx.moveTo(p.x, p.y);
    }
    cx.strokeStyle = color;
    cx.lineWidth = weight;
    cx.stroke();
  }
  function windows(x: number, y: number, lit: boolean) {
    for (const side of [-1, 1])
      for (let i = 0; i < 4; i++) rect(lit && i !== 2 ? c.warm : c.ground, x + side * (5 + i * 8) - 2, y - i * 4, 5, 6);
  }
  /** The ground and its grid. The grid runs on to the edges of the canvas, also where the board ends before them. */
  function backdrop(boardWidth: number, boardHeight: number) {
  tile(boardWidth / 2, boardHeight / 2, Math.max(boardWidth / 4, boardHeight / 2), c.ground);
  const above = Math.max(0, Math.ceil(ty / scale / 26)) * 26, beside = Math.max(0, tx / scale);
  const reach = boardHeight + above * 2;
  for (let i = -Math.ceil((beside + reach * 2) / 52) * 52; i < boardWidth + beside + reach * 2; i += 52) {
    for (const slope of [-1, 1]) {
      cx.beginPath();
      cx.moveTo(i, -above);
      cx.lineTo(i + slope * reach * 2, reach - above);
      cx.strokeStyle = c.grid;
      cx.lineWidth = 1;
      cx.stroke();
    }
  }
  }
  return {rect,poly,tile,block,sprite,plate,route,path,windows,backdrop};
}
