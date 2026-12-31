import type { WorkerFamily } from "../home/home-view";

/** One owner wait, in the words that Home uses for it. */
export interface OfficeQueueItem {
  readonly id: string;
  readonly title: string;
  readonly repository: string;
}

/**
 * `woken`: a letter woke the worker and its turn runs. `resting`: no turn runs, so nothing in the picture says that it
 * works.
 */
export type OfficeDeskState = "working" | "waiting" | "stuck" | "woken" | "resting";

/** One room of a floor: one parent, or the work that names no parent. */
export interface OfficeRoomSummary {
  readonly id: string;
  /** Empty for a repository whose orchestrator works alone. */
  readonly title: string;
  readonly waiting: boolean;
  /** The seats with something to show, in desk order. A null family is an agent that has no picture. */
  readonly workers: readonly { readonly family: WorkerFamily | null; readonly state: OfficeDeskState }[];
}

export interface OfficeFloor {
  /** The address of the repository's own room, for a floor with no room of its own. */
  readonly id: string;
  readonly repository: string;
  /** Only a completed read makes a floor `idle`; `reading` and `failed` say that nothing is known. */
  readonly state: "lit" | "idle" | "reading" | "failed";
  /** Something of this repository waits for the owner and no read says in which room. */
  readonly waiting: boolean;
  /** At most two: a floor has space for two rooms. */
  readonly rooms: readonly OfficeRoomSummary[];
}

export interface OfficeBuildingView {
  readonly updated: string | null;
  /** Null while any repository's waits are unread, stale or unmeasured: a partial count is never shown as the total. */
  readonly waiting: number | null;
  readonly busy: number;
  readonly stuck: number;
  /** A repository was not read, so `busy` and `stuck` are the known part only. */
  readonly partial: boolean;
  readonly nextCheck: string | null;
  /** At most six, top first. */
  readonly floors: readonly OfficeFloor[];
  readonly queue: readonly OfficeQueueItem[];
  /** Rooms and repositories with no place in the picture, by name. */
  readonly more: readonly { readonly id: string; readonly label: string; readonly waiting: boolean }[];
}

export type OfficePlanMark = "done" | "now" | "later";

export interface OfficePlanStep {
  readonly mark: OfficePlanMark;
  readonly text: string;
}

export interface OfficeFact {
  readonly label: string;
  readonly value: string;
}

export interface OfficeDesk {
  readonly id: string;
  /** Null when the seat's agent is none of the four families; the desk then shows no worker picture. */
  readonly family: WorkerFamily | null;
  /** Name tag on the desk, for example "Codex #4350". */
  readonly tag: string;
  readonly title: string;
  readonly doing: string;
  readonly state: OfficeDeskState;
  readonly plan: readonly OfficePlanStep[];
  /** When the plan was read. Null while it was not read. */
  readonly planRead: string | null;
  readonly since: string | null;
  readonly question: {
    readonly id: string;
    readonly expected_sha256?:string;
    readonly text: string;
    /** Empty when only the owner's own words in the orchestrator window can answer. `words` then says which. */
    readonly choices: readonly { readonly id: string; readonly label: string }[];
    readonly words: string | null;
    /** The confirmed answer, once the source records one. */
    readonly answer: string | null;
  } | null;
}

/** The things in a room beside the desks. Each opens the inspector with its facts. */
export type OfficeThingId = "orchestrator" | "mailbox" | "gatekeeper" | "phone" | "bench" | "batch" | "door";

export interface OfficeThing {
  readonly id: OfficeThingId;
  readonly title: string;
  readonly doing: string | null;
  readonly facts: readonly OfficeFact[];
  /** The one action: open the conversation, or open the orchestrator pane for the owner's own words. */
  readonly action: "chat" | "pane" | null;
}

/** Somebody who stands in the room without a desk of their own. */
export interface OfficePerson {
  readonly family: WorkerFamily | null;
  readonly tag: string;
  readonly stuck: boolean;
}

export interface OfficeRoomView {
  readonly repository: string;
  readonly title: string;
  /** Null while the repository's waits are unread, stale or unmeasured. */
  readonly waiting: number | null;
  /** Every desk of the room. The picture has eight; the scene names the others under it. */
  readonly desks: readonly OfficeDesk[];
  readonly things: readonly OfficeThing[];
  readonly orchestrator: OfficePerson | null;
  /** The gatekeeper stands in the room only while its review runs. */
  readonly gatekeeper: OfficePerson | null;
  /** Letters that nobody has opened. Null while the count is not known. */
  readonly unread: number | null;
}
