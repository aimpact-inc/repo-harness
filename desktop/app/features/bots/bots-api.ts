import { effect, signal, type Accessor } from "nsh";
import { getJson } from "../../api/client";
import {
  decodeBotAccessSnapshot,
  type BotAccessSnapshotV1,
  type BotAttribution,
} from "@rh/core/operator/bot-access";

export type BotAccessReason =
  | "bot_access_pending"
  | "bot_access_unavailable"
  | "bot_access_invalid"
  | "unreachable";

export type BotAccessRead =
  | { readonly state: "ok"; readonly snapshot: BotAccessSnapshotV1 }
  | { readonly state: "unavailable"; readonly reason: BotAccessReason };

const BOT_ACCESS_REASONS: Readonly<Record<Exclude<BotAccessReason, "unreachable">, true>> = {
  bot_access_pending: true,
  bot_access_unavailable: true,
  bot_access_invalid: true,
};

export async function fetchBotAccess(
  origin: string,
  signal?: AbortSignal,
): Promise<BotAccessRead> {
  const answer = await getJson<unknown>(origin, "/api/v1/bot-access", undefined, signal);
  if (!answer.ok) {
    if (answer.status === 0 || answer.code === "network_error") {
      return { state: "unavailable", reason: "unreachable" };
    }
    return {
      state: "unavailable",
      reason: Object.hasOwn(BOT_ACCESS_REASONS, answer.code)
        ? (answer.code as BotAccessReason)
        : "unreachable",
    };
  }
  try {
    return { state: "ok", snapshot: decodeBotAccessSnapshot(answer.data) };
  } catch {
    return { state: "unavailable", reason: "bot_access_invalid" };
  }
}

export type BotAccessState =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable"; readonly reason: BotAccessReason }
  | { readonly kind: "ready"; readonly snapshot: BotAccessSnapshotV1; readonly refreshFailed: boolean };

/** Reads the Bot access again on each refresh. A failed refresh keeps the last snapshot. `initial` stops the reads. */
export function createBotAccess(
  origin: Accessor<string | null>,
  refreshTick: Accessor<number>,
  initial?: BotAccessSnapshotV1,
): Accessor<BotAccessState> {
  const state = signal<BotAccessState>(
    initial ? { kind: "ready", snapshot: initial, refreshFailed: false } : { kind: "loading" },
  );
  effect(() => {
    const at = origin();
    refreshTick();
    if (initial || !at) return;
    const ctrl = new AbortController();
    void fetchBotAccess(at, ctrl.signal).then((read) => {
      if (ctrl.signal.aborted) return;
      const shown = state();
      if (read.state === "ok") state.set({ kind: "ready", snapshot: read.snapshot, refreshFailed: false });
      else if (shown.kind === "ready") state.set({ ...shown, refreshFailed: true });
      else state.set({ kind: "unavailable", reason: read.reason });
    });
    return () => ctrl.abort();
  });
  return state;
}

export type BotLabel =
  | { readonly kind: "registered"; readonly name: string }
  | { readonly kind: "unregistered" }
  | { readonly kind: "unknown" };

export function botLabel(snapshot: BotAccessSnapshotV1, bot: BotAttribution): BotLabel {
  if (bot.state === "unregistered") return { kind: "unregistered" };
  if (bot.state === "unavailable") return { kind: "unknown" };
  const record =
    snapshot.bots.state === "ok"
      ? snapshot.bots.bots.find((entry) => entry.bot_id === bot.bot_id)
      : undefined;
  return { kind: "registered", name: record?.name ?? bot.bot_id };
}

/** What an MCP client runs over stdio; one server answers for every registered repository. */
export const MCP_SERVE_COMMAND = "rh mcp serve";
export const MCP_DOCTOR_COMMAND = "rh mcp doctor";
export const MCP_ACCESS_COMMAND =
  "rh mcp access set --repo <repo-path> --mode read_only|read_write";
