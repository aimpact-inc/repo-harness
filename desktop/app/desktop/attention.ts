import { Notifications } from "nsh";
import { OperatorHost } from "repo-harness-native";
import {
  DEV_ACTIVITY_PROJECTION,
  type DevActivityAttention,
} from "@rh/core/dev-activity/types";

export const ATTENTION_TIMEOUT_MS = 5_000;
export const ATTENTION_INTERVAL_MS = 60_000;
const UNKNOWN_BADGE = "?";

export interface AttentionItem {
  readonly key: string;
  readonly summary: string;
}

export type AttentionRead =
  | { readonly kind: "count"; readonly items: readonly AttentionItem[] }
  | { readonly kind: "unknown" }
  | { readonly kind: "invalid" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decodes dev-activity v2 attention payloads. */
export function decodeAttention(body: unknown): AttentionRead {
  if (
    !isRecord(body) ||
    body.projection_version !== DEV_ACTIVITY_PROJECTION ||
    !Array.isArray(body.attention)
  ) {
    return { kind: "invalid" };
  }
  const items: AttentionItem[] = [];
  for (const row of body.attention as unknown[]) {
    if (!isRecord(row) || typeof row.kind !== "string" || typeof row.subject_id !== "string" || typeof row.summary !== "string") {
      return { kind: "invalid" };
    }
    items.push({
      key: JSON.stringify([row.kind, row.subject_id]),
      summary: row.summary,
    });
  }
  switch (body.status) {
    case "ready":
    case "partial":
      return { kind: "count", items };
    case "unavailable":
      return { kind: "unknown" };
    default:
      return { kind: "invalid" };
  }
}

export function attentionItemsFromRows(rows: readonly DevActivityAttention[]): readonly AttentionItem[] {
  return rows.map((row) => ({
    key: JSON.stringify([row.kind, row.subject_id]),
    summary: row.summary,
  }));
}

/** First successful read seeds `seen`; subsequent reads return only unseen keys. */
export function selectNew(
  seen: ReadonlySet<string> | null,
  items: readonly AttentionItem[],
): { readonly seen: ReadonlySet<string>; readonly fresh: readonly AttentionItem[] } {
  const next = new Set(seen);
  const fresh: AttentionItem[] = [];
  for (const item of items) {
    if (next.has(item.key)) continue;
    next.add(item.key);
    if (seen !== null) fresh.push(item);
  }
  return { seen: next, fresh };
}

export class AttentionPoller {
  private stopped = false;
  private controller: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seen: ReadonlySet<string> | null = null;
  private failing = false;
  private stopPressListener: (() => void) | null = null;

  constructor(
    private readonly origin: string,
    private readonly onClick: () => void,
    /** Every snapshot that the poll reads. The first one after a start is often empty: the service still collects. */
    private readonly onSnapshot: (body: unknown) => void,
  ) {}

  start(): void {
    if (this.stopped) return;
    try {
      this.stopPressListener = Notifications.on("press", () => {
        this.onClick();
      });
    } catch {
      // Headless or unsigned builds may not support notification listeners.
    }
    void this.poll();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.controller?.abort();
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.stopPressListener) {
      this.stopPressListener();
      this.stopPressListener = null;
    }
    void OperatorHost.setDockBadge(UNKNOWN_BADGE).catch(() => {});
  }

  private async poll(): Promise<void> {
    const items = await this.read();
    if (this.stopped) return;
    if (items === null) {
      await OperatorHost.setDockBadge(UNKNOWN_BADGE).catch(() => {});
    } else {
      await OperatorHost.setDockBadge(items.length === 0 ? "" : String(items.length)).catch(() => {});
      const next = selectNew(this.seen, items);
      this.seen = next.seen;
      if (next.fresh.length > 0) {
        await this.notify(next.fresh);
      }
    }
    if (!this.stopped) {
      this.timer = setTimeout(() => void this.poll(), ATTENTION_INTERVAL_MS);
    }
  }

  private async read(): Promise<readonly AttentionItem[] | null> {
    let failure: string;
    const ctrl = new AbortController();
    this.controller = ctrl;
    const timeoutId = setTimeout(() => ctrl.abort(), ATTENTION_TIMEOUT_MS);
    try {
      const response = await fetch(`${this.origin}/api/v1/dev-activity`, {
        signal: ctrl.signal,
      });
      if (response.status !== 200) {
        failure = `answered ${response.status}`;
      } else {
        const body: unknown = await response.json();
        if (!this.stopped) this.onSnapshot(body);
        const attention = decodeAttention(body);
        if (attention.kind === "count") {
          this.failing = false;
          return attention.items;
        }
        failure = attention.kind === "unknown" ? "status unavailable" : "returned an unknown shape";
      }
    } catch (error) {
      failure = `failed: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      clearTimeout(timeoutId);
      if (this.controller === ctrl) this.controller = null;
    }
    if (!this.failing && !this.stopped) {
      console.error(`Attention count unknown: GET /api/v1/dev-activity ${failure}`);
    }
    this.failing = true;
    return null;
  }

  private async notify(fresh: readonly AttentionItem[]): Promise<void> {
    try {
      const permission = await Notifications.permission();
      if (permission === "unavailable" || permission === "denied") return;
      if (permission === "default") {
        const granted = await Notifications.requestPermission();
        if (granted !== "granted") return;
      }
      const first = fresh[0]!;
      await Notifications.show({
        id: `attention:${first.key}`,
        title:
          fresh.length === 1
            ? "Repo Harness"
            : `${fresh.length} new items wait for you`,
        body: first.summary,
      });
    } catch {
      // macOS unsigned dev runs report unavailable; dock badge remains updated.
    }
  }
}
