import { batch, signal, untracked, type Accessor } from "nsh";

export type SnapshotLoadState = "idle" | "loading" | "ready" | "error";

/** The wait before the next read of a server collection that has not ended its first run. */
export const PENDING_READ_MS = 3000;

export interface SnapshotLoader<T> {
  readonly state: Accessor<SnapshotLoadState>;
  readonly data: Accessor<T | null>;
  readonly error: Accessor<string | null>;
  readonly observedAt: Accessor<string | null>;
  readonly refreshing: Accessor<boolean>;
  readonly load: (key?: string) => Promise<void>;
  readonly reset: () => void;
}

/**
 * Shared cancellation-safe reactive snapshot loader for workspace GET reads.
 * Guarantees stale responses from an earlier repository or request never
 * overwrite newer state.
 */
export function createSnapshotLoader<T>(
  fetchFn: (signal: AbortSignal) => Promise<T>,
): SnapshotLoader<T> {
  const state = signal<SnapshotLoadState>("idle");
  const data = signal<T | null>(null);
  const error = signal<string | null>(null);
  const observedAt = signal<string | null>(null);
  const refreshing = signal(false);

  let activeController: AbortController | null = null;
  let activeKey: string | undefined;
  let requestSeq = 0;

  const reset = () => {
    activeController?.abort();
    activeController = null;
    activeKey = undefined;
    requestSeq += 1;
    batch(() => {
      state.set("idle");
      data.set(null);
      error.set(null);
      observedAt.set(null);
      refreshing.set(false);
    });
  };

  const load = async (key?: string) => {
    if (key !== activeKey) {
      batch(() => {
        data.set(null);
        error.set(null);
        observedAt.set(null);
        state.set("loading");
      });
    // Callers load inside an effect: a tracked read of its own data starts the next request on each answer.
    } else if (untracked(data) === null) {
      state.set("loading");
    }

    activeKey = key;
    activeController?.abort();
    const ctrl = new AbortController();
    activeController = ctrl;
    const seq = ++requestSeq;
    refreshing.set(true);

    try {
      const value = await fetchFn(ctrl.signal);
      if (ctrl.signal.aborted || seq !== requestSeq) return;
      batch(() => {
        data.set(value);
        error.set(null);
        observedAt.set(new Date().toISOString());
        state.set("ready");
      });
    } catch (err) {
      if (ctrl.signal.aborted || seq !== requestSeq) return;
      batch(() => {
        error.set(err instanceof Error ? err.message : String(err));
        if (data() === null) {
          state.set("error");
        }
      });
    } finally {
      if (seq === requestSeq) {
        refreshing.set(false);
      }
      if (activeController === ctrl) {
        activeController = null;
      }
    }
  };

  return { state, data, error, observedAt, refreshing, load, reset };
}
