import { app, Notification } from 'electron';
import { decodeAttention, selectNew, type AttentionItem } from './native-contract.js';

export const ATTENTION_TIMEOUT_MS = 5_000;
/** The server collector runs again 60 s after each finished cycle (repo-harness `collector.ts`). */
export const ATTENTION_INTERVAL_MS = 60_000;
const UNKNOWN_BADGE = '?';

/**
 * Polls the dev-activity attention list for one server. The dock badge shows
 * its length or `?`; each new item notifies once per session. Seen keys stay
 * in memory only.
 */
export class AttentionPoller {
  private readonly stopController = new AbortController();
  private timer: NodeJS.Timeout | null = null;
  private seen: ReadonlySet<string> | null = null;
  private failing = false;
  /** Electron drops the click handler of a notification that is garbage collected. */
  private readonly shown = new Set<Notification>();

  constructor(private readonly origin: string, private readonly onClick: () => void) {}

  start(): void {
    void this.poll();
  }

  stop(): void {
    if (this.stopController.signal.aborted) return;
    this.stopController.abort();
    if (this.timer !== null) clearTimeout(this.timer);
    setBadge(UNKNOWN_BADGE);
  }

  private async poll(): Promise<void> {
    const items = await this.read();
    if (this.stopController.signal.aborted) return;
    if (items === null) {
      setBadge(UNKNOWN_BADGE);
    } else {
      setBadge(items.length === 0 ? '' : String(items.length));
      const next = selectNew(this.seen, items);
      this.seen = next.seen;
      if (next.fresh.length > 0) this.notify(next.fresh);
    }
    this.timer = setTimeout(() => void this.poll(), ATTENTION_INTERVAL_MS);
  }

  /** The attention items, or `null` when the count is unknown. One stderr line per run of failures. */
  private async read(): Promise<readonly AttentionItem[] | null> {
    let failure: string;
    try {
      const response = await fetch(`${this.origin}/api/v1/dev-activity`, {
        signal: AbortSignal.any([this.stopController.signal, AbortSignal.timeout(ATTENTION_TIMEOUT_MS)]),
      });
      if (response.status !== 200) {
        failure = `answered ${response.status}`;
      } else {
        const attention = decodeAttention(await response.json());
        if (attention.kind === 'count') {
          this.failing = false;
          return attention.items;
        }
        failure = attention.kind === 'unknown' ? 'status unavailable' : 'returned an unknown shape';
      }
    } catch (error) {
      failure = `failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (!this.failing && !this.stopController.signal.aborted) console.error(`Attention count unknown: GET /api/v1/dev-activity ${failure}`);
    this.failing = true;
    return null;
  }

  private notify(fresh: readonly AttentionItem[]): void {
    if (!Notification.isSupported()) return;
    const first = fresh[0]!;
    const notification = new Notification(fresh.length === 1
      ? { title: 'Repo Harness', body: first.summary }
      : { title: `${fresh.length} new items wait for you`, body: first.summary });
    this.shown.add(notification);
    notification.on('click', () => {
      this.shown.delete(notification);
      this.onClick();
    });
    notification.on('close', () => this.shown.delete(notification));
    // macOS refuses notifications that the user or the code signature does not allow; the badge still shows the count.
    notification.on('failed', (_event, error) => {
      this.shown.delete(notification);
      console.error(`Cannot show notification: ${error}`);
    });
    notification.show();
  }
}

function setBadge(text: string): void {
  app.dock?.setBadge(text);
}
