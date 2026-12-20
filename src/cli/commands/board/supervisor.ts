import type { AttentionHostPortsV1 } from '../../../core/board/attention-inbox/attention-delivery';
import { buildMergeOutcomeUnknownNotifyEvent } from '../../../core/board/attention-inbox/owner-inbox';
import { isAutopilotEnabled } from '../../../core/board/autopilot';
import type { BoardReapHostPortsV1 } from '../../../core/board/board-contract';
import { runBoardMerge } from '../../../effects/board/acceptance-gate/merge';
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
import { collectBoardThroughAsync } from '../../../effects/board/collect';
import { runGhText } from '../../../effects/board/collect-gh';
import { withExecutionSlots } from '../../../effects/board/execution-slots';
import type { SupervisorBoardOptions } from '../../../effects/board/mailbox-daemon';
import { readAutopilotStateIfGitRepo } from '../../../effects/board/seats-dispatch/autopilot-store';
import { publishSeatReceipt, readSeatReceipt } from '../../../effects/review/review-collect';
import { ReviewPublishError } from '../../../effects/review/review-publish';
import { hcEvents } from '../../../effects/terminal/herdr-core';
import { closeoutPullRequest } from './acceptance-gate';
import { liveAttentionQuotaPorts, reviewRunner } from './attention-inbox';
import { closeoutEvents } from './board-snapshot';

/** Every effect of a window uses this checkout, this slot reader and the local mailbox writer. */
export function supervisorComposition(
  rawHost: BoardReapHostPortsV1,
  attention: AttentionHostPortsV1,
  notify?: OwnerDigestNotify,
): SupervisorBoardOptions['compose'] {
  return (scope, service, env, signal, slots) => {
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
    const attentionHost: AttentionHostPortsV1 = {
      ...attention,
      seatTerminals: host.seatTerminals,
      send: (terminal, text) => service.sendBoardNotice(id, terminal, text),
    };
    const review = scope.review ? reviewRunner(scope, parent, host, { repo_root: repoRoot, env }) : undefined;
    const reviewCollect = review === undefined ? undefined : attentionReviewCollector(repositoryId, parent, host, {
      read: (seat, prNumber) => readSeatReceipt({ repoRoot, seat, prNumber, env }, agyReviewSource, repositoryId),
      publish: (seat, prNumber, read) => publishSeatReceipt({ repoRoot, seat, prNumber, env }, read, host.closeTerminal),
      errorCode: error => error instanceof ReviewPublishError ? error.code : null,
    });
    const enginePorts: AttentionEnginePortsV1 = {
      isAutopilotActive: () => {
        const state = readAutopilotStateIfGitRepo(repoRoot)?.state;
        return !signal.aborted && state !== undefined && isAutopilotEnabled(state);
      },
      sendToWorker: attentionHost.send,
      mergePr: (board, pr) => runBoardMerge({
        repo_root: repoRoot, parent, host, pr, dry_run: false, board, repository_id: repositoryId, env,
      }),
      postIntegrationStatus: (pr, repository, body) =>
        runGhText({ repo_root: repoRoot }, ['issue', 'comment', String(pr), '--repo', repository, '--body-file', '-'], body),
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
    return {
      review,
      review_collect: reviewCollect,
      log_path: attentionLogPath(repositoryId, parent, env),
      run_owner_question_defaults: deliver ? createOwnerQuestionDefaultRunner(gitHubOwnerQuestionDefaultPorts(repoRoot)) : undefined,
      run_engine: deliver ? createSupervisorAttentionEngine(enginePorts, { env, repositoryId: id, parent }) : undefined,
      observe_quota: attentionQuotaWatcher(liveAttentionQuotaPorts(env)),
      collect: () => collectBoardThroughAsync({ repo_root: repoRoot, parent, host, env }, sources),
      subscribe_events: (labels, onItem) => hcEvents(labels, onItem, { env }),
      host: attentionHost,
      notify,
      env,
    };
  };
}
