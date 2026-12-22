import type { WorkerFamily } from "../home/home-view";

export type OfficeWaitKind = "question" | "authorization" | "review";

export interface OfficeQueueItem {
  readonly id: string;
  readonly kind: OfficeWaitKind;
  readonly target: string;
}

/** One parent room in the building. `floor` and `room` place it in the building picture. */
export interface OfficeRoomSummary {
  readonly id: string;
  readonly floor: number;
  readonly room: number;
  readonly repository: string;
  readonly title: string;
  readonly waiting: boolean;
  /** Workers busy in this room, one desk each, in desk order. */
  readonly workers: readonly WorkerFamily[];
}

export interface OfficeBuildingView {
  readonly updated: string | null;
  /** Null while any repository's waits are unread, stale or unmeasured: a partial count is never shown as the total. */
  readonly waiting: number | null;
  readonly busy: number;
  readonly stuck: number;
  readonly rooms: readonly OfficeRoomSummary[];
  /** Floors with nothing running, by repository name. */
  readonly empty: readonly { readonly floor: number; readonly repository: string }[];
  readonly queue: readonly OfficeQueueItem[];
  /** Repositories past the building's six floors, by name. */
  readonly others: readonly string[];
}

export type OfficeDeskState = "working" | "waiting" | "stuck" | "woken";
export type OfficePlanMark = "done" | "now" | "later";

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
  readonly plan: readonly { readonly mark: OfficePlanMark; readonly text: string }[];
  readonly since: string | null;
  readonly question: {
    readonly id: string;
    readonly text: string;
    readonly choices: readonly { readonly id: string; readonly label: string }[];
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

export interface OfficeRoomView {
  readonly repository: string;
  readonly title: string;
  /** Null while the repository's waits are unread, stale or unmeasured. */
  readonly waiting: number | null;
  readonly desks: readonly OfficeDesk[];
  readonly things: readonly OfficeThing[];
  /** The gatekeeper stands in the room only while it signs a plan. */
  readonly gatekeeperPresent: boolean;
}
