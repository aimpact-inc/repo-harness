import { describe, expect, test } from "nsh/test";
import type { BoardAttentionV1 } from "@rh/core/board/attention";
import { questionCard, createAskQuestion, type QuestionBoundaryV1 } from "@rh/core/board/attention-inbox/ask-question";
import type { BbsHomeV1, BbsWaitV1 } from "@rh/core/board/bbs";
import { BOARD_PROTOCOL, type BoardV1 } from "@rh/core/board/board-contract";
import type { BoardParentsSeatV1, BoardParentsV1, BoardSeatsV1 } from "@rh/core/board/board-snapshot/parents";
import { sha256Hex } from "@rh/core/evidence/sha256";
import { conversationSeatRef } from "@rh/core/operator/conversation";
import { boardRoom, boardRoomIsLoose, parseWorkspaceLocation, workspaceHash } from "../../api/location";
import { translate, type OperatorMessageKey } from "../../i18n";
import { OFFICE_ART, OFFICE_ART_PALETTE, type OfficeArtName } from "../../theme/office-art";
import { buildingScene, seatDesks } from "./OfficeScenes";
import { BUILDING_NEXT_CHECK, fitBadge, floorPlan } from "./office-layout";
import {
  officeBuildingView,
  officeDeskPlan,
  officeNextCheck,
  officeRoomAddress,
  officeRoomView,
  officeUnread,
  officeWaitInRoom,
  officeWaitParent,
  officeWaits,
  type OfficeLiveRepository,
} from "./office-live";
import type { OfficeRepositoryView } from "./office-model";
import type { OfficeDesk, OfficeFloor } from "./office-view";
import { paintLayers } from "./pixel-paint";

const en = (key: OperatorMessageKey, params?: Record<string, string | number>) => translate("en", key, params);
const AT = "2026-12-22T10:00:00.000Z";
const repo = (n: number) => `repo_${String(n).padStart(16, "0")}`;

type ObservedSeat = Extract<BoardParentsSeatV1, { readonly seat_status: "observed" }>;

const seat = (address: string, more: Partial<ObservedSeat> = {}): BoardParentsSeatV1 => ({
  address, name: null, agent: "codex", state: "live", status: "working", status_kind: "working", status_msg: null, status_ms: 1,
  turn: 1, where: null, branch: null, seat_status: "observed", seat: "worker-astra-medium", issue: null, pr: null, parent: null, ...more,
});
const seatsOf = (seats: readonly BoardParentsSeatV1[], observed_at = AT): BoardSeatsV1 =>
  ({ protocol: 1, kind: "repo-harness.board-seats", observed_at, repository_id: "1", seats });
const parentsOf = (...rows: readonly (readonly [number, string])[]): BoardParentsV1 => ({
  protocol: 5, kind: "repo-harness.board-parents", observed_at: AT, repository: "a/b",
  parents: rows.map(([number, title]) => ({ number, title, url: "", updated_at: AT, sub_issues: { total: 1, completed: 0 } })),
});
const ready = (seats: BoardSeatsV1, list: BoardParentsV1 | null, ...boards: readonly BoardV1[]): OfficeRepositoryView => ({
  kind: "ready", seats, boards: new Map(boards.map(board => [board.parent.number, { state: "ok" as const, board }])),
  parents: list === null ? { kind: "failed", reason: "parents_github_failed" } : { kind: "ready", list },
});
const repository = (n: number, view: OfficeRepositoryView): OfficeLiveRepository => ({ id: repo(n), name: `r${n}`, view });

const item = (number: number, title: string, more: object = {}) => ({
  number, title, state: "open", pull_requests: [], claim: { status: "none" }, claim_status: { status_kind: "none" }, ...more,
});
const pull = (number: number, check: "success" | "failure", more: object = {}) => ({
  number, state: "open", head_ref: `b${number}`, closes: [], refs: [], acceptance: { status: "not_accepted" },
  required_check: { status: check, completed_at: AT, contexts: [] }, ...more,
});
const boardOf = (number: number, items: readonly object[], pulls: readonly object[] = [], more: object = {}) => ({
  protocol: BOARD_PROTOCOL, kind: "repo-harness.board", observed_at: AT, repository: "a/b", default_branch: "main",
  acceptance_merge: "off", parent: { number, title: "Parent", url: "", state: "open", labels: [], milestone: null },
  plan: { status: "absent", truncated: false }, items, pull_requests: pulls, ...more,
}) as unknown as BoardV1;
const attentionOf = (parent: number, ...ready: readonly number[]) => ({
  protocol: 2, kind: "repo-harness.board-attention", parent, observed_at: AT, unevaluated: [],
  findings: ready.map(pr => ({ rule: "A1", pull_requests: [pr], issues: [], route: "orchestrator" })),
}) as unknown as BoardAttentionV1;

const wait = (target_kind: BbsWaitV1["target_kind"], target_number: number | null, category: BbsWaitV1["category"], parent: number | null): BbsWaitV1 =>
  ({ kind: "wait", repository_id: "1", parent, target_kind, target_number, category, id: `${category}-${target_number}`, created_at: AT });
const homeOf = (waits: readonly BbsWaitV1[], more: object = {}): BbsHomeV1 => ({
  status: "", recent_merges: [], next_check_at: null, owner_waits: waits,
  repositories: [{
    repository_id: "1", operator_repository_id: repo(1), freshness: "fresh", parents: [], unread: 0, active_assignments: 0,
    held_slots: 0, open_issues: 0, owner_waits: waits.length, next_check_at: null, ...more,
  }],
});
const waitsOf = (...waits: readonly BbsWaitV1[]) => officeWaits(homeOf(waits), new Map([[repo(1), "r1"]]));

const building = (repositories: readonly OfficeLiveRepository[], waits: ReturnType<typeof waitsOf> = []) =>
  officeBuildingView({ repositories, waits, waitsKnown: true, nextCheck: null, age: iso => iso });
const room = (seats: readonly BoardParentsSeatV1[], more: Partial<Parameters<typeof officeRoomView>[0]> = {}) => officeRoomView({
  repository: "r1", parent: 500, parents: parentsOf([500, "Parent"]), seats: seatsOf(seats), active: null, questions: [], waits: [],
  waitsKnown: true, unread: null, plans: new Map(), nextCheck: null, age: iso => iso, ...more,
});
const ask = (question_id: string, issue: number, boundary: QuestionBoundaryV1) => questionCard(createAskQuestion({
  question_id, question: "Which path?", boundary, repository_id: "42", thread_id: `issue:${issue}`, issue,
  choices: [{ id: "left", label: "Left" }, { id: "right", label: "Right" }], created_at: AT,
}));

describe("the office building", () => {
  test("no running work is hidden: two rooms per floor, and the rest by name", () => {
    const view = building([
      repository(1, ready(seatsOf([
        seat("a", { parent: "10", issue: 11 }), seat("b", { parent: "20", issue: 21, status: "blocked" }),
        seat("c", { parent: "30", issue: 31 }), seat("d", { issue: 41 }),
      ]), parentsOf([10, "Ten"], [20, "Twenty"]))),
    ]);
    expect(view.floors[0]!.rooms.map(entry => entry.title)).toEqual(["#20 Twenty", "#10 Ten"]);
    // Parent 30 is not in the list of open parents, and seat d names none. Both still run.
    expect(view.more).toEqual([
      { id: `${repo(1)}:30`, label: "r1 · #30", waiting: false },
      { id: `${repo(1)}:loose`, label: `r1 · ${en("console.office.loose")}`, waiting: false },
    ]);
    expect([view.busy, view.stuck, view.partial]).toEqual([3, 1, false]);
    expect(officeRoomAddress(`${repo(1)}:loose`)).toEqual({ repositoryId: repo(1), room: "loose" });
    expect(officeRoomAddress(`${repo(1)}:x`)).toBeNull();
  });

  test("a failed list of parents keeps the workers, and an unread repository never looks asleep", () => {
    const view = building([
      repository(1, ready(seatsOf([seat("a", { parent: "10", issue: 11 })]), null)),
      repository(2, { kind: "failed", reason: "unreachable" }),
      repository(3, { kind: "loading" }),
      repository(4, ready(seatsOf([], "2026-12-22T09:00:00.000Z"), parentsOf())),
    ]);
    expect(view.floors.map(floor => [floor.repository, floor.state])).toEqual([
      ["r1", "lit"], ["r2", "failed"], ["r3", "reading"], ["r4", "idle"],
    ]);
    expect(view.floors[0]!.rooms[0]!.title).toBe("#10");
    expect(view.partial).toBe(true);
    // The oldest read speaks for the page.
    expect(view.updated).toBe("2026-12-22T09:00:00.000Z");
    const scene = buildingScene(view);
    expect(scene.layers.filter(layer => layer.name === "asleep").map(layer => layer.y)).toEqual([floorPlan(3, 0).floor.y]);
    expect(scene.rooms.map(entry => entry.label)).toEqual([
      "r1 · #10", `r2 · ${en("console.office.floor.failed")}`, `r3 · ${en("console.office.floor.reading")}`, "r4",
    ]);
  });

  test("the seventh repository keeps its name and its state", () => {
    const view = building([1, 2, 3, 4, 5, 6, 7, 8].map(n =>
      repository(n, n === 8 ? { kind: "failed", reason: "unreachable" } : ready(seatsOf([]), parentsOf()))));
    expect(view.floors.map(floor => floor.repository)).toEqual(["r8", "r1", "r2", "r3", "r4", "r5"]);
    expect(view.more.map(entry => [entry.id, entry.label])).toEqual([[`${repo(6)}:repository`, "r6"], [`${repo(7)}:repository`, "r7"]]);
  });

  test("a wait lights the lamp of its own room, also when only a seat names the parent", () => {
    const seats = seatsOf([seat("a", { parent: "10", issue: 11 }), seat("b", { parent: "20", issue: 21 })]);
    const waits = waitsOf(wait("question", 21, "ordinary", null), wait("pull_request", 7, "release", 10), wait("question", 99, "ordinary", null));
    const view = building([repository(1, ready(seats, parentsOf([10, "Ten"], [20, "Twenty"])))], waits);
    expect(view.floors[0]!.rooms.map(entry => [entry.title, entry.waiting, entry.workers[0]!.state])).toEqual([
      ["#20 Twenty", true, "waiting"], ["#10 Ten", true, "working"],
    ]);
    // The queue uses the words of Home.
    expect(view.queue.map(entry => [entry.title, entry.repository])).toEqual([
      [en("home.wait.ordinary", { item: "#21" }), "r1"], [en("home.wait.release", { item: "PR #7" }), "r1"],
      [en("home.wait.ordinary", { item: "#99" }), "r1"],
    ]);
    const facts = { seats, boards: [boardOf(10, [])] };
    expect(waits.map(entry => officeWaitParent(entry, facts))).toEqual([20, 10, undefined]);
    // Beside other rooms, an unplaced question proves no loose issue.
    expect(officeWaitInRoom(waits[2]!, repo(1), null, facts)).toBe(false);
    expect(officeWaitInRoom(waits[2]!, repo(1), 10, facts)).toBe(false);
    // The board of 20 is not read, so the question may be there.
    expect(officeWaitInRoom(waits[2]!, repo(1), 20, facts)).toBe(true);
    expect(officeWaitInRoom(waits[0]!, repo(2), 20, facts)).toBe(false);
    const idle = building([repository(1, ready(seatsOf([]), parentsOf()))], waits);
    expect(idle.floors.map(floor => [floor.state, floor.waiting])).toEqual([["idle", true]]);
  });

  test("a question with no seat follows the boards, and an unplaced one lights the floor, not the loose room", () => {
    // Worker #601 is gone; only the board of its parent still names its issue.
    const seats = seatsOf([seat("a", { parent: "500", issue: 501 }), seat("b", { parent: "600", issue: 602 }), seat("c", { issue: 41 })]);
    const boards = [boardOf(500, [item(501, "A")]), boardOf(600, [item(601, "B"), item(602, "C")])];
    const lit = (issue: number, ...read: readonly BoardV1[]) => {
      const view = building([repository(1, ready(seats, parentsOf([500, "P"], [600, "Q"]), ...read))], waitsOf(wait("question", issue, "ordinary", null)));
      const floor = view.floors[0]!;
      const named = [...floor.rooms.map(entry => [entry.id, entry.waiting] as const), ...view.more.map(entry => [entry.id, entry.waiting] as const)];
      return { rooms: named.filter(([, waiting]) => waiting).map(([id]) => id), floor: floor.waiting, lamps: buildingScene(view).lamps.length };
    };
    expect(lit(601, ...boards)).toEqual({ rooms: [`${repo(1)}:600`], floor: false, lamps: 0 });
    // The board of 600 is not read yet, so the question may be there.
    expect(lit(601, boards[0]!)).toEqual({ rooms: [`${repo(1)}:600`], floor: false, lamps: 0 });
    expect(lit(99, ...boards)).toEqual({ rooms: [], floor: true, lamps: 1 });
    // The page of the room reads one board and agrees with the building.
    const [question] = waitsOf(wait("question", 601, "ordinary", null));
    expect(officeWaitInRoom(question!, repo(1), 600, { seats, boards: [boards[1]!] })).toBe(true);
    expect(officeWaitInRoom(question!, repo(1), 500, { seats, boards: [boards[0]!] })).toBe(false);
    expect(officeWaitInRoom(question!, repo(1), null, { seats, boards: [] })).toBe(false);
  });

  test("the lobby shows only a check that is still to come, of the listed repositories", () => {
    const now = Date.parse(AT);
    const home = (next_check_at: string | null) => homeOf([], { next_check_at });
    expect(officeNextCheck(home("2026-12-22T11:00:00.000Z"), [repo(1)], now)).toBe("2026-12-22T11:00:00.000Z");
    expect(officeNextCheck(home("2026-12-22T09:00:00.000Z"), [repo(1)], now)).toBeNull();
    expect(officeNextCheck(home("2026-12-22T11:00:00.000Z"), [repo(2)], now)).toBeNull();
    expect(officeUnread(homeOf([], { unread: 2 }), repo(1))).toBe(2);
    expect(officeUnread(homeOf([], { unread: 2, freshness: "stale" }), repo(1))).toBeNull();
  });
});

describe("the office room", () => {
  test("a desk shows work only while a turn runs", () => {
    const board = boardOf(500, [
      item(1, "One", { pull_requests: [71] }), item(2, "Two", { pull_requests: [72] }),
    ], [pull(71, "failure", { closes: [1] }), pull(72, "failure", { closes: [2] })]);
    const view = room([
      seat("run", { parent: "500", issue: 9 }),
      seat("done", { parent: "500", issue: 9, status: "done" }),
      seat("woken", { parent: "500", issue: 9, status: "idle", execution_slot: "held", status_msg: "The last turn" }),
      // The Supervisor is down: its unknown lease proves no work.
      seat("unknown", { parent: "500", issue: 9, status: "idle", execution_slot: "unknown" }),
      seat("silent", { parent: "500", issue: 9, status: null }),
      seat("repairs", { parent: "500", issue: 1 }),
      seat("failed", { parent: "500", issue: 2, status: "idle" }),
      seat("orc", { parent: "500", seat: "orchestrator" }),
    ], { active: { board, attention: attentionOf(500) } });
    expect(view.desks.map(desk => [desk.id, desk.state, desk.doing])).toEqual([
      ["run", "working", en("console.office.doing.coding")],
      ["done", "resting", en("console.office.doing.done")],
      ["woken", "woken", en("console.office.doing.woken")],
      ["unknown", "resting", en("console.office.doing.idle")],
      ["silent", "resting", en("console.office.doing.unreported")],
      ["repairs", "working", en("console.office.doing.ci_failed")],
      ["failed", "stuck", en("console.office.doing.ci_failed")],
    ]);
    expect(view.things[0]!.facts).toContainEqual({ label: en("console.office.orchestrator.busy"), value: "3" });
  });

  test("a question goes to the worker of its issue, never to its reviewer", () => {
    const view = room([
      seat("review", { parent: "500", issue: 9, seat: "reviewer" }),
      seat("old", { parent: "500", issue: 9, status: "done" }),
      seat("worker", { parent: "500", issue: 9, status: "blocked", execution_slot: "held" }),
      seat("risk", { parent: "500", issue: 8 }),
    ], { questions: [ask("q9", 9, "ordinary"), ask("q8", 8, "i1")] });
    expect(view.desks.map(desk => [desk.id, desk.state, desk.question?.choices.length ?? null])).toEqual([
      ["review", "working", null], ["old", "waiting", 2], ["worker", "stuck", null], ["risk", "waiting", 0],
    ]);
    expect(view.desks[0]!.doing).toBe(en("console.office.doing.reviewing"));
    // The card cannot answer this one, so the desk says what to do.
    expect(view.desks[3]!.question!.words).toBe(en("home.pane.risk", { item: "#8" }));
    // The BBS keeps the wait of an answered question until its next check: the desk works again, and the count stays the one of Home.
    const card = ask("q9", 9, "ordinary");
    const after = (status: "open" | "answered") => room([seat("worker", { parent: "500", issue: 9 })], {
      questions: [{ ...card, status }], waits: waitsOf({ ...wait("question", 9, "ordinary", null), id: sha256Hex("q9") }),
    });
    expect([after("open"), after("answered")].map(entry => [entry.desks[0]!.state, entry.waiting])).toEqual([["waiting", 1], ["working", 1]]);
  });

  test("the claim gives the start, not the newest status comment", () => {
    const board = boardOf(500, [
      item(1, "One", {
        claim: { status: "active", created_at: "2026-12-22T08:00:00.000Z" },
        claim_status: { status_kind: "observed", created_at: "2026-12-22T09:58:00.000Z" },
      }),
      item(2, "Two", { claim_status: { status_kind: "observed", created_at: "2026-12-22T09:58:00.000Z" } }),
      item(3, "Three", { claim: { status: "active", created_at: "2026-12-22T08:00:00.000Z" } }),
      item(4, "Four"),
    ]);
    const view = room([
      seat("a", { parent: "500", issue: 1 }), seat("b", { parent: "500", issue: 2 }),
      seat("c", { parent: "500", issue: 3, status: "idle" }), seat("d", { parent: "500", issue: 4, status: "idle" }),
    ], { active: { board, attention: attentionOf(500) } });
    expect(view.desks.map(desk => desk.since)).toEqual(["2026-12-22T08:00:00.000Z", null, "2026-12-22T08:00:00.000Z", null]);
    // A desk with a start never says "not started".
    expect(view.desks.slice(2).map(desk => desk.doing)).toEqual([en("console.office.doing.idle"), en("console.office.doing.no_claim_status")]);
  });

  test("the phone rings only for the owner's own words", () => {
    const phone = (acceptance_merge: string, ...waits: readonly BbsWaitV1[]) => room([], {
      active: { board: boardOf(500, [], [], { acceptance_merge }), attention: attentionOf(500, 77) }, waits: waitsOf(...waits),
    }).things.find(thing => thing.id === "phone");
    expect(phone("off")!.title).toBe(en("console.office.phone", { pr: 77 }));
    expect(phone("off")!.doing).toBe(en("console.office.phone.words", { pr: 77 }));
    // The orchestrator may merge by itself, or the policy is not known.
    expect(phone("on")).toBeUndefined();
    expect(phone("unknown")).toBeUndefined();
    expect(phone("on", wait("question", 9, "ordinary", null))).toBeUndefined();
    expect(phone("on", wait("pull_request", 5, "deployment", 500))!.doing).toBe(en("home.pane.deploy", { item: "PR #5" }));
  });

  test("the orchestrator and the gatekeeper keep their own family, and a gatekeeper stands only while it reviews", () => {
    const view = room([
      seat("orc", { seat: "orchestrator", agent: "codex", status: "error" }),
      seat("g1", { parent: "500", seat: "gatekeeper", agent: "antigravity", pr: 7, status: "idle" }),
      seat("g2", { parent: "500", seat: "gatekeeper-light", agent: "claude-code", pr: 8 }),
    ]);
    expect(view.orchestrator).toEqual({ family: "codex", tag: `Codex · ${en("console.office.orchestrator")}`, stuck: true });
    expect(view.gatekeeper).toEqual({ family: "claude", tag: `Claude · ${en("console.office.gatekeeper")}`, stuck: false });
    expect(view.desks.map(desk => [desk.id, desk.state])).toEqual([["g1", "resting"]]);
    expect(room([seat("g1", { parent: "500", seat: "gatekeeper", status: "idle" })]).gatekeeper).toBeNull();
  });

  test("a room with more than eight seats draws what needs the owner and names the rest", () => {
    const desks = Array.from({ length: 10 }, (_, index) => ({
      id: `d${index}`, state: index === 9 ? "waiting" : index === 8 ? "stuck" : index < 2 ? "resting" : "working",
    }) as OfficeDesk);
    const seated = seatDesks(desks);
    expect(seated.drawn.map(desk => desk.id)).toEqual(["d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9"]);
    expect(seated.named.map(desk => desk.id)).toEqual(["d0", "d1"]);
  });

  test("a desk shows only the plan of the thread in its own terminal", () => {
    const plan = { message_id: "m1", omitted_steps: 0, steps: [{ text: "Read", status: "completed" as const }, { text: "Write", status: "in_progress" as const }] };
    // Two workers of one agent on one issue: only the first recorded a plan.
    const workers = [{ seat_ref: conversationSeatRef(repo(1), "t1"), plan }, { seat_ref: conversationSeatRef(repo(1), "t2"), plan: null }];
    expect(officeDeskPlan(repo(1), "t1", workers)).toEqual([{ mark: "done", text: "Read" }, { mark: "now", text: "Write" }]);
    expect(officeDeskPlan(repo(1), "t2", workers)).toBeNull();
    expect(officeDeskPlan(repo(1), "t3", workers)).toBeNull();
  });

  test("the room for single issues has its own address", () => {
    const hash = `#board/office/${repo(1)}/loose`;
    const place = parseWorkspaceLocation(hash);
    expect(workspaceHash(place)).toBe(hash);
    expect([boardRoom(place.item), boardRoomIsLoose(place.item)]).toEqual([repo(1), true]);
    expect(boardRoomIsLoose(`office/${repo(1)}`)).toBe(false);
    expect(boardRoom(`office/${repo(1)}/loose/1`)).toBeNull();
  });
});

describe("the office pictures", () => {
  const BUILDING = { width: 576, height: 544 };

  test("every pixel of the building is painted, with finite rectangles on whole device pixels", () => {
    for (const density of [1, 1.25, 1.5, 2]) {
      const rects = paintLayers(BUILDING, [{ name: "building", x: 0, y: 0 }], density);
      const width = BUILDING.width * density;
      let split = 0;
      const painted = new Uint8Array(width * BUILDING.height * density);
      for (const rect of rects) {
        const [x, y, w, h] = [rect.x, rect.y, rect.width, rect.height].map(value => value * density);
        // A NaN or an infinite edge fails this too.
        if (![x!, y!, w!, h!].every(value => Math.abs(value - Math.round(value)) < 1e-6)) split++;
        for (let row = Math.round(y!); row < Math.round(y! + h!); row++) {
          painted.fill(1, row * width + Math.round(x!), row * width + Math.round(x! + w!));
        }
      }
      expect([split, painted.indexOf(0)]).toEqual([0, -1]);
    }
  });

  test("a clip and the scene both cut a layer", () => {
    const clip = { x: 10, y: 10, width: 6, height: 6 };
    const rects = paintLayers({ width: 14, height: 14 }, [{ name: "claude", x: 0, y: 0, clip }], 1);
    expect(rects.length).toBeGreaterThan(0);
    expect(rects.every(rect => rect.x >= 10 && rect.y >= 10 && rect.x + rect.width <= 14 && rect.y + rect.height <= 14)).toBe(true);
  });

  test("a floor has one full room or two with a wall, and no worker sits in the wall", () => {
    const worker = { family: "codex", state: "working" } as const;
    const floor = (rooms: number): OfficeFloor => ({
      id: "r", repository: "r", state: "lit", waiting: false,
      rooms: Array.from({ length: rooms }, (_, index) => ({ id: `r:${index}`, title: "", waiting: false, workers: Array(9).fill(worker) })),
    });
    const view = { ...building([]), floors: [floor(1), floor(2)] };
    const scene = buildingScene(view);
    expect(scene.layers.filter(layer => layer.name === "wall")).toEqual([{ name: "wall", ...floorPlan(1, 2).wall! }]);
    // The floors without a repository are dark and empty: the sample workers of the building picture never show.
    expect(scene.layers.filter(layer => layer.name === "floor-dark").map(layer => layer.y)).toEqual([2, 3, 4, 5].map(index => floorPlan(index, 0).floor.y));
    expect(scene.layers.some(layer => layer.name === "asleep")).toBe(false);
    // Workers without a desk in the picture are counted, not dropped.
    expect(scene.rooms.map(entry => entry.hidden)).toEqual([1, 3, 7]);
    const [left, right] = floorPlan(1, 2).rooms;
    expect(left!.x + left!.width < right!.x).toBe(true);
  });

  test("a long name never leaves its room", () => {
    expect(fitBadge("#180 Bot", 200)).toBe("#180 Bot");
    const cut = fitBadge("repo-harness · #4348 Seat communication: mailbox, native wake", 200);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.length).toBeLessThan(30);
    expect(fitBadge("席位信箱和原生叫醒", 80).length).toBeLessThan(6);
    // A time is never cut, also on another day.
    for (const locale of ["en", "zh"] as const) {
      const check = translate(locale, "console.office.nextCheck", { time: "12-23 09:00" });
      expect(fitBadge(check, BUILDING_NEXT_CHECK.width)).toBe(check);
    }
  });

  test("every picture uses only colors of the palette", () => {
    for (const name of Object.keys(OFFICE_ART) as OfficeArtName[]) {
      const { width, height } = OFFICE_ART[name];
      const rects = paintLayers({ width, height }, [{ name, x: 0, y: 0 }], 1);
      expect(rects.length).toBeGreaterThan(0);
      expect(rects.every(rect => OFFICE_ART_PALETTE.includes(rect.color))).toBe(true);
    }
  });
});
