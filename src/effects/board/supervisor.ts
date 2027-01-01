import type { AttentionSentV1 } from '../../core/board/attention-inbox/attention-delivery';
import type { BbsCountsV1, BbsObservationV1, BbsParentFactsV1 } from '../../core/board/bbs';
import type { BoardV1 } from '../../core/board/board-contract';
import type { ExecutionSlotReader } from '../../core/board/seats-dispatch/execution-slots';
import { readAskQuestionStore } from './attention-inbox/ask-question';
import { AttentionWatchError, runAttentionWindow, type AttentionWindowInput } from './attention-inbox/attention-watch';
import type { BbsCache, BbsObserver } from './bbs-cache';
import type { BoardObservationV1 } from './collect';
import { createConcurrencyLimiter, type ConcurrencyLimiter } from './collect-gh';
import type { createCapacityReadyNotices } from './seats-dispatch/capacity-ready';
import type { createOrchestratorRestart } from './seats-dispatch/orchestrator-restart';
import type { SupervisorClock } from './supervisor-clock';

export interface SupervisorWatch {
  readonly repositoryId: number;
  /** Registration verified at Supervisor admission; never taken from a user-provided selector. */
  readonly registrationId?: string;
  readonly repoRoot: string;
  readonly parent: number;
  readonly deliver: boolean;
  readonly review: boolean;
}

export type SupervisorWindow = Omit<AttentionWindowInput,
  'parent' | 'repo_root' | 'repository_id' | 'deliver' | 'sent' | 'previous' | 'schedule' | 'signal' | 'on_deadline'>;

export type SupervisorRestart = ReturnType<typeof createOrchestratorRestart>;
export type SupervisorCapacity = ReturnType<typeof createCapacityReadyNotices>;

interface SupervisorRuntime {
  readonly env: NodeJS.ProcessEnv;
  readonly cache: BbsCache | null;
  readonly readBbsCounts: (repositoryId: string) => BbsCountsV1 | null;
  readonly restart?: SupervisorRestart;
  readonly capacity?: SupervisorCapacity;
  readonly clock?: Pick<SupervisorClock, 'serve' | 'close'>;
  readonly legacyPmAutomationAllowed?: (repositoryId: string) => boolean;
  readonly observePmWork?: (registrationId: string, repositoryId: string, repoRoot: string, board: BoardV1, signal: AbortSignal) => Promise<void>;
}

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
  readonly delivering: () => boolean;
  readonly done: Promise<void>;
}

interface RepositorySchedule {
  readonly repoRoot: string;
  readonly schedule: ConcurrencyLimiter;
  readonly publish: ConcurrencyLimiter;
  readonly parents: Map<number, ParentWatch>;
}

function repositoryQuestions(env: NodeJS.ProcessEnv, id: string): BbsObservationV1['questions'] {
  try {
    return readAskQuestionStore(env).store.questions
      .filter(question => question.repository_id === id)
      .map(({ repository_id, question_id, issue, boundary, state, created_at }) =>
        ({ repository_id, question_id, issue, boundary, state, created_at }));
  } catch {
    return null;
  }
}

/** One FIFO per repository. Each parent joins the queue again only when its window wakes. */
export function createBoardSupervisor(compose: (
  watch: SupervisorWatch, signal: AbortSignal, slots: ExecutionSlotReader,
  observe: (entry: SupervisorParentObservation) => void, checkRestart: () => void,
) => SupervisorWindow, runtime?: SupervisorRuntime) {
  const repositories = new Map<number, RepositorySchedule>();
  const shutdown = new AbortController();
  let closing: Promise<void> | undefined;

  function checkRestart(repositoryId: number) {
    const repository = repositories.get(repositoryId);
    if (!runtime?.restart || runtime.legacyPmAutomationAllowed?.(String(repositoryId)) === false || shutdown.signal.aborted || !repository
      || ![...repository.parents.values()].some(parent => parent.delivering())) return;
    const failed = () => process.stderr.write(`${JSON.stringify({ ok: false, error: 'supervisor_restart_failed', repositoryId })}\n`);
    void runtime.restart.check(repositoryId).then(result => {
      if (result.status === 'failed') failed();
    }, failed);
  }

  /** Each window of the repository asks after its board read, so a seat transition prompts a check without a timer. */
  function checkCapacity(repositoryId: number, repoRoot: string) {
    if (runtime?.legacyPmAutomationAllowed?.(String(repositoryId)) === false) return;
    const failed = (reason: string) => {
      if (!shutdown.signal.aborted) process.stderr.write(`${JSON.stringify({ ok: false, error: 'supervisor_capacity_notice_failed', repositoryId, reason })}\n`);
    };
    void runtime?.capacity?.check(repositoryId, repoRoot).then(result => {
      if (result?.status === 'failed') failed(result.reason);
    }, error => failed(error instanceof Error ? error.message : String(error)));
  }

  function watch(scope: SupervisorWatch, client: AbortSignal, slots: ExecutionSlotReader): Promise<void> {
    const { repositoryId, repoRoot, parent, deliver } = scope;
    const signal = AbortSignal.any([shutdown.signal, client]);
    signal.throwIfAborted();
    const repository = repositories.get(repositoryId) ?? {
      repoRoot, schedule: createConcurrencyLimiter(1), publish: createConcurrencyLimiter(1), parents: new Map<number, ParentWatch>(),
    };
    if (repository.repoRoot !== repoRoot) throw new AttentionWatchError('Supervisor repository checkout conflict');
    if (repository.parents.has(parent)) throw new AttentionWatchError('Supervisor parent is already active');
    let observer: BbsObserver | undefined;
    let pending: Extract<SupervisorParentObservation, { status: 'observed' }> | undefined;
    const delivering = () => deliver && !signal.aborted;
    const check = () => { if (delivering()) checkRestart(repositoryId); };
    const window = compose(scope, signal, slots, entry => {
      if (entry.status === 'observed') pending = entry;
      else observer?.markStale();
    }, check);
    const state: ParentWatch = { latest: null, delivering, done: Promise.resolve().then(run) };
    repositories.set(repositoryId, repository);
    repository.parents.set(parent, state);
    if (deliver) runtime?.clock?.serve(repositoryId, repoRoot);
    const collect = async () => {
      pending = undefined;
      const board = await window.collect();
      assertWatchedParent(parent, board);
      state.latest = board;
      return board;
    };
    const report = (error: string) => {
      if (!signal.aborted) process.stderr.write(`${JSON.stringify({ ok: false, error, repositoryId, parent })}\n`);
    };
    // A sibling window can finish its notifications first. Serialize the local snapshot and commit together.
    const onDeadline = async (nextCheckMs: number | null) => {
      const entry = pending;
      if (runtime && (observer || (scope.registrationId && runtime.observePmWork))) {
        await repository.publish(async () => {
          if (signal.aborted) return;
          if (!entry || entry.board !== state.latest) {
            observer?.markStale();
            report('supervisor_observation_missing');
            return;
          }
          const { repository_id, board, facts } = entry;
          if (observer) {
            try {
              await observer.publish({
                repository_id, operator_repository_id: observer.operator_repository_id, parent, board, facts,
                freshness: 'fresh', next_check_at: nextCheckMs === null ? null : new Date(nextCheckMs).toISOString(),
                counts: runtime.readBbsCounts(repository_id), questions: repositoryQuestions(runtime.env, repository_id),
              });
            } catch {
              observer.markStale();
              report('supervisor_observation_publish_failed');
            }
          }
          // BBS is a display projection, not the PM source of truth. The mailbox independently revalidates registration and current assignment.
          const registration = scope.registrationId ?? observer?.operator_repository_id;
          if (!signal.aborted && registration && runtime.observePmWork) {
            try { await runtime.observePmWork(registration, repository_id, repoRoot, board, signal); }
            catch { report('supervisor_pm_work_observation_failed'); }
          }
        });
      }
      check();
      if (delivering()) checkCapacity(repositoryId, repoRoot);
    };
    async function run() {
      let sent: AttentionSentV1 | undefined;
      try {
        if (runtime?.cache) {
          try {
            observer = await runtime.cache.admit(scope, signal);
          } catch {
            report('supervisor_bbs_admission_failed');
          }
        }
        while (!signal.aborted) {
          sent = await runAttentionWindow({
            ...window, repo_root: repoRoot, repository_id: repositoryId, parent, deliver, collect, on_deadline: onDeadline,
            previous: state.latest, sent, signal, schedule: repository.schedule,
          });
        }
      } catch (error) {
        if (!signal.aborted || error !== signal.reason) throw error;
      } finally {
        observer?.detach();
        repository.parents.delete(parent);
        if (repository.parents.size === 0) repositories.delete(repositoryId);
      }
    }
    return state.done;
  }

  async function stop() {
    shutdown.abort();
    runtime?.clock?.close();
    await Promise.all([
      runtime?.restart?.close(),
      Promise.allSettled([...repositories.values()].flatMap(repo => [...repo.parents.values()].map(state => state.done))),
    ]);
  }

  return {
    watch,
    checkRestarts() {
      for (const repositoryId of repositories.keys()) checkRestart(repositoryId);
    },
    latest(repositoryId: number, parent: number): BoardV1 | null {
      const board = repositories.get(repositoryId)?.parents.get(parent)?.latest;
      return board == null ? null : structuredClone(board);
    },
    close: () => closing ??= stop(),
  };
}
