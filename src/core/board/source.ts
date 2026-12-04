/**
 * Decoders for board provider reads and their protocol comments.
 * Missing or malformed evidence can change the board, so each decoder
 * refuses fields it cannot read.
 */

import type { Nodes } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { GITHUB_NAME_PATTERN, GITHUB_OWNER_PATTERN } from './github-repository';
import { commentId, field, type BoardCommentPageV1, type BoardCommentV1 } from './protocol-comments';
import {
  blockedByEntries,
  comments,
  connectionNodes,
  count,
  fail,
  int,
  issueState,
  nodes,
  nullableStr,
  obj,
  repositoryName,
  sha,
  str,
  time,
  type Json,
} from './source-primitives';
import { pullRequestState, readinessInputs, rollupContexts } from './source-pull-request';

export * from './protocol-comments';

export interface BoardRepositoryReadV1 {
  readonly database_id: number;
  readonly name_with_owner: string;
  readonly default_branch: string;
}

export interface BoardIssueReadV1 {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: 'open' | 'closed';
  readonly labels: readonly string[];
  readonly milestone: string | null;
  readonly comments: BoardCommentPageV1;
}

export interface BoardIssueDependencyV1 {
  readonly number: number;
  readonly state: 'open' | 'closed';
  /** Omitted for an issue in the repository that owns the edge. */
  readonly repository?: string;
}

export interface BoardSubIssueReadV1 extends BoardIssueReadV1 {
  readonly blocked_by: readonly BoardIssueDependencyV1[];
  /** Same-repository pull requests whose timeline cross-references this issue. Their bodies decide the link. */
  readonly pull_request_candidates: readonly number[];
}

export interface BoardParentReadV1 {
  readonly repository: BoardRepositoryReadV1;
  readonly parent: BoardIssueReadV1;
  readonly sub_issues: readonly BoardSubIssueReadV1[];
  /** Open issues whose title matches the CI repair search; the body marker decides. */
  readonly repair_candidates: readonly { readonly number: number; readonly body: string }[];
}

export interface BoardPullRequestReadV1 {
  readonly number: number;
  readonly url: string;
  readonly state: 'open' | 'closed' | 'merged';
  readonly is_draft: boolean;
  readonly body: string;
  readonly base_ref: string;
  readonly base_sha: string;
  readonly head_ref: string;
  readonly head_sha: string;
  readonly head_committed_at: string;
  readonly merged_at: string | null;
  /** Null when the pull request changes more files than one read returns. */
  readonly files: readonly string[] | null;
  /** Whether GraphQL `files` observed any `RENAMED` or `COPIED` entry; null when truncated, undefined when omitted in offline fixtures. */
  readonly has_renamed_files?: boolean | null;
  /** Per-file added lines for `files` when complete and counted; null when `files` is null or any entry lacks an addition count. */
  readonly file_additions?: Readonly<Record<string, number>> | null;
  /** The added plus deleted lines of `files`, from the same read; null when `files` is null or a file has no count. */
  readonly changed_lines: number | null;
  readonly comments: BoardCommentPageV1;
  readonly readiness_inputs: BoardReadinessInputsV1;
}

/** One check run or commit status of the head commit, as the readiness key and the board required check read it; `status` of a commit status is its state. */
export interface BoardRollupContextV1 {
  readonly type: 'CheckRun' | 'StatusContext';
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly completed_at: string | null;
  readonly details_url: string | null;
  /** The start of a check run; null for a check run that has not started and for a commit status. */
  readonly started_at: string | null;
  /** The workflow name and event of the Actions run of a check run; null for a check run of another app and for a commit status. */
  readonly workflow: { readonly name: string; readonly event: string } | null;
}

/** The fields of the pull request read that merge readiness also reads; the keyed source store digests them. */
export interface BoardReadinessInputsV1 {
  readonly changed_files: number;
  readonly mergeable: string;
  readonly review_decision: string | null;
  readonly cross_repository: boolean;
  /** The states of the latest opinionated reviews; null when the read did not return all of them. */
  readonly review_states: readonly string[] | null;
  /** `isResolved` of each review thread and the thread count; null when the read did not return all threads. */
  readonly threads: { readonly total: number; readonly resolved: readonly boolean[] } | null;
  readonly rollup: readonly BoardRollupContextV1[];
}

/** The most sub-issue pages that one parent read follows: 1000 sub-issues. */
export const BOARD_SUB_ISSUE_PAGES = 20;

/** A parent thread above this size fails the board read. */
export const BOARD_PARENT_COMMENT_LIMIT = 10_000;

export const BOARD_PAGE = { labels: 50, comments: 50, sub_issues: 50, blocked_by: 50, timeline: 100, files: 100, checks: 100, repairs: 50, reviews: 20, threads: 50 } as const;

/** One REST comment page shared by hold collection, park status and board posts. */
export function decodeIssueComments(page: unknown, label: string): readonly BoardCommentV1[] {
  if (!Array.isArray(page)) fail(`${label} has no comment list`);
  return page.map((entry, at) => {
    const comment = obj(entry, `${label} comment ${at}`);
    return {
      url: str(comment.html_url, `${label} comment URL`), created_at: time(comment.created_at, `${label} comment time`),
      author_association: str(comment.author_association, `${label} comment author association`), body: str(comment.body, `${label} comment body`),
    };
  });
}

function restIssueRepository(value: unknown, label: string): string {
  const url = str(value, `${label}.repository_url`);
  const prefix = 'https://api.github.com/repos/';
  if (!url.startsWith(prefix)) fail(`${label} has no GitHub repository API URL`);
  return repositoryName({ nameWithOwner: url.slice(prefix.length) }, label);
}

export function decodeRestIssue(value: unknown, repository: string, number?: number) {
  const node = obj(value, 'issue');
  const issueNumber = int(node.number, 'issue number');
  const label = `${repository}#${issueNumber}`;
  if ((number !== undefined && number !== issueNumber) || node.pull_request !== undefined
    || restIssueRepository(node.repository_url, label).toLowerCase() !== repository.toLowerCase()) {
    fail(`${label} does not match the issue selection`);
  }
  if (node.state !== 'open' && node.state !== 'closed') fail(`${label} has no issue state`);
  const issue: Omit<BoardIssueReadV1, 'comments'> = {
    number: issueNumber,
    title: str(node.title, `${label}.title`),
    url: str(node.html_url, `${label}.html_url`),
    state: node.state,
    labels: restIssueLabels(node.labels, label),
    milestone: node.milestone === null ? null : str(obj(node.milestone, `${label}.milestone`).title, `${label}.milestone.title`),
  };
  return { issue, body: node.body === null ? '' : str(node.body, `${label}.body`),
    comment_count: count(node.comments, `${label} comment count`),
    blocker_count: count(obj(node.issue_dependencies_summary, `${label}.issue_dependencies_summary`).total_blocked_by, `${label} blocker count`),
    sub_issue_count: count(obj(node.sub_issues_summary, `${label}.sub_issues_summary`).total, `${label} sub-issue total`),
    parent: node.parent_issue_url == null ? null : parseRestIssueUrl(node.parent_issue_url, `${label}.parent_issue_url`),
  };
}

export function decodeRestBlockedBy(rows: readonly unknown[], repository: string): readonly BoardIssueDependencyV1[] {
  return rows.map(row => {
    const node = obj(row, 'blocked-by issue');
    const target = restIssueRepository(node.repository_url, 'blocked-by issue');
    if (node.state !== 'open' && node.state !== 'closed') fail('the blocked-by issue state is invalid');
    return {
      number: int(node.number, 'blocked-by issue number'),
      state: node.state,
      ...(target.toLowerCase() === repository.toLowerCase() ? {} : { repository: target }),
    };
  });
}

/** Same-repository PRs with provider-recorded cross-references to the issue. */
export function decodeRestPrCandidates(rows: readonly unknown[], repository: string): readonly number[] {
  return rows.flatMap(row => {
    const event = obj(row, 'issue timeline event');
    if (event.event !== 'cross-referenced' || event.source == null) return [];
    const source = obj(event.source, 'cross-reference source');
    if (source.type !== 'issue') return [];
    const referenced = obj(source.issue, 'cross-referenced issue');
    if (referenced.pull_request == null || restIssueRepository(referenced.repository_url, 'cross-reference').toLowerCase() !== repository.toLowerCase()) return [];
    return [int(referenced.number, 'cross-referenced PR number')];
  });
}

export function decodeRestRepairCandidates(value: unknown): BoardParentReadV1['repair_candidates'] {
  const search = obj(value, 'repairs');
  const total = count(search.total_count, 'repair issue count');
  if (search.incomplete_results !== false || !Array.isArray(search.items) || search.items.length !== total || total > BOARD_PAGE.repairs) {
    fail('repairs has incomplete search results');
  }
  return Object.freeze(search.items.map((entry, at) => {
    const node = obj(entry, `repairs[${at}]`);
    return Object.freeze({ number: int(node.number, `repairs[${at}].number`), body: node.body === null ? '' : str(node.body, `repairs[${at}].body`) });
  }));
}

/** `data` of the pull request read: one `pr<number>` alias per requested number. */
export function decodePullRequestsRead(data: unknown, numbers: readonly number[]): BoardPullRequestReadV1[] {
  const repo = obj(obj(data, 'data').repository, 'repository');
  return numbers.map((number) => {
    const label = `pr${number}`;
    const node = obj(repo[label], label);
    if (node.number !== number) fail(`${label}.number is not ${number}`);
    const commit = obj(obj(nodes(node.commits, `${label}.commits`, null)[0], `${label}.commits[0]`).commit, `${label} head commit`);
    const headSha = sha(node.headRefOid, `${label}.headRefOid`);
    if (commit.oid !== headSha) fail(`${label} last commit is not the head`);
    const files = obj(node.files, `${label}.files`);
    const fileNodes = nodes(files, `${label}.files`, null).map((entry, index) => obj(entry, `${label}.files[${index}]`));
    const filePaths = fileNodes.map((node, index) => str(node.path, `${label}.files[${index}].path`));
    const complete = files.totalCount === filePaths.length;
    const hasChangeTypes = fileNodes.every(entry => typeof entry.changeType === 'string' && entry.changeType !== '');
    const hasRenamedFiles: boolean | null | undefined = !complete
      ? null
      : hasChangeTypes
        ? fileNodes.some(entry => entry.changeType === 'RENAMED' || entry.changeType === 'COPIED')
        : undefined;
    const hasAdditions = complete && fileNodes.every(node => Number.isSafeInteger(node.additions) && (node.additions as number) >= 0);
    const counted = hasAdditions && fileNodes.every(node => Number.isSafeInteger(node.deletions) && (node.deletions as number) >= 0);
    const fileAdditions: Record<string, number> = {};
    if (hasAdditions) {
      for (let index = 0; index < filePaths.length; index += 1) {
        const filePath = filePaths[index]!;
        const prev = Object.hasOwn(fileAdditions, filePath) ? fileAdditions[filePath]! : 0;
        Object.defineProperty(fileAdditions, filePath, { value: prev + (fileNodes[index]!.additions as number), enumerable: true, configurable: true, writable: true });
      }
    }
    const rollup = commit.statusCheckRollup === null ? [] : rollupContexts(obj(commit.statusCheckRollup, `${label}.statusCheckRollup`), label);
    return Object.freeze({
      number,
      url: str(node.url, `${label}.url`),
      state: pullRequestState(node.state, `${label}.state`),
      is_draft: node.isDraft === true,
      body: str(node.body, `${label}.body`),
      base_ref: str(node.baseRefName, `${label}.baseRefName`),
      base_sha: sha(node.baseRefOid, `${label}.baseRefOid`),
      head_ref: str(node.headRefName, `${label}.headRefName`),
      head_sha: headSha,
      head_committed_at: time(commit.committedDate, `${label} head committedDate`),
      merged_at: node.mergedAt === null ? null : time(node.mergedAt, `${label}.mergedAt`),
      files: complete ? Object.freeze(filePaths) : null,
      ...(hasRenamedFiles === undefined ? {} : { has_renamed_files: hasRenamedFiles }),
      file_additions: hasAdditions ? Object.freeze(fileAdditions) : null,
      changed_lines: counted ? fileNodes.reduce((sum, node) => sum + (node.additions as number) + (node.deletions as number), 0) : null,
      comments: comments(node.comments, `${label}.comments`),
      readiness_inputs: readinessInputs(node, rollup, label),
    });
  });
}

/** One open issue of the parent list read, with its creation/update times, body/labels, optional parent issue number, and sub-issue counts. */
export interface BoardOpenIssueSummaryV1 {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly body?: string;
  readonly labels?: readonly string[];
  readonly parent_number?: number | null;
  readonly sub_issues: { readonly total: number; readonly completed: number };
}

export interface BoardOpenIssuesReadV1 {
  readonly repository: { readonly database_id: number; readonly name_with_owner: string };
  readonly issues: readonly BoardOpenIssueSummaryV1[];
}

export function decodeRestRepository(value: unknown): BoardRepositoryReadV1 {
  const repo = obj(value, 'repository');
  return Object.freeze({
    database_id: int(repo.id, 'repository.id'),
    name_with_owner: repositoryName({ nameWithOwner: repo.full_name }, 'repository'),
    default_branch: str(repo.default_branch, 'repository.default_branch'),
  });
}

function restIssueLabels(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) fail(`${label}.labels is not an array`);
  return Object.freeze(value.map(entry => str(obj(entry, `${label} label`).name, `${label} label name`)));
}

/** The REST list endpoint also returns pull requests. Only issues have sub-issue progress. */
export function decodeOpenIssuesRead(repository: BoardRepositoryReadV1, pages: unknown): BoardOpenIssuesReadV1 {
  if (!Array.isArray(pages) || pages.length === 0) fail('the open issue read has no page');
  const seen = new Set<number>();
  const issues = pages.flatMap((page, at) => {
    if (!Array.isArray(page)) fail(`page ${at} has no issue list`);
    return page.flatMap(entry => {
      const node = obj(entry, `page ${at} issue`);
      if (node.pull_request !== undefined) return [];
      const number = int(node.number, 'issue number');
      const label = `issue #${number}`;
      if (node.state !== 'open' || restIssueRepository(node.repository_url, label).toLowerCase() !== repository.name_with_owner.toLowerCase()) {
        fail(`${label} is outside the open issue selection`);
      }
      if (seen.has(number)) fail(`${label} appears more than once in the open issue list`);
      seen.add(number);
      const summary = obj(node.sub_issues_summary, `${label}.sub_issues_summary`);
      const parent = node.parent_issue_url == null ? null : parseRestIssueUrl(node.parent_issue_url, `${label}.parent_issue_url`);
      return [Object.freeze({
        number,
        title: str(node.title, `${label}.title`),
        url: str(node.html_url, `${label}.html_url`),
        created_at: time(node.created_at, `${label}.created_at`),
        updated_at: time(node.updated_at, `${label}.updated_at`),
        body: node.body === null ? '' : str(node.body, `${label}.body`),
        labels: Object.freeze([...new Set(restIssueLabels(node.labels, label))].sort()),
        parent_number: parent?.number ?? null,
        sub_issues: Object.freeze({ total: count(summary.total, `${label} sub-issue total`), completed: count(summary.completed, `${label} sub-issues completed`) }),
      })];
    });
  });
  return Object.freeze({ repository, issues: Object.freeze(issues) });
}

const REST_ISSUE_URL = new RegExp(`^https://api\\.github\\.com/repos/(${GITHUB_OWNER_PATTERN}/${GITHUB_NAME_PATTERN})/issues/([1-9]\\d*)$`, 'u');

function parseRestIssueUrl(value: unknown, label: string): { readonly repository: string; readonly number: number } {
  const match = REST_ISSUE_URL.exec(str(value, label));
  if (match === null) fail(`${label} is not a GitHub issue API URL`);
  return { repository: match[1]!, number: int(Number(match[2]), `${label} number`) };
}

export interface BoardStandaloneIssueMetadataV1 {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: 'open' | 'closed';
  readonly labels: readonly string[];
  readonly blocked_by: readonly BoardIssueDependencyV1[];
  readonly labels_truncated: boolean;
  readonly blocked_by_truncated: boolean;
}

export interface BoardStandaloneOpenIssuesMetadataPageV1 {
  readonly repository: string;
  readonly has_next_page: boolean;
  readonly end_cursor: string | null;
  readonly candidates: readonly BoardStandaloneIssueMetadataV1[];
}

export interface BoardStandaloneCandidateDetailV1 {
  readonly number: number;
  readonly comments: BoardCommentPageV1;
  readonly open_pr_bodies: readonly string[];
  readonly timeline_truncated: boolean;
}

export interface BoardOpenPullRequestCheckFingerprintV1 {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export interface BoardOpenPullRequestFingerprintV1 {
  readonly number: number;
  readonly head_sha: string;
  readonly is_draft: boolean;
  readonly checks: readonly BoardOpenPullRequestCheckFingerprintV1[];
  readonly checks_truncated: boolean;
}

export interface BoardOpenPullRequestsFingerprintPageV1 {
  readonly repository: string;
  readonly has_next_page: boolean;
  readonly end_cursor: string | null;
  readonly pull_requests: readonly BoardOpenPullRequestFingerprintV1[];
}

function decodeOpenCrossReferencedPrBodies(
  timelineNode: unknown,
  label: string,
  expectedRepository: string,
): { readonly open_pr_bodies: readonly string[]; readonly timeline_truncated: boolean } {
  const timelineConn = connectionNodes(timelineNode, `${label}.timelineItems`, 'hasPreviousPage', true);
  const openPrBodies: string[] = [];
  for (const item of timelineConn.items) {
    if (item === null) continue;
    const source = (item as Json).source as Json | undefined;
    if (source == null) continue;
    const pr = obj(source, `${label}.timelineItems.source`);
    if (str(pr.__typename, `${label}.timelineItems.source.__typename`) !== 'PullRequest') continue;
    if (pr.state === 'CLOSED' || pr.state === 'MERGED') continue;
    if (pr.state !== 'OPEN') fail(`${label}.timelineItems.source has an invalid pull request state`);
    const prRepo = str(obj(pr.repository, `${label}.pullRequest.repository`).nameWithOwner, `${label}.pullRequest.repository.nameWithOwner`);
    if (prRepo.toLowerCase() === expectedRepository.toLowerCase()) openPrBodies.push(str(pr.body, `${label}.pullRequest.body`));
  }
  return Object.freeze({
    open_pr_bodies: Object.freeze(openPrBodies),
    timeline_truncated: timelineConn.truncated,
  });
}

function decodeStandaloneNodeMetadata(
  node: Json,
  label: string,
  repository: string,
): BoardStandaloneIssueMetadataV1 | null {
  if (node.parent !== null) {
    int(obj(node.parent, `${label}.parent`).number, `${label}.parent.number`);
    return null;
  }
  const summary = obj(node.subIssuesSummary, `${label}.subIssuesSummary`);
  if (count(summary.total, `${label}.subIssuesSummary.total`) > 0) return null;
  const labelsConn = connectionNodes(node.labels, `${label}.labels`, 'hasNextPage', true);
  const blockedByConn = connectionNodes(node.blockedBy, `${label}.blockedBy`, 'hasNextPage', true);
  return Object.freeze({
    number: int(node.number, `${label}.number`),
    title: str(node.title, `${label}.title`),
    url: str(node.url, `${label}.url`),
    state: issueState(node.state, `${label}.state`),
    labels: Object.freeze(labelsConn.items.map((rawLabel, labelIndex) => str(obj(rawLabel, `${label}.labels[${labelIndex}]`).name, `${label}.labels[${labelIndex}].name`))),
    blocked_by: blockedByEntries(blockedByConn.items, `${label}.blockedBy`, repository),
    labels_truncated: labelsConn.truncated,
    blocked_by_truncated: blockedByConn.truncated,
  });
}

function decodeStandaloneIssuesConnection(data: unknown, expectedRepository: string): {
  readonly repository: string;
  readonly has_next_page: boolean;
  readonly end_cursor: string | null;
  readonly raw_nodes: readonly unknown[];
} {
  const repo = obj(obj(data, 'standalone open issues data').repository, 'repository');
  const repository = str(repo.nameWithOwner, 'repository.nameWithOwner');
  if (repository.toLowerCase() !== expectedRepository.toLowerCase()) {
    fail(`repository is ${repository}, expected ${expectedRepository}`);
  }
  const connection = obj(repo.issues, 'repository.issues');
  const pageInfo = obj(connection.pageInfo, 'repository.issues.pageInfo');
  if (typeof pageInfo.hasNextPage !== 'boolean') fail('repository.issues.pageInfo.hasNextPage is not a boolean');
  let endCursor: string | null = null;
  if (pageInfo.hasNextPage) {
    if (typeof pageInfo.endCursor !== 'string' || pageInfo.endCursor === '') fail('repository.issues.pageInfo.endCursor is not a cursor');
    endCursor = pageInfo.endCursor;
  }
  return {
    repository,
    has_next_page: pageInfo.hasNextPage,
    end_cursor: endCursor,
    raw_nodes: nodes(connection, 'repository.issues', null),
  };
}

/** Decode one lightweight GraphQL metadata page of open non-parent standalone issue candidates (`advisor-timer` Stage 1). */
export function decodeStandaloneOpenIssuesMetadataPage(data: unknown, expectedRepository: string): BoardStandaloneOpenIssuesMetadataPageV1 {
  const { repository, has_next_page, end_cursor, raw_nodes } = decodeStandaloneIssuesConnection(data, expectedRepository);
  const candidates: BoardStandaloneIssueMetadataV1[] = [];
  raw_nodes.forEach((entry, index) => {
    const label = `repository.issues[${index}]`;
    const meta = decodeStandaloneNodeMetadata(obj(entry, label), label, repository);
    if (meta !== null) candidates.push(meta);
  });
  return Object.freeze({
    repository,
    has_next_page,
    end_cursor,
    candidates: Object.freeze(candidates),
  });
}

/** Decode one bounded per-candidate GraphQL comment + cross-referenced PR link read (`advisor-timer` Stage 3). */
export function decodeStandaloneCandidateDetail(
  data: unknown,
  expectedRepository: string,
  expectedNumber: number,
): BoardStandaloneCandidateDetailV1 {
  const repo = obj(obj(data, 'standalone candidate detail data').repository, 'repository');
  const repository = str(repo.nameWithOwner, 'repository.nameWithOwner');
  if (repository.toLowerCase() !== expectedRepository.toLowerCase()) {
    fail(`repository is ${repository}, expected ${expectedRepository}`);
  }
  const label = `repository.issue(#${expectedNumber})`;
  const node = obj(repo.issue, label);
  const issueNumber = int(node.number, `${label}.number`);
  if (issueNumber !== expectedNumber) fail(`${label}.number is ${issueNumber}, expected ${expectedNumber}`);
  const timeline = decodeOpenCrossReferencedPrBodies(node.timelineItems, label, repository);
  return Object.freeze({
    number: issueNumber,
    comments: comments(node.comments, `${label}.comments`),
    open_pr_bodies: timeline.open_pr_bodies,
    timeline_truncated: timeline.timeline_truncated,
  });
}

/** Decode one lightweight GraphQL page of open pull requests (head SHA + check states) for the advisor-timer board fingerprint (#3828). */
export function decodeOpenPullRequestsFingerprintPage(
  data: unknown,
  expectedRepository: string,
): BoardOpenPullRequestsFingerprintPageV1 {
  const repo = obj(obj(data, 'open pull requests data').repository, 'repository');
  const repository = str(repo.nameWithOwner, 'repository.nameWithOwner');
  if (repository.toLowerCase() !== expectedRepository.toLowerCase()) {
    fail(`repository is ${repository}, expected ${expectedRepository}`);
  }
  const connection = obj(repo.pullRequests, 'repository.pullRequests');
  const pageInfo = obj(connection.pageInfo, 'repository.pullRequests.pageInfo');
  if (typeof pageInfo.hasNextPage !== 'boolean') fail('repository.pullRequests.pageInfo.hasNextPage is not a boolean');
  let endCursor: string | null = null;
  if (pageInfo.hasNextPage) {
    if (typeof pageInfo.endCursor !== 'string' || pageInfo.endCursor === '') fail('repository.pullRequests.pageInfo.endCursor is not a cursor');
    endCursor = pageInfo.endCursor;
  }
  const pullRequests: BoardOpenPullRequestFingerprintV1[] = nodes(connection, 'repository.pullRequests', null).map((entry, index) => {
    const label = `repository.pullRequests[${index}]`;
    const node = obj(entry, label);
    const number = int(node.number, `${label}.number`);
    const headSha = sha(node.headRefOid, `${label}.headRefOid`);
    if (typeof node.isDraft !== 'boolean') fail(`${label}.isDraft is not a boolean`);
    const commitNode = obj(obj(nodes(node.commits, `${label}.commits`, null)[0], `${label}.commits[0]`).commit, `${label} head commit`);
    if (commitNode.oid !== headSha) fail(`${label} last commit is not the head`);
    let checksTruncated = false;
    let checks: BoardOpenPullRequestCheckFingerprintV1[] = [];
    if (commitNode.statusCheckRollup !== null) {
      const rollup = obj(commitNode.statusCheckRollup, `${label}.statusCheckRollup`);
      const contexts = connectionNodes(rollup.contexts, `${label}.statusCheckRollup.contexts`, 'hasNextPage', true);
      checksTruncated = contexts.truncated;
      checks = contexts.items.map((rawContext, ctxIndex) => {
        const at = `${label}.contexts[${ctxIndex}]`;
        const ctx = obj(rawContext, at);
        if (ctx.name !== undefined) {
          return Object.freeze({
            name: str(ctx.name, `${at}.name`),
            status: str(ctx.status, `${at}.status`),
            conclusion: nullableStr(ctx.conclusion, `${at}.conclusion`),
          });
        }
        if (ctx.context !== undefined) {
          return Object.freeze({
            name: str(ctx.context, `${at}.context`),
            status: str(ctx.state, `${at}.state`),
            conclusion: null,
          });
        }
        return fail(`${at} is neither a check run nor a commit status`);
      });
    }
    return Object.freeze({
      number,
      head_sha: headSha,
      is_draft: node.isDraft,
      checks: Object.freeze(checks),
      checks_truncated: checksTruncated,
    });
  });
  return Object.freeze({
    repository,
    has_next_page: pageInfo.hasNextPage,
    end_cursor: endCursor,
    pull_requests: Object.freeze(pullRequests),
  });
}

const REFS = /(?<![A-Za-z0-9_])refs?\s*:?\s*#([1-9][0-9]*)/giu;

/** Text within one Markdown block; NUL barriers prevent matches across excluded content. */
function inlineRefsText(node: Nodes): string {
  if (node.type === 'text') return node.value;
  if (node.type === 'break') return '\n';
  if (node.type === 'html') return node.value.replace(/<!--[\s\S]*?(?:-->|$)/gu, '\0');
  if (node.type === 'inlineCode') return '\0';
  return 'children' in node ? node.children.map(inlineRefsText).join('') : '\0';
}

/** Issue numbers outside code blocks, HTML comments and quotes. Closing keywords are `parseClosingReferences`. */
export function parseRefs(body: string): number[] {
  const refs = new Set<number>();
  function visit(node: Nodes): void {
    if (node.type === 'code' || node.type === 'blockquote') return;
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell' || node.type === 'html') {
      for (const match of inlineRefsText(node).matchAll(REFS)) refs.add(Number(match[1]));
    } else if ('children' in node) {
      node.children.forEach(visit);
    }
  }
  visit(fromMarkdown(body));
  return [...refs].sort((left, right) => left - right);
}

const GITHUB_REMOTE = new RegExp(
  `^(?:https://(?:[^@/]+@)?github\\.com/|git@github\\.com:|ssh://git@github\\.com(?::22)?/)(${GITHUB_OWNER_PATTERN})/(${GITHUB_NAME_PATTERN}?)(?:\\.git)?/?$`,
  'iu',
);

/** `owner/name` of a GitHub remote URL (https, scp-like ssh or ssh://), lowercased; null for any other URL. */
export function githubRemoteRepository(url: string): string | null {
  const match = GITHUB_REMOTE.exec(url.trim());
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

/** The first line of a coordinator/advisor decision comment posted through `rh board post decision`. */
export const DECISION_HEADER = 'repo-harness decision' as const;
/** The first line of an advisor dispatch/triage plan comment posted through `rh board post advisor-plan`. */
export const ADVISOR_PLAN_HEADER = 'repo-harness advisor-plan' as const;
export const ADVISOR_PLAN_BLOCK_PROTOCOL = 1 as const;
export const ADVISOR_PLAN_BLOCK_KIND = 'repo-harness.advisor-plan' as const;

export interface DecisionCommentFieldsV1 {
  /** `'parent'` or the comment URL that the decision answers (such as a `boundary question` URL). */
  readonly re: string;
  readonly decision: string;
  readonly why: string;
  readonly applies_to: readonly number[];
}

export interface DecisionCommentV1 {
  readonly url: string;
  readonly created_at: string;
  /** `'parent'` or the parsed comment id (`commentId(re)`). */
  readonly re: string;
  readonly decision: string;
  readonly why: string;
  readonly applies_to: readonly number[];
}

const DECISION_APPLIES_TO_LINE = /^#[1-9][0-9]*(?:,\s*#[1-9][0-9]*)*$/u;
const PROTOCOL_BASELINE = /^\S+@[0-9a-f]{7,40}$/u;
const ADVISOR_PLAN_FENCE = /^```json[ \t]*\n([\s\S]*?)\n```[ \t]*$/gmu;

export function renderDecisionComment(fields: DecisionCommentFieldsV1): string {
  return [
    DECISION_HEADER,
    `Re: ${fields.re}`,
    `Decision: ${fields.decision}`,
    `Why: ${fields.why}`,
    `Applies to: ${fields.applies_to.map(number => `#${number}`).join(', ')}`,
  ].join('\n');
}

export function parseDecisionComment(comment: BoardCommentV1): DecisionCommentV1 | null {
  const header = comment.body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim();
  if (header !== DECISION_HEADER) return null;
  const rawRe = field(comment.body, 'Re');
  const decision = field(comment.body, 'Decision');
  const why = field(comment.body, 'Why');
  const rawAppliesTo = field(comment.body, 'Applies to');
  if (rawRe === null || decision === null || decision === '' || why === null || why === '' || rawAppliesTo === null) return null;
  const re = rawRe === 'parent' ? 'parent' : commentId(rawRe);
  if (re === null) return null;
  if (!DECISION_APPLIES_TO_LINE.test(rawAppliesTo)) return null;
  const appliesTo = rawAppliesTo.split(/,\s*/u).map(entry => Number(entry.slice(1)));
  if (appliesTo.some(number => !Number.isSafeInteger(number) || number <= 0) || new Set(appliesTo).size !== appliesTo.length) return null;
  return Object.freeze({
    url: comment.url,
    created_at: comment.created_at,
    re,
    decision,
    why,
    applies_to: Object.freeze(appliesTo),
  });
}

export interface AdvisorPlanBlockV1 {
  readonly protocol: typeof ADVISOR_PLAN_BLOCK_PROTOCOL;
  readonly kind: typeof ADVISOR_PLAN_BLOCK_KIND;
  readonly ready_to_dispatch: readonly string[];
  readonly blocked: readonly string[];
  readonly ready_to_review_or_merge: readonly string[];
  readonly needs_owner: readonly string[];
}

export interface AdvisorPlanCommentFieldsV1 {
  readonly baseline: string;
  readonly summary: string;
  readonly bundle_audit: string;
  readonly merge_strategy: string;
  readonly source_verified: string;
  readonly supersedes: string | null;
  readonly unavailable_scopes?: readonly string[];
  readonly block: AdvisorPlanBlockV1;
}

export interface AdvisorPlanCommentV1 {
  readonly url: string;
  readonly created_at: string;
  readonly baseline: string;
  readonly summary: string;
  readonly bundle_audit: string;
  readonly merge_strategy: string;
  readonly source_verified: string;
  readonly supersedes: string | null;
  readonly unavailable_scopes?: readonly string[];
  readonly block: AdvisorPlanBlockV1;
}

export class AdvisorPlanBlockError extends Error {
  constructor(message: string) {
    super(`advisor-plan block invalid: ${message}`);
    this.name = 'AdvisorPlanBlockError';
  }
}

const ADVISOR_PLAN_BLOCK_KEYS = ['protocol', 'kind', 'ready_to_dispatch', 'blocked', 'ready_to_review_or_merge', 'needs_owner'] as const;

function advisorPlanTextArray(record: Record<string, unknown>, key: string): readonly string[] {
  const value = record[key];
  if (!Array.isArray(value)) throw new AdvisorPlanBlockError(`${key} is not an array`);
  const items = value.map((entry, index) => {
    if (typeof entry !== 'string' || entry.trim() === '') throw new AdvisorPlanBlockError(`${key}[${index}] must be a non-empty string`);
    return entry;
  });
  return Object.freeze(items);
}

export function decodeAdvisorPlanBlockValue(value: unknown): AdvisorPlanBlockV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AdvisorPlanBlockError('advisor-plan block is not an object');
  }
  const record = value as Record<string, unknown>;
  if (record.protocol !== ADVISOR_PLAN_BLOCK_PROTOCOL) {
    throw new AdvisorPlanBlockError(`unsupported protocol ${JSON.stringify(record.protocol)}`);
  }
  if (record.kind !== ADVISOR_PLAN_BLOCK_KIND) {
    throw new AdvisorPlanBlockError(`unsupported kind ${JSON.stringify(record.kind)}`);
  }
  const actual = Object.keys(record).sort().join(',');
  const expected = [...ADVISOR_PLAN_BLOCK_KEYS].sort().join(',');
  if (actual !== expected) {
    throw new AdvisorPlanBlockError(`advisor-plan block fields are ${actual}, expected ${expected}`);
  }
  return Object.freeze({
    protocol: ADVISOR_PLAN_BLOCK_PROTOCOL,
    kind: ADVISOR_PLAN_BLOCK_KIND,
    ready_to_dispatch: advisorPlanTextArray(record, 'ready_to_dispatch'),
    blocked: advisorPlanTextArray(record, 'blocked'),
    ready_to_review_or_merge: advisorPlanTextArray(record, 'ready_to_review_or_merge'),
    needs_owner: advisorPlanTextArray(record, 'needs_owner'),
  });
}

export function decodeAdvisorPlanBlock(commentBody: string): AdvisorPlanBlockV1 {
  const blocks = [...commentBody.replace(/\r\n/gu, '\n').matchAll(ADVISOR_PLAN_FENCE)];
  if (blocks.length !== 1) throw new AdvisorPlanBlockError(`the advisor-plan comment has ${blocks.length} fenced json blocks, expected 1`);
  let value: unknown;
  try {
    value = JSON.parse(blocks[0]![1]!);
  } catch {
    throw new AdvisorPlanBlockError('the fenced block is not JSON');
  }
  return decodeAdvisorPlanBlockValue(value);
}

export function renderAdvisorPlanComment(fields: AdvisorPlanCommentFieldsV1): string {
  const unavailableScopes = fields.unavailable_scopes?.map(scope => scope.trim()).filter(Boolean) ?? [];
  return [
    ADVISOR_PLAN_HEADER,
    `Baseline: ${fields.baseline}`,
    `Summary: ${fields.summary}`,
    `Bundle audit: ${fields.bundle_audit}`,
    `Merge strategy: ${fields.merge_strategy}`,
    `Source verified: ${fields.source_verified}`,
    ...(fields.supersedes === null ? [] : [`Supersedes: ${fields.supersedes}`]),
    ...(unavailableScopes.length === 0 ? [] : [`Unavailable scopes: ${unavailableScopes.join(', ')}`]),
    '', '```json', JSON.stringify(fields.block), '```',
  ].join('\n');
}

export function parseAdvisorPlanComment(comment: BoardCommentV1): AdvisorPlanCommentV1 | null {
  const header = comment.body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim();
  if (header !== ADVISOR_PLAN_HEADER) return null;
  const baseline = field(comment.body, 'Baseline');
  const summary = field(comment.body, 'Summary');
  const bundleAudit = field(comment.body, 'Bundle audit');
  const mergeStrategy = field(comment.body, 'Merge strategy');
  const sourceVerified = field(comment.body, 'Source verified');
  const rawSupersedes = field(comment.body, 'Supersedes');
  const rawUnavailableScopes = field(comment.body, 'Unavailable scopes');
  if (
    baseline === null || !PROTOCOL_BASELINE.test(baseline)
    || summary === null || summary === ''
    || bundleAudit === null || bundleAudit === ''
    || mergeStrategy === null || mergeStrategy === ''
    || sourceVerified === null || sourceVerified === ''
  ) {
    return null;
  }
  const supersedes = rawSupersedes === null ? null : commentId(rawSupersedes);
  if (rawSupersedes !== null && supersedes === null) return null;
  const unavailableScopes = rawUnavailableScopes === null
    ? []
    : rawUnavailableScopes.split(',').map(scope => scope.trim()).filter(Boolean);
  if (rawUnavailableScopes !== null && unavailableScopes.length === 0) return null;
  try {
    const block = decodeAdvisorPlanBlock(comment.body);
    return Object.freeze({
      url: comment.url,
      created_at: comment.created_at,
      baseline,
      summary,
      bundle_audit: bundleAudit,
      merge_strategy: mergeStrategy,
      source_verified: sourceVerified,
      supersedes,
      ...(unavailableScopes.length === 0 ? {} : { unavailable_scopes: Object.freeze(unavailableScopes) }),
      block,
    });
  } catch (error) {
    if (error instanceof AdvisorPlanBlockError) return null;
    throw error;
  }
}
