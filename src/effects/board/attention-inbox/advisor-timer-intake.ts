import {
  classifyStandaloneCandidateMetadata,
  classifyStandaloneCandidateStructural,
  filterReadyStandaloneCandidates,
  type StandaloneEvaluatedCandidateV1,
  type StandaloneIntakeScanResultV1,
} from '../../../core/board/seats-dispatch/autopilot-tick-delivery';
import {
  normalizeParentHoldDigest,
  normalizeParentPlanDigest,
  type BoardFingerprintInputV1,
  type BoardFingerprintPlanV1,
  type BoardFingerprintPullRequestV1,
} from '../../../core/board/board-snapshot/board-fingerprint';
import { bodyLinks, type BoardSeatTerminalReadV1 } from '../../../core/board/board-contract';
import { readMergeHold, readParkedItem } from '../../../core/board/merge-hold';
import type { BoardParentV1 } from '../../../core/board/board-snapshot/parents';
import { PLAN_COMMENT_HEADER } from '../../../core/board/plan-block';
import type { SeatOverridesV1 } from '../../../core/board/seats-dispatch/seat-overrides';
import type { SeatAccountQuotas } from '../../../core/board/seats-dispatch/seat-routing';
import { isWorkerSeat, type SeatId, type SeatsConfigV1 } from '../../../core/board/seats-settings';
import {
  activeCloudIssueClaim,
  BoardSourceError,
  isCloudOrigin,
  issueClaim,
  newestProtocolComment,
  type BoardCommentPageV1,
  type BoardOpenIssueSummaryV1,
} from '../../../core/board/source';
import { BoardCollectError, type GhCallResult } from '../collect-gh';
import { readBlockedBy, readCommitCheckStates, readIssueComments, readIssueLabelers, readOpenPullRequests } from '../github-reads';
import { readCollaboratorWritePermission } from '../collaborator-permission';

export interface ScanStandaloneIntakeCandidatesInput {
  readonly repo_root: string;
  readonly repository: string;
  readonly open_issues: readonly BoardOpenIssueSummaryV1[];
  readonly terminals: readonly BoardSeatTerminalReadV1[];
  readonly gh_runner?: (args: readonly string[]) => GhCallResult;
}

export interface ScanReadyStandaloneIssuesInput extends ScanStandaloneIntakeCandidatesInput {
  readonly seats: SeatsConfigV1;
  readonly quota: SeatAccountQuotas;
  readonly overrides?: SeatOverridesV1;
}

const RUN_LOCAL_LABEL = 'rh:run-local';

function standaloneIntakeAuthority(input: ScanStandaloneIntakeCandidatesInput) {
  const permissions = new Map<string, boolean>();
  const canWrite = (login: string): boolean => {
    const key = login.toLowerCase();
    const existing = permissions.get(key);
    if (existing !== undefined) return existing;
    const allowed = readCollaboratorWritePermission(input, input.repository, login);
    permissions.set(key, allowed);
    return allowed;
  };
  return (candidate: BoardOpenIssueSummaryV1, labels: readonly string[]): boolean => {
    if (isCloudOrigin(candidate) && !labels.includes(RUN_LOCAL_LABEL)) return false;
    try {
      if (candidate.author_login === undefined || !canWrite(candidate.author_login)) return false;
      if (labels.length === 0) return true;
      const labelers = readIssueLabelers(input, input.repository, candidate.number);
      return labelers.size === labels.length && labels.every(label => {
        const login = labelers.get(label);
        return login != null && canWrite(login);
      });
    } catch (error) {
      // The plan validator accepts degraded candidates. Missing authority must exclude the issue instead.
      if (error instanceof BoardCollectError || error instanceof BoardSourceError) return false;
      throw error;
    }
  };
}

function scanStandaloneCandidatesInternal(
  input: ScanStandaloneIntakeCandidatesInput,
  readyFilter?: { readonly seats: SeatsConfigV1; readonly quota: SeatAccountQuotas; readonly overrides?: SeatOverridesV1 },
): StandaloneIntakeScanResultV1 {
  const candidates = input.open_issues.filter(issue => issue.sub_issues.total === 0 && issue.parent_number == null);
  const liveIssues = new Set(input.terminals
    .filter(terminal => terminal.state === 'live' && terminal.labels.seat !== undefined && isWorkerSeat(terminal.labels.seat as SeatId))
    .map(terminal => terminal.labels.issue));
  const evaluated: StandaloneEvaluatedCandidateV1[] = [];
  const unavailableIssueNumbers = new Set<number>();
  const hasIntakeAuthority = standaloneIntakeAuthority(input);
  let openPullRequestsScan:
    | { readonly ok: true; readonly linked: ReadonlySet<number> }
    | { readonly ok: false; readonly error: unknown }
    | undefined;
  const readLinkedIssues = (): ReadonlySet<number> => {
    if (openPullRequestsScan === undefined) {
      try {
        openPullRequestsScan = {
          ok: true,
          linked: new Set(readOpenPullRequests(input, input.repository).flatMap(pr => {
            const { closes, refs } = bodyLinks(input.repository, pr.body);
            return [...closes, ...refs];
          })),
        };
      } catch (error) {
        openPullRequestsScan = { ok: false, error };
      }
    }
    if (!openPullRequestsScan.ok) throw openPullRequestsScan.error;
    return openPullRequestsScan.linked;
  };
  for (const candidate of candidates) {
    if (liveIssues.has(String(candidate.number))) continue;
    if (candidate.labels === undefined) continue;
    const metadata = { labels: candidate.labels, has_live_worker: false,
      labels_truncated: false, blocked_by_truncated: false };
    if (classifyStandaloneCandidateStructural(metadata) === 'ineligible' || !hasIntakeAuthority(candidate, candidate.labels)) continue;
    try {
      if (candidate.blocker_count === undefined) {
        unavailableIssueNumbers.add(candidate.number);
        continue;
      }
      const blockedBy = readBlockedBy(input, input.repository, candidate.number, candidate.blocker_count);
      if (readyFilter !== undefined && classifyStandaloneCandidateMetadata({
        ...metadata, blocked_by: blockedBy, seats: readyFilter.seats, quota: readyFilter.quota, overrides: readyFilter.overrides,
      }) === 'ineligible') continue;
      if (readLinkedIssues().has(candidate.number)) continue;
      const thread = readIssueComments(input, input.repository, candidate.number);
      const parked = readParkedItem('issue', candidate.number, thread) !== null
        || readMergeHold(thread, false).status !== 'none';
      if (parked || issueClaim(thread, candidate.number).status !== 'none' || activeCloudIssueClaim(thread) !== null) continue;
      const openLocalBlockers = [...new Set(
        blockedBy
          .filter(blocker => blocker.state === 'open' && blocker.repository === undefined)
          .map(blocker => blocker.number),
      )].sort((left, right) => left - right);
      const hasExternalOpenBlocker = blockedBy.some(
        blocker => blocker.state === 'open' && blocker.repository !== undefined,
      );
      evaluated.push(Object.freeze({
        number: candidate.number,
        labels: candidate.labels,
        open_local_blockers: Object.freeze(openLocalBlockers),
        has_external_open_blocker: hasExternalOpenBlocker,
      }));
    } catch (error) {
      if (error instanceof BoardCollectError || error instanceof BoardSourceError) {
        unavailableIssueNumbers.add(candidate.number);
        continue;
      }
      throw error;
    }
  }
  return Object.freeze({
    candidates: Object.freeze(evaluated.sort((left, right) => left.number - right.number)),
    unavailable_issue_numbers: Object.freeze([...unavailableIssueNumbers].sort((left, right) => left - right)),
  });
}

/**
 * Quota-independent structural intake scan for standalone (non-parent, non-sub-issue) issues (#3833).
 * Returns each candidate's open local blockers, external blocker bit, and per-candidate unavailable issue numbers
 * so `validateAdvisorPlan` permits intra-bundle dependencies and degrades unavailable candidates cleanly.
 */
export function scanStandaloneIntakeCandidates(input: ScanStandaloneIntakeCandidatesInput): StandaloneIntakeScanResultV1 {
  return scanStandaloneCandidatesInternal(input);
}

/**
 * Scan every page of open standalone (non-parent, non-sub-issue) issues in `repository`
 * and return sorted unblocked issue numbers with an available quota route (`#3833`).
 * Truncated edges or unreadable comments fail closed per candidate without hiding others.
 */
export function scanReadyStandaloneIssues(input: ScanReadyStandaloneIssuesInput): readonly number[] {
  return filterReadyStandaloneCandidates(
    scanStandaloneCandidatesInternal(input, { seats: input.seats, quota: input.quota, overrides: input.overrides }).candidates,
    input.seats,
    input.quota,
    input.overrides,
  );
}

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
