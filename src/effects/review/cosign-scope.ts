import { findCosignDecisionUrl, resolveCosignProposal } from '../../core/board/acceptance-gate/cosign-proposal';
import type { ReviewScopeCosignReader } from '../board/acceptance-gate/review';
import { replayCosign } from './cosign-collect';

/** Reuse the review's full REST thread. Only a current scope proposal needs a worktree or a local receipt. */
export const readScopeCosign: ReviewScopeCosignReader = ({ env, parent, worktree, ...source }) => {
  try {
    const proposal = resolveCosignProposal({ ...source, decision_url: findCosignDecisionUrl(source) });
    if (proposal.subject.kind !== 'scope_growth') return undefined;
    const verified = worktree();
    if ('refusal' in verified) return undefined;
    const result = replayCosign({ env, parent, worktree: verified.path, proposal });
    if (result.status === 'completed' && result.receipt.request.review.mode === 'standalone'
      && result.receipt.answer.verdict === 'COSIGNED') return result.receipt;
  } catch {
    // Missing, stale or unreadable evidence leaves the ordinary scope refusal in force.
    return undefined;
  }
};
