import { getJson } from "../../api/client";
import { decodeBoard } from "@rh/core/board/board-snapshot/board";
import { type BoardPullRequestV1, type BoardV1 } from "@rh/core/board/board-contract";
import {
  decodeBoardParents,
  decodeBoardSeats,
  type BoardParentsV1,
  type BoardSeatsV1,
} from "@rh/core/board/board-snapshot/parents";
import {
  BOARD_PARENTS_READ_FAILURES,
  BOARD_READ_FAILURES,
  type BoardParentsReadFailure,
  type BoardReadFailure,
} from "@rh/core/operator/board-read";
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

/** Read now, then on a fixed interval. The disposer stops the interval and aborts the reads in flight. */
export function pollBoardCache(read: (signal: AbortSignal) => void): () => void {
  const ctrl = new AbortController();
  const run = () => read(ctrl.signal);
  run();
  const timer = setInterval(run, BOARD_CACHE_POLL_MS);
  return () => {
    clearInterval(timer);
    ctrl.abort();
  };
}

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

export { BOARD_STAGES, itemStage, itemTerminals, itemHoldState, itemSeatUnknown, type BoardStage } from "./board-facts";

export function shippedToday(board: BoardV1, now: number): readonly BoardPullRequestV1[] {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return board.pull_requests
    .filter((pr) => pr.merged_at !== null && Date.parse(pr.merged_at) >= midnight.getTime())
    .slice()
    .sort((left, right) => Date.parse(right.merged_at!) - Date.parse(left.merged_at!));
}
