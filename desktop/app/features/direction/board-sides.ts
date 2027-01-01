import { Storage } from "nsh";
import type { Side, Sides } from "./board-layout";

const sidesKey = (issueUrl: string) => `repo-harness:whiteboard-sides:${issueUrl}`;
const isSide = (value: unknown): value is Side => value === "left" || value === "right";

/** The side that each module had on this computer. Without a readable one the board is cut again, which loses only the habit. */
export async function readSides(issueUrl: string): Promise<Sides> {
  try {
    const stored: unknown = JSON.parse((await Storage.getItem(sidesKey(issueUrl))) ?? "{}");
    return typeof stored === "object" && stored !== null
      ? Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, Side] => isSide(entry[1])))
      : {};
  } catch {
    return {};
  }
}

export function writeSides(issueUrl: string, sides: Sides): void {
  void Storage.setItem(sidesKey(issueUrl), JSON.stringify(sides)).catch(() => {
    // The sides stay as they are while the page is open.
  });
}

const CHAT_WIDTH_KEY = "repo-harness:whiteboard-chat-width";
export const CHAT_WIDTH = 384;

/** The width that the reader gave the conversation on this computer. */
export async function readChatWidth(): Promise<number> {
  try {
    const width = Number((await Storage.getItem(CHAT_WIDTH_KEY)) ?? CHAT_WIDTH);
    return Number.isFinite(width) ? width : CHAT_WIDTH;
  } catch {
    return CHAT_WIDTH;
  }
}

export function writeChatWidth(width: number): void {
  void Storage.setItem(CHAT_WIDTH_KEY, String(Math.round(width))).catch(() => {
    // The width stays as it is while the page is open.
  });
}
