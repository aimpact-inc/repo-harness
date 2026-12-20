import type { AttentionSentV1 } from '../../core/board/attention-inbox/attention-delivery';
import type { BoardV1 } from '../../core/board/board-contract';
import type { ExecutionSlotReader } from '../../core/board/seats-dispatch/execution-slots';
import { AttentionWatchError, runAttentionWindow, type AttentionWindowInput } from './attention-inbox/attention-watch';
import type { BoardObservationV1 } from './collect';
import { createConcurrencyLimiter, type ConcurrencyLimiter } from './collect-gh';
import type { BbsParentFactsV1 } from './parent-facts';

export interface SupervisorWatch {
  readonly repositoryId: number;
  readonly repoRoot: string;
  readonly parent: number;
  readonly deliver: boolean;
  readonly review: boolean;
}

export type SupervisorWindow = Omit<AttentionWindowInput,
  'parent' | 'repo_root' | 'repository_id' | 'deliver' | 'sent' | 'previous' | 'schedule' | 'signal'>;

/** `unavailable` reports a failed read: the prior observation of this parent is stale. */
export type SupervisorParentObservation =
  | { readonly status: 'observed'; readonly repository_id: string; readonly parent: number; readonly board: BoardV1; readonly facts: BbsParentFactsV1 }
  | { readonly status: 'unavailable'; readonly repository_id: string; readonly parent: number };

function assertWatchedParent(parent: number, board: BoardV1): void {
  if (board.parent.number !== parent || board.parent.repository !== undefined) {
    throw new AttentionWatchError('Supervisor board parent mismatch');
  }
}

/**
 * The `collect` of a window that also publishes each read. A read of another parent or repository fails and is not
 * published. A detached watch publishes nothing, so a late read cannot replace a newer one. `publish` is synchronous;
 * its failure stays outside the schedule.
 */
export function supervisorObservationCollector(
  scope: Pick<SupervisorWatch, 'repositoryId' | 'parent'>,
  signal: AbortSignal,
  observe: () => Promise<BoardObservationV1>,
  publish: (observation: SupervisorParentObservation) => void,
): () => Promise<BoardV1> {
  const identity = { repository_id: String(scope.repositoryId), parent: scope.parent };
  const deliver = (observation: SupervisorParentObservation) => {
    if (signal.aborted) return;
    try {
      publish(observation);
    } catch {
      process.stderr.write(`${JSON.stringify({ ok: false, error: 'supervisor_observation_publish_failed', ...identity })}\n`);
    }
  };
  return async () => {
    try {
      const { repository_id, board, facts } = await observe();
      assertWatchedParent(scope.parent, board);
      if (repository_id !== scope.repositoryId || facts === null) throw new AttentionWatchError('Supervisor board repository mismatch');
      deliver({ status: 'observed', ...identity, board, facts });
      return board;
    } catch (error) {
      deliver({ status: 'unavailable', ...identity });
      throw error;
    }
  };
}

interface ParentWatch {
  latest: BoardV1 | null;
  readonly done: Promise<void>;
}

interface RepositorySchedule {
  readonly repoRoot: string;
  readonly schedule: ConcurrencyLimiter;
  readonly parents: Map<number, ParentWatch>;
}

/** One FIFO per repository. Each parent joins the queue again only when its window wakes. */
export function createBoardSupervisor(compose: (watch: SupervisorWatch, signal: AbortSignal, slots: ExecutionSlotReader) => SupervisorWindow) {
  const repositories = new Map<number, RepositorySchedule>();
  const shutdown = new AbortController();

  function watch(scope: SupervisorWatch, client: AbortSignal, slots: ExecutionSlotReader): Promise<void> {
    const { repositoryId, repoRoot, parent, deliver } = scope;
    const signal = AbortSignal.any([shutdown.signal, client]);
    signal.throwIfAborted();
    const repository = repositories.get(repositoryId) ?? {
      repoRoot, schedule: createConcurrencyLimiter(1), parents: new Map<number, ParentWatch>(),
    };
    if (repository.repoRoot !== repoRoot) throw new AttentionWatchError('Supervisor repository checkout conflict');
    if (repository.parents.has(parent)) throw new AttentionWatchError('Supervisor parent is already active');
    const window = compose(scope, signal, slots);
    const state: ParentWatch = { latest: null, done: Promise.resolve().then(run) };
    repositories.set(repositoryId, repository);
    repository.parents.set(parent, state);
    const collect = async () => {
      const board = await window.collect();
      assertWatchedParent(parent, board);
      state.latest = board;
      return board;
    };
    async function run() {
      let sent: AttentionSentV1 | undefined;
      try {
        while (!signal.aborted) {
          sent = await runAttentionWindow({
            ...window, repo_root: repoRoot, repository_id: repositoryId, parent, deliver, collect,
            previous: state.latest, sent, signal, schedule: repository.schedule,
          });
        }
      } catch (error) {
        if (!signal.aborted || error !== signal.reason) throw error;
      } finally {
        repository.parents.delete(parent);
        if (repository.parents.size === 0) repositories.delete(repositoryId);
      }
    }
    return state.done;
  }

  return {
    watch,
    latest(repositoryId: number, parent: number): BoardV1 | null {
      const board = repositories.get(repositoryId)?.parents.get(parent)?.latest;
      return board == null ? null : structuredClone(board);
    },
    async close() {
      shutdown.abort();
      await Promise.allSettled([...repositories.values()].flatMap(repo => [...repo.parents.values()].map(state => state.done)));
    },
  };
}
