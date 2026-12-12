/**
 * Pure decoders for local-profile GitHub GraphQL board reads (`PARENT_QUERY`,
 * `PULL_REQUESTS_QUERY`, cursor pagination pages, and selective REST comment
 * provenance hydration). Fail closed on any missing or malformed field.
 */

import { commentNeedsAppProvenance, type BoardCommentPageV1, type BoardCommentV1 } from './protocol-comments';
import {
  BOARD_PAGE,
  BOARD_PARENT_COMMENT_LIMIT,
  BOARD_PULL_REQUEST_FILE_LIMIT,
  mergePrCandidateMeta,
  restAppOrigin,
  type BoardForeignSubIssueV1,
  type BoardIssueDependencyV1,
  type BoardParentReadV1,
  type BoardRepositoryReadV1,
  type BoardPullRequestCandidateMetaV1,
  type BoardPullRequestFileV1,
  type BoardPullRequestReadV1,
  type BoardRollupContextV1,
  type BoardSubIssueReadV1,
} from './source';
import {
  blockedByEntries,
  comments,
  count,
  fail,
  int,
  issue,
  issueMember,
  nodes,
  nullableStr,
  obj,
  repositoryName,
  sha,
  str,
  time,
  type Json,
} from './source-primitives';

function nextCursor(connection: Json, label: string): string | null {
  const info = obj(connection.pageInfo, `${label}.pageInfo`);
  if (info.hasNextPage === false) return null;
  if (info.hasNextPage !== true) fail(`${label}.pageInfo.hasNextPage is not a boolean`);
  if (typeof info.endCursor !== 'string' || info.endCursor === '') fail(`${label}.pageInfo.endCursor is not a cursor`);
  return info.endCursor;
}

function previousCursor(connection: Json, label: string): string | null {
  const info = obj(connection.pageInfo, `${label}.pageInfo`);
  if (info.hasPreviousPage === false) return null;
  if (info.hasPreviousPage !== true) fail(`${label}.pageInfo.hasPreviousPage is not a boolean`);
  if (typeof info.startCursor !== 'string' || info.startCursor === '') fail(`${label}.pageInfo.startCursor is not a cursor`);
  return info.startCursor;
}

function parentIssueObj(data: unknown, label: string): Json {
  return obj(obj(obj(data, `${label} data`).repository, `${label} repository`).issue, `${label} issue`);
}

function prObj(data: unknown, label: string): Json {
  return obj(obj(obj(data, `${label} data`).repository, `${label} repository`).pullRequest, `${label} pullRequest`);
}

export function parentSubIssuesNextCursor(data: unknown, at: number): string | null {
  const subIssues = obj(parentIssueObj(data, `page ${at}`).subIssues, `page ${at} issue.subIssues`);
  return nextCursor(subIssues, `page ${at} issue.subIssues`);
}

export function issueCommentsPreviousCursor(data: unknown, at: number): string | null {
  const conn = obj(parentIssueObj(data, `comment page ${at}`).comments, `comment page ${at} issue.comments`);
  return previousCursor(conn, `comment page ${at} issue.comments`);
}

export function subIssueBlockedByNextCursor(data: unknown, at: number): string | null {
  const conn = obj(parentIssueObj(data, `blockedBy page ${at}`).blockedBy, `blockedBy page ${at} issue.blockedBy`);
  return nextCursor(conn, `blockedBy page ${at} issue.blockedBy`);
}

export function subIssueTimelinePreviousCursor(data: unknown, at: number): string | null {
  const conn = obj(parentIssueObj(data, `timeline page ${at}`).timelineItems, `timeline page ${at} issue.timelineItems`);
  return previousCursor(conn, `timeline page ${at} issue.timelineItems`);
}

export function prCommentsPreviousCursor(data: unknown, at: number): string | null {
  const conn = obj(prObj(data, `pr comment page ${at}`).comments, `pr comment page ${at} pullRequest.comments`);
  return previousCursor(conn, `pr comment page ${at} pullRequest.comments`);
}

function commitRollupObj(data: unknown, expectedHeadSha: string, label: string): Json {
  const commit = obj(obj(obj(data, `${label} data`).repository, `${label} repository`).object, `${label} head commit`);
  if (commit.oid !== expectedHeadSha) fail(`${label} head commit does not match ${expectedHeadSha}`);
  return commit;
}

export function prRollupNextCursor(data: unknown, at: number, expectedHeadSha: string): string | null {
  const commit = commitRollupObj(data, expectedHeadSha, `pr rollup page ${at}`);
  if (commit.statusCheckRollup === null) return null;
  const contexts = obj(obj(commit.statusCheckRollup, `pr rollup page ${at} statusCheckRollup`).contexts, `pr rollup page ${at} statusCheckRollup.contexts`);
  return nextCursor(contexts, `pr rollup page ${at} statusCheckRollup.contexts`);
}

export function assembleCommentPages(
  pagesNewestFirst: readonly BoardCommentPageV1[],
  limit?: number,
  label = 'issue',
): BoardCommentPageV1 {
  const ordered = [...pagesNewestFirst].reverse().flatMap(page => page.comments);
  if (limit !== undefined && ordered.length > limit) fail(`${label} has more than ${limit} comments`);
  return Object.freeze({ truncated: false, comments: Object.freeze(ordered) });
}

export interface RestCommentProvenanceRow {
  readonly url: string;
  readonly performed_via_github_app?: { readonly slug: string } | null;
}

export function decodeRestCommentProvenance(page: unknown, label: string): readonly RestCommentProvenanceRow[] {
  if (!Array.isArray(page)) fail(`${label} has no comment provenance list`);
  return page.map((entry, at) => {
    const row = obj(entry, `${label}[${at}]`);
    return {
      url: str(row.html_url, `${label}[${at}].html_url`),
      ...restAppOrigin(row.performed_via_github_app, `${label}[${at}].performed_via_github_app`),
    };
  });
}

export function applyCommentProvenance(
  page: BoardCommentPageV1,
  provenance: ReadonlyMap<string, { readonly slug: string } | null | undefined>,
  label: string,
): BoardCommentPageV1 {
  const hydrated = page.comments.map((entry) => {
    if (!commentNeedsAppProvenance(entry)) return entry;
    if (!provenance.has(entry.url)) fail(`${label} protocol comment ${entry.url} is missing from REST provenance`);
    const app = provenance.get(entry.url);
    return app === undefined ? entry : Object.freeze({ ...entry, performed_via_github_app: app });
  });
  return Object.freeze({ truncated: page.truncated, comments: Object.freeze(hydrated) });
}

export interface GraphqlParentPageMeta {
  readonly database_id: number;
  readonly node_id: string | null;
  readonly name_with_owner: string;
  readonly default_branch: string;
  readonly parent_number: number;
}

export function decodeGraphqlParentPageMeta(data: unknown, expectedRepository?: string): GraphqlParentPageMeta {
  const repo = obj(obj(data, 'data').repository, 'repository');
  const nameWithOwner = repositoryName(repo, 'repository');
  if (expectedRepository !== undefined && expectedRepository.toLowerCase() !== nameWithOwner.toLowerCase()) {
    fail(`repository is ${nameWithOwner}, expected ${expectedRepository}`);
  }
  const nodeId = typeof repo.id === 'string' && repo.id !== '' ? repo.id : null;
  const parentNode = obj(repo.issue, 'issue');
  return {
    database_id: int(repo.databaseId, 'repository.databaseId'),
    node_id: nodeId,
    name_with_owner: nameWithOwner,
    default_branch: str(obj(repo.defaultBranchRef, 'repository.defaultBranchRef').name, 'repository.defaultBranchRef.name'),
    parent_number: int(parentNode.number, 'issue.number'),
  };
}

export interface GraphqlSubIssuePaginationNeed {
  readonly number: number;
  readonly comments_cursor: string | null;
  readonly blocked_by_cursor: string | null;
  readonly timeline_cursor: string | null;
}

/**
 * Inspect one page of `PARENT_QUERY` and report which sub-issues have additional pages to follow.
 * Without `homeRepository`, a sub-issue outside the page repository refuses the read. With it (a repository-qualified
 * read), only sub-issues of `homeRepository` have board evidence to page.
 */
export function subIssuePaginationNeeds(data: unknown, at: number, homeRepository?: string): readonly GraphqlSubIssuePaginationNeed[] {
  const repo = obj(obj(data, `page ${at} data`).repository, `page ${at} repository`);
  const repository = homeRepository ?? repositoryName(repo, `page ${at} repository`);
  const subIssues = obj(parentIssueObj(data, `page ${at}`).subIssues, `page ${at} issue.subIssues`);
  return nodes(subIssues, `page ${at} issue.subIssues`, null).flatMap((entry, index) => {
    const label = `page ${at} subIssues[${index}]`;
    const node = obj(entry, label);
    const number = int(node.number, `${label}.number`);
    const childRepository = repositoryName(node.repository, `${label}.repository`);
    if (childRepository.toLowerCase() !== repository.toLowerCase()) {
      if (homeRepository !== undefined) return [];
      fail(`sub-issue #${number} in ${childRepository} does not match repository ${repository}`);
    }
    return [{
      number,
      comments_cursor: previousCursor(obj(node.comments, `${label}.comments`), `${label}.comments`),
      blocked_by_cursor: nextCursor(obj(node.blockedBy, `${label}.blockedBy`), `${label}.blockedBy`),
      timeline_cursor: previousCursor(obj(node.timelineItems, `${label}.timelineItems`), `${label}.timelineItems`),
    }];
  });
}

/** The board sub-issue numbers of one page of `PARENT_MEMBERS_QUERY`: the sub-issues of `homeRepository`. */
export function subIssueMembersIn(data: unknown, at: number, homeRepository: string): readonly number[] {
  const subIssues = obj(parentIssueObj(data, `page ${at}`).subIssues, `page ${at} issue.subIssues`);
  return nodes(subIssues, `page ${at} issue.subIssues`, null).flatMap((entry, index) => {
    const node = obj(entry, `page ${at} subIssues[${index}]`);
    const repository = repositoryName(node.repository, `page ${at} subIssues[${index}].repository`);
    return repository.toLowerCase() === homeRepository.toLowerCase() ? [int(node.number, `page ${at} subIssues[${index}].number`)] : [];
  });
}

/**
 * One page of `PARENT_MEMBERS_QUERY` with each board sub-issue replaced by its node from `subIssueEvidenceQuery` (`i<n>` aliases
 * on `homeRepository`), so `decodeGraphqlParentRead` reads evidence for board sub-issues and membership for the others.
 */
export function withSubIssueEvidence(data: unknown, at: number, evidence: unknown, homeRepository: string): unknown {
  const root = obj(data, `page ${at} data`);
  const repo = obj(root.repository, `page ${at} repository`);
  const parentIssue = obj(repo.issue, `page ${at} issue`);
  const subIssues = obj(parentIssue.subIssues, `page ${at} issue.subIssues`);
  const aliases = evidence === null ? {} : obj(obj(evidence, `page ${at} evidence data`).repository, `page ${at} evidence repository`);
  const members = nodes(subIssues, `page ${at} issue.subIssues`, null).map((entry, index) => {
    const label = `page ${at} subIssues[${index}]`;
    const node = obj(entry, label);
    if (repositoryName(node.repository, `${label}.repository`).toLowerCase() !== homeRepository.toLowerCase()) return node;
    const number = int(node.number, `${label}.number`);
    const full = obj(aliases[`i${number}`], `${label} evidence`);
    if (full.number !== number || repositoryName(full.repository, `${label} evidence.repository`).toLowerCase() !== homeRepository.toLowerCase()) {
      fail(`${label} evidence names another issue`);
    }
    return full;
  });
  return { ...root, repository: { ...repo, issue: { ...parentIssue, subIssues: { ...subIssues, nodes: members } } } };
}

function decodeTimelineCandidateMeta(items: readonly unknown[], repository: string, label: string): readonly BoardPullRequestCandidateMetaV1[] {
  const entries: BoardPullRequestCandidateMetaV1[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const event = obj(items[index], `${label}[${index}]`);
    if (event.source == null) continue;
    const source = obj(event.source, `${label}[${index}].source`);
    if (source.number === undefined) continue;
    const repo = repositoryName(source.repository, `${label}[${index}].source.repository`);
    if (repo.toLowerCase() !== repository.toLowerCase()) continue;
    const number = int(source.number, `${label}[${index}].source.number`);
    let state: 'open' | 'closed' | null;
    if (source.state === undefined || source.state === null) {
      state = null;
    } else if (source.state === 'OPEN') {
      state = 'open';
    } else if (source.state === 'CLOSED' || source.state === 'MERGED') {
      state = 'closed';
    } else {
      fail(`${label}[${index}].source.state is invalid`);
    }
    const updated_at = source.updatedAt === undefined || source.updatedAt === null
      ? null
      : time(source.updatedAt, `${label}[${index}].source.updatedAt`);
    entries.push({ number, state, updated_at });
  }
  return entries;
}

export interface DecodeGraphqlParentReadInput {
  readonly pages: readonly unknown[];
  readonly parentCommentPages: readonly unknown[];
  readonly subIssueExtraComments?: ReadonlyMap<number, readonly unknown[]>;
  readonly subIssueExtraBlockedBy?: ReadonlyMap<number, readonly unknown[]>;
  readonly subIssueExtraTimelines?: ReadonlyMap<number, readonly unknown[]>;
  /** The repository of the parent issue. */
  readonly expectedRepository?: string;
  /**
   * The board repository of a repository-qualified read, which keeps sub-issues of other repositories.
   * Without it, the parent repository is the board repository and such a sub-issue refuses the read.
   */
  readonly home?: BoardRepositoryReadV1;
}

export interface DecodedGraphqlParentRead {
  readonly parent: BoardParentReadV1;
  readonly bodies: ReadonlyMap<number, string>;
  readonly candidate_meta: ReadonlyMap<number, BoardPullRequestCandidateMetaV1>;
  readonly repository_node_id: string | null;
}

export function decodeGraphqlParentRead(input: DecodeGraphqlParentReadInput): DecodedGraphqlParentRead {
  if (input.pages.length === 0) fail('the parent read has no page');
  const meta = decodeGraphqlParentPageMeta(input.pages[0], input.expectedRepository);
  const parentRepository = meta.name_with_owner;
  const repository = input.home?.name_with_owner ?? parentRepository;
  const root = obj(input.pages[0], 'data');
  const parentNode = obj(obj(root.repository, 'repository').issue, 'issue');

  const parentCommentBatches = input.parentCommentPages.map((page, at) => {
    if ((issueCommentsPreviousCursor(page, at) !== null) !== (at < input.parentCommentPages.length - 1)) {
      fail(`comment page ${at} issue.comments.pageInfo.hasPreviousPage does not match the page count`);
    }
    return comments(parentIssueObj(page, `comment page ${at}`).comments, `comment page ${at} issue.comments`);
  });
  const parentComments = assembleCommentPages(parentCommentBatches, BOARD_PARENT_COMMENT_LIMIT, `#${meta.parent_number}`);

  const bodies = new Map<number, string>();
  const candidateMeta = new Map<number, BoardPullRequestCandidateMetaV1>();
  const subIssues: BoardSubIssueReadV1[] = [];
  const foreign = new Map<string, BoardForeignSubIssueV1>();

  for (let at = 0; at < input.pages.length; at += 1) {
    const page = input.pages[at];
    const pageRepo = obj(obj(page, `page ${at} data`).repository, `page ${at} repository`);
    if (pageRepo.nameWithOwner !== parentRepository || obj(pageRepo.issue, `page ${at} issue`).number !== meta.parent_number) {
      fail(`page ${at} names another repository or parent`);
    }
    if ((parentSubIssuesNextCursor(page, at) !== null) !== (at < input.pages.length - 1)) {
      fail(`page ${at} issue.subIssues.pageInfo.hasNextPage does not match the page count`);
    }
    const pageSubIssues = obj(obj(pageRepo.issue, `page ${at} issue`).subIssues, `page ${at} issue.subIssues`);
    for (const [index, entry] of nodes(pageSubIssues, `page ${at} issue.subIssues`, null).entries()) {
      const label = `page ${at} subIssues[${index}]`;
      const node = obj(entry, label);
      const childRepository = repositoryName(node.repository, `${label}.repository`);
      if (childRepository.toLowerCase() !== repository.toLowerCase()) {
        const member = issueMember(node, label);
        if (input.home === undefined) fail(`sub-issue #${member.number} in ${childRepository} does not match repository ${repository}`);
        const key = `${childRepository.toLowerCase()}#${member.number}`;
        if (foreign.has(key)) fail(`sub-issue ${childRepository}#${member.number} is on more than one page`);
        foreign.set(key, Object.freeze({ repository: childRepository, ...member }));
        continue;
      }
      const base = issue(node, label);
      if (bodies.has(base.number)) fail(`sub-issue #${base.number} is on more than one page`);
      bodies.set(base.number, node.body === null || node.body === undefined ? '' : str(node.body, `${label}.body`));

      const extraCommentPages = input.subIssueExtraComments?.get(base.number) ?? [];
      const firstCommentHasPrev = previousCursor(obj(node.comments, `${label}.comments`), `${label}.comments`) !== null;
      if (firstCommentHasPrev !== (extraCommentPages.length > 0)) {
        fail(`${label}.comments.pageInfo.hasPreviousPage does not match the page count`);
      }
      const subCommentBatches: BoardCommentPageV1[] = [base.comments];
      for (let ci = 0; ci < extraCommentPages.length; ci += 1) {
        const cPage = extraCommentPages[ci];
        if ((issueCommentsPreviousCursor(cPage, ci + 1) !== null) !== (ci < extraCommentPages.length - 1)) {
          fail(`${label} comment page ${ci + 1} hasPreviousPage does not match the page count`);
        }
        subCommentBatches.push(comments(parentIssueObj(cPage, `${label} comment page ${ci + 1}`).comments, `${label} comment page ${ci + 1}`));
      }
      const fullSubComments = assembleCommentPages(subCommentBatches, BOARD_PARENT_COMMENT_LIMIT, `#${base.number}`);

      const extraBlockedPages = input.subIssueExtraBlockedBy?.get(base.number) ?? [];
      const firstBlockedHasNext = nextCursor(obj(node.blockedBy, `${label}.blockedBy`), `${label}.blockedBy`) !== null;
      if (firstBlockedHasNext !== (extraBlockedPages.length > 0)) {
        fail(`${label}.blockedBy.pageInfo.hasNextPage does not match the page count`);
      }
      const blockedByItems: BoardIssueDependencyV1[] = [
        ...blockedByEntries(nodes(node.blockedBy, `${label}.blockedBy`, null), `${label}.blockedBy`, repository),
      ];
      for (let bi = 0; bi < extraBlockedPages.length; bi += 1) {
        const bPage = extraBlockedPages[bi];
        if ((subIssueBlockedByNextCursor(bPage, bi + 1) !== null) !== (bi < extraBlockedPages.length - 1)) {
          fail(`${label} blockedBy page ${bi + 1} hasNextPage does not match the page count`);
        }
        const bConn = parentIssueObj(bPage, `${label} blockedBy page ${bi + 1}`).blockedBy;
        blockedByItems.push(...blockedByEntries(nodes(bConn, `${label} blockedBy page ${bi + 1}`, null), `${label} blockedBy page ${bi + 1}`, repository));
      }

      const extraTimelinePages = input.subIssueExtraTimelines?.get(base.number) ?? [];
      const firstTimelineHasPrev = previousCursor(obj(node.timelineItems, `${label}.timelineItems`), `${label}.timelineItems`) !== null;
      if (firstTimelineHasPrev !== (extraTimelinePages.length > 0)) {
        fail(`${label}.timelineItems.pageInfo.hasPreviousPage does not match the page count`);
      }
      const timelinePagesNewestFirst: unknown[][] = [nodes(node.timelineItems, `${label}.timelineItems`, null)];
      for (let ti = 0; ti < extraTimelinePages.length; ti += 1) {
        const tPage = extraTimelinePages[ti];
        if ((subIssueTimelinePreviousCursor(tPage, ti + 1) !== null) !== (ti < extraTimelinePages.length - 1)) {
          fail(`${label} timeline page ${ti + 1} hasPreviousPage does not match the page count`);
        }
        timelinePagesNewestFirst.push(nodes(parentIssueObj(tPage, `${label} timeline page ${ti + 1}`).timelineItems, `${label} timeline page ${ti + 1}`, null));
      }
      const subCandidates = new Map<number, BoardPullRequestCandidateMetaV1>();
      for (const itemBatch of [...timelinePagesNewestFirst].reverse()) {
        for (const entryMeta of decodeTimelineCandidateMeta(itemBatch, repository, `${label}.timelineItems`)) {
          mergePrCandidateMeta(subCandidates, entryMeta);
        }
      }
      const candidateNumbers = [...subCandidates.keys()].sort((left, right) => left - right);
      for (const candidate of candidateNumbers) mergePrCandidateMeta(candidateMeta, subCandidates.get(candidate)!);

      subIssues.push(Object.freeze({
        ...base,
        comments: fullSubComments,
        blocked_by: Object.freeze(blockedByItems),
        pull_request_candidates: Object.freeze(candidateNumbers),
      }));
    }
  }

  const search = obj(root.repairs, 'repairs');
  const repairTotal = count(search.issueCount, 'repairs.issueCount');
  const repairNodes = nodes(search, 'repairs', null);
  if (repairTotal > BOARD_PAGE.repairs || repairNodes.length !== repairTotal) {
    fail('repairs has more results than one read returns');
  }
  const repairs = Object.freeze(repairNodes.map((entry, index) => {
    const node = obj(entry, `repairs[${index}]`);
    return Object.freeze({
      number: int(node.number, `repairs[${index}].number`),
      body: node.body === null ? '' : str(node.body, `repairs[${index}].body`),
    });
  }));

  const parent: BoardParentReadV1 = Object.freeze({
    repository: input.home ?? Object.freeze({
      database_id: meta.database_id,
      name_with_owner: repository,
      default_branch: meta.default_branch,
    }),
    ...(parentRepository.toLowerCase() === repository.toLowerCase() ? {} : { parent_repository: parentRepository }),
    parent: Object.freeze({ ...issue(parentNode, 'issue'), comments: parentComments }),
    sub_issues: Object.freeze(subIssues),
    ...(foreign.size === 0 ? {} : { foreign_sub_issues: Object.freeze([...foreign.values()]) }),
    repair_candidates: repairs,
  });

  // `meta` describes the parent repository; the caller owns the node id of a separate home repository.
  return { parent, bodies, candidate_meta: candidateMeta, repository_node_id: input.home === undefined ? meta.node_id : null };
}

function pullRequestState(value: unknown, label: string): BoardPullRequestReadV1['state'] {
  if (value === 'OPEN') return 'open';
  if (value === 'CLOSED') return 'closed';
  if (value === 'MERGED') return 'merged';
  return fail(`${label} is not OPEN, CLOSED or MERGED`);
}

function mergeableState(value: unknown, label: string): 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' {
  if (value === 'MERGEABLE' || value === 'CONFLICTING' || value === 'UNKNOWN') return value;
  return fail(`${label} is not MERGEABLE, CONFLICTING or UNKNOWN`);
}

function workflowOf(value: unknown, label: string): BoardRollupContextV1['workflow'] {
  if (value === null || value === undefined) return null;
  const run = obj(value, label);
  return Object.freeze({
    name: str(obj(run.workflow, `${label}.workflow`).name, `${label}.workflow.name`),
    event: str(run.event, `${label}.event`),
  });
}

export function decodeGraphqlRollupContextNodes(items: readonly unknown[], label: string): BoardRollupContextV1[] {
  return items.map((entry, index) => {
    const at = `${label}[${index}]`;
    const context = obj(entry, at);
    if (context.name !== undefined) {
      const checkSuite = context.checkSuite == null ? null : obj(context.checkSuite, `${at}.checkSuite`);
      return Object.freeze({
        type: 'CheckRun',
        name: str(context.name, `${at}.name`),
        status: str(context.status, `${at}.status`),
        conclusion: nullableStr(context.conclusion, `${at}.conclusion`),
        completed_at: context.completedAt === null ? null : time(context.completedAt, `${at}.completedAt`),
        details_url: nullableStr(context.detailsUrl, `${at}.detailsUrl`),
        started_at: context.startedAt === null ? null : time(context.startedAt, `${at}.startedAt`),
        workflow: checkSuite === null ? null : workflowOf(checkSuite.workflowRun, `${at}.checkSuite.workflowRun`),
      } as const);
    }
    if (context.context !== undefined) {
      return Object.freeze({
        type: 'StatusContext',
        name: str(context.context, `${at}.context`),
        status: str(context.state, `${at}.state`),
        conclusion: null,
        completed_at: time(context.createdAt, `${at}.createdAt`),
        details_url: nullableStr(context.targetUrl, `${at}.targetUrl`),
        started_at: null,
        workflow: null,
      } as const);
    }
    return fail(`${at} is neither a check run nor a commit status`);
  });
}

export interface GraphqlPullRequestDecoded {
  readonly pr: {
    readonly number: number;
    readonly url: string;
    readonly state: BoardPullRequestReadV1['state'];
    readonly is_draft: boolean;
    readonly body: string;
    readonly base_ref: string;
    readonly base_sha: string;
    readonly head_ref: string;
    readonly head_sha: string;
    readonly merged_at: string | null;
    readonly updated_at: string | null;
    readonly changed_files: number;
    readonly review_comment_count: number | null;
    readonly mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
    readonly cross_repository: boolean;
  };
  readonly head_committed_at: string;
  readonly comments: BoardCommentPageV1;
  readonly comments_start_cursor: string | null;
  readonly rollup: readonly BoardRollupContextV1[];
  readonly rollup_end_cursor: string | null;
  readonly inline_file_details: readonly BoardPullRequestFileV1[] | null;
  readonly needs_rest_files: boolean;
}

const lineCount = (value: unknown): number | null => (
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
);

export function decodeGraphqlPullRequestsBatch(data: unknown, numbers: readonly number[]): GraphqlPullRequestDecoded[] {
  const repo = obj(obj(data, 'data').repository, 'repository');
  return numbers.map((number) => {
    const label = `pr${number}`;
    const node = obj(repo[label], label);
    if (node.number !== number) fail(`${label}.number is not ${number}`);
    if (typeof node.isDraft !== 'boolean') fail(`${label}.isDraft is not a boolean`);
    if (typeof node.isCrossRepository !== 'boolean') fail(`${label}.isCrossRepository is not a boolean`);
    const state = pullRequestState(node.state, `${label}.state`);
    const headSha = sha(node.headRefOid, `${label}.headRefOid`);
    const changedFiles = count(node.changedFiles, `${label}.changedFiles`);

    const commitNodes = nodes(node.commits, `${label}.commits`, null);
    const commit = obj(obj(commitNodes[0], `${label}.commits[0]`).commit, `${label} head commit`);
    if (commit.oid !== headSha) fail(`${label} last commit is not the head`);
    const headCommittedAt = time(commit.committedDate, `${label} head committedDate`);

    let rollup: readonly BoardRollupContextV1[] = [];
    let rollupEndCursor: string | null = null;
    if (commit.statusCheckRollup !== null) {
      const contextsConn = obj(obj(commit.statusCheckRollup, `${label}.statusCheckRollup`).contexts, `${label}.statusCheckRollup.contexts`);
      rollupEndCursor = nextCursor(contextsConn, `${label}.statusCheckRollup.contexts`);
      rollup = decodeGraphqlRollupContextNodes(nodes(contextsConn, `${label}.statusCheckRollup.contexts`, null), `${label}.statusCheckRollup.contexts`);
    }

    const threads = obj(node.reviewThreads, `${label}.reviewThreads`);
    const threadsPageInfo = obj(threads.pageInfo, `${label}.reviewThreads.pageInfo`);
    if (typeof threadsPageInfo.hasNextPage !== 'boolean') fail(`${label}.reviewThreads.pageInfo.hasNextPage is not a boolean`);
    const threadNodes = nodes(threads, `${label}.reviewThreads`, null);
    let reviewCommentCount: number | null;
    if (threadsPageInfo.hasNextPage) {
      reviewCommentCount = null;
    } else {
      let total = 0;
      for (let ti = 0; ti < threadNodes.length; ti += 1) {
        const thread = obj(threadNodes[ti], `${label}.reviewThreads[${ti}]`);
        total += count(obj(thread.comments, `${label}.reviewThreads[${ti}].comments`).totalCount, `${label}.reviewThreads[${ti}].comments.totalCount`);
      }
      reviewCommentCount = total;
    }

    const commentConn = obj(node.comments, `${label}.comments`);
    const commentsStartCursor = previousCursor(commentConn, `${label}.comments`);
    const commentPage = comments(commentConn, `${label}.comments`);

    const filesObj = obj(node.files, `${label}.files`);
    const filesTotal = count(filesObj.totalCount, `${label}.files.totalCount`);
    const filesPageInfo = obj(filesObj.pageInfo, `${label}.files.pageInfo`);
    if (typeof filesPageInfo.hasNextPage !== 'boolean') fail(`${label}.files.pageInfo.hasNextPage is not a boolean`);
    const fileNodes = nodes(filesObj, `${label}.files`, null).map((entry, index) => obj(entry, `${label}.files[${index}]`));

    let inlineFileDetails: readonly BoardPullRequestFileV1[] | null;
    let needsRestFiles: boolean;
    if (changedFiles === 0) {
      inlineFileDetails = [];
      needsRestFiles = false;
    } else if (!filesPageInfo.hasNextPage && fileNodes.length === filesTotal && filesTotal === changedFiles) {
      const parsed: BoardPullRequestFileV1[] = [];
      let hasRenameOrCopy = false;
      for (let fi = 0; fi < fileNodes.length; fi += 1) {
        const f = fileNodes[fi]!;
        const path = str(f.path, `${label}.files[${fi}].path`);
        if (path === '') fail(`${label}.files[${fi}].path is empty`);
        const changeType = str(f.changeType, `${label}.files[${fi}].changeType`);
        if (changeType === '') fail(`${label}.files[${fi}].changeType is empty`);
        if (changeType === 'RENAMED' || changeType === 'COPIED') {
          hasRenameOrCopy = true;
          break;
        }
        parsed.push({
          path,
          status: changeType.toLowerCase(),
          previous_path: null,
          additions: lineCount(f.additions),
          deletions: lineCount(f.deletions),
        });
      }
      if (hasRenameOrCopy) {
        inlineFileDetails = null;
        needsRestFiles = changedFiles <= BOARD_PULL_REQUEST_FILE_LIMIT;
      } else {
        inlineFileDetails = parsed;
        needsRestFiles = false;
      }
    } else {
      inlineFileDetails = null;
      needsRestFiles = changedFiles <= BOARD_PULL_REQUEST_FILE_LIMIT;
    }

    return {
      pr: {
        number,
        url: str(node.url, `${label}.url`),
        state,
        is_draft: node.isDraft,
        body: node.body === null ? '' : str(node.body, `${label}.body`),
        base_ref: str(node.baseRefName, `${label}.baseRefName`),
        base_sha: sha(node.baseRefOid, `${label}.baseRefOid`),
        head_ref: str(node.headRefName, `${label}.headRefName`),
        head_sha: headSha,
        merged_at: state === 'merged' ? time(node.mergedAt, `${label}.mergedAt`) : null,
        updated_at: node.updatedAt === undefined || node.updatedAt === null ? null : time(node.updatedAt, `${label}.updatedAt`),
        changed_files: changedFiles,
        review_comment_count: reviewCommentCount,
        mergeable: mergeableState(node.mergeable, `${label}.mergeable`),
        cross_repository: node.isCrossRepository,
      },
      head_committed_at: headCommittedAt,
      comments: commentPage,
      comments_start_cursor: commentsStartCursor,
      rollup,
      rollup_end_cursor: rollupEndCursor,
      inline_file_details: inlineFileDetails,
      needs_rest_files: needsRestFiles,
    };
  });
}

export function decodeGraphqlPrRollupPage(data: unknown, expectedHeadSha: string, label: string): readonly BoardRollupContextV1[] {
  const commit = commitRollupObj(data, expectedHeadSha, label);
  if (commit.statusCheckRollup === null) return [];
  const contexts = obj(obj(commit.statusCheckRollup, `${label}.statusCheckRollup`).contexts, `${label}.statusCheckRollup.contexts`);
  return decodeGraphqlRollupContextNodes(nodes(contexts, `${label}.statusCheckRollup.contexts`, null), `${label}.statusCheckRollup.contexts`);
}
