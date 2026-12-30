import { describe, expect, open, test } from "nsh/test";
import type { ArchitectureMapNodeV1, ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import { EXTERNALS, layoutModules, markUndeclared, moduleOf } from "./architecture-modules-layout";
import { layoutArchitectureMap } from "./architecture-map-layout";
import type { PlacedScene, SceneBox } from "./architecture-scene";
import { runtimePlacement } from "./architecture-runtime";
import { layoutTopology } from "./architecture-topology-layout";
import { layoutModuleGraph } from "./module-graph-layout";

const node = (id: string, domain: string | null, kind = "capability", parent: string | null = null): ArchitectureMapNodeV1 => ({
  id, kind, name: id.toUpperCase(), status: "active", layer: null, parent, summary: id, domain, namespace: null, mount: null,
});

const DOMAINS = ["one", "two", "three", "four", "five", "six"];
const id = (domain: string, index: number) => `${domain}.${index}`;

/** Six domains of three modules where nearly every domain uses every other one, as in the model of repo-harness. */
function denseMap(counts: boolean): ArchitectureMapV1 {
  const pairs: [string, string][] = DOMAINS.flatMap((from, a) => DOMAINS.flatMap((to, b) =>
    from === to || (a + b) % 5 === 4 ? [] : [[id(from, b % 3), id(to, a % 3)] as [string, string]]));
  pairs.push(["one.0.part", "github"], ["claude", "two.1"], ["one.0", "one.1"]);
  return {
    nodes: [
      ...DOMAINS.flatMap((domain) => [0, 1, 2].map((index) => node(id(domain, index), domain))),
      node("one.0.part", null, "component", "one.0"), node("github", null, "external-system"), node("claude", null, "external-system"), node("idle", null, "external-system"),
    ],
    relations: pairs.map(([source, target]) => ({ id: `${source}-${target}`, kind: "calls", source, target, intent: "", protocol: null })),
    dependencies: counts
      ? { state: "ok", edges: pairs.slice(0, -3).map(([source, target], index) => ({ source, target, imports: index + 1 })) }
      : { state: "unavailable", reason: "code_facts_unavailable" },
  } as unknown as ArchitectureMapV1;
}

const box = (scene: PlacedScene, own: string) => scene.boxes.find((each) => each.id === own)!;

/** Every line runs straight along one axis apart from its small corners, inside the canvas and through no box. */
function expectClear(scene: PlacedScene) {
  const top = scene.boxes.filter((each) => each.parent === null);
  const apart = (a: SceneBox, b: SceneBox) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
  top.forEach((a, index) => top.slice(index + 1).forEach((b) => expect(apart(a, b)).toBe(true)));
  for (const route of scene.routes) {
    route.points.forEach((to, index) => {
      expect(to.x >= 0 && to.y >= 0 && to.x <= scene.extent.width && to.y <= scene.extent.height).toBe(true);
      const from = route.points[index - 1];
      if (from === undefined) return;
      expect(Math.min(Math.abs(from.x - to.x), Math.abs(from.y - to.y))).toBeLessThan(0.2);
      const through = top.filter((each) =>
        Math.max(from.x, to.x) > each.x + 0.5 && Math.min(from.x, to.x) < each.x + each.width - 0.5
        && Math.max(from.y, to.y) > each.y + 0.5 && Math.min(from.y, to.y) < each.y + each.height - 0.5);
      expect(through.map((each) => each.id)).toEqual([]);
    });
  }
}

describe("the module map", () => {
  test("draws one line for each pair of domains, clear of every box", () => {
    const { scene } = layoutModules(denseMap(true));
    expectClear(scene);
    const pairs = scene.routes.map((route) => [route.source, route.target].sort().join(" "));
    expect(new Set(pairs).size).toBe(pairs.length);
    expect(scene.routes.some((route) => route.arrows.start)).toBe(true);
    // Both directions of the external systems are one line for each domain, and the one that nothing uses stays in the frame.
    expect(pairs.filter((pair) => pair.includes(EXTERNALS)).length).toBe(2);
    expect(box(scene, "idle").parent).toBe(EXTERNALS);
  });

  test("fills the room of its canvas, with every line still there", () => {
    const room = { width: 1000, height: 600 };
    const zoom = ({ extent }: PlacedScene) => Math.min(1, room.width / extent.width, room.height / extent.height);
    const [plain, filled] = [layoutModules(denseMap(true)).scene, layoutModules(denseMap(true), null, room).scene];
    expectClear(filled);
    expect(zoom(filled)).toBeGreaterThan(zoom(plain) * 1.1);
    const lines = (scene: PlacedScene) => scene.routes.map((route) => [route.id, route.arrows, route.width]);
    expect(lines(filled)).toEqual(lines(plain));
  });

  test("has the same lines and places without import counts", () => {
    const [counted, uncounted] = [layoutModules(denseMap(true)).scene, layoutModules(denseMap(false)).scene];
    expect(uncounted.boxes).toEqual(counted.boxes);
    expect(uncounted.routes.map((route) => route.points)).toEqual(counted.routes.map((route) => route.points));
    expect(new Set(uncounted.routes.map((route) => route.width))).toEqual(new Set([1]));
  });

  test("the focus shows a module with its parts between what uses it and what it uses", () => {
    const map = denseMap(false);
    expect(moduleOf(map, "one.0.part")).toBe("one.0");
    expect(moduleOf(map, "github")).toBe("github");
    expect(moduleOf(map, null)).toBe(null);
    const { scene, neighbours } = layoutModules(map, "one.0");
    expectClear(scene);
    const middle = box(scene, "one.0");
    expect(box(scene, "one.0.part").parent).toBe("one.0");
    expect(neighbours.get("github")).toBe("out");
    expect(new Set(neighbours.values()).size).toBeGreaterThan(1);
    for (const [other, neighbour] of neighbours) {
      const card = box(scene, other);
      if (neighbour === "in") expect(card.x + card.width).toBeLessThan(middle.x);
      else expect(card.x).toBeGreaterThan(middle.x + middle.width);
    }
    const cards = scene.boxes.filter((each) => each.parent !== null && each.parent !== "one.0").map((each) => each.id);
    expect(cards.sort()).toEqual([...neighbours.keys()].sort());
    // An external system has the same view, from its side.
    expect([...layoutModules(map, "github").neighbours]).toEqual([["one.0", "in"]]);
  });

  test("an undeclared import marks its line with its own direction, or the two cards inside one domain", () => {
    const layout = layoutModules(denseMap(true));
    const line = layout.scene.routes.find((route) => route.arrows.start)!;
    const [from, to] = [line.source, line.target].map((frame) => layout.frames.get(frame)!.nodes[0]!.id) as [string, string];
    const marked = markUndeclared(layout, [{ source: to, target: from }, { source: "one.0", target: "one.1" }]);
    const own = marked.scene.routes.filter((route) => route.kind === "undeclared");
    expect(own.map((route) => [route.id, route.arrows])).toEqual([[line.id, { start: true, end: false }]]);
    expect([...marked.cards]).toEqual([["one.0", "out"], ["one.1", "in"]]);

    const focus = markUndeclared(layoutModules(denseMap(true), "one.0"), [{ source: "one.0", target: "one.1" }, { source: "two.0", target: "three.0" }]);
    expect(focus.scene.routes.filter((route) => route.kind === "undeclared").length).toBe(1);
    expect([...focus.cards]).toEqual([["one.1", "in"]]);
  });
});

test("a history map joins both directions of one kind and puts loose modules in rows below", () => {
  const nodes = [..."abcdefghijkl"].map((own) => ({ id: own, kind: "capability", name: own, parent: null }));
  const link = (source: string, target: string, kind: string) => ({ id: source + target + kind, kind, source, target });
  const scene = layoutArchitectureMap({ nodes, relations: [link("a", "b", "relation"), link("b", "a", "relation"), link("b", "a", "removed")] });
  expectClear(scene);
  expect(scene.routes.map((route) => [route.kind, route.arrows.start, route.dashed])).toEqual([["relation", true, false], ["removed", false, true]]);
  const loose = scene.boxes.slice(2);
  expect(Math.min(...loose.map((each) => each.y))).toBeGreaterThan(Math.max(...scene.boxes.slice(0, 2).map((each) => each.y + each.height)));
  expect(scene.extent.width).toBeLessThan(1200);
  expect(new Set(loose.map((each) => each.y)).size).toBe(2);
});

test("the graph of one module has one line for each neighbour, callers on the left", () => {
  const card = (own: string, role: "center" | "child" | "caller" | "callee") => ({ id: own, kind: "capability", name: own, role });
  const edge = (source: string, target: string, relation_kind: string) => ({ source, target, relation_kind, intent: "", direction: "directed" as const });
  const { scene, kinds } = layoutModuleGraph({
    center: "m",
    nodes: [card("a", "caller"), card("b", "caller"), card("m", "center"), card("m.x", "child"), card("m.y", "child"), card("z", "callee"),
      { id: "more", kind: "group", role: "callee", count: 2, members: [] }],
    edges: [edge("a", "m.x", "calls"), edge("m.y", "a", "reads"), edge("b", "m", "calls"), edge("m.x", "m.y", "calls"), edge("m", "z", "calls"), edge("m.x", "z", "writes"), edge("m", "more", "calls")],
  });
  expectClear(scene);
  expect(scene.routes.map((route) => [route.id, route.arrows.start])).toEqual([["a->m", true], ["b->m", false], ["m->z", false], ["m->more", false]]);
  expect(kinds.get("z")).toEqual(["calls", "writes"]);
  expect(box(scene, "m.y").parent).toBe("m");
  expect(box(scene, "a").y).toBeLessThan(box(scene, "b").y);
  const middle = box(scene, "m");
  for (const own of ["a", "b"]) expect(box(scene, own).x + 200).toBeLessThan(middle.x);
  for (const own of ["z", "more"]) expect(box(scene, own).x).toBeGreaterThan(middle.x + middle.width);
});

describe("Architecture page", () => {
  test("a press on a module opens its focus, and the way back shows every module", async () => {
    const app = await open("../../test-entries/Batch3CEntry.tsx", { width: 1440, height: 900 });
    await app.press("id:switch-arch");
    // The overview frames every domain; the focus has the module itself in place of its domain.
    const frame = "operator · 1";
    expect(app.shows(frame)).toBe(true);
    expect(app.shows("id:arch-modules-all")).toBe(false);
    await app.press("id:arch-canvas-node-capability.core.operator");
    expect(app.shows("id:arch-module-details")).toBe(true);
    expect(app.shows(frame)).toBe(false);
    expect(app.layout("id:arch-canvas-node-capability.core.board")!.x).toBeGreaterThan(app.layout("id:arch-canvas-node-capability.core.operator")!.x);
    await app.press("id:arch-canvas-node-capability.core.board");
    expect(app.layout("id:arch-canvas-node-capability.core.board")!.x).toBeGreaterThan(app.layout("id:arch-canvas-node-capability.core.operator")!.x);
    await app.press("id:arch-modules-all");
    expect(app.shows(frame)).toBe(true);
    expect(app.shows("id:arch-module-details")).toBe(false);
  });
});

test("the process map has one line for each pair of boxes and one stack for boxes that join the same ones", () => {
  const relation = (source: string, kind: string, target: string) => ({ id: `${source} ${kind} ${target}`, kind, source, target, intent: "", protocol: null });
  const map = {
    nodes: [
      node("cli", null, "process"), node("server", null, "process"), node("collector", null, "process"), node("github", null, "external-system"),
      node("git", null, "external-system"), node("alone", null, "external-system"), node("one.0", "one"), node("two.0", "two"),
    ],
    relations: [
      relation("one.0", "deployed-on", "cli"), relation("two.0", "deployed-on", "server"),
      relation("one.0", "calls", "two.0"), relation("cli", "spawns", "server"), relation("two.0", "publishes", "one.0"),
      relation("server", "spawns", "collector"), relation("two.0", "reads", "github"), relation("two.0", "calls", "git"),
    ],
  } as unknown as ArchitectureMapV1;
  const { scene, edges } = layoutTopology(map, runtimePlacement(map), "process", true, { width: 900, height: 500 });
  expectClear(scene);
  expect(edges.map(({ source, target, both, dashed, relations }) => [source, target, both, dashed, relations.length])).toEqual([
    // A call makes the line of a pair solid.
    ["cli", "server", true, false, 3],
    ["server", "stack:collector", false, true, 2],
    ["server", "git", false, false, 1],
  ]);
  expect(scene.boxes.filter((each) => each.parent === "stack:collector").map((each) => each.id)).toEqual(["collector", "github"]);
  // A box follows the box that holds it, and each node of the model is there once.
  scene.boxes.forEach((each, index) => expect(each.parent === null || scene.boxes.findIndex((other) => other.id === each.parent) < index).toBe(true));
  expect(new Set(scene.boxes.map((each) => each.id)).size).toBe(scene.boxes.length);
  expect(box(scene, "alone").parent).toBe(null);
});
