import { Storage } from "nsh";

/** The width that the reader gave a side panel on this computer. */
export async function readPanelWidth(key: string, width: number): Promise<number> {
  try {
    const stored = Number((await Storage.getItem(key)) ?? width);
    return Number.isFinite(stored) ? stored : width;
  } catch {
    return width;
  }
}

export function writePanelWidth(key: string, width: number): void {
  void Storage.setItem(key, String(Math.round(width))).catch(() => {
    // The width stays as it is while the page is open.
  });
}
