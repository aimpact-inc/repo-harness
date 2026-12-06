import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import {
  BOARD_PAGE,
  BOARD_PARENT_COMMENT_LIMIT,
  BOARD_SUB_ISSUE_PAGES,
  BoardSourceError,
  decodeRestIssue,
  decodeRestPrCandidateMeta,
  decodeRestRepairCandidates,
  decodeRestRepository,
  type BoardParentReadV1,
  type BoardPullRequestCandidateMetaV1,
} from '../../core/board/source';
import { ISSUE_TIMELINE_PAGE_SIZE, readIssueTimelinePages } from '../github/command';
import {
  BOARD_GH_CONCURRENCY,
  BoardCollectError,
  allSettledOrThrow,
  createConcurrencyLimiter,
  mapConcurrent,
  readGhJson,
  readGhJsonWith,
  readRestList,
  readRestListAsync,
  runGhAsync,
  type GhAsyncInput,
  type GhInput,
  type LeafGhAsync,
} from './collect-gh';
import {
  readBlockedBy,
  readBlockedByAsync,
  readKnownIssueComments,
  readKnownIssueCommentsAsync,
} from './collect-github';

function mergePrCandidateMeta(
  target: Map<number, BoardPullRequestCandidateMetaV1>,
  entry: BoardPullRequestCandidateMetaV1,
): void {
  const existing = target.get(entry.number);
  if (existing === undefined) {
    target.set(entry.number, entry);
    return;
  }
  const state = existing.state === 'open' || entry.state === 'open'
    ? 'open'
    : existing.state === 'closed' && entry.state === 'closed'
      ? 'closed'
      : null;
  const updated_at = existing.updated_at !== null && entry.updated_at !== null && existing.updated_at === entry.updated_at
    ? existing.updated_at
    : null;
  target.set(entry.number, { number: entry.number, state, updated_at });
}

function validateSubIssues(
  children: readonly ReturnType<typeof decodeRestIssue>[],
  expectedCount: number,
  parentNumber: number,
  repository: string,
): Map<number, string> {
  if (children.length !== expectedCount) throw new BoardSourceError('the sub-issue read does not match the parent count');
  const bodies = new Map<number, string>();
  for (const child of children) {
    const number = child.issue.number;
    if (bodies.has(number)) throw new BoardSourceError(`sub-issue #${number} is on more than one page`);
    if (child.parent?.number !== parentNumber || child.parent.repository.toLowerCase() !== repository.toLowerCase()) {
      throw new BoardSourceError(`sub-issue #${number} does not name the selected parent`);
    }
    bodies.set(number, child.body);
  }
  return bodies;
}

function readTimelinePullRequests(input: GhInput, repository: string, number: number): {
  readonly numbers: readonly number[];
  readonly meta: readonly BoardPullRequestCandidateMetaV1[];
} {
  const candidates = new Map<number, BoardPullRequestCandidateMetaV1>();
  const path = `repos/${repository}/issues/${number}/timeline`;
  for (const rows of readIssueTimelinePages(
    endpoint => readGhJson(input, ['api', '--hostname', 'github.com', endpoint]),
    path,
    message => { throw new BoardSourceError(message); },
  )) {
    for (const entry of decodeRestPrCandidateMeta(rows, repository)) mergePrCandidateMeta(candidates, entry);
  }
  const numbers = [...candidates.keys()].sort((left, right) => left - right);
  return { numbers, meta: numbers.map(candidate => candidates.get(candidate)!) };
}

async function readTimelinePullRequestsAsync(gh: LeafGhAsync, repository: string, number: number): Promise<{
  readonly numbers: readonly number[];
  readonly meta: readonly BoardPullRequestCandidateMetaV1[];
}> {
  const candidates = new Map<number, BoardPullRequestCandidateMetaV1>();
  const path = `repos/${repository}/issues/${number}/timeline`;
  for (let page = 1; ; page++) {
    const endpoint = `${path}?per_page=${ISSUE_TIMELINE_PAGE_SIZE}&page=${page}`;
    const rows = await readGhJsonWith(gh, ['api', '--hostname', 'github.com', endpoint]);
    if (!Array.isArray(rows)) throw new BoardSourceError(`${path} has no timeline event list`);
    for (const entry of decodeRestPrCandidateMeta(rows, repository)) mergePrCandidateMeta(candidates, entry);
    if (rows.length < ISSUE_TIMELINE_PAGE_SIZE) {
      const numbers = [...candidates.keys()].sort((left, right) => left - right);
      return { numbers, meta: numbers.map(candidate => candidates.get(candidate)!) };
    }
  }
}

export interface BoardParentCollectResult {
  readonly parent: BoardParentReadV1;
  readonly observed_at: string;
  readonly bodies: ReadonlyMap<number, string>;
  readonly candidate_meta: ReadonlyMap<number, BoardPullRequestCandidateMetaV1>;
}

export interface BoardParentSelection {
  readonly repository?: string;
  readonly parent: number;
  readonly now?: () => Date;
}

/** The parent, its sub-issues and their protocol evidence, via GitHub REST. */
export function readParent(input: GhInput & BoardParentSelection): BoardParentCollectResult {
  if (input.repository !== undefined && !GITHUB_REPOSITORY.test(input.repository)) throw new BoardCollectError('the GitHub repository is invalid');
  const observedAt = (input.now?.() ?? new Date()).toISOString();
  const get = (endpoint: string) => readGhJson(input, ['api', '--hostname', 'github.com', endpoint]);
  const repo = decodeRestRepository(get(`repos/${input.repository ?? '{owner}/{repo}'}`));
  const repository = repo.name_with_owner;
  if (input.repository !== undefined && input.repository.toLowerCase() !== repository.toLowerCase()) {
    throw new BoardSourceError(`repository is ${repository}, expected ${input.repository}`);
  }
  const issuePath = `repos/${repository}/issues/${input.parent}`;
  const root = decodeRestIssue(get(issuePath), repository, input.parent);
  const children = readRestList(input, `${issuePath}/sub_issues`, BOARD_PAGE.sub_issues, BOARD_SUB_ISSUE_PAGES)
    .map(row => decodeRestIssue(row, repository));
  const bodies = validateSubIssues(children, root.sub_issue_count, input.parent, repository);
  const parentComments = readKnownIssueComments(input, repository, input.parent, root.comment_count, BOARD_PARENT_COMMENT_LIMIT);
  const candidateMeta = new Map<number, BoardPullRequestCandidateMetaV1>();
  const subIssues = children.map(child => {
    const number = child.issue.number;
    const comments = readKnownIssueComments(input, repository, number, child.comment_count);
    const blocked_by = readBlockedBy(input, repository, number, child.blocker_count);
    const timeline = readTimelinePullRequests(input, repository, number);
    for (const entry of timeline.meta) mergePrCandidateMeta(candidateMeta, entry);
    return {
      ...child.issue,
      comments,
      blocked_by,
      pull_request_candidates: timeline.numbers,
    };
  });
  const search = encodeURIComponent(`repo:${repository} is:issue is:open in:title "CI repair"`);
  const repairs = decodeRestRepairCandidates(get(`search/issues?q=${search}&per_page=${BOARD_PAGE.repairs}`));
  const parent: BoardParentReadV1 = {
    repository: repo, parent: { ...root.issue, comments: parentComments }, sub_issues: subIssues, repair_candidates: repairs,
  };
  return { parent, observed_at: observedAt, bodies, candidate_meta: candidateMeta };
}

export async function readParentWithRunner(
  input: BoardParentSelection,
  gh: LeafGhAsync,
): Promise<BoardParentCollectResult> {
  if (input.repository !== undefined && !GITHUB_REPOSITORY.test(input.repository)) throw new BoardCollectError('the GitHub repository is invalid');
  const observedAt = (input.now?.() ?? new Date()).toISOString();
  const get = (endpoint: string) => readGhJsonWith(gh, ['api', '--hostname', 'github.com', endpoint]);
  const repo = decodeRestRepository(await get(`repos/${input.repository ?? '{owner}/{repo}'}`));
  const repository = repo.name_with_owner;
  if (input.repository !== undefined && input.repository.toLowerCase() !== repository.toLowerCase()) {
    throw new BoardSourceError(`repository is ${repository}, expected ${input.repository}`);
  }
  const issuePath = `repos/${repository}/issues/${input.parent}`;
  const search = encodeURIComponent(`repo:${repository} is:issue is:open in:title "CI repair"`);
  const [rawRoot, rawChildren, rawRepairs] = await allSettledOrThrow([
    get(issuePath),
    readRestListAsync(gh, `${issuePath}/sub_issues`, BOARD_PAGE.sub_issues, BOARD_SUB_ISSUE_PAGES),
    get(`search/issues?q=${search}&per_page=${BOARD_PAGE.repairs}`),
  ]);
  const root = decodeRestIssue(rawRoot, repository, input.parent);
  const children = rawChildren.map(row => decodeRestIssue(row, repository));
  const bodies = validateSubIssues(children, root.sub_issue_count, input.parent, repository);
  const repairs = decodeRestRepairCandidates(rawRepairs);
  const [parentComments, subResults] = await allSettledOrThrow([
    readKnownIssueCommentsAsync(gh, repository, input.parent, root.comment_count, BOARD_PARENT_COMMENT_LIMIT),
    mapConcurrent(children, BOARD_GH_CONCURRENCY, async child => {
      const number = child.issue.number;
      const [comments, blocked_by, timeline] = await allSettledOrThrow([
        readKnownIssueCommentsAsync(gh, repository, number, child.comment_count),
        readBlockedByAsync(gh, repository, number, child.blocker_count),
        readTimelinePullRequestsAsync(gh, repository, number),
      ]);
      return {
        subIssue: {
          ...child.issue,
          comments,
          blocked_by,
          pull_request_candidates: timeline.numbers,
        },
        meta: timeline.meta,
      };
    }),
  ]);
  const candidateMeta = new Map<number, BoardPullRequestCandidateMetaV1>();
  for (const result of subResults) {
    for (const entry of result.meta) mergePrCandidateMeta(candidateMeta, entry);
  }
  const parent: BoardParentReadV1 = {
    repository: repo,
    parent: { ...root.issue, comments: parentComments },
    sub_issues: subResults.map(result => result.subIssue),
    repair_candidates: repairs,
  };
  return { parent, observed_at: observedAt, bodies, candidate_meta: candidateMeta };
}

/** Async counterpart of `readParent`: reads independent sub-issue threads, blockers and timelines with bounded concurrency. */
export async function readParentAsync(input: GhAsyncInput & BoardParentSelection): Promise<BoardParentCollectResult> {
  const limiter = createConcurrencyLimiter(BOARD_GH_CONCURRENCY);
  return readParentWithRunner(input, args => limiter(() => runGhAsync(input, args)));
}
