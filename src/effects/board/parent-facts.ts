import { projectOwnerInbox } from '../../core/board/attention-inbox/owner-inbox';
import { BbsError, projectBbsTags, type BbsParentFactsV1 } from '../../core/board/bbs';
import type { BoardV1 } from '../../core/board/board-contract';
import type { BoardCommentPageV1, BoardParentReadV1, BoardPullRequestReadV1 } from '../../core/board/source';

function issueTags(body: string | undefined): readonly string[] | null {
  if (body === undefined) return null;
  try {
    return projectBbsTags(body);
  } catch (error) {
    if (error instanceof BbsError && error.code === 'bbs_limit') return null;
    throw error;
  }
}

/**
 * Projects the facts of one completed board read. That read fails on a missing sub-issue, timeline or pull request
 * page, so only a sub-issue of another repository leaves the membership incomplete. A parent of another repository
 * gives null: comment threads are keyed by number, and its number can name an issue of the board repository.
 */
export function projectParentFacts(read: {
  readonly board: BoardV1;
  readonly parent: BoardParentReadV1;
  /** The bodies of the sub-issues, by number. */
  readonly bodies: ReadonlyMap<number, string>;
  readonly pull_requests: readonly BoardPullRequestReadV1[];
}): BbsParentFactsV1 | null {
  const { board, parent, bodies } = read;
  if (parent.parent_repository !== undefined) return null;
  const openIssues = parent.sub_issues.filter(issue => issue.state === 'open');
  const linked = new Set(board.pull_requests.map(pr => pr.number));
  // A closed parent has no owner waits.
  const threads = parent.parent.state !== 'open' ? [] : [
    parent.parent, ...openIssues, ...read.pull_requests.filter(pr => pr.state === 'open' && linked.has(pr.number)),
  ];
  const comments = new Map<number, BoardCommentPageV1>(threads.map(thread => [thread.number, thread.comments]));
  const inbox = projectOwnerInbox({ observed_at: board.observed_at, repository: board.repository, boards: [{ board, comments }] });
  const complete = parent.foreign_sub_issues === undefined;
  return {
    issues: openIssues.map(({ number }) => ({ issue: number, tags: issueTags(bodies.get(number)) })),
    owner_waits: inbox.items.map(item => ({
      parent: item.parent, target_kind: item.target_kind, target_number: item.target_number, category: item.category, url: item.url,
      created_at: item.created_at,
    })),
    waits_complete: complete && (threads.length === 0
      || (board.plan.status !== 'unavailable' && threads.every(thread => !thread.comments.truncated))),
    issues_complete: complete,
    merges_complete: complete,
  };
}
