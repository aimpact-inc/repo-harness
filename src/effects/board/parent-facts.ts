import { projectOwnerInbox, type OwnerInboxItemV1 } from '../../core/board/attention-inbox/owner-inbox';
import type { BoardV1 } from '../../core/board/board-contract';
import type { BoardCommentPageV1, BoardParentReadV1, BoardPullRequestReadV1 } from '../../core/board/source';

/** Facts of one parent read. They hold no issue, comment or pull request text. */
export interface BbsParentFactsV1 {
  /** The open sub-issues. A missing row or null tags are unknown; an empty list is an issue without tags. */
  readonly issues: readonly { readonly issue: number; readonly tags: readonly string[] | null }[];
  readonly owner_waits: readonly Pick<OwnerInboxItemV1, 'parent' | 'target_kind' | 'target_number' | 'category' | 'url'>[];
  /** False when an unread comment or plan can hold another wait. */
  readonly waits_complete: boolean;
  /** Whether `items` of the board holds every sub-issue. */
  readonly issues_complete: boolean;
  /** Whether `pull_requests` of the board holds the pull requests of every sub-issue. */
  readonly merges_complete: boolean;
}

export type ProjectBbsTags = (body: string) => readonly string[];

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
}, projectTags: ProjectBbsTags): BbsParentFactsV1 | null {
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
    issues: openIssues.map(({ number }) => {
      const body = bodies.get(number);
      return { issue: number, tags: body === undefined ? null : projectTags(body) };
    }),
    owner_waits: inbox.items.map(item => ({
      parent: item.parent, target_kind: item.target_kind, target_number: item.target_number, category: item.category, url: item.url,
    })),
    waits_complete: complete && (threads.length === 0
      || (board.plan.status !== 'unavailable' && threads.every(thread => !thread.comments.truncated))),
    issues_complete: complete,
    merges_complete: complete,
  };
}
