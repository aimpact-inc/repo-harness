import {
  classifyStandaloneCandidateMetadata,
  classifyStandaloneCandidateStructural,
  filterReadyStandaloneCandidates,
  type StandaloneEvaluatedCandidateV1,
  type StandaloneIntakeScanResultV1,
} from '../../../core/board/seats-dispatch/standalone-intake';
import { bodyLinks, type BoardSeatTerminalReadV1 } from '../../../core/board/board-contract';
import { readMergeHold, readParkedItem } from '../../../core/board/merge-hold';
import type { SeatOverridesV1 } from '../../../core/board/seats-dispatch/seat-overrides';
import type { SeatAccountQuotas } from '../../../core/board/seats-dispatch/seat-routing';
import { isWorkerSeat, type SeatId, type SeatsConfigV1 } from '../../../core/board/seats-settings';
import {
  activeCloudIssueClaim,
  BoardSourceError,
  isCloudOrigin,
  issueClaim,
  type BoardOpenIssueSummaryV1,
} from '../../../core/board/source';
import { BoardCollectError, isRetryableRead, type GhCallResult } from '../collect-gh';
import { readBlockedBy, readIssueComments, readIssueLabelers, readOpenPullRequests } from '../github-reads';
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

function standaloneIntakeAuthority(input: ScanStandaloneIntakeCandidatesInput, onFailure: (error: unknown) => void) {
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
      if (!(error instanceof BoardCollectError || error instanceof BoardSourceError)) throw error;
      onFailure(error);
      return false;
    }
  };
}

function scanStandaloneCandidatesInternal(
  input: ScanStandaloneIntakeCandidatesInput,
  readyFilter?: { readonly seats: SeatsConfigV1; readonly quota: SeatAccountQuotas; readonly overrides?: SeatOverridesV1 },
): { readonly scan: StandaloneIntakeScanResultV1; readonly unread: boolean } {
  let unread = false;
  const onFailure = (error: unknown) => { if (isRetryableRead(error)) unread = true; };
  const candidates = input.open_issues.filter(issue => issue.sub_issues.total === 0 && issue.parent_number == null);
  const liveIssues = new Set(input.terminals
    .filter(terminal => terminal.state === 'live' && terminal.labels.seat !== undefined && isWorkerSeat(terminal.labels.seat as SeatId))
    .map(terminal => terminal.labels.issue));
  const evaluated: StandaloneEvaluatedCandidateV1[] = [];
  const unavailableIssueNumbers = new Set<number>();
  const hasIntakeAuthority = standaloneIntakeAuthority(input, onFailure);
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
        onFailure(error);
        continue;
      }
      throw error;
    }
  }
  return {
    scan: Object.freeze({
      candidates: Object.freeze(evaluated.sort((left, right) => left.number - right.number)),
      unavailable_issue_numbers: Object.freeze([...unavailableIssueNumbers].sort((left, right) => left - right)),
    }),
    unread,
  };
}

/**
 * Quota-independent structural intake scan for standalone (non-parent, non-sub-issue) issues (#3833).
 * Returns each candidate's open local blockers, external blocker bit, and per-candidate unavailable issue numbers
 * so `validateAdvisorPlan` permits intra-bundle dependencies and degrades unavailable candidates cleanly.
 */
export function scanStandaloneIntakeCandidates(input: ScanStandaloneIntakeCandidatesInput): StandaloneIntakeScanResultV1 {
  return scanStandaloneCandidatesInternal(input).scan;
}

/**
 * Scan every page of open standalone (non-parent, non-sub-issue) issues in `repository`
 * and return sorted unblocked issue numbers with an available quota route (`#3833`).
 * Truncated edges or unreadable comments fail closed per candidate without hiding others.
 * `unread` reports that a candidate failed on a read that a later scan can complete.
 */
export function scanReadyStandaloneIssues(input: ScanReadyStandaloneIssuesInput): { readonly issues: readonly number[]; readonly unread: boolean } {
  const { seats, quota, overrides } = input;
  const { scan, unread } = scanStandaloneCandidatesInternal(input, { seats, quota, overrides });
  return { issues: filterReadyStandaloneCandidates(scan.candidates, seats, quota, overrides), unread };
}
