import { commentNeedsAppProvenance, type BoardCommentPageV1 } from '../../core/board/protocol-comments';
import { BOARD_PAGE, BOARD_PARENT_COMMENT_LIMIT, BoardSourceError } from '../../core/board/source';
import { applyCommentProvenance, decodeRestCommentProvenance } from '../../core/board/source-graphql';
import {
  BoardCollectError,
  GhOutputLimitError,
  readGhJson,
  readGhJsonWith,
  type GhInput,
  type LeafGhAsync,
} from './collect-gh';

/** PRs fetched per aliased `PULL_REQUESTS_QUERY` batch (keeps stdout well below `GH_MAX_BUFFER_BYTES`). */
export const PULL_REQUEST_GROUP = 20;

export const GRAPHQL_COMMENT_PAGE_SIZE = 100;
export const GRAPHQL_COMMENT_MAX_PAGES = Math.ceil(BOARD_PARENT_COMMENT_LIMIT / GRAPHQL_COMMENT_PAGE_SIZE);
export const GRAPHQL_CONNECTION_MAX_PAGES = 20;

const COMMENT_NODES = 'nodes { url createdAt authorAssociation body }';
const ISSUE_CORE_FIELDS = 'number title url state labels(first: 100) { pageInfo { hasNextPage } nodes { name } } milestone { title }';
const COMMENT_CONN = `comments(last: ${GRAPHQL_COMMENT_PAGE_SIZE}) { pageInfo { hasPreviousPage startCursor } ${COMMENT_NODES} }`;
const BLOCKED_BY_CONN = 'blockedBy(first: 100) { pageInfo { hasNextPage endCursor } nodes { number state repository { nameWithOwner } } }';
const TIMELINE_CONN = 'timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], last: 100) { pageInfo { hasPreviousPage startCursor } nodes { ... on CrossReferencedEvent { source { ... on PullRequest { number state updatedAt repository { nameWithOwner } } } } } }';
const ROLLUP_CONTEXT_NODES = 'nodes { ... on CheckRun { name status conclusion startedAt completedAt detailsUrl checkSuite { workflowRun { event workflow { name } } } } ... on StatusContext { context state targetUrl createdAt } }';

/** One page of the local-profile parent read: repository, parent, sub-issues with bodies/comments/blockers/timelines, and repair candidates. */
export const PARENT_QUERY = `query($owner: String!, $name: String!, $number: Int!, $repairs: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    id databaseId nameWithOwner defaultBranchRef { name }
    issue(number: $number) {
      ${ISSUE_CORE_FIELDS}
      ${COMMENT_CONN}
      subIssues(first: ${BOARD_PAGE.sub_issues}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ${ISSUE_CORE_FIELDS} body repository { nameWithOwner }
          ${COMMENT_CONN}
          ${BLOCKED_BY_CONN}
          ${TIMELINE_CONN}
        }
      }
    }
  }
  repairs: search(query: $repairs, type: ISSUE, first: ${BOARD_PAGE.repairs}) {
    issueCount
    nodes { ... on Issue { number body } }
  }
}`;

/**
 * One page of a repository-qualified parent read: the same fields as `PARENT_QUERY`, with membership only for each sub-issue.
 * `subIssueEvidenceQuery` reads the evidence of the sub-issues in the board repository.
 */
export const PARENT_MEMBERS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $repairs: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    id databaseId nameWithOwner defaultBranchRef { name }
    issue(number: $number) {
      ${ISSUE_CORE_FIELDS}
      ${COMMENT_CONN}
      subIssues(first: ${BOARD_PAGE.sub_issues}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { number title url state repository { nameWithOwner } }
      }
    }
  }
  repairs: search(query: $repairs, type: ISSUE, first: ${BOARD_PAGE.repairs}) {
    issueCount
    nodes { ... on Issue { number body } }
  }
}`;

/** The `PARENT_QUERY` sub-issue fields of board-repository issues, one `i<n>` alias each. */
export function subIssueEvidenceQuery(numbers: readonly number[]): string {
  const aliases = numbers.map(number => `    i${number}: issue(number: ${number}) {
      ${ISSUE_CORE_FIELDS} body repository { nameWithOwner }
      ${COMMENT_CONN}
      ${BLOCKED_BY_CONN}
      ${TIMELINE_CONN}
    }`);
  return `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
${aliases.join('\n')}
  }
}`;
}

export const ISSUE_COMMENTS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $before: String!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      comments(last: ${GRAPHQL_COMMENT_PAGE_SIZE}, before: $before) {
        pageInfo { hasPreviousPage startCursor }
        ${COMMENT_NODES}
      }
    }
  }
}`;

export const ISSUE_BLOCKED_BY_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      blockedBy(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { number state repository { nameWithOwner } }
      }
    }
  }
}`;

export const ISSUE_TIMELINE_QUERY = `query($owner: String!, $name: String!, $number: Int!, $before: String!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], last: 100, before: $before) {
        pageInfo { hasPreviousPage startCursor }
        nodes { ... on CrossReferencedEvent { source { ... on PullRequest { number state updatedAt repository { nameWithOwner } } } } }
      }
    }
  }
}`;

const PULL_REQUEST_FIELDS = `number url state isDraft body baseRefName baseRefOid headRefName headRefOid mergedAt updatedAt
  changedFiles mergeable isCrossRepository
  reviewThreads(first: 100) { totalCount pageInfo { hasNextPage } nodes { comments { totalCount } } }
  files(first: 100) { totalCount pageInfo { hasNextPage } nodes { path changeType additions deletions } }
  commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup {
    contexts(first: 100) { pageInfo { hasNextPage endCursor } ${ROLLUP_CONTEXT_NODES} }
  } } } }
  ${COMMENT_CONN}`;

/** Batched aliased pull-request query for local-profile reads. */
export function pullRequestsQuery(numbers: readonly number[]): string {
  return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {\n${
    numbers.map(number => `  pr${number}: pullRequest(number: ${number}) { ${PULL_REQUEST_FIELDS} }`).join('\n')}\n} }`;
}

export const PR_COMMENTS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $before: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      comments(last: ${GRAPHQL_COMMENT_PAGE_SIZE}, before: $before) {
        pageInfo { hasPreviousPage startCursor }
        ${COMMENT_NODES}
      }
    }
  }
}`;

export const PR_ROLLUP_QUERY = `query($owner: String!, $name: String!, $oid: GitObjectID!, $after: String!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        oid
        statusCheckRollup {
          contexts(first: 100, after: $after) { pageInfo { hasNextPage endCursor } ${ROLLUP_CONTEXT_NODES} }
        }
      }
    }
  }
}`;

export interface GraphqlVarSpec {
  readonly key: string;
  readonly value: string | number;
  /** True uses `-F` (typed numbers or `{owner}`/`{repo}` placeholder expansion); false uses raw `-f`. */
  readonly typed?: boolean;
}

export function graphqlArgs(query: string, vars: readonly GraphqlVarSpec[]): string[] {
  return [
    'api', 'graphql', '--hostname', 'github.com',
    '-f', `query=${query}`,
    ...vars.flatMap(({ key, value, typed }) => [typed === true || typeof value === 'number' ? '-F' : '-f', `${key}=${value}`]),
  ];
}

function unwrapGraphqlData(response: unknown): unknown {
  if (response === null || typeof response !== 'object' || (response as { errors?: unknown }).errors !== undefined) {
    throw new BoardCollectError(`GitHub GraphQL refused the board read: ${JSON.stringify((response as { errors?: unknown } | null)?.errors ?? response).slice(0, 500)}`);
  }
  return (response as { data?: unknown }).data;
}

export function runGraphql(input: GhInput, query: string, vars: readonly GraphqlVarSpec[]): unknown {
  return unwrapGraphqlData(readGhJson(input, graphqlArgs(query, vars)));
}

export async function runGraphqlAsync(gh: LeafGhAsync, query: string, vars: readonly GraphqlVarSpec[]): Promise<unknown> {
  return unwrapGraphqlData(await readGhJsonWith(gh, graphqlArgs(query, vars)));
}

/** Follow a GraphQL cursor synchronously from `first`, failing closed on repeated cursors or > `cap` pages. */
export function followCursorSync(
  first: unknown,
  cursor: (data: unknown, at: number) => string | null,
  read: (nextCursor: string) => unknown,
  connection: string,
  size: number,
  cap: number,
): unknown[] {
  const pages = [first];
  const seen = new Set<string>();
  for (let next = cursor(first, 0); next !== null; next = cursor(pages.at(-1), pages.length - 1)) {
    if (seen.has(next)) throw new BoardSourceError(`${connection} cursor ${next} repeats`);
    if (pages.length >= cap) throw new BoardSourceError(`${connection} has more than ${cap} pages of ${size}`);
    seen.add(next);
    pages.push(read(next));
  }
  return pages;
}

/** Follow a GraphQL cursor asynchronously from `first`, failing closed on repeated cursors or > `cap` pages. */
export async function followCursorAsync(
  first: unknown,
  cursor: (data: unknown, at: number) => string | null,
  read: (nextCursor: string) => Promise<unknown>,
  connection: string,
  size: number,
  cap: number,
): Promise<unknown[]> {
  const pages = [first];
  const seen = new Set<string>();
  for (let next = cursor(first, 0); next !== null; next = cursor(pages.at(-1), pages.length - 1)) {
    if (seen.has(next)) throw new BoardSourceError(`${connection} cursor ${next} repeats`);
    if (pages.length >= cap) throw new BoardSourceError(`${connection} has more than ${cap} pages of ${size}`);
    seen.add(next);
    pages.push(await read(next));
  }
  return pages;
}

const PROVENANCE_PAGE_SIZE = 100;
const COMMENT_PROVENANCE_JQ = 'map({html_url, performed_via_github_app: (if .performed_via_github_app == null then null else {slug: .performed_via_github_app.slug} end)})';

function provenanceArgs(repository: string, number: number, page: number): string[] {
  return [
    'api', '--hostname', 'github.com',
    `repos/${repository}/issues/${number}/comments?per_page=${PROVENANCE_PAGE_SIZE}&page=${page}`,
    '--jq', COMMENT_PROVENANCE_JQ,
  ];
}

/**
 * Hydrate REST `performed_via_github_app` for a GraphQL thread ONLY when at least
 * one comment matches `commentNeedsAppProvenance`. Zero REST calls otherwise.
 */
export function hydrateCommentProvenance(
  input: GhInput,
  repository: string,
  number: number,
  thread: BoardCommentPageV1,
): BoardCommentPageV1 {
  if (!thread.comments.some(commentNeedsAppProvenance)) return thread;
  const map = new Map<string, { readonly slug: string } | null | undefined>();
  for (let page = 1; ; page += 1) {
    const endpoint = `repos/${repository}/issues/${number}/comments?per_page=${PROVENANCE_PAGE_SIZE}&page=${page}`;
    const rows = decodeRestCommentProvenance(readGhJson(input, provenanceArgs(repository, number, page)), endpoint);
    for (const row of rows) map.set(row.url, row.performed_via_github_app);
    if (rows.length < PROVENANCE_PAGE_SIZE) break;
  }
  return applyCommentProvenance(thread, map, `#${number}`);
}

export async function hydrateCommentProvenanceAsync(
  gh: LeafGhAsync,
  repository: string,
  number: number,
  thread: BoardCommentPageV1,
): Promise<BoardCommentPageV1> {
  if (!thread.comments.some(commentNeedsAppProvenance)) return thread;
  const map = new Map<string, { readonly slug: string } | null | undefined>();
  for (let page = 1; ; page += 1) {
    const endpoint = `repos/${repository}/issues/${number}/comments?per_page=${PROVENANCE_PAGE_SIZE}&page=${page}`;
    const rows = decodeRestCommentProvenance(await readGhJsonWith(gh, provenanceArgs(repository, number, page)), endpoint);
    for (const row of rows) map.set(row.url, row.performed_via_github_app);
    if (rows.length < PROVENANCE_PAGE_SIZE) break;
  }
  return applyCommentProvenance(thread, map, `#${number}`);
}

/** PR counterpart: non-output-limit collection failures degrade to `{ truncated: true, comments: [] }`, matching REST `readPullRequestComments`. */
export function hydratePullRequestCommentProvenance(
  input: GhInput,
  repository: string,
  number: number,
  thread: BoardCommentPageV1,
): BoardCommentPageV1 {
  try {
    return hydrateCommentProvenance(input, repository, number, thread);
  } catch (error) {
    if (!(error instanceof BoardCollectError) || error instanceof GhOutputLimitError) throw error;
    return { truncated: true, comments: [] };
  }
}

export async function hydratePullRequestCommentProvenanceAsync(
  gh: LeafGhAsync,
  repository: string,
  number: number,
  thread: BoardCommentPageV1,
): Promise<BoardCommentPageV1> {
  try {
    return await hydrateCommentProvenanceAsync(gh, repository, number, thread);
  } catch (error) {
    if (!(error instanceof BoardCollectError) || error instanceof GhOutputLimitError) throw error;
    return { truncated: true, comments: [] };
  }
}
