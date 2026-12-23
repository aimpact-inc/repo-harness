import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { architecturePort, isArchitectureUnavailable, type ArchctxProviderOptions } from '../../../core/architecture/contracts';
import { bodyLinks } from '../../../core/board/board-contract';
import {
  clusterIssues,
  extractIssueTargetPaths,
  type BoardClusterV1,
  type ClusterIssue,
  type ClusterPathOwner,
  type OwnershipStatus,
} from '../../../core/board/seats-dispatch/cluster';
import {
  BoardSourceError,
  issueClaim,
  type BoardCommentPageV1,
  type BoardSubIssueReadV1,
} from '../../../core/board/source';
import { normalizeCapabilityPath } from '../../../core/capabilities/registry';
import { BOARD_GH_CONCURRENCY, BoardCollectError, mapConcurrent, runGhAsync, type GhInput, type LeafGhAsync } from '../collect-gh';
import { readBlockedBy, readIssueCommentsAsync, readOpenPullRequests } from '../github-reads';
import { readParent } from '../collect-parent';
import { readPullRequests } from './collect-pull-requests';
import { readBoardOpenIssues } from './parents';

const OPEN_ISSUE_LIMIT = 500;

interface ClusterSourceIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly blocked_by: BoardSubIssueReadV1['blocked_by'];
  readonly comments: BoardCommentPageV1;
}

function addLinkedIssues(linked: Set<number>, repository: string, body: string): void {
  const { closes, refs } = bodyLinks(repository, body);
  for (const issue of [...closes, ...refs]) linked.add(issue);
}

function projectIssue(issue: ClusterSourceIssue, linked: ReadonlySet<number>): ClusterIssue {
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body,
    labels: issue.labels,
    blocked_by: issue.blocked_by.filter(blocker => blocker.state === 'open').map(blocker => blocker.number),
    // An unread claim can still hold the issue. Dispatch also withholds it.
    in_flight: linked.has(issue.number) || issueClaim(issue.comments, issue.number).status !== 'none',
  };
}

async function collectOpen(input: GhInput): Promise<{ issues: ClusterIssue[]; truncated: boolean }> {
  const { issues: read } = readBoardOpenIssues(input);
  const repository = read.repository.name_with_owner;
  const linked = new Set<number>();
  const ordered = [...read.issues].sort((left, right) => left.created_at.localeCompare(right.created_at) || left.number - right.number);
  const candidates = ordered.slice(0, OPEN_ISSUE_LIMIT).filter(issue => issue.parent_number == null && issue.sub_issues.total === 0);
  if (candidates.length > 0) {
    for (const pr of readOpenPullRequests(input, repository)) addLinkedIssues(linked, repository, pr.body);
  }
  const gh: LeafGhAsync = args => runGhAsync(input, args);
  const issues = await mapConcurrent(candidates, BOARD_GH_CONCURRENCY, async issue => {
    if (issue.blocker_count === undefined || issue.labels === undefined || issue.body === undefined) {
      throw new BoardSourceError(`issue #${issue.number} metadata is incomplete`);
    }
    return projectIssue({ ...issue, body: issue.body, labels: issue.labels,
      blocked_by: await readBlockedBy(gh, repository, issue.number, issue.blocker_count),
      comments: await readIssueCommentsAsync(gh, repository, issue.number),
    }, linked);
  });
  return { issues, truncated: ordered.length > OPEN_ISSUE_LIMIT };
}

async function collectParentIssues(input: GhInput & { readonly parent: number }): Promise<ClusterIssue[]> {
  const { parent, bodies } = await readParent(input);
  const repository = parent.repository.name_with_owner;
  const [owner, name] = repository.split('/') as [string, string];
  const candidates = [...new Set(parent.sub_issues.flatMap(issue => issue.pull_request_candidates))];
  const linked = new Set<number>();
  for (const pr of await readPullRequests(input, owner, name, candidates)) {
    if (pr.state === 'open') addLinkedIssues(linked, repository, pr.body);
  }
  return parent.sub_issues
    .filter(issue => issue.state === 'open')
    .map(issue => projectIssue({ ...issue, body: bodies.get(issue.number) ?? '' }, linked));
}

function resolveClusterPathOwners(
  repoRoot: string,
  issues: readonly ClusterIssue[],
  archctx?: ArchctxProviderOptions,
): { readonly ownership_status: OwnershipStatus; readonly path_owners: ClusterPathOwner[] } {
  const candidates = [...new Set(issues.flatMap(issue => extractIssueTargetPaths(issue.body ?? '')))].sort();
  const existing = candidates.filter(path => existsSync(join(repoRoot, path)));
  if (existing.length === 0) {
    const display = architecturePort('display');
    return isArchitectureUnavailable(display)
      ? { ownership_status: 'unavailable', path_owners: [] }
      : { ownership_status: 'observed', path_owners: [] };
  }
  const display = architecturePort('display');
  if (isArchitectureUnavailable(display)) return { ownership_status: 'unavailable', path_owners: [] };
  let read;
  try {
    read = display.pathOwners(repoRoot, existing, archctx);
  } catch {
    return { ownership_status: 'unavailable', path_owners: [] };
  }
  if (read.status === 'failed') return { ownership_status: 'unavailable', path_owners: [] };
  const { resolution } = read;
  const fault = resolution.diagnostics.find(diagnostic => diagnostic.code !== 'AMBIGUOUS_MATCH');
  if (fault !== undefined) return { ownership_status: 'unavailable', path_owners: [] };
  const owners = new Map<string, ClusterPathOwner>();
  for (const match of resolution.matches) owners.set(match.filePath, { path: match.filePath, status: 'owned', capability: match.prefix });
  for (const path of resolution.unmappedPaths) owners.set(path, { path, status: 'unowned' });
  for (const diagnostic of resolution.diagnostics) owners.set(diagnostic.path, { path: diagnostic.path, status: 'ambiguous' });
  const resolvedOwners = existing.flatMap(path => {
    const entry = owners.get(normalizeCapabilityPath(path, repoRoot));
    return entry === undefined ? [] : [{ ...entry, path }];
  });
  return { ownership_status: 'observed', path_owners: resolvedOwners };
}

export async function collectBoardCluster(input: GhInput & {
  readonly parent: number | null;
  readonly max_size?: number;
  readonly include_loose?: boolean;
  readonly archctx?: ArchctxProviderOptions;
}): Promise<BoardClusterV1> {
  const { parent: parentNumber, max_size, include_loose = false, archctx } = input;
  if (parentNumber === null && include_loose) {
    throw new BoardCollectError('--include-loose requires --parent <issue number>');
  }
  if (parentNumber === null) {
    const { issues, truncated } = await collectOpen(input);
    const { ownership_status, path_owners } = resolveClusterPathOwners(input.repo_root, issues, archctx);
    return clusterIssues({ issues, max_size, scope: { mode: 'open', parent: null, truncated }, ownership_status, path_owners });
  }
  const parentIssues = await collectParentIssues({ ...input, parent: parentNumber });
  let issues = parentIssues;
  let truncated = false;
  if (include_loose) {
    const open = await collectOpen(input);
    truncated = open.truncated;
    const seen = new Set(parentIssues.map(issue => issue.number));
    issues = [...parentIssues, ...open.issues.filter(issue => !seen.has(issue.number))];
  }
  const { ownership_status, path_owners } = resolveClusterPathOwners(input.repo_root, issues, archctx);
  return clusterIssues({
    issues,
    max_size,
    scope: { mode: 'parent', parent: parentNumber, ...(include_loose ? { include_loose: true } : {}), truncated },
    ownership_status,
    path_owners,
  });
}
