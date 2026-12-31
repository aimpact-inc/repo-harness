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
