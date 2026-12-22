import type { BoardAttentionV1 } from "@rh/core/board/attention";
import type { BoardV1 } from "@rh/core/board/board-contract";
import type { BoardParentsSeatV1, BoardParentsV1, BoardSeatsV1 } from "@rh/core/board/board-snapshot/parents";
import type { BbsHomeV1 } from "@rh/core/board/bbs";
import type { QuestionCardV1 } from "@rh/core/board/attention-inbox/ask-question";
import { hcStatusClass } from "@rh/core/board/seats-dispatch/desk";
import { isReviewSeat, isWorkerSeat, type SeatId } from "@rh/core/board/seats-settings";
import { sha256Hex } from "@rh/core/evidence/sha256";
import type { ConversationHost, ConversationThreadV1 } from "@rh/core/operator/conversation";
import { t, type OperatorMessageKey } from "../../i18n";
import type { WorkerFamily } from "../home/home-view";
import { waitItem, waitPaneWords, waitPhrase } from "../home/wait-words";
import { BUILDING_FLOORS, BUILDING_ROOMS_PER_FLOOR } from "./office-layout";
import { officeParents, officeRoom, parentNumber, type OfficeDesk as SeatDesk, type OfficeRepositoryView } from "./office-model";
import type {
  OfficeBuildingView,
  OfficeDesk,
  OfficeDeskState,
  OfficeFact,
  OfficeFloor,
  OfficePerson,
  OfficePlanStep,
  OfficeRoomSummary,
  OfficeRoomView,
  OfficeThing,
} from "./office-view";

// Maps the live reads (parents, seats, board, questions, BBS waits) into the office views.
// A field with no live source stays empty; the view never shows a guess.

/** The four coding agents the office draws, by the `agent` word that hc reports. */
const FAMILY: Readonly<Record<string, WorkerFamily>> = {
  "claude-code": "claude",
  claude: "claude",
  codex: "codex",
  pi: "pi",
  antigravity: "agy",
  agy: "agy",
};

const FAMILY_NAME: Readonly<Record<WorkerFamily, string>> = { claude: "Claude", codex: "Codex", pi: "Pi", agy: "agy" };

export const workerFamily = (agent: string | null): WorkerFamily | null => (agent === null ? null : FAMILY[agent] ?? null);

const isReview = (seat: string) => isReviewSeat(seat as SeatId);
const isGatekeeper = (seat: string) => isReview(seat) && seat !== "reviewer";

// ---------------------------------------------------------------------------------------------------------------
// Seats: what one desk shows.

const isStuckStatus = (status: string | null) => ["blocked", "error"].includes(hcStatusClass(status));

function deskState(desk: SeatDesk, asks: boolean): OfficeDeskState {
  if (asks) return "waiting";
  if (isStuckStatus(desk.status)) return "stuck";
  const word = hcStatusClass(desk.status);
  if (word === "working") return "working";
  // The mailbox started this turn, so the terminal still shows the word of the turn before it.
  if (desk.held) return word === "done" || word === "idle" ? "woken" : "working";
  // Failed tests hold up a worker only while nobody repairs them.
  return desk.state === "ci_failed" && isWorkerSeat(desk.seat) ? "stuck" : "resting";
}

const isRunning = (state: OfficeDeskState) => state === "working" || state === "woken";

/** The seat that asks, per issue: a reviewer can sit on the same issue, so only a worker asks, the running one first. */
function askers(desks: readonly SeatDesk[], issues: ReadonlySet<number>): ReadonlySet<string> {
  return new Set([...issues].flatMap(issue => {
    const own = desks.filter(desk => desk.issue === issue && isWorkerSeat(desk.seat));
    return (own.find(desk => isRunning(deskState(desk, false))) ?? own[0])?.address ?? [];
  }));
}

function doingWords(desk: SeatDesk, state: OfficeDeskState, claimed: boolean): string {
  const words = (id: string) => t(`console.office.doing.${id}` as OperatorMessageKey);
  if (state === "waiting") return words("question");
  if (state === "woken") return words("woken");
  if (desk.status_msg !== null) return desk.status_msg;
  const word = hcStatusClass(desk.status);
  if (word === "blocked" || word === "error") return words(word);
  if (state === "working") {
    if (isReview(desk.seat)) return words("reviewing");
    if (desk.state === "unknown") return words("working");
    return words(["ci_pending", "ci_failed", "acceptance_queue"].includes(desk.state) ? desk.state : "coding");
  }
  if (word === "unreported" || word === "other") return words("unreported");
  // The claim is the start. Without a status comment, the terminal's own word says more than "not started".
  const own = isReview(desk.seat) || desk.state === "coding" || (claimed && desk.state === "no_claim_status");
  return words(own ? word : desk.state);
}

// ---------------------------------------------------------------------------------------------------------------
// Waits: what the BBS says waits for the owner, and which room holds it.

/** One owner wait from the BBS, joined to its registered repository. */
export interface OfficeWait {
  readonly id: string;
  readonly repositoryId: string;
  readonly repository: string;
  readonly parent: number | null;
  /** The issue of a question card. The BBS names no parent for a question, so the seat or the board that has the issue gives the room. */
  readonly questionIssue: number | null;
  /** The digest of the question's id, which joins the wait to its card. */
  readonly questionDigest: string | null;
  readonly item: string;
  readonly title: string;
  /** What the owner says in the orchestrator window. Null for a question that its card can answer. */
  readonly words: string | null;
}

/** BBS owner waits of the registered repositories. `names` maps the operator id to the repository's name. */
export function officeWaits(home: BbsHomeV1, names: ReadonlyMap<string, string>): readonly OfficeWait[] {
  const operator = new Map(home.repositories.map(card => [card.repository_id, card.operator_repository_id]));
  return home.owner_waits.flatMap(wait => {
    const repositoryId = operator.get(wait.repository_id);
    const repository = repositoryId === undefined ? undefined : names.get(repositoryId);
    if (repositoryId === undefined || repository === undefined) return [];
    return [{
      // Two parents of one repository can report the same item.
      id: `${repositoryId}:${wait.parent ?? 0}:${wait.id}`,
      repositoryId,
      repository,
      parent: wait.parent,
      questionIssue: wait.target_kind === "question" ? wait.target_number : null,
      questionDigest: wait.target_kind === "question" ? wait.id : null,
      item: waitItem(wait),
      title: waitPhrase(wait),
      words: wait.target_kind === "question" && wait.category === "ordinary" ? null : waitPaneWords(wait),
    }];
  });
}

/** The reads that place a wait: the live seats, and the boards that are read. */
export interface OfficeWaitFacts {
  readonly seats: BoardSeatsV1 | null;
  readonly boards: readonly BoardV1[];
}

export const officeWaitFacts = (view: OfficeRepositoryView): OfficeWaitFacts =>
  view.kind === "ready"
    ? { seats: view.seats, boards: [...view.boards.values()].flatMap(read => (read.state === "ok" ? [read.board] : [])) }
    : { seats: null, boards: [] };

/** The parent whose room holds a wait. Null: the room for work with no parent. Undefined: no read places it. */
export function officeWaitParent(wait: OfficeWait, facts: OfficeWaitFacts): number | null | undefined {
  if (wait.parent !== null) return wait.parent;
  if (wait.questionIssue === null) return undefined;
  const seat = liveSeats(facts.seats).find(row => row.issue === wait.questionIssue && isWorkerSeat(row.seat));
  if (seat !== undefined) return parentNumber(seat.parent);
  return facts.boards.find(board => board.items.some(item => item.number === wait.questionIssue))?.parent.number;
}

/**
 * Whether a wait belongs to one room. A wait that no read places belongs to the only room of a repository with no parent at
 * work. Beside other rooms it proves no loose issue, so the floor shows it instead. A question of that kind also shows in a
 * room whose board is not read, because it may be there: an unread board never means "nothing waits".
 */
export function officeWaitInRoom(wait: OfficeWait, repositoryId: string, parent: number | null, facts: OfficeWaitFacts): boolean {
  if (wait.repositoryId !== repositoryId) return false;
  const place = officeWaitParent(wait, facts);
  if (place !== undefined) return place === parent;
  if (parent === null) return facts.seats === null || officeParents(null, facts.seats).length === 0;
  return wait.questionIssue !== null && !facts.boards.some(board => board.parent.number === parent);
}

/**
 * Whether the BBS measured the waits of every one of these repositories: a fresh card with a count.
 * A failed, stale or missing read is unknown, never zero.
 */
export function officeWaitsKnown(home: BbsHomeV1 | null, repositoryIds: readonly string[]): boolean {
  return repositoryIds.every(id => freshCard(home, id)?.owner_waits != null);
}

function freshCard(home: BbsHomeV1 | null, repositoryId: string) {
  const card = home?.repositories.find(entry => entry.operator_repository_id === repositoryId);
  return card?.freshness === "fresh" ? card : null;
}

/** When the next check of these repositories runs. A time that is over proves no check. */
export function officeNextCheck(home: BbsHomeV1 | null, repositoryIds: readonly string[], now: number): string | null {
  return repositoryIds
    .flatMap(id => home?.repositories.find(card => card.operator_repository_id === id)?.next_check_at ?? [])
    .filter(at => Date.parse(at) > now)
    .sort((left, right) => Date.parse(left) - Date.parse(right))[0] ?? null;
}

/** The letters of a repository that nobody has opened. */
export const officeUnread = (home: BbsHomeV1 | null, repositoryId: string): number | null =>
  freshCard(home, repositoryId)?.unread ?? null;

// ---------------------------------------------------------------------------------------------------------------
// Rooms: one per parent with a live seat, and one for the work that names no parent.

type LiveSeat = Extract<BoardParentsSeatV1, { readonly seat_status: "observed" }>;

const liveSeats = (seats: BoardSeatsV1 | null): readonly LiveSeat[] =>
  (seats?.seats ?? []).flatMap(seat => (seat.seat_status === "observed" && seat.state === "live" ? [seat] : []));

/** `loose`: the work that names no parent. `repository`: whatever the repository's own address opens. */
export interface OfficeRoomAddress {
  readonly repositoryId: string;
  readonly room: number | "loose" | "repository";
}

export const officeRoomId = (address: OfficeRoomAddress) => `${address.repositoryId}:${address.room}`;

export function officeRoomAddress(id: string): OfficeRoomAddress | null {
  const at = id.lastIndexOf(":");
  const room = id.slice(at + 1);
  if (at <= 0) return null;
  if (room === "loose" || room === "repository") return { repositoryId: id.slice(0, at), room };
  const parent = parentNumber(room);
  return parent === null ? null : { repositoryId: id.slice(0, at), room: parent };
}

/** The seats of one room: its own, and an orchestrator that names no parent, because it leads every room. */
function roomSeats(seats: BoardSeatsV1, parent: number | null): BoardSeatsV1 {
  return {
    ...seats,
    seats: liveSeats(seats).filter(seat =>
      parentNumber(seat.parent) === parent || (seat.seat === "orchestrator" && parentNumber(seat.parent) === null)),
  };
}

const parentTitle = (number: number, list: BoardParentsV1 | null): string => {
  const title = list?.parents.find(parent => parent.number === number)?.title;
  return title === undefined ? `#${number}` : `#${number} ${title}`;
};

export interface OfficeLiveRepository {
  readonly id: string;
  readonly name: string;
  readonly view: OfficeRepositoryView;
}

interface BuiltRoom {
  readonly summary: OfficeRoomSummary;
  readonly busy: number;
  readonly stuck: number;
}

interface BuiltFloor {
  readonly floor: Omit<OfficeFloor, "rooms" | "waiting">;
  readonly rooms: readonly BuiltRoom[];
  /** Orchestrators that are stuck. One without a parent leads every room, so the floor counts it, not its rooms. */
  readonly stuckLeads: number;
  /** Whether a wait belongs to no room of this floor. */
  readonly unplaced: boolean;
}

function buildFloor(repository: OfficeLiveRepository, all: readonly OfficeWait[]): BuiltFloor {
  const { id, name, view } = repository;
  const waits = all.filter(wait => wait.repositoryId === id);
  const floor = { id: officeRoomId({ repositoryId: id, room: "repository" }), repository: name };
  if (view.kind !== "ready") {
    return { floor: { ...floor, state: view.kind === "loading" ? "reading" : "failed" }, rooms: [], stuckLeads: 0, unplaced: waits.length > 0 };
  }
  const { seats } = view;
  const list = view.parents.kind === "ready" ? view.parents.list : null;
  const parents = officeParents(list, seats);
  const loose = liveSeats(seats).some(seat => parentNumber(seat.parent) === null && seat.seat !== "orchestrator");
  const alone = parents.length === 0 && !loose && liveSeats(seats).length > 0;
  const facts = officeWaitFacts(view);
  const placed = new Set<string>();
  const rooms = [...parents, ...(loose || alone ? [null] : [])].map((parent): BuiltRoom => {
    const own = roomSeats(seats, parent);
    // The board attention does not change a desk, so the building does not need it.
    const board = facts.boards.find(entry => entry.parent.number === parent);
    const room = officeRoom(own, board !== undefined
      ? { board, attention: { protocol: 2, kind: "repo-harness.board-attention", parent: board.parent.number, observed_at: board.observed_at, findings: [], unevaluated: [] } }
      : null);
    const inRoom = waits.filter(wait => officeWaitInRoom(wait, id, parent, facts));
    for (const wait of inRoom) placed.add(wait.id);
    const asking = askers(room.desks, new Set(inRoom.flatMap(wait => wait.questionIssue ?? [])));
    const states = room.desks.map(desk => ({ desk, state: deskState(desk, asking.has(desk.address)) }));
    return {
      summary: {
        id: officeRoomId({ repositoryId: id, room: parent ?? (loose ? "loose" : "repository") }),
        title: parent !== null ? parentTitle(parent, list) : loose ? t("console.office.loose") : "",
        waiting: inRoom.length > 0,
        workers: states.filter(({ state }) => state !== "resting").map(({ desk, state }) => ({ family: workerFamily(desk.agent), state })),
      },
      busy: states.filter(({ desk, state }) => isWorkerSeat(desk.seat) && isRunning(state)).length,
      stuck: states.filter(({ state }) => state === "stuck").length,
    };
  });
  return {
    floor: { ...floor, state: rooms.length > 0 ? "lit" : "idle" },
    rooms,
    stuckLeads: liveSeats(seats).filter(seat => seat.seat === "orchestrator" && isStuckStatus(seat.status)).length,
    unplaced: waits.some(wait => !placed.has(wait.id)),
  };
}

/** What the owner looks for first: a wait, then a stop, then work. The order is otherwise the registry's and the list's. */
const roomRank = (room: BuiltRoom) => (room.summary.waiting ? 0 : room.stuck > 0 ? 1 : room.busy > 0 ? 2 : 3);
const FLOOR_RANK: Readonly<Record<OfficeFloor["state"], number>> = { lit: 0, failed: 1, reading: 1, idle: 2 };

export function officeBuildingView(input: {
  readonly repositories: readonly OfficeLiveRepository[];
  readonly waits: readonly OfficeWait[];
  /** False when any repository's waits are unknown; the total is then not shown. */
  readonly waitsKnown: boolean;
  readonly nextCheck: string | null;
  readonly age: (iso: string) => string;
}): OfficeBuildingView {
  const built = input.repositories.map(repository => buildFloor(repository, input.waits));
  const ranked = [...built].sort((left, right) => FLOOR_RANK[left.floor.state] - FLOOR_RANK[right.floor.state]);
  const more: { id: string; label: string; waiting: boolean }[] = [];
  const floors = ranked.flatMap(({ floor, rooms: all, unplaced }, index): OfficeFloor[] => {
    const label = (title: string) => (title === "" ? floor.repository : `${floor.repository} · ${title}`);
    const named = (rooms: readonly BuiltRoom[]) =>
      rooms.map(({ summary }) => ({ id: summary.id, label: label(summary.title), waiting: summary.waiting }));
    const rooms = [...all].sort((left, right) => roomRank(left) - roomRank(right));
    if (index >= BUILDING_FLOORS) {
      more.push(...(rooms.length > 0 ? named(rooms) : [{ id: floor.id, label: label(floorWords(floor.state)), waiting: unplaced }]));
      return [];
    }
    more.push(...named(rooms.slice(BUILDING_ROOMS_PER_FLOOR)));
    return [{ ...floor, waiting: unplaced, rooms: rooms.slice(0, BUILDING_ROOMS_PER_FLOOR).map(room => room.summary) }];
  });
  const sum = (count: (room: BuiltRoom) => number) =>
    built.reduce((total, { rooms }) => total + rooms.reduce((part, room) => part + count(room), 0), 0);
  // The oldest read speaks for the page: a newer one would hide a repository that stopped reporting.
  const observed = input.repositories.flatMap(({ view }) => (view.kind === "ready" ? [view.seats.observed_at] : [])).sort()[0];
  return {
    updated: observed === undefined ? null : input.age(observed),
    waiting: input.waitsKnown ? input.waits.length : null,
    busy: sum(room => room.busy),
    stuck: sum(room => room.stuck) + built.reduce((total, floor) => total + floor.stuckLeads, 0),
    partial: built.some(({ floor }) => floor.state === "reading" || floor.state === "failed"),
    nextCheck: input.nextCheck,
    floors,
    queue: input.waits.map(({ id, title, repository }) => ({ id, title, repository })),
    more,
  };
}

/** What a floor without a lit room says beside its name. A sleeping floor needs no word. */
export function floorWords(state: OfficeFloor["state"]): string {
  return state === "reading" ? t("console.office.floor.reading") : state === "failed" ? t("console.office.floor.failed") : "";
}

// ---------------------------------------------------------------------------------------------------------------
// One room.

function deskTag(desk: SeatDesk): string {
  const family = workerFamily(desk.agent);
  const who = family === null ? desk.agent ?? desk.seat : FAMILY_NAME[family];
  return desk.issue !== null ? `${who} #${desk.issue}` : desk.pr !== null ? `${who} PR #${desk.pr}` : who;
}

function person(seat: { readonly agent: string | null; readonly status: string | null }, role: string): OfficePerson {
  const family = workerFamily(seat.agent);
  const who = family === null ? seat.agent : FAMILY_NAME[family];
  return { family, tag: who === null ? role : `${who} · ${role}`, stuck: isStuckStatus(seat.status) };
}

const HOST: Readonly<Record<WorkerFamily, ConversationHost>> = { claude: "claude", codex: "codex", pi: "pi", agy: "agy" };
const MARK = { completed: "done", in_progress: "now", pending: "later" } as const;

/**
 * The plan of the worker thread behind one desk. Null when no thread, or more than one, has the desk's issue and agent:
 * the office does not guess whose plan it is.
 */
export function officeDeskPlan(
  desk: { readonly issue: number | null; readonly family: WorkerFamily | null },
  workers: readonly Pick<ConversationThreadV1, "issue" | "host" | "plan">[],
): readonly OfficePlanStep[] | null {
  const { issue, family } = desk;
  if (issue === null || family === null) return null;
  const own = workers.filter(thread => thread.issue === issue && thread.host === HOST[family]);
  return own.length === 1 && own[0]!.plan !== null
    ? own[0]!.plan.steps.map(step => ({ mark: MARK[step.status], text: step.text }))
    : null;
}

export interface OfficeReadPlan {
  readonly steps: readonly OfficePlanStep[];
  readonly at: string;
}

export function officeRoomView(input: {
  readonly repository: string;
  /** Null for the work that names no parent. */
  readonly parent: number | null;
  readonly parents: BoardParentsV1 | null;
  readonly seats: BoardSeatsV1;
  readonly active: { readonly board: BoardV1; readonly attention: BoardAttentionV1 } | null;
  readonly questions: readonly QuestionCardV1[];
  readonly waits: readonly OfficeWait[];
  readonly waitsKnown: boolean;
  readonly unread: number | null;
  /** The plans that the owner's presses read, by desk. */
  readonly plans: ReadonlyMap<string, OfficeReadPlan>;
  readonly nextCheck: string | null;
  readonly age: (iso: string) => string;
}): OfficeRoomView {
  const room = officeRoom(roomSeats(input.seats, input.parent), input.active);
  const board = input.active?.board ?? null;
  const open = input.questions.filter(card => card.status === "open" && card.issue !== null);
  // The BBS keeps a wait until its next check. The card already says that the owner answered, so the desk works again.
  // The counts keep to the BBS, as in the building, the repository list and Home.
  const answered = new Set(input.questions.filter(card => card.status === "answered").map(card => sha256Hex(card.question_id)));
  const asked = input.waits.filter(wait => wait.questionDigest === null || !answered.has(wait.questionDigest));
  const asking = askers(room.desks, new Set([
    ...open.map(card => card.issue!), ...asked.flatMap(wait => wait.questionIssue ?? []),
  ]));
  const seated = room.desks.map(desk => ({ desk, state: deskState(desk, asking.has(desk.address)) }));
  const gate = seated.find(({ desk, state }) => isGatekeeper(desk.seat) && isRunning(state)) ?? null;
  const titled = (desk: SeatDesk) => (desk.title === null ? deskTag(desk) : desk.issue === null ? desk.title : `#${desk.issue} ${desk.title}`);
  const desks = seated.filter(entry => entry !== gate).map(({ desk, state }): OfficeDesk => {
    const card = state === "waiting" ? open.find(entry => entry.issue === desk.issue) : undefined;
    const claim = isWorkerSeat(desk.seat) ? board?.items.find(item => item.number === desk.drawerIssue)?.claim : undefined;
    const claimed = claim?.status === "active";
    const plan = input.plans.get(desk.address);
    return {
      id: desk.address,
      family: workerFamily(desk.agent),
      tag: deskTag(desk),
      title: titled(desk),
      doing: doingWords(desk, state, claimed),
      state,
      plan: plan?.steps ?? [],
      planRead: plan === undefined ? null : input.age(plan.at),
      since: claimed ? input.age(claim.created_at) : null,
      question: card === undefined ? null : {
        id: card.question_id,
        text: card.question,
        choices: card.answerable_by_card ? card.choices.map(choice => ({ id: choice.id, label: choice.label })) : [],
        words: card.answerable_by_card ? null
          : waitPaneWords({ category: card.boundary, target_kind: "question", target_number: card.issue }),
        answer: null,
      },
    };
  });
  const things: OfficeThing[] = [];
  const orchestrator = room.orchestrator === null ? null : person(room.orchestrator, t("console.office.orchestrator"));
  if (room.orchestrator !== null) {
    const word = hcStatusClass(room.orchestrator.status);
    things.push({
      id: "orchestrator",
      title: orchestrator!.tag,
      doing: room.orchestrator.status_msg ?? t(`console.office.doing.${word === "other" ? "unreported" : word}` as OperatorMessageKey),
      action: "chat",
      facts: [
        ...(input.waitsKnown ? [{ label: t("console.office.orchestrator.waits"), value: String(input.waits.length) }] : []),
        {
          label: t("console.office.orchestrator.busy"),
          value: String(seated.filter(({ desk, state }) => isWorkerSeat(desk.seat) && isRunning(state)).length),
        },
        ...(input.nextCheck === null ? [] : [{ label: t("console.office.orchestrator.next"), value: input.nextCheck }]),
      ],
    });
  }
  const gatekeeper = gate === null ? null : person(gate.desk, t("console.office.gatekeeper"));
  if (gate !== null) {
    const { desk, state } = gate;
    things.push({
      id: "gatekeeper",
      title: gatekeeper!.tag,
      doing: doingWords(desk, state, false),
      action: null,
      facts: desk.pr === null && desk.issue === null ? []
        : [{ label: desk.pr === null ? `#${desk.issue}` : `PR #${desk.pr}`, value: desk.title ?? "" }],
    });
  }
  if (input.unread !== null && input.unread > 0) {
    things.push({ id: "mailbox", title: t("console.office.mailbox", { count: input.unread }), doing: null, action: "chat", facts: [] });
  }
  // The phone rings only for the owner's own words. Where the orchestrator may merge, an accepted PR waits for nobody.
  const merges = board?.acceptance_merge !== "off" ? [] : [...new Set(input.active!.attention.findings
    .filter(finding => finding.rule === "A1").flatMap(finding => finding.pull_requests))];
  const asks = [
    ...merges.map(pr => ({ title: t("console.office.phone", { pr }), words: t("console.office.phone.words", { pr }) })),
    ...input.waits.flatMap(wait => (wait.words === null ? [] : [{ title: wait.title, words: wait.words }])),
  ];
  if (asks.length > 0) {
    things.push({
      id: "phone",
      title: asks[0]!.title,
      doing: asks[0]!.words,
      action: "pane",
      facts: asks.slice(1).map((ask, index): OfficeFact => ({ label: index === 0 ? t("console.office.phone.more") : "", value: ask.title })),
    });
  }
  if (room.queue.length > 0) {
    things.push({
      id: "bench",
      title: t("console.office.bench"),
      doing: null,
      action: null,
      facts: room.queue.map(entry => ({ label: `PR #${entry.pr}`, value: entry.title })),
    });
  }
  const accepted = board?.pull_requests.filter(pr => pr.state === "open" && pr.acceptance.status === "accepted") ?? [];
  if (accepted.length > 0) {
    things.push({
      id: "batch",
      title: t("console.office.batch", { count: accepted.length }),
      doing: null,
      action: null,
      facts: accepted.map(pr => ({
        label: `PR #${pr.number}`,
        value: board!.items.find(item => item.pull_requests.includes(pr.number))?.title ?? pr.head_ref,
      })),
    });
  }
  if (input.waits.length > 0) {
    things.push({
      id: "door",
      title: t("console.office.door", { count: input.waits.length }),
      doing: null,
      action: null,
      facts: input.waits.map(wait => ({ label: wait.item, value: wait.words ?? t("console.office.door.question") })),
    });
  }
  return {
    repository: input.repository,
    title: input.parent !== null ? parentTitle(input.parent, input.parents) : room.desks.length > 0 ? t("console.office.loose") : "",
    waiting: input.waitsKnown ? input.waits.length : null,
    desks,
    things,
    orchestrator,
    gatekeeper,
    unread: input.unread,
  };
}
