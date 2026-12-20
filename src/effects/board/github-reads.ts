import { execFile, type ExecFileException } from 'child_process';
import {
  BoardSourceError,
  decodeIssueComments,
  decodeRestBlockedBy,
  decodeRestIssueLabelers,
  decodeRestOpenPullRequest,
  type BoardCommentPageV1,
  type BoardCommentV1,
  type BoardRollupContextV1,
} from '../../core/board/source';
import { decodeRestCheckRun, decodeRestStatus } from '../../core/board/source-pull-request';
import { sha256Hex } from '../../core/evidence/sha256';
import { gitExecFile, gitSpawnSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import {
  GH_MAX_BUFFER_BYTES,
  GH_TIMEOUT_MS,
  BoardCollectError,
  bufferLimitError,
  ghJson,
  readGhJson,
  readGhJsonAsync,
  readGhJsonWith,
  readRestList,
  readRestListAsync,
  readRestObjectList,
  type GhAsyncInput,
  type GhInput,
  type LeafGhAsync,
} from './collect-gh';

export type GhAnswer = { readonly status: number; readonly stdout: string; readonly stderr?: string };
export type GhRunner = (args: readonly string[]) => GhAnswer;

const REPOSITORY_ID_ARGS = ['api', '--hostname', 'github.com', 'repos/{owner}/{repo}'] as const;

function repositoryId(value: unknown): number {
  const id = (value as { id?: unknown } | null)?.id;
  if (!Number.isSafeInteger(id) || (id as number) < 1) throw new BoardCollectError('the local GitHub repository id is unknown');
  return id as number;
}

/** The GitHub numeric id of the local repository: the value of the `repo-harness.repository` label. */
export function readRepositoryId(input: GhInput): number {
  return repositoryId(readGhJson(input, REPOSITORY_ID_ARGS));
}

export async function readRepositoryIdAsync(input: GhAsyncInput): Promise<number> {
  return repositoryId(await readGhJsonAsync(input, REPOSITORY_ID_ARGS));
}

const REMOTE_FETCH_ARGS = ['remote', '-v'] as const;
const REMOTE_FETCH_LINE = /^[^\t]+\t(.+) \(fetch\)(?: \[[^\]]+\])?$/u;

function hasGitHubRemote(remotes: string, isGitHubRemote: (url: string) => boolean): boolean {
  for (const line of remotes.split(/\r?\n/u)) {
    const match = REMOTE_FETCH_LINE.exec(line);
    if (match !== null && isGitHubRemote(match[1]!)) return true;
  }
  return false;
}

/** The repository id of a checkout, or null when no effective fetch URL of it is a GitHub URL: gh then has no repository to read. */
export function readLocalRepositoryId(input: GhInput, isGitHubRemote: (url: string) => boolean): number | null {
  const remotes = gitSpawnSync(REMOTE_FETCH_ARGS, { cwd: input.repo_root, encoding: 'utf8' });
  if (remotes.error !== undefined || remotes.status !== 0) throw new BoardCollectError('git did not list the remote URLs of this checkout');
  return hasGitHubRemote(remotes.stdout, isGitHubRemote) ? readRepositoryId(input) : null;
}

interface LocalRepositoryInput {
  readonly repo_root: string; readonly gh_bin?: string; readonly env: NodeJS.ProcessEnv; readonly signal: AbortSignal;
}

/** The same local admission, query and decoders, with cancellable children for resident observers. */
export async function readLocalRepositoryIdAsync(input: LocalRepositoryInput, isGitHubRemote: (url: string) => boolean): Promise<number | null> {
  const repository = await selectLocalGitHubRepository(input, isGitHubRemote);
  return repository === null ? null : repository.readId();
}

/** Pollers can compare effective remotes without retaining their URLs. Only gh selects the numeric id. */
export async function selectLocalGitHubRepository(input: LocalRepositoryInput, isGitHubRemote: (url: string) => boolean) {
  const env = withoutRepositorySelectingGitEnv(input.env);
  delete env.GH_REPO;
  const remotes = await gitExecFile(REMOTE_FETCH_ARGS, { cwd: input.repo_root, env, signal: input.signal });
  if (!hasGitHubRemote(remotes, isGitHubRemote)) return null;
  return { remotesDigest: sha256Hex(remotes), readId: () => readAbortableRepositoryId(input, env) };
}

async function readAbortableRepositoryId(input: LocalRepositoryInput, env: NodeJS.ProcessEnv): Promise<number> {
  if (input.signal.aborted) throw new DOMException('repository read aborted', 'AbortError');
  const result = await new Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }>((resolve, reject) => {
    let output: { readonly error: ExecFileException | null; readonly stdout: string; readonly stderr: string };
    const child = execFile(input.gh_bin ?? env.REPO_HARNESS_GH_BIN ?? 'gh', [...REPOSITORY_ID_ARGS], {
      cwd: input.repo_root, env: { ...env, GH_HOST: 'github.com' }, signal: input.signal, timeout: GH_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: GH_MAX_BUFFER_BYTES, encoding: 'utf8',
    }, (error, stdout, stderr) => { output = { error, stdout, stderr }; });
    // The abort callback can run before exit. Reap the child before this read settles.
    child.once('close', () => {
      if (input.signal.aborted) reject(new DOMException('repository read aborted', 'AbortError'));
      else if (output.error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reject(bufferLimitError(REPOSITORY_ID_ARGS));
      else if (output.error && typeof output.error.code !== 'number') reject(output.error);
      else resolve({ status: output.error?.code as number ?? 0, stdout: output.stdout, stderr: output.stderr });
    });
  });
  return repositoryId(ghJson(REPOSITORY_ID_ARGS, result));
}

// A page of 20 comment bodies fits under the gh stdout limit even with JSON escaping.
const ISSUE_COMMENT_PAGE_SIZE = 20;

/** The issues endpoint reads both issue and PR threads in oldest-first order. */
export function readIssueComments(input: GhInput, repository: string, number: number, limit?: number): BoardCommentPageV1 {
  const subject = `repos/${repository}/issues/${number}/comments`;
  const comments: BoardCommentV1[] = [];
  for (let page = 1; ; page += 1) {
    const endpoint = `${subject}?per_page=${ISSUE_COMMENT_PAGE_SIZE}&page=${page}`;
    const batch = decodeIssueComments(readGhJson(input, ['api', '--hostname', 'github.com', endpoint]), endpoint);
    comments.push(...batch);
    if (limit !== undefined && comments.length > limit) throw new BoardSourceError(`#${number} has more than ${limit} comments`);
    if (batch.length < ISSUE_COMMENT_PAGE_SIZE) return { truncated: false, comments };
  }
}

export function readKnownIssueComments(input: GhInput, repository: string, number: number, count: number, limit?: number): BoardCommentPageV1 {
  return count === 0 ? { truncated: false, comments: [] } : readIssueComments(input, repository, number, limit);
}

export async function readIssueCommentsAsync(gh: LeafGhAsync, repository: string, number: number, limit?: number): Promise<BoardCommentPageV1> {
  const subject = `repos/${repository}/issues/${number}/comments`;
  const comments: BoardCommentV1[] = [];
  for (let page = 1; ; page += 1) {
    const endpoint = `${subject}?per_page=${ISSUE_COMMENT_PAGE_SIZE}&page=${page}`;
    const batch = decodeIssueComments(await readGhJsonWith(gh, ['api', '--hostname', 'github.com', endpoint]), endpoint);
    comments.push(...batch);
    if (limit !== undefined && comments.length > limit) throw new BoardSourceError(`#${number} has more than ${limit} comments`);
    if (batch.length < ISSUE_COMMENT_PAGE_SIZE) return { truncated: false, comments };
  }
}

export async function readKnownIssueCommentsAsync(gh: LeafGhAsync, repository: string, number: number, count: number, limit?: number): Promise<BoardCommentPageV1> {
  return count === 0 ? { truncated: false, comments: [] } : readIssueCommentsAsync(gh, repository, number, limit);
}

export function readBlockedBy(input: GhInput, repository: string, number: number, count: number) {
  if (count === 0) return [];
  const blockedBy = decodeRestBlockedBy(readRestList(input, `repos/${repository}/issues/${number}/dependencies/blocked_by`), repository);
  if (blockedBy.length !== count) throw new BoardSourceError(`#${number} blocked-by links do not match the issue count`);
  return blockedBy;
}

export async function readBlockedByAsync(gh: LeafGhAsync, repository: string, number: number, count: number) {
  if (count === 0) return [];
  const blockedBy = decodeRestBlockedBy(await readRestListAsync(gh, `repos/${repository}/issues/${number}/dependencies/blocked_by`), repository);
  if (blockedBy.length !== count) throw new BoardSourceError(`#${number} blocked-by links do not match the issue count`);
  return blockedBy;
}

export function readIssueLabelers(input: GhInput, repository: string, number: number): ReadonlyMap<string, string | null> {
  return decodeRestIssueLabelers(readRestList(input, `repos/${repository}/issues/${number}/events`));
}

const OPEN_PR_PAGE_SIZE = 100;
const MAX_OPEN_PR_PAGES = 200;
const OPEN_PR_JQ = 'if type == "array" then map(if type == "object" then {number, state, draft, body, '
  + 'head: (if (.head | type) == "object" then {sha: .head.sha} else .head end), '
  + 'base: (if (.base | type) == "object" then {repo: (if (.base.repo | type) == "object" then {full_name: .base.repo.full_name} else .base.repo end)} else .base end)} '
  + 'else . end) else . end';

/** Read open PRs one bounded page at a time and project each row before assembling the list. */
export function readOpenPullRequests(input: GhInput, repository: string) {
  const path = `repos/${repository}/pulls?state=open&sort=updated&direction=desc`;
  const byNumber = new Map<number, ReturnType<typeof decodeRestOpenPullRequest>>();
  for (let page = 1; page <= MAX_OPEN_PR_PAGES; page += 1) {
    const endpoint = `${path}&per_page=${OPEN_PR_PAGE_SIZE}&page=${page}`;
    const rows = readGhJson(input, ['api', '--hostname', 'github.com', endpoint, '--jq', OPEN_PR_JQ]);
    if (!Array.isArray(rows)) throw new BoardSourceError(`${path} has no open PR list`);
    for (const row of rows) {
      const pr = decodeRestOpenPullRequest(row, repository);
      if (!byNumber.has(pr.number)) byNumber.set(pr.number, pr);
    }
    if (rows.length < OPEN_PR_PAGE_SIZE) return [...byNumber.values()];
  }
  throw new BoardSourceError(`${path} has more than ${MAX_OPEN_PR_PAGES} pages`);
}

export function readCommitChecks(input: GhInput, repository: string, headSha: string, filter: 'all' | 'latest' = 'all'): ReturnType<typeof decodeRestCheckRun>[] {
  return readRestObjectList(input, `repos/${repository}/commits/${headSha}/check-runs?filter=${filter}&per_page=100`, 'check_runs')
    .map(row => decodeRestCheckRun(row, headSha));
}

export function readCommitStatuses(input: GhInput, repository: string, headSha: string): BoardRollupContextV1[] {
  return readRestList(input, `repos/${repository}/commits/${headSha}/statuses`).map(decodeRestStatus);
}

export function readCommitCheckStates(input: GhInput, repository: string, headSha: string) {
  const checks = readCommitChecks(input, repository, headSha, 'latest');
  const statuses = new Map<string, BoardRollupContextV1>();
  // GitHub returns commit statuses newest first, including across pages.
  for (const status of readCommitStatuses(input, repository, headSha)) {
    if (!statuses.has(status.name)) statuses.set(status.name, status);
  }
  return [...checks, ...statuses.values()]
    .map(({ name, status, conclusion }) => ({ name, status, conclusion }));
}
