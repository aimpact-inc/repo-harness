import { Worker } from 'node:worker_threads';
import type { BoardHostPortsV1 } from '../../core/board/board-contract';
import { CapacityError } from '../../core/board/seats-dispatch/capacity';
import {
  createScheduledOwnerDigestRunner, isOwnerNotifyConfigured, type OwnerDigestNotify, type OwnerDigestResultV1,
} from './attention-inbox/owner-inbox';
import { createScheduledCapacitySnapshotRunner, type ScheduledCapacitySnapshotOutcome } from './seats-dispatch/capacity';
import type { ClockDuty, ClockDutyMessage, ClockNotifyAnswer } from './supervisor-clock-thread';

const CLOCK_PERIOD_MS = 60_000;

export interface SupervisorClockOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly host: BoardHostPortsV1;
  readonly notify?: OwnerDigestNotify;
  readonly now?: () => Date;
  /** Calls `tick` until the returned function runs. The tick settles when each duty that it started is done. */
  readonly every?: (tick: () => Promise<void>) => () => void;
}

export type SupervisorClock = ReturnType<typeof createSupervisorClock>;

function everyMinute(tick: () => Promise<void>): () => void {
  const timer = setInterval(tick, CLOCK_PERIOD_MS);
  timer.unref();
  return () => clearInterval(timer);
}

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** A due duty waits on gh, hc and its lock synchronously, so it runs in a thread with `env` as its whole process environment. */
function runDutyOffThread<T>(duty: ClockDuty, { env, notify }: SupervisorClockOptions, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    // The check of a due duty is asynchronous, so the clock can close before its thread starts.
    signal.throwIfAborted();
    const worker = new Worker(new URL('./supervisor-clock-thread.ts', import.meta.url), { workerData: duty, env });
    const stop = () => { void worker.terminate(); };
    signal.addEventListener('abort', stop, { once: true });
    // The thread holds the lock of its duty while it waits, so each notify request gets an answer.
    const answer = (value: ClockNotifyAnswer) => worker.postMessage(value);
    worker.on('message', (message: ClockDutyMessage) => {
      if (message.kind === 'notify') {
        void notify!(env, message.event).then(delivery => answer({ delivery }), error => answer({ error: messageOf(error) }));
      } else if (message.kind === 'finished') {
        resolve(message.result as T);
      } else {
        const { message: text, capacity_code } = message;
        reject(capacity_code === undefined ? new Error(text) : new CapacityError(capacity_code, text));
      }
    });
    worker.once('error', reject);
    worker.once('exit', () => {
      signal.removeEventListener('abort', stop);
      reject(new Error('the clock thread ended without a result'));
    });
  });
}

/**
 * The scheduled duties of one Supervisor: the capacity snapshot of this host and the owner digest of each served
 * repository. The runners keep their slot, retry and settled memory here, and only a due duty starts a thread.
 */
export function createSupervisorClock(options: SupervisorClockOptions) {
  const { env, host, notify, now = () => new Date(), every = everyMinute } = options;
  const stopping = new AbortController();
  const digests = new Map<number, { readonly repoRoot: string; readonly run: (at: Date) => Promise<void> }>();

  function failed(warning: string, error: unknown, scope: { readonly repositoryId?: number }) {
    if (stopping.signal.aborted) return;
    process.stderr.write(`${JSON.stringify({
      ok: false, warning, ...scope, ...(error instanceof CapacityError ? { code: error.code } : {}), message: messageOf(error),
    })}\n`);
  }

  /** A duty that still runs skips the tick. A second run would only wait for the lock of the first. */
  function duty(warning: string, run: (at: Date) => Promise<unknown>, scope: { readonly repositoryId?: number } = {}) {
    let running = false;
    return async (at: Date): Promise<void> => {
      if (running) return;
      running = true;
      try {
        await run(at);
      } catch (error) {
        failed(warning, error, scope);
      } finally {
        running = false;
      }
    };
  }

  const snapshot = duty('capacity_snapshot_failed', createScheduledCapacitySnapshotRunner({
    env, run_due: at => runDutyOffThread<ScheduledCapacitySnapshotOutcome>({ kind: 'capacity_snapshot', at }, options, stopping.signal),
  }));
  const stop = every(async () => {
    const at = now();
    await Promise.all([snapshot(at), ...[...digests.values()].map(({ run }) => run(at))]);
  });

  return {
    /**
     * The digest of this repository runs until the Supervisor stops, also when no window of the repository is left.
     * A later admission from another checkout replaces the first one.
     */
    serve(repositoryId: number, repoRoot: string): void {
      if (digests.get(repositoryId)?.repoRoot === repoRoot) return;
      const scope = { repositoryId };
      const dutyInput = { kind: 'owner_digest', repo_root: repoRoot, repository_id: repositoryId } as const;
      try {
        digests.set(repositoryId, { repoRoot, run: duty('owner_digest_failed', createScheduledOwnerDigestRunner({
          repo_root: repoRoot, host, env, notify, is_notify_configured: isOwnerNotifyConfigured,
          run_due: at => runDutyOffThread<OwnerDigestResultV1>({ ...dutyInput, at }, options, stopping.signal),
        }), scope) });
      } catch (error) {
        failed('owner_digest_failed', error, scope);
      }
    },
    /** Does not wait for a thread: a synchronous gh call can hold it for the whole gh timeout. */
    close(): void {
      stop();
      stopping.abort();
    },
  };
}
