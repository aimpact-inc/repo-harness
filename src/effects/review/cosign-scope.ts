import { findCosignDecisionUrl, resolveCosignProposal } from '../../core/board/acceptance-gate/cosign-proposal';
import { cosignSubjectDigest, type CosignSubjectV1 } from '../../core/review/cosign';
import type { ReviewScopeCosignReader } from '../board/acceptance-gate/review';
import { mailboxClientRequest } from '../board/mailbox-client';
import { decodeMailboxCosignReply, type MailboxCosignRequest } from '../board/mailbox-cosign';
import { isSeatContext } from '../board/supervisor-start';
import { seatMailboxKey } from '../seat-mailbox-key';
import { replayCosign, type CosignReplayInput } from './cosign-collect';
import type { CosignParentV1 } from './cosign-store';

/** A review can already hold the lock. Replay only the pinned standalone receipt and return its digest. */
export function replayScopeCosign(input: CosignReplayInput): string | undefined {
  if (input.proposal.subject.kind !== 'scope_growth') return undefined;
  const result = replayCosign(input);
  if (result.status !== 'completed' || result.receipt.request.review.mode !== 'standalone'
    || result.receipt.answer.verdict !== 'COSIGNED') return undefined;
  return result.receipt.request.subject_sha256;
}

function supervisorVerifiedScope(env: NodeJS.ProcessEnv, { parent, parent_repository }: CosignParentV1, subject: CosignSubjectV1): boolean {
  const key = seatMailboxKey();
  if (key === null) return false;
  const subject_sha256 = cosignSubjectDigest(subject);
  const request = {
    action: 'scope', parent, parent_repository, pr: subject.pr, decision_url: subject.decision.url, head_sha: subject.head_sha, subject_sha256,
  } satisfies MailboxCosignRequest;
  // The Supervisor reads the live board and thread before replaying the recorded session.
  const response = mailboxClientRequest(env, key, { op: 'board_cosign', ...request }, { timeoutMs: 30_000 });
  return response.ok && decodeMailboxCosignReply(request, response.result)?.kind === 'scope';
}

/** Both paths use the subject resolved from the review's own full REST thread. */
export const readScopeCosign: ReviewScopeCosignReader = ({ env, parent, parent_repository, worktree, ...source }) => {
  try {
    const proposal = resolveCosignProposal({ ...source, decision_url: findCosignDecisionUrl(source) });
    const { subject } = proposal;
    if (subject.kind !== 'scope_growth') return undefined;
    if (isSeatContext(env)) {
      if (!supervisorVerifiedScope(env, { parent, parent_repository }, subject)) return undefined;
    } else {
      const verified = worktree();
      if ('refusal' in verified || !replayScopeCosign({ env, parent, parent_repository, worktree: verified.path, proposal })) return undefined;
    }
    return { request: { subject }, answer: { verdict: 'COSIGNED' } };
  } catch {
    // Missing, stale or unreadable evidence leaves the ordinary scope refusal in force.
    return undefined;
  }
};
