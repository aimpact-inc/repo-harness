import { describe, expect, open, test } from "nsh/test";
import { decodeFeatureTree, findFeature, sumStates, type FeatureNeedNode } from "@rh/core/operator/feature-tree-view";
import { FEATURE_TREE } from "./feature-tree.fixture";
import { BOX_WIDTH, cancelledOf, GOAL_BOX, keptPath, layoutTree, toggleOf, type TreeView } from "./tree-layout";

const { needs } = FEATURE_TREE;
const DEEP = ["see-direction", "maps", "modules", "module"];
const view = (path: readonly string[] = [], more: Partial<TreeView> = {}): TreeView => ({ path, levels: 1, cancelled: new Set(), ...more });
const place = (own: TreeView, width = 5000, tree: readonly FeatureNeedNode[] = needs) => layoutTree(tree, own, { width, height: (node) => (node === null ? 130 : 60) });

function bounds(placed: ReturnType<typeof place>) {
  const all = [...placed.boxes.values()];
  return Math.max(...all.map((box) => box.x + box.width)) - Math.min(...all.map((box) => box.x));
}

describe("the layout of the feature tree", () => {
  test("the fixture is a tree that the page takes", () => {
    expect(decodeFeatureTree(structuredCopy(FEATURE_TREE)).needs.length).toBe(3);
    expect(sumStates(needs.flatMap((need) => need.features))).toEqual({ shipped: 4, waiting: 2, doing: 2, planned: 1, unknown: 0, cancelled: 1 });
  });

  test("begins with the goal and the needs on both sides", () => {
    const placed = place(view());
    expect([...placed.nodes.keys()]).toEqual(["many-agents", "safety", "see-direction"]);
    expect(placed.boxes.get("safety")!.x).toBeLessThan(placed.boxes.get(GOAL_BOX)!.x);
    expect(placed.boxes.get("see-direction")!.x).toBeGreaterThan(placed.boxes.get(GOAL_BOX)!.x);
    // The control stands on the outer edge.
    expect(placed.boxes.get(toggleOf("safety"))!.x).toBeLessThan(placed.boxes.get("safety")!.x);
    expect(placed.boxes.get(toggleOf("see-direction"))!.x).toBeLessThan(placed.boxes.get("see-direction")!.x + BOX_WIDTH);
  });

  test("no box covers another one, on every level and side", () => {
    for (const own of [view(), view([], { levels: 2 }), view(["many-agents"]), view(["many-agents"], { cancelled: new Set(["many-agents"]) }), ...DEEP.map((_, index) => view(DEEP.slice(0, index + 1)))]) {
      const placed = place(own);
      const all = [...placed.boxes].filter(([id]) => !id.startsWith("open:"));
      all.forEach(([id, a], index) => {
        for (const [other, b] of all.slice(index + 1)) {
          const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
          expect(apart ? "" : `${id} covers ${other}`).toBe("");
        }
      });
      for (const edge of placed.edges) expect(placed.boxes.has(edge.from) && placed.boxes.has(edge.to)).toBe(true);
    }
  });

  test("the columns far from the open end leave until the rest fits, and the deepest level stays", () => {
    // The canvas of the smallest window, without and with the conversation beside it.
    for (const width of [900, 640, 500]) {
      const placed = place(view(DEEP), width);
      expect(bounds(placed)).toBeLessThanOrEqual(width);
      expect(placed.nodes.has("callers")).toBe(true);
      expect(placed.nodes.has("module")).toBe(true);
    }
    expect(place(view(DEEP)).nodes.has("many-agents")).toBe(true);
    expect(place(view(DEEP), 640).boxes.has(GOAL_BOX)).toBe(false);
  });

  test("a cancelled need is one inactive box without descendant or active count", () => {
    const retired = {...needs[0]!,cancelled:{reason:"Reframed",disposition:"superseded" as const,source:null,removed_by:null,look_again:null},journey:[],features:[]};
    const only = [retired,...needs.slice(1)];
    const rendered = place(view([],{levels:2}),5000,only);
    expect(rendered.nodes.has(retired.id)).toBe(true);
    expect(rendered.nodes.has("dispatch")).toBe(false);
    expect(rendered.boxes.has(toggleOf(retired.id))).toBe(false);
    expect(sumStates([retired])).toEqual({shipped:0,waiting:0,doing:0,planned:0,unknown:0,cancelled:1});
  });

  test("a cancelled feature is one line until the reader opens it", () => {
    const closed = place(view(["many-agents"]));
    expect(closed.nodes.has("advisor")).toBe(false);
    expect(closed.boxes.has(cancelledOf("many-agents"))).toBe(true);
    expect(place(view(["many-agents"], { cancelled: new Set(["many-agents"]) })).nodes.has("advisor")).toBe(true);
  });

  test("a branch that the tree lost closes, and one that moved stays open", () => {
    expect(keptPath(needs, DEEP)).toEqual(DEEP);
    expect(keptPath(needs, ["see-direction", "gone"])).toEqual(["see-direction"]);
    expect(keptPath(needs, ["gone"])).toEqual([]);
    const moved = needs.map((need) => (need.id === "safety" ? { ...need, features: [...need.features, findFeature(needs, "modules")!.node as never] }
      : need.id === "see-direction" ? { ...need, features: need.features.filter((each) => each.id !== "maps") } : need));
    expect(keptPath(moved, DEEP)).toEqual(["safety", "modules", "module"]);
  });
});

describe("the feature tree on the Direction page", () => {
  const OPEN = { platform: "macos", width: 1400, height: 860, colorScheme: "light" } as const;
  const tree = async () => {
    const app = await open("../direction/Direction.fixture.tsx", OPEN);
    await app.waitFor("id:direction-canvas-node-M1");
    await app.press("id:direction-page-features");
    await app.waitFor("id:features-canvas-node-see-direction");
    return app;
  };

  test("the control opens a branch and closes its neighbour, and the path leads back", async () => {
    const app = await tree();
    expect(app.texts("id:features-totals").join(" ")).toContain("Shipped 4");
    expect(app.shows("id:direction-canvas")).toBe(false);
    await app.press("id:features-canvas-node-open:see-direction");
    await app.waitFor("id:features-canvas-node-pm-chat");
    // Opening is not pointing.
    expect(app.shows("id:pm-quote-see-direction")).toBe(false);
    expect(app.texts("id:features-journey").join(" ")).toContain("2. Tell the PM");
    for (const id of DEEP.slice(1)) await app.press(`id:features-canvas-node-open:${id}`);
    await app.waitFor("id:features-canvas-node-callers");
    await app.press("id:features-path-maps");
    await app.waitFor("id:features-canvas-node-layers");
    expect(app.shows("id:features-canvas-node-callers")).toBe(false);
    await app.press("id:features-path-top");
    await app.press("id:features-canvas-node-open:many-agents");
    await app.waitFor("id:features-canvas-node-mail");
    expect(app.shows("id:features-canvas-node-pm-chat")).toBe(false);
    await app.press("id:features-canvas-node-cancelled:many-agents");
    await app.waitFor("id:features-canvas-node-advisor");
    await app.press("id:features-canvas-node-advisor");
    await app.waitFor("id:features-inspector");
    expect(app.texts("id:features-inspector").join("\n")).toContain("Nobody asked it.");
    expect(app.shows("id:pm-quote-advisor")).toBe(false);
  });

  test("selection opens an independent inspector; only explicit quoting changes the PM draft", async () => {
    const app = await tree();
    await app.press("id:features-canvas-node-open:see-direction");
    await app.press("id:features-canvas-node-pm-chat");
    await app.waitFor("id:features-inspector");
    expect(app.shows("id:pm-quote-pm-chat")).toBe(false);
    expect(app.shows("id:features-inspector-detail")).toBe(false);
    expect(app.shows("id:pm-turn-turn-1")).toBe(false);
    await app.press("id:features-inspector-spec");
    const spec = app.texts("id:features-inspector-detail").join("\n");
    for (const expected of ["An explicit action quotes", "Unverified evidence", "matching definition", "historical definition"]) expect(spec).toContain(expected);
    await app.press("id:features-inspector-quote");
    await app.waitFor("id:pm-quote-pm-chat");
    const detail = app.texts("id:features-detail").join("\n");
    for (const text of ["See where the project goes", "In work", "An explicit action quotes", "Then its title stands above the input", "Not included: Releases"]) expect(detail).toContain(text);
    expect(app.shows("id:pm-turn-turn-1")).toBe(false);
    await app.type("id:pm-input", "This is wrong");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-turn-turn-1");
    expect(app.shows("id:pm-quote-pm-chat")).toBe(false);
  });

  test("a cross-need journey jumps to the actual target without quoting", async () => {
    const app = await tree();
    await app.press("id:features-canvas-node-open:see-direction");
    await app.press("id:features-journey-jump-guard-check-guard");
    await app.waitFor("id:features-canvas-node-guard");
    await app.waitFor("id:features-inspector");
    expect(app.texts("id:features-inspector").join(" ")).toContain("Stop a deleted file");
    expect(app.shows("id:pm-quote-guard")).toBe(false);
  });

  test("the tree needs no whiteboard, and a failed read is no empty tree", async () => {
    const app = await tree();
    await app.press("id:fixture-missing");
    await app.waitFor("id:features-canvas-node-see-direction");
    await app.press("id:features-canvas-node-see-direction");
    await app.waitFor("id:features-inspector");
    expect(app.shows("id:features-inspector-quote")).toBe(false);
    await app.press("id:fixture-github");
    await app.waitFor("id:features-unavailable");
    expect(app.texts().join("\n")).toContain("The feature tree cannot be read");
    expect(app.shows("id:features-totals")).toBe(false);
  });
});

/** NSH has no structuredClone. */
function structuredCopy(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}
