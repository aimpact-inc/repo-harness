import {
  bodyLinks,
  type BoardDailyRunInputV1,
  type BoardIssueBodyStateV1,
  type BoardRequiredContextsV1,
} from '../../../core/board/board-snapshot/board';
import { blockerKey, reachableOpenBlockers, readParkedItem, type BoardExternalBlockerV1 } from '../../../core/board/acceptance-gate/merge';
import type { RetroRunV1 } from '../../../core/board/acceptance-gate/retro';
import {
  type BoardParentReadV1,
  type BoardPullRequestReadV1,
  type BoardSubIssueReadV1,
} from '../../../core/board/source';
import { isRecord } from '../../../core/evidence/is-record';
import {
  BoardCollectError,
  GhOutputLimitError,
  readGhJson,
  readGhJsonWith,
  type GhCallResult,
  type GhInput,
  type LeafGhAsync,
} from '../collect-gh';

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


export {
  readBlockedBy,
  readBlockedByAsync,
  readCommitCheckStates,
  readCommitChecks,
  readCommitStatuses,
  readIssueComments,
  readIssueCommentsAsync,
  readIssueLabelers,
  readKnownIssueComments,
  readKnownIssueCommentsAsync,
  readLocalRepositoryId,
  readLocalRepositoryIdAsync,
  readOpenPullRequests,
  readRepositoryId,
} from '../github-reads';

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
