import type { BoardAttentionV1 } from "@rh/core/board/attention";
import type { BoardV1 } from "@rh/core/board/board-contract";
import { joinBoardParents, type BoardSeatsV1 } from "@rh/core/board/board-snapshot/parents";
import type { BbsHomeV1 } from "@rh/core/board/bbs";
import type { QuestionCardV1 } from "@rh/core/board/attention-inbox/ask-question";
import { isBusySeat, type DeskState } from "@rh/core/board/seats-dispatch/desk";
import { isWorkerSeat } from "@rh/core/board/seats-settings";
import { t, type OperatorMessageKey } from "../../i18n";
import type { WorkerFamily } from "../home/home-view";
import { BUILDING_ROOMS } from "./office-layout";
import { officeCard, officeRoom, type OfficeRepositoryView } from "./office-model";
import type {
  OfficeBuildingView,
  OfficeDesk,
  OfficeDeskState,
  OfficeQueueItem,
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

const STUCK: ReadonlySet<DeskState> = new Set(["blocked", "error", "ci_failed"]);

/** The floors of the building picture, top first; floor 0 has two rooms. */
const FLOORS = [...new Set(Object.keys(BUILDING_ROOMS).map(key => Number(key.split(":")[0])))].sort((a, b) => a - b);
const roomsOnFloor = (floor: number) => Object.keys(BUILDING_ROOMS).filter(key => key.startsWith(`${floor}:`)).length;

/** One owner wait from the BBS, joined to its registered repository. */
export interface OfficeWait {
  readonly id: string;
  readonly repositoryId: string;
  readonly parent: number | null;
  readonly kind: OfficeQueueItem["kind"];
  readonly target: string;
  /** The issue of a question card. The BBS names no parent for a question, so its room is the parent board that holds the issue. */
  readonly questionIssue: number | null;
}

/**
 * Whether a wait belongs to one parent's room: its parent, or a question on an issue of that parent's board.
 * The room of a repository with no parent at work (parent null) is its only room, so it holds every wait that names no parent.
 */
export function officeWaitInRoom(wait: OfficeWait, repositoryId: string, parent: number | null, issues: ReadonlySet<number>): boolean {
  if (wait.repositoryId !== repositoryId) return false;
  if (wait.parent !== null) return wait.parent === parent;
  if (parent === null) return true;
  return wait.questionIssue !== null && issues.has(wait.questionIssue);
}

/** The issues on one parent's board, or null while that board is not read. */
const boardIssues = (view: OfficeRepositoryView, parent: number): ReadonlySet<number> | null => {
  const read = view.kind === "ready" ? view.boards.get(parent) : undefined;
  return read?.state === "ok" ? new Set(read.board.items.map(item => item.number)) : null;
};

/**
 * Whether a room shows a wait. A question that no read board of the repository holds may be this room's
 * while its board is not read, so it counts here: an unread board is never "nothing waits".
 */
function roomWaiting(waits: readonly OfficeWait[], view: OfficeRepositoryView, repositoryId: string, parent: number): boolean {
  const issues = boardIssues(view, parent);
  if (issues !== null) return waits.some(wait => officeWaitInRoom(wait, repositoryId, parent, issues));
  const placed = view.kind === "ready"
    ? [...view.boards.values()].flatMap(read => read.state === "ok" ? read.board.items.map(item => item.number) : [])
    : [];
  return waits.some(wait => wait.repositoryId === repositoryId && (wait.parent === null
    ? wait.questionIssue !== null && !placed.includes(wait.questionIssue)
    : wait.parent === parent));
}

export interface OfficeLiveRepository {
  readonly id: string;
  readonly name: string;
  readonly view: OfficeRepositoryView;
}

/** A room of the building, as the page opens it. */
export interface OfficeRoomAddress {
  readonly repositoryId: string;
  readonly parent: number;
}

export const officeRoomId = (address: OfficeRoomAddress) => `${address.repositoryId}:${address.parent}`;

export function officeRoomAddress(id: string): OfficeRoomAddress | null {
  const at = id.lastIndexOf(":");
  const parent = Number(id.slice(at + 1));
  return at > 0 && Number.isSafeInteger(parent) && parent > 0 ? { repositoryId: id.slice(0, at), parent } : null;
}

/** BBS owner waits of the registered repositories. `names` maps the operator id to the repository's name. */
export function officeWaits(home: BbsHomeV1, names: ReadonlyMap<string, string>): readonly OfficeWait[] {
  const operator = new Map(home.repositories.map(card => [card.repository_id, card.operator_repository_id]));
  return home.owner_waits.flatMap(wait => {
    const repositoryId = operator.get(wait.repository_id);
    const name = repositoryId === undefined ? undefined : names.get(repositoryId);
    if (repositoryId === undefined || name === undefined) return [];
    const number = wait.target_number ?? wait.parent;
    return [{
      id: `${repositoryId}:${wait.id}`,
      repositoryId,
      parent: wait.parent,
      kind: wait.target_kind === "question" && wait.category === "ordinary" ? "question" : "authorization",
      target: number === null ? name : `${name} #${number}`,
      questionIssue: wait.target_kind === "question" ? wait.target_number : null,
    }];
  });
}

/**
 * Whether the BBS measured the waits of every one of these repositories: a fresh card with a count.
 * A failed, stale or missing read is unknown, never zero.
 */
export function officeWaitsKnown(home: BbsHomeV1 | null, repositoryIds: readonly string[]): boolean {
  if (home === null) return false;
  return repositoryIds.every(id => {
    const card = home.repositories.find(entry => entry.operator_repository_id === id);
    return card !== undefined && card.freshness === "fresh" && card.owner_waits !== null;
  });
}

/** When the repository's next check runs, from its BBS card. */
export function officeNextCheck(home: BbsHomeV1 | null, repositoryId: string): string | null {
  return home?.repositories.find(card => card.operator_repository_id === repositoryId)?.next_check_at ?? null;
}

const busyWorkers = (seats: BoardSeatsV1, parent: string | null) =>
  seats.seats.filter(seat => seat.state === "live" && isWorkerSeat(seat.seat) && isBusySeat(seat)
    && (parent === null || seat.parent === parent));

export function officeBuildingView(input: {
  readonly repositories: readonly OfficeLiveRepository[];
  readonly waits: readonly OfficeWait[];
  /** False when any repository's waits are unknown; the total is then not shown. */
  readonly waitsKnown: boolean;
  readonly age: (iso: string) => string;
}): OfficeBuildingView {
  const cards = input.repositories.map(repository => ({
    repository,
    card: repository.view.kind === "ready" ? officeCard(repository.view) : null,
  }));
  // Busy repositories take the upper floors; the order is otherwise the registry's.
  const ranked = [...cards].sort((a, b) => Number(!(a.card?.lit ?? false)) - Number(!(b.card?.lit ?? false)));
  const placed = ranked.slice(0, FLOORS.length);
  const rooms: OfficeRoomSummary[] = [];
  const empty: { floor: number; repository: string }[] = [];
  let observed: string | null = null;
  for (const [floor, { repository }] of placed.entries()) {
    const view = repository.view;
    if (view.kind !== "ready") {
      empty.push({ floor, repository: repository.name });
      continue;
    }
    if (observed === null || view.seats.observed_at > observed) observed = view.seats.observed_at;
    const active = view.parents.kind === "ready"
      ? joinBoardParents(view.parents.list, view.seats).parents.filter(parent => parent.seats > 0)
      : [];
    if (active.length === 0) {
      empty.push({ floor, repository: repository.name });
      continue;
    }
    for (const [room, parent] of active.slice(0, roomsOnFloor(floor)).entries()) {
      rooms.push({
        id: officeRoomId({ repositoryId: repository.id, parent: parent.number }),
        floor,
        room,
        repository: repository.name,
        title: `#${parent.number} ${parent.title}`,
        waiting: roomWaiting(input.waits, view, repository.id, parent.number),
        workers: busyWorkers(view.seats, String(parent.number)).flatMap(seat => workerFamily(seat.agent) ?? []),
      });
    }
  }
  let busy = 0;
  let stuck = 0;
  for (const { repository, card } of cards) {
    stuck += card?.room.desks.filter(desk => STUCK.has(desk.state)).length ?? 0;
    if (repository.view.kind === "ready") busy += busyWorkers(repository.view.seats, null).length;
  }
  return {
    updated: observed === null ? null : input.age(observed),
    waiting: input.waitsKnown ? input.waits.length : null,
    busy,
    stuck,
    rooms,
    empty,
    queue: input.waits.map(wait => ({ id: wait.id, kind: wait.kind, target: wait.target })),
    others: ranked.slice(FLOORS.length).map(entry => entry.repository.name),
  };
}

function deskTag(family: WorkerFamily | null, agent: string | null, seat: string, issue: number | null, pr: number | null): string {
  const who = family === null ? agent ?? seat : FAMILY_NAME[family];
  return issue !== null ? `${who} #${issue}` : pr !== null ? `${who} PR #${pr}` : who;
}

export function officeRoomView(input: {
  readonly repository: string;
  /** Null for a repository with no parent at work: the room then holds the seats that name no parent. */
  readonly parent: number | null;
  readonly parentTitle: string | null;
  readonly seats: BoardSeatsV1;
  readonly active: { readonly board: BoardV1; readonly attention: BoardAttentionV1 } | null;
  readonly questions: readonly QuestionCardV1[];
  readonly waits: readonly OfficeWait[];
  readonly waitsKnown: boolean;
  readonly nextCheck: string | null;
  readonly age: (iso: string) => string;
  readonly clock: (iso: string) => string;
}): OfficeRoomView {
  const parent = input.parent === null ? null : String(input.parent);
  // The room holds the parent's own seats, and an orchestrator seat that names no parent.
  const seats: BoardSeatsV1 = {
    ...input.seats,
    seats: input.seats.seats.filter(seat => seat.parent === parent || (seat.parent === null && seat.seat === "orchestrator")),
  };
  const room = officeRoom(seats, input.active);
  const board = input.active?.board ?? null;
  const open = input.questions.filter(card => card.status === "open");
  const desks: OfficeDesk[] = room.desks.map(desk => {
    const family = workerFamily(desk.agent);
    const card = desk.issue === null ? undefined : open.find(entry => entry.issue === desk.issue);
    const claim = board?.items.find(item => item.number === desk.drawerIssue)?.claim_status;
    const state: OfficeDeskState = STUCK.has(desk.state) ? "stuck" : card ? "waiting" : "working";
    return {
      id: desk.address,
      family,
      tag: deskTag(family, desk.agent, desk.seat, desk.issue, desk.pr),
      title: desk.title === null ? deskTag(family, desk.agent, desk.seat, desk.issue, desk.pr)
        : desk.issue === null ? desk.title : `#${desk.issue} ${desk.title}`,
      doing: desk.status_msg ?? t((card ? "console.office.doing.question" : `console.office.doing.${desk.state}`) as OperatorMessageKey),
      state,
      plan: [],
      since: claim?.status_kind === "observed" ? input.age(claim.created_at) : null,
      question: card === undefined ? null : {
        id: card.question_id,
        text: card.question,
        choices: card.answerable_by_card ? card.choices.map(choice => ({ id: choice.id, label: choice.label })) : [],
        answer: null,
      },
    };
  });
  const things: OfficeThing[] = [];
  if (room.orchestrator !== null) {
    things.push({
      id: "orchestrator",
      title: t("console.office.orchestrator"),
      doing: room.orchestrator.status_msg,
      action: "chat",
      facts: [
        ...(input.waitsKnown ? [{ label: t("console.office.orchestrator.waits"), value: String(input.waits.length) }] : []),
        { label: t("console.office.orchestrator.busy"), value: String(room.busy_workers) },
        ...(input.nextCheck === null ? [] : [{ label: t("console.office.orchestrator.next"), value: input.clock(input.nextCheck) }]),
      ],
    });
  }
  const merges = [...new Set(input.active?.attention.findings
    .filter(finding => finding.rule === "A1").flatMap(finding => finding.pull_requests) ?? [])];
  if (merges.length > 0) {
    things.push({
      id: "phone",
      title: t("console.office.phone", { pr: merges[0]! }),
      doing: null,
      action: "pane",
      facts: [
        { label: t("console.office.phone.how"), value: t("console.office.phone.words", { pr: merges[0]! }) },
        ...(merges.length > 1 ? [{ label: t("console.office.phone.more"), value: merges.slice(1).map(pr => `#${pr}`).join(" ") }] : []),
      ],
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
      facts: input.waits.map(wait => ({ label: wait.target, value: t(`console.wait.${wait.kind}` as OperatorMessageKey) })),
    });
  }
  return {
    repository: input.repository,
    title: input.parent === null ? "" : input.parentTitle === null ? `#${input.parent}` : `#${input.parent} ${input.parentTitle}`,
    waiting: input.waitsKnown ? input.waits.length : null,
    desks,
    things,
    gatekeeperPresent: false,
  };
}
