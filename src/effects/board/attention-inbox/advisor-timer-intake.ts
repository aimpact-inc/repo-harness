import {
  normalizeParentHoldDigest,
  normalizeParentPlanDigest,
  type BoardFingerprintInputV1,
  type BoardFingerprintPlanV1,
  type BoardFingerprintPullRequestV1,
} from '../../../core/board/board-snapshot/board-fingerprint';
import { readMergeHold } from '../../../core/board/merge-hold';
import type { BoardParentV1 } from '../../../core/board/board-snapshot/parents';
import { PLAN_COMMENT_HEADER } from '../../../core/board/plan-block';
import { newestProtocolComment, type BoardCommentPageV1, type BoardOpenIssueSummaryV1 } from '../../../core/board/source';
import type { GhCallResult } from '../collect-gh';
import { readCommitCheckStates, readIssueComments, readOpenPullRequests } from '../github-reads';

export interface BoardFingerprintSnapshotV1 extends BoardFingerprintInputV1 {
  /** False when any PR check rollup or parent thread was truncated; never skip `board_unchanged` on an incomplete read. */
  readonly complete?: boolean;
}

/**
 * Collect the board fingerprint inputs from existing GitHub/board ports (#3828):
 * open issue `updated_at`, open PR heads + check states, and each open parent's latest `repo-harness plan` URL.
 */
export function readBoardFingerprintSnapshot(input: {
  readonly repo_root: string;
  readonly repository: string;
  readonly parents: readonly number[];
  readonly open_issues: readonly BoardOpenIssueSummaryV1[];
  readonly parent_details?: readonly BoardParentV1[];
  readonly gh_runner?: (args: readonly string[]) => GhCallResult;
  readonly readIssueThread?: (repository: string, issue: number) => BoardCommentPageV1;
}): BoardFingerprintSnapshotV1 {
  let complete = true;
  const pullRequests: BoardFingerprintPullRequestV1[] = readOpenPullRequests(input, input.repository).map(pr => ({
    number: pr.number, head_sha: pr.head_sha, is_draft: pr.is_draft,
    checks: readCommitCheckStates(input, input.repository, pr.head_sha),
  }));
  const readThread = input.readIssueThread ?? ((repository: string, issue: number) =>
    readIssueComments({ repo_root: input.repo_root, gh_runner: input.gh_runner }, repository, issue));
  const plans: BoardFingerprintPlanV1[] = [];
  for (const parentNumber of [...new Set(input.parents)].sort((left, right) => left - right)) {
    const thread = readThread(input.repository, parentNumber);
    const latestPlan = newestProtocolComment(thread, PLAN_COMMENT_HEADER);
    const hold = readMergeHold(thread, true, null, { parentRepository: input.repository, boardRepository: input.repository });
    if (thread.truncated || hold.status === 'unknown') complete = false;
    plans.push(Object.freeze({
      parent: parentNumber,
      plan_digest: normalizeParentPlanDigest(latestPlan?.body ?? null),
      hold_digest: normalizeParentHoldDigest(hold),
    }));
  }
  const issueSource = input.open_issues.length > 0
    ? input.open_issues
    : (input.parent_details ?? []);
  const issues = issueSource.map(issue => Object.freeze({ number: issue.number, updated_at: issue.updated_at }));
  return Object.freeze({
    issues: Object.freeze(issues),
    pull_requests: Object.freeze(pullRequests),
    plans: Object.freeze(plans),
    complete,
  });
}
