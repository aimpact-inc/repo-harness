import { describe, expect, open, test } from "nsh/test";
import { boardChanges, hasChanges } from "./board-changes";
import { boardSides, layoutBoard } from "./board-layout";
import { readBoardText } from "@rh/core/operator/whiteboard";
import { BOARD_TEXT } from "./direction-board.fixture";
import { createPmChat, type PmChatPorts } from "./pm-chat-api";
import type { OperatorWriteAnswer } from "../../api/write-result";
import { PM_CHAT_ACCEPTED_KIND, PM_CHAT_PROTOCOL, PM_CHAT_VIEW_KIND, type PmChatAcceptedV1, type PmChatViewV1 } from "@rh/core/operator/pm-chat";

const received = (turn_id: string): OperatorWriteAnswer<PmChatAcceptedV1> => ({
  state: "ok", value: { protocol: PM_CHAT_PROTOCOL, kind: PM_CHAT_ACCEPTED_KIND, turn_id },
});
const pmRefused = (code: string, status = 409): OperatorWriteAnswer<never> => ({
  state: "refused", status, error: { code, message: code, next_action: "" },
});
const pmEmpty = (): PmChatViewV1 => ({ protocol: PM_CHAT_PROTOCOL, kind: PM_CHAT_VIEW_KIND, repository_id: "repo-a", active_turn: null, turns: [] });
const pmCompleted = (id: string, text: string): PmChatViewV1 => ({
  ...pmEmpty(), turns: [{ turn_id: id, at: "2026-12-31T00:00:00.000Z", source: "typed", quotes: [], prompt: text, state: "completed", reply: "Done.", tool: null, changes: [] }],
});
const readSettled = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function submissionFixture() {
  let count = 0;
  let visible = pmEmpty();
  const sent: { id: string; text: string; quotes: readonly string[] }[] = [];
  let answer = async (id: string): Promise<OperatorWriteAnswer<PmChatAcceptedV1>> => received(id);
  const ports: PmChatPorts = {
    read: async () => visible,
    newRequestId: () => `request-${++count}`,
    send: async (text, quotes, id) => { sent.push({ id, text, quotes: [...quotes] }); return answer(id); },
    stop: async () => pmRefused("no_active_turn"),
    changeGoal: async () => pmRefused("goal_same"),
  };
  return { ports, sent, show: (v: PmChatViewV1) => { visible = v; }, reply: (next: typeof answer) => { answer = next; } };
}

describe("PM typed submission controller", () => {
  test("a lost response leaves the original intent across a page reopen until its completed turn is observed", async () => {
    const h = submissionFixture();
    h.reply(async () => ({ state: "unreachable" }));
    const first = createPmChat("receipt-reopen", h.ports, () => {});
    const closeFirst = first.start();
    first.setDraft("  Ask me first.  ");
    first.quote("P2");
    expect(await first.send()).toBe(false);
    expect(first.pending()).toBe(true);
    expect(h.sent).toEqual([{ id: "request-1", text: "Ask me first.", quotes: ["P2"] }]);
    closeFirst();
    const second = createPmChat("receipt-reopen", h.ports, () => {});
    expect(second.pending()).toBe(true);
    second.setDraft("Other text");
    second.unquote("P2");
    second.quote("P8");
    expect(second.draft()).toBe("  Ask me first.  ");
    expect(second.quotes()).toEqual(["P2"]);
    h.show(pmCompleted("request-1", "Ask me first."));
    const closeSecond = second.start();
    try {
      await readSettled();
      expect(second.pending()).toBe(false);
      expect(second.draft()).toBe("");
      expect(second.quotes()).toEqual([]);
      expect(h.sent.length).toBe(1);
      // The same intentional text after a confirmed receipt gets a new identity.
      h.reply(async id => received(id));
      second.setDraft("Ask me first.");
      second.quote("P2");
      expect(await second.send()).toBe(true);
      expect(h.sent).toEqual([
        { id: "request-1", text: "Ask me first.", quotes: ["P2"] },
        { id: "request-2", text: "Ask me first.", quotes: ["P2"] },
      ]);
    } finally { closeSecond(); }
  });

  test("an explicit retry of an unresolved receipt keeps the same payload and ID", async () => {
    const h = submissionFixture();
    h.reply(async () => ({ state: "unreachable" }));
    const first = createPmChat("receipt-retry", h.ports, () => {});
    const closeFirst = first.start();
    first.setDraft("Ask");
    first.quote("P2");
    expect(await first.send()).toBe(false);
    closeFirst();
    const second = createPmChat("receipt-retry", h.ports, () => {});
    const closeSecond = second.start();
    try {
      h.reply(async () => pmRefused("reconcile_required"));
      expect(await second.send()).toBe(false);
      expect(second.pending()).toBe(true);
      expect(h.sent).toEqual([{ id: "request-1", text: "Ask", quotes: ["P2"] }, { id: "request-1", text: "Ask", quotes: ["P2"] }]);
      expect(second.draft()).toBe("Ask");
    } finally { closeSecond(); }
  });

  test("a definite pre-acceptance refusal permits a new explicit submission", async () => {
    const h = submissionFixture();
    const chat = createPmChat("receipt-refused", h.ports, () => {});
    const close = chat.start();
    try {
      chat.setDraft("Ask");
      h.reply(async () => pmRefused("runtime_not_enabled", 422));
      expect(await chat.send()).toBe(false);
      expect(chat.pending()).toBe(false);
      expect(chat.draft()).toBe("Ask");
      h.reply(async id => received(id));
      expect(await chat.send()).toBe(true);
      expect(h.sent.map(request => request.id)).toEqual(["request-1", "request-2"]);
    } finally { close(); }
  });

  test("a mismatch remains unresolved even if a typed turn with the same ID is visible", async () => {
    const h = submissionFixture();
    let finish!: (answer: OperatorWriteAnswer<PmChatAcceptedV1>) => void;
    h.reply(() => new Promise(resolve => { finish = resolve; }));
    const chat = createPmChat("receipt-conflict", h.ports, () => {});
    chat.setDraft("Original");
    const waiting = chat.send();
    h.show(pmCompleted("request-1", "Other"));
    const close = chat.start();
    try {
      await readSettled();
      expect(chat.pending()).toBe(true);
      finish(pmRefused("request_mismatch"));
      expect(await waiting).toBe(false);
      await readSettled();
      expect(chat.conflicted()).toBe(true);
      expect(chat.pending()).toBe(true);
      expect(chat.draft()).toBe("Original");
      expect(await chat.send()).toBe(false);
      expect(h.sent.length).toBe(1);
    } finally { close(); }
  });

  test("a late write response from an unmounted page cannot clear a newer draft after readback", async () => {
    const h = submissionFixture();
    let finish!: (answer: OperatorWriteAnswer<PmChatAcceptedV1>) => void;
    h.reply(() => new Promise(resolve => { finish = resolve; }));
    const first = createPmChat("receipt-late", h.ports, () => {});
    const closeFirst = first.start();
    first.setDraft("First");
    const waiting = first.send();
    closeFirst();
    h.show(pmCompleted("request-1", "First"));
    const second = createPmChat("receipt-late", h.ports, () => {});
    const closeSecond = second.start();
    try {
      await readSettled();
      expect(second.pending()).toBe(true);
      second.setDraft("Ignored while in flight");
      expect(second.draft()).toBe("First");
      finish({ state: "unreachable" });
      expect(await waiting).toBe(false);
      expect(second.pending()).toBe(true);
      // A fresh read after the write resolves admits the exact intent.
      const stopReadback = second.start();
      await readSettled();
      stopReadback();
      second.setDraft("Next draft");
      expect(second.draft()).toBe("Next draft");
      expect(second.pending()).toBe(false);
      expect(h.sent.length).toBe(1);
    } finally { closeSecond(); }
  });
});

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

  test("opens the modules to both sides of the goal, in text order and without an overlap", () => {
    for (const board of [readBoardText(BOARD_TEXT), boardOf("A<G", "A1<A", "A2<A", "X<A1", "Y<A1", "B<G", "C<G", "C1<C")]) {
      const { sides, boxes, edges } = layoutBoard(board, {}, measure);
      const goal = boxes.get("G")!;
      expect(boxes.size).toBe(board.entries.length + 1);
      expect(goal.x + goal.width / 2).toBe(0);
      const all = [...boxes];
      all.forEach(([id, a], index) => {
        for (const [other, b] of all.slice(index + 1)) {
          const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
          expect(apart ? "" : `${id} covers ${other}`).toBe("");
        }
      });
      for (const entry of board.entries) {
        const own = boxes.get(entry.id)!;
        if (entry.parent === null) {
          expect(own.y).toBeGreaterThan(goal.y + goal.height);
          continue;
        }
        let top = entry;
        while (top.parent !== "G") top = board.entries.find((each) => each.id === top.parent)!;
        const parent = boxes.get(entry.parent)!;
        if (sides[top.id] === "right") expect(own.x).toBeGreaterThan(parent.x + parent.width);
        else expect(own.x + own.width).toBeLessThan(parent.x);
        for (const later of board.entries.slice(board.entries.indexOf(entry) + 1)) {
          if (later.parent === entry.parent && sides[later.id] === sides[entry.id]) expect(boxes.get(later.id)!.y).toBeGreaterThan(own.y);
        }
      }
      // An open entry has no edge, because nobody has settled where it leads.
      expect(edges.map((edge) => edge.to).sort()).toEqual(board.entries.filter((entry) => entry.standing !== "open").map((entry) => entry.id).sort());
    }
  });

  test("draws the entries under an open entry without a parent below the goal, with their lines", () => {
    const board = readBoardText([
      "**Goal** Steer.", "## Open & Disputed v1", "- P1 [Open] · [P1](https://example.com/1): Which one?",
      "## Overall v1", "- **A** [Decided · Owner] G · [A](https://example.com/a): Text.",
      ...["P2", "P3"].map((id) => `- **${id}** [Assumed] P1 · [${id}](https://example.com/${id}): Text.`),
    ].join("\n"));
    const { boxes, edges } = layoutBoard(board, {}, measure);
    expect(edges.filter((edge) => edge.from === "P1").map((edge) => edge.to)).toEqual(["P2", "P3"]);
    // The line to the last entry goes past the one between them.
    const last = edges.find((edge) => edge.to === "P3")!.points;
    expect(last[0]!.x).toBeLessThan(boxes.get("P2")!.x);
    expect(last.at(-1)!.x).toBe(boxes.get("P3")!.x);
    // One indent stays between the goal and the lines beside it.
    const box = boxes.get("P3")!;
    expect(box.x + box.width).toBeLessThan(boxes.get("A")!.x - 16);
  });

  test("begins a deep chain of loose entries below the modules", () => {
    const modules = Array.from({ length: 16 }, (_, index) => `- **M${index + 1}** [Decided · Owner] G · [M](https://example.com/m): Text.`);
    const board = readBoardText([
      "**Goal** Steer.", "## Open & Disputed v1", "- P1 [Open] · [P1](https://example.com/1): Which one?", "## Overall v1", ...modules,
      ...["P2", "P3", "P4"].map((id, index) => `- **${id}** [Assumed] P${index + 1} · [${id}](https://example.com/${id}): Text.`),
    ].join("\n"));
    const { boxes } = layoutBoard(board, {}, measure);
    const bottom = Math.max(...[...boxes].filter(([id]) => id.startsWith("M")).map(([, box]) => box.y + box.height));
    expect(boxes.size).toBe(21);
    expect(boxes.get("P1")!.y).toBeGreaterThan(bottom);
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
  test("shows modules, titles and standings first, and an entry's sentence and source on selection", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:direction-canvas-node-P2");
    const first = app.texts().join("\n");
    for (const text of ["Contract", "Communication", "One writer", "Decided · Owner", "Decided · PM", "Assumed", "Open"]) {
      expect(first).toContain(text);
    }
    expect(first).toContain("Let one person steer many agents with little attention.");
    expect(first).not.toContain("Only the PM writes.");
    await app.press("label:P2, One writer, Decided · Owner");
    await app.waitFor("id:direction-entry");
    expect(app.texts().join("\n")).toContain("Only the PM writes. Workers read and ask the PM.");
    expect(app.shows("id:direction-source")).toBe(true);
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

  test("shows what changed since the last look until the reader has seen it", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:direction-canvas-node-P2");
    await app.waitFor("id:pm-chat");
    // The first look has nothing to compare.
    expect(app.shows("id:direction-changes")).toBe(false);
    expect(app.texts().join("\n")).toContain("Order of work: The view first, then the plugin.");
    await app.press("id:fixture-changed");
    await app.waitFor("id:direction-changes");
    const changed = app.texts().join("\n");
    expect(changed).toContain("Before: The view first, then the plugin.");
    expect(changed).toContain("Before: Decided · Owner · PM discretion: The PM may change the board without asking, then reports.");
    expect(changed).toContain("Decided · PM · changed");
    for (const id of ["P8", "P6", "P4"]) expect(app.shows(`id:direction-change-${id}`)).toBe(true);
    // The last look stays the first text until the reader says "seen".
    await app.press("id:fixture-board");
    await app.waitFor("id:direction-canvas-node-P4");
    expect(app.shows("id:direction-changes")).toBe(false);
    await app.press("id:fixture-changed");
    await app.waitFor("id:direction-seen");
    await app.press("id:direction-seen");
    await app.waitUntil(() => !app.shows("id:direction-changes"));
    await app.press("id:fixture-board");
    await app.waitFor("id:direction-seen");
    await app.press("id:direction-seen");
    await app.waitUntil(() => !app.shows("id:direction-changes"));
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

  test("points at the pressed boxes, sends them with the message, and marks what the PM changed", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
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
    await app.press("id:pm-unquote-M1");
    await app.waitUntil(() => !app.shows("id:pm-quote-M1"));
    await app.press("id:pm-send");
    await app.waitFor("id:pm-changed-P8");
    expect(app.shows("id:pm-quote-P8")).toBe(false);
    expect(app.texts().join("\n")).toContain("Before: Decided · Owner · PM discretion:");
    // The graph has the new text at once.
    await app.waitFor("label:P8, PM asks first, Decided · Owner");
    await app.press("id:pm-changed-P8");
    await app.waitFor("id:pm-quote-P8");
  });

  test("keeps the message and names the reason when the service refuses it, and stops the PM", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:pm-input");
    await app.type("id:pm-input", "refuse");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-failure");
    expect(app.texts().join("\n")).toContain("Claude Code is not enabled.");
    expect(app.shows("id:pm-pending")).toBe(false);
    await app.type("id:pm-input", "wait");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-stop");
    expect(app.texts().join("\n")).toContain("Reading the whiteboard");
    await app.press("id:pm-stop");
    await app.waitUntil(() => !app.shows("id:pm-stop"));
    expect(app.texts().join("\n")).toContain("Stopped.");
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
    await app.press("id:pm-fold");
    await app.waitUntil(() => !app.shows("id:pm-chat"));
    await app.press("id:direction-canvas-node-P2");
    await app.waitFor("id:pm-quote-P2");
  });

  test("shows the work that the PM started and merged, with its instruction", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:direction-canvas-node-P2");
    await app.press("id:direction-canvas-node-P2");
    await app.waitFor("id:pm-input");
    await app.type("id:pm-input", "dispatch");
    await app.press("id:pm-send");
    await app.waitFor("id:pm-action-dispatched-7");
    const shown = app.texts().join("\n");
    expect(shown).toContain("Started an agent on issue #7");
    expect(shown).toContain("Goal: Keep a thought for later");
    expect(shown).toContain("Merged pull request #12");
    expect(shown).toContain("without a review");
  });

  test("shows a note that the PM pinned, and a press points at it", async () => {
    const app = await open("./Direction.fixture.tsx", OPEN);
    await app.waitFor("id:direction-canvas-node-P2");
    expect(app.shows("id:direction-notes")).toBe(false);
    await app.press("id:direction-canvas-node-P2");
    await app.waitFor("id:pm-quote-P2");
    await app.type("id:pm-input", "Pin: Ask two users first. when #12 merged");
    await app.press("id:pm-send");
    await app.waitFor("id:direction-note-N1");
    expect(app.texts().join("\n")).toContain("Note · P2 · #12 merged");
    await app.waitFor("id:pm-changed-N1");
    await app.press("id:pm-changed-N1");
    await app.waitFor("id:pm-quote-N1");
    expect(app.texts().join("\n")).toContain("Pinned to P2 One writer");
    expect(app.texts().join("\n")).toContain("Into the graph when: #12 merged");
    await app.press("id:direction-canvas-node-P2");
    await app.waitFor("id:pm-quote-P2");
    await app.press("id:direction-note-N1");
    await app.waitFor("id:pm-quote-N1");
    expect(app.shows("id:pm-quote-P2")).toBe(false);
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
    await app.waitFor("id:direction-canvas-node-P14");
    expect(app.texts().join("\n")).toContain("假设");
  });
});
