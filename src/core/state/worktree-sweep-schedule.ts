/**
 * Pure worktree sweep plan-binding and ring-rotation scheduling.
 *
 * Keeps bounded batch rotation, cursor advancement, and preview-bound step
 * selection free of filesystem or Git I/O so `sweepManagedWorktrees` and
 * deterministic model-based tests share one scheduling authority.
 */

export const WORKTREE_SWEEP_BATCH_SIZE = 8;

/**
 * One planned sweep step. `path` is the checkout path, or the trash directory for
 * `resume` and `discard_approval`. `registration` is the Git admin directory and
 * its inode. `resume` finishes an earlier removal whose receipt is already on disk.
 * `prune` drops the registration of a missing checkout, and `cleanup_pruned`
 * finishes an earlier prune; both delete the branch only when its merge is proven.
 */
export interface WorktreeSweepPlanItem {
  readonly action: 'resume' | 'discard_approval' | 'cleanup_pruned' | 'prune' | 'remove' | 'keep';
  readonly path: string;
  readonly branch?: string;
  readonly head?: string;
  readonly registration?: string;
  readonly reason?: string;
}

export interface WorktreeSweepPlan {
  /** The merge-back target OID that the `remove`, `prune` and `cleanup_pruned` steps are judged against. */
  readonly target_oid: string | null;
  readonly items: readonly WorktreeSweepPlanItem[];
}

export type WorktreeSweepQueue = 'pending' | 'live';

export interface WorktreeSweepCursor {
  readonly pending: string;
  readonly live: string;
  readonly first: WorktreeSweepQueue;
}

export interface SweepBatchItem<T> {
  readonly key: string;
  readonly item: T;
}

export function isBoundSweepStep(step: WorktreeSweepPlanItem): boolean {
  return step.action !== 'keep' && (step.action !== 'remove' || !!step.registration);
}

/** The part of a plan that binds a run. A live removal requires a Git registration identity. */
export function boundSweepSteps(plan: WorktreeSweepPlan | null): { readonly target_oid: string | null; readonly steps: readonly WorktreeSweepPlanItem[] } {
  const steps = (plan?.items ?? []).filter(isBoundSweepStep)
    .map(({ action, path, branch, head, registration }) => ({ action, path, branch, head, registration }));
  return { target_oid: steps.length ? plan!.target_oid : null, steps };
}

/**
 * Return up to `size` entries in lexicographical key order starting strictly
 * after `after`, wrapping around the ring when needed.
 * A removed cursor entry still marks a position in the ring.
 */
export function sweepBatch<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  after: string,
  size: number,
): SweepBatchItem<T>[] {
  if (size <= 0) return [];
  const ordered = items.map(item => ({ key: keyOf(item), item }));
  ordered.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const start = ordered.findIndex(({ key }) => key > after);
  // A removed cursor entry still marks a position in the ring.
  return (start > 0 ? [...ordered.slice(start), ...ordered.slice(0, start)] : ordered).slice(0, size);
}

/** Order the two sweep queues for one round, starting from `first`. */
export function sweepQueueOrder(first: WorktreeSweepQueue): readonly [WorktreeSweepQueue, WorktreeSweepQueue] {
  return first === 'pending' ? ['pending', 'live'] : ['live', 'pending'];
}

/**
 * Allocate one round's `batchSize` across `pending` and `live` so neither queue
 * starves the other. For even `batchSize` (including the production cap of 8),
 * both queues reserve `batchSize / 2` slots and hand unused slots to the other.
 */
export function sweepQueueSizes(
  first: WorktreeSweepQueue,
  pendingCount: number,
  liveCount: number,
  batchSize = WORKTREE_SWEEP_BATCH_SIZE,
): { readonly pending: number; readonly live: number } {
  if (batchSize <= 0) return { pending: 0, live: 0 };
  const reserveForSecond = Math.floor(batchSize / 2);
  if (first === 'pending') {
    const pending = Math.min(pendingCount, batchSize - Math.min(reserveForSecond, liveCount));
    const live = Math.min(liveCount, batchSize - pending);
    return { pending, live };
  }
  const live = Math.min(liveCount, batchSize - Math.min(reserveForSecond, pendingCount));
  const pending = Math.min(pendingCount, batchSize - live);
  return { pending, live };
}

/**
 * Advance the persisted sweep cursor for one visited entry in `queue`.
 * `roundFirst` is the queue that started the current round; `first` flips to
 * the opposite queue so a slow proof cannot monopolize successive rounds.
 */
export function nextSweepCursor(
  cursor: WorktreeSweepCursor,
  queue: WorktreeSweepQueue,
  visitedKey: string,
  roundFirst: WorktreeSweepQueue,
): WorktreeSweepCursor {
  return {
    ...cursor,
    [queue]: visitedKey,
    first: roundFirst === 'pending' ? 'live' : 'pending',
  };
}
