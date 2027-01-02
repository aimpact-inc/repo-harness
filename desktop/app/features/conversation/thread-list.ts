import type { BoardParentsSeatV1 } from "@rh/core/board/board-snapshot/parents";
import { isWorkerSeat } from "@rh/core/board/seats-settings";
import { hcStatusClass } from "@rh/core/board/seats-dispatch/desk";
import type { DevActivityPullRequest, DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import { conversationSeatRef, type ConversationHost, type ConversationThreadV1 } from "@rh/core/operator/conversation";
import { ageWords } from "../../api/reads";
import { t } from "../../i18n";
import type { BadgeVariant } from "../../ui";
import type { WorkerFamily } from "../home/home-view";
import { activityText, threadName } from "./ConversationThread";

const FAMILY: Readonly<Record<string, WorkerFamily>> = {
  "claude-code": "claude",
  claude: "claude",
  codex: "codex",
  pi: "pi",
  antigravity: "agy",
  agy: "agy",
};

const workerFamily = (agent: string | null): WorkerFamily | null => (agent === null ? null : FAMILY[agent] ?? null);

export type ThreadSeat = Extract<BoardParentsSeatV1, { readonly seat_status: "observed" }>;

/** The groups in list order. `unknown`: no seat reported a state for the thread. */
export const THREAD_GROUPS = ["waits", "running", "idle", "unknown"] as const;
export type ThreadGroupId = (typeof THREAD_GROUPS)[number];

export const HOST_NAME: Readonly<Record<ConversationHost, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  agy: "Antigravity",
};

export interface ThreadRow {
  readonly thread: ConversationThreadV1;
  readonly group: ThreadGroupId;
  readonly name: string;
  readonly host: string;
  /** The plan step in progress, else the last recorded tool use, or that the seat is stuck. */
  readonly doing: string;
  readonly stuck: boolean;
  readonly age: string | null;
  readonly pull: { readonly text: string; readonly variant: BadgeVariant } | null;
}

export interface ThreadListSources {
  readonly threads: readonly ConversationThreadV1[];
  readonly repositoryId: string | null;
  readonly waits: ReadonlySet<number> | null;
  readonly seats: readonly ThreadSeat[] | null;
  readonly titles: ReadonlyMap<number, string>;
  readonly activity: DevActivitySnapshotV2 | null;
  readonly now: number;
}

const isStuck = (seat: ThreadSeat | null) => ["blocked", "error"].includes(hcStatusClass(seat?.status ?? null));
const isRunning = (seat: ThreadSeat) =>
  isStuck(seat) || hcStatusClass(seat.status) === "working" || seat.execution_slot === "held";

function groupOf(seat: ThreadSeat | null, waits: boolean): ThreadGroupId {
  if (waits) return "waits";
  if (seat === null) return "unknown";
  if (isRunning(seat)) return "running";
  return ["done", "idle"].includes(hcStatusClass(seat.status)) ? "idle" : "unknown";
}

const CI_VARIANT = { success: "success", failure: "danger", pending: "warning", none: "secondary" } as const;

/** The pull request of a seat, in the words of its checks. */
export function pullOf(number: number, pull: DevActivityPullRequest | null): NonNullable<ThreadRow["pull"]> {
  if (pull?.state === "merged") return { text: t("conversation.pull.merged", { pr: number }), variant: "success" };
  if (pull?.state !== "open" || pull.ci === null || pull.ci === "none") return { text: `PR #${number}`, variant: "secondary" };
  return { text: t(`conversation.pull.${pull.ci}`, { pr: number }), variant: CI_VARIANT[pull.ci] };
}

function doingOf(thread: ConversationThreadV1): string {
  if (thread.availability.state === "unavailable") return t("conversation.worker.unavailable");
  const step = thread.plan?.steps.find(({ status }) => status === "in_progress");
  if (step) return step.text;
  const last = thread.activity.at(-1);
  return last === undefined ? t("conversation.worker.idle") : activityText(last);
}

/** The thread rows in group order from the conversation, the seats and the boards. Each group keeps the order of the service. */
export function threadRows(source: ThreadListSources): readonly ThreadRow[] {
  const { repositoryId } = source;
  const pulls = new Map((source.activity?.items ?? []).flatMap((item) =>
    item.repository_id === repositoryId && item.pull_request !== null
      ? [[item.pull_request.number, item.pull_request] as const] : []));
  const seats = new Map(repositoryId === null ? [] : (source.seats ?? []).map((seat) =>
    [conversationSeatRef(repositoryId, seat.address), seat] as const));
  const rows = source.threads.map((thread): ThreadRow => {
    const { issue, seat_ref } = thread;
    // Only the seat in the thread's own terminal speaks for it: another worker or a reviewer can have the same issue.
    const seat = seat_ref === null ? null : seats.get(seat_ref) ?? null;
    const stuck = isStuck(seat);
    return {
      thread,
      group: groupOf(seat, issue !== null && source.waits?.has(issue) === true),
      name: threadName(issue, source.titles),
      host: HOST_NAME[thread.host],
      doing: stuck ? t("conversation.worker.stuck") : doingOf(thread),
      stuck,
      age: seat?.status_ms ? ageWords(new Date(seat.status_ms).toISOString(), source.now) : null,
      pull: seat?.pr ? pullOf(seat.pr, pulls.get(seat.pr) ?? null) : null,
    };
  });
  return THREAD_GROUPS.flatMap((id) => rows.filter((row) => row.group === id));
}

/** One live seat of a repository that the conversation can show. */
export interface ChatRow {
  /** Null: the orchestrator, which the conversation always shows. */
  readonly seat_ref: string | null;
  readonly address: string;
  readonly name: string;
  readonly host: string;
  /** Null: an agent without a mark of its own. */
  readonly family: WorkerFamily | null;
  readonly state: ThreadGroupId | "stuck";
}

/** The chats of the sidebar, from the seats alone: the orchestrator, then the workers in group order. */
export function chatRows(
  repositoryId: string,
  { seats, waits, titles }: Pick<ThreadListSources, "seats" | "waits" | "titles">,
): readonly ChatRow[] {
  const rows = (seats ?? []).flatMap((seat): (ChatRow & { readonly group: ThreadGroupId })[] => {
    const lead = seat.seat === "orchestrator";
    if (!lead && !isWorkerSeat(seat.seat)) return [];
    const family = workerFamily(seat.agent);
    const group = groupOf(seat, seat.issue !== null && waits?.has(seat.issue) === true);
    return [{
      seat_ref: lead ? null : conversationSeatRef(repositoryId, seat.address),
      address: seat.address,
      name: lead ? t("conversation.orchestrator") : threadName(seat.issue, titles),
      host: family === null ? seat.agent ?? seat.seat : HOST_NAME[family],
      family,
      group,
      state: group === "running" && isStuck(seat) ? "stuck" : group,
    }];
  });
  return [
    ...rows.filter((row) => row.seat_ref === null),
    ...THREAD_GROUPS.flatMap((id) => rows.filter((row) => row.seat_ref !== null && row.group === id)),
  ];
}
