import { execFile, spawnSync, type ExecFileException } from 'child_process';
import { architecturePort, isArchitectureUnavailable, type ArchctxProviderOptions } from '../../core/architecture/contracts';
import { bodyLinks, linkedPullRequests, planFromComments, projectBoard, type BoardDailyRunInputV1, type BoardHostPortsV1,
  type BoardIssueBodyStateV1, type BoardPathOwnerV1, type BoardPathOwnersV1, type BoardRequiredContextsV1, type BoardSeatTerminalInputV1, type BoardSeatTerminalReadV1, type BoardV1,
} from '../../core/board/board';
import { linksTouchCredentials, prAutopilotParkRequirements } from '../../core/board/board-projection';
import { isAutopilotEnabled, type AutopilotMergeGateV1 } from '../../core/board/autopilot';
import { isAllowedEditPath } from '../../core/board/hazards';
import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { sha256Hex } from '../../core/evidence/sha256';
import { mergeHoldNeedsFullThread, prMergeNotes } from '../../core/board/merge';
import {
  BOARD_PAGE, BOARD_PARENT_COMMENT_LIMIT, BOARD_SUB_ISSUE_PAGES, BoardSourceError, decodeIssueComments, decodeRestBlockedBy,
  decodePullRequestsRead, decodeRestIssue, decodeRestPrCandidates, decodeRestRepairCandidates, decodeRestRepository,
  type BoardCommentPageV1, type BoardCommentV1, type BoardParentReadV1, type BoardPullRequestReadV1,
} from '../../core/board/source';
import { normalizeCapabilityPath } from '../../core/capabilities/registry';
import type { PullRequestReadinessV2, PullRequestSelectionV2 } from '../../core/publication/merge-readiness';
import { gitExecFile, gitSpawnSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import { collectPullRequestMergeReadiness } from '../publication/merge-readiness';
import { readAutopilotStateIfGitRepo } from './autopilot-store';
import { PULL_REQUEST_FIELDS, decodeDailyRun, decodeRequiredContexts, readExternalBlockers } from './collect-github';
import { acceptanceMerge, boardReadinessTransport, defaultBranchPolicy, fixDeltaFiles, generatedArtifactPaths, i3Paths, reviewScopeLineLimit, tierEvidence } from './collect-review-evidence';
import { acceptance, carriedPassContext, effectiveTier, requiredCheck, reviewRule, round3FixCheckContext, tierOf, type BoardReviewEvidenceV1, type FixDeltaInputV1 } from '../../core/board/review-rules';
import type { RetroRunV1 } from '../../core/board/retro';
import { execution, seatBranch, tooling } from './collect-seat-observations';
import { createKeyedSources, readinessKey, type KeyedSources } from './keyed-sources';

const GH_TIMEOUT_MS = 30_000;
/**
 * The stdout limit of one gh call. A read that reaches it fails with this
 * number, because the child is killed and its cut output is no JSON. The
 * process default of 1 MiB cut the pull request read of a parent with 92 PRs.
 */
export const GH_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
/**
 * The pull requests of one query of the pull request read. One PR printed
 * about 13 kB at #2207 (1 229 986 bytes for 96 PRs), so a group prints about
 * 260 kB, 1.6% of `GH_MAX_BUFFER_BYTES`.
 */
const PULL_REQUEST_GROUP = 20;


/** One group of the cross-referenced pull requests, each once, so a PR that names several sub-issues is read once. */
export function pullRequestsQuery(numbers: readonly number[]): string {
  return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {\n${
    numbers.map(number => `  pr${number}: pullRequest(number: ${number}) { ${PULL_REQUEST_FIELDS} }`).join('\n')}\n} }`;
}

/**
 * A failed board read. `httpStatus` is the provider status of the failed gh
 * call, and `endedWithoutExit` marks a gh call that a signal or the call
 * timeout ended. Both are short availability, not a broken board. A gh call
 * that never started (a launch error such as ENOENT) also has no exit status,
 * but it is a real failure, so it leaves `endedWithoutExit` false.
 */
export class BoardCollectError extends Error {
  constructor(message: string, readonly httpStatus: number | null = null, readonly endedWithoutExit = false) {
    super(message);
    this.name = 'BoardCollectError';
  }
}

/** A gh stdout that reached `GH_MAX_BUFFER_BYTES`: the product cannot take the answer in full, so no read reports it as an unavailable provider. */
export class GhOutputLimitError extends BoardCollectError {}

/** Whether one failed board read is short provider availability: a provider 5xx, or a gh call that ended with no exit status. */
export function boardAvailabilityFailure(error: unknown): error is BoardCollectError {
  return error instanceof BoardCollectError
    && (error.endedWithoutExit || (error.httpStatus !== null && error.httpStatus >= 500 && error.httpStatus <= 599));
}

/** One finished gh call, as spawnSync reports it. `signal`, the timeout error and a launch error explain a null status. */
export interface GhCallResult {
  readonly status: number | null; readonly stdout: string; readonly stderr?: string;
  readonly signal?: NodeJS.Signals | null; readonly error?: Error;
}

export interface BoardCollectInput {
  readonly repo_root: string;
  /** Explicit owner/name for reads whose repository is already known. */
  readonly repository?: string;
  readonly parent: number;
  readonly gh_bin?: string;
  /** Optional per-call gh timeout in ms; defaults to `GH_TIMEOUT_MS`. */
  readonly timeout_ms?: number;
  /** Effect seam for tests: answers each gh argument list, as spawnSync reports one: no exit status with the signal, the timeout error or the launch error. */
  readonly gh_runner?: (args: readonly string[]) => GhCallResult;
  /** Effect seam for tests: the single-PR readiness projection. */
  readonly readiness?: (selection: PullRequestSelectionV2) => PullRequestReadinessV2;
  /** Effect seam for tests: the archctx process of the path owner read. */
  readonly archctx?: ArchctxProviderOptions;
  readonly host: BoardHostPortsV1;
  readonly now?: () => Date;
}

export type GhInput = Pick<BoardCollectInput, 'repo_root' | 'gh_bin' | 'gh_runner' | 'timeout_ms'>;

function bufferLimitError(args: readonly string[]): GhOutputLimitError {
  return new GhOutputLimitError(`gh ${args.slice(0, 2).join(' ')} printed more than the ${GH_MAX_BUFFER_BYTES}-byte maxBuffer limit`);
}

/** A gh call killed at `GH_MAX_BUFFER_BYTES` is a `BoardCollectError` that names the limit: its signal is no short availability. */
export function runGh(input: GhInput, args: readonly string[]): GhCallResult {
  const result = input.gh_runner?.(args) ?? spawnSync(input.gh_bin ?? process.env.REPO_HARNESS_GH_BIN ?? 'gh', [...args], {
    cwd: input.repo_root, env: { ...process.env, GH_HOST: 'github.com' }, encoding: 'utf-8', timeout: input.timeout_ms ?? GH_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: GH_MAX_BUFFER_BYTES,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS') throw bufferLimitError(args);
  return result;
}

/** One gh call that prints JSON; a failed call or invalid JSON is a `BoardCollectError`. */
export function readGhJson(input: GhInput, args: readonly string[]): unknown {
  return ghJson(args, runGh(input, args));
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

/** One gh call that prints text; the board review and the board dispatch post their comments with it. A failed call is a `BoardCollectError`. */
export function runGhText(input: { readonly repo_root: string }, args: readonly string[], stdin?: string): string {
  const run = spawnSync(process.env.REPO_HARNESS_GH_BIN ?? 'gh', [...args], {
    cwd: input.repo_root, env: { ...process.env, GH_HOST: 'github.com' }, encoding: 'utf-8', input: stdin, timeout: GH_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: GH_MAX_BUFFER_BYTES,
  });
  if ((run.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS') throw bufferLimitError(args);
  if (run.error !== undefined || run.status !== 0) throw new BoardCollectError(`gh ${args.slice(0, 2).join(' ')} failed: ${(run.stderr || run.error?.message || '').trim().slice(0, 300)}`);
  return run.stdout.trim();
}

/** A gh call that a signal or the call timeout ended; a launch error has neither a signal nor the timeout code. */
function endedWithoutExitStatus(result: GhCallResult): boolean {
  return result.status === null && (result.signal != null || (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT');
}

function ghJson(args: readonly string[], result: GhCallResult): unknown {
  if (result.status !== 0) {
    const stderr = (result.stderr ?? '').trim();
    const status = /\(HTTP (\d{3})\)$/u.exec(stderr) ?? /^gh: HTTP (\d{3})$/mu.exec(stderr) ?? /^HTTP (\d{3}):/mu.exec(stderr);
    throw new BoardCollectError(`gh ${args.slice(0, 2).join(' ')} failed: ${stderr || `exit ${result.status}`}`, status === null ? null : Number(status[1]),
      endedWithoutExitStatus(result));
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new BoardCollectError(`gh ${args.slice(0, 2).join(' ')} returned invalid JSON`);
  }
}

function graphql(input: GhInput, query: string, variables: Readonly<Record<string, string | number>>): unknown {
  const args = ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`,
    ...Object.entries(variables).flatMap(([key, value]) => [typeof value === 'number' ? '-F' : '-f', `${key}=${value}`])];
  const response = readGhJson(input, args) as { data?: unknown; errors?: unknown } | null;
  if (response === null || typeof response !== 'object' || response.errors !== undefined) {
    throw new BoardCollectError(`GitHub GraphQL refused the board read: ${JSON.stringify(response?.errors ?? response).slice(0, 500)}`);
  }
  return response.data;
}

function dailyRun(input: BoardCollectInput, repository: string, branch: string): BoardDailyRunInputV1 {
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

/**
 * The required status contexts of one base branch: `required_status_checks.contexts` of its protection, the read that the publication
 * readiness also makes. GitHub is the only authority for the names, so a failed read or a missing, empty or non-string list is
 * `unavailable`, never a default name.
 */
function requiredContexts(input: BoardCollectInput, repository: string, base: string): BoardRequiredContextsV1 {
  let body: unknown;
  try {
    body = readGhJson(input, ['api', '--hostname', 'github.com', `repos/${repository}/branches/${encodeURIComponent(base)}/protection`]);
  } catch (error) {
    // Every failed protection read, an output-limit one included, is the board state `unavailable`; the message keeps the cause.
    if (error instanceof BoardCollectError) return { status: 'unavailable', reason: error.message };
    throw error;
  }
  return decodeRequiredContexts(body, base);
}

/** Each terminal with the current branch of its directory, read with git in that directory. The directory stays here. */
export function seatTerminalsWithBranches(terminals: readonly BoardSeatTerminalReadV1[]): readonly BoardSeatTerminalInputV1[] {
  return terminals.map(({ cwd, agent_pid: _agentPid, ...terminal }) => ({ ...terminal, branch: seatBranch(cwd) }));
}

const SPINNER_FRAMES = /[\u2800-\u28FF]/gu;
/** Elapsed-time counters such as `12s`, `1m 05s`, `2h`, `340ms` and `03:12`; they move while a stream hangs. Token counters such as `↓ 2.1k` stay. */
const ELAPSED_COUNTERS = /\b\d+(?:\.\d+)?\s?(?:ms|s|m|h)\b|\b\d{1,2}:\d{2}(?::\d{2})?\b/gu;

/** The hash of a seat screen without its Braille spinner frames and elapsed-time counters, which change while the agent makes no progress. */
export function seatScreenHash(text: string): string {
  return sha256Hex(text.replace(SPINNER_FRAMES, '').replace(ELAPSED_COUNTERS, ''));
}

/**
 * The owners of the changed paths of the open pull requests, from one
 * `archctx resolve` batch on the local model. An ambiguous path keeps its
 * entry. A failed run, a rejected model or an owner that is no capability
 * node makes every owner unavailable, because it does not name its path.
 */
export function pathOwners(
  input: Pick<BoardCollectInput, 'repo_root' | 'archctx'>,
  reads: readonly BoardPullRequestReadV1[],
  renameSources?: ReadonlyMap<number, readonly string[] | null>,
): BoardPathOwnersV1 {
  const paths = [...new Set(reads.filter(read => read.state === 'open').flatMap(read => [
    ...(read.files ?? []),
    ...(renameSources?.get(read.number) ?? []),
  ]))].sort();
  if (paths.length === 0) return { status: 'observed', owners: [] };
  const display = architecturePort('display');
  if (isArchitectureUnavailable(display)) return { status: 'unavailable', reason: display.code };
  const read = display.pathOwners(input.repo_root, paths, input.archctx);
  if (read.status === 'failed') return { status: 'unavailable', reason: read.code };
  const { resolution } = read;
  const fault = resolution.diagnostics.find(diagnostic => diagnostic.code !== 'AMBIGUOUS_MATCH');
  if (fault !== undefined) return { status: 'unavailable', reason: fault.code };
  const owners = new Map<string, BoardPathOwnerV1>();
  for (const match of resolution.matches) owners.set(match.filePath, { path: match.filePath, status: 'owned', capability: match.prefix });
  for (const path of resolution.unmappedPaths) owners.set(path, { path, status: 'unowned' });
  for (const diagnostic of resolution.diagnostics) owners.set(diagnostic.path, { path: diagnostic.path, status: 'ambiguous' });
  // The resolver answers each path in its normalized form; the board keys the owner by the GitHub path.
  return { status: 'observed', owners: Object.freeze(paths.map(path => ({ ...owners.get(normalizeCapabilityPath(path, input.repo_root))!, path }))) };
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

/** The parent, its sub-issues and their protocol evidence, via GitHub REST. */
export function readParent(input: GhInput & Pick<BoardCollectInput, 'repository' | 'parent' | 'now'>): {
  readonly parent: BoardParentReadV1;
  readonly observed_at: string;
  readonly bodies: ReadonlyMap<number, string>;
} {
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
  if (children.length !== root.sub_issue_count) throw new BoardSourceError('the sub-issue read does not match the parent count');
  const bodies = new Map<number, string>();
  const parentComments = readKnownIssueComments(input, repository, input.parent, root.comment_count, BOARD_PARENT_COMMENT_LIMIT);
  const subIssues = children.map(child => {
    const number = child.issue.number;
    if (bodies.has(number)) throw new BoardSourceError(`sub-issue #${number} is on more than one page`);
    if (child.parent?.number !== input.parent || child.parent.repository.toLowerCase() !== repository.toLowerCase()) {
      throw new BoardSourceError(`sub-issue #${number} does not name the selected parent`);
    }
    bodies.set(number, child.body);
    return {
      ...child.issue,
      comments: readKnownIssueComments(input, repository, number, child.comment_count),
      blocked_by: readBlockedBy(input, repository, number, child.blocker_count),
      pull_request_candidates: readTimelinePullRequests(input, repository, number),
    };
  });
  const search = encodeURIComponent(`repo:${repository} is:issue is:open in:title "CI repair"`);
  const repairs = decodeRestRepairCandidates(get(`search/issues?q=${search}&per_page=${BOARD_PAGE.repairs}`));
  const parent: BoardParentReadV1 = {
    repository: repo, parent: { ...root.issue, comments: parentComments }, sub_issues: subIssues, repair_candidates: repairs,
  };
  return { parent, observed_at: observedAt, bodies };
}

function readKnownIssueComments(input: GhInput, repository: string, number: number, count: number, limit?: number): BoardCommentPageV1 {
  return count === 0 ? { truncated: false, comments: [] } : readIssueComments(input, repository, number, limit);
}

function readBlockedBy(input: GhInput, repository: string, number: number, count: number) {
  if (count === 0) return [];
  const blockedBy = decodeRestBlockedBy(readRestList(input, `repos/${repository}/issues/${number}/dependencies/blocked_by`), repository);
  if (blockedBy.length !== count) throw new BoardSourceError(`#${number} blocked-by links do not match the issue count`);
  return blockedBy;
}

/** REST timeline pages carry comment bodies alongside cross-references. Keep one page in the subprocess buffer. */
function readTimelinePullRequests(input: GhInput, repository: string, number: number): readonly number[] {
  const candidates = new Set<number>();
  const path = `repos/${repository}/issues/${number}/timeline`;
  for (let page = 1; ; page++) {
    const endpoint = `${path}?per_page=${ISSUE_COMMENT_PAGE_SIZE}&page=${page}`;
    const rows = readGhJson(input, ['api', '--hostname', 'github.com', endpoint]);
    if (!Array.isArray(rows)) throw new BoardSourceError(`${path} has no timeline event list`);
    for (const candidate of decodeRestPrCandidates(rows, repository)) candidates.add(candidate);
    if (rows.length < ISSUE_COMMENT_PAGE_SIZE) return [...candidates].sort((left, right) => left - right);
  }
}

/** gh consumes the REST Link header and returns one array per page. */
function readRestList(input: GhInput, path: string, perPage = 100, pageLimit?: number): unknown[] {
  const pages = readGhJson(input, ['api', '--hostname', 'github.com', `${path}?per_page=${perPage}`, '--paginate', '--slurp']);
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) {
    throw new BoardSourceError(`${path} has no REST page list`);
  }
  if (pageLimit !== undefined && pages.length > pageLimit) throw new BoardSourceError(`${path} has more than ${pageLimit} pages`);
  return pages.flat();
}

/** The pull request read in groups of `PULL_REQUEST_GROUP`, one query each; the decoder gets the aliases of all groups as one answer. */
export function readPullRequests(input: GhInput, owner: string, name: string, numbers: readonly number[]): BoardPullRequestReadV1[] {
  if (numbers.length === 0) return [];
  const repository: Record<string, unknown> = {};
  for (let at = 0; at < numbers.length; at += PULL_REQUEST_GROUP) {
    const data = graphql(input, pullRequestsQuery(numbers.slice(at, at + PULL_REQUEST_GROUP)), { owner, name }) as { repository?: unknown } | null;
    if (data === null || typeof data !== 'object' || data.repository === null || typeof data.repository !== 'object') {
      throw new BoardSourceError('repository is not an object');
    }
    Object.assign(repository, data.repository);
  }
  return decodePullRequestsRead({ repository }, numbers);
}

/** One board read through a fresh keyed source store: the path of every act. */
export function collectBoard(input: BoardCollectInput): BoardV1 {
  return collectBoardThrough(input, createKeyedSources());
}

const PULL_REQUEST_FILE_PAGE = 100;
const PULL_REQUEST_FILE_LIMIT = 3000;

/** Complete paged REST files, rename sources, and per-file additions when GraphQL's 100-file window truncated; null if >3000 files or read fails. */
function pagedPullRequestFiles(
  runGh: (args: readonly string[]) => GhCallResult,
  repository: string,
  read: BoardPullRequestReadV1,
): {
  readonly files: readonly string[];
  readonly rename_sources: readonly string[];
  readonly file_additions: Readonly<Record<string, number>> | null;
} | null {
  const count = read.readiness_inputs.changed_files;
  if (!Number.isSafeInteger(count) || count < 1 || count > PULL_REQUEST_FILE_LIMIT) return null;
  const files: string[] = [];
  const renameSources: string[] = [];
  const additions: Record<string, number> = {};
  let hasAllAdditions = true;
  for (let page = 1; page <= Math.ceil(count / PULL_REQUEST_FILE_PAGE); page += 1) {
    const result = runGh(['api', '--hostname', 'github.com', `repos/${repository}/pulls/${read.number}/files?per_page=${PULL_REQUEST_FILE_PAGE}&page=${page}`]);
    let entries: unknown;
    try { entries = result.status === 0 ? JSON.parse(result.stdout) : null; } catch { return null; }
    if (!Array.isArray(entries)) return null;
    for (const entry of entries as { filename?: unknown; status?: unknown; previous_filename?: unknown; additions?: unknown }[]) {
      if (typeof entry?.filename !== 'string' || entry.filename === '') return null;
      if (entry.status === 'renamed' && (typeof entry.previous_filename !== 'string' || entry.previous_filename === '')) return null;
      files.push(entry.filename);
      if (typeof entry.previous_filename === 'string' && entry.previous_filename !== '') renameSources.push(entry.previous_filename);
      if (typeof entry.additions === 'number' && Number.isSafeInteger(entry.additions) && entry.additions >= 0) {
        const prev = Object.hasOwn(additions, entry.filename) ? additions[entry.filename]! : 0;
        Object.defineProperty(additions, entry.filename, { value: prev + entry.additions, enumerable: true, configurable: true, writable: true });
      } else {
        hasAllAdditions = false;
      }
    }
  }
  return files.length === count
    ? { files: Object.freeze(files), rename_sources: Object.freeze(renameSources), file_additions: hasAllAdditions ? Object.freeze(additions) : null }
    : null;
}

/** Read one closed issue body via REST; any HTTP, parse, or field failure records `unavailable` explicitly. */
function readIssueBody(
  runGh: (args: readonly string[]) => GhCallResult,
  repository: string,
  number: number,
): BoardIssueBodyStateV1 {
  const result = runGh(['api', '--hostname', 'github.com', `repos/${repository}/issues/${number}`]);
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

/** One board read through `sources`. Only the attention watcher keeps a store across reads. */
export function collectBoardThrough(input: BoardCollectInput, sources: KeyedSources): BoardV1 {
  const autopilot = readAutopilotStateIfGitRepo(input.repo_root)?.state ?? null;
  const autopilotEnabled = autopilot !== null && isAutopilotEnabled(autopilot);
  const { parent, observed_at: observedAt } = readParent(input);
  const repository = parent.repository.name_with_owner;
  const [owner, name] = repository.split('/') as [string, string];
  const candidates = [...new Set(parent.sub_issues.flatMap(issue => issue.pull_request_candidates))].sort((left, right) => left - right);
  const reads = readPullRequests(input, owner, name, candidates);
  const linked = linkedPullRequests(parent, reads);
  const open = linked.filter(read => read.state === 'open');
  const holdComments = new Map([...parent.sub_issues, ...open].filter(read => mergeHoldNeedsFullThread(read.comments))
    .map(read => [read.number, readIssueComments(input, repository, read.number)] as const));
  const externalBlockers = autopilotEnabled && planFromComments(parent.parent.comments).status === 'observed'
    ? readExternalBlockers(parent, open, (repo, number) => {
      const read = decodeRestIssue(readGhJson(input, ['api', '--hostname', 'github.com', `repos/${repo}/issues/${number}`]), repo, number);
      return { state: read.issue.state, blocked_by: readBlockedBy(input, repo, number, read.blocker_count),
        comments: readKnownIssueComments(input, repo, number, read.issue.state === 'open' ? read.comment_count : 0) };
    }) : [];
  const gh = (args: readonly string[]) => runGh(input, args);
  const readinessTransport = boardReadinessTransport(gh, repository);
  const readiness = open.map((read) => {
    const selection: PullRequestSelectionV2 = {
      provider_repository_id: String(parent.repository.database_id), repository, pr_number: read.number,
      expected_head_sha: read.head_sha, expected_base_sha: read.base_sha,
    };
    const key = readinessKey({ repository_id: parent.repository.database_id, default_branch: parent.repository.default_branch, read, reads });
    const now = input.now?.() ?? new Date();
    return sources.readiness(key, now, () => input.readiness?.(selection) ?? collectPullRequestMergeReadiness({
      ...selection, repo_root: input.repo_root, gh_bin: input.gh_bin, gh_runner: sources.transport(read, now, readinessTransport),
      fatal_read_error: error => error instanceof GhOutputLimitError,
    }));
  });
  const policy = defaultBranchPolicy(gh, repository, parent.repository.default_branch);
  const i3 = i3Paths(policy);
  const scopeLineLimit = reviewScopeLineLimit(policy);
  const generatedPaths = generatedArtifactPaths(policy);
  const pagedFiles = new Map<number, BoardPullRequestReadV1>();
  const evidence = new Map(open.map((read) => {
    if (read.files === null && read.readiness_inputs.changed_files > BOARD_PAGE.files) {
      const paged = pagedPullRequestFiles(gh, repository, read);
      if (paged !== null) {
        const resolved = Object.freeze({ ...read, files: paged.files, file_additions: paged.file_additions });
        pagedFiles.set(read.number, resolved);
        if (!paged.files.some(isAllowedEditPath)) {
          return [read.number, { rename_sources: paged.rename_sources, cleared_paths: [] }] as const;
        }
        const workflowEvidence = tierEvidence(gh, repository, resolved, i3, autopilotEnabled);
        return [read.number, { rename_sources: workflowEvidence.rename_sources === null ? null : paged.rename_sources, cleared_paths: workflowEvidence.cleared_paths }] as const;
      }
      return [read.number, { rename_sources: null, cleared_paths: [] }] as const;
    }
    return [read.number, tierEvidence(gh, repository, read, i3, autopilotEnabled)] as const;
  }));
  if (autopilotEnabled) {
    for (const raw of open) {
      const read = pagedFiles.get(raw.number) ?? raw;
      const current = holdComments.get(read.number) ?? read.comments;
      if (!current.truncated) continue;
      const parkCheck = prAutopilotParkRequirements(read, bodyLinks(repository, read.body), parent.sub_issues, evidence.get(read.number)?.rename_sources);
      if (!parkCheck.complete || parkCheck.parks.length === 0) continue;
      try {
        holdComments.set(read.number, readIssueComments(input, repository, read.number));
      } catch (error) {
        if (!(error instanceof BoardCollectError || error instanceof BoardSourceError)) throw error;
      }
    }
  }
  const resolvedLinked = linked.map(read => pagedFiles.get(read.number) ?? read);
  const pullRequests = reads.map((raw) => {
    const read = pagedFiles.get(raw.number) ?? raw;
    const full = read.state === 'open' ? holdComments.get(read.number) : undefined;
    return full === undefined || full.truncated ? read : Object.freeze({ ...read, comments: full });
  });
  for (const read of pullRequests) {
    if (read.state !== 'open') continue;
    const hops = [...carriedPassContext(read).hops];
    const r3Hop = round3FixCheckContext(read)?.hop;
    if (r3Hop !== undefined && r3Hop.blocking_paths !== null && r3Hop.blocking_paths.length > 0 && !hops.some(hop => hop.from === r3Hop.from && hop.to === r3Hop.to)) {
      hops.push(r3Hop);
    }
    if (hops.length === 0) continue;
    const current = evidence.get(read.number);
    if (current === undefined) continue;
    const collectedHops = hops.map(hop => ({ from: hop.from, to: hop.to, files: fixDeltaFiles(gh, repository, hop.from, hop.to) }));
    evidence.set(read.number, {
      ...current,
      fix_delta_files: collectedHops.length === 1 ? collectedHops[0]!.files : undefined,
      fix_delta_hops: collectedHops,
    });
  }
  const requiredContextsMap = new Map([...new Set(linked.map(read => read.base_ref))].map(base => [base, requiredContexts(input, repository, base)] as const));
  const reviewEvidence: BoardReviewEvidenceV1 = { i3_paths: i3, pull_requests: evidence };
  const tiers = new Map(parent.sub_issues.map(issue => [issue.number, tierOf(issue.labels)] as const));
  const autopilotGate: AutopilotMergeGateV1 | undefined = autopilotEnabled && autopilot !== null ? { low_tier_skip: autopilot.low_tier_skip } : undefined;
  const neededIssueNumbers = new Set<number>();
  for (const raw of open) {
    const resolved = pagedFiles.get(raw.number) ?? raw;
    const read = pullRequests.find(entry => entry.number === resolved.number) ?? resolved;
    const { closes, refs } = bodyLinks(repository, read.body);
    const scopeRefs = refs.filter(number => number !== parent.parent.number);
    if (closes.length === 0 && scopeRefs.length === 0) continue;
    const required = requiredContextsMap.get(read.base_ref);
    if (required === undefined) continue;
    const check = requiredCheck(read, required);
    const tier = effectiveTier(read, closes, refs, parent, tiers, reviewEvidence);
    const rule = reviewRule(read, tier, autopilotGate);
    const effective = rule === 'dual' ? 'high' : tier ?? 'high';
    if (effective === 'low') continue;
    const notes = autopilotGate === undefined ? null : prMergeNotes(read.body);
    const prEvidence = evidence.get(read.number);
    const fixDelta: FixDeltaInputV1 = prEvidence?.fix_delta_hops ?? prEvidence?.fix_delta_files;
    const carryOptions = { touches_credentials: linksTouchCredentials({ closes, refs }, parent.sub_issues) };
    const acc = acceptance(read, check, [tier], rule, notes?.verification, fixDelta, carryOptions);
    if (acc.status !== 'not_accepted') continue;
    for (const number of closes) neededIssueNumbers.add(number);
    for (const number of scopeRefs) neededIssueNumbers.add(number);
  }
  const issueBodies: Record<string, BoardIssueBodyStateV1> = {};
  for (const issueNumber of [...neededIssueNumbers].sort((left, right) => left - right)) {
    Object.defineProperty(issueBodies, String(issueNumber), {
      value: readIssueBody(gh, repository, issueNumber),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const seats = execution(input.host, String(input.parent), parent.repository.database_id, new Set(parent.sub_issues.map(issue => String(issue.number))),
    new Set(linked.map(read => String(read.number))), observedAt, seatTerminalsWithBranches, seatScreenHash);
  return projectBoard({
    observed_at: observedAt,
    parent,
    acceptance_merge: acceptanceMerge(policy),
    autopilot,
    hold_comments: holdComments,
    ...(externalBlockers.length === 0 ? {} : { autopilot_external_blockers: externalBlockers }),
    review_evidence: reviewEvidence,
    review_scope_line_limit: scopeLineLimit,
    review_i3_paths: i3,
    generated_artifact_paths: generatedPaths,
    issue_bodies: Object.freeze(issueBodies),
    pull_requests: pullRequests,
    readiness,
    required_contexts: requiredContextsMap,
    path_owners: pathOwners(input, resolvedLinked, new Map([...evidence].map(([number, entry]) => [number, entry.rename_sources]))),
    ...seats,
    daily_run: dailyRun(input, repository, parent.repository.default_branch),
    tooling: tooling(input.host),
  });
}
