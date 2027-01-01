import type { AGENTS } from "./factory-agents";

export type Station = (typeof AGENTS)[number]["art"] | "other" | "test" | "dock";
export type Point = { x: number; y: number };
export type Site = Point & { radius: number };
export const PAGE_SIZE = 12;

/** Project four factories per block and leave room for the name below each platform. */
export function campusLayout(count: number, loads: ReadonlyMap<Station, number>) {
  const blocks = Math.ceil(count / 4);
  const radius = (name: Station) => Math.max(27, 5 + Math.ceil(Math.sqrt(loads.get(name) ?? 0)) * 14);
  const names: Station[] = ["codex", "claude", "pi", "cat"];
  if (loads.has("other")) names.push("other");
  const largest = Math.max(...names.map(radius));
  const span = Math.max(122, 4 * largest);
  const gap = 140;
  const extent = Math.max(1.5 * gap, ((names.length - 1) * span) / 2);
  const base = extent + 76;
  const site = (u: number, v: number, r = 27): Site => ({ x: base + u - v, y: 96 + (extent + u + v) / 2, radius: r });
  const home = site(0, 0);
  const factories = Array.from({ length: count }, (_, index) => {
    const row = count <= 4 ? index - (count - 1) / 2 : [-0.5, 0.5, -1.5, 1.5][index % 4]!;
    return site(148 * (1 + Math.floor(index / 4)), row * gap);
  });
  const aisle = 148 * blocks + 94 + 2 * largest;
  const stations = new Map<Station, Site>();
  names.forEach((name, i) => stations.set(name, site(aisle, (i - (names.length - 1) / 2) * span, radius(name))));
  const end = aisle + 2 * largest + 100;
  stations.set("test", site(end, -100, 28));
  stations.set("dock", site(end, 100, 30));
  const sites = [home, ...factories, ...stations.values()];
  const left = Math.min(...sites.map((s) => s.x - s.radius * 2)) - 18;
  const top = Math.min(...sites.map((s) => s.y - s.radius)) - 62;
  for (const point of sites) {
    point.x -= left;
    point.y -= top;
  }
  return {
    home,
    factories,
    stations,
    width: Math.max(...sites.map((s) => s.x + s.radius * 2)) + 24,
    height: Math.max(...sites.map((s) => s.y + s.radius)) + 44,
  };
}
