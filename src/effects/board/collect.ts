import { execFile, spawnSync, type ExecFileException } from 'child_process';
import { architecturePort, isArchitectureUnavailable, type ArchctxProviderOptions } from '../../core/architecture/contracts';
import { bodyLinks, linkedPullRequests, planFromComments, projectBoard, type BoardDailyRunInputV1, type BoardHostPortsV1,
  type BoardIssueBodyStateV1, type BoardPathOwnerV1, type BoardPathOwnersV1, type BoardRequiredContextsV1, type BoardSeatTerminalInputV1, type BoardSeatTerminalReadV1, type BoardV1,
} from '../../core/board/board';
import { linksTouchCredentials } from '../../core/board/board-projection';
import { isAutopilotEnabled, type AutopilotMergeGateV1 } from '../../core/board/autopilot';
import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { sha256Hex } from '../../core/evidence/sha256';
import { prMergeNotes } from '../../core/board/merge';
import {
  BOARD_PAGE, BOARD_PARENT_COMMENT_LIMIT, BOARD_SUB_ISSUE_PAGES, BoardSourceError, decodeIssueComments, decodeRestBlockedBy,
  decodeRestIssue, decodeRestPrCandidates, decodeRestRepairCandidates, decodeRestRepository,
  type BoardCommentPageV1, type BoardCommentV1, type BoardParentReadV1, type BoardPullRequestFileV1, type BoardPullRequestReadV1, type BoardRollupContextV1,
} from '../../core/board/source';
import { decodeRestCheckRun, decodeRestHeadCommit, decodeRestPullRequest, decodeRestStatus, decodeRestWorkflow, decodeRestWorkflowRun } from '../../core/board/source-pull-request';
import { normalizeCapabilityPath } from '../../core/capabilities/registry';
import type { PullRequestReadinessV2, PullRequestSelectionV2 } from '../../core/publication/merge-readiness';
import { gitExecFile, gitSpawnSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import { collectPullRequestMergeReadiness } from '../publication/merge-readiness';
import { readAutopilotStateIfGitRepo } from './autopilot-store';
import { decodeDailyRun, decodeRequiredContexts, readExternalBlockers } from './collect-github';
import { acceptanceMerge, boardReadinessTransport, defaultBranchPolicy, fixDeltaFiles, generatedArtifactPaths, i3Paths, reviewScopeLineLimit, tierEvidence } from './collect-review-evidence';
import { acceptance, carriedPassContext, dualReview, effectiveTier, requiredCheck, reviewRule, round3FixCheckContext, tierOf, type BoardReviewEvidenceV1, type FixDeltaInputV1 } from '../../core/board/review-rules';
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

function readRestObjectList(input: GhInput, endpoint: string, key: string): unknown[] {
  const pages = readGhJson(input, ['api', '--hostname', 'github.com', endpoint, '--paginate', '--slurp']);
  if (!Array.isArray(pages) || pages.length === 0) throw new BoardSourceError(`${endpoint} has no pages`);
  const rows = pages.flatMap(page => {
    if (!Array.isArray(page?.[key])) throw new BoardSourceError(`${endpoint} has no ${key} list`);
    return page[key] as unknown[];
  });
  if (rows.length !== pages[0].total_count) throw new BoardSourceError(`${endpoint} has incomplete ${key}`);
  return rows;
}

/** The workflow names of the repository by workflow id, read once per board read on first use. */
function workflowNameReader(input: GhInput, repository: string): () => ReadonlyMap<number, string> {
  let names: ReadonlyMap<number, string> | undefined;
  return () => names ??= new Map(readRestObjectList(input, `repos/${repository}/actions/workflows?per_page=100`, 'workflows')
    .map(row => {
      const workflow = decodeRestWorkflow(row);
      return [workflow.id, workflow.name] as const;
    }));
}

function readRestRollup(input: GhInput, repository: string, headSha: string, workflowNames: () => ReadonlyMap<number, string>): readonly BoardRollupContextV1[] {
  const commit = `repos/${repository}/commits/${headSha}`;
  const checks = readRestObjectList(input, `${commit}/check-runs?filter=all&per_page=100`, 'check_runs')
    .map(row => decodeRestCheckRun(row, headSha));
  const workflows = checks.some(check => check.actions)
    ? new Map(readRestObjectList(input, `repos/${repository}/actions/runs?head_sha=${headSha}&per_page=100`, 'workflow_runs')
      .map(row => {
        const run = decodeRestWorkflowRun(row, headSha);
        const name = workflowNames().get(run.workflow_id);
        if (name === undefined) throw new BoardSourceError(`Actions workflow ${run.workflow_id} of ${headSha} is not in the workflow list`);
        return [run.suite_id, { name, event: run.event }] as const;
      }))
    : new Map();
  const statuses = readRestList(input, `${commit}/statuses`).map(decodeRestStatus);
  return [...checks.map(({ actions, suite_id, ...check }) => {
    const workflow = actions ? workflows.get(suite_id) ?? null : null;
    return { ...check, workflow, ...(actions && workflow === null ? { unbound_workflow_suite: suite_id } : {}) };
  }), ...statuses];
}

function readPullRequestComments(input: GhInput, repository: string, number: number, count: number): BoardCommentPageV1 {
  try {
    const thread = readKnownIssueComments(input, repository, number, count);
    return { truncated: thread.comments.length < count, comments: thread.comments };
  } catch (error) {
    if (!(error instanceof BoardCollectError) || error instanceof GhOutputLimitError) throw error;
    return { truncated: true, comments: [] };
  }
}

/** Read one metadata record per cross-referenced PR. Head-addressed checks and the file comparison use that selection. */
export function readPullRequests(input: GhInput, owner: string, name: string, numbers: readonly number[]): BoardPullRequestReadV1[] {
  const repository = `${owner}/${name}`;
  const get = (path: string) => readGhJson(input, ['api', '--hostname', 'github.com', `repos/${repository}/${path}`]);
  const rollups = new Map<string, readonly BoardRollupContextV1[]>();
  const workflowNames = workflowNameReader(input, repository);
  return numbers.map(number => {
    const target = () => decodeRestPullRequest(get(`pulls/${number}`), repository, number);
    const pr = target();
    const headCommittedAt = decodeRestHeadCommit(get(`git/commits/${pr.head_sha}`), pr.head_sha);
    const details = pagedPullRequestFiles(input, repository, number, pr.changed_files);
    if (details !== null && details.length > 0) {
      const after = target();
      if (after.head_sha !== pr.head_sha || after.base_sha !== pr.base_sha || after.changed_files !== pr.changed_files) {
        throw new BoardSourceError(`PR #${number} changed while reading files`);
      }
    }
    const comments = readPullRequestComments(input, repository, number, pr.comment_count);
    const rollup = rollups.get(pr.head_sha) ?? readRestRollup(input, repository, pr.head_sha, workflowNames);
    rollups.set(pr.head_sha, rollup);
    const additions = details?.every(file => file.additions !== null)
      ? Object.fromEntries(details.map(file => [file.path, file.additions!])) : null;
    const nonTest = details?.filter(file => !file.path.startsWith('tests/'));
    const nonTestChangedLines = nonTest?.every(file => file.additions !== null && file.deletions !== null)
      ? nonTest.reduce((sum, file) => sum + file.additions! + file.deletions!, 0) : null;
    return {
      number,
      url: pr.url,
      state: pr.state,
      is_draft: pr.is_draft,
      body: pr.body,
      base_ref: pr.base_ref,
      base_sha: pr.base_sha,
      head_ref: pr.head_ref,
      head_sha: pr.head_sha,
      merged_at: pr.merged_at,
      head_committed_at: headCommittedAt,
      files: details?.map(file => file.path) ?? null,
      file_details: details,
      has_renamed_files: details?.some(file => file.previous_path !== null) ?? null,
      file_additions: additions,
      non_test_changed_lines: nonTestChangedLines,
      comments,
      readiness_inputs: {
        changed_files: pr.changed_files, mergeable: pr.mergeable, cross_repository: pr.cross_repository,
        updated_at: pr.updated_at, review_comment_count: pr.review_comment_count, rollup,
      },
    };
  });
}

/** One board read through a fresh keyed source store: the path of every act. */
export function collectBoard(input: BoardCollectInput): BoardV1 {
  return collectBoardThrough(input, createKeyedSources());
}

const PULL_REQUEST_FILE_PAGE = 100;
const PULL_REQUEST_FILE_LIMIT = 3000;
const lineCount = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** The file list feeds both scope and rename evidence. */
function pagedPullRequestFiles(input: GhInput, repository: string, number: number, count: number): readonly BoardPullRequestFileV1[] | null {
  if (count > PULL_REQUEST_FILE_LIMIT) return null;
  const files = new Map<string, BoardPullRequestFileV1>();
  for (let page = 1; page <= Math.ceil(count / PULL_REQUEST_FILE_PAGE); page += 1) {
    const result = runGh(input, ['api', '--hostname', 'github.com', `repos/${repository}/pulls/${number}/files?per_page=${PULL_REQUEST_FILE_PAGE}&page=${page}`]);
    let entries: unknown;
    try { entries = result.status === 0 ? JSON.parse(result.stdout) : null; } catch { return null; }
    if (!Array.isArray(entries)) return null;
    for (const entry of entries as { filename?: unknown; status?: unknown; previous_filename?: unknown; additions?: unknown; deletions?: unknown }[]) {
      if (typeof entry?.filename !== 'string' || entry.filename === '' || typeof entry.status !== 'string' || files.has(entry.filename)) return null;
      const previous = typeof entry.previous_filename === 'string' && entry.previous_filename !== '' ? entry.previous_filename : null;
      if ((entry.status === 'renamed' || entry.status === 'copied') && previous === null) return null;
      files.set(entry.filename, {
        path: entry.filename, status: entry.status, previous_path: previous,
        additions: lineCount(entry.additions), deletions: lineCount(entry.deletions),
      });
    }
  }
  return files.size === count ? [...files.values()] : null;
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
  const evidence = new Map(open.map(read => [read.number, tierEvidence(gh, repository, read, i3, autopilotEnabled)] as const));
  const pullRequests = reads;
  for (const read of pullRequests) {
    if (read.state !== 'open') continue;
    const hops = [...carriedPassContext(read).hops];
    const r3Hop = round3FixCheckContext(read)?.hop;
    if (r3Hop !== undefined && !hops.some(hop => hop.from === r3Hop.from && hop.to === r3Hop.to)) {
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
    const read = pullRequests.find(entry => entry.number === raw.number) ?? raw;
    const { closes, refs } = bodyLinks(repository, read.body);
    const scopeRefs = refs.filter(number => number !== parent.parent.number);
    if (closes.length === 0 && scopeRefs.length === 0) continue;
    const required = requiredContextsMap.get(read.base_ref);
    if (required === undefined) continue;
    const check = requiredCheck(read, required);
    const tier = effectiveTier(read, closes, refs, parent, tiers, reviewEvidence);
    const touchesCredentials = linksTouchCredentials({ closes, refs }, parent.sub_issues);
    const rule = reviewRule(read, tier, dualReview(read, reviewEvidence, touchesCredentials), autopilotGate);
    if (rule === 'none' || rule === 'verified_low') continue;
    const notes = autopilotGate === undefined ? null : prMergeNotes(read.body);
    const prEvidence = evidence.get(read.number);
    const fixDelta: FixDeltaInputV1 = prEvidence?.fix_delta_hops ?? prEvidence?.fix_delta_files;
    const carryOptions = { touches_credentials: touchesCredentials, i3_paths: i3 };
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
    ...(externalBlockers.length === 0 ? {} : { autopilot_external_blockers: externalBlockers }),
    review_evidence: reviewEvidence,
    review_scope_line_limit: scopeLineLimit,
    review_i3_paths: i3,
    generated_artifact_paths: generatedPaths,
    issue_bodies: Object.freeze(issueBodies),
    pull_requests: pullRequests,
    readiness,
    required_contexts: requiredContextsMap,
    path_owners: pathOwners(input, linked, new Map([...evidence].map(([number, entry]) => [number, entry.rename_sources]))),
    ...seats,
    daily_run: dailyRun(input, repository, parent.repository.default_branch),
    tooling: tooling(input.host),
  });
}
