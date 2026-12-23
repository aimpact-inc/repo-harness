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
  decodeRestSubIssueMember,
  mergePrCandidateMeta,
  type BoardForeignSubIssueV1,
  type BoardParentReadV1,
  type BoardPullRequestCandidateMetaV1,
  type BoardRepositoryReadV1,
} from '../../core/board/source';
import {
  decodeGraphqlParentPageMeta,
  decodeGraphqlParentRead,
  issueCommentsPreviousCursor,
  parentSubIssuesNextCursor,
  subIssueBlockedByNextCursor,
  subIssueMembersIn,
  subIssuePaginationNeeds,
  withSubIssueEvidence,
  subIssueTimelinePreviousCursor,
} from '../../core/board/source-graphql';
import { isRecord } from '../../core/evidence/is-record';
import type { InstallProfile } from '../../core/skill-surface/plugin-manifest';
import { ISSUE_TIMELINE_PAGE_SIZE } from '../github/command';
import { readRecordedInstallProfile } from '../host-config/install-state';
import {
  BOARD_GH_CONCURRENCY,
  BoardCollectError,
  allSettledOrThrow,
  createConcurrencyLimiter,
  mapConcurrent,
  readGhJsonWith,
  readRestListAsync,
  runGhAsync,
  type GhAsyncInput,
  type LeafGhAsync,
} from './collect-gh';
import {
  readBlockedBy,
  readKnownIssueComments,
} from './github-reads';
import {
  GRAPHQL_COMMENT_MAX_PAGES,
  GRAPHQL_COMMENT_PAGE_SIZE,
  GRAPHQL_CONNECTION_MAX_PAGES,
  ISSUE_BLOCKED_BY_QUERY,
  ISSUE_COMMENTS_QUERY,
  ISSUE_TIMELINE_QUERY,
  subIssueEvidenceQuery,
  PARENT_MEMBERS_QUERY,
  PARENT_QUERY,
  followCursor,
  hydrateCommentProvenance,
  runGraphql,
  type GraphqlVarSpec,
} from './collect-graphql';

/**
 * Sub-issues are keyed by repository and number: a cross-repository parent can have two sub-issues with one number.
 * Only a repository-qualified read (`keepForeign`) keeps a sub-issue outside the board repository; otherwise it refuses the read.
 */
function partitionSubIssues(
  values: readonly unknown[],
  expectedCount: number,
  parentNumber: number,
  parentRepository: string,
  repository: string,
  keepForeign: boolean,
): { readonly children: readonly ReturnType<typeof decodeRestIssue>[]; readonly bodies: Map<number, string>; readonly foreign: readonly BoardForeignSubIssueV1[] } {
  if (values.length !== expectedCount) throw new BoardSourceError('the sub-issue read does not match the parent count');
  const seen = new Set<string>();
  const children: ReturnType<typeof decodeRestIssue>[] = [];
  const bodies = new Map<number, string>();
  const foreign: BoardForeignSubIssueV1[] = [];
  for (const value of values) {
    const row = decodeRestSubIssueMember(value);
    const { number, title, url, state } = row.issue;
    const key = `${row.repository.toLowerCase()}#${number}`;
    if (seen.has(key)) throw new BoardSourceError(`sub-issue ${row.repository}#${number} is on more than one page`);
    seen.add(key);
    if (row.parent?.number !== parentNumber || row.parent.repository.toLowerCase() !== parentRepository.toLowerCase()) {
      throw new BoardSourceError(`sub-issue ${row.repository}#${number} does not name the selected parent`);
    }
    if (row.repository.toLowerCase() !== repository.toLowerCase()) {
      if (!keepForeign) throw new BoardSourceError(`sub-issue #${number} in ${row.repository} does not match repository ${repository}`);
      foreign.push(Object.freeze({ repository: row.repository, number, title, url, state }));
      continue;
    }
    const child = decodeRestIssue(value, repository, number);
    children.push(child);
    bodies.set(number, child.body);
  }
  return { children, bodies, foreign };
}

/** The fields that a parent issue outside the board repository adds to the read. */
function crossRepositoryFields(parentRepository: string, repository: string, foreign: readonly BoardForeignSubIssueV1[]) {
  return {
    ...(parentRepository.toLowerCase() === repository.toLowerCase() ? {} : { parent_repository: parentRepository }),
    ...(foreign.length === 0 ? {} : { foreign_sub_issues: Object.freeze([...foreign]) }),
  };
}

/** The board repository of a repository-qualified read: the current repository, or `selection.repository`. */
function homeRepository(raw: unknown, expected: string | undefined): { readonly repo: BoardRepositoryReadV1; readonly node_id: string | null } {
  const repo = decodeRestRepository(raw);
  if (expected !== undefined && expected.toLowerCase() !== repo.name_with_owner.toLowerCase()) {
    throw new BoardSourceError(`repository is ${repo.name_with_owner}, expected ${expected}`);
  }
  const nodeId = isRecord(raw) && typeof raw.node_id === 'string' && raw.node_id !== '' ? raw.node_id : null;
  return { repo, node_id: nodeId };
}

async function readTimelinePullRequests(gh: LeafGhAsync, repository: string, number: number): Promise<{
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
  /** The board repository; default: the repository of the current checkout. */
  readonly repository?: string;
  readonly parent: number;
  /** The repository of the parent issue, from a repository-qualified `--parent`; default: the board repository. */
  readonly parent_repository?: string;
  readonly now?: () => Date;
  /** Recorded host install profile (`local` -> GraphQL batching; `cloud` -> REST only). */
  readonly profile?: InstallProfile;
}

function repositoryRestSeed(repo: { readonly database_id: number; readonly name_with_owner: string; readonly default_branch: string }, nodeId: string | null): string | undefined {
  if (nodeId === null) return undefined;
  return JSON.stringify({ id: repo.database_id, node_id: nodeId, full_name: repo.name_with_owner, default_branch: repo.default_branch });
}

/** `parentRepository` holds the parent issue; `repository` (the board repository) holds the CI repair issues. Undefined names the current repository. */
function parentQueryVars(parentRepository: string | undefined, repository: string | undefined, parentNumber: number, after?: string): GraphqlVarSpec[] {
  const [owner, name] = parentRepository === undefined ? [undefined, undefined] : parentRepository.split('/') as [string, string];
  const vars: GraphqlVarSpec[] = [
    owner === undefined ? { key: 'owner', value: '{owner}', typed: true } : { key: 'owner', value: owner },
    name === undefined ? { key: 'name', value: '{repo}', typed: true } : { key: 'name', value: name },
    { key: 'number', value: parentNumber, typed: true },
    repository === undefined
      ? { key: 'repairs', value: 'repo:{owner}/{repo} is:issue is:open in:title "CI repair"', typed: true }
      : { key: 'repairs', value: `repo:${repository} is:issue is:open in:title "CI repair"` },
  ];
  if (after !== undefined) vars.push({ key: 'after', value: after });
  return vars;
}

async function readParentGraphql(
  input: BoardParentSelection,
  gh: LeafGhAsync,
  observedAt: string,
  home: ReturnType<typeof homeRepository> | undefined,
): Promise<BoardParentCollectResult> {
  const expectedParentRepository = input.parent_repository ?? input.repository;
  const query = home === undefined ? PARENT_QUERY : PARENT_MEMBERS_QUERY;
  const firstPage = await runGraphql(gh, query, parentQueryVars(expectedParentRepository, home?.repo.name_with_owner ?? input.repository, input.parent));
  const meta = decodeGraphqlParentPageMeta(firstPage, expectedParentRepository);
  const parentRepository = meta.name_with_owner;
  const repository = home?.repo.name_with_owner ?? parentRepository;
  const [parentOwner, parentName] = parentRepository.split('/') as [string, string];
  const [owner, name] = repository.split('/') as [string, string];
  const [memberPages, parentCommentPages] = await allSettledOrThrow([
    followCursor(
      firstPage,
      parentSubIssuesNextCursor,
      cursor => runGraphql(gh, query, parentQueryVars(parentRepository, repository, input.parent, cursor)),
      'subIssues',
      BOARD_PAGE.sub_issues,
      BOARD_SUB_ISSUE_PAGES,
    ),
    followCursor(
      firstPage,
      issueCommentsPreviousCursor,
      cursor => runGraphql(gh, ISSUE_COMMENTS_QUERY, [
        { key: 'owner', value: parentOwner }, { key: 'name', value: parentName }, { key: 'number', value: input.parent, typed: true }, { key: 'before', value: cursor },
      ]),
      `#${input.parent} comments`,
      GRAPHQL_COMMENT_PAGE_SIZE,
      GRAPHQL_COMMENT_MAX_PAGES,
    ),
  ]);
  const pages = home === undefined ? memberPages : await mapConcurrent(memberPages.map((page, at) => ({ page, at })), BOARD_GH_CONCURRENCY, async ({ page, at }) => {
    const numbers = subIssueMembersIn(page, at, repository);
    const evidence = numbers.length === 0 ? null : await runGraphql(gh, subIssueEvidenceQuery(numbers), [{ key: 'owner', value: owner }, { key: 'name', value: name }]);
    return withSubIssueEvidence(page, at, evidence, repository);
  });
  const needs = pages.flatMap((page, at) => subIssuePaginationNeeds(page, at, home?.repo.name_with_owner));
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
          : runGraphql(gh, ISSUE_COMMENTS_QUERY, [
            { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'before', value: need.comments_cursor },
          ]).then(first => followCursor(
            first,
            issueCommentsPreviousCursor,
            cursor => runGraphql(gh, ISSUE_COMMENTS_QUERY, [
              { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'before', value: cursor },
            ]),
            `#${need.number} comments`,
            GRAPHQL_COMMENT_PAGE_SIZE,
            GRAPHQL_COMMENT_MAX_PAGES,
          )),
        need.blocked_by_cursor === null
          ? Promise.resolve(null)
          : runGraphql(gh, ISSUE_BLOCKED_BY_QUERY, [
            { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'after', value: need.blocked_by_cursor },
          ]).then(first => followCursor(
            first,
            subIssueBlockedByNextCursor,
            cursor => runGraphql(gh, ISSUE_BLOCKED_BY_QUERY, [
              { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'after', value: cursor },
            ]),
            `#${need.number} blockedBy`,
            100,
            GRAPHQL_CONNECTION_MAX_PAGES,
          )),
        need.timeline_cursor === null
          ? Promise.resolve(null)
          : runGraphql(gh, ISSUE_TIMELINE_QUERY, [
            { key: 'owner', value: owner }, { key: 'name', value: name }, { key: 'number', value: need.number, typed: true }, { key: 'before', value: need.timeline_cursor },
          ]).then(first => followCursor(
            first,
            subIssueTimelinePreviousCursor,
            cursor => runGraphql(gh, ISSUE_TIMELINE_QUERY, [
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
    pages, parentCommentPages, subIssueExtraComments, subIssueExtraBlockedBy, subIssueExtraTimelines, expectedRepository: expectedParentRepository,
    ...(home === undefined ? {} : { home: home.repo }),
  });
  const [parentComments, subIssues] = await allSettledOrThrow([
    hydrateCommentProvenance(gh, parentRepository, decoded.parent.parent.number, decoded.parent.parent.comments),
    mapConcurrent(decoded.parent.sub_issues, BOARD_GH_CONCURRENCY, async sub => ({
      ...sub,
      comments: await hydrateCommentProvenance(gh, repository, sub.number, sub.comments),
    })),
  ]);
  const parent: BoardParentReadV1 = {
    ...decoded.parent,
    parent: { ...decoded.parent.parent, comments: parentComments },
    sub_issues: subIssues,
  };
  const seed = repositoryRestSeed(parent.repository, home === undefined ? decoded.repository_node_id : home.node_id);
  return {
    parent, observed_at: observedAt, bodies: decoded.bodies, candidate_meta: decoded.candidate_meta,
    ...(seed === undefined ? {} : { repository_rest_seed: seed }),
  };
}

function assertRepositories(input: BoardParentSelection): void {
  for (const repository of [input.repository, input.parent_repository]) {
    if (repository !== undefined && !GITHUB_REPOSITORY.test(repository)) throw new BoardCollectError('the GitHub repository is invalid');
  }
}

export async function readParentWithRunner(
  input: BoardParentSelection & { readonly env?: NodeJS.ProcessEnv },
  gh: LeafGhAsync,
): Promise<BoardParentCollectResult> {
  assertRepositories(input);
  const observedAt = (input.now?.() ?? new Date()).toISOString();
  const profile = input.profile ?? readRecordedInstallProfile(input.env);
  const get = (endpoint: string) => readGhJsonWith(gh, ['api', '--hostname', 'github.com', endpoint]);
  if (profile === 'local') {
    const home = input.parent_repository === undefined ? undefined : homeRepository(await get(`repos/${input.repository ?? '{owner}/{repo}'}`), input.repository);
    return readParentGraphql(input, gh, observedAt, home);
  }
  const home = homeRepository(await get(`repos/${input.repository ?? '{owner}/{repo}'}`), input.repository);
  const repo = home.repo;
  const repository = repo.name_with_owner;
  const parentRepository = input.parent_repository ?? repository;
  const issuePath = `repos/${parentRepository}/issues/${input.parent}`;
  const search = encodeURIComponent(`repo:${repository} is:issue is:open in:title "CI repair"`);
  const [rawRoot, rawChildren, rawRepairs] = await allSettledOrThrow([
    get(issuePath),
    readRestListAsync(gh, `${issuePath}/sub_issues`, BOARD_PAGE.sub_issues, BOARD_SUB_ISSUE_PAGES),
    get(`search/issues?q=${search}&per_page=${BOARD_PAGE.repairs}`),
  ]);
  const root = decodeRestIssue(rawRoot, parentRepository, input.parent);
  const { children, bodies, foreign } = partitionSubIssues(rawChildren, root.sub_issue_count, input.parent, parentRepository, repository, input.parent_repository !== undefined);
  const repairs = decodeRestRepairCandidates(rawRepairs);
  const [parentComments, subResults] = await allSettledOrThrow([
    readKnownIssueComments(gh, parentRepository, input.parent, root.comment_count, BOARD_PARENT_COMMENT_LIMIT),
    mapConcurrent(children, BOARD_GH_CONCURRENCY, async child => {
      const number = child.issue.number;
      const [comments, blocked_by, timeline] = await allSettledOrThrow([
        readKnownIssueComments(gh, repository, number, child.comment_count),
        readBlockedBy(gh, repository, number, child.blocker_count),
        readTimelinePullRequests(gh, repository, number),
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
    ...crossRepositoryFields(parentRepository, repository, foreign),
    parent: { ...root.issue, comments: parentComments },
    sub_issues: subResults.map(result => result.subIssue),
    repair_candidates: repairs,
  };
  const seed = repositoryRestSeed(repo, home.node_id);
  return {
    parent, observed_at: observedAt, bodies, candidate_meta: candidateMeta,
    ...(seed === undefined ? {} : { repository_rest_seed: seed }),
  };
}

/**
 * The parent, its sub-issues and their protocol evidence: GraphQL on `local`, REST on `cloud`, with no cross-path fallback.
 * A repository-qualified read first reads the board repository over REST: the parent query names the parent repository.
 */
export async function readParent(input: GhAsyncInput & BoardParentSelection): Promise<BoardParentCollectResult> {
  const limiter = createConcurrencyLimiter(BOARD_GH_CONCURRENCY);
  return readParentWithRunner(input, args => limiter(() => runGhAsync(input, args)));
}
