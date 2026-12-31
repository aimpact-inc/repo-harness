import { canonicalize } from '../../core/evidence/canonical-json';
import { requiredCheck, reviewFail, parseReviewComments } from '../../core/board/acceptance-gate/review-rules';
import type { BoardRequiredContextsV1 } from '../../core/board/board-contract';
import type { BoardPullRequestReadV1 } from '../../core/board/source';
import type { PmWorkInput } from '../../core/board/mailbox';
import { pmCheckEvidence, pmReviewMatchesProject } from '../../core/board/pm-work-observation';
import { isRecord } from '../../core/evidence/is-record';
import { readBaseProtection } from '../board/board-snapshot/collect-github';
import { readPullRequestsWithRunner } from '../board/board-snapshot/collect-pull-requests';
import type { LeafGhAsync } from '../board/collect-gh';

export type PmWorkRecheck = 'same' | 'changed' | 'unavailable' | 'obsolete';

/** Use the same check and review semantics as BBS; partial comments or unknown protection cannot prove a disposition. */
export function comparePmWorkFact(work: PmWorkInput, github: string, read: BoardPullRequestReadV1, protection: BoardRequiredContextsV1 | null): PmWorkRecheck {
  if (read.number !== work.pr || read.url.toLowerCase() !== `https://github.com/${github}/pull/${work.pr}`.toLowerCase()) return 'unavailable';
  if (read.state !== 'open' || read.is_draft || read.head_sha !== work.head_sha) return 'obsolete';
  if (work.fact === 'review_failed') {
    if (!pmReviewMatchesProject(work.evidence.url, github, work.pr) || read.comments.truncated) return 'unavailable';
    const current = reviewFail(read, parseReviewComments(read.comments));
    return current !== null && canonicalize(current) === canonicalize(work.evidence) ? 'same' : 'changed';
  }
  if (protection === null || protection.status !== 'observed' || protection.contexts.length === 0) return 'unavailable';
  try {
    const check = requiredCheck(read, protection);
    if (check.status === 'unavailable') return 'unavailable';
    if (check.status !== 'success' && check.status !== 'failure') return 'changed';
    const fact = check.status === 'success' ? 'checks_green' : 'checks_failed';
    return fact === work.fact && canonicalize(pmCheckEvidence(check)) === canonicalize(work.evidence) ? 'same' : 'changed';
  } catch { return 'unavailable'; }
}

/** No second watcher or external effect. Reuse the existing PR collector, then check the identity again. */
export async function recheckPmWorkFact(work: PmWorkInput, github: string, gh: LeafGhAsync, env: NodeJS.ProcessEnv): Promise<PmWorkRecheck> {
  try {
    const [owner, name] = github.split('/');
    if (!owner || !name) return 'unavailable';
    const reads = await readPullRequestsWithRunner(gh, owner, name, [work.pr], { env });
    if (reads.length !== 1 || !reads[0]) return 'unavailable';
    const read = reads[0];
    const protection = work.fact === 'review_failed' ? null : (await readBaseProtection(gh, github, read.base_ref)).contexts;
    const result = comparePmWorkFact(work, github, read, protection);
    if (result === 'unavailable' || result === 'obsolete') return result;
    const last = await gh(['api', '--hostname', 'github.com', `repos/${github}/pulls/${work.pr}`, '--jq', '{number,state,draft,head:.head.sha,base:.base.sha,base_ref:.base.ref,url:.html_url}']);
    if (last.status !== 0) return 'unavailable';
    const identity: unknown = JSON.parse(last.stdout);
    if (!isRecord(identity) || identity.number !== work.pr || identity.url !== read.url || typeof identity.state !== 'string' || typeof identity.draft !== 'boolean'
      || typeof identity.head !== 'string' || typeof identity.base !== 'string' || typeof identity.base_ref !== 'string') return 'unavailable';
    if (identity.state !== 'open' || identity.draft || identity.head !== work.head_sha) return 'obsolete';
    if (identity.base !== read.base_sha || identity.base_ref !== read.base_ref) return 'unavailable';
    return result;
  } catch { return 'unavailable'; }
}
