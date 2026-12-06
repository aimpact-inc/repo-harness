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
  mergePrCandidateMeta,
  type BoardParentReadV1,
  type BoardPullRequestCandidateMetaV1,
} from '../../core/board/source';
import {
  decodeGraphqlParentPageMeta,
  decodeGraphqlParentRead,
  issueCommentsPreviousCursor,
  parentSubIssuesNextCursor,
  subIssueBlockedByNextCursor,
  subIssuePaginationNeeds,
  subIssueTimelinePreviousCursor,
} from '../../core/board/source-graphql';
import { isRecord } from '../../core/evidence/is-record';
import type { InstallProfile } from '../../core/skill-surface/plugin-manifest';
import { ISSUE_TIMELINE_PAGE_SIZE, readIssueTimelinePages } from '../github/command';
import { readRecordedInstallProfile } from '../host-config/install-state';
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
import {
  GRAPHQL_COMMENT_MAX_PAGES,
  GRAPHQL_COMMENT_PAGE_SIZE,
  GRAPHQL_CONNECTION_MAX_PAGES,
  ISSUE_BLOCKED_BY_QUERY,
  ISSUE_COMMENTS_QUERY,
  ISSUE_TIMELINE_QUERY,
  PARENT_QUERY,
  followCursorAsync,
  followCursorSync,
  hydrateCommentProvenance,
  hydrateCommentProvenanceAsync,
  runGraphql,
  runGraphqlAsync,
  type GraphqlVarSpec,
} from './collect-graphql';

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
  /** Serialized REST repository JSON (`{ id, node_id, full_name, default_branch }`) when `node_id` was observed. */
  readonly repository_rest_seed?: string;
}

export interface BoardParentSelection {
  readonly repository?: string;
  readonly parent: number;
  readonly now?: () => Date;
  /** Recorded host install profile (`local` -> GraphQL batching; `cloud` -> REST only). */
  readonly profile?: InstallProfile;
}

function repositoryRestSeed(repo: { readonly database_id: number; readonly name_with_owner: string; readonly default_branch: string }, nodeId: string | null): string | undefined {
  if (nodeId === null) return undefined;
  return JSON.stringify({ id: repo.database_id, node_id: nodeId, full_name: repo.name_with_owner, default_branch: repo.default_branch });
}

function parentQueryVars(repository: string | undefined, parentNumber: number, after?: string): GraphqlVarSpec[] {
  const vars: GraphqlVarSpec[] = repository === undefined
    ? [
      { key: 'owner', value: '{owner}', typed: true },
      { key: 'name', value: '{repo}', typed: true },
      { key: 'number', value: parentNumber, typed: true },
      { key: 'repairs', value: 'repo:{owner}/{repo} is:issue is:open in:title "CI repair"', typed: true },
    ]
    : (() => {
      const [owner, name] = repository.split('/') as [string, string];
      return [
        { key: 'owner', value: owner },
        { key: 'name', value: name },
        { key: 'number', value: parentNumber, typed: true },
        { key: 'repairs', value: `repo:${repository} is:issue is:open in:title "CI repair"` },
      ];
    })();
  if (after !== undefined) vars.push({ key: 'after', value: after });
  return vars;
}

function readParentGraphql(input: GhInput & BoardParentSelection, observedAt: string): BoardParentCollectResult {
  const firstPage = runGraphql(input, PARENT_QUERY, parentQueryVars(input.repository, input.parent));
  const meta = decodeGraphqlParentPageMeta(firstPage, input.repository);
  const repository = meta.name_with_owner;
  const [owner, name] = repository.split('/') as [string, string];
  const pages = followCursorSync(
    firstPage,
    parentSubIssuesNextCursor,
    cursor => runGraphql(input, PARENT_QUERY, parentQueryVars(repository, input.parent, cursor)),
    'subIssues',
    BOARD_PAGE.sub_issues,
    BOARD_SUB_ISSUE_PAGES,
  );
  const parentCommentPages = followCursorSync(
    firstPage,
    issueCommentsPreviousCursor,
    cursor => runGraphql(input, ISSUE_COMMENTS_QUERY, [
      { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: input.parent, typed: true }, { key: 'before', value: cursor },
    ]),
    `#${input.parent} comments`,
    GRAPHQL_COMMENT_PAGE_SIZE,
    GRAPHQL_COMMENT_MAX_PAGES,
  );
  const subIssueExtraComments = new Map<number, unknown[]>();
  const subIssueExtraBlockedBy = new Map<number, unknown[]>();
  const subIssueExtraTimelines = new Map<number, unknown[]>();
  for (let at = 0; at < pages.length; at += 1) {
    for (const need of subIssuePaginationNeeds(pages[at], at, repository)) {
      if (need.comments_cursor !== null) {
        const firstExtra = runGraphql(input, ISSUE_COMMENTS_QUERY, [
          { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'before', value: need.comments_cursor },
        ]);
        subIssueExtraComments.set(need.number, followCursorSync(
          firstExtra,
          issueCommentsPreviousCursor,
          cursor => runGraphql(input, ISSUE_COMMENTS_QUERY, [
            { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'before', value: cursor },
          ]),
          `#${need.number} comments`,
          GRAPHQL_COMMENT_PAGE_SIZE,
          GRAPHQL_COMMENT_MAX_PAGES,
        ));
      }
      if (need.blocked_by_cursor !== null) {
        const firstExtra = runGraphql(input, ISSUE_BLOCKED_BY_QUERY, [
          { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'after', value: need.blocked_by_cursor },
        ]);
        subIssueExtraBlockedBy.set(need.number, followCursorSync(
          firstExtra,
          subIssueBlockedByNextCursor,
          cursor => runGraphql(input, ISSUE_BLOCKED_BY_QUERY, [
            { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'after', value: cursor },
          ]),
          `#${need.number} blockedBy`,
          100,
          GRAPHQL_CONNECTION_MAX_PAGES,
        ));
      }
      if (need.timeline_cursor !== null) {
        const firstExtra = runGraphql(input, ISSUE_TIMELINE_QUERY, [
          { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'before', value: need.timeline_cursor },
        ]);
        subIssueExtraTimelines.set(need.number, followCursorSync(
          firstExtra,
          subIssueTimelinePreviousCursor,
          cursor => runGraphql(input, ISSUE_TIMELINE_QUERY, [
            { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'before', value: cursor },
          ]),
          `#${need.number} timeline`,
          100,
          GRAPHQL_CONNECTION_MAX_PAGES,
        ));
      }
    }
  }
  const decoded = decodeGraphqlParentRead({
    pages, parentCommentPages, subIssueExtraComments, subIssueExtraBlockedBy, subIssueExtraTimelines, expectedRepository: input.repository,
  });
  const parentComments = hydrateCommentProvenance(input, repository, decoded.parent.parent.number, decoded.parent.parent.comments);
  const subIssues = decoded.parent.sub_issues.map(sub => ({
    ...sub,
    comments: hydrateCommentProvenance(input, repository, sub.number, sub.comments),
  }));
  const parent: BoardParentReadV1 = {
    ...decoded.parent,
    parent: { ...decoded.parent.parent, comments: parentComments },
    sub_issues: subIssues,
  };
  const seed = repositoryRestSeed(parent.repository, decoded.repository_node_id);
  return {
    parent, observed_at: observedAt, bodies: decoded.bodies, candidate_meta: decoded.candidate_meta,
    ...(seed === undefined ? {} : { repository_rest_seed: seed }),
  };
}

async function readParentGraphqlAsync(
  input: BoardParentSelection,
  gh: LeafGhAsync,
  observedAt: string,
): Promise<BoardParentCollectResult> {
  const firstPage = await runGraphqlAsync(gh, PARENT_QUERY, parentQueryVars(input.repository, input.parent));
  const meta = decodeGraphqlParentPageMeta(firstPage, input.repository);
  const repository = meta.name_with_owner;
  const [owner, name] = repository.split('/') as [string, string];
  const [pages, parentCommentPages] = await allSettledOrThrow([
    followCursorAsync(
      firstPage,
      parentSubIssuesNextCursor,
      cursor => runGraphqlAsync(gh, PARENT_QUERY, parentQueryVars(repository, input.parent, cursor)),
      'subIssues',
      BOARD_PAGE.sub_issues,
      BOARD_SUB_ISSUE_PAGES,
    ),
    followCursorAsync(
      firstPage,
      issueCommentsPreviousCursor,
      cursor => runGraphqlAsync(gh, ISSUE_COMMENTS_QUERY, [
        { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: input.parent, typed: true }, { key: 'before', value: cursor },
      ]),
      `#${input.parent} comments`,
      GRAPHQL_COMMENT_PAGE_SIZE,
      GRAPHQL_COMMENT_MAX_PAGES,
    ),
  ]);
  const needs = pages.flatMap((page, at) => subIssuePaginationNeeds(page, at, repository));
  const subIssueExtraComments = new Map<number, unknown[]>();
  const subIssueExtraBlockedBy = new Map<number, unknown[]>();
  const subIssueExtraTimelines = new Map<number, unknown[]>();
  await mapConcurrent(
    needs.filter(need => need.comments_cursor !== null || need.blocked_by_cursor !== null || need.timeline_cursor !== null),
    BOARD_GH_CONCURRENCY,
    async (need) => {
      const [extraC, extraB, extraT] = await allSettledOrThrow([
        need.comments_cursor === null
          ? Promise.resolve(null)
          : runGraphqlAsync(gh, ISSUE_COMMENTS_QUERY, [
            { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'before', value: need.comments_cursor },
          ]).then(first => followCursorAsync(
            first,
            issueCommentsPreviousCursor,
            cursor => runGraphqlAsync(gh, ISSUE_COMMENTS_QUERY, [
              { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'before', value: cursor },
            ]),
            `#${need.number} comments`,
            GRAPHQL_COMMENT_PAGE_SIZE,
            GRAPHQL_COMMENT_MAX_PAGES,
          )),
        need.blocked_by_cursor === null
          ? Promise.resolve(null)
          : runGraphqlAsync(gh, ISSUE_BLOCKED_BY_QUERY, [
            { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'after', value: need.blocked_by_cursor },
          ]).then(first => followCursorAsync(
            first,
            subIssueBlockedByNextCursor,
            cursor => runGraphqlAsync(gh, ISSUE_BLOCKED_BY_QUERY, [
              { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'after', value: cursor },
            ]),
            `#${need.number} blockedBy`,
            100,
            GRAPHQL_CONNECTION_MAX_PAGES,
          )),
        need.timeline_cursor === null
          ? Promise.resolve(null)
          : runGraphqlAsync(gh, ISSUE_TIMELINE_QUERY, [
            { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'before', value: need.timeline_cursor },
          ]).then(first => followCursorAsync(
            first,
            subIssueTimelinePreviousCursor,
            cursor => runGraphqlAsync(gh, ISSUE_TIMELINE_QUERY, [
              { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'before', value: cursor },
            ]),
            `#${need.number} timeline`,
            100,
            GRAPHQL_CONNECTION_MAX_PAGES,
          )),
      ]);
      if (extraC !== null) subIssueExtraComments.set(need.number, extraC);
      if (extraB !== null) subIssueExtraBlockedBy.set(need.number, extraB);
      if (extraT !== null) subIssueExtraTimelines.set(need.number, extraT);
    },
  );
  const decoded = decodeGraphqlParentRead({
    pages, parentCommentPages, subIssueExtraComments, subIssueExtraBlockedBy, subIssueExtraTimelines, expectedRepository: input.repository,
  });
  const [parentComments, subIssues] = await allSettledOrThrow([
    hydrateCommentProvenanceAsync(gh, repository, decoded.parent.parent.number, decoded.parent.parent.comments),
    mapConcurrent(decoded.parent.sub_issues, BOARD_GH_CONCURRENCY, async sub => ({
      ...sub,
      comments: await hydrateCommentProvenanceAsync(gh, repository, sub.number, sub.comments),
    })),
  ]);
  const parent: BoardParentReadV1 = {
    ...decoded.parent,
    parent: { ...decoded.parent.parent, comments: parentComments },
    sub_issues: subIssues,
  };
  const seed = repositoryRestSeed(parent.repository, decoded.repository_node_id);
  return {
    parent, observed_at: observedAt, bodies: decoded.bodies, candidate_meta: decoded.candidate_meta,
    ...(seed === undefined ? {} : { repository_rest_seed: seed }),
  };
}

/** The parent, its sub-issues and their protocol evidence: GraphQL on `local`, REST on `cloud`, with no cross-path fallback. */
export function readParent(input: GhInput & BoardParentSelection): BoardParentCollectResult {
  if (input.repository !== undefined && !GITHUB_REPOSITORY.test(input.repository)) throw new BoardCollectError('the GitHub repository is invalid');
  const observedAt = (input.now?.() ?? new Date()).toISOString();
  const profile = input.profile ?? readRecordedInstallProfile(input.env);
  if (profile === 'local') return readParentGraphql(input, observedAt);
  const get = (endpoint: string) => readGhJson(input, ['api', '--hostname', 'github.com', endpoint]);
  const rawRepo = get(`repos/${input.repository ?? '{owner}/{repo}'}`);
  const repo = decodeRestRepository(rawRepo);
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
  const nodeId = isRecord(rawRepo) && typeof rawRepo.node_id === 'string' && rawRepo.node_id !== '' ? rawRepo.node_id : null;
  const seed = repositoryRestSeed(repo, nodeId);
  return {
    parent, observed_at: observedAt, bodies, candidate_meta: candidateMeta,
    ...(seed === undefined ? {} : { repository_rest_seed: seed }),
  };
}

export async function readParentWithRunner(
  input: BoardParentSelection & { readonly env?: NodeJS.ProcessEnv },
  gh: LeafGhAsync,
): Promise<BoardParentCollectResult> {
  if (input.repository !== undefined && !GITHUB_REPOSITORY.test(input.repository)) throw new BoardCollectError('the GitHub repository is invalid');
  const observedAt = (input.now?.() ?? new Date()).toISOString();
  const profile = input.profile ?? readRecordedInstallProfile(input.env);
  if (profile === 'local') return readParentGraphqlAsync(input, gh, observedAt);
  const get = (endpoint: string) => readGhJsonWith(gh, ['api', '--hostname', 'github.com', endpoint]);
  const rawRepo = await get(`repos/${input.repository ?? '{owner}/{repo}'}`);
  const repo = decodeRestRepository(rawRepo);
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
  const nodeId = isRecord(rawRepo) && typeof rawRepo.node_id === 'string' && rawRepo.node_id !== '' ? rawRepo.node_id : null;
  const seed = repositoryRestSeed(repo, nodeId);
  return {
    parent, observed_at: observedAt, bodies, candidate_meta: candidateMeta,
    ...(seed === undefined ? {} : { repository_rest_seed: seed }),
  };
}

/** Async counterpart of `readParent`: reads independent sub-issue threads, blockers and timelines with bounded concurrency. */
export async function readParentAsync(input: GhAsyncInput & BoardParentSelection): Promise<BoardParentCollectResult> {
  const limiter = createConcurrencyLimiter(BOARD_GH_CONCURRENCY);
  return readParentWithRunner(input, args => limiter(() => runGhAsync(input, args)));
}
