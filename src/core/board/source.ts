/**
 * Decoders for board provider reads and their protocol comments.
 * Missing or malformed evidence can change the board, so each decoder
 * refuses fields it cannot read.
 */

import type { Nodes } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { GIT_OID_PREFIX_SOURCE } from '../evidence/git-oid';
import { GITHUB_NAME_PATTERN, GITHUB_OWNER_PATTERN } from './github-repository';
import { commentId, field, type BoardCommentPageV1, type BoardCommentV1 } from './protocol-comments';
import {
  count,
  fail,
  int,
  obj,
  repositoryName,
  sha,
  str,
  time,
} from './source-primitives';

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

/** A sub-issue outside the board repository. Repository and number identify it; the board reads no evidence of it. */
export interface BoardForeignSubIssueV1 {
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: 'open' | 'closed';
}

export interface BoardParentReadV1 {
  /** The board repository: its pull requests, checks and policy decide the board. */
  readonly repository: BoardRepositoryReadV1;
  /** The repository of the parent issue, when it is not `repository`. */
  readonly parent_repository?: string;
  readonly parent: BoardIssueReadV1;
  /** The sub-issues in `repository`. */
  readonly sub_issues: readonly BoardSubIssueReadV1[];
  /** The sub-issues in other repositories; omitted when there are none. Only a repository-qualified parent read keeps them. */
  readonly foreign_sub_issues?: readonly BoardForeignSubIssueV1[];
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
  /** Whether a complete file list observed a rename or copy; null when unavailable. */
  readonly has_renamed_files?: boolean | null;
  /** Per-file added lines for `files` when complete and counted; null when `files` is null or any entry lacks an addition count. */
  readonly file_additions?: Readonly<Record<string, number>> | null;
  /** The provider's complete REST file records for tier evidence. */
  readonly file_details?: readonly BoardPullRequestFileV1[] | null;
  /** The added plus deleted lines of `files` outside `tests/`, from the same read; null when `files` is null or such a file has no count. */
  readonly non_test_changed_lines: number | null;
  readonly comments: BoardCommentPageV1;
  readonly readiness_inputs: BoardReadinessInputsV1;
}

export interface BoardPullRequestFileV1 {
  readonly path: string;
  readonly status: string;
  readonly previous_path: string | null;
  readonly additions: number | null;
  readonly deletions: number | null;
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
  /** Keeps an Actions check distinct when its workflow run is absent from the REST listing. */
  readonly unbound_workflow_suite?: number;
}

/** The fields of the pull request read that merge readiness also reads; the keyed source store digests them. */
export interface BoardReadinessInputsV1 {
  readonly changed_files: number;
  readonly mergeable: string;
  readonly cross_repository: boolean;
  /** PR `updated_at` timestamp from REST `pulls/{n}`; null when unavailable so readiness is not cached. */
  readonly updated_at: string | null;
  /** Inline review comment count from REST `pulls/{n}`; null when unavailable so readiness is not cached. */
  readonly review_comment_count: number | null;
  readonly rollup: readonly BoardRollupContextV1[];
}

/** The most sub-issue pages that one parent read follows: 1000 sub-issues. */
export const BOARD_SUB_ISSUE_PAGES = 20;

/** A parent thread above this size fails the board read. */
export const BOARD_PARENT_COMMENT_LIMIT = 10_000;

/** GitHub REST returns at most 3000 files per pull request (30 pages of 100). */
export const BOARD_PULL_REQUEST_FILE_LIMIT = 3000;

export const BOARD_PAGE = { labels: 50, comments: 50, sub_issues: 50, blocked_by: 50, timeline: 100, files: 100, checks: 100, repairs: 50, reviews: 20, threads: 50 } as const;

/** Timeline cross-reference metadata for one same-repository PR candidate. */
export interface BoardPullRequestCandidateMetaV1 {
  readonly number: number;
  readonly state: 'open' | 'closed' | null;
  readonly updated_at: string | null;
}

export function mergePrCandidateMeta(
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

export function restAppOrigin(value: unknown, label: string): Pick<BoardCommentV1, 'performed_via_github_app'> {
  if (value === undefined) return {};
  return { performed_via_github_app: value === null ? null : { slug: str(obj(value, label).slug, `${label}.slug`) } };
}

function restAccountLogin(value: unknown, label: string): string | null {
  return value == null ? null : str(obj(value, label).login, `${label}.login`);
}

/** One REST comment page shared by hold collection, park status and board posts. */
export function decodeIssueComments(page: unknown, label: string): readonly BoardCommentV1[] {
  if (!Array.isArray(page)) fail(`${label} has no comment list`);
  return page.map((entry, at) => {
    const comment = obj(entry, `${label} comment ${at}`);
    return {
      url: str(comment.html_url, `${label} comment URL`), created_at: time(comment.created_at, `${label} comment time`),
      author_association: str(comment.author_association, `${label} comment author association`), body: str(comment.body, `${label} comment body`),
      ...restAppOrigin(comment.performed_via_github_app, `${label} comment GitHub App`),
    };
  });
}

/** Reconstruct the active label applications from all issue event pages. */
export function decodeRestIssueLabelers(rows: readonly unknown[]): ReadonlyMap<string, string | null> {
  const active = new Map<string, unknown>();
  // GitHub lists issue events oldest first, including across REST pages.
  for (const row of rows) {
    const event = obj(row, 'issue event');
    if (event.event !== 'labeled' && event.event !== 'unlabeled') continue;
    const name = str(obj(event.label, 'issue event label').name, 'issue event label name');
    if (event.event === 'labeled') active.set(name, event.actor);
    else active.delete(name);
  }
  return new Map([...active].map(([name, actor]) => [name, restAccountLogin(actor, `actor for label ${name}`)]));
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

/**
 * The membership fields of a sub-issue row, in its own repository, which can differ from the repository of its parent.
 * `decodeRestIssue` reads the evidence of a board sub-issue.
 */
export function decodeRestSubIssueMember(value: unknown) {
  const node = obj(value, 'sub-issue');
  const repository = restIssueRepository(node.repository_url, 'sub-issue');
  const number = int(node.number, 'sub-issue number');
  const label = `${repository}#${number}`;
  if (node.pull_request !== undefined) fail(`${label} is a pull request`);
  if (node.state !== 'open' && node.state !== 'closed') fail(`${label} has no issue state`);
  return {
    repository,
    issue: { number, title: str(node.title, `${label}.title`), url: str(node.html_url, `${label}.html_url`), state: node.state },
    parent: node.parent_issue_url == null ? null : parseRestIssueUrl(node.parent_issue_url, `${label}.parent_issue_url`),
  } as const;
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

/** Same-repository PR cross-references with their timeline state and `updated_at` when present. */
export function decodeRestPrCandidateMeta(rows: readonly unknown[], repository: string): readonly BoardPullRequestCandidateMetaV1[] {
  return rows.flatMap(row => {
    const event = obj(row, 'issue timeline event');
    if (event.event !== 'cross-referenced' || event.source == null) return [];
    const source = obj(event.source, 'cross-reference source');
    if (source.type !== 'issue') return [];
    const referenced = obj(source.issue, 'cross-referenced issue');
    if (referenced.pull_request == null || restIssueRepository(referenced.repository_url, 'cross-reference').toLowerCase() !== repository.toLowerCase()) return [];
    const number = int(referenced.number, 'cross-referenced PR number');
    const state = referenced.state == null
      ? null
      : referenced.state === 'open' || referenced.state === 'closed'
        ? referenced.state
        : fail(`cross-referenced PR #${number} has an invalid state`);
    const updated_at = referenced.updated_at == null ? null : time(referenced.updated_at, `cross-referenced PR #${number} updated_at`);
    return [{ number, state, updated_at }];
  });
}

/** Same-repository PRs with provider-recorded cross-references to the issue. */
export function decodeRestPrCandidates(rows: readonly unknown[], repository: string): readonly number[] {
  return decodeRestPrCandidateMeta(rows, repository).map(entry => entry.number);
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


/** One open issue of the parent list read, with its creation/update times, body/labels, optional parent issue number, and sub-issue counts. */
export interface BoardOpenIssueSummaryV1 extends Pick<BoardCommentV1, 'performed_via_github_app'> {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly body?: string;
  readonly author_login?: string;
  readonly labels?: readonly string[];
  readonly parent_number?: number | null;
  readonly blocker_count?: number;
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
      const author = restAccountLogin(node.user, `${label}.user`);
      return [Object.freeze({
        number,
        title: str(node.title, `${label}.title`),
        url: str(node.html_url, `${label}.html_url`),
        created_at: time(node.created_at, `${label}.created_at`),
        updated_at: time(node.updated_at, `${label}.updated_at`),
        body: node.body === null ? '' : str(node.body, `${label}.body`),
        ...(author === null ? {} : { author_login: author }),
        ...restAppOrigin(node.performed_via_github_app, `${label} GitHub App`),
        labels: Object.freeze([...new Set(restIssueLabels(node.labels, label))].sort()),
        parent_number: parent?.number ?? null,
        blocker_count: count(obj(node.issue_dependencies_summary, `${label}.issue_dependencies_summary`).total_blocked_by, `${label} blocker count`),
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

export function decodeRestOpenPullRequest(value: unknown, repository: string) {
  const pr = obj(value, 'open pull request');
  const base = obj(pr.base, 'open PR base');
  const canonical = repositoryName({ nameWithOwner: obj(base.repo, 'open PR repository').full_name }, 'open PR repository');
  if (canonical.toLowerCase() !== repository.toLowerCase() || pr.state !== 'open' || typeof pr.draft !== 'boolean') {
    fail('open PR does not match the repository or state selection');
  }
  return {
    number: int(pr.number, 'open PR number'),
    head_sha: sha(obj(pr.head, 'open PR head').sha, 'open PR head SHA'),
    is_draft: pr.draft,
    body: pr.body === null ? '' : str(pr.body, 'open PR body'),
  };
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
const PROTOCOL_BASELINE = new RegExp(String.raw`^\S+@${GIT_OID_PREFIX_SOURCE}$`, 'u');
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
