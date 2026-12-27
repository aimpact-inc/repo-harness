import { isNonNullGitOid } from '../evidence/git-oid';
import type { RequiredCheckFailureEvidenceV1 } from '../evidence/required-check-evidence';
import type {
  GeneratedArtifactsFactsV1,
  GeneratedArtifactsFailureCode,
} from './generated-artifacts';
import {
  buildRequiredCheckCoverageEvidence,
  requiredCheckCoverageFailures,
  type RequiredCheckCoverageEvidenceV1,
  type RequiredCheckCoveragePolicyV1,
} from './required-check-coverage';
import {
  evaluateGeneratedArtifactsFacts,
  isValidRollbackBoundary,
  validateCheckFailureEvidenceList,
} from './merge-readiness-facts';
import {
  STACK_FAILURE_BLOCKERS,
  observedStack,
} from './merge-readiness-stack';

export type MergeReadinessAttentionOwner = 'agent' | 'user' | 'external';
export type MergeReadinessVerdictAttentionOwner = MergeReadinessAttentionOwner | 'none';

/**
 * This is intentionally a closed vocabulary. A consumer can route every
 * non-ready result without interpreting an untrusted provider error string.
 */
export type MergeReadinessBlockerCode =
  | 'provider_unavailable'
  | 'provider_data_incomplete'
  | 'changed_during_read'
  | 'pr_not_open'
  | 'draft'
  | 'head_moved'
  | 'base_moved_since_verification'
  | 'checks_failed'
  | 'checks_pending'
  | 'changes_requested'
  | 'unresolved_threads'
  | 'unanswered_bot_threads'
  | 'not_mergeable'
  | 'mergeability_pending'
  | 'already_integrated'
  | 'required_check_coverage_missing'
  | 'required_check_coverage_policy_invalid'
  | GeneratedArtifactsFailureCode
  | 'stack_member'
  | 'stack_depth_exceeded'
  | 'stack_cycle'
  | 'stack_base_pr_missing'
  | 'stack_base_pr_not_open'
  | 'stack_foreign_pr';

export interface MergeReadinessBlockerV1 {
  readonly code: MergeReadinessBlockerCode;
  readonly attention_owner: MergeReadinessAttentionOwner;
  /**
   * Action text for a coverage or generated-artifact blocker, the provider field
   * or entry that failed for `provider_data_incomplete`, or the passed and the
   * recorded base SHA for `base_moved_since_verification`. Absent for every other code.
   */
  readonly detail?: string;
}

export type MergeReadinessIntegrationMode = 'unmerged' | 'ancestor' | 'absorbed' | 'unavailable';
export type MergeReadinessObservation = 'stable' | 'changed_during_read' | 'provider_unavailable' | 'provider_data_incomplete';

export type MergeReadinessRollbackBoundary =
  | { readonly status: 'not_active' }
  | { readonly status: 'ready'; readonly pr_number: number; readonly before_sha: string; readonly after_sha: string };

/**
 * The one decoder for the commit that a revert of a merged main PR restores: the single parent of its squash commit.
 * Every other parent list returns null, and the caller fails closed.
 */
export function rollbackParent(afterSha: string, parents: readonly unknown[]): string | null {
  const parent = parents.length === 1 ? parents[0] : null;
  const sha = parent !== null && typeof parent === 'object' ? (parent as Record<string, unknown>).sha : undefined;
  return isNonNullGitOid(sha) && sha !== afterSha ? sha : null;
}

/**
 * The closed stack-chain vocabulary. A member is an open PR whose base is not
 * the repository default branch. The effect follows the baseRefName chain and
 * records every observed edge. A failed chain still reports the edges it
 * proved, and a typed blocker prevents a member verdict from becoming ready.
 */
export type MergeReadinessStackStatus =
  | 'not_member'
  | 'complete'
  | 'depth_exceeded'
  | 'cycle'
  | 'base_pr_missing'
  | 'base_pr_not_open'
  | 'foreign_pr'
  | 'unobserved';

export interface MergeReadinessStackEntryV1 {
  readonly pr_number: number;
  readonly head_ref: string;
  readonly head_sha: string;
  readonly base_ref: string;
  readonly base_sha: string;
}

/**
 * The chain is ordered from the observed PR to the base PR nearest the default
 * branch. The member is chain[0]; depth is the number of observed base edges
 * (chain.length - 1). final_base_sha is the default-branch commit on which the
 * chain would land, and is null until the chain reaches that branch.
 */
export interface MergeReadinessStackDetailV1 {
  readonly member: boolean;
  readonly depth: number;
  readonly chain: readonly MergeReadinessStackEntryV1[];
  readonly final_base_sha: string | null;
  readonly status: MergeReadinessStackStatus;
}

/** The provider check bucket vocabulary; `missing` exists only in the coverage evidence. */
export type RequiredCheckBucketV1 = 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel';

/**
 * The observed coverage rule. `active` carries the provider evidence the
 * projection needs: the PR's changed paths and the all-checks read. The
 * all-checks read is the only view that shows a declared check which branch
 * protection does not require, such as a skipped matrix job.
 */
export type RequiredCheckCoverageFactsV1 =
  | { readonly status: 'absent' }
  | { readonly status: 'invalid'; readonly message: string }
  | {
    readonly status: 'active';
    readonly policy: RequiredCheckCoveragePolicyV1;
    readonly changed_paths: readonly string[];
    readonly observed_checks: readonly { readonly name: string; readonly bucket: RequiredCheckBucketV1 }[];
  };

export interface ProviderMergeReadinessFactsV1 {
  readonly state: string;
  readonly is_draft: boolean;
  readonly head_sha: string;
  readonly base_sha: string;
  readonly review_decision: string | null;
  readonly unresolved_thread_count: number | null;
  /** Unresolved review-bot threads with no later comment from an author that is not a bot. */
  readonly unanswered_bot_thread_count: number;
  readonly rollback_boundary: MergeReadinessRollbackBoundary | null;
  /** All required checks; the effect verifies base-protected context presence before projection. */
  readonly checks: readonly {
    readonly name: string;
    readonly bucket: RequiredCheckBucketV1;
  }[];
  /** Observed failure history for required checks. Empty when every check passed on its first attempt. */
  readonly check_failures: readonly RequiredCheckFailureEvidenceV1[];
  /** Observed required-check coverage rule; `absent` keeps the pre-#1205 behavior. */
  readonly required_check_coverage: RequiredCheckCoverageFactsV1;
  /** Observed generated-artifact regeneration; `absent` keeps the pre-#1257 behavior. */
  readonly generated_artifacts: GeneratedArtifactsFactsV1;
  readonly mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
}

export interface PullRequestMergeReadinessInput {
  readonly expected_head_sha: string;
  readonly expected_base_sha: string;
  readonly integration_mode: MergeReadinessIntegrationMode;
  readonly observation: MergeReadinessObservation;
  /** The provider field that failed when `observation` is `provider_data_incomplete`, or the fix for a known `provider_unavailable` cause. */
  readonly observation_detail?: string;
  readonly provider: ProviderMergeReadinessFactsV1 | null;
  /**
   * Observed chain evidence. The effect supplies it; it is not part of the
   * caller's PR selection. A member is always blocked, whatever its own-base
   * facts say.
   */
  readonly stack: MergeReadinessStackDetailV1;
}

export interface MergeReadinessVerdict {
  readonly ready: boolean;
  /** Expected fences, emitted whether the verdict is ready or blocked. */
  readonly expected_head_sha: string;
  readonly expected_base_sha: string;
  readonly integration_mode: MergeReadinessIntegrationMode;
  readonly attention_owner: MergeReadinessVerdictAttentionOwner;
  readonly blockers: readonly MergeReadinessBlockerV1[];
  /**
   * Evidence only. It never changes `blockers` or `ready`: a same-SHA rerun
   * that passes is `failed_then_passed`, not a proven infrastructure flake and
   * not an automatic pass. The merge decision stays with the publication
   * policy and the observed check buckets.
   */
  readonly check_failures: readonly RequiredCheckFailureEvidenceV1[];
  /**
   * Per-check coverage detail for the declared required checks, or null when
   * the base policy declares no coverage block. The same closed shape is stored
   * in the protocol 4 acceptance record.
   */
  readonly required_check_coverage: RequiredCheckCoverageEvidenceV1 | null;
  /** Observed stacked-PR chain. A non-member has depth 0 and an empty chain. */
  readonly stack: MergeReadinessStackDetailV1;
}

export interface PullRequestSelectionV2 {
  readonly provider_repository_id: string;
  readonly repository: string;
  readonly pr_number: number;
  readonly expected_head_sha: string;
  readonly expected_base_sha: string;
}

export interface PullRequestReadinessV2 extends PullRequestSelectionV2, MergeReadinessVerdict {
  readonly protocol: 2;
  readonly kind: 'repo-harness-pull-request-readiness';
}

const ATTENTION: Readonly<Record<MergeReadinessBlockerCode, MergeReadinessAttentionOwner>> = {
  provider_unavailable: 'external',
  provider_data_incomplete: 'external',
  changed_during_read: 'external',
  pr_not_open: 'agent',
  draft: 'agent',
  head_moved: 'agent',
  base_moved_since_verification: 'agent',
  checks_failed: 'agent',
  checks_pending: 'external',
  changes_requested: 'agent',
  unresolved_threads: 'agent',
  unanswered_bot_threads: 'agent',
  not_mergeable: 'agent',
  mergeability_pending: 'external',
  already_integrated: 'agent',
  required_check_coverage_missing: 'agent',
  required_check_coverage_policy_invalid: 'agent',
  generated_artifacts_policy_invalid: 'agent',
  generated_artifacts_conflict_outside: 'agent',
  generated_artifacts_mixed_without_rule: 'agent',
  generated_artifacts_command_failed: 'agent',
  generated_artifacts_timeout: 'agent',
  generated_artifacts_network_attempt: 'agent',
  generated_artifacts_diff_outside: 'agent',
  generated_artifacts_unpushed_regeneration: 'agent',
  generated_artifacts_unstable: 'agent',
  generated_artifacts_unavailable: 'external',
  stack_member: 'agent',
  stack_depth_exceeded: 'agent',
  stack_cycle: 'agent',
  stack_base_pr_missing: 'agent',
  stack_base_pr_not_open: 'agent',
  stack_foreign_pr: 'agent',
};

function push(blockers: MergeReadinessBlockerV1[], code: MergeReadinessBlockerCode, detail?: string): void {
  if (blockers.some((blocker) => blocker.code === code)) return;
  blockers.push(Object.freeze({ code, attention_owner: ATTENTION[code], ...(detail === undefined ? {} : { detail }) }));
}

function verdictAttentionOwner(blockers: readonly MergeReadinessBlockerV1[]): MergeReadinessVerdictAttentionOwner {
  if (blockers.some((blocker) => blocker.attention_owner === 'user')) return 'user';
  if (blockers.some((blocker) => blocker.attention_owner === 'agent')) return 'agent';
  if (blockers.some((blocker) => blocker.attention_owner === 'external')) return 'external';
  return 'none';
}

export function notStackMemberDetail(): MergeReadinessStackDetailV1 {
  return Object.freeze({ member: false, depth: 0, chain: Object.freeze([]), final_base_sha: null, status: 'not_member' });
}

/** A torn or unavailable read proves no chain. The observation blocker fails the verdict closed. */
export function unobservedStackDetail(): MergeReadinessStackDetailV1 {
  return Object.freeze({ member: false, depth: 0, chain: Object.freeze([]), final_base_sha: null, status: 'unobserved' });
}

/**
 * Deterministic projection over already-fenced observations. This function
 * performs no I/O and intentionally emits all applicable blockers in a stable
 * order so output remains usable for routing and tests.
 */
export function projectPullRequestMergeReadiness(input: PullRequestMergeReadinessInput): MergeReadinessVerdict {
  const blockers: MergeReadinessBlockerV1[] = [];
  let requiredCheckCoverage: RequiredCheckCoverageEvidenceV1 | null = null;
  if (input.provider !== null && !Array.isArray(input.provider.check_failures)) {
    push(blockers, 'provider_data_incomplete', 'provider check_failures is not an array');
  }
  const coverage = input.provider === null ? null : input.provider.required_check_coverage;
  if (input.provider !== null && (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)
    || !['absent', 'invalid', 'active'].includes(String(coverage.status)))) {
    push(blockers, 'provider_data_incomplete', 'provider required_check_coverage status is missing or unknown');
  }
  const generated = input.provider === null ? null : input.provider.generated_artifacts;
  if (input.provider !== null && (!generated || typeof generated !== 'object' || Array.isArray(generated)
    || !['absent', 'invalid', 'active'].includes(String(generated.status)))) {
    push(blockers, 'provider_data_incomplete', 'provider generated_artifacts status is missing or unknown');
  }
  const checkFailures = Array.isArray(input.provider?.check_failures) ? input.provider.check_failures : [];
  validateCheckFailureEvidenceList(
    checkFailures,
    input.expected_head_sha,
    input.expected_base_sha,
    (detail) => push(blockers, 'provider_data_incomplete', detail),
  );
  if (!isNonNullGitOid(input.expected_head_sha) || !isNonNullGitOid(input.expected_base_sha)) {
    push(blockers, 'provider_data_incomplete', 'expected head or base SHA is invalid');
  }
  let stack = unobservedStackDetail();
  if (input.observation === 'stable') {
    const observed = observedStack(input.stack, input.expected_head_sha, input.expected_base_sha);
    if (observed === null) push(blockers, 'provider_data_incomplete', 'observed stack chain is invalid');
    else stack = observed;
  }
  if (stack.member) {
    // Own-base evidence can never make a stack member ready. The member is
    // blocked even when its own checks pass and the chain is complete.
    push(blockers, 'stack_member');
    const failure = STACK_FAILURE_BLOCKERS[stack.status];
    if (failure !== undefined) push(blockers, failure);
  }
  if (input.integration_mode === 'ancestor' || input.integration_mode === 'absorbed') push(blockers, 'already_integrated');
  if (input.integration_mode === 'unavailable') push(blockers, 'provider_data_incomplete', 'integration mode is unavailable');
  if (input.observation === 'provider_unavailable') push(blockers, 'provider_unavailable', input.observation_detail);
  else if (input.observation === 'provider_data_incomplete') push(blockers, 'provider_data_incomplete', input.observation_detail);
  else if (input.observation === 'changed_during_read') push(blockers, 'changed_during_read');
  else if (input.provider === null && !stack.member) push(blockers, 'provider_unavailable');
  else if (input.provider !== null) {
    const provider = input.provider;
    if (provider.state !== 'OPEN') push(blockers, 'pr_not_open');
    if (provider.is_draft) push(blockers, 'draft');
    if (provider.head_sha !== input.expected_head_sha) push(blockers, 'head_moved');
    // The base is the PR's own baseRefOid, not the current default-branch tip: a
    // retarget or a new head moves it, while a base behind main needs no rebase.
    if (provider.base_sha !== input.expected_base_sha) {
      push(blockers, 'base_moved_since_verification',
        `--base ${input.expected_base_sha} is not the base the PR records (${provider.base_sha}); read baseRefOid again. If the PR was retargeted or its head changed, review that change. A base behind main is no reason for a rebase.`);
    }
    if (!isValidRollbackBoundary(provider.rollback_boundary, provider.base_sha, input.expected_base_sha)) {
      push(blockers, 'provider_data_incomplete', 'provider rollback_boundary is invalid or does not bind the expected base');
    }
    // GitHub owns review state; local review, lease and acceptance artifacts do not grant merge permission.
    if (provider.review_decision === 'CHANGES_REQUESTED') push(blockers, 'changes_requested');
    if (!Number.isSafeInteger(provider.unresolved_thread_count) || provider.unresolved_thread_count! < 0) {
      push(blockers, 'provider_data_incomplete', 'provider unresolved_thread_count is invalid');
    }
    else if (provider.unresolved_thread_count! > 0) push(blockers, 'unresolved_threads');
    if (!Number.isSafeInteger(provider.unanswered_bot_thread_count) || provider.unanswered_bot_thread_count < 0) {
      push(blockers, 'provider_data_incomplete', 'provider unanswered_bot_thread_count is invalid');
    }
    else if (provider.unanswered_bot_thread_count > 0) push(blockers, 'unanswered_bot_threads');
    if (provider.checks.length === 0) push(blockers, 'provider_data_incomplete', 'provider reported no required checks');
    if (provider.checks.some(check => check.bucket === 'pending')) push(blockers, 'checks_pending');
    if (provider.checks.some(check => check.bucket !== 'pass' && check.bucket !== 'pending')) push(blockers, 'checks_failed');
    // GitHub answers UNKNOWN while it recomputes mergeability, for example after the base moves.
    if (provider.mergeable === 'UNKNOWN') push(blockers, 'mergeability_pending');
    else if (provider.mergeable !== 'MERGEABLE') push(blockers, 'not_mergeable');
    if (coverage?.status === 'invalid') {
      push(blockers, 'required_check_coverage_policy_invalid',
        `required-check coverage policy is invalid: ${coverage.message}; fix publication.required_check_coverage in .ai/harness/policy.json on the base branch`);
    } else if (coverage?.status === 'active') {
      requiredCheckCoverage = buildRequiredCheckCoverageEvidence({
        head_sha: provider.head_sha,
        base_sha: provider.base_sha,
        policy: coverage.policy,
        changed_paths: coverage.changed_paths,
        observed_checks: coverage.observed_checks,
      });
      const failures = requiredCheckCoverageFailures(requiredCheckCoverage);
      if (failures.length > 0) {
        push(blockers, 'required_check_coverage_missing', failures.map((failure) => failure.message).join('; '));
      }
    }
    evaluateGeneratedArtifactsFacts(
      generated,
      provider.head_sha,
      provider.base_sha,
      input.expected_head_sha,
      input.expected_base_sha,
      (code, detail) => push(blockers, code, detail),
    );
  }
  return Object.freeze({
    ready: blockers.length === 0,
    expected_head_sha: input.expected_head_sha,
    expected_base_sha: input.expected_base_sha,
    integration_mode: input.integration_mode,
    attention_owner: verdictAttentionOwner(blockers),
    blockers: Object.freeze(blockers),
    check_failures: Object.freeze([...checkFailures]),
    required_check_coverage: requiredCheckCoverage,
    stack,
  });
}
