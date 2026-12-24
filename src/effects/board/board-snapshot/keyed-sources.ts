import { GIT_OID_SOURCE } from '../../../core/evidence/git-oid';
import { sha256Hex } from '../../../core/evidence/sha256';
import { BOARD_PULL_REQUEST_FILE_LIMIT, type BoardPullRequestReadV1 } from '../../../core/board/source';
import type { BoardReadinessV1 } from '../../../core/board/board-contract';
import type { PullRequestReadinessV2 } from '../../../core/publication/merge-readiness';

/** The inputs outside a key (branch protection, review-bot accounts, the local generated-artifact run) age out after this. */
export const KEYED_SOURCE_MAX_AGE_MS = 60 * 60_000;

/** The readiness stack walk stops at this depth; a longer chain is not keyed. */
const STACK_DEPTH_LIMIT = 20;

/**
 * Blockers whose readiness answer is not stored: torn, failed or still-computing
 * reads, plus thread-resolution blockers whose bare UI resolution GitHub REST
 * cannot observe directly.
 */
const UNSTABLE_BLOCKERS: ReadonlySet<string> = new Set([
  'provider_unavailable', 'provider_data_incomplete', 'changed_during_read', 'mergeability_pending',
  'unresolved_threads', 'unanswered_bot_threads',
]);

import type { GhAnswer, GhRunner } from '../github-reads';

interface Entry<T> {
  readonly value: T;
  readonly at_ms: number;
}

export type ReadinessContents = Map<string, Entry<Pick<GhAnswer, 'status' | 'stdout'>>>;

export interface ReadinessObservation {
  readonly readiness: PullRequestReadinessV2;
  readonly contents: ReadinessContents;
}

function expired(entry: Entry<unknown>, nowMs: number): boolean {
  return nowMs - entry.at_ms >= KEYED_SOURCE_MAX_AGE_MS;
}

/**
 * The readiness answers of a board, each under the digest of its inputs, and
 * the content-addressed provider answers under their SHA. One store serves one
 * act, or the attention watcher for its process lifetime; an act never gets the
 * store of another call.
 */
export interface KeyedSources {
  /** The stored answer of `key` when it is younger than the maximum age; otherwise `read` runs. A null key always reads. */
  readiness(key: string | null, now: Date, read: () => PullRequestReadinessV2): BoardReadinessV1;
  /** Only stable, content-addressed answers seed a worker. It returns newly observed entries with their original ages. */
  readinessAsync(key: string | null, now: Date, read: (contents: ReadinessContents) => Promise<ReadinessObservation>): Promise<BoardReadinessV1>;
  /** `next` with the content-addressed reads of one pull request at `head_sha` on `base_sha` answered from the store. */
  transport(selection: { readonly head_sha: string; readonly base_sha: string }, now: Date, next: GhRunner): GhRunner;
  /** The stored closed/merged pull request read for `key` when younger than the maximum age; undefined on a miss or null key. */
  getPullRequest(key: string | null, now: Date): BoardPullRequestReadV1 | undefined;
  /** Store a complete closed or merged pull request read under its `closedPullRequestKey`. Open or incomplete reads are ignored. */
  setPullRequest(repository: string, read: BoardPullRequestReadV1, now: Date): void;
}

export function createKeyedSources(contents: ReadinessContents = new Map(), updates?: ReadinessContents): KeyedSources {
  const answers = new Map<string, Entry<BoardReadinessV1>>();
  const pullRequests = new Map<string, Entry<BoardPullRequestReadV1>>();
  // A key that no read asks for again stays in the map, so each lookup removes every aged entry: the watcher store stays bounded.
  const sweep = (nowMs: number): void => {
    for (const map of [answers, contents, pullRequests] as Map<string, Entry<unknown>>[]) {
      for (const [key, entry] of map) if (expired(entry, nowMs)) map.delete(key);
    }
  };
  const getReadiness = (key: string | null, now: Date) => {
    sweep(now.getTime());
    return key === null ? undefined : answers.get(key)?.value;
  };
  const remember = (key: string | null, now: Date, readiness: PullRequestReadinessV2) => {
    const answer = Object.freeze({ readiness, observed_at: now.toISOString() });
    if (key !== null && !readiness.blockers.some(blocker => UNSTABLE_BLOCKERS.has(blocker.code))) answers.set(key, { value: answer, at_ms: now.getTime() });
    return answer;
  };
  return {
    readiness(key, now, read) {
      return getReadiness(key, now) ?? remember(key, now, read());
    },
    async readinessAsync(key, now, read) {
      const stored = getReadiness(key, now);
      if (stored !== undefined) return stored;
      const result = await read(contents);
      for (const [path, entry] of result.contents) contents.set(path, entry);
      return remember(key, now, result.readiness);
    },
    transport(selection, now, next) {
      return (args) => {
        const key = contentKey(args, selection);
        const stored = key === null ? undefined : contents.get(key);
        if (stored !== undefined && !expired(stored, now.getTime())) return stored.value;
        const answer = next(args);
        if (key !== null && stableContent(args[1]!, answer)) {
          const { status, stdout } = answer;
          const entry = { value: { status, stdout }, at_ms: now.getTime() };
          contents.set(key, entry);
          updates?.set(key, entry);
        }
        return answer;
      };
    },
    getPullRequest(key, now) {
      sweep(now.getTime());
      return key === null ? undefined : pullRequests.get(key)?.value;
    },
    setPullRequest(repository, read, now) {
      sweep(now.getTime());
      if (read.state === 'open' || read.comments.truncated) return;
      if (read.files === null && read.readiness_inputs.changed_files <= BOARD_PULL_REQUEST_FILE_LIMIT) return;
      const key = closedPullRequestKey({
        repository,
        number: read.number,
        updated_at: read.readiness_inputs.updated_at,
        state: read.state,
      });
      if (key !== null) pullRequests.set(key, { value: read, at_ms: now.getTime() });
    },
  };
}

/**
 * Key for a cached closed or merged pull request read. Null when `updated_at` is
 * absent or the timeline already reports the pull request open, so the read runs again.
 */
export function closedPullRequestKey(input: {
  readonly repository: string;
  readonly number: number;
  readonly updated_at: string | null;
  readonly state?: 'open' | 'closed' | 'merged' | null;
}): string | null {
  if (input.updated_at === null || input.state === 'open') return null;
  return JSON.stringify([input.repository.toLowerCase(), input.number, input.updated_at]);
}

const SHA = GIT_OID_SOURCE;
/**
 * Content-addressed reads: a path that names its commit, the rollback parent
 * pull request (stored only once merged), and the jobs and annotations of one
 * run attempt and check run. The pull requests of a commit are not stored: the
 * list can gain a pull request later.
 */
const BY_SHA = [new RegExp(`/contents/[^?]+\\?ref=${SHA}$`, 'u'), new RegExp(`/git/commits/${SHA}$`, 'u'),
  /\/pulls\/\d+$/u, /\/actions\/runs\/\d+\/attempts\/\d+\/jobs\?per_page=\d+&page=\d+$/u, /\/check-runs\/\d+\/annotations\?per_page=100$/u];
/** The changed-file pages belong to the head and base of the pull request that reads them. */
const FILE_PAGE = /\/pulls\/\d+\/files\?per_page=\d+&page=\d+$/u;

function contentKey(args: readonly string[], selection: { readonly head_sha: string; readonly base_sha: string }): string | null {
  if (args.length !== 4 || args[0] !== 'api' || args[2] !== '--hostname' || args[3] !== 'github.com') return null;
  const path = args[1]!;
  if (FILE_PAGE.test(path)) return JSON.stringify([selection.head_sha, selection.base_sha, path]);
  return BY_SHA.some(pattern => pattern.test(path)) ? JSON.stringify([path]) : null;
}

function json(stdout: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(stdout);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * Only a final answer is stored: a merged pull request (the rollback parent),
 * the jobs of a finished attempt, and GitHub's 404 for an absent file at a SHA.
 */
function stableContent(path: string, answer: GhAnswer): boolean {
  if (answer.status === 1) return path.includes('/contents/') && json(answer.stdout)?.status === '404';
  if (answer.status !== 0) return false;
  if (/\/pulls\/\d+$/u.test(path)) return json(answer.stdout)?.merged === true;
  if (path.includes('/attempts/')) {
    const body = json(answer.stdout);
    const jobs = body?.jobs;
    // Cache only a complete single-page attempt: a partial page cannot prove later pages are final.
    return Array.isArray(jobs) && jobs.length > 0 && body?.total_count === jobs.length
      && jobs.every(job => typeof (job as { conclusion?: unknown } | null)?.conclusion === 'string');
  }
  return true;
}

/** The open base pull requests from the head of `read` down to the default branch; null when a link is not in `reads` or the chain does not end. */
function stackLinks(read: BoardPullRequestReadV1, reads: readonly BoardPullRequestReadV1[], defaultBranch: string): unknown[] | null {
  const links: unknown[] = [];
  const seen = new Set([read.number]);
  for (let baseRef = read.base_ref; baseRef !== defaultBranch;) {
    if (links.length === STACK_DEPTH_LIMIT) return null;
    const bases = reads.filter(entry => entry.head_ref === baseRef && entry.state === 'open');
    if (bases.length !== 1 || seen.has(bases[0]!.number)) return null;
    const base = bases[0]!;
    seen.add(base.number);
    links.push([base.number, base.state, base.head_sha, base.base_ref, base.base_sha, base.readiness_inputs.cross_repository]);
    baseRef = base.base_ref;
  }
  return links;
}

/**
 * The digest of every readiness input that the REST board read observes: the
 * selection, the identity, the PR update timestamp and inline review comment
 * count, the head-commit rollup and the stack links. Null when the read misses
 * one of them, so the pull request is read again.
 */
export function readinessKey(input: { readonly repository_id: number; readonly default_branch: string; readonly read: BoardPullRequestReadV1; readonly reads: readonly BoardPullRequestReadV1[] }): string | null {
  const { read } = input;
  const inputs = read.readiness_inputs;
  if (inputs.updated_at === null || inputs.review_comment_count === null) return null;
  const stack = stackLinks(read, input.reads, input.default_branch);
  if (stack === null) return null;
  const facts = [
    input.repository_id, read.number, read.head_sha, read.head_ref, read.base_sha, read.base_ref, input.default_branch,
    read.state, read.is_draft, read.merged_at, read.body, inputs.changed_files, inputs.mergeable,
    inputs.updated_at, inputs.review_comment_count,
    inputs.rollup.map(context => [context.type, context.name, context.status, context.conclusion, context.completed_at, context.details_url]),
    stack,
  ];
  return sha256Hex(JSON.stringify(facts));
}
