// The work of one repository as the PM reads it with each message: what is open, what is in work and what landed.
import type { DevActivityItem, DevActivityPullRequest, DevActivitySnapshotV2 } from './types';

export interface PmIssue {
  readonly number: number;
  readonly title: string;
  readonly labels: readonly string[];
  readonly updated_at: string;
  readonly closed_at: string | null;
}

/** `null` when GitHub did not answer. */
export interface PmIssues {
  readonly open: readonly PmIssue[];
  /** GitHub has more open issues and pull requests than the one page that was read. */
  readonly more: boolean;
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
    section(`Open issues, last changed first${issues.more ? ', not all of them' : ''}`, issues.open.map(issueRow), issues.more ? '- none among the last changed' : '- none'), section('Issues closed lately', issues.closed.map(issueRow), '- none among the last changed'),
  ];
  parts.push(`Dev Activity cache observation: ${activity.collected_at ?? 'not observed'} (pull requests and branches).`);
  const repository = activity.repositories.find(each => each.repository_id === repositoryId);
  if (repository === undefined) return [...parts, 'Pull requests and branches: not readable now.'].join('\n\n');
  const items = activity.items.filter(item => item.repository_id === repositoryId);
  const prs = (state: DevActivityPullRequest['state']) => items.flatMap(({ pull_request: pr }) => (pr?.state === state ? [pr] : []));
  /** Null when the source is complete. */
  const fault = (kind: 'git' | 'github'): string | null => {
    const source = repository.sources.find(each => each.kind === kind);
    return source?.status === 'ok' ? null : source?.reason ?? source?.status ?? 'not read';
  };
  const [github, git] = [fault('github'), fault('git')];
  // Only a complete source can say "none". Rows of an incomplete one are shown as a part.
  const known = (title: string, rows: readonly string[], reason: string | null) =>
    reason === null ? section(title, rows, '- none') : rows.length === 0 ? `${title}: not known now (${reason}).` : section(`${title}, incomplete (${reason})`, rows, '');
  const branches = items.filter((item: DevActivityItem) => item.pull_request === null)
    .map(({ branch, worktrees }) => `- ${branch}${worktrees.some(tree => tree.dirty) ? ' (uncommitted changes)' : ''}`);
  parts.push(
    known('Open pull requests of the owner\'s account', prs('open').map(openRow), github),
    known('Merged in the last days', prs('merged').sort((left, right) => (right.merged_at ?? '').localeCompare(left.merged_at ?? ''))
      .map(pr => `- #${pr.number} ${pr.title} (merged ${pr.merged_at === null ? 'at an unknown time' : minute(pr.merged_at)})`), github),
    known(github === null ? 'Local branches without a pull request' : 'Local branches, some can have a pull request', branches, git),
  );
  return parts.join('\n\n');
}
