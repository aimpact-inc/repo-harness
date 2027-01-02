// Project only the exact board facts needed by the list and task drawer; no polling or policy engine.
import { holdRecordMatchesIssues } from "../../../../src/core/board/merge-hold";
import { commentHoldRefusal } from "../../../../src/core/board/acceptance-gate/merge-order";
import type { BoardItemV1, BoardTerminalV1, BoardV1 } from "../../../../src/core/board/board-contract";
import { primaryPullRequest } from "../../../../src/core/board/pull-requests";

export type BoardStage = "building" | "verifying" | "ready" | "closed";
export const BOARD_STAGES: readonly Exclude<BoardStage, "closed">[] = [
  "building",
  "verifying",
  "ready",
];

export function itemStage(board: BoardV1, item: BoardItemV1): BoardStage {
  if (item.state === "closed") return "closed";
  const pr = primaryPullRequest(board, item);
  if (pr?.state === "open" && pr.merge_readiness?.ready === true && itemHoldState(board, item) === "none") return "ready";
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

/** Report the actual hold records, not inferred attention, age, or recipient. */
export function itemHoldState(board: BoardV1, item: BoardItemV1): "held" | "unknown" | "none" {
  if (item.merge_hold.status === "held") return "held";
  if (board.plan.status === "observed" && board.plan.block.holds.some(hold => hold.issue === item.number)) return "held";
  const parent = board.merge_hold;
  let parentUnknown = parent.status === "unknown";
  if (parent.status === "held") {
    try {
      if (parent.holds.some(hold => holdRecordMatchesIssues(hold, [item.number], {
        parentRepository: board.parent.repository ?? board.repository,
        boardRepository: board.repository,
      }))) return "held";
    } catch { parentUnknown = true; }
  }
  let linkedUnknown = false;
  for (const pr of board.pull_requests) {
    if (pr.state !== "open" || !item.pull_requests.includes(pr.number)) continue;
    try {
      const hold = commentHoldRefusal(board, pr, [...pr.closes, ...pr.refs]);
      if (hold?.reason === "held") return "held";
      if (hold?.reason === "hold_unknown") linkedUnknown = true;
    } catch { linkedUnknown = true; }
  }
  return parentUnknown || linkedUnknown || item.merge_hold.status === "unknown" || (board.plan.status === "unavailable" || (board.plan.status === "absent" && board.plan.truncated)) ? "unknown" : "none";
}

/** A missing or unbound terminal source does not establish that an item has no seat. */
export function itemSeatUnknown(board: BoardV1): boolean {
  return board.execution.status === "unavailable" ||
    board.execution.terminals.some(terminal => terminal.state === "live" && terminal.seat_status === "unavailable");
}
