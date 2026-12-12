import type { BoardAttentionV1 } from '../attention';
import { isParentLink, type BoardPullRequestV1, type BoardV1 } from '../board-contract';
import { isBusyWorkerStatus, liveSeats, seatItem, seatPullRequest } from '../seats-dispatch/desk';
import { boardMergeDecisions, planRefusal } from '../acceptance-gate/merge';
import { commentHoldRefusal } from '../acceptance-gate/merge-order';
import { isLowTierSkipAllowed } from '../acceptance-gate/review-rules';
import { isWorkerSeat, type SeatId } from '../seats-settings';

/**
 * Pure engine tick planner for the resident attention watcher (#3901).
 *
 * When local auto-pilot is on, the watcher tick plans deterministic acts from
 * the same `BoardV1` snapshot and `BoardAttentionV1` findings:
 * - relay an unresolved FAIL record or red `Required / CI` to the PR's ready worker terminal;
 * - mark an eligible non-stacked draft PR ready (`gh pr ready`);
 * - merge at most one eligible PR from `boardMergeDecisions` (`rh board merge --all` is deferred);
 * - close out open seats of merged PRs (A9);
 * - reap finished worker/review seats whose managed worktree is gone.
 *
 * Dispatch stays with the orchestrator. Production releases/deployments and
 * parked or held items are never engine acts.
 */
export interface EngineWorkerRelayV1 {
  readonly kind: 'fail_record' | 'ci_red';
  readonly pr: number;
  readonly head_sha: string;
  /** Deduplication token: the FAIL record comment URL, or the failed check `completed_at`. */
  readonly event_key: string;
  readonly terminal: string;
  readonly message: string;
}

export interface EngineMarkReadyV1 {
  readonly pr: number;
  readonly head_sha: string;
  readonly reason: 'round1_pass' | 'round1_fix';
}

export interface EngineMergeV1 {
  readonly pr: number;
  readonly url: string;
  readonly head_sha: string;
  readonly base_sha: string;
}

export interface EngineCloseoutV1 {
  readonly pr: number;
  readonly terminals: readonly string[];
}

export interface EngineTickPlanV1 {
  readonly active: boolean;
  readonly relays: readonly EngineWorkerRelayV1[];
  readonly mark_ready: readonly EngineMarkReadyV1[];
  readonly merges: readonly EngineMergeV1[];
  readonly closeout: readonly EngineCloseoutV1[];
  readonly run_reap: boolean;
}

const INACTIVE_PLAN: EngineTickPlanV1 = Object.freeze({
  active: false,
  relays: Object.freeze([]),
  mark_ready: Object.freeze([]),
  merges: Object.freeze([]),
  closeout: Object.freeze([]),
  run_reap: false,
});

/** Readiness blockers that stop an automatic `gh pr ready` promotion. */
const BLOCKING_READY_CODES: ReadonlySet<string> = new Set([
  'unresolved_threads',
  'changes_requested',
  'not_mergeable',
  'stack_member',
  'stack_depth_exceeded',
  'stack_cycle',
  'stack_base_pr_missing',
  'stack_base_pr_not_open',
  'stack_foreign_pr',
  'pr_not_open',
  'already_integrated',
  'provider_unavailable',
  'provider_data_incomplete',
  'changed_during_read',
  'head_moved',
]);

/** Detail emitted by `collectPullRequestMergeReadiness` on draft PRs before `gh pr ready` triggers full `Required / CI`. */
const MISSING_REQUIRED_CHECK_DETAIL = 'a base protection required_status_checks context is missing from the required checks';

function isBlockingMarkReadyBlocker(
  pr: BoardPullRequestV1,
  blocker: { readonly code: string; readonly detail?: string },
  reason: EngineMarkReadyV1['reason'],
): boolean {
  // Round-1 FAIL inline threads remain open for the Round-2 reviewer to confirm after full CI runs.
  if (reason === 'round1_fix' && blocker.code === 'unresolved_threads') {
    return false;
  }
  if (blocker.code === 'provider_data_incomplete'
    && pr.required_check.status === 'missing'
    && blocker.detail === MISSING_REQUIRED_CHECK_DETAIL) {
    return false;
  }
  return BLOCKING_READY_CODES.has(blocker.code);
}

function linkedBoardItems(board: BoardV1, pr: BoardPullRequestV1): readonly number[] {
  return [...new Set([...pr.closes, ...pr.refs])]
    .filter(number => !isParentLink(board.parent, number))
    .sort((left, right) => left - right);
}

function hasPlanHold(board: BoardV1, linked: readonly number[]): boolean {
  if (board.plan.status !== 'observed') return false;
  return board.plan.block.holds.some(hold => !isParentLink(board.parent, hold.issue) && linked.includes(hold.issue));
}

function isHeldOrRequiresOwnerPark(board: BoardV1, pr: BoardPullRequestV1, linked: readonly number[]): boolean {
  if (commentHoldRefusal(board, pr, linked) !== null) return true;
  if (hasPlanHold(board, linked)) return true;
  // Fail closed: while auto-pilot is on, every open PR must explicitly prove `required_park === null`.
  return pr.autopilot_merge === undefined || pr.autopilot_merge.required_park !== null;
}

function markReadyReason(board: BoardV1, pr: BoardPullRequestV1): EngineMarkReadyV1['reason'] | null {
  if (pr.review_fail !== null) return null;
  const lowSkipAllowed = isLowTierSkipAllowed(pr, board.autopilot);
  if (pr.acceptance.status === 'accepted'
    && (pr.acceptance.via === 'record' || (pr.acceptance.via === 'tier_low' && lowSkipAllowed))) {
    return 'round1_pass';
  }
  if (pr.acceptance.status === 'not_accepted'
    && pr.draft_fast_check?.status === 'success'
    && pr.review_records.status === 'observed'
    && (pr.review_records.gatekeeper !== null || pr.review_records.reviewer !== null)
    && !pr.review_records.head.gatekeeper
    && !pr.review_records.head.reviewer) {
    return 'round1_fix';
  }
  return null;
}

/** Plan deterministic auto-pilot engine acts for one attention watcher tick from one snapshot. */
export function planAttentionEngineTick(board: BoardV1, attention: BoardAttentionV1): EngineTickPlanV1 {
  if (board.autopilot === undefined) return INACTIVE_PLAN;

  const onBoard = new Map(board.items.map(item => [item.number, item] as const));
  const openPrs = board.pull_requests
    .filter(pr => pr.state === 'open')
    .sort((left, right) => left.number - right.number);

  const readyWorkers = board.execution.status === 'observed'
    ? liveSeats(board.execution.terminals).filter(terminal =>
      isWorkerSeat(terminal.seat as SeatId) && !isBusyWorkerStatus(terminal.status))
    : [];

  const relays: EngineWorkerRelayV1[] = [];
  const mark_ready: EngineMarkReadyV1[] = [];

  for (const pr of openPrs) {
    const linked = linkedBoardItems(board, pr);
    if (isHeldOrRequiresOwnerPark(board, pr, linked)) continue;

    if (readyWorkers.length > 0) {
      const matchedWorkers = readyWorkers.filter(
        terminal => seatPullRequest(board, terminal, seatItem(board, terminal))?.number === pr.number,
      );
      if (matchedWorkers.length > 0) {
        if (pr.review_fail !== null) {
          const message = `[rh-attention] #${board.parent.number} P2 review-fail: PR #${pr.number} has a FAIL record on ${pr.head_sha.slice(0, 9)} (${pr.review_fail.url}); fix the findings and push`;
          for (const terminal of matchedWorkers) {
            relays.push(Object.freeze({
              kind: 'fail_record',
              pr: pr.number,
              head_sha: pr.head_sha,
              event_key: pr.review_fail.url,
              terminal: terminal.address,
              message,
            }));
          }
        }
        if (!pr.is_draft && pr.required_check.status === 'failure') {
          const failedContexts = pr.required_check.contexts
            .filter(context => context.status === 'failure')
            .map(context => context.name)
            .join(', ') || 'Required / CI';
          const message = `[rh-attention] #${board.parent.number} P2 ci-red: PR #${pr.number} has a failed Required / CI check on ${pr.head_sha.slice(0, 9)} (${failedContexts}); fix the failure and push`;
          for (const terminal of matchedWorkers) {
            relays.push(Object.freeze({
              kind: 'ci_red',
              pr: pr.number,
              head_sha: pr.head_sha,
              event_key: pr.required_check.completed_at,
              terminal: terminal.address,
              message,
            }));
          }
        }
      }
    }

    if (board.acceptance_merge === 'on'
      && pr.is_draft
      && pr.base_ref === board.default_branch
      && linked.length > 0
      && linked.every(number => onBoard.has(number))
      && planRefusal(board, pr) === null
      && pr.merge_readiness !== null) {
      const reason = markReadyReason(board, pr);
      if (reason !== null
        && !pr.merge_readiness.blockers.some(blocker => isBlockingMarkReadyBlocker(pr, blocker, reason))) {
        mark_ready.push(Object.freeze({ pr: pr.number, head_sha: pr.head_sha, reason }));
      }
    }
  }

  const merges: EngineMergeV1[] = [];
  for (const decision of boardMergeDecisions(board)) {
    if (!decision.eligible) continue;
    const mergePr = board.pull_requests.find(entry => entry.number === decision.pr);
    if (mergePr === undefined) continue;
    merges.push(Object.freeze({
      pr: mergePr.number,
      url: mergePr.url,
      head_sha: mergePr.head_sha,
      base_sha: mergePr.base_sha,
    }));
  }

  const closeoutByPr = new Map<number, Set<string>>();
  for (const finding of attention.findings) {
    if (finding.rule !== 'A9') continue;
    const prNumber = finding.pull_requests[0];
    if (prNumber === undefined) continue;
    let terminals = closeoutByPr.get(prNumber);
    if (terminals === undefined) {
      terminals = new Set<string>();
      closeoutByPr.set(prNumber, terminals);
    }
    for (const address of finding.terminals) terminals.add(address);
  }
  const closeout = [...closeoutByPr.entries()]
    .sort(([left], [right]) => left - right)
    .map(([pr, terminals]) => Object.freeze({ pr, terminals: Object.freeze([...terminals].sort()) }));

  return Object.freeze({
    active: true,
    relays: Object.freeze(relays),
    mark_ready: Object.freeze(mark_ready),
    merges: Object.freeze(merges),
    closeout: Object.freeze(closeout),
    run_reap: true,
  });
}

export type EngineMergeIntegrationInputV1 =
  | {
    readonly exit_code: 0;
    readonly pr: number;
    readonly url: string;
    readonly merge_commit_sha: string;
    readonly parent_sha: string;
    readonly revert: string;
  }
  | {
    readonly exit_code: 3 | 4 | 5 | 6;
    readonly pr: number;
    readonly url: string;
    readonly error: string;
    readonly blockers?: readonly { readonly code: string }[];
    readonly message: string;
  };

const oneLine = (text: string): string => text.replace(/[\r\n]+/gu, ' ').trim();

/**
 * Render one `repo-harness integration status` merge-result comment matching
 * `assets/skills/repo-harness-issue-flow/references/templates.md`.
 * Writes `Merge SHA` and `Revert` only for exit 0.
 */
export function renderEngineMergeIntegrationStatus(input: EngineMergeIntegrationInputV1): string {
  if (input.exit_code === 0) {
    return [
      'repo-harness integration status',
      `Re: ${input.url}`,
      'To: owner',
      'Merge: exit 0 merged',
      `Merge SHA: ${input.merge_commit_sha}, parent ${input.parent_sha}`,
      `Revert: ${oneLine(input.revert)}`,
      'Detail: merged by rh attention watcher (auto-pilot)',
    ].join('\n');
  }
  const detail = input.exit_code === 3
    ? 'PR ready, owner merges'
    : input.exit_code === 4 && input.blockers !== undefined && input.blockers.length > 0
      ? input.blockers.map(blocker => blocker.code).join(', ')
      : oneLine(input.message);
  return [
    'repo-harness integration status',
    `Re: ${input.url}`,
    `To: ${input.exit_code === 3 || input.exit_code === 5 ? 'owner' : `head owner #${input.pr}`}`,
    `Merge: exit ${input.exit_code} ${oneLine(input.error)}`,
    `Detail: ${detail}`,
  ].join('\n');
}
