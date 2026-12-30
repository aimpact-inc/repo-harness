import { describe, expect, test } from "nsh/test";
import type { Point } from "nsh";
import { checkDirectionGraph, type DirectionGraph, type DirectionGroup, type DirectionNode, type DirectionSpec } from "./graph";
import { layoutDirectionGraph, type DirectionLayout, type Rect, type Size } from "./layout";

type Link = readonly [from: string, to: string, label?: string];

/** Labels are the ids, unless `labels` has another. */
function graph(direction: DirectionSpec["direction"], ids: string, links: readonly Link[], groups: readonly DirectionGroup[] = [], labels: Record<string, string> = {}) {
  return checkDirectionGraph({
    direction,
    nodes: ids.split(" ").map(id => ({ id, label: labels[id] ?? id })),
    edges: links.map(([from, to, label]) => ({ from, to, ...(label && { label }) })),
    groups,
  });
}

/** Boxes as wide as their labels. */
function place(own: DirectionGraph, room?: Size): DirectionLayout {
  const size = (text: string) => ({ width: 20 + 10 * text.length, height: 30 });
  return layoutDirectionGraph(own, {
    node: index => size(own.nodes[index]!.label),
    edge: index => size(own.edges[index]!.label!),
    group: index => size(own.groups[index]!.label),
  }, room);
}

const overlap = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const inside = (inner: Rect, outer: Rect) => inner.x >= outer.x - 1e-6 && inner.y >= outer.y - 1e-6
  && inner.x + inner.width <= outer.x + outer.width + 1e-6 && inner.y + inner.height <= outer.y + outer.height + 1e-6;

/** The runs of a line as rectangles without width or without height. */
const runs = (turns: readonly Point[]): Rect[] => turns.slice(1).map((b, index) => {
  const a = turns[index]!;
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
});
const upright = (run: Rect) => run.height > run.width;
const thick = (run: Rect): Rect => (upright(run) ? { ...run, x: run.x - 1, width: 2 } : { ...run, y: run.y - 1, height: 2 });
const onOneLine = (a: Rect, b: Rect) => upright(a) === upright(b) && overlap(thick(a), thick(b));

/** The last piece of a line, which its arrow needs clear. */
const arrival = (turns: readonly Point[]): Rect => {
  const [from, tip] = [turns.at(-2)!, turns.at(-1)!];
  const reach = (a: number, b: number) => b + Math.sign(a - b) * Math.min(Math.abs(a - b), 12);
  return runs([{ x: reach(from.x, tip.x), y: reach(from.y, tip.y) }, tip])[0]!;
};

/** How often two lines cross. */
const crossings = (layout: DirectionLayout) => layout.edges.reduce((all, edge, a) => all + layout.edges.slice(a + 1).reduce((own, other) =>
  own + runs(edge.turns).reduce((sum, run) => sum + runs(other.turns).filter(next => overlap(run, next)).length, 0), 0), 0);

/** What is wrong with a layout, in words. */
function faults(own: DirectionGraph, layout: DirectionLayout): string[] {
  const found: string[] = [];
  const check = (fault: boolean, text: string) => { if (fault) found.push(text); };
  const board = { x: 0, y: 0, ...layout.size };
  layout.nodes.forEach((rect, a) => {
    check(!inside(rect, board), `node ${a} is off the board`);
    layout.nodes.slice(a + 1).forEach((other, b) => check(overlap(rect, other), `nodes ${a} and ${a + 1 + b} overlap`));
  });
  layout.edges.forEach((edge, a) => {
    for (const run of runs(edge.turns)) {
      check(run.width > 1e-6 && run.height > 1e-6, `edge ${a} slants`);
      layout.nodes.forEach((rect, node) => check(overlap(run, rect), `edge ${a} runs through node ${node}`));
      layout.edges.forEach((other, b) => {
        if (b > a) check(runs(other.turns).some(next => onOneLine(run, next)), `edges ${a} and ${b} lie on one another`);
        if (b !== a) check(overlap(run, arrival(other.turns)), `edge ${a} runs across the arrow of ${b}`);
        if (b !== a && other.label) check(overlap(run, other.label), `edge ${a} runs through the label of ${b}`);
      });
      layout.groups.forEach((group, index) => {
        const { x, y, width, height } = group.rect;
        const sides = [{ x, y, width: 0, height }, { x: x + width, y, width: 0, height }, { x, y, width, height: 0 }, { x, y: y + height, width, height: 0 }];
        check(overlap(run, group.label), `edge ${a} runs through the title of group ${index}`);
        check(sides.some(side => onOneLine(run, side)), `edge ${a} runs on the frame of group ${index}`);
      });
    }
    if (edge.label) layout.nodes.forEach((rect, node) => check(overlap(edge.label!, rect), `the label of edge ${a} is on node ${node}`));
  });
  layout.groups.forEach((group, index) => {
    check(!inside(group.label, group.rect), `the title of group ${index} is outside its frame`);
    layout.nodes.forEach((rect, node) => {
      const held = own.groupOf[node] === index;
      check(held ? !inside(rect, group.rect) : overlap(rect, group.rect), `node ${node} is on the wrong side of the frame of group ${index}`);
      check(held && overlap(rect, group.label), `node ${node} is on the title of group ${index}`);
    });
    layout.groups.slice(index + 1).forEach(other => check(overlap(group.rect, other.rect), `the frame of group ${index} overlaps another`));
    layout.edges.forEach((edge, a) => {
      if (!edge.label) return;
      const within = inside(edge.label, group.rect);
      check(!within && overlap(edge.label, group.rect), `the label of edge ${a} is on the frame of group ${index}`);
      check(!within && own.links[a]!.every(node => own.groupOf[node] === index), `the label of edge ${a} left group ${index}`);
    });
  });
  return found;
}

describe("direction graph layout", () => {
  for (const direction of ["down", "right"] as const) {
    const along = direction === "down" ? "y" : "x";

    test(`edges lead ${direction} and their labels stay clear`, () => {
      const own = graph(direction, "report same write review", [["report", "same"], ["same", "write", "yes"], ["same", "review", "no"], ["review", "write"]]);
      const layout = place(own);
      expect(faults(own, layout)).toEqual([]);
      expect(layout.edges.map(edge => edge.label !== undefined)).toEqual([false, true, true, false]);
      own.links.forEach(([from, to], link) => {
        expect(layout.nodes[to]![along]).toBeGreaterThan(layout.nodes[from]![along]);
        expect(layout.edges[link]!.arrow[1]).toEqual(layout.edges[link]!.turns.at(-1)!);
      });
    });

    test(`loops, repeated edges, separate parts and edges that change places keep apart (${direction})`, () => {
      const loops = graph(direction, "a b c alone", [["a", "b"], ["a", "b", "again"], ["b", "c"], ["c", "a"], ["b", "b"]]);
      const swaps = graph(direction, "a b c d", [["a", "c"], ["a", "d"], ["b", "c"], ["b", "d"], ["d", "a"]]);
      for (const own of [loops, swaps]) expect(faults(own, place(own))).toEqual([]);
    });

    test(`a chart without frames has no crossing that another order takes away (${direction})`, () => {
      const square = graph(direction, "a b c d", [["d", "c"], ["b", "a"], ["b", "c"], ["d", "a"]]);
      const loop = graph(direction, "a b c d e f g", [
        ["a", "c"], ["g", "e"], ["f", "a"], ["d", "a"], ["c", "b"], ["f", "g"], ["e", "f"], ["d", "e"], ["d", "c"], ["a", "b"], ["e", "d"],
      ]);
      for (const [own, least] of [[square, 1], [loop, 0]] as const) {
        const layout = place(own);
        expect(faults(own, layout)).toEqual([]);
        expect(crossings(layout)).toBe(least);
        expect(place(own)).toEqual(layout);
      }
    });

    test(`nodes that join the same ones keep the order of the graph (${direction})`, () => {
      const own = graph(direction, "e a c b d x", [["e", "x"], ["a", "x"], ["c", "x"], ["b", "x"], ["d", "x"]]);
      const layout = place(own);
      const across = layout.nodes.slice(0, 5).map(rect => rect[along === "y" ? "x" : "y"]);
      expect(across).toEqual([...across].sort((a, b) => a - b));
      expect(faults(own, layout)).toEqual([]);
      expect(crossings(layout)).toBe(0);
    });

    test(`a chart fills its room, and no line that leads ${direction} turns back`, () => {
      // Every node joins the next two, so each needs a row of its own.
      const ids = [..."abcdefgh"];
      const links = ids.flatMap((id, at) => ids.slice(at + 1, at + 3).map((next): Link => [id, next]));
      const own = graph(direction, ids.join(" "), links, [], Object.fromEntries(ids.map(id => [id, `module ${id}`])));
      const room = { width: 600, height: 300 };
      const zoom = ({ size }: DirectionLayout) => Math.min(1, room.width / size.width, room.height / size.height);
      const [plain, filled] = [place(own), place(own, room)];
      expect(faults(own, filled)).toEqual([]);
      expect(place(own, room)).toEqual(filled);
      expect(zoom(filled)).toBeGreaterThan(zoom(plain));
      const middle = (rect: Rect) => rect[along] + rect[along === "y" ? "height" : "width"] / 2;
      const rows = own.links.map(([from, to]) => middle(filled.nodes[to]!) - middle(filled.nodes[from]!));
      expect(Math.min(...rows)).toBeGreaterThan(-0.001);
      // At least one line joins two boxes side by side, straight across.
      const beside = filled.edges.filter((_, link) => Math.abs(rows[link]!) < 0.001);
      expect(beside.length).toBeGreaterThan(0);
      expect(beside.every(edge => edge.turns.length === 2)).toBe(true);
    });

    // One test for each chart: the script engine cuts off a call that runs for 2 s.
    let seed = 5;
    const pick = (count: number) => Math.floor((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 * count);
    const random = (nodes: number, links: number): DirectionGraph => {
      const ids = Array.from({ length: nodes }, (_, at) => `n${at}`);
      const drawn = graph(direction, ids.join(" "), Array.from({ length: links }, (): Link => [ids[pick(nodes)]!, ids[pick(nodes)]!]));
      return { ...drawn, edges: drawn.edges.map(edge => ({ ...edge, both: pick(3) === 0 })) };
    };
    for (let chart = 1; chart <= 12; chart++) {
      const nodes = 4 + pick(7);
      const own = random(nodes, nodes + pick(nodes));
      test(`chart ${chart} of many in a room keeps its lines apart (${direction})`, () => {
        expect(faults(own, place(own, { width: 420, height: 260 }))).toEqual([]);
      });
    }

    for (const nodes of [45, 60]) {
      const own = random(nodes, Math.min(80, Math.floor(nodes * 1.5)));
      test(`a chart of ${nodes} boxes has a layout before the script engine cuts it off (${direction})`, () => {
        expect(place(own, { width: 1032, height: 644 }).nodes.length).toBe(nodes);
      });
    }

    test(`a frame holds its own nodes and no other (${direction})`, () => {
      const engine = graph(direction, "agent import fonts model layout list canvas word alone", [
        ["agent", "model"], ["import", "model"], ["fonts", "layout"], ["model", "layout"], ["layout", "list", "gives"],
        ["list", "canvas"], ["model", "word"], ["canvas", "agent"],
      ], [
        { label: "Engine", nodes: ["fonts", "model", "layout", "list"] },
        { label: "A title that is wider than its node", nodes: ["alone"] },
      ], { alone: "x" });
      // An edge leaves the group beside a box that is narrower than the labels.
      const leaving = graph(direction, "a b d c", [["a", "b"], ["b", "d", "differs"], ["b", "c", "agrees"], ["d", "c"], ["d", "d", "again"]],
        [{ label: "Check", nodes: ["b", "d"] }], { b: "?", d: "review" });
      for (const own of [engine, leaving]) {
        const layout = place(own);
        expect(faults(own, layout)).toEqual([]);
        expect(place(own)).toEqual(layout);
      }
    });

    test(`a direction board is framed by module (${direction})`, () => {
      const own = graph(direction, "G M1 M2 M3 P1 P6 P12 P2 P2a P2b P8 P15 P3 P4 P5 P11 P13 P14", [
        ["G", "M1"], ["G", "M2"], ["G", "M3"], ["G", "P1"], ["G", "P6"], ["G", "P12"], ["M1", "P2"], ["P2", "P2a"], ["P2", "P2b"],
        ["P2", "P8"], ["P2", "P15"], ["M1", "P3"], ["M1", "P4"], ["P4", "P5"], ["M1", "P11"], ["M2", "P13"], ["M2", "P14"],
      ], [
        { label: "Contract", nodes: ["M1", "P2", "P2a", "P2b", "P8", "P15", "P3", "P4", "P5", "P11"] },
        { label: "Communication", nodes: ["M2", "P13", "P14"] },
        { label: "View", nodes: ["M3"] },
        { label: "Everywhere", nodes: ["P1", "P6", "P12"] },
      ], {
        G: "Goal", M1: "M1 Contract", M2: "M2 Communication", M3: "M3 View component", P1: "P1 Portability", P6: "P6 Read on change",
        P12: "P12 ArchCtx", P13: "P13 Delivery route", P14: "P14 Manual trial",
      });
      const layout = place(own);
      expect(layout.groups.length).toBe(4);
      expect(faults(own, layout)).toEqual([]);
    });
  }

  test("a part without a size is refused", () => {
    const own = graph("down", "a", []);
    expect(() => layoutDirectionGraph(own, { node: () => ({ width: NaN, height: 30 }), edge: () => ({ width: 1, height: 1 }), group: () => ({ width: 1, height: 1 }) }))
      .toThrow("nodes[0] has no size");
  });
});

describe("direction graph check", () => {
  const check = (spec: Partial<DirectionSpec>) => () => checkDirectionGraph({ direction: "right", nodes: [{ id: "a", label: "A" }], edges: [], groups: [], ...spec });
  const entry = (own: Partial<DirectionNode>) => check({ nodes: [{ id: "P1", label: "Portability", source: "https://example.com/p1", ...own }] });

  test("an entry keeps its standing, its decider and its source", () => {
    const own = entry({ standing: "decided", decidedBy: "pm" })();
    expect(own.nodes[0]).toEqual({ id: "P1", label: "Portability", source: "https://example.com/p1", standing: "decided", decidedBy: "pm" });
    for (const standing of ["assumed", "open"] as const) expect(entry({ standing })().nodes[0]!.standing).toBe(standing);
  });

  test("a standing that the board rules do not allow is refused", () => {
    expect(entry({ standing: "decided" })).toThrow("is decided and names no decider");
    expect(entry({ standing: "assumed", decidedBy: "owner" })).toThrow("names a decider and is not decided");
    expect(entry({ standing: "open", source: undefined })).toThrow("has a standing and no source");
    expect(entry({ standing: "Decided" as "decided" })).toThrow("unknown standing");
    expect(entry({ standing: "decided", decidedBy: "worker" as "pm" })).toThrow("unknown decider");
  });

  test("the error names what is wrong", () => {
    const [a, b] = [{ id: "a", label: "A" }, { id: "b", label: "B" }];
    expect(check({ nodes: [] })).toThrow("1 to 60 nodes");
    expect(check({ nodes: [a, a] })).toThrow('node id "a" appears twice');
    expect(check({ nodes: [{ id: "a", label: " " }] })).toThrow('node "a" has no label');
    expect(check({ edges: [{ from: "a", to: "z" }] })).toThrow('edges[0].to names "z"');
    expect(check({ groups: [{ label: "g", nodes: [] }] })).toThrow("groups[0] has no nodes");
    expect(check({ groups: [{ label: "g", nodes: ["z"] }] })).toThrow('groups[0].nodes names "z"');
    expect(check({ nodes: [a, b], groups: [{ label: "g", nodes: ["a", "b"] }, { label: "h", nodes: ["a"] }] })).toThrow('node "a" twice');
  });
});
