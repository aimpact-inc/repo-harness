// Background direction board collector. It runs only in the `operator serve`
// process on a timer; a GET reads `read()` and starts no work. For each registered
// repository that GitHub named (the Dev Activity collector) it reads, with `gh`, the
// open issues with the board label. Exactly one is the board. It never picks one
// of several, and it never writes.

import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import {
  decodeDirectionIssue,
  DIRECTION_BOARD_LABEL,
  type DirectionIssue,
  type DirectionSnapshotV1,
  type DirectionUnavailableReason,
} from '../../core/operator/direction';
import { boundedMap, DEV_ACTIVITY_REPOSITORY_CONCURRENCY, runDevActivityProcess, type DevActivityProcessRunner } from '../dev-activity/collector';
import { keepObservation, readRepository, startObservationLoop, type RepositoryObservation } from '../observation-loop';
import { readRepoHarnessRegistryStrictSnapshot } from '../repo-registry';
import { readConditional } from './github-conditional';

/** One GitHub request for each repository in each cycle. */
export const DIRECTION_COLLECT_INTERVAL_MS = 2 * 60_000;
export const DIRECTION_LEASE_MS = 10 * 60_000;
/** The first read waits only for the name, which a short read of its own gives. */
const DIRECTION_PENDING_RETRY_MS = 1_000;
export const GH_TIMEOUT_MS = 30_000;

export type RepositoryCache<S, R extends string> =
  | { readonly state: 'ready'; readonly snapshot: S }
  | { readonly state: 'unavailable'; readonly reason: R };
export type DirectionRepositoryCache = RepositoryCache<DirectionSnapshotV1, DirectionUnavailableReason>;
/** What the collector itself can answer in place of a snapshot. */
type CollectorReason = 'direction_pending' | 'registry_unavailable' | 'repository_not_found' | 'github_unavailable';

export interface DirectionCollectorOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** The Dev Activity collector is the only source of each repository's GitHub name; undefined means not read yet. */
  readonly read_github: (repositoryId: string) => string | null | undefined;
  readonly interval_ms?: number;
  readonly run_process?: DevActivityProcessRunner;
  readonly now?: () => Date;
  readonly first_cycle_after?: Promise<void>;
  /** Collect only repositories leased by `read()`, and evict expired repositories from memory. */
  readonly on_demand?: boolean;
  /** A repository with something that still has to go to GitHub is read without a lease. */
  readonly waits?: (repositoryId: string) => boolean;
  readonly lease_ms?: number;
}

export interface RepositoryCollectorHandle<C> {
  /** Cache read only; never starts work. */
  readonly read: (repositoryId: string) => C;
  /** A repository registered since the last cycle, so a read is pending and not refused until the next one. */
  readonly registered: (repositoryId: string) => void;
  readonly settled: () => Promise<void>;
  readonly close: () => Promise<void>;
}
export type DirectionCollectorHandle = RepositoryCollectorHandle<DirectionRepositoryCache>;

/** One read of one repository from GitHub. */
export interface RepositoryReadInput {
  readonly id: string;
  readonly github: string | null;
  readonly env: NodeJS.ProcessEnv;
  readonly run: DevActivityProcessRunner;
  readonly signal: AbortSignal;
  readonly now: Date;
}

export const ghChildEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  ({ ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', NO_COLOR: '1' });

export type BoardRead =
  | { readonly state: 'board'; readonly issue: DirectionIssue; readonly etag: string | null }
  | { readonly state: 'same' }
  | { readonly state: 'unavailable'; readonly reason: DirectionUnavailableReason };

/** The one read of a repository's board. With the tag of the last read, GitHub can answer that it is the same. */
export async function readBoardIssue({ github, env, run, signal }: Omit<RepositoryReadInput, 'id' | 'now'>, etag: string | null = null): Promise<BoardRead> {
  const unavailable = (reason: DirectionUnavailableReason): BoardRead => ({ state: 'unavailable', reason });
  if (github === null || !GITHUB_REPOSITORY.test(github)) return unavailable('github_unknown');
  // GitHub lists a pull request as an issue; a pull request is never the board.
  const fields = '[.[] | select(.pull_request == null) | {number, title, url: .html_url, updated_at, body: (.body // "")}]';
  const read = await readConditional({ path: `repos/${github}/issues?state=open&labels=${DIRECTION_BOARD_LABEL}&per_page=100`, jq: fields, etag, env, run, signal, timeout_ms: GH_TIMEOUT_MS });
  if (read.state === 'same') return read;
  if (read.state === 'failed' || !Array.isArray(read.value)) return unavailable('github_unavailable');
  if (read.value.length === 0) return unavailable('board_missing');
  if (read.value.length > 1) return unavailable('board_ambiguous');
  try {
    const issue = decodeDirectionIssue(read.value[0]);
    // The answer must be an issue of the repository that the query named.
    return issue.url === `https://github.com/${github}/issues/${issue.number}` ? { state: 'board', issue, etag: read.etag } : unavailable('direction_invalid');
  } catch {
    return unavailable('direction_invalid');
  }
}

/** Collect at start, then every interval after the previous cycle settles. Cycles never overlap. */
export function startRepositoryCollector<S, R extends string>(
  options: DirectionCollectorOptions, collect: (input: RepositoryReadInput) => Promise<RepositoryCache<S, R | CollectorReason>>,
): RepositoryCollectorHandle<RepositoryCache<S, R | CollectorReason>> {
  type Cache = RepositoryCache<S, R | CollectorReason>;
  const env = ghChildEnv(options.env ?? process.env);
  const run = options.run_process ?? runDevActivityProcess;
  const now = options.now ?? (() => new Date());
  const interval = options.interval_ms ?? DIRECTION_COLLECT_INTERVAL_MS;
  const onDemand = options.on_demand === true;
  const leaseMs = options.lease_ms ?? DIRECTION_LEASE_MS;
  const leases = new Map<string, number>();
  let knownRegisteredIds: ReadonlySet<string> | null = null;
  // What waits from an earlier run goes to GitHub without a reader.
  let demandResolved = !onDemand || options.waits !== undefined;
  let releaseDemand: (() => void) | null = null;
  const demandReady = demandResolved ? undefined : new Promise<void>((resolve) => { releaseDemand = resolve; });
  const ensureDemanded = () => {
    if (demandResolved) return;
    demandResolved = true;
    releaseDemand?.();
    releaseDemand = null;
  };
  const firstCycleAfter = demandReady !== undefined
    ? (options.first_cycle_after ? Promise.all([options.first_cycle_after, demandReady]).then(() => {}) : demandReady)
    : options.first_cycle_after;
  // The last answer of each repository, with the GitHub name that it belongs to. `fresh` is one since the last full
  // gap: a retry for a missing name does not ask GitHub for it again.
  let answers = new Map<string, { readonly github: string | null; readonly cache: Cache; readonly fresh: boolean }>();
  let namePending = false;

  const loop = startObservationLoop<RepositoryObservation<Cache>, CollectorReason>({
    cycle: async ({ signal, publish }) => {
      let ids: string[];
      try { ids = readRepoHarnessRegistryStrictSnapshot({ env }).repos.map(repo => repo.id); }
      catch { knownRegisteredIds = null; return { state: 'observed', value: { registry: 'failed' } }; }
      knownRegisteredIds = new Set(ids);
      const nowMs = performance.now();
      if (onDemand) {
        for (const [id, until] of leases) if (until <= nowMs) leases.delete(id);
      }
      const targetIds = onDemand ? ids.filter(id => leases.has(id) || options.waits?.(id) === true) : ids;
      const names = new Map(targetIds.map(id => [id, options.read_github(id)]));
      const again = namePending;
      namePending = [...names.values()].includes(undefined);
      // An answer ends with its registration, its lease, and with the GitHub name that it was read from.
      answers = new Map([...answers].filter(([id, { github }]) => names.get(id) === github && names.has(id))
        .map(([id, answer]) => [id, { ...answer, fresh: answer.fresh && again }]));
      const observed = (complete: boolean): RepositoryObservation<Cache> =>
        ({ registry: 'ok', repositories: new Map([...answers].map(([id, { cache }]) => [id, cache])), complete: !onDemand && complete });
      // An answer that ended is not served while the reads of this cycle run.
      publish(observed(false));
      await boundedMap(targetIds, DEV_ACTIVITY_REPOSITORY_CONCURRENCY, async (id) => {
        const github = names.get(id);
        if (signal.aborted || github === undefined || answers.get(id)?.fresh === true) return;
        answers.set(id, { github, cache: await collect({ id, github, env, run, signal, now: now() }), fresh: true });
        // Each answer is served when its own read returns, not after the read of every repository.
        publish(observed(false));
      });
      return signal.aborted ? { state: 'unavailable', reason: 'github_unavailable' } : { state: 'observed', value: observed(!namePending) };
    },
    keep: keepObservation,
    failure: 'direction_pending',
    interval_ms: () => (namePending ? Math.min(interval, DIRECTION_PENDING_RETRY_MS) : interval),
    first_cycle_after: firstCycleAfter,
  });
  return Object.freeze({
    registered: (repositoryId: string): void => {
      if (knownRegisteredIds !== null) knownRegisteredIds = new Set([...knownRegisteredIds, repositoryId]);
    },
    read: (repositoryId: string): Cache => {
      if (onDemand) {
        leases.set(repositoryId, performance.now() + leaseMs);
        ensureDemanded();
        if (knownRegisteredIds !== null && !knownRegisteredIds.has(repositoryId)) {
          return { state: 'unavailable', reason: 'repository_not_found' };
        }
        if (!answers.has(repositoryId)) loop.wake();
      }
      const read = readRepository(loop.read(), repositoryId, 'direction_pending', knownRegisteredIds?.has(repositoryId));
      return 'value' in read ? read.value : { state: 'unavailable', reason: read.reason };
    },
    settled: () => (demandResolved ? loop.settled() : Promise.resolve()),
    close: async () => {
      const closing = loop.close();
      ensureDemanded();
      await closing;
    },
  });
}

export const startDirectionCollector = (options: DirectionCollectorOptions, collect: (input: RepositoryReadInput) => Promise<DirectionRepositoryCache>): DirectionCollectorHandle =>
  startRepositoryCollector(options, collect);
