import type { BoardAttentionV1 } from '../../core/board/attention';
import { attentionFindingKey, type AttentionHostFailureV1 } from '../../core/board/attention-delivery';
import {
  planAttentionEngineTick,
  renderEngineMergeIntegrationStatus,
  type EngineMergeIntegrationInputV1,
} from '../../core/board/attention-engine';
import { AutopilotError } from '../../core/board/autopilot';
import type { BoardV1 } from '../../core/board/board';
import type { BoardReapResultV1 } from '../../core/board/reap';
import { BoardSourceError } from '../../core/board/source';
import type { PublicationMergeFailure } from '../publication/merge-executor';
import type { BoardCloseoutV1 } from './closeout';
import { BoardCollectError, GhOutputLimitError } from './collect';
import type { BoardMergeResultV1 } from './merge';

/**
 * Effects runner for deterministic auto-pilot acts inside the attention watcher (#3901).
 *
 * Re-checks local auto-pilot state before every mutating act so `rh autopilot stop`
 * stops execution immediately, deduplicates repeated relays/ready/merge/closeout
 * attempts across wakes, logs each act, and returns pointer notices for the
 * orchestrator seat.
 */
export interface AttentionEnginePortsV1 {
  /** Live check of local auto-pilot state (`<git-common-dir>/repo-harness/autopilot.json`). */
  readonly isAutopilotActive: () => boolean;
  /** Send a worker relay notice via `hc send`. */
  readonly sendToWorker: (terminal: string, text: string) => { readonly status: 'sent' } | AttentionHostFailureV1;
  /** Mark an eligible non-stacked draft PR ready (`gh pr ready`). */
  readonly markPrReady: (pr: number, repository: string) => void;
  /** Execute single-PR `rh board merge` through the same merge bar and executor. */
  readonly mergePr: (board: BoardV1, pr: number) => BoardMergeResultV1;
  /** Post `repo-harness integration status` on the PR and return its comment URL. */
  readonly postIntegrationStatus: (pr: number, repository: string, body: string) => string;
  /** Execute `rh board closeout --pr <pr>`. */
  readonly closeoutPr: (pr: number) => Promise<BoardCloseoutV1>;
  /** Execute `rh board reap --apply`. */
  readonly reapSeats: () => Promise<BoardReapResultV1>;
  /** Optional immediate human-channel push for `merge_outcome_unknown` (exit 5). */
  readonly notifyUnknownMerge?: (input: {
    readonly repository: string;
    readonly pr: number;
    readonly parent: number;
    readonly message: string;
  }) => Promise<void>;
}

export type AttentionEngineActLogV1 =
  | { readonly action: 'relay_fail' | 'relay_ci_red'; readonly pr: number; readonly terminal: string; readonly outcome: 'sent' | 'failed'; readonly detail: string | null }
  | { readonly action: 'mark_ready'; readonly pr: number; readonly outcome: 'ok' | 'failed'; readonly detail: string | null }
  | {
    readonly action: 'merge';
    readonly pr: number;
    readonly outcome: 'merged' | 'refused' | 'unknown' | 'skipped' | 'failed';
    readonly exit_code: 0 | 3 | 4 | 5 | 6 | null;
    readonly merge_commit_sha: string | null;
    readonly comment_url: string | null;
    readonly detail: string | null;
  }
  | { readonly action: 'closeout'; readonly pr: number; readonly outcome: 'closed' | 'kept' | 'failed'; readonly detail: string | null }
  | { readonly action: 'reap'; readonly outcome: 'closed' | 'failed'; readonly closed: readonly string[]; readonly detail: string | null };

export interface AttentionEngineNoticeV1 {
  readonly priority: 'P0' | 'P1' | 'P3';
  readonly text: string;
}

export interface AttentionEngineTickResultV1 {
  readonly acts: readonly AttentionEngineActLogV1[];
  readonly notices: readonly AttentionEngineNoticeV1[];
  readonly suppressed_finding_keys: ReadonlySet<string>;
}

export type AttentionEngineRunner = (
  board: BoardV1,
  attention: BoardAttentionV1,
) => Promise<AttentionEngineTickResultV1>;

const EMPTY_RESULT: AttentionEngineTickResultV1 = Object.freeze({
  acts: Object.freeze([]),
  notices: Object.freeze([]),
  suppressed_finding_keys: new Set<string>(),
});

function isHandledEngineError(error: unknown): error is BoardCollectError | BoardSourceError | AutopilotError {
  if (error instanceof GhOutputLimitError) return false;
  return error instanceof BoardCollectError || error instanceof BoardSourceError || error instanceof AutopilotError;
}

function errorSummary(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[\r\n]+/gu, ' ').trim().slice(0, 300);
}

function suppressRuleForPr(
  attention: BoardAttentionV1,
  rule: 'A9' | 'A11',
  pr: number,
  suppressed: Set<string>,
): void {
  for (const finding of attention.findings) {
    if (finding.rule === rule && finding.pull_requests.includes(pr)) {
      suppressed.add(attentionFindingKey(finding));
    }
  }
}

function pruneClosedPrKeys(keys: Set<string>, openPrs: ReadonlySet<number>, prIndex: number): void {
  for (const key of keys) {
    const rawPr = key.split(':')[prIndex];
    if (rawPr !== undefined && !openPrs.has(Number(rawPr))) keys.delete(key);
  }
}

function formatCloseoutSummary(result: BoardCloseoutV1): { readonly allClean: boolean; readonly detail: string } {
  const closedPanes = result.panes.filter(pane => pane.outcome === 'closed').length;
  const keptPanes = result.panes.filter(pane => pane.outcome === 'kept');
  const parts = [`${closedPanes} pane(s) closed`, `worktree ${result.worktree.outcome}`];
  if (keptPanes.length > 0) {
    parts.push(`kept: ${keptPanes.map(pane => `${pane.address}(${pane.reason ?? 'kept'})`).join(', ')}`);
  }
  if (result.worktree.outcome !== 'removed' && result.worktree.reason !== null) {
    parts.push(result.worktree.reason);
  }
  if (result.codegraph_stop_failures.length > 0) {
    parts.push(`codegraph: ${result.codegraph_stop_failures.join('; ')}`);
  }
  const allClean = keptPanes.length === 0 && result.worktree.outcome === 'removed' && result.codegraph_stop_failures.length === 0;
  return { allClean, detail: parts.join(', ') };
}

function integrationStatusInput(
  pr: number,
  url: string,
  result: BoardMergeResultV1,
): EngineMergeIntegrationInputV1 | null {
  if (result.merge === null) return null;
  if (result.exit_code === 0 && 'merge_commit_sha' in result.merge) {
    return {
      exit_code: 0,
      pr,
      url,
      merge_commit_sha: result.merge.merge_commit_sha,
      parent_sha: result.merge.parent_sha,
      revert: result.merge.revert,
    };
  }
  if (result.exit_code !== 0 && 'error' in result.merge) {
    const failure = result.merge as PublicationMergeFailure;
    return {
      exit_code: result.exit_code,
      pr,
      url,
      error: failure.error,
      ...(failure.blockers === undefined ? {} : { blockers: failure.blockers }),
      message: failure.message,
    };
  }
  return null;
}

/** Stateful runner retained across watcher windows so relays, mark-ready, merges and closeouts never repeat on unchanged state. */
export function createAttentionEngineRunner(ports: AttentionEnginePortsV1): AttentionEngineRunner {
  const relayedKeys = new Set<string>();
  const markedReadyKeys = new Set<string>();
  const reportedMarkReadyErrors = new Set<string>();
  const attemptedMergeKeys = new Set<string>();
  const attemptedCloseoutKeys = new Set<string>();
  const reportedReapErrors = new Set<string>();

  const isActive = (): boolean => {
    try {
      return ports.isAutopilotActive();
    } catch (error) {
      if (error instanceof AutopilotError) return false;
      throw error;
    }
  };

  return async (board, attention) => {
    const plan = planAttentionEngineTick(board, attention);
    if (!plan.active || !isActive()) return EMPTY_RESULT;

    const openPrs = new Set(board.pull_requests.filter(pr => pr.state === 'open').map(pr => pr.number));
    pruneClosedPrKeys(relayedKeys, openPrs, 1);
    pruneClosedPrKeys(markedReadyKeys, openPrs, 0);
    pruneClosedPrKeys(reportedMarkReadyErrors, openPrs, 0);
    pruneClosedPrKeys(attemptedMergeKeys, openPrs, 0);

    const acts: AttentionEngineActLogV1[] = [];
    const notices: AttentionEngineNoticeV1[] = [];
    const suppressed = new Set<string>();

    // 1. Relay unresolved FAIL records and red Required / CI to ready worker terminals.
    for (const relay of plan.relays) {
      const key = `${relay.kind}:${relay.pr}:${relay.head_sha}:${relay.event_key}:${relay.terminal}`;
      if (relayedKeys.has(key)) continue;
      if (!isActive()) break;
      const action = relay.kind === 'fail_record' ? 'relay_fail' : 'relay_ci_red';
      const sent = ports.sendToWorker(relay.terminal, relay.message);
      if (sent.status === 'sent') {
        relayedKeys.add(key);
        acts.push(Object.freeze({ action, pr: relay.pr, terminal: relay.terminal, outcome: 'sent', detail: relay.event_key }));
        notices.push(Object.freeze({
          priority: 'P3',
          text: `PR #${relay.pr} ${relay.kind === 'fail_record' ? 'FAIL' : 'CI red'} relayed to ${relay.terminal}`,
        }));
      } else {
        acts.push(Object.freeze({ action, pr: relay.pr, terminal: relay.terminal, outcome: 'failed', detail: sent.detail }));
      }
    }

    // 2. Promote eligible non-stacked draft PRs to ready for review (`gh pr ready`).
    for (const entry of plan.mark_ready) {
      const key = `${entry.pr}:${entry.head_sha}`;
      if (markedReadyKeys.has(key)) continue;
      if (!isActive()) break;
      try {
        ports.markPrReady(entry.pr, board.repository);
        markedReadyKeys.add(key);
        acts.push(Object.freeze({ action: 'mark_ready', pr: entry.pr, outcome: 'ok', detail: entry.reason }));
        notices.push(Object.freeze({ priority: 'P3', text: `PR #${entry.pr} marked ready (${entry.reason})` }));
      } catch (error) {
        if (!isHandledEngineError(error)) throw error;
        const detail = errorSummary(error);
        acts.push(Object.freeze({ action: 'mark_ready', pr: entry.pr, outcome: 'failed', detail }));
        const errKey = `${entry.pr}:${entry.head_sha}:${detail}`;
        if (!reportedMarkReadyErrors.has(errKey)) {
          reportedMarkReadyErrors.add(errKey);
          notices.push(Object.freeze({ priority: 'P1', text: `PR #${entry.pr} mark ready failed: ${detail}` }));
        }
      }
    }

    // 3. Merge at most one eligible PR through `rh board merge` (`--all` is deferred).
    let mergedPr: number | null = null;
    if (plan.merge !== null && isActive()) {
      const target = plan.merge;
      const key = `${target.pr}:${target.head_sha}`;
      if (attemptedMergeKeys.has(key)) {
        suppressRuleForPr(attention, 'A11', target.pr, suppressed);
      } else {
        try {
          const result = ports.mergePr(board, target.pr);
          const statusInput = integrationStatusInput(target.pr, target.url, result);
          if (result.target === null || statusInput === null) {
            const detail = result.decisions.find(decision => decision.pr === target.pr && !decision.eligible);
            acts.push(Object.freeze({
              action: 'merge',
              pr: target.pr,
              outcome: 'skipped',
              exit_code: result.exit_code,
              merge_commit_sha: null,
              comment_url: null,
              detail: detail === undefined || detail.eligible ? 'not eligible' : `${detail.reason}: ${detail.detail}`,
            }));
          } else {
            attemptedMergeKeys.add(key);
            let commentUrl: string | null = null;
            let commentError: string | null = null;
            try {
              commentUrl = ports.postIntegrationStatus(target.pr, board.repository, renderEngineMergeIntegrationStatus(statusInput));
            } catch (error) {
              if (!isHandledEngineError(error)) throw error;
              commentError = errorSummary(error);
            }
            const commentSuffix = commentUrl !== null ? ` ${commentUrl}` : commentError !== null ? ` (log post failed: ${commentError})` : '';
            if (statusInput.exit_code === 0) {
              mergedPr = target.pr;
              suppressRuleForPr(attention, 'A11', target.pr, suppressed);
              acts.push(Object.freeze({
                action: 'merge',
                pr: target.pr,
                outcome: 'merged',
                exit_code: 0,
                merge_commit_sha: statusInput.merge_commit_sha,
                comment_url: commentUrl,
                detail: commentError,
              }));
              notices.push(Object.freeze({
                priority: 'P3',
                text: `PR #${target.pr} merged (${statusInput.merge_commit_sha.slice(0, 9)})${commentSuffix}`,
              }));
            } else if (statusInput.exit_code === 5) {
              suppressRuleForPr(attention, 'A11', target.pr, suppressed);
              if (ports.notifyUnknownMerge !== undefined) {
                try {
                  await ports.notifyUnknownMerge({
                    repository: result.repository ?? board.repository,
                    pr: target.pr,
                    parent: board.parent.number,
                    message: statusInput.message,
                  });
                } catch {
                  // Immediate human notify is best-effort and never aborts the watcher loop.
                }
              }
              acts.push(Object.freeze({
                action: 'merge',
                pr: target.pr,
                outcome: 'unknown',
                exit_code: 5,
                merge_commit_sha: null,
                comment_url: commentUrl,
                detail: statusInput.message,
              }));
              notices.push(Object.freeze({
                priority: 'P0',
                text: `PR #${target.pr} merge_outcome_unknown (exit 5): ${statusInput.message}${commentSuffix}`,
              }));
            } else {
              suppressRuleForPr(attention, 'A11', target.pr, suppressed);
              acts.push(Object.freeze({
                action: 'merge',
                pr: target.pr,
                outcome: 'refused',
                exit_code: statusInput.exit_code,
                merge_commit_sha: null,
                comment_url: commentUrl,
                detail: `${statusInput.error}: ${statusInput.message}`,
              }));
              notices.push(Object.freeze({
                priority: 'P1',
                text: `PR #${target.pr} merge refused (exit ${statusInput.exit_code} ${statusInput.error}): ${statusInput.message}${commentSuffix}`,
              }));
            }
          }
        } catch (error) {
          if (!isHandledEngineError(error)) throw error;
          const detail = errorSummary(error);
          acts.push(Object.freeze({
            action: 'merge',
            pr: target.pr,
            outcome: 'failed',
            exit_code: null,
            merge_commit_sha: null,
            comment_url: null,
            detail,
          }));
          notices.push(Object.freeze({ priority: 'P1', text: `PR #${target.pr} merge failed: ${detail}` }));
        }
      }
    }

    // 4. Post-merge closeout for the PR merged in this tick and any open A9 merged PRs.
    const closeoutTargets: readonly { readonly pr: number; readonly terminals: readonly string[]; readonly key: string }[] = [
      ...(mergedPr === null ? [] : [{ pr: mergedPr, terminals: [], key: `${mergedPr}:merged` }]),
      ...plan.closeout
        .filter(entry => entry.pr !== mergedPr)
        .map(entry => ({ pr: entry.pr, terminals: entry.terminals, key: `${entry.pr}:${entry.terminals.join(',')}` })),
    ];
    for (const target of closeoutTargets) {
      if (attemptedCloseoutKeys.has(target.key)) continue;
      if (!isActive()) break;
      attemptedCloseoutKeys.add(target.key);
      try {
        const result = await ports.closeoutPr(target.pr);
        const summary = formatCloseoutSummary(result);
        const keptTerminals = result.panes
          .filter(pane => pane.outcome === 'kept')
          .map(pane => pane.address)
          .sort();
        if (keptTerminals.length > 0) {
          attemptedCloseoutKeys.add(`${target.pr}:${keptTerminals.join(',')}`);
        }
        if (target.terminals.length > 0 && result.panes.length > 0 && result.panes.every(pane => pane.outcome === 'closed')) {
          suppressRuleForPr(attention, 'A9', target.pr, suppressed);
        }
        acts.push(Object.freeze({
          action: 'closeout',
          pr: target.pr,
          outcome: summary.allClean ? 'closed' : 'kept',
          detail: summary.detail,
        }));
        notices.push(Object.freeze({ priority: 'P3', text: `PR #${target.pr} closeout: ${summary.detail}` }));
      } catch (error) {
        if (!isHandledEngineError(error)) throw error;
        const detail = errorSummary(error);
        acts.push(Object.freeze({ action: 'closeout', pr: target.pr, outcome: 'failed', detail }));
        notices.push(Object.freeze({ priority: 'P3', text: `PR #${target.pr} closeout kept: ${detail}` }));
      }
    }

    // 5. Reap finished worker and review seats whose managed worktree is gone.
    if (plan.run_reap && isActive()) {
      try {
        const result = await ports.reapSeats();
        const closed = result.seats.filter(seat => seat.outcome === 'closed');
        if (closed.length > 0) {
          acts.push(Object.freeze({
            action: 'reap',
            outcome: 'closed',
            closed: Object.freeze(closed.map(seat => seat.address)),
            detail: null,
          }));
          notices.push(Object.freeze({
            priority: 'P3',
            text: `reaped ${closed.map(seat => `${seat.address} (${seat.seat ?? 'seat'})`).join(', ')}`,
          }));
        }
        if (result.close_failures.length > 0) {
          const detail = result.close_failures.map(failure => `${failure.address}: ${failure.reason}`).join(', ');
          if (!reportedReapErrors.has(detail)) {
            reportedReapErrors.add(detail);
            acts.push(Object.freeze({ action: 'reap', outcome: 'failed', closed: Object.freeze([]), detail }));
            notices.push(Object.freeze({ priority: 'P3', text: `reap failed: ${detail}` }));
          }
        } else {
          reportedReapErrors.clear();
        }
      } catch (error) {
        if (!isHandledEngineError(error)) throw error;
        const detail = errorSummary(error);
        if (!reportedReapErrors.has(detail)) {
          reportedReapErrors.add(detail);
          acts.push(Object.freeze({ action: 'reap', outcome: 'failed', closed: Object.freeze([]), detail }));
          notices.push(Object.freeze({ priority: 'P3', text: `reap failed: ${detail}` }));
        }
      }
    }

    return Object.freeze({
      acts: Object.freeze(acts),
      notices: Object.freeze(notices),
      suppressed_finding_keys: suppressed,
    });
  };
}
