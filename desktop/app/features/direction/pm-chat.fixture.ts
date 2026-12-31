import type { Signal } from "nsh";
import {
  PM_CHAT_ACCEPTED_KIND,
  PM_CHAT_PROTOCOL,
  PM_CHAT_VIEW_KIND,
  WHITEBOARD_GOAL_KIND,
  type PmChatTurnV1,
  type PmChatViewV1,
} from "@rh/core/operator/pm-chat";
import { readBoardText } from "@rh/core/operator/whiteboard";
import { pinNote } from "@rh/core/operator/whiteboard-edit";
import type { OperatorWriteAnswer } from "../../api/write-result";
import type { PmChatPorts } from "./pm-chat-api";

const REPORT = "https://github.com/owner/repo/issues/41#issuecomment-1";
const refused = (code: string, status = 409): OperatorWriteAnswer<never> => ({ state: "refused", status, error: { code, message: code, next_action: "" } });

export const fixturePmRequestId = (ordinal: number) => `00000000-0000-4000-8000-${String(ordinal).padStart(12, "0")}`;

/** A PM that renames P8 on each message. "wait" keeps it at work until the reader stops it. */
export function fixturePm(board: Signal<string>): PmChatPorts {
  let turns: readonly PmChatTurnV1[] = [];
  let requests = 0;
  const view = (): PmChatViewV1 => ({
    protocol: PM_CHAT_PROTOCOL,
    kind: PM_CHAT_VIEW_KIND,
    repository_id: "repo-a",
    turns: [...turns],
    active_turn: turns.find((turn) => turn.state === "running")?.turn_id ?? null,
  });
  const accepted = (id: string) => ({ state: "ok" as const, value: { protocol: PM_CHAT_PROTOCOL, kind: PM_CHAT_ACCEPTED_KIND, turn_id: id } });
  const last = (change: Partial<PmChatTurnV1>) => {
    turns = turns.map((turn, index) => (index === turns.length - 1 ? { ...turn, ...change } : turn));
  };
  return {
    read: async () => {
      const now = view();
      const turn = turns.at(-1);
      if (turn?.state === "running" && turn.prompt.startsWith("Pin: ")) {
        const [text, when] = turn.prompt.slice(5).split(" when ") as [string, string];
        board.set(pinNote(board(), { on: turn.quotes[0]?.id ?? null, text, when }));
        last({ state: "completed", tool: null, reply: "Pinned.", changes: [{ report: REPORT, entries: [{ id: "N1", title: text, before: null }] }] });
      } else if (turn?.state === "running" && turn.prompt === "dispatch") {
        const issue = "https://github.com/owner/repo/issues/7";
        last({
          state: "completed",
          tool: null,
          reply: "An agent works on the pinned notes.",
          actions: [
            { kind: "dispatched", number: 7, url: `${issue}#issuecomment-2`, text: `Goal: Keep a thought for later ([source](${issue}))`, parent: 5, issues: [] },
            { kind: "merged", number: 12, url: "https://github.com/owner/repo/pull/12", text: "", parent: null, issues: [6] },
          ],
        });
      } else if (turn?.state === "running" && turn.source === "typed" && turn.prompt !== "wait") {
        board.set(board().replace("P2 · [PM discretion]", "P2 · [PM asks first]"));
        last({
          state: "completed",
          tool: null,
          reply: "**P8** now says that the PM asks first.",
          changes: [{ report: REPORT, entries: [{ id: "P8", title: "PM asks first", before: "[Decided · Owner] PM discretion: The PM may change every entry." }] }],
        });
      }
      return now;
    },
    newRequestId: () => fixturePmRequestId(++requests),
    send: async (text, quotes, id) => {
      if (text === "refuse") return refused("runtime_not_enabled", 422);
      const entries = readBoardText(board()).entries;
      if (turns.some(turn => turn.turn_id === id)) return accepted(id);
      turns = [...turns, {
        turn_id: id, at: "2026-12-31T00:00:00.000Z", source: "typed", prompt: text, state: "running", reply: "", tool: "read_board", changes: [],
        quotes: quotes.map((each) => ({ id: each, title: entries.find((entry) => entry.id === each)?.title ?? (each.startsWith("feature:") ? each.slice(8) : "Goal") })),
      }];
      return accepted(id);
    },
    stop: async () => {
      last({ state: "aborted", tool: null });
      return accepted(turns.at(-1)!.turn_id);
    },
    changeGoal: async (before, goal) => {
      const old = readBoardText(board()).goal.sentence;
      if (before !== old) return refused("goal_changed");
      board.set(board().replace(old, goal));
      return { state: "ok", value: { protocol: PM_CHAT_PROTOCOL, kind: WHITEBOARD_GOAL_KIND, report: REPORT, pm_started: false } };
    },
  };
}
