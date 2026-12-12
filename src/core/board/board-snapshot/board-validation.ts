import { GIT_OID_PREFIX_SOURCE } from '../../evidence/git-oid';
import { GITHUB_REPOSITORY, parseIssueRef } from '../github-repository';
import { isMergePark } from '../merge-hold';
import { parseSeatSubstitution } from '../seats-dispatch/seat-routing';
import type { BoardGatekeeperReviewV1, BoardSecondReviewV1 } from '../board-contract';
import type { BoardAcceptanceMergeV1, BoardItemV1, BoardPullRequestV1, BoardV1 } from '../board-contract';
import { AdvisorPlanBlockError, decodeAdvisorPlanBlockValue } from '../source';

const HEAD_SHA = new RegExp(`^${GIT_OID_PREFIX_SOURCE}$`, 'u');

const SECOND_REVIEWS: ReadonlySet<unknown> = new Set<BoardSecondReviewV1>(['not_required', 'pending', 'recorded']);

const GATEKEEPER_REVIEWS: ReadonlySet<unknown> = new Set<BoardGatekeeperReviewV1>(['pass', 'fail', 'none', 'unknown']);

export const SWITCH_VALUES: ReadonlySet<unknown> = new Set<BoardAcceptanceMergeV1>(['off', 'on', 'unknown']);

const DECISION_COMMENT_ID = /^[1-9][0-9]*$/u;
const isBoardRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isTime = (value: unknown): boolean => typeof value === 'string' && !Number.isNaN(Date.parse(value));

function isIssueClaim(value: unknown): boolean {
  if (!isBoardRecord(value)) return false;
  if (value.status === 'none' || value.status === 'unknown') return true;
  return value.status === 'active' && typeof value.url === 'string' && isTime(value.created_at) && (value.role === null || typeof value.role === 'string')
    && (value.branch === null || typeof value.branch === 'string')
    && (value.bundle === null || (Array.isArray(value.bundle) && value.bundle.length > 1 && value.bundle.every(number => Number.isSafeInteger(number) && number > 0)));
}

function isWriterCompletion(value: unknown): boolean {
  return value === null || (isBoardRecord(value) && Number.isSafeInteger(value.pr) && (value.pr as number) > 0
    && typeof value.head_sha === 'string' && HEAD_SHA.test(value.head_sha)
    && (value.branch === null || typeof value.branch === 'string'));
}

function isReviewRecords(value: unknown): boolean {
  if (!isBoardRecord(value)) return false;
  if (value.status === 'unknown') return value.reason === 'comments_truncated' || value.reason === 'acceptance_record_unparsed';
  return value.status === 'observed' && [value.gatekeeper, value.reviewer].every(time => time === null || isTime(time))
    && isBoardRecord(value.head) && typeof value.head.gatekeeper === 'boolean' && typeof value.head.reviewer === 'boolean';
}

function isOpenQuestions(value: unknown): boolean {
  if (!isBoardRecord(value)) return false;
  if (value.status === 'unknown') return true;
  return value.status === 'observed' && Array.isArray(value.questions)
    && value.questions.every((question: unknown) => isBoardRecord(question) && typeof question.url === 'string' && isTime(question.created_at));
}

const SHA256_HEX = /^[0-9a-f]{64}$/u;

function isSeatLiveness(value: unknown): boolean {
  if (!isBoardRecord(value)) return false;
  if (value.status === 'unavailable') return typeof value.reason === 'string';
  return value.status === 'observed' && Array.isArray(value.probes) && value.probes.every((probe: unknown) => isBoardRecord(probe) && typeof probe.address === 'string'
    && (probe.status_ms === null || Number.isSafeInteger(probe.status_ms)) && Number.isSafeInteger(probe.turn) && Number.isSafeInteger(probe.children) && (probe.children as number) >= 0
    && (probe.screen_hash === null || (typeof probe.screen_hash === 'string' && SHA256_HEX.test(probe.screen_hash)))
    && (probe.child_pids_digest === null || (typeof probe.child_pids_digest === 'string' && SHA256_HEX.test(probe.child_pids_digest)))
    && (probe.transcript_bytes === null || (Number.isSafeInteger(probe.transcript_bytes) && (probe.transcript_bytes as number) >= 0)));
}

function isBlockerEdge(value: unknown): boolean {
  return isBoardRecord(value) && typeof value.number === 'number' && Number.isSafeInteger(value.number) && value.number > 0
    && (value.state === 'open' || value.state === 'closed')
    && (value.repository === undefined || (typeof value.repository === 'string' && GITHUB_REPOSITORY.test(value.repository)));
}

function isExternalBlocker(value: unknown): boolean {
  return isBoardRecord(value) && isBlockerEdge(value) && typeof value.repository === 'string' && typeof value.parked === 'boolean'
    && Array.isArray(value.blocked_by) && value.blocked_by.every(isBlockerEdge);
}

function isAdvisorPlan(value: unknown): boolean {
  if (!isBoardRecord(value) || Array.isArray(value)) return false;
  if (!isNonEmptyString(value.comment_url)) return false;
  if (value.status === 'unavailable') return isNonEmptyString(value.reason);
  if (value.status !== 'observed') return false;
  if (!isTime(value.created_at)) return false;
  for (const key of ['baseline', 'summary', 'bundle_audit', 'merge_strategy', 'source_verified'] as const) {
    if (!isNonEmptyString(value[key])) return false;
  }
  if (value.supersedes !== null && !isNonEmptyString(value.supersedes)) return false;
  try {
    decodeAdvisorPlanBlockValue(value.block);
    return true;
  } catch (error) {
    if (error instanceof AdvisorPlanBlockError) return false;
    throw error;
  }
}

function isDecisionComment(value: unknown): boolean {
  if (!isBoardRecord(value) || Array.isArray(value)) return false;
  if (!isNonEmptyString(value.url) || !isTime(value.created_at)) return false;
  if (value.re !== 'parent' && (typeof value.re !== 'string' || !DECISION_COMMENT_ID.test(value.re))) return false;
  if (!isNonEmptyString(value.decision) || !isNonEmptyString(value.why)) return false;
  return Array.isArray(value.applies_to)
    && value.applies_to.length > 0
    && value.applies_to.every(number => typeof number === 'number' && Number.isSafeInteger(number) && number > 0)
    && new Set(value.applies_to).size === value.applies_to.length;
}

function isIssueBodyState(value: unknown): boolean {
  if (!isBoardRecord(value) || Array.isArray(value)) return false;
  if (value.status === 'unavailable') return isNonEmptyString(value.reason);
  if (value.status !== 'observed' || typeof value.body !== 'string') return false;
  return value.labels === undefined || (Array.isArray(value.labels) && value.labels.every(label => typeof label === 'string'));
}

function isFileAdditionsMap(value: unknown): boolean {
  if (!isBoardRecord(value) || Array.isArray(value)) return false;
  return Object.values(value).every(count => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0);
}

function isHoldIssueRef(value: unknown, requireQualified: boolean): boolean {
  if (!isBoardRecord(value) || Array.isArray(value) || typeof value.number !== 'number' || !Number.isSafeInteger(value.number)) return false;
  if (value.repository === null) return !requireQualified && parseIssueRef(String(value.number)) !== null;
  if (typeof value.repository !== 'string') return false;
  const parsed = parseIssueRef(`${value.repository}#${value.number}`);
  return parsed !== null && parsed.repository !== null;
}

function isMergeHold(value: unknown, scoped: boolean, requireQualified: boolean): boolean {
  if (!isBoardRecord(value) || Array.isArray(value)) return false;
  if (value.status === 'none') return true;
  if (value.status === 'unknown') return value.reason === 'comments_truncated';
  if (value.status !== 'held' || !Array.isArray(value.holds)) return false;
  return value.holds.every((record: unknown) => {
    if (!isBoardRecord(record) || Array.isArray(record)) return false;
    if (!isNonEmptyString(record.comment_url)) return false;
    const issuesOk = record.issues === null
      || (scoped && Array.isArray(record.issues) && record.issues.length > 0 && record.issues.every(ref => isHoldIssueRef(ref, requireQualified)));
    if (!issuesOk) return false;
    if (record.created_at !== undefined && !isTime(record.created_at)) return false;
    return record.park === undefined || isMergePark(record.park);
  });
}

export function validateBoardEnvelope(board: Partial<BoardV1>): void {
  if (board.plan?.status === 'observed') {
    const { revision } = board.plan;
    if (revision !== null && (!Number.isSafeInteger(revision) || revision < 1)) throw new Error(`invalid board plan revision: ${String(revision)}`);
  }
  const crossRepoParent = typeof board.parent?.repository === 'string'
    && typeof board.repository === 'string'
    && board.parent.repository.toLowerCase() !== board.repository.toLowerCase();
  if (!isMergeHold(board.merge_hold, true, crossRepoParent)) throw new Error('invalid board merge_hold');
  if (!isSeatLiveness(board.seat_liveness)) throw new Error('invalid board seat_liveness');
  if (board.autopilot !== undefined && (!isBoardRecord(board.autopilot) || typeof board.autopilot.low_tier_skip !== 'boolean')) throw new Error('invalid board autopilot');
  const external: unknown = board.autopilot_external_blockers;
  if (external !== undefined && (!Array.isArray(external) || !external.every(isExternalBlocker))) throw new Error('invalid board autopilot_external_blockers');
  if (board.advisor_plan !== undefined && !isAdvisorPlan(board.advisor_plan)) throw new Error('invalid board advisor_plan');
  const decisions: unknown = board.decisions;
  if (decisions !== undefined && (!Array.isArray(decisions) || decisions.length === 0 || !decisions.every(isDecisionComment))) {
    throw new Error('invalid board decisions');
  }
  const limit: unknown = board.review_scope_line_limit;
  if (limit !== undefined && limit !== null && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) {
    throw new Error('invalid board review_scope_line_limit');
  }
  const i3: unknown = board.review_i3_paths;
  if (i3 !== undefined && i3 !== null && (!Array.isArray(i3) || !i3.every(path => typeof path === 'string'))) {
    throw new Error('invalid board review_i3_paths');
  }
  const generated: unknown = board.generated_artifact_paths;
  if (generated !== undefined && (!Array.isArray(generated) || !generated.every(path => typeof path === 'string'))) {
    throw new Error('invalid board generated_artifact_paths');
  }
  const issueBodies: unknown = board.issue_bodies;
  if (issueBodies !== undefined && (!isBoardRecord(issueBodies) || Array.isArray(issueBodies) || !Object.values(issueBodies).every(isIssueBodyState))) {
    throw new Error('invalid board issue_bodies');
  }
}

function validSeatSubstitutions(value: unknown): boolean {
  return value === undefined || Array.isArray(value) && value.every(change => {
    if (!isBoardRecord(change) || Object.keys(change).length !== 4) return false;
    const { seat, configured, used, reason } = change;
    return [seat, configured, used, reason].every(part => typeof part === 'string')
      && parseSeatSubstitution(`Seat substitution: ${seat} | ${configured} | ${used} | ${reason}`) !== null;
  });
}

export function validateBoardItems(items: readonly BoardItemV1[]): void {
  for (const item of items) {
    if (!validSeatSubstitutions(item.seat_substitutions)) throw new Error(`invalid board seat_substitutions on #${item.number}`);
    if (!isIssueClaim(item.claim)) throw new Error(`invalid board claim on #${item.number}`);
    if (!isWriterCompletion(item.writer_completion)) throw new Error(`invalid board writer_completion on #${item.number}`);
    if (!isOpenQuestions(item.open_questions)) throw new Error(`invalid board open_questions on #${item.number}`);
    if (!isMergeHold(item.merge_hold, false, false)) throw new Error(`invalid board merge_hold on #${item.number}`);
  }
}

const CONTEXT_STATUSES: ReadonlySet<unknown> = new Set(['success', 'failure', 'pending', 'missing']);

function isRequiredCheckValue(value: unknown): boolean {
  if (!isBoardRecord(value)) return false;
  if (value.status === 'unavailable') return typeof value.reason === 'string';
  if (!Array.isArray(value.contexts) || !value.contexts.every(context => isBoardRecord(context) && typeof context.name === 'string' && CONTEXT_STATUSES.has(context.status))) {
    return false;
  }
  if (value.status === 'pending' || value.status === 'missing') return true;
  return (value.status === 'success' || value.status === 'failure') && isTime(value.completed_at);
}

export function validateBoardPullRequests(pullRequests: readonly BoardPullRequestV1[], autopilotEnabled: boolean): void {
  for (const pr of pullRequests) {
    if (!validSeatSubstitutions(pr.seat_substitutions)) throw new Error(`invalid board seat_substitutions on PR #${pr.number}`);
    if (!isOpenQuestions(pr.open_questions)) throw new Error(`invalid board open_questions on PR #${pr.number}`);
    if (!isMergeHold(pr.merge_hold, false, false)) throw new Error(`invalid board merge_hold on PR #${pr.number}`);
    if (pr.draft_fast_check !== undefined && !isRequiredCheckValue(pr.draft_fast_check)) {
      throw new Error(`invalid board draft_fast_check on PR #${pr.number}`);
    }
    const merge: unknown = pr.autopilot_merge;
    if (autopilotEnabled && pr.state === 'open' && !(isBoardRecord(merge) && typeof merge.rollback === 'boolean'
      && (merge.required_park === null || isMergePark(merge.required_park)))) throw new Error(`invalid board autopilot_merge on PR #${pr.number}`);
    const fail: unknown = pr.review_fail;
    if (fail !== null && !(isBoardRecord(fail) && typeof fail.url === 'string' && isTime(fail.recorded_at))) throw new Error(`invalid board review_fail on PR #${pr.number}`);
    const cleared: unknown = pr.cleared_hazard_paths;
    if (!Array.isArray(cleared) || !cleared.every(path => typeof path === 'string')) throw new Error(`invalid board cleared_hazard_paths on PR #${pr.number}`);
    if (typeof pr.dual_review !== 'boolean') throw new Error(`invalid board dual_review on PR #${pr.number}`);
    if (!SECOND_REVIEWS.has(pr.second_review)) throw new Error(`invalid board second_review on PR #${pr.number}`);
    if (!GATEKEEPER_REVIEWS.has(pr.gatekeeper_review)) throw new Error(`invalid board gatekeeper_review on PR #${pr.number}`);
    if (pr.carried_fix_confined !== undefined && typeof pr.carried_fix_confined !== 'boolean') {
      throw new Error(`invalid board carried_fix_confined on PR #${pr.number}`);
    }
    if (pr.round3_fix_confined !== undefined && typeof pr.round3_fix_confined !== 'boolean') {
      throw new Error(`invalid board round3_fix_confined on PR #${pr.number}`);
    }
    if (pr.round3_dual_eligible !== undefined && typeof pr.round3_dual_eligible !== 'boolean') {
      throw new Error(`invalid board round3_dual_eligible on PR #${pr.number}`);
    }
    if (!isReviewRecords(pr.review_records)) throw new Error(`invalid board review_records on PR #${pr.number}`);
    if (pr.body !== undefined && typeof pr.body !== 'string') throw new Error(`invalid board body on PR #${pr.number}`);
    if (pr.file_additions !== undefined && pr.file_additions !== null && !isFileAdditionsMap(pr.file_additions)) {
      throw new Error(`invalid board file_additions on PR #${pr.number}`);
    }
    const renameSources: unknown = pr.rename_sources;
    if (renameSources !== undefined && renameSources !== null && (!Array.isArray(renameSources) || !renameSources.every(path => typeof path === 'string'))) {
      throw new Error(`invalid board rename_sources on PR #${pr.number}`);
    }
    const observedAt: unknown = pr.merge_readiness_observed_at;
    if (pr.merge_readiness === null ? observedAt !== null : typeof observedAt !== 'string' || Number.isNaN(Date.parse(observedAt))) {
      throw new Error(`invalid board merge_readiness_observed_at on PR #${pr.number}: ${String(observedAt)}`);
    }
  }
}
