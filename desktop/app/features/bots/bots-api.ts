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

export const MCP_DOCTOR_COMMAND = "rh mcp doctor";
export const MCP_ACCESS_COMMAND =
  "rh mcp access set --repo <repo-path> --mode read_only|read_write";
