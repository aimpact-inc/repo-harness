import { getJson } from "../../api/client";
import {
  evaluateBoardAttention,
  type BoardAttentionV1,
  type BoardFindingV1,
} from "../../contracts/src/core/board/attention";
import {
  decodeBoard,
  type BoardItemV1,
  type BoardPullRequestV1,
  type BoardTerminalV1,
  type BoardV1,
} from "../../contracts/src/core/board/board";
import {
  decodeBoardParents,
  decodeBoardSeats,
  type BoardParentsV1,
  type BoardSeatsV1,
} from "../../contracts/src/core/board/parents";
import { primaryPullRequest } from "../../contracts/src/core/board/pull-requests";
import {
  BOARD_PARENTS_READ_FAILURES,
  BOARD_READ_FAILURES,
  type BoardParentsReadFailure,
  type BoardReadFailure,
} from "../../contracts/src/core/operator/board-read";
import type { ExecutionStateUnavailableReason } from "../../contracts/src/core/operator/execution-state";
import {
  decodeTaskMessagesView,
  type TaskMessagesFailure,
  type TaskMessagesRefusal,
  type TaskMessagesRequest,
  type TaskMessagesViewV1,
} from "../../contracts/src/core/operator/task-messages";

export type BoardReason = BoardReadFailure | "unreachable";
export type BoardRead =
  | { readonly state: "ok"; readonly board: BoardV1 }
  | { readonly state: "unavailable"; readonly reason: BoardReason };

export type BoardParentsReason = BoardParentsReadFailure | "unreachable";
export type BoardParentsRead =
  | { readonly state: "ok"; readonly list: BoardParentsV1 }
  | { readonly state: "unavailable"; readonly reason: BoardParentsReason };

export type BoardSeatsRead =
  | { readonly state: "pending" }
  | { readonly state: "ok"; readonly seats: BoardSeatsV1 }
  | { readonly state: "unavailable"; readonly reason: BoardParentsReason };

export interface BoardSubject {
  readonly repository_id: string;
  readonly parent: number;
}

export interface BoardRepositoryOption {
  readonly id: string;
  readonly label: string;
}

export const BOARD_CACHE_POLL_MS = 3000;

export function boardListRepository(
  repositories: readonly BoardRepositoryOption[],
  chosenRepository: string | null,
): string | null {
  return (
    repositories.find((option) => option.id === chosenRepository)?.id ??
    repositories[0]?.id ??
    null
  );
}

function boardReason(code: string): BoardReason {
  return (BOARD_READ_FAILURES as readonly string[]).includes(code)
    ? (code as BoardReadFailure)
    : "unreachable";
}

export async function fetchBoard(
  origin: string,
  subject: BoardSubject,
  signalAbort?: AbortSignal,
): Promise<BoardRead> {
  const answer = await getJson<unknown>(
    origin,
    `/api/v1/repositories/${encodeURIComponent(subject.repository_id)}/board?parent=${subject.parent}`,
    undefined,
    signalAbort,
  );
  if (!answer.ok) {
    return { state: "unavailable", reason: boardReason(answer.code) };
  }
  try {
    return { state: "ok", board: decodeBoard(answer.data) };
  } catch {
    return { state: "unavailable", reason: "board_invalid" };
  }
}

export async function fetchBoardParents(
  origin: string,
  repositoryId: string,
  signalAbort?: AbortSignal,
): Promise<BoardParentsRead> {
  const answer = await getJson<unknown>(
    origin,
    `/api/v1/repositories/${encodeURIComponent(repositoryId)}/board/parents`,
    undefined,
    signalAbort,
  );
  if (!answer.ok) {
    return {
      state: "unavailable",
      reason: (BOARD_PARENTS_READ_FAILURES as readonly string[]).includes(answer.code)
        ? (answer.code as BoardParentsReadFailure)
        : "unreachable",
    };
  }
  try {
    return { state: "ok", list: decodeBoardParents(answer.data) };
  } catch {
    return { state: "unavailable", reason: "parents_invalid" };
  }
}

export async function fetchBoardSeats(
  origin: string,
  repositoryId: string,
  signalAbort?: AbortSignal,
): Promise<BoardSeatsRead> {
  const answer = await getJson<unknown>(
    origin,
    `/api/v1/repositories/${encodeURIComponent(repositoryId)}/board/seats`,
    undefined,
    signalAbort,
  );
  if (!answer.ok) {
    return {
      state: "unavailable",
      reason: (BOARD_PARENTS_READ_FAILURES as readonly string[]).includes(answer.code)
        ? (answer.code as BoardParentsReadFailure)
        : "unreachable",
    };
  }
  if (
    typeof answer.data === "object" &&
    answer.data !== null &&
    (answer.data as { state?: unknown }).state === "pending"
  ) {
    return { state: "pending" };
  }
  try {
    return { state: "ok", seats: decodeBoardSeats(answer.data) };
  } catch {
    return { state: "unavailable", reason: "parents_invalid" };
  }
}

export type TaskMessagesReason =
  | ExecutionStateUnavailableReason
  | TaskMessagesFailure
  | TaskMessagesRefusal
  | "task_messages_invalid"
  | "unreachable";

export type TaskMessagesRead =
  | { readonly state: "ok"; readonly view: TaskMessagesViewV1 }
  | { readonly state: "unavailable"; readonly reason: TaskMessagesReason };
export type TaskMessagesResult = TaskMessagesRead & { readonly task_id: string };

const TASK_MESSAGES_REASONS = new Set<string>([
  "execution_state_pending",
  "registry_unavailable",
  "repository_not_found",
  "unavailable",
  "busy",
  "timeout",
  "task_not_found",
  "task_unverified",
  "task_messages_invalid",
]);

export async function fetchTaskMessages(
  origin: string,
  request: TaskMessagesRequest,
  signalAbort?: AbortSignal,
): Promise<TaskMessagesRead> {
  const answer = await getJson<unknown>(
    origin,
    `/api/v1/repositories/${encodeURIComponent(request.repository_id)}/tasks/${encodeURIComponent(request.task_id)}/messages`,
    undefined,
    signalAbort,
  );
  if (!answer.ok) {
    return {
      state: "unavailable",
      reason: TASK_MESSAGES_REASONS.has(answer.code)
        ? (answer.code as TaskMessagesReason)
        : "unreachable",
    };
  }
  try {
    return { state: "ok", view: decodeTaskMessagesView(answer.data, request) };
  } catch {
    return { state: "unavailable", reason: "task_messages_invalid" };
  }
}

export type BoardStage = "building" | "verifying" | "ready" | "closed";
export const BOARD_STAGES: readonly Exclude<BoardStage, "closed">[] = [
  "building",
  "verifying",
  "ready",
];

export function itemStage(board: BoardV1, item: BoardItemV1): BoardStage {
  if (item.state === "closed") return "closed";
  const pr = primaryPullRequest(board, item);
  if (pr?.state === "open" && pr.merge_readiness?.ready === true) return "ready";
  if (pr?.state === "open" && !pr.is_draft) return "verifying";
  return "building";
}

export function itemTerminals(
  board: BoardV1,
  item: BoardItemV1,
): readonly Extract<BoardTerminalV1, { readonly seat_status: "observed" }>[] {
  if (board.execution.status !== "observed") return [];
  return board.execution.terminals.flatMap((terminal) =>
    terminal.seat_status === "observed" &&
    (terminal.issue === item.number ||
      (terminal.pr !== null && item.pull_requests.includes(terminal.pr)))
      ? [terminal]
      : [],
  );
}

export function findingItem(board: BoardV1, finding: BoardFindingV1): BoardItemV1 | null {
  return board.items.find((item) => finding.issues.includes(item.number)) ?? null;
}

export function itemFindings(
  board: BoardV1,
  attention: BoardAttentionV1,
  item: BoardItemV1,
): readonly BoardFindingV1[] {
  const terminals = new Set(itemTerminals(board, item).map((t) => t.address));
  return attention.findings.filter(
    (finding) =>
      finding.issues.includes(item.number) ||
      finding.pull_requests.some((pr) => item.pull_requests.includes(pr)) ||
      finding.terminals.some((address) => terminals.has(address)),
  );
}

export function shippedToday(board: BoardV1, now: number): readonly BoardPullRequestV1[] {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return board.pull_requests
    .filter((pr) => pr.merged_at !== null && Date.parse(pr.merged_at) >= midnight.getTime())
    .slice()
    .sort((left, right) => Date.parse(right.merged_at!) - Date.parse(left.merged_at!));
}

export { evaluateBoardAttention };
