import type { BoardParentsSeatV1 } from "@rh/core/board/board-snapshot/parents";
import { hcStatusClass } from "@rh/core/board/seats-dispatch/desk";
import { isWorkerSeat } from "@rh/core/board/seats-settings";
import type { DevActivityPullRequest, DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import type { ConversationHost, ConversationThreadV1 } from "@rh/core/operator/conversation";
import { ageWords } from "../../api/reads";
import { t } from "../../i18n";
import type { BadgeVariant } from "../../ui";
import { activityText } from "./ConversationThread";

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
  /** `#4352 Title`, or the number alone while no board gives the title. */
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

/** A reviewer can hold a seat on the same issue, so only a worker seat speaks for the thread, the running one first. */
function seatOf(seats: readonly ThreadSeat[] | null, issue: number | null): ThreadSeat | null {
  const own = (seats ?? []).filter((seat) => issue !== null && seat.issue === issue && isWorkerSeat(seat.seat));
  return own.find(isRunning) ?? own[0] ?? null;
}

function groupOf(seat: ThreadSeat | null, waits: boolean): ThreadGroupId {
  if (waits) return "waits";
  if (seat === null) return "unknown";
  if (isRunning(seat)) return "running";
  return ["done", "idle"].includes(hcStatusClass(seat.status)) ? "idle" : "unknown";
}

const CI_VARIANT = { success: "success", failure: "danger", pending: "warning", none: "secondary" } as const;

function pullOf(number: number, pull: DevActivityPullRequest | null): NonNullable<ThreadRow["pull"]> {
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
  const pulls = new Map((source.activity?.items ?? []).flatMap((item) =>
    item.repository_id === source.repositoryId && item.pull_request !== null
      ? [[item.pull_request.number, item.pull_request] as const] : []));
  const rows = source.threads.map((thread): ThreadRow => {
    const { issue } = thread;
    const seat = seatOf(source.seats, issue);
    const stuck = isStuck(seat);
    const title = issue === null ? undefined : source.titles.get(issue);
    return {
      thread,
      group: groupOf(seat, issue !== null && source.waits?.has(issue) === true),
      name: issue === null ? t("conversation.worker.noIssue") : [`#${issue}`, title].filter(Boolean).join(" "),
      host: HOST_NAME[thread.host],
      doing: stuck ? t("conversation.worker.stuck") : doingOf(thread),
      stuck,
      age: seat?.status_ms ? ageWords(new Date(seat.status_ms).toISOString(), source.now) : null,
      pull: seat?.pr ? pullOf(seat.pr, pulls.get(seat.pr) ?? null) : null,
    };
  });
  return THREAD_GROUPS.flatMap((id) => rows.filter((row) => row.group === id));
}
