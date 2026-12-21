import {
  findCosignDecisionUrl,
  resolveCosignProposal,
  type ResolvedCosignProposalV1,
} from '../../../core/board/acceptance-gate/cosign-proposal';
import { linksBoardItem } from '../../../core/board/board-contract';
import {
  BOARD_PAGE,
  BOARD_SUB_ISSUE_PAGES,
  decodeRestIssue,
  decodeRestRepository,
  decodeRestSubIssueMember,
  githubRemoteRepository,
  type BoardCommentPageV1,
} from '../../../core/board/source';
import { decodeRestPullRequest } from '../../../core/board/source-pull-request';
import { gitExecFileSync, withoutRepositorySelectingGitEnv } from '../../git/runner';
import { readGhJson, readRestList, type GhInput } from '../collect-gh';
import { commentWriter } from '../collaborator-permission';
import { readIssueComments } from '../github-reads';

export type CosignLiveErrorCode =
  | 'repository_unverified'
  | 'pull_request_unavailable' | 'pull_request_not_open' | 'pull_request_draft' | 'pull_request_changed'
  | 'board_unavailable' | 'board_incomplete' | 'board_closed' | 'board_unbound'
  | 'comments_unavailable';

/** The read failure stays out of the error: gh text can hold paths, URLs and comment bodies. */
export class CosignLiveError extends Error {
  constructor(readonly code: CosignLiveErrorCode) {
    super(`cosign live read refused: ${code}`);
    this.name = 'CosignLiveError';
  }
}

export interface LiveCosignPullRequestInput extends Pick<GhInput, 'repo_root' | 'gh_bin' | 'gh_runner'> {
  readonly parent: number;
  /** The repository of the parent issue; default: the repository of `origin`. */
  readonly parent_repository?: string;
  readonly pr: number;
}

export interface LiveCosignProposalInput extends LiveCosignPullRequestInput {
  readonly decision_url: string;
}

export interface LiveCosignPullRequestV1 {
  /** `owner/name` as GitHub spells it. */
  readonly repository: string;
  /** The decimal numeric id: the value of the `repo-harness.repository` label. */
  readonly repository_id: string;
  readonly parent: number;
  /** Always set. Without it, a parent of another repository could stand for the local issue with the same number. */
  readonly parent_repository: string;
  readonly pr: number;
  readonly head_sha: string;
  readonly head_ref: string;
}

export interface LiveCosignProposalV1 extends LiveCosignPullRequestV1 {
  readonly proposal: ResolvedCosignProposalV1;
}

export interface LiveCosignDecisionV1 extends LiveCosignPullRequestV1 {
  readonly decision_url: string;
}

function refuse(code: CosignLiveErrorCode): never {
  throw new CosignLiveError(code);
}

function read<T>(code: CosignLiveErrorCode, task: () => T): T {
  try { return task(); } catch { return refuse(code); }
}

/** The items of the board that are issues of the pull request repository. Other rows count for completeness only. */
function readBoardItems(input: LiveCosignPullRequestInput, parentRepository: string, repository: string): ReadonlySet<number> {
  const path = `repos/${parentRepository}/issues/${input.parent}`;
  const { parent, rows } = read('board_unavailable', () => ({
    parent: decodeRestIssue(readGhJson(input, ['api', '--hostname', 'github.com', path]), parentRepository, input.parent),
    rows: readRestList(input, `${path}/sub_issues`, BOARD_PAGE.sub_issues, BOARD_SUB_ISSUE_PAGES).map(decodeRestSubIssueMember),
  }));
  if (parent.issue.state !== 'open') refuse('board_closed');
  const same = (name: string, expected: string) => name.toLowerCase() === expected.toLowerCase();
  if (new Set(rows.map(row => `${row.repository.toLowerCase()}#${row.issue.number}`)).size !== parent.sub_issue_count
    || rows.length !== parent.sub_issue_count
    || rows.some(row => row.parent?.number !== input.parent || !same(row.parent.repository, parentRepository))) refuse('board_incomplete');
  return new Set(rows.filter(row => same(row.repository, repository)).map(row => row.issue.number));
}

/** Every read names the origin repository, so `GH_REPO` and the default repository of gh select nothing. */
function readLivePullRequest(input: LiveCosignPullRequestInput): {
  readonly live: LiveCosignPullRequestV1; readonly page: BoardCommentPageV1; readonly writer: (login: string) => boolean | undefined;
} {
  const get = (path: string) => readGhJson(input, ['api', '--hostname', 'github.com', path]);
  const { database_id, name_with_owner: repository } = read('repository_unverified', () => {
    const origin = githubRemoteRepository(gitExecFileSync(['remote', 'get-url', 'origin'], {
      cwd: input.repo_root, env: withoutRepositorySelectingGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }));
    if (origin === null) refuse('repository_unverified');
    const found = decodeRestRepository(get(`repos/${origin}`));
    // GitHub answers a renamed repository through its old name.
    if (found.name_with_owner.toLowerCase() !== origin) refuse('repository_unverified');
    return found;
  });
  const readPr = () => {
    const pr = read('pull_request_unavailable', () => decodeRestPullRequest(get(`repos/${repository}/pulls/${input.pr}`), repository, input.pr));
    if (pr.repository_id !== database_id) refuse('repository_unverified');
    if (pr.state !== 'open') refuse('pull_request_not_open');
    if (pr.is_draft) refuse('pull_request_draft');
    return pr;
  };
  const before = readPr();
  const parent_repository = input.parent_repository ?? repository;
  const items = readBoardItems(input, parent_repository, repository);
  if (!linksBoardItem(repository, before.body, items)) refuse('board_unbound');
  const thread = read('comments_unavailable', () => readIssueComments(input, repository, input.pr));
  // The thread and the binding hold only for the head and body that still stand after the reads.
  const after = readPr();
  if (after.head_sha !== before.head_sha || after.head_ref !== before.head_ref || after.body !== before.body) refuse('pull_request_changed');
  return {
    live: {
      repository, repository_id: String(database_id), parent: input.parent, parent_repository, pr: input.pr,
      head_sha: after.head_sha, head_ref: after.head_ref,
    },
    page: { truncated: thread.truncated || thread.comments.length < after.comment_count, comments: thread.comments },
    writer: commentWriter(input, repository),
  };
}

/**
 * One proposal on the live head of an open pull request of the named parent board. The result is signer input and grants nothing.
 * It throws `CosignLiveError` or `CosignProposalError`; both carry only a fixed code.
 */
export function readLiveCosignProposal(input: LiveCosignProposalInput): LiveCosignProposalV1 {
  const { live, page, writer } = readLivePullRequest(input);
  return Object.freeze({ ...live, proposal: resolveCosignProposal({ ...live, decision_url: input.decision_url, page, writer }) });
}

/** The URL of the one proposal on the live head. It is a locator: pass it to `readLiveCosignProposal` to check the proposal. */
export function findLiveCosignDecision(input: LiveCosignPullRequestInput): LiveCosignDecisionV1 {
  const { live, page, writer } = readLivePullRequest(input);
  return Object.freeze({ ...live, decision_url: findCosignDecisionUrl({ ...live, page, writer }) });
}
