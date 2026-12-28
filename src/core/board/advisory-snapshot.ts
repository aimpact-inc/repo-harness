import { byteCompare } from '../evidence/byte-compare';
import { canonicalize } from '../evidence/canonical-json';
import { sha256Prefixed } from '../evidence/sha256';

export const ADVISORY_SNAPSHOT_QUIET_MS = 10_000;
export const ADVISORY_SNAPSHOT_MAX_WAIT_MS = 60_000;
export const ADVISORY_SNAPSHOT_MAX_PENDING = 1;

export type AdvisorySnapshotChange = 'staged' | 'unstaged' | 'untracked' | 'deleted' | 'renamed';

export interface AdvisorySnapshotFile {
  readonly path: string;
  readonly change: AdvisorySnapshotChange;
  readonly content_digest: string | null;
  readonly size: number | null;
}

export interface AdvisorySnapshotDigestCarrier {
  readonly aggregate_digest: string;
}

export type AdvisorySnapshotTriggerReason = 'quiet' | 'max_wait' | 'flush';

export interface AdvisorySnapshotTrigger {
  readonly reason: AdvisorySnapshotTriggerReason;
  readonly triggered_at_ms: number;
}

export type AdvisorySnapshotEnqueueResult<T extends AdvisorySnapshotDigestCarrier> =
  | { readonly status: 'dispatch'; readonly dispatch: T; readonly replacedPending: false }
  | { readonly status: 'queued'; readonly dispatch: null; readonly replacedPending: boolean }
  | { readonly status: 'skipped_unchanged'; readonly dispatch: null; readonly replacedPending: boolean };

export interface AdvisorySnapshotSchedulerOptions {
  readonly quietMs?: number;
  readonly maxWaitMs?: number;
}

export interface AdvisorySnapshotSchedulerState {
  readonly dirty: boolean;
  readonly firstDirtyAtMs: number | null;
  readonly lastDirtyAtMs: number | null;
  readonly nextDueAtMs: number | null;
  readonly inFlightDigest: string | null;
  readonly lastAnalyzedDigest: string | null;
  readonly pendingDigest: string | null;
}

export interface AdvisorySnapshotScheduler<T extends AdvisorySnapshotDigestCarrier> {
  recordChange(nowMs: number): number;
  nextDueAt(): number | null;
  pollDue(nowMs: number): AdvisorySnapshotTrigger | null;
  flush(nowMs: number): AdvisorySnapshotTrigger | null;
  enqueue(snapshot: T): AdvisorySnapshotEnqueueResult<T>;
  completeInFlight(outcome?: 'completed' | 'failed'): T | null;
  getState(): AdvisorySnapshotSchedulerState;
}

function assertTimestampMs(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number`);
  }
}

function compareSnapshotFiles(left: AdvisorySnapshotFile, right: AdvisorySnapshotFile): number {
  return byteCompare(left.path, right.path)
    || byteCompare(left.change, right.change)
    || byteCompare(left.content_digest ?? '', right.content_digest ?? '')
    || ((left.size ?? -1) - (right.size ?? -1));
}

export function computeAdvisorySnapshotDigest(files: readonly AdvisorySnapshotFile[]): string {
  const normalized = files
    .map((file) => ({
      path: file.path,
      change: file.change,
      content_digest: file.content_digest,
      size: file.size,
    }))
    .sort(compareSnapshotFiles);
  return sha256Prefixed(canonicalize(normalized));
}

/**
 * Pure dual-threshold scheduler: debounces edits for `quietMs`, bounds continuous
 * edit bursts by `maxWaitMs`, supports explicit check-boundary flushes, skips
 * unchanged digests, and keeps at most one latest-wins pending snapshot.
 */
export function createAdvisorySnapshotScheduler<T extends AdvisorySnapshotDigestCarrier>(
  options: AdvisorySnapshotSchedulerOptions = {},
): AdvisorySnapshotScheduler<T> {
  const quietMs = options.quietMs ?? ADVISORY_SNAPSHOT_QUIET_MS;
  const maxWaitMs = options.maxWaitMs ?? ADVISORY_SNAPSHOT_MAX_WAIT_MS;
  if (!Number.isFinite(quietMs) || quietMs <= 0) {
    throw new RangeError('quietMs must be a positive finite number');
  }
  if (!Number.isFinite(maxWaitMs) || maxWaitMs < quietMs) {
    throw new RangeError('maxWaitMs must be a finite number greater than or equal to quietMs');
  }

  let firstDirtyAtMs: number | null = null;
  let lastDirtyAtMs: number | null = null;
  let inFlightDigest: string | null = null;
  let lastAnalyzedDigest: string | null = null;
  let pending: T | null = null;

  const computeNextDueAt = (): number | null => {
    if (firstDirtyAtMs === null || lastDirtyAtMs === null) return null;
    return Math.min(lastDirtyAtMs + quietMs, firstDirtyAtMs + maxWaitMs);
  };

  const resetDirty = (): void => {
    firstDirtyAtMs = null;
    lastDirtyAtMs = null;
  };

  return {
    recordChange(nowMs: number): number {
      assertTimestampMs(nowMs, 'nowMs');
      if (firstDirtyAtMs === null || lastDirtyAtMs === null) {
        firstDirtyAtMs = nowMs;
        lastDirtyAtMs = nowMs;
      } else {
        firstDirtyAtMs = Math.min(firstDirtyAtMs, nowMs);
        lastDirtyAtMs = Math.max(lastDirtyAtMs, nowMs);
      }
      return computeNextDueAt()!;
    },

    nextDueAt(): number | null {
      return computeNextDueAt();
    },

    pollDue(nowMs: number): AdvisorySnapshotTrigger | null {
      assertTimestampMs(nowMs, 'nowMs');
      const dueAt = computeNextDueAt();
      if (dueAt === null || nowMs < dueAt) return null;
      const reason: AdvisorySnapshotTriggerReason =
        firstDirtyAtMs! + maxWaitMs <= lastDirtyAtMs! + quietMs ? 'max_wait' : 'quiet';
      resetDirty();
      return { reason, triggered_at_ms: nowMs };
    },

    flush(nowMs: number): AdvisorySnapshotTrigger | null {
      assertTimestampMs(nowMs, 'nowMs');
      if (firstDirtyAtMs === null) return null;
      resetDirty();
      return { reason: 'flush', triggered_at_ms: nowMs };
    },

    enqueue(snapshot: T): AdvisorySnapshotEnqueueResult<T> {
      if (inFlightDigest === null) {
        if (snapshot.aggregate_digest === lastAnalyzedDigest) {
          return { status: 'skipped_unchanged', dispatch: null, replacedPending: false };
        }
        inFlightDigest = snapshot.aggregate_digest;
        pending = null;
        return { status: 'dispatch', dispatch: snapshot, replacedPending: false };
      }

      const replacedPending = pending !== null;
      // Reverting back to the active snapshot cancels any stale pending replacement.
      if (snapshot.aggregate_digest === inFlightDigest) {
        pending = null;
        return { status: 'skipped_unchanged', dispatch: null, replacedPending };
      }

      pending = snapshot;
      return { status: 'queued', dispatch: null, replacedPending };
    },

    completeInFlight(outcome: 'completed' | 'failed' = 'completed'): T | null {
      if (inFlightDigest === null) {
        throw new Error('No advisory snapshot analysis is in flight');
      }
      if (outcome === 'completed') {
        lastAnalyzedDigest = inFlightDigest;
      }
      inFlightDigest = null;
      if (pending === null) return null;
      const next = pending;
      pending = null;
      if (next.aggregate_digest === lastAnalyzedDigest) return null;
      inFlightDigest = next.aggregate_digest;
      return next;
    },

    getState(): AdvisorySnapshotSchedulerState {
      return {
        dirty: firstDirtyAtMs !== null,
        firstDirtyAtMs,
        lastDirtyAtMs,
        nextDueAtMs: computeNextDueAt(),
        inFlightDigest,
        lastAnalyzedDigest,
        pendingDigest: pending?.aggregate_digest ?? null,
      };
    },
  };
}
