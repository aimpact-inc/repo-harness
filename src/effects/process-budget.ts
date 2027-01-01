/**
 * Process-wide concurrency limits for background subprocesses so overlapping
 * operator collectors do not stack dozens of `gh`, `git`, or worker runtimes
 * at the same time. Waiters honor AbortSignal so cancellation and shutdown
 * never block behind queued work.
 */

export interface AsyncSemaphore {
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

interface Waiter {
  readonly grant: () => void;
  readonly cancel: () => void;
}

export function createAsyncSemaphore(limit: number): AsyncSemaphore {
  const max = Math.max(1, Math.floor(limit));
  let active = 0;
  const queue: Waiter[] = [];

  const release = (): void => {
    const next = queue.shift();
    if (next !== undefined) next.grant();
    else active -= 1;
  };

  const acquire = (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('subprocess wait aborted', 'AbortError'));
    }
    if (active < max) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };
      const waiter: Waiter = {
        grant: () => {
          if (settled) {
            release();
            return;
          }
          settled = true;
          cleanup();
          resolve();
        },
        cancel: () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new DOMException('subprocess wait aborted', 'AbortError'));
        },
      };
      const onAbort = (): void => {
        const index = queue.indexOf(waiter);
        if (index >= 0) queue.splice(index, 1);
        waiter.cancel();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(waiter);
    });
  };

  return {
    async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      await acquire(signal);
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}

/** One metadata `gh` process across background collectors; a long artifact transfer has its own single slot. */
const ghSemaphore = createAsyncSemaphore(1);
const ghArtifactSemaphore = createAsyncSemaphore(1);

/** At most two background `git` subprocesses run at a time across collectors. */
const gitSemaphore = createAsyncSemaphore(2);

/** At most one heavy child runtime (`setup-check-child`, `agent-runtime-probe`, `architecture-map-worker`) runs at a time. */
const heavyChildSemaphore = createAsyncSemaphore(1);

export function withGhSlot<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return ghSemaphore.run(task, signal);
}

export function withGhArtifactSlot<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return ghArtifactSemaphore.run(task, signal);
}

export function withGitSlot<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return gitSemaphore.run(task, signal);
}

export function withHeavyChildSlot<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return heavyChildSemaphore.run(task, signal);
}
