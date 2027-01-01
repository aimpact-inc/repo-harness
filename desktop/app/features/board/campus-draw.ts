import type { CanvasRenderingContext2D } from "nsh";
import { campus as c } from "../../theme/campus";
import { FACTORY_ART, FACTORY_PALETTE, type FactoryArtName } from "../../theme/factory-art";
import { campusLayout, type Point, type Station } from "./campus-layout";
import { stationOf, type CampusRepo } from "./campus-model";
import { drawRocket, FLIGHT_MS } from "./MergeRocket";
import { AGENTS } from "./factory-agents";

export type CampusHit = Point & { radius: number; id: string; pr?: number };
type Frame = {
  repos: readonly CampusRepo[];
  at: number;
  still: boolean;
  zoom: number;
  pan: Point;
  density: number;
  labels: { home: string; test: string; dock: string; other: string; merged: string };
};

export function drawCampus(cx: CanvasRenderingContext2D, width: number, height: number, frame: Frame) {
  const { repos, at, still, density, labels } = frame;
  const loads = new Map<Station, number>();
  const tasks = repos.flatMap((repo, i) =>
    repo.cards.map((card) => {
      const station = stationOf(card);
      if (station) loads.set(station, (loads.get(station) ?? 0) + 1);
      return { repo, i, card, station, age: at - Date.parse(card.since) };
    }),
  );
  const layout = campusLayout(repos.length, loads);
  const { factories, stations, home } = layout;
  const scale = Math.min(width / layout.width, height / layout.height) * frame.zoom;
  const tx = Math.round((width - layout.width * scale) / 2 + frame.pan.x);
  const ty = Math.round((height - layout.height * scale) / 2 + frame.pan.y);
  const hits: CampusHit[] = [];
  const tick = still ? 0 : Math.floor(at / 180000);
  cx.fillStyle = c.night;
  cx.fillRect(0, 0, width, height);
  if (!repos.length || scale <= 0) return hits;
  cx.save();
  cx.translate(tx, ty);
  cx.scale(scale, scale);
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
  function hit(x: number, y: number, radius: number, id: string, pr?: number) {
    hits.push({ x: tx + x * scale, y: ty + y * scale, radius: radius * scale, id, pr });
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
  function parcel(points: Point[], fraction: number, color: string) {
    const lengths = points.slice(1).map((p, i) => Math.abs(p.x - points[i]!.x));
    let left = lengths.reduce((a, b) => a + b, 0) * fraction;
    for (const [i, len] of lengths.entries()) {
      if (left < len) {
        const a = points[i]!,
          b = points[i + 1]!;
        crate(a.x + ((b.x - a.x) * left) / len, a.y + ((b.y - a.y) * left) / len, color);
        return;
      }
      left -= len;
    }
  }
  function crate(x: number, y: number, color: string) {
    rect(c.edge, x - 9, y - 15, 18, 16);
    rect(color, x - 8, y - 14, 16, 14);
    rect(c.paper, x - 2, y - 14, 4, 14);
    rect(c.ink, x - 8, y - 3, 16, 2);
  }
  function windows(x: number, y: number, lit: boolean) {
    for (const side of [-1, 1])
      for (let i = 0; i < 4; i++) rect(lit && i !== 2 ? c.warm : c.ground, x + side * (5 + i * 8) - 2, y - i * 4, 5, 6);
  }
  const boardWidth = layout.width,
    boardHeight = layout.height;
  tile(boardWidth / 2, boardHeight / 2, Math.max(boardWidth / 4, boardHeight / 2), c.ground);
  for (let i = -boardHeight; i < boardWidth + boardHeight; i += 52) {
    for (const slope of [-1, 1]) {
      cx.beginPath();
      cx.moveTo(i, 0);
      cx.lineTo(i + slope * boardHeight * 2, boardHeight);
      cx.strokeStyle = c.grid;
      cx.lineWidth = 1;
      cx.stroke();
    }
  }
  const roads: Point[][] = [];
  for (const factory of factories) roads.push(route(home, factory));
  const agents = [...stations].filter(([key]) => key !== "dock" && key !== "test");
  const test = stations.get("test")!,
    dock = stations.get("dock")!;
  for (const [, pad] of agents) {
    roads.push(route(factories.at(-1)!, pad), route(pad, test), route(pad, dock));
  }
  for (const road of roads) path(road, c.edge, 28);
  for (const road of roads) path(road, c.road, 23);
  const laneFor = (i: number) => (i - (repos.length - 1) / 2) * Math.min(5, 18 / Math.max(1, repos.length - 1));
  cx.globalAlpha = 0.36;
  repos.forEach((repo, i) => {
    for (const station of repo.paths) {
      const target = stations.get(station);
      if (target) path(route(factories[i]!, target, laneFor(i)), repo.color, 3);
    }
  });
  cx.globalAlpha = 1;
  const traffic = new Set<string>();
  for (const { repo, i, station, card, age } of tasks) {
    if (!station || repo.read.state !== "ok" || Date.parse(card.since) < Date.parse(repo.read.day.from)) continue;
    const a = factories[i]!,
      b = stations.get(station)!;
    const lane = laneFor(i);
    const track = route(a, b, lane);
    const key = i + station;
    if (!traffic.has(key)) {
      cx.globalAlpha = age < FLIGHT_MS ? 1 : 0.52;
      path(track, repo.color, 3);
      cx.globalAlpha = 1;
      traffic.add(key);
    }
    if (!still && age < FLIGHT_MS && !card.blocked && station !== "dock") {
      parcel(track, age / FLIGHT_MS, repo.color);
    }
  }
  block(home.x, home.y, 27, 6, c.slate, c.road, c.shadow);
  block(home.x, home.y - 6, 19, 26, c.wall, c.road, c.shadow);
  windows(home.x, home.y - 4, true);
  windows(home.x, home.y - 15, true);
  block(home.x, home.y - 32, 13, 17, c.steel, c.shadow, c.slate);
  rect(c.paper, home.x, home.y - 66, 2, 18);
  rect(c.warm, home.x, home.y - 66, 10, 6);
  plate(labels.home, home.x, home.y + 31);
  factories.forEach(({ x, y }, i) => {
    const repo = repos[i]!,
      ready = repo.read.state === "ok";
    const color = ready ? repo.color : c.slate;
    block(x, y, 27, 5, c.slate, c.road, c.shadow);
    block(x, y - 6, 19, 21, ready ? c.roof : c.shadow, c.wall, c.slate);
    for (let j = -1; j <= 1; j++) {
      const u = x + j * 12,
        v = y - 34 + j * 6;
      poly(color, [u - 20, v + 9], [u + 17, v - 10], [u + 23, v - 7], [u - 14, v + 12]);
    }
    windows(x, y - 4, repo.active > 0);
    rect(c.red, x - 3, y - 65, 7, 23);
    rect(c.danger, x - 4, y - 66, 9, 4);
    if (repo.active) {
      for (let j = 0; j < 3; j++) {
        const a = (tick + j * 4) % 12;
        rect(c.steel, x + a, y - 70 - a * 2, 4 + j, 4 + j);
      }
      sprite("boss", x + 26, y + 19);
    }
    if (repo.cards.some((card) => card.blocked && !stationOf(card))) sprite("bug", x - 21, y + 9);
    plate(repo.label, x, y + 31, ready ? color : c.steel);
    hit(x, y - 5, 58, repo.id);
  });
  for (const [name, pad] of agents) {
    const { x, y, radius: r } = pad;
    const jobs = tasks.filter((t) => t.station === name);
    const agent = AGENTS.find((a) => a.art === name);
    block(x, y, r, 6, c.shadow, c.ground, c.road);
    tile(x, y - 7, r - 5, c.slate);
    block(x + 2, y - r + 8, 7, 12, c.warm, c.red, c.wall);
    rect(c.ink, x - 6, y - r - 18, 16, 12);
    rect(c.green, x - 4, y - r - 16, 12, 8);
    if (!jobs.length && agent) sprite(agent.art, x, y + 14, 1.5);
    const side = Math.ceil(Math.sqrt(jobs.length));
    const solo = jobs.length === 1;
    jobs.forEach(({ repo, card }, j) => {
      const u = (Math.floor(j / side) - (side - 1) / 2) * 27,
        v = ((j % side) - (side - 1) / 2) * 27;
      const px = x + u - v,
        py = y + (u + v) / 2 + 6;
      tile(px, py - 10, solo ? 17 : 13, repo.color);
      if (card.blocked) sprite("bug", px, py);
      else if (agent) {
        const art =
          agent.art === "claude" && card.stage === "review"
            ? "claudeReview"
            : agent.art === "cat" && card.stage === "review"
              ? "catReview"
              : agent.art;
        sprite(art, px + (solo ? 8 : 4), py - (still ? 0 : ((tick + j) % 2) * 2), solo ? 1.5 : 1);
      }
      crate(px - (solo ? 19 : 11), py + 4, repo.color);
      hit(px, py - (solo ? 16 : 8), solo ? 29 : 18, repo.id, card.pull_request);
    });
    plate(
      (name === "cat" ? "Antigravity" : (agent?.name ?? labels.other)) + (jobs.length ? " · " + jobs.length : ""),
      x,
      y + r + 6,
      jobs.length ? c.paper : c.steel,
    );
  }
  block(test.x, test.y, 28, 5, c.slate, c.road, c.shadow);
  block(test.x, test.y - 5, 22, 29, c.roof, c.steel, c.wall);
  block(test.x, test.y - 34, 24, 5, c.blue, c.blueSide, c.shadow);
  block(test.x, test.y - 39, 8, 9, c.paper, c.steel, c.roof);
  windows(test.x, test.y - 15, loads.has("test"));
  const checks = tasks.filter((t) => t.station === "test");
  checks.forEach(({ repo, card }, j) => {
    const x = test.x - 20 + (j % 4) * 13,
      y = test.y + 10 - Math.floor(j / 4) * 13;
    if (card.blocked) sprite("bug", x, y);
    else crate(x, y, repo.color);
    hit(x, y - 7, 11, repo.id, card.pull_request);
  });
  plate(labels.test + (checks.length ? " · " + checks.length : ""), test.x, test.y + 32);
  block(dock.x, dock.y, 30, 5, c.slate, c.road, c.shadow);
  tile(dock.x, dock.y - 6, 22, c.amber);
  tile(dock.x, dock.y - 6, 17, c.ink);
  rect(c.red, dock.x - 24, dock.y - 62, 6, 55);
  const flight = tasks.filter((t) => t.station === "dock" && t.age < FLIGHT_MS).sort((a, b) => a.age - b.age)[0];
  cx.save();
  const drift = flight && !still ? Math.min(1, Math.max(0, (flight.age / FLIGHT_MS - 0.32) * 3)) * 55 : 0;
  cx.translate(dock.x - 30 + drift, dock.y - 108);
  drawRocket(cx, 60, 112, still ? 0 : (flight?.age ?? 0), flight?.repo.color ?? c.steel);
  cx.restore();
  plate(
    flight ? "#" + flight.card.pull_request + " " + labels.merged : labels.dock,
    dock.x,
    dock.y + 34,
    flight ? c.green : c.paper,
  );
  if (flight) hit(dock.x, dock.y - 12, 50, flight.repo.id, flight.card.pull_request);
  cx.restore();
  return hits;
}
