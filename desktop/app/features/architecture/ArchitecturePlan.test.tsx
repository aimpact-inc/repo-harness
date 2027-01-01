import { describe, expect, open, test } from "nsh/test";
import type { ArchitectureImpactV1, ArchitectureMapNodeV1, ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import { planAgainst, planOnMap, type EntryPlan } from "./architecture-plan";

const node = (id: string, kind = "capability", parent: string | null = null): ArchitectureMapNodeV1 => ({
  id, kind, name: id.toUpperCase(), status: "active", layer: null, parent, summary: id,
  domain: kind === "capability" ? "core" : null, namespace: null, mount: null,
});
const relation = (source: string, target: string, kind = "calls") => ({ id: `${source}-${target}-${kind}`, kind, source, target, intent: "", protocol: null });

// The plan reads the nodes and the relations of the map, and nothing else.
const MAP = {
  nodes: [node("a"), node("a.part", "component", "a"), node("b"), node("c"), node("d"), node("github", "external-system"), node("disk", "data-store")],
  relations: [relation("a.part", "b"), relation("a", "b", "reads"), relation("a", "b"), relation("c", "d"), relation("a", "a.part"), relation("b", "github")],
} as unknown as ArchitectureMapV1;

const impact = (nodes: readonly string[], cut = false): ArchitectureImpactV1 => ({
  paths: [], unowned_paths: ["notes.txt"], nodes: nodes.map((id) => ({ id, files: 1 })), dependents: [],
  dependency_coverage: "complete", flow_steps: { status: "known", reason_codes: [], items: [] },
  truncated: { paths: cut, nodes: false, relations: false, flow_steps: false, dependents: false, model: false },
});

const plan = (lands: string | null, ...meets: string[]): EntryPlan => ({ id: "P1", title: "Feature", lands, meets });

describe("an entry of the direction board on the module map", () => {
  test("marks the module of each place and lists only the relations between them", () => {
    const on = planOnMap(MAP, plan("a.part", "b", "c", "github"), null);
    expect([...on.roles]).toEqual([["a", "lands"], ["b", "meets"], ["c", "meets"], ["github", "meets"]]);
    expect(on.relations).toEqual([
      { source: "A", target: "B", kinds: ["calls", "reads"] },
      { source: "B", target: "GITHUB", kinds: ["calls"] },
    ]);
    expect(on.unconnected).toEqual(["C", "GITHUB"]);
  });

  test("names what the model or the map lacks, and calls no contact new without a home", () => {
    const on = planOnMap(MAP, plan(null, "b", "gone", "disk"), null);
    expect([...on.roles]).toEqual([["b", "meets"]]);
    expect(on.missing).toEqual(["gone"]);
    expect(on.undrawn).toEqual(["DISK"]);
    expect(on.unconnected).toEqual([]);
    expect(planOnMap(MAP, plan("gone", "b"), null).unconnected).toEqual([]);
  });

  test("finds what a pull request touches outside the plan, and claims nothing from a cut list", () => {
    const own = plan("a", "b");
    expect(planOnMap(MAP, own, impact(["a.part", "d"])).roles.get("d")).toBe("outside");
    expect(planAgainst(MAP, own, impact(["a.part", "d"]))).toEqual({ outside: ["D"], untouched: ["B"], unowned: 1, atLeast: false });
    expect(planAgainst(MAP, own, impact(["a", "b"])).outside).toEqual([]);
    expect(planAgainst(MAP, own, impact(["a"], true))).toEqual({ outside: [], untouched: null, unowned: 1, atLeast: true });
  });
});

describe("Architecture page", () => {
  test("an entry goes from the whiteboard to the map and back, and a layer ends it", async () => {
    const app = await open("../../test-entries/Batch3CEntry.tsx", { width: 1440, height: 1100 });
    const text = () => app.texts().join("\n");
    await app.press("id:switch-whiteboard");
    await app.waitFor("id:direction-canvas-node-M2");
    await app.press("id:direction-canvas-node-M2");
    await app.waitFor("id:direction-canvas-node-P13");
    await app.press("id:direction-canvas-node-P13");
    await app.press("id:direction-show-plan");
    await app.waitFor("id:arch-plan");
    expect(app.shows("id:arch-view-modules")).toBe(true);
    for (const own of ["Delivery route", "Lands here", "Operator Console → Board Engine"]) {
      expect(text()).toContain(own);
    }
    expect(app.shows("id:arch-steward-panel")).toBe(false);
    expect(app.shows("id:arch-plan-missing")).toBe(false);
    // The board names no pull request, so none is compared until the reader picks one.
    expect(app.shows("id:arch-plan-result")).toBe(false);
    await app.press("id:arch-plan-pr");
    await app.press("text:#601 Queue notices");
    await app.waitFor("id:arch-plan-result");
    expect(text()).toContain("Outside the plan, 1: State Store");
    expect(text()).toContain("In the plan, not touched: Operator Console");

    await app.press("id:arch-plan-board");
    await app.waitFor("id:direction-entry");
    expect(text()).toContain("The mailbox queues notices.");
    await app.press("id:direction-canvas-node-P14");
    await app.press("id:direction-show-plan");
    await app.waitFor("id:arch-plan-missing");
    expect(text()).toContain("Not in the architecture model: capability.gone");
    expect(text()).toContain("A new module");

    await app.press("id:arch-layer-violations");
    expect(app.shows("id:arch-plan")).toBe(false);
    expect(app.shows("id:arch-layer-summary-violations")).toBe(true);
    expect(app.shows("id:arch-steward-panel")).toBe(true);
    expect(text()).not.toContain("Lands here");
  });
});
