import { describe, expect, open, test } from "nsh/test";
import { boardSpec, readBoardText } from "./board-text";
import { BOARD_TEXT } from "./direction-board.fixture";
import { checkDirectionGraph } from "./graph";
import { layoutDirectionGraph } from "./layout";

const OPEN = { platform: "macos", width: 1400, height: 860, colorScheme: "light" } as const;
const names = { goal: "Goal", shared: "Whole project" };

describe("direction board text", () => {
  test("gives the goal, the open matters and every entry", () => {
    const board = readBoardText(BOARD_TEXT);
    expect(board.goal).toEqual({ source: "https://example.com/goal", sentence: "Let one person steer many agents with little attention." });
    expect(board.open).toContain("P7 waits for a measurement.");
    expect(board.entries.length).toBe(10);
    expect(board.entries.find((entry) => entry.id === "P1")!.decidedBy).toBe("pm");
    expect(board.entries.find((entry) => entry.id === "P14")!.standing).toBe("assumed");
    expect(board.entries.find((entry) => entry.id === "P2")).toEqual({
      id: "P2", standing: "decided", decidedBy: "owner", parent: "M1", title: "One writer", source: "https://example.com/p2",
      sentence: "Only the PM writes. Workers read and ask the PM.",
    });
    expect(board.graphFaults).toEqual([]);
  });

  test("frames each module, and gives an open entry no edge", () => {
    const graph = checkDirectionGraph(boardSpec(readBoardText(BOARD_TEXT), names));
    expect(graph.groups).toEqual([
      { label: "Whole project", nodes: ["M3", "P1"] },
      { label: "Communication", nodes: ["M2", "P13", "P14", "P7"] },
      { label: "Contract", nodes: ["M1", "P2", "P8", "P4"] },
    ]);
    expect(graph.edges.length).toBe(9);
    expect(graph.edges.some((edge) => edge.to === "P7")).toBe(false);
  });

  test("draws the modules and their entries in text order", () => {
    const graph = checkDirectionGraph(boardSpec(readBoardText(BOARD_TEXT), names));
    const size = (width: number, height: number) => () => ({ width, height });
    const layout = layoutDirectionGraph(graph, { node: size(150, 50), edge: size(0, 0), group: size(80, 20) });
    const downward = (ids: readonly string[], y: (id: string) => number) => [...ids].sort((a, b) => y(a) - y(b));
    const modules = ["Contract", "Communication", "Whole project"];
    expect(downward([...modules].reverse(), (id) => layout.groups[graph.groups.findIndex((group) => group.label === id)]!.rect.y)).toEqual(modules);
    const box = (id: string) => layout.nodes[graph.nodes.findIndex((node) => node.id === id)]!.y;
    expect(downward(["P1", "M3", "M2", "M1"], box)).toEqual(["M1", "M2", "M3", "P1"]);
    expect(downward(["P4", "P2"], box)).toEqual(["P2", "P4"]);
  });

  test("names where the board's own graph differs from the text", () => {
    const faults = (from: string, to: string) => readBoardText(BOARD_TEXT.replace(from, to)).graphFaults;
    expect(faults("P2 --> P8", "M1 --> P8")).toEqual(["P8"]);
    expect(faults("M2 -.-> P14", "M2 --> P14")).toEqual(["P14"]);
    expect(faults('P7["P7 Retry limit"]', 'M2 --> P7["P7 Retry limit"]')).toEqual(["P7"]);
    expect(faults('"P4 Recovery"', '"P4 Memory"')).toEqual(["P4"]);
    expect(faults("flowchart LR", "sequenceDiagram")).toEqual([`line ${BOARD_TEXT.split("\n").indexOf("flowchart LR") + 1}`]);
  });

  test("refuses a text with a fault and says where it is", () => {
    const read = (from: string, to: string) => () => readBoardText(BOARD_TEXT.replace(from, to));
    expect(read("[Assumed] M2", "[Assumed] M9")).toThrow("the parent M9 of P14 is not on the board");
    expect(read("**P8** [Decided · Owner] P2", "**P4** [Decided · Owner] P2")).toThrow("the entry P4 is already on line");
    expect(read("**P2** [Decided · Owner] M1", "**P2** [Decided · Owner] P8")).toThrow("lead in a circle");
    expect(read("[Decided · PM] G", "[Decided] G")).toThrow("this is not an entry");
    expect(read("(https://example.com/m3)", "(http://example.com/m3)")).toThrow("this is not an entry");
    expect(read("## Overall v3", "## Overall")).toThrow('the section "Overall" has no version');
    expect(read("## Expansion · M1 Contract v2", "## Extra v2")).toThrow('"Extra" is not a section of a board');
    expect(read("**[Goal]", "[Goal]")).toThrow("no goal line");
    expect(() => readBoardText("")).toThrow("no goal line");
  });
});

describe("Desktop direction board", () => {
  test("shows modules, titles and standings first, and an entry's sentence and source on selection", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:direction-canvas-node-P2");
    const first = app.texts().join("\n");
    for (const text of ["Contract", "Communication", "Whole project", "One writer", "Decided · Owner", "Decided · PM", "Assumed", "Open"]) {
      expect(first).toContain(text);
    }
    expect(first).toContain("Let one person steer many agents with little attention.");
    expect(first).toContain("waits for a measurement");
    expect(first).not.toContain("Only the PM writes.");
    await app.press("label:P2, One writer, Decided · Owner");
    await app.waitFor("id:direction-entry");
    expect(app.texts().join("\n")).toContain("Only the PM writes. Workers read and ask the PM.");
    expect(app.shows("id:direction-source")).toBe(true);
    // The way up and down the board stays inside the panel.
    await app.press("id:direction-go-P8");
    expect(app.texts().join("\n")).toContain("The PM may change the board without asking, then reports.");
    await app.press("id:direction-go-P2");
    await app.press("id:direction-go-M1");
    expect(app.texts().join("\n")).toContain("Define how people write, read and challenge the board.");
    await app.press("id:direction-shown-text");
    await app.waitFor("id:direction-text");
    expect(app.shows("id:direction-canvas")).toBe(false);
  });

  test("keeps the text readable when the graph cannot be drawn, and reports a graph that differs", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:direction-canvas");
    await app.press("id:fixture-broken");
    await app.waitFor("id:direction-broken");
    expect(app.shows("id:direction-canvas")).toBe(false);
    expect(app.shows("id:direction-text")).toBe(true);
    expect(app.texts().join("\n")).toContain("the parent M9 of P14 is not on the board");
    await app.press("id:fixture-swapped");
    await app.waitFor("id:direction-differs");
    expect(app.texts().join("\n")).toContain("Check: P8");
    expect(app.shows("id:direction-canvas")).toBe(true);
  });

  test("says why there is no board, and offers no edit", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:direction-canvas");
    for (const [name, id, text] of [
      ["missing", "direction-missing", "No direction board yet"],
      ["ambiguous", "direction-ambiguous", "More than one direction board"],
      ["github", "direction-unavailable", "GitHub did not answer."],
    ] as const) {
      await app.press(`id:fixture-${name}`);
      await app.waitFor(`id:${id}`);
      expect(app.texts().join("\n")).toContain(text);
      expect(app.shows("id:direction-canvas")).toBe(false);
    }
    await app.press("id:fixture-zh");
    await app.press("id:fixture-board");
    await app.waitFor("id:direction-canvas-node-P14");
    expect(app.texts().join("\n")).toContain("假设");
  });
});
