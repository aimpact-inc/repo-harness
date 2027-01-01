import { isParentLink, type BoardPullRequestV1, type BoardV1 } from '../board-contract';
import { extractIssueScopePaths } from '../seats-dispatch/cluster';
import { pathHighHits, pathHighTierHits } from './hazards';
import { planRefusal, prHasCommentHold, requiredCheckDetail } from './merge';
import { boardPullRequestReviewRule } from './review-rules';
import { protectedPathMatches } from '../../publication/required-check-coverage';

export type ReviewSkipReason = 'not_open' | 'draft' | 'ci_failed' | 'ci_unavailable' | 'accepted' | 'acceptance_unknown' | 'scope_growth' | 'evidence_unavailable' | 'started' | 'launch_circuit_broken' | 'review_seat_unavailable' | 'plan_hold' | 'plan_unavailable' | 'merge_hold' | 'review_round_cap';

/** Rejects unlisted high-risk paths unless every linked issue body names them or all required evidence is observed. */
export function checkScopeGrowth(
  board: BoardV1,
  pr: BoardPullRequestV1,
): { readonly reason: ReviewSkipReason; readonly detail: string } | null {
  if (pr.files === null) {
    return { reason: 'evidence_unavailable', detail: 'PR file list is incomplete, so high-risk path boundaries cannot be verified' };
  }
  if (pr.rename_sources === null) {
    return { reason: 'evidence_unavailable', detail: 'PR rename sources could not be observed, so high-risk path boundaries cannot be verified' };
  }
  if (board.review_i3_paths === null) {
    return { reason: 'evidence_unavailable', detail: 'review.i3_paths policy is unreadable or invalid' };
  }

  const allPaths = [...new Set([...pr.files, ...(pr.rename_sources ?? [])])];
  const i3 = board.review_i3_paths ?? [];
  const highHits = [...pathHighHits(allPaths), ...pathHighTierHits(allPaths, i3, pr.cleared_hazard_paths)];
  if (highHits.length === 0) return null;

  const namedPaths = new Set<string>();
  const scopeIssueNumbers = pr.closes.length > 0
    ? [...new Set(pr.closes)]
    : [...new Set(pr.refs.filter(number => board.parent === undefined || !isParentLink(board.parent, number)))];

  for (const issueNumber of scopeIssueNumbers) {
    const bodyState = board.issue_bodies?.[String(issueNumber)];
    if (bodyState?.status !== 'observed') {
      return {
        reason: 'evidence_unavailable',
        detail: `cannot verify high-risk path ${highHits[0]!.path} against unavailable linked issue body`,
      };
    }
    for (const cited of extractIssueScopePaths(bodyState.body)) namedPaths.add(cited);
  }

  const hitSignalsByPath = new Map<string, Set<string>>();
  for (const hit of highHits) {
    const set = hitSignalsByPath.get(hit.path) ?? new Set<string>();
    set.add(hit.signal);
    hitSignalsByPath.set(hit.path, set);
  }
  const namedGlobs = [...namedPaths].filter(entry => entry.includes('*') && entry.includes('/'));
  const violations: { readonly path: string; readonly signals: readonly string[] }[] = [];
  for (const [hitPath, signals] of hitSignalsByPath) {
    if (!namedPaths.has(hitPath) && !namedGlobs.some(glob => protectedPathMatches(glob, hitPath))) {
      violations.push({ path: hitPath, signals: [...signals] });
    }
  }

  if (violations.length === 0) return null;

  const summary = violations
    .map(v => `unlisted high-risk path ${v.path} (${v.signals.join(', ')})`)
    .join('; ');
  return {
    reason: 'scope_growth',
    detail: `PR scope exceeds linked issue boundaries: ${summary}`,
  };
}

/** Pre-comment gate for review eligibility: shared by `runReview` (to avoid wasted comment reads) and `planReview`. */
export function reviewGateSkip(board: BoardV1, pr: BoardPullRequestV1): { readonly reason: ReviewSkipReason; readonly detail: string } | null {
  if (pr.state !== 'open') return { reason: 'not_open', detail: `the pull request is ${pr.state}` };
  const refused = planRefusal(board, pr);
  if (refused !== null) return refused;
  if (prHasCommentHold(board, pr)) return { reason: 'merge_hold', detail: 'the pull request or a linked issue has a merge hold' };
  const rule = boardPullRequestReviewRule(pr, board.autopilot);
  if (pr.acceptance.status === 'accepted'
    && pr.review_fail === null
    && (pr.acceptance.via !== 'tier_low' || rule === 'none')) {
    return { reason: 'accepted', detail: `an acceptance covers ${pr.head_sha}` };
  }
  if (pr.acceptance.status === 'unknown') return { reason: 'acceptance_unknown', detail: pr.acceptance.reason };
  if (pr.is_draft) return { reason: 'draft', detail: 'review requires a ready pull request' };
  // Review and CI run at the same time; the merge still needs both. GitHub creates the check run of
  // `Required / CI` only after the jobs that it needs, so a running CI reads as `missing`.
  // The joined status reads `missing` or `pending` before `failure`, so read each context too.
  const check = pr.required_check;
  if (check.status === 'unavailable') return { reason: 'ci_unavailable', detail: requiredCheckDetail(check) };
  if (check.status === 'failure' || check.contexts.some(context => context.status === 'failure')) return { reason: 'ci_failed', detail: requiredCheckDetail(check) };
  return null;
}
