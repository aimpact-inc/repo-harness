import type { BoardAttentionV1 } from '../../../core/board/attention';
import { attentionFindingKey, type AttentionHostFailureV1 } from '../../../core/board/attention-inbox/attention-delivery';
import {
  planAttentionEngineTick,
  renderEngineMergeIntegrationStatus,
  type EngineMergeIntegrationInputV1,
  type EngineMergeV1,
} from '../../../core/board/attention-inbox/attention-engine';
import { AutopilotError } from '../../../core/board/autopilot';
import type { BoardV1 } from '../../../core/board/board-contract';
import type { BoardReapResultV1 } from '../../../core/board/attention-inbox/reap';
import { BoardSourceError } from '../../../core/board/source';
import type { PublicationMergeFailure } from '../../publication/merge-executor';
import { isBlockedByIgnoredWorktreeReason, type BoardCloseoutV1 } from '../closeout';
import { BoardCollectError, GhOutputLimitError } from '../collect-gh';
import type { BoardMergeResultV1 } from '../acceptance-gate/merge';
import {
  durableAttentionEngineState,
  memoryAttentionEngineState,
  type AttentionEngineScope,
  type AttentionEngineStateStore,
} from './attention-engine-state';

/**
 * Effects runner for deterministic auto-pilot acts inside the attention watcher (#3901).
 *
 * Re-checks local auto-pilot state before every mutating act so `rh autopilot stop`
 * stops execution immediately, deduplicates repeated relays/merge/closeout
 * attempts across wakes (and across restarts with a durable state store), logs
 * each act, and returns pointer notices for the orchestrator seat.
 */
export interface AttentionEnginePortsV1 {
  /** Live check of local auto-pilot state (`<git-common-dir>/repo-harness/autopilot.json`). */
  readonly isAutopilotActive: () => boolean;
  /** Submit a relay notice for the worker seat of `terminal`; `sent` means the transport accepted it. */
  readonly sendToWorker: (terminal: string, text: string) => { readonly status: 'sent' } | AttentionHostFailureV1;
  /** Execute single-PR `rh board merge` through the same merge bar and executor. */
  readonly mergePr: (board: BoardV1, pr: number) => BoardMergeResultV1 | Promise<BoardMergeResultV1>;
  /** Post `repo-harness integration status` on the PR and return its comment URL. */
  readonly postIntegrationStatus: (pr: number, repository: string, body: string) => string | Promise<string>;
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
  const allClean = keptPanes.length === 0 && result.worktree.outcome === 'removed';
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

/** Post the merge result on the PR. A failed post is reported and does not undo the act. */
async function postStatus(ports: AttentionEnginePortsV1, repository: string, input: EngineMergeIntegrationInputV1): Promise<{
  readonly commentUrl: string | null;
  readonly commentError: string | null;
  readonly commentSuffix: string;
}> {
  try {
    const commentUrl = await ports.postIntegrationStatus(input.pr, repository, renderEngineMergeIntegrationStatus(input));
    return { commentUrl, commentError: null, commentSuffix: ` ${commentUrl}` };
  } catch (error) {
    if (!isHandledEngineError(error)) throw error;
    const commentError = errorSummary(error);
    return { commentUrl: null, commentError, commentSuffix: ` (log post failed: ${commentError})` };
  }
}

/**
 * The engine of one parent in the Supervisor. Its no-retry records, retry deadlines and open closeouts survive a
 * restart. Create one runner per repository and parent; a tick rejects when the stored state is invalid.
 */
export function createSupervisorAttentionEngine(ports: AttentionEnginePortsV1, scope: AttentionEngineScope): AttentionEngineRunner {
  return createAttentionEngineRunner(ports, durableAttentionEngineState(scope));
}

/** Stateful runner retained across watcher windows so relays, merges and closeouts never repeat on unchanged state. */
export function createAttentionEngineRunner(
  ports: AttentionEnginePortsV1,
  store: AttentionEngineStateStore = memoryAttentionEngineState(),
): AttentionEngineRunner {
  /**
   * Completed A9 closeouts keyed by PR -> closed terminal addresses so stale board reads suppress only closed seats (#4043).
   * Not stored: the terminal host can give an address to a new seat after a restart, and a closeout is safe to repeat.
   */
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
    const state = store.load();
    const { relayed: relayedKeys, merges: mergeAttempts, merge_cooldowns: retryableMergeCooldowns, pending_closeouts: pendingCloseouts } = state;
    for (const key of relayedKeys) {
      if (!openPrs.has(Number(key.split(':')[1]))) relayedKeys.delete(key);
    }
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

    /** Report an unproven merge, then block its head for good. The GitHub comment comes first: a stop between the two repeats the report, not the merge. */
    const settleUnknownMerge = async (target: { readonly pr: number; readonly url: string }, key: string, repository: string, message: string): Promise<void> => {
      const { commentUrl, commentSuffix } = await postStatus(ports, board.repository, { exit_code: 5, pr: target.pr, url: target.url, error: 'merge_outcome_unknown', message });
      mergeAttempts.set(key, 'outcome_unknown');
      store.save(state);
      if (ports.notifyUnknownMerge !== undefined) {
        try {
          await ports.notifyUnknownMerge({ repository, pr: target.pr, parent: board.parent.number, message });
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
        detail: message,
      }));
      notices.push(Object.freeze({
        priority: 'P0',
        text: `PR #${target.pr} merge_outcome_unknown (exit 5): ${message}${commentSuffix}`,
      }));
    };

    // Settle merges of an earlier process from this board read. A PR that the board does not show proves nothing, so its record stays.
    for (const [key, status] of mergeAttempts) {
      const pr = board.pull_requests.find(entry => entry.number === Number(key.split(':')[0]));
      if (pr === undefined) continue;
      const sameHead = key === `${pr.number}:${pr.head_sha}`;
      if (status === 'running' && sameHead && pr.state === 'open') {
        await settleUnknownMerge({ pr: pr.number, url: pr.url }, key, board.repository, 'the process stopped before it recorded the merge result');
      } else if (pr.state !== 'open') {
        if (status === 'running' && sameHead && pr.state === 'merged') {
          pendingCloseouts.set(pr.number, { last_notice: null });
          acts.push(Object.freeze({
            action: 'merge',
            pr: pr.number,
            outcome: 'merged',
            exit_code: null,
            merge_commit_sha: null,
            comment_url: null,
            detail: 'the board shows the merge of an earlier process',
          }));
          notices.push(Object.freeze({ priority: 'P3', text: `PR #${pr.number} merged before a restart` }));
        }
        mergeAttempts.delete(key);
      }
    }
    store.save(state);

    // Relay unresolved FAIL records and red Required / CI to ready worker terminals.
    for (const relay of plan.relays) {
      const key = `${relay.kind}:${relay.pr}:${relay.head_sha}:${relay.event_key}:${relay.terminal}`;
      if (relayedKeys.has(key)) continue;
      if (!isActive()) break;
      const action = relay.kind === 'fail_record' ? 'relay_fail' : 'relay_ci_red';
      const sent = ports.sendToWorker(relay.terminal, relay.message);
      if (sent.status === 'sent') {
        relayedKeys.add(key);
        store.save(state);
        acts.push(Object.freeze({ action, pr: relay.pr, terminal: relay.terminal, outcome: 'sent', detail: relay.event_key }));
        notices.push(Object.freeze({
          priority: 'P3',
          text: `PR #${relay.pr} ${relay.kind === 'fail_record' ? 'FAIL' : 'CI red'} relayed to ${relay.terminal}`,
        }));
      } else {
        acts.push(Object.freeze({ action, pr: relay.pr, terminal: relay.terminal, outcome: 'failed', detail: sent.detail }));
      }
    }

    // Merge at most one eligible PR outside any refusal retry interval through `rh board merge` (`--all` is deferred).
    // Prefer unattempted eligible heads first, then the oldest due retry (tie-breaking by board order) so a persistent
    // refusal never starves other eligible PRs on deadline-only wakes (#4039).
    if (plan.merges.length > 0 && isActive()) {
      let unattempted: EngineMergeV1 | null = null;
      let oldestDueRetry: { readonly candidate: EngineMergeV1; readonly retry_at_ms: number } | null = null;
      let dueRetryCount = 0;
      for (const candidate of plan.merges) {
        const key = `${candidate.pr}:${candidate.head_sha}`;
        if (mergeAttempts.has(key)) {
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
        /** No merge happened: release the attempt and retry after the interval. */
        const coolDown = (signature: string): void => {
          const retryAt = nowMs + ENGINE_MERGE_REFUSAL_RETRY_MS;
          mergeAttempts.delete(key);
          retryableMergeCooldowns.set(key, { retry_at_ms: retryAt, last_signature: signature });
          store.save(state);
          trackWake(retryAt);
        };
        // Stored before the request: an error that escapes below leaves the record, so the next tick reports it and never repeats the request.
        mergeAttempts.set(key, 'running');
        store.save(state);
        try {
          const result = await ports.mergePr(board, target.pr);
          const statusInput = integrationStatusInput(target.pr, target.url, result);
          if (result.target === null || statusInput === null) {
            const detail = result.decisions.find(decision => decision.pr === target.pr && !decision.eligible);
            const detailText = detail === undefined || detail.eligible ? 'not eligible' : `${detail.reason}: ${detail.detail}`;
            coolDown(`skipped:${detailText}`);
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
          } else if (statusInput.exit_code === 5) {
            retryableMergeCooldowns.delete(key);
            suppressRuleForPr(attention, 'A11', target.pr, suppressed);
            await settleUnknownMerge(target, key, result.repository ?? board.repository, statusInput.message);
          } else if (statusInput.exit_code === 0) {
            // One write settles the merge and opens its closeout, so a restart cannot lose the follow-up.
            retryableMergeCooldowns.delete(key);
            mergeAttempts.set(key, 'completed');
            completedCloseoutTerminals.delete(target.pr);
            if (!pendingCloseouts.has(target.pr)) pendingCloseouts.set(target.pr, { last_notice: null });
            store.save(state);
            const { commentUrl, commentError, commentSuffix } = await postStatus(ports, board.repository, statusInput);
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
          } else {
            // Exits 3, 4, and 6 did not merge: cool down so later eligible PRs advance, then retry after the interval.
            const signature = `${statusInput.exit_code}:${statusInput.error}:${statusInput.message}`;
            const repeated = priorCooldown?.last_signature === signature;
            coolDown(signature);
            const { commentUrl, commentSuffix } = repeated
              ? { commentUrl: null, commentSuffix: '' }
              : await postStatus(ports, board.repository, statusInput);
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
          coolDown(signature);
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

    // Post-merge closeout for the PR merged in this tick, open A9 PRs, and incomplete closeouts pending worktree removal.
    const a9ByPr = new Map(plan.closeout.map(entry => [entry.pr, entry.terminals] as const));
    for (const pr of completedCloseoutTerminals.keys()) {
      if (!a9ByPr.has(pr)) completedCloseoutTerminals.delete(pr);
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
    store.save(state);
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
      store.save(state);
    }

    // Reap finished worker and review seats whose managed worktree is gone.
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
