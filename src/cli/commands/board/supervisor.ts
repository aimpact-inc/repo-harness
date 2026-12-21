import { Worker } from 'node:worker_threads';
import { observedWorkerThread, type AttentionHostPortsV1 } from '../../../core/board/attention-inbox/attention-delivery';
import { buildMergeOutcomeUnknownNotifyEvent } from '../../../core/board/attention-inbox/owner-inbox';
import { isAutopilotEnabled } from '../../../core/board/autopilot';
import type { BoardHostPortsV1, BoardReapHostPortsV1, BoardV1 } from '../../../core/board/board-contract';
import { ADVISOR_SEAT } from '../../../core/board/seats-dispatch/advisor-seat';
import { runBoardMergeOffThread } from '../../../effects/board/acceptance-gate/merge';
import { agyReviewSource } from '../../../effects/board/agy-review-session';
import { createSupervisorAttentionEngine, type AttentionEnginePortsV1 } from '../../../effects/board/attention-inbox/attention-engine';
import {
  AttentionWatchError, attentionLogPath, attentionQuotaWatcher, attentionReviewCollector,
} from '../../../effects/board/attention-inbox/attention-watch';
import type { OwnerDigestNotify } from '../../../effects/board/attention-inbox/owner-inbox';
import { createOwnerQuestionDefaultRunner, gitHubOwnerQuestionDefaultPorts } from '../../../effects/board/attention-inbox/owner-question-defaults';
import { runBoardReap } from '../../../effects/board/attention-inbox/reap';
import { createKeyedSources } from '../../../effects/board/board-snapshot/keyed-sources';
import { recordLifecycleEvents } from '../../../effects/board/board-snapshot/lifecycle-index';
import { collectBoardObservationAsync } from '../../../effects/board/collect';
import { runGhTextAsync } from '../../../effects/board/collect-gh';
import { withExecutionSlots } from '../../../effects/board/execution-slots';
import type { SupervisorBoardOptions } from '../../../effects/board/mailbox-daemon';
import type { StartedMailboxService } from '../../../effects/board/mailbox-service';
import { readAutopilotStateIfGitRepo } from '../../../effects/board/seats-dispatch/autopilot-store';
import { createCapacityReadyNotices, type ReadyWorkInput, type ReadyWorkV1 } from '../../../effects/board/seats-dispatch/capacity-ready';
import type { SeatResetNotify } from '../../../effects/board/seats-dispatch/seat-reset';
import { supervisorObservationCollector } from '../../../effects/board/supervisor';
import { createSupervisorClock } from '../../../effects/board/supervisor-clock';
import { publishSeatReceiptAsync, readSeatReceipt } from '../../../effects/review/review-collect';
import { ReviewPublishError } from '../../../effects/review/review-publish';
import { hcEvents } from '../../../effects/terminal/herdr-core';
import { closeoutPullRequest } from './acceptance-gate';
import { liveAttentionQuotaPorts, reviewRunner } from './attention-inbox';
import { closeoutEvents } from './board-snapshot';

/**
 * The notice routes of one parent window. Orchestrator and worker notices go to the mailbox with the recipient that the
 * notice was planned for, and the service refuses a pane that another seat holds now. The advisor has no mailbox role,
 * so its scheduler notices keep the advisor send port, after a fresh seat read confirms the advisor at that address.
 */
export function supervisorNoticeRoutes(
  repositoryId: string,
  host: Pick<BoardHostPortsV1, 'seatTerminals' | 'advisorSend'>,
  service: Pick<StartedMailboxService, 'sendBoardNotice' | 'readWorkerThreads'>,
) {
  let observed: { readonly board: BoardV1; readonly workers: ReturnType<StartedMailboxService['readWorkerThreads']> } | null = null;
  const refuse = (reason: string, detail: string) => ({ status: 'failed', reason, detail }) as const;
  const sendToAdvisor = (terminal: string, text: string): ReturnType<AttentionHostPortsV1['send']> => {
    const read = host.seatTerminals(repositoryId);
    if (read.status === 'unavailable') return refuse(read.reason, `hc did not list the seat terminals: ${read.reason}`);
    if (!read.terminals.some(seat => seat.address === terminal && seat.state === 'live' && seat.labels.seat === ADVISOR_SEAT)) {
      return refuse('advisor_seat_absent', `terminal ${terminal} is not a live advisor seat of repository ${repositoryId}`);
    }
    const sent = host.advisorSend(terminal, text);
    return sent.status === 'sent' ? { status: 'sent' } : refuse(sent.reason, `hc did not confirm the send to ${terminal}: ${sent.reason}`);
  };
  return {
    send: (terminal, text, route) => route === 'advisor'
      ? sendToAdvisor(terminal, text)
      : service.sendBoardNotice(repositoryId, terminal, text, { role: 'orchestrator' }),
    /** Reads the worker threads before the board, as `observedWorkerThread` needs. */
    collect: async (read: () => Promise<BoardV1>): Promise<BoardV1> => {
      const workers = service.readWorkerThreads(repositoryId);
      const board = await read();
      observed = { board, workers };
      return board;
    },
    sendToWorker: (terminal, text) => {
      if (observed === null) return refuse('mail_recipient_unbound', 'no board read bound a worker thread');
      const { board, workers } = observed;
      if (workers.status === 'unavailable') return refuse(workers.reason, `the mailbox did not list the worker threads: ${workers.reason}`);
      const thread_id = observedWorkerThread(board, workers.threads, terminal);
      return thread_id === null
        ? refuse('mail_recipient_unbound', `terminal ${terminal} has no single worker thread that agrees with its seat labels`)
        : service.sendBoardNotice(repositoryId, terminal, text, { role: 'worker', thread_id });
    },
  } satisfies Pick<AttentionHostPortsV1, 'send'> & Pick<AttentionEnginePortsV1, 'sendToWorker'> & Record<'collect', unknown>;
}

/** The read waits on gh synchronously, so it runs in a thread with `env` as its whole process environment. */
function readReadyWorkOffThread(input: ReadyWorkInput, env: NodeJS.ProcessEnv): Promise<ReadyWorkV1> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./ready-work-thread.ts', import.meta.url), { workerData: input, env });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('the ready work thread ended without a result')));
  });
}

/** Every effect of a window uses this checkout, this slot reader and the local mailbox writer. */
export function supervisorComposition(
  rawHost: BoardReapHostPortsV1,
  attention: AttentionHostPortsV1,
  notify?: OwnerDigestNotify,
): SupervisorBoardOptions['compose'] {
  const compose: SupervisorBoardOptions['compose'] = (scope, service, env, signal, slots, observe, checkRestart) => {
    const { parent, repositoryId, repoRoot, deliver } = scope;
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
    const notices = supervisorNoticeRoutes(id, host, service);
    const attentionHost: AttentionHostPortsV1 = { ...attention, seatTerminals: host.seatTerminals, send: notices.send };
    const review = scope.review ? reviewRunner(scope, parent, host, { repo_root: repoRoot, env }) : undefined;
    const reviewCollect = review === undefined ? undefined : attentionReviewCollector(repositoryId, parent, host, {
      read: (seat, prNumber) => readSeatReceipt({ repoRoot, seat, prNumber, env }, agyReviewSource, repositoryId),
      publish: (_seat, prNumber, read) => publishSeatReceiptAsync({ repoRoot, prNumber, env }, read, host.closeTerminal, signal),
      errorCode: error => error instanceof ReviewPublishError ? error.code : null,
    });
    const enginePorts: AttentionEnginePortsV1 = {
      isAutopilotActive: () => {
        const state = readAutopilotStateIfGitRepo(repoRoot)?.state;
        return !signal.aborted && state !== undefined && isAutopilotEnabled(state);
      },
      sendToWorker: notices.sendToWorker,
      mergePr: (board, pr) => runBoardMergeOffThread({ repo_root: repoRoot, pr, board, repository_id: repositoryId }),
      postIntegrationStatus: (pr, repository, body) =>
        runGhTextAsync({ repo_root: repoRoot }, ['issue', 'comment', String(pr), '--repo', repository, '--body-file', '-'], body),
      closeoutPr: async pr => {
        const result = await closeoutPullRequest({ repo_root: repoRoot, pr, host, fail_closed_on_ignored: true });
        recordLifecycleEvents(() => repositoryId, closeoutEvents(result), env);
        return result;
      },
      reapSeats: () => runBoardReap({
        repo_root: repoRoot, repository_id: id, host, apply: true, caller_terminal: env.HC_TERMINAL_ID ?? null, env,
      }),
      ...(notify === undefined ? {} : {
        notifyUnknownMerge: async input => { await notify(env, buildMergeOutcomeUnknownNotifyEvent(input)); },
      }),
    };
    const sources = createKeyedSources();
    const read = supervisorObservationCollector(scope, signal,
      () => collectBoardObservationAsync({ repo_root: repoRoot, parent, host, env }, sources), observe);
    return {
      review,
      review_collect: reviewCollect,
      log_path: attentionLogPath(repositoryId, parent, env),
      run_owner_question_defaults: deliver ? createOwnerQuestionDefaultRunner(gitHubOwnerQuestionDefaultPorts(repoRoot)) : undefined,
      run_engine: deliver ? createSupervisorAttentionEngine(enginePorts, { env, repositoryId: id, parent }) : undefined,
      observe_quota: attentionQuotaWatcher(liveAttentionQuotaPorts(env)),
      collect: () => notices.collect(read),
      subscribe_events: (labels, onItem) => hcEvents(labels, item => {
        // A turn transition only prompts a check. The runner reads the bound terminal and verifies turn end.
        if (deliver && !signal.aborted && item.type === 'event' && (item.event === 'status' || item.event === 'turn')) {
          const current = service.readOrchestratorBinding(id);
          if (current.status === 'observed' && current.binding?.hc_address === item.terminal) checkRestart();
        }
        onItem(item);
      }, { env, signal }),
      host: attentionHost,
      notify,
      env,
    };
  };
  compose.createRestart = async input => {
    const { createSupervisorRestart } = await import('./orchestrator-restart');
    const resetNotify: SeatResetNotify | undefined = notify && (async (env, event) => (await notify(env, event)).status);
    return createSupervisorRestart({ ...input, notify: resetNotify });
  };
  compose.createCapacity = ({ env, service }) => createCapacityReadyNotices({
    host: withExecutionSlots(rawHost, service.readExecutionSlots),
    service,
    readReadyWork: input => readReadyWorkOffThread(input, env),
  });
  compose.createClock = ({ env }) => createSupervisorClock({ env, host: rawHost, notify });
  return compose;
}
