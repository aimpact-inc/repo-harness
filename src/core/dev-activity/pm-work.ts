// The work of one repository as the PM reads it with each message: what is open, what is in work and what landed.
import type { DevActivityItem, DevActivityPullRequest, DevActivitySnapshotV2 } from './types';

export interface PmIssue {
  readonly number: number;
  readonly title: string;
  readonly labels: readonly string[];
  readonly updated_at: string;
  readonly closed_at: string | null;
}

/** `null` when GitHub did not answer. `open` holds at most one page of 100. */
export interface PmIssues {
  readonly open: readonly PmIssue[];
  readonly closed: readonly PmIssue[];
}

const ROWS = 40;

const section = (title: string, rows: readonly string[], none: string): string =>
  [`${title}:`, ...(rows.length === 0 ? [none] : rows.slice(0, ROWS)), ...(rows.length > ROWS ? [`- and ${rows.length - ROWS} more`] : [])].join('\n');

function openRow(pr: DevActivityPullRequest): string {
  const facts = [
    pr.is_draft ? 'draft' : null, `checks ${pr.ci ?? 'unknown'}`,
    pr.review === 'none' ? null : pr.review.replaceAll('_', ' '), pr.merge_state === 'DIRTY' ? 'merge conflict' : null,
  ].filter(fact => fact !== null);
  return `- #${pr.number} ${pr.title} (${facts.join(', ')})`;
}

const minute = (time: string) => `${time.slice(0, 16)}Z`;

function issueRow({ number, title, labels, updated_at: updated, closed_at: closed }: PmIssue): string {
  return `- #${number} ${title}${labels.length === 0 ? '' : ` [${labels.join(', ')}]`} (${closed === null ? `changed ${minute(updated)}` : `closed ${minute(closed)}`})`;
}

/** A fact that cannot be read is named, never left out. */
export function pmWorkText(activity: DevActivitySnapshotV2, repositoryId: string, issues: PmIssues | null): string {
  const parts = issues === null ? ['Issues: not readable now.'] : [
    section('Open issues, last changed first', issues.open.map(issueRow), '- none'), section('Issues closed lately', issues.closed.map(issueRow), '- none'),
  ];
  const repository = activity.repositories.find(each => each.repository_id === repositoryId);
  if (repository === undefined) return [...parts, 'Pull requests and branches: not readable now.'].join('\n\n');
  const items = activity.items.filter(item => item.repository_id === repositoryId);
  const prs = (state: DevActivityPullRequest['state']) => items.flatMap(({ pull_request: pr }) => (pr?.state === state ? [pr] : []));
  const branches = items.filter((item: DevActivityItem) => item.pull_request === null);
  for (const { kind, status, reason } of repository.sources) {
    if (kind !== 'runtime' && status !== 'ok') parts.push(`${kind === 'git' ? 'Local branches' : 'Pull requests'}: not complete (${reason ?? status}).`);
  }
  parts.push(
    section('Open pull requests of the owner\'s account', prs('open').map(openRow), '- none'),
    section('Merged in the last days', prs('merged').sort((left, right) => (right.merged_at ?? '').localeCompare(left.merged_at ?? ''))
      .map(pr => `- #${pr.number} ${pr.title} (merged ${pr.merged_at === null ? 'at an unknown time' : minute(pr.merged_at)})`), '- none'),
    section('Local branches without a pull request', branches.map(({ branch, worktrees }) => `- ${branch}${worktrees.some(tree => tree.dirty) ? ' (uncommitted changes)' : ''}`), '- none'),
  );
  return parts.join('\n\n');
}
