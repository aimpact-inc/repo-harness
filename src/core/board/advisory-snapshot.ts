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
  readonly files?: readonly AdvisorySnapshotFile[];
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
  readonly includePath?: (path: string) => boolean;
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
  changedFiles(snapshot: T): readonly AdvisorySnapshotFile[];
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

export function selectChangedAdvisorySubjectFiles(
  files: readonly AdvisorySnapshotFile[],
  analyzedDigests: ReadonlyMap<string, string>,
  includePath?: (path: string) => boolean,
): AdvisorySnapshotFile[] {
  return files.filter(
    (file) =>
      file.content_digest !== null &&
      (includePath === undefined || includePath(file.path)) &&
      analyzedDigests.get(file.path) !== file.content_digest,
  );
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
  const includePath = options.includePath;
  if (!Number.isFinite(quietMs) || quietMs <= 0) {
    throw new RangeError('quietMs must be a positive finite number');
  }
  if (!Number.isFinite(maxWaitMs) || maxWaitMs < quietMs) {
    throw new RangeError('maxWaitMs must be a finite number greater than or equal to quietMs');
  }

  let firstDirtyAtMs: number | null = null;
  let lastDirtyAtMs: number | null = null;
  let inFlightDigest: string | null = null;
  let inFlightSnapshot: T | null = null;
  let latestInFlightFiles: readonly AdvisorySnapshotFile[] | null = null;
  let lastAnalyzedDigest: string | null = null;
  let analyzedFileDigests = new Map<string, string>();
  let pending: T | null = null;

  const buildSubjectDigestMap = (files: readonly AdvisorySnapshotFile[]): Map<string, string> => {
    const next = new Map<string, string>();
    for (const file of files) {
      if (file.content_digest !== null && (includePath === undefined || includePath(file.path))) {
        next.set(file.path, file.content_digest);
      }
    }
    return next;
  };

  const overlayInFlightDigests = (
    base: ReadonlyMap<string, string>,
    inFlightFiles: readonly AdvisorySnapshotFile[],
  ): Map<string, string> => {
    const covered = new Map(base);
    for (const file of inFlightFiles) {
      if (includePath !== undefined && !includePath(file.path)) continue;
      if (file.content_digest === null) covered.delete(file.path);
      else covered.set(file.path, file.content_digest);
    }
    return covered;
  };

  const syncRemovedSubjectPaths = (files: readonly AdvisorySnapshotFile[]): void => {
    const present = new Map<string, string | null>();
    for (const file of files) {
      if (includePath === undefined || includePath(file.path)) {
        present.set(file.path, file.content_digest);
      }
    }
    for (const path of [...analyzedFileDigests.keys()]) {
      const digest = present.get(path);
      if (digest === undefined || digest === null) analyzedFileDigests.delete(path);
    }
  };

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

    changedFiles(snapshot: T): readonly AdvisorySnapshotFile[] {
      if (snapshot.files === undefined) return [];
      return selectChangedAdvisorySubjectFiles(snapshot.files, analyzedFileDigests, includePath);
    },

    enqueue(snapshot: T): AdvisorySnapshotEnqueueResult<T> {
      if (inFlightDigest === null) {
        if (snapshot.files !== undefined) {
          if (selectChangedAdvisorySubjectFiles(snapshot.files, analyzedFileDigests, includePath).length === 0) {
            syncRemovedSubjectPaths(snapshot.files);
            lastAnalyzedDigest = snapshot.aggregate_digest;
            return { status: 'skipped_unchanged', dispatch: null, replacedPending: false };
          }
        } else if (snapshot.aggregate_digest === lastAnalyzedDigest) {
          return { status: 'skipped_unchanged', dispatch: null, replacedPending: false };
        }
        inFlightDigest = snapshot.aggregate_digest;
        inFlightSnapshot = snapshot;
        latestInFlightFiles = null;
        pending = null;
        return { status: 'dispatch', dispatch: snapshot, replacedPending: false };
      }

      const replacedPending = pending !== null;
      // Reverting back to the active snapshot cancels any stale pending replacement.
      if (snapshot.files !== undefined && inFlightSnapshot?.files !== undefined) {
        const covered = overlayInFlightDigests(analyzedFileDigests, inFlightSnapshot.files);
        if (selectChangedAdvisorySubjectFiles(snapshot.files, covered, includePath).length === 0) {
          pending = null;
          latestInFlightFiles = snapshot.files;
          return { status: 'skipped_unchanged', dispatch: null, replacedPending };
        }
      } else if (snapshot.aggregate_digest === inFlightDigest) {
        pending = null;
        latestInFlightFiles = null;
        return { status: 'skipped_unchanged', dispatch: null, replacedPending };
      }

      pending = snapshot;
      latestInFlightFiles = null;
      return { status: 'queued', dispatch: null, replacedPending };
    },

    completeInFlight(outcome: 'completed' | 'failed' = 'completed'): T | null {
      if (inFlightDigest === null) {
        throw new Error('No advisory snapshot analysis is in flight');
      }
      const completedSnapshot = inFlightSnapshot;
      const completedDigest = inFlightDigest;
      const observedFiles = latestInFlightFiles;
      inFlightDigest = null;
      inFlightSnapshot = null;
      latestInFlightFiles = null;
      if (outcome === 'completed') {
        lastAnalyzedDigest = completedDigest;
        if (completedSnapshot?.files !== undefined) {
          analyzedFileDigests = buildSubjectDigestMap(completedSnapshot.files);
          if (observedFiles !== null) syncRemovedSubjectPaths(observedFiles);
        }
      }
      if (pending === null) return null;
      const next = pending;
      pending = null;
      if (next.files !== undefined) {
        if (selectChangedAdvisorySubjectFiles(next.files, analyzedFileDigests, includePath).length === 0) {
          syncRemovedSubjectPaths(next.files);
          lastAnalyzedDigest = next.aggregate_digest;
          return null;
        }
      } else if (next.aggregate_digest === lastAnalyzedDigest) {
        return null;
      }
      inFlightDigest = next.aggregate_digest;
      inFlightSnapshot = next;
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
