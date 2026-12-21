import { cleanup, effect, signal } from "nsh";
import { PENDING_READ_MS } from "../api/observation";
import { fetchRuntimeOverlay } from "../api/reads";

const WATCH_MS = 30_000;

/** True while the service cannot read the agents' terminals. Environment tells why and has the commands. */
export function createTerminalWatch(source: {
  readonly origin: () => string | null;
  readonly refreshTick: () => number;
}): () => boolean {
  const lost = signal(false);
  effect(() => {
    const origin = source.origin();
    source.refreshTick();
    if (origin === null) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let misses = 0;
    const run = async () => {
      const overlay = await fetchRuntimeOverlay(origin, abort.signal).catch(() => null);
      if (abort.signal.aborted) return;
      misses = overlay?.status === "ready" ? 0 : misses + 1;
      // The service connects to the terminals only after it starts, so one miss is not a problem yet.
      if (misses !== 1) lost.set(misses > 1);
      timer = setTimeout(() => void run(), misses === 1 ? PENDING_READ_MS : WATCH_MS);
    };
    void run();
    cleanup(() => {
      abort.abort();
      clearTimeout(timer);
    });
  });
  return lost;
}
