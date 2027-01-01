import { Worker } from 'node:worker_threads';
import type { AttentionHostPortsV1 } from '../../../core/board/attention-inbox/attention-delivery';
import type { BoardHostPortsV1, BoardReapHostPortsV1 } from '../../../core/board/board-contract';
import { delegateLockedReview, runReview, type ReviewInput, type ReviewLaunch, type ReviewLockedBoardInput, type ReviewObserver, type ReviewResultV1 } from '../../../effects/board/acceptance-gate/review';
import { collectBoardObservation } from '../../../effects/board/collect';
import { createKeyedSources } from '../../../effects/board/board-snapshot/keyed-sources';
import { withExecutionSlots } from '../../../effects/board/execution-slots';
import type { SupervisorBoardOptions } from '../../../effects/board/mailbox-daemon';
import { supervisorObservationCollector } from '../../../effects/board/supervisor';
import { AttentionWatchError } from '../../../effects/board/supervisor-loop';
import { hcEvents } from '../../../effects/terminal/herdr-core';
import { seatLaunch } from '../seats';
import type { ReviewStartThreadData, ReviewStartThreadMessage } from './review-start-thread';

export type ReviewWindowRunner = (
  observe: ReviewObserver,
  lockedBoard: ReviewLockedBoardInput,
) => Promise<unknown>;

export function liveReviewLaunch(env: NodeJS.ProcessEnv): ReviewLaunch {
  return (seat, labels, cwd, route, probes) => seatLaunch(seat, labels, env, cwd, route, { probes });
}

function runReviewStartThread(data: ReviewStartThreadData, env: NodeJS.ProcessEnv, observe: ReviewObserver): Promise<ReviewResultV1> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./review-start-thread.ts', import.meta.url), { workerData: data, env });
    worker.on('message', (message: ReviewStartThreadMessage) => {
      if (message.kind === 'event') observe(message.event);
      else if (message.kind === 'finished') resolve(message.result);
      else reject(Object.assign(new Error(message.message), { name: message.name }));
    });
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('launch_unknown: the review start thread ended without a result. Check the start markers and hc ls before a retry')));
  });
}

export function reviewRunner(
  options: { readonly deliver?: boolean },
  parent: number,
  host: BoardHostPortsV1,
  overrides: Pick<ReviewInput, 'repo_root'> & Partial<Pick<ReviewInput, 'launch' | 'gh_bin' | 'timeout_ms' | 'gh_runner' | 'readiness' | 'archctx' | 'now' | 'env' | 'ports'>>,
): ReviewWindowRunner {
  if (options.deliver !== true) throw new AttentionWatchError('--review needs --deliver');
  const { repo_root, gh_bin, timeout_ms, env = process.env, launch, gh_runner, ports } = overrides;
  if (launch === undefined && gh_runner === undefined && ports === undefined) {
    return async (observe, lockedBoard) => runReviewStartThread({
      delegated: delegateLockedReview(lockedBoard, parent), parent, repo_root, gh_bin, timeout_ms,
    }, env, observe);
  }
  return (observe, lockedBoard) => runReview({
    ...overrides,
    parent,
    host,
    dry_run: false,
    observe,
    locked_board: lockedBoard,
    launch: launch ?? liveReviewLaunch(env),
  });
}

/** Every effect of a Supervisor observation window uses this checkout, this slot reader and the local mailbox writer. */
export function supervisorComposition(
  rawHost: BoardReapHostPortsV1,
  attention: AttentionHostPortsV1,
): SupervisorBoardOptions['compose'] {
  return (scope, service, env, signal, slots, observe) => {
    const { parent, repositoryId, repoRoot } = scope;
    const id = String(repositoryId);
    const scoped = (read: BoardReapHostPortsV1['seatTerminals']) => (repository: string) => {
      if (repository !== id) throw new AttentionWatchError('Board read changed the selected repository');
      return read(repository);
    };
    const host = withExecutionSlots({
      ...rawHost,
      seatTerminals: scoped(rawHost.seatTerminals),
      closeoutTerminals: scoped(rawHost.closeoutTerminals),
    }, slots);
    const attentionHost: AttentionHostPortsV1 = {
      ...attention,
      seatTerminals: host.seatTerminals,
      send: (terminal, text) => service.sendBoardNotice(id, terminal, text, { role: 'orchestrator' }),
    };
    const sources = createKeyedSources();
    const read = supervisorObservationCollector(scope, signal,
      () => collectBoardObservation({ repo_root: repoRoot, parent, host, env }, sources), observe);
    return {
      collect: read,
      subscribe_events: (labels, onItem) => hcEvents(labels, onItem, { env, signal }),
      host: attentionHost,
      env,
    };
  };
}
