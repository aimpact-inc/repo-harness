import { describe, expect, open, test } from "nsh/test";
import { boardChanges, hasChanges } from "./board-changes";
import { boardSides, entriesToCheck, layoutBoard, looseEntries, openedAt, shownAt } from "./board-layout";
import { readBoardText } from "@rh/core/operator/whiteboard";
import { BOARD_TEXT, STEERED_TEXT } from "./direction-board.fixture";

const OPEN = { platform: "macos", width: 1400, height: 860, colorScheme: "light" } as const;

describe("direction board text", () => {
  test("gives the goal, the open matters and every entry", () => {
    const board = readBoardText(BOARD_TEXT);
    expect(board.goal).toEqual({ source: "https://example.com/goal", sentence: "Let one person steer many agents with little attention." });
    expect(board.pm).toBe('Session "Lead"');
    expect(board.order).toBe("The view first, then the plugin.");
    expect(board.earlier).toContain("**P5** Vector search");
    expect(board.open).toBe("- P7 waits for a measurement. See [the thread](https://example.com/thread).");
    expect(board.entries.length).toBe(11);
    expect(board.entries.find((entry) => entry.id === "P9")).toEqual({
      id: "P9", standing: "open", parent: null, title: "Second board", source: "https://example.com/p9",
      sentence: "Does a large project need two? One full board would settle it.",
    });
    expect(board.entries.find((entry) => entry.id === "P1")!.decidedBy).toBe("pm");
    expect(board.entries.find((entry) => entry.id === "P14")!.standing).toBe("assumed");
    expect(board.entries.find((entry) => entry.id === "P2")).toEqual({
      id: "P2", standing: "decided", decidedBy: "owner", parent: "M1", title: "One writer", source: "https://example.com/p2",
      sentence: "Only the PM writes. Workers read and ask the PM.",
    });
    expect(board.graphFaults).toEqual([]);
  });

  test("reads the places of an entry apart from its sentence, and refuses a line that is not clear", () => {
    const entry = (id: string) => readBoardText(BOARD_TEXT).entries.find((each) => each.id === id)!;
    expect(entry("P13").places).toEqual({ lands: "capability.core.operator", meets: ["capability.core.board"] });
    expect(entry("P13").sentence).toBe("The mailbox queues notices.");
    expect(entry("P14").places).toEqual({ lands: null, meets: ["capability.core.board", "capability.gone"] });
    expect(entry("P2").places).toBe(undefined);
    const LINE = "  Lands in `capability.core.operator`; meets `capability.core.board`.";
    const read = (line: string) => () => readBoardText(BOARD_TEXT.replace(LINE, line));
    expect(readBoardText(BOARD_TEXT.replace(LINE, "  Lands in `a.b`.")).entries.find((each) => each.id === "P13")!.places)
      .toEqual({ lands: "a.b", meets: [] });
    for (const line of ["  Lands in `a.b`", "  Lands in `a.b` and `a.c`.", "  Meets `a.b` `a.c`.", "  Lands in `a.b`; meets ."]) {
      expect(read(line)).toThrow("this does not name its places as");
    }
    expect(read("  Lands in `a.b`; meets `a.b`.")).toThrow("names a place twice");
    expect(read(`${LINE}\n${LINE}`)).toThrow("already names its places");
  });

  test("reads what is in work, what settles an open entry, and where the PM replaced a choice of the owner", () => {
    const board = readBoardText(STEERED_TEXT);
    const entry = (id: string) => board.entries.find((each) => each.id === id)!;
    expect(board.now).toEqual(["P8"]);
    expect(entry("P9").settles).toBe("one board is full.");
    expect(entry("P9").sentence).toBe("Does a large project need two? Settled when: one board is full.");
    expect(entry("P7").settles).toBe(undefined);
    expect(entriesToCheck(board).map(({ id }) => id)).toEqual(["P8", "P14"]);
    expect(readBoardText(BOARD_TEXT).now).toEqual([]);
    // The mark stands on the closed box that hides the entry.
    expect([["M1"], ["P2"], ["P8"]]).toEqual([[], ["M1"], ["M1", "P2"]].map((open) => [...shownAt(board, open, board.now)]));
    const read = (now: string) => () => readBoardText(STEERED_TEXT.replace("**Now** P8", now));
    expect(read("**Now** P99")).toThrow("P99 is not in the graph");
    expect(read("**Now** P9")).toThrow("P9 is not in the graph");
    expect(read("**Now** the plugin")).toThrow("this does not name entries as");
    expect(read("**Now** P8\n**Now** M1")).toThrow("already says what is in work");
  });

  const boardOf = (...entries: readonly string[]) =>
    readBoardText(["**Goal** Steer.", "## Overall v1", ...entries.map((entry) => {
      const [id, parent] = entry.split("<");
      return `- **${id}** [Decided · Owner] ${parent} · [${id}](https://example.com/${id}): Text.`;
    })].join("\n"));
  const measure = { box: (_id: string, depth: number) => ({ width: depth === 0 ? 240 : 160, height: depth === 0 ? 90 : 50 }) };

  test("cuts the modules once where both sides have the most equal number of entries, in text order", () => {
    const board = boardOf("A<G", "A1<A", "A2<A", "A3<A", "B<G", "C<G", "D<G", "D1<D");
    expect(boardSides(board, {})).toEqual({ A: "left", B: "right", C: "right", D: "right" });
    // Two modules are open on both sides, and the text of the real board stays whole.
    const real = readBoardText(BOARD_TEXT);
    expect(boardSides(real, {})).toEqual({ M1: "left", M2: "right", M3: "right", P1: "right" });
  });

  test("a module keeps its side when entries come and go, and a new one goes to the side with fewer entries", () => {
    const kept = { A: "left", B: "right" } as const;
    expect(boardSides(boardOf("B<G", "B1<B", "B2<B", "B3<B", "A<G"), kept)).toEqual({ A: "left", B: "right" });
    expect(boardSides(boardOf("A<G", "B<G", "B1<B", "C<G"), kept)).toEqual({ A: "left", B: "right", C: "left" });
    expect(boardSides(boardOf("B<G"), kept)).toEqual({ B: "right" });
  });

  test("opens one branch at a time beside the goal, in text order and without an overlap", () => {
    for (const board of [readBoardText(BOARD_TEXT), boardOf("A<G", "A1<A", "A2<A", "X<A1", "Y<A1", "B<G", "C<G", "C1<C")]) {
      for (const target of ["G", ...board.entries.map((entry) => entry.id)]) {
        const path = openedAt(board, target);
        const { sides, boxes, edges } = layoutBoard(board, {}, path, measure);
        const all = [...boxes];
        all.forEach(([id, a], index) => {
          for (const [other, b] of all.slice(index + 1)) {
            const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
            expect(apart ? "" : `${id} covers ${other}`).toBe("");
          }
        });
        // With two open boxes the side without the open branch leaves.
        const shown = board.entries.filter(({ id, parent }) =>
          parent === "G" ? path.length < 2 || sides[id] === sides[path[0]!] : parent !== null && path.includes(parent));
        expect([...boxes.keys()].sort()).toEqual(["G", ...shown.map(({ id }) => id)].sort());
        for (const entry of shown) {
          const [own, parent] = [boxes.get(entry.id)!, boxes.get(entry.parent!)!];
          if (sides[entry.parent === "G" ? entry.id : path[0]!] === "right") expect(own.x).toBeGreaterThan(parent.x + parent.width);
          else expect(own.x + own.width).toBeLessThan(parent.x);
          for (const later of shown.slice(shown.indexOf(entry) + 1)) {
            if (later.parent === entry.parent && boxes.get(later.id)!.x === own.x) expect(boxes.get(later.id)!.y).toBeGreaterThan(own.y);
          }
        }
        // An open entry has no edge, because nobody has settled where it leads.
        expect(edges.map((edge) => edge.to).sort()).toEqual(shown.filter((entry) => entry.standing !== "open").map((entry) => entry.id).sort());
      }
    }
  });

  test("keeps the entries without a place apart, each after the one that it hangs on", () => {
    const board = readBoardText([
      "**Goal** Steer.", "## Open & Disputed v1", "- P1 [Open] · [P1](https://example.com/1): Which one?", "- P5 [Open] · [P5](https://example.com/5): When?",
      "## Overall v1", "- **A** [Decided · Owner] G · [A](https://example.com/a): Text.",
      ...["P2<P1", "P3<P2", "P4<P1"].map((pair) => pair.split("<")).map(([id, parent]) => `- **${id}** [Assumed] ${parent} · [${id}](https://example.com/${id}): Text.`),
    ].join("\n"));
    expect(looseEntries(board).map(({ entry, depth }) => [entry.id, depth])).toEqual([["P1", 0], ["P2", 1], ["P3", 2], ["P4", 1], ["P5", 0]]);
    expect([...layoutBoard(board, {}, [], measure).boxes.keys()]).toEqual(["G", "A"]);
  });

  test("compares two texts by what a reader judges, with the changed owner decisions first", () => {
    const old = readBoardText(BOARD_TEXT);
    const read = (...edits: readonly (readonly [string, string])[]) =>
      readBoardText(edits.reduce((text, [from, to]) => text.replace(from, to), BOARD_TEXT));
    expect(hasChanges(boardChanges(old, old))).toBe(false);
    // A new link or a new version of a section is no change of direction.
    expect(hasChanges(boardChanges(old, read(["https://example.com/p13", "https://example.com/new"], ["Overall v3", "Overall v4"])))).toBe(false);
    const now = read(
      ["Keep the contract usable", "Keep the rules usable"],
      ["[Decided · Owner] P2 · [PM discretion]", "[Decided · PM] P2 · [PM discretion]"],
      ["**P14** [Assumed] M2 · [Manual trial]", "**P15** [Assumed] M2 · [Live trial]"],
      ["**Order** The view first, then the plugin.\n", ""],
    );
    const { goal, order, entries } = boardChanges(old, now);
    expect(goal).toBe(null);
    expect(order).toBe("The view first, then the plugin.");
    expect(entries.map(({ id, before, after }) => [id, before?.title ?? null, after?.title ?? null])).toEqual([
      ["P8", "PM discretion", "PM discretion"],
      ["P1", "Portability", "Portability"],
      ["P15", null, "Live trial"],
      ["P14", "Manual trial", null],
    ]);
    expect(boardChanges(now, old).order).toBe("");
    const moved = read(["## Open & Disputed v2", "**Now** M1, P14\n\n## Open & Disputed v2"]);
    expect([boardChanges(old, moved).now, boardChanges(moved, old).now, boardChanges(moved, moved).now]).toEqual(["", "M1, P14", null]);
    expect(hasChanges(boardChanges(old, moved))).toBe(true);
  });

  test("names where the board's own graph differs from the text", () => {
    const faults = (from: string, to: string) => readBoardText(BOARD_TEXT.replace(from, to)).graphFaults;
    expect(faults("P2 --> P8", "M1 --> P8")).toEqual(["P8"]);
    expect(faults("M2 -.-> P14", "M2 --> P14")).toEqual(["P14"]);
    expect(faults('P7["P7 Retry limit"]', 'M2 --> P7["P7 Retry limit"]')).toEqual(["P7"]);
    expect(faults('P9["P9 Second board"]', 'G --> P9["P9 Second board"]')).toEqual(["P9"]);
    expect(faults('  P9["P9 Second board"]\n', "")).toEqual([]);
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
    expect(read("## Expansion: M1 Contract v2", "## Extra v2")).toThrow('"Extra" is not a section of a board');
    expect(read("**P2** [Decided · Owner] M1", "**P2** [Decided · Owner]")).toThrow("the entry P2 has no parent");
    expect(read("(https://example.com/p9): Does", "(https://example.com/p9) Does")).toThrow("this is not an entry");
    expect(read("**Goal**", "Goal")).toThrow("no goal line");
    expect(() => readBoardText("")).toThrow("no goal line");
  });
});

describe("Desktop direction board", () => {
  const openBoard = async (...path: readonly string[]) => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:direction-canvas-node-M1");
    for (const id of path) {
      await app.waitFor(`id:direction-canvas-node-${id}`);
      await app.press(`id:direction-canvas-node-${id}`);
    }
    return app;
  };

  test("shows only what hangs on the goal first, and one level more with each press", async () => {
    const app = await openBoard();
    const first = app.texts().join("\n");
    for (const text of ["Contract", "Communication", "Let one person steer many agents with little attention."]) expect(first).toContain(text);
    expect(first).not.toContain("One writer");
    await app.press("id:direction-canvas-node-M1");
    await app.waitFor("label:P2, One writer, Decided · Owner");
    expect(app.shows("id:direction-canvas-node-M2")).toBe(true);
    expect(app.texts().join("\n")).not.toContain("Only the PM writes.");
    await app.press("id:direction-canvas-node-P2");
    await app.waitFor("id:direction-canvas-node-P8");
    expect(app.texts().join("\n")).toContain("Only the PM writes. Workers read and ask the PM.");
    expect(app.shows("id:direction-source")).toBe(true);
    expect(app.shows("id:direction-copy-context")).toBe(true);
    // The other side made room. A second press closes the box, and the goal leads back to the first view.
    expect(app.shows("id:direction-canvas-node-M2")).toBe(false);
    await app.press("id:direction-canvas-node-P2");
    await app.waitUntil(() => !app.shows("id:direction-canvas-node-P8"));
    expect(app.shows("id:direction-canvas-node-M2")).toBe(true);
    await app.press("id:direction-canvas-node-G");
    await app.waitUntil(() => !app.shows("id:direction-canvas-node-P2"));
    // What the graph cannot show has its own view, and a press there goes back to the graph.
    await app.press("id:direction-shown-rest");
    await app.waitFor("id:direction-earlier");
    expect(app.texts().join("\n")).toContain("waits for a measurement");
    await app.press("id:direction-go-P7");
    await app.waitFor("id:direction-canvas");
    expect(app.texts().join("\n")).toContain("How often a notice is sent again.");
    await app.press("id:direction-shown-text");
    await app.waitFor("id:direction-text");
    expect(app.shows("id:direction-canvas")).toBe(false);
  });

  test("pins an entry without a place beside the graph, and a press points at it", async () => {
    const app = await openBoard("M1");
    await app.waitFor("id:direction-pin-P9");
    expect(app.shows("id:direction-canvas-node-P9")).toBe(false);
    expect(app.texts().join("\n")).toContain("P9 · Open");
    await app.press("id:direction-pin-P9");
    await app.waitFor("id:pm-quote-P9");
    // The open branch stays.
    expect(app.shows("id:direction-canvas-node-P2")).toBe(true);
  });

  test("shows what changed since the last look until the reader has seen it", async () => {
    const app = await openBoard("M1", "P2");
    // The first look has nothing to compare.
    expect(app.shows("id:direction-changes-open")).toBe(false);
    expect(app.shows("id:direction-order")).toBe(true);
    await app.press("id:fixture-changed");
    await app.waitFor("id:direction-changes-open");
    expect(app.shows("id:direction-seen")).toBe(false);
    await app.press("id:direction-changes-open");
    await app.waitFor("id:direction-seen");
    const changed = app.texts().join("\n");
    expect(changed).toContain("Before: The view first, then the plugin.");
    expect(changed).toContain("Before: Decided · Owner · PM discretion: The PM may change the board without asking, then reports.");
    for (const id of ["P8", "P6", "P4"]) expect(app.shows(`id:direction-change-${id}`)).toBe(true);
    // A press on a change closes the list and opens the branch of the entry, which the graph marks.
    await app.press("text:P8 PM asks first");
    await app.waitFor("id:direction-canvas-node-P8");
    await app.waitUntil(() => !app.shows("id:direction-seen"));
    expect(app.texts().join("\n")).toContain("Decided · PM · changed");
    // The last look stays the first text until the reader says "seen".
    await app.press("id:fixture-board");
    await app.waitUntil(() => !app.shows("id:direction-changes-open"));
    await app.press("id:fixture-changed");
    for (const next of ["id:fixture-board", null]) {
      await app.waitFor("id:direction-changes-open");
      await app.press("id:direction-changes-open");
      await app.waitFor("id:direction-seen");
      await app.press("id:direction-seen");
      await app.waitUntil(() => !app.shows("id:direction-changes-open"));
      if (next !== null) await app.press(next);
    }
  });

  test("marks the work on a closed branch, lists what the owner has to check, and a memo says what settles it", async () => {
    const app = await openBoard();
    expect(app.texts().join("\n")).toContain("Does not say yet what settles it");
    await app.press("id:fixture-steered");
    await app.waitFor("id:direction-mark-M1");
    const shown = app.texts();
    expect(shown).toContain("Now");
    expect(shown.join("\n")).toContain("Settled when: one board is full.");
    await app.press("id:direction-check-open");
    await app.waitFor("id:direction-check-P14");
    expect(app.texts().join("\n")).toContain("The PM replaced your choice");
    await app.press("id:direction-check-P8");
    await app.waitFor("id:direction-mark-P8");
    expect(app.shows("id:direction-mark-M1")).toBe(false);
    expect(app.texts().join("\n")).toContain("Now · P8 · Decided · PM");
    await app.waitFor("id:pm-quote-P8");
  });

  test("keeps the marks of the side that a deep branch hides on the goal, which leads back to them", async () => {
    const app = await openBoard();
    await app.press("id:fixture-away");
    await app.waitFor("id:direction-mark-M2");
    expect(app.shows("id:direction-mark-G")).toBe(false);
    await app.press("id:direction-canvas-node-M1");
    await app.press("id:direction-canvas-node-P2");
    await app.waitFor("id:direction-mark-G");
    expect(app.shows("id:direction-canvas-node-M2")).toBe(false);
    expect(app.texts()).toContain("Now");
    await app.press("id:direction-canvas-node-G");
    await app.waitFor("id:direction-mark-M2");
    expect(app.shows("id:direction-mark-G")).toBe(false);
    expect(app.texts()).toContain("Now");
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

  test("adds native snapshot descriptors, removes one and sends the other without exposing source paths", async () => {
    const a={id:"00000000-0000-4000-8000-000000000010",name:"a.png",bytes:10,sha256:"sha256:"+"a".repeat(64)};
    const b={id:"00000000-0000-4000-8000-000000000011",name:"plan v2.pdf",bytes:20,sha256:"sha256:"+"b".repeat(64)};
    const app=await open("./Direction.fixture.tsx",{...OPEN,modules:{"repo-harness-native":{"OperatorHost.chooseAttachments":()=>({ok:true,cancelled:false,value:JSON.stringify([a,b])})}}});
    await app.waitFor("id:pm-attach");await app.press("id:pm-attach");
    await app.waitFor(`id:pm-remove-attachment-${b.id}`);
    await app.press(`id:pm-remove-attachment-${a.id}`);
    await app.waitUntil(()=>!app.shows(`id:pm-remove-attachment-${a.id}`));
    await app.press("id:pm-send");
    await app.waitUntil(()=>!app.shows(`id:pm-remove-attachment-${b.id}`));
    expect(app.texts().join(" ")).toContain("plan v2.pdf");
    expect(app.texts().join(" ")).not.toContain("a.png");
    expect(app.shows(`id:pm-remove-attachment-${b.id}`)).toBe(false);
  });

  test("points at the pressed boxes, sends them with the message, and marks what the PM changed", async () => {
    const app = await openBoard("M1");
    await app.waitFor("id:direction-canvas-node-P2");
    // An empty message follows the last press. A begun message collects.
    await app.press("id:direction-canvas-node-P2");
    await app.waitFor("id:pm-quote-P2");
    await app.press("id:direction-canvas-node-P8");
    await app.waitFor("id:pm-quote-P8");
    expect(app.shows("id:pm-quote-P2")).toBe(false);
    await app.type("id:pm-input", "Ask me first");
    await app.press("id:direction-canvas-node-M1");
    await app.waitFor("id:pm-quote-M1");
    expect(app.shows("id:pm-quote-P8")).toBe(true);
    expect(app.texts().join("\n")).toContain("Includes the 3 entries below it.");
    // On the way down a begun message keeps the narrowest box only.
    await app.press("id:direction-canvas-node-P2");
    await app.waitFor("id:pm-quote-P2");
    expect(app.shows("id:pm-quote-M1")).toBe(false);
    await app.press("id:pm-unquote-P2");
    await app.press("id:direction-canvas-node-M1");
    await app.waitFor("id:pm-quote-M1");
    await app.press("id:pm-unquote-M1");
    await app.waitUntil(() => !app.shows("id:pm-quote-M1"));
    await app.press("id:pm-send");
    await app.waitUntil(() => app.texts().join("\n").includes("now says that the PM asks first"));
    expect(app.shows("id:pm-quote-P8")).toBe(false);
    // The answer leads to what it changed, and a finished request says nothing of its own run.
    expect(app.texts("id:pm-result-41").join("\n")).toBe("Whiteboard");
    expect(app.texts("id:pm-turn-1").join("\n")).toContain("P8 PM asks first");
    expect(app.texts().join("\n")).not.toMatch(/Completed|Request #1|cleanup|https:\/\/github/u);
    await app.waitFor("id:direction-mark-P2");
    // The closed branch keeps its mark; reopen the current graph rather than old turn change cards.
    await app.press("id:direction-canvas-node-P2");
    await app.waitFor("label:P8, PM asks first, Decided · Owner");
    await app.press("id:direction-canvas-node-P8");
    expect(app.shows("id:direction-mark-P2")).toBe(false);
    await app.waitFor("id:pm-quote-P8");
  });

  test("keeps a refused message, admits more input while the PM runs, and preserves unknown outcomes after owner stop", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:pm-input");
    await app.type("id:pm-input", "refuse");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-failure");
    expect(app.texts().join("\n")).toContain("The message has a recognized credential.");
    await app.clear("id:pm-input");
    await app.type("id:pm-input", "wait");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-turn-1");
    expect(app.texts("id:pm-turn-1").join("\n")).toContain("wait");
    await app.waitFor("id:pm-stop");
    await app.type("id:pm-input", "second request");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-turn-2");
    expect(app.texts().join("\n")).toContain("Queued");
    await app.type("id:pm-input", "lost response");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-turn-3");
    await app.waitUntil(() => !app.shows("id:pm-admission-unknown"));
    await app.waitFor("id:pm-older");
    expect(app.texts("id:pm-first-unresolved").join("\n")).toContain("Request #1");
    await app.press("id:pm-older");
    await app.waitFor("id:pm-turn-1");
    // The running request stands in the list now, so nothing names it a second time.
    expect(app.shows("id:pm-first-unresolved")).toBe(false);
    await app.waitFor("id:pm-turn-1 >> id:pm-stop");
    await app.press("id:pm-latest");
    await app.waitFor("id:pm-turn-3");
    await app.press("id:pm-stop");
    await app.waitUntil(() => app.texts("id:pm-first-unresolved").join("\n").includes("Outcome unknown"));
    expect(app.texts("id:pm-first-unresolved").join("\n")).toContain("Owner stop recorded");
    expect(app.shows("id:pm-stop")).toBe(false);
    expect(app.texts().join("\n")).toContain("Queued");
  });

  test("names the mailbox only when it belongs to another repository", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:pm-input");
    expect(app.shows("id:pm-mailbox-route")).toBe(false);
    await app.press("id:fixture-identity-mismatch");
    await app.waitFor("id:pm-mailbox-route");
    expect(app.texts("id:pm-mailbox-route").join("\n")).toBe("Logical PM mailbox belongs to a different repository binding.");
    await app.press("id:fixture-new-mail");
    await app.waitUntil(()=>!app.shows("id:pm-mailbox-route"));
  });

  test("shows retained verified evidence without an invented reply after conversation retirement", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:pm-input");
    await app.type("id:pm-input", "retired fixture");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-retired-conversation");
    const texts = app.texts("id:pm-turn-1").join("\n");
    expect(texts).toContain("Conversation text retired; verified evidence retained.");
    expect(app.texts("id:pm-turn-1 >> id:pm-result-41").join("\n")).toBe("Whiteboard");
    expect(texts).not.toContain("retired fixture");
  });

  test("retries an uncertain admission with the same UUID and original message", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:pm-input");
    await app.type("id:pm-input", "retry id");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-admission-unknown");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-turn-1");
    await app.waitUntil(() => !app.shows("id:pm-admission-unknown"));
    expect(app.shows("id:pm-turn-2")).toBe(false);
  });

  test("a visible receipt with a matching UUID but different payload does not clear the pending message", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:pm-input");
    await app.type("id:pm-input", "collision");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-turn-1");
    await app.waitFor("id:pm-admission-unknown");
    expect(app.texts().join("\n")).toContain("different payload");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-failure");
    expect(app.texts().join("\n")).toContain("The request identity belongs to a different input.");
    expect(app.shows("id:pm-admission-unknown")).toBe(true);
    expect(app.shows("id:pm-turn-2")).toBe(false);
  });

  test("failed combined PM read hides old conversation and approval; refresh rereads the same project", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:pm-input");
    await app.type("id:pm-input", "permission");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-native-decision-allow_once");
    await app.type("id:pm-input", "unsent draft");
    await app.press("id:fixture-pm-offline");
    await app.press("id:pm-refresh");
    await app.waitFor("id:pm-unread");
    expect(app.shows("id:pm-turn-1")).toBe(false);
    expect(app.shows("id:pm-native-decision-allow_once")).toBe(false);
    expect(app.texts().join("\n")).not.toContain("Read sample.txt");
    expect(app.value("id:pm-input")).toBe("unsent draft");
    await app.press("id:fixture-pm-online");
    await app.press("id:pm-refresh");
    await app.waitFor("id:pm-native-decision-allow_once");
    expect(app.shows("id:pm-unread")).toBe(false);
    expect(app.shows("id:pm-turn-1")).toBe(true);
    expect(app.value("id:pm-input")).toBe("unsent draft");
  });

  test("native approval remains pending until an explicit owner choice",async()=>{
    const app=await open("./Direction.fixture.tsx",OPEN);
    await app.waitFor("id:pm-input");
    await app.type("id:pm-input","permission");await app.press("id:pm-send");
    await app.waitFor("id:pm-native-decision-allow_once");
    expect(app.texts().join("\n")).toContain("Read sample.txt");
    expect(app.texts().join("\n")).not.toContain("Owner decision answered.");
    await app.press("id:pm-native-decision-reject");
    await app.waitUntil(()=>app.texts().join("\n").includes("Owner decision answered."));
    expect(app.shows("id:pm-native-decision-allow_once")).toBe(false);
  });

  test("shows partial evidence without claiming completion", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:pm-input");
    await app.type("id:pm-input", "unknown");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-pending-evidence");
    const shown = app.texts().join("\n");
    expect(shown).toContain("Outcome unknown");
    expect(shown).toContain("Attempt cleanup confirmed");
    expect(shown).toContain("Partial evidence only");
    expect(shown).toContain("Partial answer.");
    expect(app.shows("id:pm-brain-fallback")).toBe(true);
  });

  test("pinned unknown effect has a read-only diagnostic even outside the current page", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:pm-input");
    await app.type("id:pm-input","effect unknown");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-unknown-parked");
    const diagnostic=()=>app.texts("id:pm-unknown-parked").join("\n");
    expect(diagnostic()).toContain("Other projects can continue. Do not rerun this work.");
    expect(diagnostic()).toContain("Check the original project changes and their receipts");
    expect(diagnostic()).toContain("00000000-0000-4000-8000-000000000001");
    expect(diagnostic()).toContain("00000000-0000-4000-8000-000000000101");
    expect(app.shows("id:pm-unknown-copy")).toBe(true);
    expect(app.shows("id:pm-stop")).toBe(false);
    expect(app.shows("id:pm-pending-evidence")).toBe(false);
    for(const request of ["later one","later two"]){
      await app.type("id:pm-input",request);
      await app.press("id:pm-send");
      await app.waitUntil(()=>app.texts().join("\n").includes(request));
    }
    await app.waitFor("id:pm-turn-3");
    expect(app.texts("id:pm-turn-3").join("\n")).toContain("An earlier request has an unknown outcome.");
    expect(app.shows("id:pm-turn-1")).toBe(false);
    expect(diagnostic()).toContain("00000000-0000-4000-8000-000000000101");
    await app.press("id:pm-older");
    await app.waitFor("id:pm-turn-1");
    expect(diagnostic()).toContain("00000000-0000-4000-8000-000000000101");
    await app.press("id:pm-latest");
    await app.waitFor("id:pm-turn-3");
    await app.press("id:pm-refresh");
    await app.waitFor("id:pm-unknown-parked");
    expect(app.shows("id:pm-turn-4")).toBe(false);
    await app.press("id:fixture-pm-offline");
    await app.press("id:pm-refresh");
    await app.waitFor("id:pm-unread");
    expect(app.shows("id:pm-unknown-parked")).toBe(false);
    expect(app.shows("id:pm-unknown-copy")).toBe(false);
    await app.press("id:fixture-pm-online");
    await app.press("id:pm-refresh");
    await app.waitFor("id:pm-unknown-parked");
    expect(diagnostic()).toContain("00000000-0000-4000-8000-000000000101");
    expect(app.shows("id:pm-turn-4")).toBe(false);
    await app.press("id:fixture-zh");
    await app.waitUntil(()=>diagnostic().includes("项目队列暂停"));
  });

  test("Owner reconciliation preserves the original unknown and checks a lost decision receipt without replay",async()=>{
    const app=await open("./Direction.fixture.tsx",OPEN);
    await app.waitFor("id:pm-input");
    await app.type("id:pm-input","effect unknown");await app.press("id:pm-send");
    await app.waitFor("id:pm-disposition-preview");
    await app.press("id:pm-disposition-preview");await app.waitFor("id:pm-disposition-form");
    expect(app.texts("id:pm-disposition-form").join("\n")).toContain("original settlement confirms cleanup");
    await app.type("id:pm-disposition-evidence","https://github.com/owner/repo/issues/41");
    await app.type("id:pm-disposition-recommendation","Reviewed evidence; abandon original attempt.");
    await app.press("id:pm-disposition-attest");await app.press("id:pm-disposition-confirm");
    await app.waitFor("id:pm-disposition-pending");
    expect(app.shows("id:pm-disposition-form")).toBe(false);
    await app.press("id:pm-disposition-check");
    await app.waitFor("id:pm-disposition-recorded");
    await app.waitUntil(()=>!app.shows("id:pm-disposition-pending"));
    expect(app.texts("id:pm-disposition-recorded").join("\n")).toContain("original outcome remains unknown");
    expect(app.shows("id:pm-unknown-parked")).toBe(false);
    await app.type("id:pm-input","later request");await app.press("id:pm-send");
    await app.waitFor("id:pm-turn-2");
  });

  test("changes the goal in place, and hides the conversation until a box is pressed", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:direction-canvas-node-G");
    await app.press("id:direction-canvas-node-G");
    await app.press("id:pm-goal-edit");
    await app.type("id:pm-goal-input", "A board for one owner.\nOne look gives the direction.");
    await app.press("id:pm-goal-save");
    await app.waitUntil(() => !app.shows("id:pm-goal-editor"));
    await app.waitUntil(() => app.texts().join("\n").includes("One look gives the direction."));
    await app.waitFor("id:pm-goal-follow-up");
    expect(app.texts().join("\n")).toContain("Goal saved.");
    expect(app.shows("id:pm-goal-save")).toBe(false);
    expect(app.shows("id:pm-turn-1")).toBe(false);
    await app.press("id:pm-toggle");
    await app.waitUntil(() => !app.shows("id:pm-chat"));
    await app.press("id:pm-toggle");
    await app.waitFor("id:pm-chat");
    await app.press("id:pm-toggle");
    await app.waitUntil(() => !app.shows("id:pm-chat"));
    await app.press("id:direction-canvas-node-M1");
    await app.waitFor("id:pm-quote-M1");
  });

  test("shows the last board with the time of GitHub's last answer, and says when a change is still to go there", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:direction-canvas-node-G");
    expect(app.texts().join("\n")).toContain("Last synced");
    expect(app.shows("id:direction-choices-open")).toBe(false);
    await app.press("id:fixture-waiting");
    await app.waitUntil(() => app.texts().join("\n").includes("Saved on this computer, not confirmed on GitHub"));
    expect(app.shows("id:direction-canvas-node-G")).toBe(true);
    // A report without an answer goes out again only by a press.
    await app.press("id:direction-choices-open");
    await app.waitFor("id:direction-choice-goal-again");
    expect(app.shows("id:direction-choice-goal-drop")).toBe(false);
    await app.press("id:direction-choice-goal-again");
    await app.waitUntil(() => !app.shows("id:direction-choices-open"));
  });

  test("an unanswered board write has no resend or discard action", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.press("id:fixture-body-waiting");
    await app.waitFor("id:direction-choices-open");
    await app.press("id:direction-choices-open");
    await app.waitFor("id:direction-choice-goal");
    expect(app.texts().join("\n")).toContain("GitHub did not confirm this board update.");
    expect(app.shows("id:direction-choice-goal-again")).toBe(false);
    expect(app.shows("id:direction-choice-goal-drop")).toBe(false);
  });

  test("the owner takes one of two versions, and words that cannot be public only leave", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.press("id:fixture-choices");
    await app.waitFor("id:direction-choices-open");
    await app.press("id:direction-choices-open");
    await app.waitFor("id:direction-choice-goal-mine");
    const texts = app.texts().join("\n");
    expect(texts).toContain("One person steers.");
    expect(texts).toContain("P14 Manual trial");
    expect(texts).toContain("Taken off the board");
    expect(app.shows("id:direction-choice-order-mine")).toBe(false);
    await app.press("id:direction-choice-goal-mine-keep");
    await app.waitUntil(() => !app.shows("id:direction-choice-goal"));
    expect(app.texts()).toContain("60 mine");
    await app.press("id:direction-choice-order-drop");
    await app.waitUntil(() => !app.shows("id:direction-choice-order"));
    await app.press("id:direction-choice-item-theirs-keep");
    await app.waitUntil(() => !app.shows("id:direction-choices-open"));
  });

  test("a drag on the line beside the conversation changes its width", async () => {
    const app = await openBoard();
    const width = () => app.layout("id:pm-chat")!.width;
    const before = width();
    await app.drag("id:direction-resize-0", { x: -120, y: 0 });
    expect(Math.round(width() - before)).toBe(120);
  });

  test("says that the PM goes on with a saved goal only where there is a PM", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.press("id:fixture-goal-accepted");
    await app.waitFor("id:direction-canvas-node-G");
    await app.press("id:direction-canvas-node-G");
    await app.press("id:pm-goal-edit");
    await app.type("id:pm-goal-input", "A confirmed goal edit.");
    await app.press("id:pm-goal-save");
    await app.waitFor("id:pm-goal-follow-up");
    expect(app.texts().join("\n")).toContain("Goal saved. The PM compares the entries with it.");
    expect(app.shows("id:pm-goal-editor")).toBe(false);
    expect(app.shows("id:pm-turn-1")).toBe(false);
  });

  test("shows the work that the PM started and merged, with its instruction", async () => {
    const app = await openBoard("M1", "P2");
    await app.waitFor("id:pm-input");
    await app.type("id:pm-input", "dispatch");
    await app.press("id:pm-send");
    await app.waitUntil(() => app.texts().join("\n").includes("An agent works on the pinned notes."));
    const shown = app.texts().join("\n");
    expect(app.texts("id:pm-result-7").join("")).toContain("owner/repo · Issue#7");
    expect(app.texts("id:pm-result-12").join("")).toContain("owner/repo · Pull request#12");
    // Equal number in a different repo is not this project's whiteboard.
    expect(app.texts("id:pm-result-41").join("")).toContain("another/project · Issue#41");
    expect(app.texts("id:pm-result-41").join("")).not.toContain("Whiteboard");
    expect(app.texts("id:pm-result-question").join("")).toContain("Answered an agent's question");
    expect(app.shows("id:pm-result-comment-7-0")).toBe(false);
    await app.press("id:pm-result-comments-7");
    await app.waitFor("id:pm-result-comment-7-0");
    await app.press("id:pm-result-comment-7-0");
    await app.press("id:pm-result-comment-7-1");
    await app.press("id:pm-result-12");
    expect(app.openedUrls()).toEqual(["https://github.com/owner/repo/issues/7#issuecomment-1",
      "https://github.com/owner/repo/issues/7#issuecomment-2", "https://github.com/owner/repo/pull/12"]);
    expect(shown).not.toContain("https://github.com");
    expect(app.shows("id:pm-brain-fallback")).toBe(true);
    expect(shown).toContain("Preferred Brain claude/haiku unavailable; used pi/fixture/model.");
  });

  test("shows a note that the PM pinned, and a press points at it", async () => {
    const app = await openBoard("M1", "P2");
    expect(app.shows("id:direction-note-N1")).toBe(false);
    await app.waitFor("id:pm-quote-P2");
    await app.type("id:pm-input", "Pin: Ask two users first. when #12 merged");
    await app.press("id:pm-send");
    await app.waitFor("id:direction-note-N1");
    expect(app.texts().join("\n")).toContain("Note · P2 · #12 merged");
    await app.waitUntil(() => app.texts().join("\n").includes("Pinned."));
    await app.press("id:direction-note-N1");
    await app.waitFor("id:pm-quote-N1");
    expect(app.texts().join("\n")).toContain("Pinned to P2 One writer");
    expect(app.texts().join("\n")).toContain("Into the graph when: #12 merged");
    await app.press("id:direction-canvas-node-P2");
    await app.waitFor("id:pm-quote-P2");
    await app.press("id:direction-note-N1");
    await app.waitFor("id:pm-quote-N1");
    expect(app.shows("id:pm-quote-P2")).toBe(false);
  });

  test("keeps the selected feature page across project-scoped PM remounts", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:direction-canvas");
    await app.press("id:direction-page-features");
    await app.waitFor("id:features-canvas-node-see-direction");
    await app.press("id:fixture-github");
    await app.waitFor("id:features-unavailable");
    expect(app.shows("id:direction-unavailable")).toBe(false);
    await app.press("id:fixture-board");
    await app.waitFor("id:features-canvas-node-see-direction");
    expect(app.shows("id:direction-canvas")).toBe(false);
    await app.press("id:direction-page-board");
    await app.waitFor("id:direction-canvas");
    await app.press("id:fixture-github");
    await app.waitFor("id:direction-unavailable");
    expect(app.shows("id:features-view")).toBe(false);
  });

  test("a missing whiteboard does not hide the logical PM input", async () => {
    const app=await open("./Direction.fixture.tsx",OPEN);
    await app.press("id:fixture-missing");
    await app.waitFor("id:direction-missing");
    await app.waitFor("id:pm-input");
    expect(app.shows("id:pm-goal-edit")).toBe(false);
    await app.type("id:pm-input","A project may need a whiteboard");
    await app.waitUntil(()=>app.shows("id:pm-send") && !(app.accessibility("id:pm-send")?.disabled ?? false));
    await app.press("id:pm-send");
    await app.waitUntil(()=>app.value("id:pm-input")==="");
  });

  test("says why there is no board, and offers no edit", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:direction-canvas");
    for (const [name, id, text] of [
      ["missing", "direction-missing", "No whiteboard yet"],
      ["ambiguous", "direction-ambiguous", "More than one whiteboard"],
      ["github", "direction-unavailable", "GitHub did not answer."],
    ] as const) {
      await app.press(`id:fixture-${name}`);
      await app.waitFor(`id:${id}`);
      expect(app.texts().join("\n")).toContain(text);
      expect(app.shows("id:direction-canvas")).toBe(false);
    }
    await app.press("id:fixture-zh");
    await app.press("id:fixture-board");
    await app.waitFor("id:direction-pin-P9");
    expect(app.texts().join("\n")).toContain("未定");
  });
});
