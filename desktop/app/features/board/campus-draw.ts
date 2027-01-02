import type { CanvasRenderingContext2D } from "nsh";
import { campus as c } from "../../theme/campus";
import { campusPainter, campusTransform } from "./campus-paint";
import { campusLayout, type Point, type Station } from "./campus-layout";
import { stationOf, type CampusScene } from "./campus-model";
import { drawRocket, FLIGHT_MS } from "./MergeRocket";
import { AGENTS, agentOf, platformName } from "./factory-agents";

export type CampusHit = Point & { radius: number; id: string; pr?: number };
/** A worker whose recorded start names no pull request. `repo` is the index of its project. */
export type CampusWorker = { readonly id: string; readonly repo: number; readonly agent: string | null; readonly since: number };
type Frame = {
  repos: readonly CampusScene[];
  workers?: readonly CampusWorker[];
  /** The projects, by index, that wait for the owner. Their PM stands at the owner's door. */
  waits?: readonly number[];
  at: number;
  /** How long ago a moment was, in the time of the animation. Without it, the time of the day is the time of the animation. */
  age?: (since: number, repo: string, pull: number | null) => number;
  still: boolean;
  zoom: number;
  pan: Point;
  density: number;
  labels: { home: string; test: string; dock: string; other: string; merged: string };
};

export function drawCampus(cx: CanvasRenderingContext2D, width: number, height: number, frame: Frame) {
  const { repos, at, still, density, labels } = frame;
  const ageOf = frame.age ?? ((since: number) => at - since);
  const loads = new Map<Station, number>();
  const workers = (frame.workers ?? []).map((worker) => {
    const station: Station = agentOf(worker.agent)?.art ?? "other";
    loads.set(station, (loads.get(station) ?? 0) + 1);
    return { ...worker, station, age: ageOf(worker.since, repos[worker.repo]!.id, null) };
  });
  const tasks = repos.flatMap((repo, i) =>
    repo.cards.map((card) => {
      const station = stationOf(card);
      if (station) loads.set(station, (loads.get(station) ?? 0) + 1);
      return { repo, i, card, station, age: ageOf(Date.parse(card.since), repo.id, card.pull_request) };
    }),
  );
  const layout = campusLayout(repos.length, loads);
  const { factories, stations, home } = layout;
  const {scale,tx,ty}=campusTransform(width,height,layout,frame.zoom,frame.pan);
  const hits: CampusHit[] = [];
  const tick = still ? 0 : Math.floor(at / 180000);
  cx.fillStyle = c.night;
  cx.fillRect(0, 0, width, height);
  if (!repos.length || scale <= 0) return hits;
  cx.save();
  cx.translate(tx, ty);
  cx.scale(scale, scale);
  const {rect,poly,tile,block,sprite,plate,route,path,windows,backdrop}=campusPainter(cx,{scale,tx,ty,density,home});
  function hit(x: number, y: number, radius: number, id: string, pr?: number) {
    hits.push({ x: tx + x * scale, y: ty + y * scale, radius: radius * scale, id, pr });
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
  backdrop(layout.width,layout.height);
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
  const trips = [
    ...tasks.flatMap(({ repo, i, station, card, age }) =>
      station && repo.day !== null && Date.parse(card.since) >= Date.parse(repo.day.from)
        ? [{ repo, i, station, age, moves: !card.blocked && station !== "dock" }] : []),
    ...workers.map(({ repo, station, age }) => ({ repo: repos[repo]!, i: repo, station, age, moves: true })),
  ];
  for (const { repo, i, station, age, moves } of trips) {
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
    if (!still && age < FLIGHT_MS && moves) {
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
  // A PM at the owner's door is not in its own yard.
  const callers = (frame.waits ?? []).slice(0, 3);
  callers.forEach((index, j) => {
    const x = home.x + 26 + j * 24,
      y = home.y + 24 + j * 12;
    tile(x, y - 3, 11, repos[index]?.color ?? c.amber);
    sprite("boss", x, y);
  });
  plate(labels.home, home.x, home.y + 31, frame.waits?.length ? c.amber : c.paper);
  factories.forEach(({ x, y }, i) => {
    const repo = repos[i]!,
      ready = repo.day !== null;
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
      if (!callers.includes(i)) sprite("boss", x + 26, y + 19);
    }
    // Work whose agent no record names stays in the yard of its project.
    const yard = repo.cards.filter((card) => !stationOf(card));
    yard.slice(0, 4).forEach((card, j) => crate(x - 46 + (j % 2) * 15 - (j >> 1) * 8, y + 4 + (j % 2) * 8 + (j >> 1) * 8, repo.color));
    if (yard.some((card) => card.blocked)) sprite("bug", x - 21, y + 9);
    plate(repo.label, x, y + 31, ready ? color : c.steel);
    hit(x, y - 5, 58, repo.id);
  });
  for (const [name, pad] of agents) {
    const { x, y, radius: r } = pad;
    const jobs = [
      ...tasks.flatMap((t) => t.station === name ? [{ repo: t.repo, card: t.card }] : []),
      ...workers.flatMap((w) => w.station === name ? [{ repo: repos[w.repo]!, card: null }] : []),
    ];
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
      if (card?.blocked) sprite("bug", px, py);
      else if (agent) {
        const art =
          agent.art === "claude" && card?.stage === "review"
            ? "claudeReview"
            : agent.art === "cat" && card?.stage === "review"
              ? "catReview"
              : agent.art;
        sprite(art, px + (solo ? 8 : 4), py - (still ? 0 : ((tick + j) % 2) * 2), solo ? 1.5 : 1);
      }
      crate(px - (solo ? 19 : 11), py + 4, repo.color);
      hit(px, py - (solo ? 16 : 8), solo ? 29 : 18, repo.id, card?.pull_request);
    });
    plate(
      (agent ? platformName(agent) : labels.other) + (jobs.length ? " · " + jobs.length : ""),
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
