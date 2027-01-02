import { type BoardPullRequestV1, type BoardV1 } from '../board-contract';
import { planRefusal, prHasCommentHold, requiredCheckDetail } from './merge';
import { boardPullRequestReviewRule } from './review-rules';

export type ReviewSkipReason = 'not_open' | 'draft' | 'ci_failed' | 'ci_unavailable' | 'accepted' | 'acceptance_unknown' | 'started' | 'launch_circuit_broken' | 'review_seat_unavailable' | 'plan_hold' | 'plan_unavailable' | 'merge_hold' | 'review_round_cap';

/** Pre-comment gate for review eligibility: shared by `runReview` (to avoid wasted comment reads) and `planReview`. */
export function reviewGateSkip(board: BoardV1, pr: BoardPullRequestV1): { readonly reason: ReviewSkipReason; readonly detail: string } | null {
  if (pr.state !== 'open') return { reason: 'not_open', detail: `the pull request is ${pr.state}` };
  const refused = planRefusal(board, pr);
  if (refused !== null) return refused;
  if (prHasCommentHold(board, pr)) return { reason: 'merge_hold', detail: 'the pull request or a linked issue has a merge hold' };
  const rule = boardPullRequestReviewRule(pr);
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
