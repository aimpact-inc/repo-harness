import { execFile, type ExecFileException } from 'child_process';
import {
  bodyLinks,
  type BoardDailyRunInputV1,
  type BoardIssueBodyStateV1,
  type BoardRequiredContextsV1,
} from '../../core/board/board';
import { blockerKey, reachableOpenBlockers, readParkedItem, type BoardExternalBlockerV1 } from '../../core/board/merge';
import type { RetroRunV1 } from '../../core/board/retro';
import {
  BoardSourceError,
  decodeIssueComments,
  decodeRestBlockedBy,
  decodeRestIssueLabelers,
  decodeRestOpenPullRequest,
  type BoardCommentPageV1,
  type BoardCommentV1,
  type BoardParentReadV1,
  type BoardPullRequestReadV1,
  type BoardRollupContextV1,
  type BoardSubIssueReadV1,
} from '../../core/board/source';
import { decodeRestCheckRun, decodeRestStatus } from '../../core/board/source-pull-request';
import { isRecord } from '../../core/evidence/is-record';
import { gitExecFile, gitSpawnSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import {
  BoardCollectError,
  GH_MAX_BUFFER_BYTES,
  GH_TIMEOUT_MS,
  GhOutputLimitError,
  bufferLimitError,
  ghJson,
  readGhJson,
  readGhJsonWith,
  readRestList,
  readRestListAsync,
  readRestObjectList,
  type GhCallResult,
  type GhInput,
  type LeafGhAsync,
} from './collect-gh';

export function decodeDailyRun(body: unknown, branch: string): BoardDailyRunInputV1 {
  const runs = (body as { workflow_runs?: unknown } | null)?.workflow_runs;
  if (!Array.isArray(runs)) return { status: 'unavailable', reason: 'github_unavailable' };
  const run = runs[0] as Record<string, unknown> | undefined;
  if (run === undefined) return { status: 'unavailable', reason: 'no_daily_run' };
  // The response must be the run the query asked for (same rule as the operator tests collector).
  if (run.event !== 'schedule' || run.head_branch !== branch || run.path !== '.github/workflows/ci.yml' || run.status !== 'completed'
    || typeof run.html_url !== 'string' || typeof run.created_at !== 'string' || (run.conclusion !== null && typeof run.conclusion !== 'string')) {
    return { status: 'unavailable', reason: 'daily_run_invalid' };
  }
  return { status: 'observed', run_url: run.html_url, conclusion: run.conclusion as string | null, created_at: run.created_at };
}

export function decodeRequiredContexts(body: unknown, base: string): BoardRequiredContextsV1 {
  const contexts = (body as { required_status_checks?: { contexts?: unknown } | null } | null)?.required_status_checks?.contexts;
  if (!Array.isArray(contexts) || contexts.length === 0 || !contexts.every(context => typeof context === 'string' && context !== '')) {
    return { status: 'unavailable', reason: `the protection of ${base} requires no status check context list` };
  }
  return { status: 'observed', contexts: Object.freeze([...contexts as string[]]) };
}

export function dailyRun(input: GhInput, repository: string, branch: string): BoardDailyRunInputV1 {
  let body: unknown;
  try {
    body = readGhJson(input, ['api', '--hostname', 'github.com',
      `repos/${repository}/actions/workflows/ci.yml/runs?event=schedule&status=completed&per_page=1&branch=${encodeURIComponent(branch)}`]);
  } catch (error) {
    if (error instanceof BoardCollectError && !(error instanceof GhOutputLimitError)) return { status: 'unavailable', reason: 'github_unavailable' };
    throw error;
  }
  return decodeDailyRun(body, branch);
}

export async function dailyRunAsync(gh: LeafGhAsync, repository: string, branch: string): Promise<BoardDailyRunInputV1> {
  let body: unknown;
  try {
    body = await readGhJsonWith(gh, ['api', '--hostname', 'github.com',
      `repos/${repository}/actions/workflows/ci.yml/runs?event=schedule&status=completed&per_page=1&branch=${encodeURIComponent(branch)}`]);
  } catch (error) {
    if (error instanceof BoardCollectError && !(error instanceof GhOutputLimitError)) return { status: 'unavailable', reason: 'github_unavailable' };
    throw error;
  }
  return decodeDailyRun(body, branch);
}

export interface BaseProtectionReadV1 {
  readonly contexts: BoardRequiredContextsV1;
  /** Raw `required_status_checks` from a successful protection read, reused by merge readiness. */
  readonly required_status_checks?: Record<string, unknown>;
}

function decodeBaseProtection(body: unknown, base: string): BaseProtectionReadV1 {
  const contexts = decodeRequiredContexts(body, base);
  const rawChecks = isRecord(body) && isRecord(body.required_status_checks) ? body.required_status_checks : undefined;
  return rawChecks === undefined ? { contexts } : { contexts, required_status_checks: rawChecks };
}

/**
 * The required status contexts of one base branch: `required_status_checks.contexts` of its protection, the read that the publication
 * readiness also makes. GitHub is the only authority for the names, so a failed read or a missing, empty or non-string list is
 * `unavailable`, never a default name.
 */
export function readBaseProtection(input: GhInput, repository: string, base: string): BaseProtectionReadV1 {
  let body: unknown;
  try {
    body = readGhJson(input, ['api', '--hostname', 'github.com', `repos/${repository}/branches/${encodeURIComponent(base)}/protection`]);
  } catch (error) {
    // Every failed protection read, an output-limit one included, is the board state `unavailable`; the message keeps the cause.
    if (error instanceof BoardCollectError) return { contexts: { status: 'unavailable', reason: error.message } };
    throw error;
  }
  return decodeBaseProtection(body, base);
}

export async function readBaseProtectionAsync(gh: LeafGhAsync, repository: string, base: string): Promise<BaseProtectionReadV1> {
  let body: unknown;
  try {
    body = await readGhJsonWith(gh, ['api', '--hostname', 'github.com', `repos/${repository}/branches/${encodeURIComponent(base)}/protection`]);
  } catch (error) {
    if (error instanceof BoardCollectError) return { contexts: { status: 'unavailable', reason: error.message } };
    throw error;
  }
  return decodeBaseProtection(body, base);
}

export function requiredContexts(input: GhInput, repository: string, base: string): BoardRequiredContextsV1 {
  return readBaseProtection(input, repository, base).contexts;
}

export async function requiredContextsAsync(gh: LeafGhAsync, repository: string, base: string): Promise<BoardRequiredContextsV1> {
  return (await readBaseProtectionAsync(gh, repository, base)).contexts;
}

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

/** The same local admission, query and decoders, with cancellable children for resident observers. */
export async function readLocalRepositoryIdAsync(input: {
  readonly repo_root: string; readonly gh_bin?: string; readonly env: NodeJS.ProcessEnv; readonly signal: AbortSignal;
}, isGitHubRemote: (url: string) => boolean): Promise<number | null> {
  const env = withoutRepositorySelectingGitEnv(input.env);
  delete env.GH_REPO;
  const remotes = await gitExecFile(REMOTE_FETCH_ARGS, { cwd: input.repo_root, env, signal: input.signal });
  if (!hasGitHubRemote(remotes, isGitHubRemote)) return null;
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

const RETRO_RUN_PAGE = 100;
const CI_RUN_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._:/()-]{0,127}$/u;
const CI_WORKFLOW_PATH = '.github/workflows/ci.yml';
const isValidRunTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));

/** Read Actions workflow runs for one merged PR within its lifetime, classified as full vs draft fast runs. */
export function readPrCiRuns(
  input: GhInput,
  repository: string,
  pr: { readonly number: number; readonly head_ref: string; readonly merged_at: string | null },
): RetroRunV1[] {
  const pull = readGhJson(input, ['api', '--hostname', 'github.com', `repos/${repository}/pulls/${pr.number}`]) as { created_at?: unknown } | null;
  if (!isValidRunTime(pull?.created_at) || pr.merged_at === null) {
    throw new BoardCollectError(`the lifetime of PR #${pr.number} is unavailable`);
  }
  const created = encodeURIComponent(`${pull.created_at}..${pr.merged_at}`);
  const body = readGhJson(input, ['api', '--hostname', 'github.com',
    `repos/${repository}/actions/runs?branch=${encodeURIComponent(pr.head_ref)}&event=pull_request&created=${created}&per_page=${RETRO_RUN_PAGE}`]) as { total_count?: unknown; workflow_runs?: unknown } | null;
  const runs = body?.workflow_runs;
  if (!Array.isArray(runs) || typeof body?.total_count !== 'number') {
    throw new BoardCollectError(`the Actions runs of PR #${pr.number} are not a run list`);
  }
  if (body.total_count > runs.length) {
    throw new BoardCollectError(`PR #${pr.number} has more than ${RETRO_RUN_PAGE} Actions runs`);
  }
  const parsed: RetroRunV1[] = [];
  for (const entry of runs) {
    const value = entry as Record<string, unknown> | null;
    const { id, name, display_title, path, status, conclusion, created_at, run_started_at, updated_at } = value ?? {};
    if (!Number.isSafeInteger(id) || typeof status !== 'string' || (conclusion !== null && typeof conclusion !== 'string')
      || !isValidRunTime(created_at) || !isValidRunTime(run_started_at) || !isValidRunTime(updated_at)) {
      throw new BoardCollectError(`an Actions run of PR #${pr.number} has an invalid field`);
    }
    const ci_workflow = typeof path === 'string' ? path === CI_WORKFLOW_PATH : name !== 'Test budget';
    const title = typeof display_title === 'string' ? display_title : null;
    const ci_kind = ci_workflow && ((typeof name === 'string' && name.includes('(draft-fast)')) || (title !== null && title.includes('(draft-fast)')))
      ? 'draft_fast'
      : 'full';
    parsed.push({
      id: id as number,
      name: typeof name === 'string' && CI_RUN_NAME.test(name) ? name : null,
      conclusion,
      created_at,
      started_at: run_started_at,
      updated_at,
      completed: status === 'completed',
      ci_workflow,
      ...(ci_workflow ? { ci_kind } : {}),
    });
  }
  return parsed;
}

function parseIssueBodyResult(number: number, result: GhCallResult): BoardIssueBodyStateV1 {
  if (result.status !== 0) {
    return Object.freeze({ status: 'unavailable', reason: `gh api issue #${number} failed (exit ${result.status ?? 'signal'})` });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return Object.freeze({ status: 'unavailable', reason: `gh api issue #${number} returned invalid JSON` });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return Object.freeze({ status: 'unavailable', reason: `gh api issue #${number} returned non-object JSON` });
  }
  const record = parsed as { number?: unknown; body?: unknown; labels?: unknown };
  if (record.number !== number || !Object.hasOwn(record, 'body') || (record.body !== null && typeof record.body !== 'string')) {
    return Object.freeze({ status: 'unavailable', reason: `gh api issue #${number} has an unreadable body field` });
  }
  const labels = Array.isArray(record.labels)
    ? Object.freeze(record.labels.map(entry => (entry as { name?: unknown } | null)?.name).filter((label): label is string => typeof label === 'string' && label !== ''))
    : undefined;
  return Object.freeze({
    status: 'observed',
    body: record.body ?? '',
    ...(labels === undefined ? {} : { labels }),
  });
}

/** Read one closed issue body via REST; any HTTP, parse, or field failure records `unavailable` explicitly. */
export function readIssueBody(
  runGh: (args: readonly string[]) => GhCallResult,
  repository: string,
  number: number,
): BoardIssueBodyStateV1 {
  return parseIssueBodyResult(number, runGh(['api', '--hostname', 'github.com', `repos/${repository}/issues/${number}`]));
}

export async function readIssueBodyAsync(gh: LeafGhAsync, repository: string, number: number): Promise<BoardIssueBodyStateV1> {
  return parseIssueBodyResult(number, await gh(['api', '--hostname', 'github.com', `repos/${repository}/issues/${number}`]));
}

function externalBlockerSeeds(
  parent: BoardParentReadV1,
  prs: readonly BoardPullRequestReadV1[],
): { readonly items: ReadonlyMap<number, BoardSubIssueReadV1>; readonly seeds: readonly number[] } {
  const repository = parent.repository.name_with_owner;
  const items = new Map(parent.sub_issues.map(item => [item.number, item] as const));
  const seeds = prs.flatMap(pr => {
    const { closes, refs } = bodyLinks(repository, pr.body);
    const linked = [...closes, ...refs].filter(number => items.has(number));
    const open = linked.filter(number => items.get(number)?.state === 'open');
    return open.length > 0 ? open : linked;
  });
  return { items, seeds: [...new Set(seeds)] };
}

/** Resolve the live graph from the issues of open PRs. An external vertex is read once per board. */
export function readExternalBlockers(
  parent: BoardParentReadV1,
  prs: readonly BoardPullRequestReadV1[],
  readBlocker: (repository: string, number: number) => Pick<BoardSubIssueReadV1, 'state' | 'blocked_by' | 'comments'>,
): readonly BoardExternalBlockerV1[] {
  const repository = parent.repository.name_with_owner;
  const { items, seeds } = externalBlockerSeeds(parent, prs);
  const external = new Map<string, BoardExternalBlockerV1>();
  reachableOpenBlockers(repository, seeds, ref => {
    const local = ref.repository.toLowerCase() === repository.toLowerCase() ? items.get(ref.number) : undefined;
    if (local !== undefined) return local;
    const key = blockerKey(ref);
    const known = external.get(key);
    if (known !== undefined) return known;
    const read = readBlocker(ref.repository, ref.number);
    const blocker = { ...ref, state: read.state, blocked_by: read.blocked_by,
      parked: read.state === 'open' && readParkedItem('issue', ref.number, read.comments) !== null };
    external.set(key, blocker);
    return blocker;
  });
  return [...external.values()];
}

/** Async counterpart of `readExternalBlockers`: reads each wave of unseen external vertices concurrently. */
export async function readExternalBlockersAsync(
  parent: BoardParentReadV1,
  prs: readonly BoardPullRequestReadV1[],
  readBlocker: (repository: string, number: number) => Promise<Pick<BoardSubIssueReadV1, 'state' | 'blocked_by' | 'comments'>>,
): Promise<readonly BoardExternalBlockerV1[]> {
  const repository = parent.repository.name_with_owner;
  const { items, seeds } = externalBlockerSeeds(parent, prs);
  const external = new Map<string, BoardExternalBlockerV1>();
  const seen = new Set<string>();
  const follow = (
    ref: { readonly repository: string; readonly number: number },
    node: Pick<BoardSubIssueReadV1, 'blocked_by'> | undefined,
  ) => (node?.blocked_by ?? [])
    .filter(edge => edge.state === 'open')
    .map(edge => ({ repository: edge.repository ?? ref.repository, number: edge.number }));
  let frontier = seeds.flatMap(number => follow({ repository, number }, items.get(number)));
  while (frontier.length > 0) {
    const unique: { readonly repository: string; readonly number: number }[] = [];
    for (const ref of frontier) {
      const key = blockerKey(ref);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(ref);
    }
    if (unique.length === 0) break;
    const toFetch = unique.filter(ref => !(ref.repository.toLowerCase() === repository.toLowerCase() && items.has(ref.number)));
    const settled = await Promise.allSettled(toFetch.map(async ref => ({ ref, read: await readBlocker(ref.repository, ref.number) })));
    const failed = settled.find((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
    const fetchedByKey = new Map(settled.map(entry => {
      const { ref, read } = (entry as PromiseFulfilledResult<{ ref: { readonly repository: string; readonly number: number }; read: Pick<BoardSubIssueReadV1, 'state' | 'blocked_by' | 'comments'> }>).value;
      return [blockerKey(ref), read] as const;
    }));
    const nextFrontier: { readonly repository: string; readonly number: number }[] = [];
    for (const ref of unique) {
      const local = ref.repository.toLowerCase() === repository.toLowerCase() ? items.get(ref.number) : undefined;
      if (local !== undefined) {
        if (local.state !== 'closed') nextFrontier.push(...follow(ref, local));
        continue;
      }
      const key = blockerKey(ref);
      const read = fetchedByKey.get(key)!;
      const blocker = { ...ref, state: read.state, blocked_by: read.blocked_by,
        parked: read.state === 'open' && readParkedItem('issue', ref.number, read.comments) !== null };
      external.set(key, blocker);
      if (read.state !== 'closed') nextFrontier.push(...follow(ref, read));
    }
    frontier = nextFrontier;
  }
  return [...external.values()];
}
