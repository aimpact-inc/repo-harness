import type { BoardAttentionV1 } from '../../core/board/attention';
import { attentionFindingKey, type AttentionHostFailureV1 } from '../../core/board/attention-delivery';
import {
  planAttentionEngineTick,
  renderEngineMergeIntegrationStatus,
  type EngineMergeIntegrationInputV1,
  type EngineMergeV1,
} from '../../core/board/attention-engine';
import { AutopilotError } from '../../core/board/autopilot';
import type { BoardV1 } from '../../core/board/board';
import type { BoardReapResultV1 } from '../../core/board/reap';
import { BoardSourceError } from '../../core/board/source';
import type { PublicationMergeFailure } from '../publication/merge-executor';
import { isBlockedByIgnoredWorktreeReason, type BoardCloseoutV1 } from './closeout';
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
  /** Optional clock for deterministic retry cooldown evaluation. */
  readonly now?: () => Date;
}

/** Retry interval for clearable merge refusals (exits 3, 4, 6) and transient merge errors (#3901). */
export const ENGINE_MERGE_REFUSAL_RETRY_MS = 5 * 60_000;
/** Short follow-up wake delay when an already-due merge retry loses the single merge slot (#4039). */
export const ENGINE_DUE_MERGE_RETRY_WAKE_MS = 1_000;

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
  /** Earliest retry deadline (epoch ms) for any cooling-down merge candidate. */
  readonly next_wake_at_ms?: number;
}

export type AttentionEngineRunner = (
  board: BoardV1,
  attention: BoardAttentionV1,
  now?: Date,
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

/** Suppress only A9 findings of `pr` whose terminal addresses were closed by closeout (#4043). */
function suppressA9Terminals(
  attention: BoardAttentionV1,
  pr: number,
  closedAddresses: ReadonlySet<string>,
  suppressed: Set<string>,
): void {
  for (const finding of attention.findings) {
    if (finding.rule === 'A9'
      && finding.pull_requests.includes(pr)
      && finding.terminals.length > 0
      && finding.terminals.every(address => closedAddresses.has(address))) {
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
  /** Permanently settled PR+head keys (exit 0 merged or exit 5 merge_outcome_unknown); never auto-replayed. */
  const permanentMergeKeys = new Set<string>();
  /** Retryable PR+head merge refusals (exits 3, 4, 6, skipped, or transient errors) with cooldown deadlines. */
  const retryableMergeCooldowns = new Map<string, { readonly retry_at_ms: number; readonly last_signature: string | null }>();
  /** Incomplete closeouts retained across wakes (even after panes close and A9 disappears) until worktree removal is confirmed. */
  const pendingCloseouts = new Map<number, { readonly last_notice: string | null }>();
  /** Completed A9 closeouts keyed by PR -> closed terminal addresses so stale board reads suppress only closed seats (#4043). */
  const completedCloseoutTerminals = new Map<number, ReadonlySet<string>>();
  const reportedReapErrors = new Set<string>();

  const isActive = (): boolean => {
    try {
      return ports.isAutopilotActive();
    } catch (error) {
      if (error instanceof AutopilotError) return false;
      throw error;
    }
  };

  return async (board, attention, now) => {
    const plan = planAttentionEngineTick(board, attention);
    if (!plan.active || !isActive()) return EMPTY_RESULT;

    const nowMs = (now ?? ports.now?.() ?? new Date()).getTime();
    const openPrs = new Set(board.pull_requests.filter(pr => pr.state === 'open').map(pr => pr.number));
    const openPrHeadKeys = new Set(board.pull_requests.filter(pr => pr.state === 'open').map(pr => `${pr.number}:${pr.head_sha}`));
    pruneClosedPrKeys(relayedKeys, openPrs, 1);
    pruneClosedPrKeys(markedReadyKeys, openPrs, 0);
    pruneClosedPrKeys(reportedMarkReadyErrors, openPrs, 0);
    pruneClosedPrKeys(permanentMergeKeys, openPrs, 0);
    for (const key of retryableMergeCooldowns.keys()) {
      if (!openPrHeadKeys.has(key)) retryableMergeCooldowns.delete(key);
    }

    const acts: AttentionEngineActLogV1[] = [];
    const notices: AttentionEngineNoticeV1[] = [];
    const suppressed = new Set<string>();
    let nextWakeAtMs: number | undefined;
    const trackWake = (atMs: number): void => {
      if (atMs > nowMs) {
        nextWakeAtMs = nextWakeAtMs === undefined ? atMs : Math.min(nextWakeAtMs, atMs);
      }
    };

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

    // 3. Merge at most one eligible PR outside any refusal retry interval through `rh board merge` (`--all` is deferred).
    // Prefer unattempted eligible heads first, then the oldest due retry (tie-breaking by board order) so a persistent
    // refusal never starves other eligible PRs on deadline-only wakes (#4039).
    let mergedPr: number | null = null;
    if (plan.merges.length > 0 && isActive()) {
      let unattempted: EngineMergeV1 | null = null;
      let oldestDueRetry: { readonly candidate: EngineMergeV1; readonly retry_at_ms: number } | null = null;
      let dueRetryCount = 0;
      for (const candidate of plan.merges) {
        const key = `${candidate.pr}:${candidate.head_sha}`;
        if (permanentMergeKeys.has(key)) {
          suppressRuleForPr(attention, 'A11', candidate.pr, suppressed);
          continue;
        }
        const cooldown = retryableMergeCooldowns.get(key);
        if (cooldown === undefined) {
          if (unattempted === null) unattempted = candidate;
          continue;
        }
        if (nowMs < cooldown.retry_at_ms) {
          suppressRuleForPr(attention, 'A11', candidate.pr, suppressed);
          trackWake(cooldown.retry_at_ms);
          continue;
        }
        dueRetryCount += 1;
        if (oldestDueRetry === null || cooldown.retry_at_ms < oldestDueRetry.retry_at_ms) {
          oldestDueRetry = { candidate, retry_at_ms: cooldown.retry_at_ms };
        }
      }
      const selected = unattempted ?? oldestDueRetry?.candidate ?? null;
      const unselectedDueRetry = selected !== null && (unattempted !== null ? dueRetryCount > 0 : dueRetryCount > 1);
      if (selected !== null) {
        const target = selected;
        const key = `${target.pr}:${target.head_sha}`;
        const priorCooldown = retryableMergeCooldowns.get(key);
        try {
          const result = ports.mergePr(board, target.pr);
          const statusInput = integrationStatusInput(target.pr, target.url, result);
          if (result.target === null || statusInput === null) {
            const detail = result.decisions.find(decision => decision.pr === target.pr && !decision.eligible);
            const detailText = detail === undefined || detail.eligible ? 'not eligible' : `${detail.reason}: ${detail.detail}`;
            const retryAt = nowMs + ENGINE_MERGE_REFUSAL_RETRY_MS;
            retryableMergeCooldowns.set(key, { retry_at_ms: retryAt, last_signature: `skipped:${detailText}` });
            trackWake(retryAt);
            suppressRuleForPr(attention, 'A11', target.pr, suppressed);
            acts.push(Object.freeze({
              action: 'merge',
              pr: target.pr,
              outcome: 'skipped',
              exit_code: result.exit_code,
              merge_commit_sha: null,
              comment_url: null,
              detail: detailText,
            }));
          } else if (statusInput.exit_code === 0 || statusInput.exit_code === 5) {
            retryableMergeCooldowns.delete(key);
            permanentMergeKeys.add(key);
            let commentUrl: string | null = null;
            let commentError: string | null = null;
            try {
              commentUrl = ports.postIntegrationStatus(target.pr, board.repository, renderEngineMergeIntegrationStatus(statusInput));
            } catch (error) {
              if (!isHandledEngineError(error)) throw error;
              commentError = errorSummary(error);
            }
            const commentSuffix = commentUrl !== null ? ` ${commentUrl}` : commentError !== null ? ` (log post failed: ${commentError})` : '';
            suppressRuleForPr(attention, 'A11', target.pr, suppressed);
            if (statusInput.exit_code === 0) {
              mergedPr = target.pr;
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
            } else {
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
            }
          } else {
            // Exits 3, 4, and 6 did not merge: cool down so later eligible PRs advance, then retry after the interval.
            const signature = `${statusInput.exit_code}:${statusInput.error}:${statusInput.message}`;
            const repeated = priorCooldown?.last_signature === signature;
            const retryAt = nowMs + ENGINE_MERGE_REFUSAL_RETRY_MS;
            retryableMergeCooldowns.set(key, { retry_at_ms: retryAt, last_signature: signature });
            trackWake(retryAt);
            let commentUrl: string | null = null;
            let commentError: string | null = null;
            if (!repeated) {
              try {
                commentUrl = ports.postIntegrationStatus(target.pr, board.repository, renderEngineMergeIntegrationStatus(statusInput));
              } catch (error) {
                if (!isHandledEngineError(error)) throw error;
                commentError = errorSummary(error);
              }
            }
            const commentSuffix = commentUrl !== null ? ` ${commentUrl}` : commentError !== null ? ` (log post failed: ${commentError})` : '';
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
            if (!repeated) {
              notices.push(Object.freeze({
                priority: 'P1',
                text: `PR #${target.pr} merge refused (exit ${statusInput.exit_code} ${statusInput.error}): ${statusInput.message}${commentSuffix}`,
              }));
            }
          }
        } catch (error) {
          if (!isHandledEngineError(error)) throw error;
          const detail = errorSummary(error);
          const signature = `failed:${detail}`;
          const repeated = priorCooldown?.last_signature === signature;
          const retryAt = nowMs + ENGINE_MERGE_REFUSAL_RETRY_MS;
          retryableMergeCooldowns.set(key, { retry_at_ms: retryAt, last_signature: signature });
          trackWake(retryAt);
          acts.push(Object.freeze({
            action: 'merge',
            pr: target.pr,
            outcome: 'failed',
            exit_code: null,
            merge_commit_sha: null,
            comment_url: null,
            detail,
          }));
          if (!repeated) {
            notices.push(Object.freeze({ priority: 'P1', text: `PR #${target.pr} merge failed: ${detail}` }));
          }
        }
        // A due retry that lost the single merge slot schedules the prompt follow-up wake; trackWake keeps the earliest deadline (#4039).
        if (unselectedDueRetry) {
          trackWake(nowMs + ENGINE_DUE_MERGE_RETRY_WAKE_MS);
        }
      }
    }

    // 4. Post-merge closeout for the PR merged in this tick, open A9 PRs, and incomplete closeouts pending worktree removal.
    const a9ByPr = new Map(plan.closeout.map(entry => [entry.pr, entry.terminals] as const));
    for (const pr of completedCloseoutTerminals.keys()) {
      if (!a9ByPr.has(pr)) completedCloseoutTerminals.delete(pr);
    }
    if (mergedPr !== null) {
      completedCloseoutTerminals.delete(mergedPr);
      if (!pendingCloseouts.has(mergedPr)) pendingCloseouts.set(mergedPr, { last_notice: null });
    }
    for (const [pr, terminals] of a9ByPr) {
      const closedSet = completedCloseoutTerminals.get(pr);
      if (closedSet !== undefined) {
        suppressA9Terminals(attention, pr, closedSet, suppressed);
        if (terminals.every(address => closedSet.has(address))) {
          continue;
        }
        completedCloseoutTerminals.delete(pr);
      }
      if (!pendingCloseouts.has(pr)) pendingCloseouts.set(pr, { last_notice: null });
    }
    const closeoutPrs = [...pendingCloseouts.keys()].sort((left, right) => left - right);
    for (const pr of closeoutPrs) {
      if (!isActive()) break;
      const a9Terminals = a9ByPr.get(pr) ?? [];
      const prior = pendingCloseouts.get(pr);
      try {
        const result = await ports.closeoutPr(pr);
        const summary = formatCloseoutSummary(result);
        const closedAddresses = new Set(
          result.panes.filter(pane => pane.outcome === 'closed').map(pane => pane.address),
        );
        const allPanesClosed = result.panes.every(pane => pane.outcome === 'closed');
        const worktreeRemoved = result.worktree.outcome === 'removed';
        const coversAllA9 = a9Terminals.every(address => closedAddresses.has(address));
        if (a9Terminals.length > 0 && closedAddresses.size > 0) {
          suppressA9Terminals(attention, pr, closedAddresses, suppressed);
        }
        acts.push(Object.freeze({
          action: 'closeout',
          pr,
          outcome: summary.allClean ? 'closed' : 'kept',
          detail: summary.detail,
        }));
        const keptForIgnoredData = allPanesClosed
          && result.worktree.outcome === 'kept'
          && isBlockedByIgnoredWorktreeReason(result.worktree.reason);
        const noLinkedWorktree = allPanesClosed
          && coversAllA9
          && result.worktree.outcome === 'kept'
          && result.worktree.path === null
          && result.worktree.checkout_present === false;
        if ((worktreeRemoved || keptForIgnoredData || noLinkedWorktree) && allPanesClosed) {
          pendingCloseouts.delete(pr);
          if (closedAddresses.size > 0) completedCloseoutTerminals.set(pr, closedAddresses);
          if (prior?.last_notice !== summary.detail) {
            notices.push(Object.freeze({ priority: 'P3', text: `PR #${pr} closeout: ${summary.detail}` }));
          }
        } else {
          pendingCloseouts.set(pr, { last_notice: summary.detail });
          if (prior?.last_notice !== summary.detail) {
            notices.push(Object.freeze({ priority: 'P3', text: `PR #${pr} closeout: ${summary.detail}` }));
          }
        }
      } catch (error) {
        if (!isHandledEngineError(error)) throw error;
        const detail = errorSummary(error);
        acts.push(Object.freeze({ action: 'closeout', pr, outcome: 'failed', detail }));
        pendingCloseouts.set(pr, { last_notice: detail });
        if (prior?.last_notice !== detail) {
          notices.push(Object.freeze({ priority: 'P3', text: `PR #${pr} closeout kept: ${detail}` }));
        }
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
      ...(nextWakeAtMs === undefined ? {} : { next_wake_at_ms: nextWakeAtMs }),
    });
  };
}
