export interface SweepEntry {
  id: string;
  removable: boolean;
}

export interface SweepBatchResult {
  removed: string[];
  kept: string[];
  deferred: number;
  nextCursor: number;
}

/**
 * Inspect at most `batchSize` entries starting from `cursor` (wrapping around
 * the queue modulo `entries.length`) and advance `nextCursor` past the
 * inspected slice (`(start + inspected) % entries.length`) so kept entries at
 * the front cannot starve removable entries behind them.
 */
export function runBoundedSweepBatch(
  entries: readonly SweepEntry[],
  batchSize: number,
  cursor: number,
): SweepBatchResult {
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error('batchSize must be a positive integer');
  }
  if (entries.length === 0) {
    return { removed: [], kept: [], deferred: 0, nextCursor: 0 };
  }
  // Seed defect (#3555): always slices from index 0 and resets nextCursor to 0,
  // causing head-of-line starvation whenever kept entries >= batchSize sit at
  // the front of the queue.
  const slice = entries.slice(0, batchSize);
  const removed: string[] = [];
  const kept: string[] = [];
  for (const entry of slice) {
    if (entry.removable) removed.push(entry.id);
    else kept.push(entry.id);
  }
  return {
    removed,
    kept,
    deferred: Math.max(0, entries.length - slice.length),
    nextCursor: 0,
  };
}
