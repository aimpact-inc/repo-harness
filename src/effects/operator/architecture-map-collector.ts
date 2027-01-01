// Background architecture map collector (PRD G11). It runs only in the
// `operator serve` process on a timer; GET reads `read()` and starts no work.
//
// A full cycle reads the repository registry, then runs one child process per
// registered repository, because the model export, git and archctx run
// synchronously. The child is the setup collector's supervised process: it
// leads its own process group, which the deadline and close kill. Line counts
// and import counts come from git and archctx in that child, never from the
// browser. The open PRs come from the Dev Activity cache in this process and
// reach the child in a private temporary file, because the child resolves
// their owners with archctx. The tests layer comes from the tests collector's
// cache in this process, overlaid on read without restarting the child. A repository whose child fails keeps no older map: the map always
// names the commit it describes. The working-tree constraints are the one part
// with a history: this process keeps each checkout's clean baseline in memory
// and compares the child's newest read with it.
//
// `architecture-map-watch.ts` finds an edit in a checkout whose map a page
// shows. The cycle that it asks for reads only that repository.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ARCHITECTURE_MAP_CONSTRAINT_BUDGET_MS,
  ARCHITECTURE_MAP_PR_BUDGET_MS,
  ARCHITECTURE_MAP_WORKER_REASONS,
  archctxRefusal,
  decodeArchitectureMap,
  retainSameCommitCleanMeasurements,
  withTestCoverage,
  withWorktreeConstraints,
  type ArchitectureMapUnavailableV1,
  type ArchitectureMapUnavailableReason,
  type ArchitectureMapV1,
  type ArchitectureMapWorkerReason,
  type ArchitecturePullRequestsSource,
  type ArchitectureTestsSource,
  type ArchitectureWorktreeConstraintsV1,
} from '../../core/operator/architecture-map';
import { advanceConstraints, type ConstraintHistory } from '../../core/operator/architecture-map-constraint-delta';
import { decodeWorktreeConstraintRead, type WorktreeConstraintObservation, type WorktreeConstraintRead } from '../../core/architecture/worktree-constraints';
import { readRepoHarnessRegistryStrictSnapshot } from '../repo-registry';
import { PROCESS_GROUP_CALL_TIMEOUT_OVERHEAD_MS } from '../process-runner';
import { withHeavyChildSlot } from '../process-budget';
import { runSetupProcess, type SetupProcessRunner } from '../setup/collector';
import { executionChildEnvironment } from '../git/execution-child-environment';
import { keepObservation, readRepository, startObservationLoop, type RepositoryObservation } from '../observation-loop';
import { startArchitectureMapWatch } from './architecture-map-watch';

/** The gap between two full cycles; each costs about 5 s of archctx and git per repository. */
export const ARCHITECTURE_MAP_COLLECT_INTERVAL_MS = 5 * 60_000;
/** Lease duration for on-demand repository collection before evicting the cached map and history. */
export const ARCHITECTURE_MAP_LEASE_MS = 10 * 60_000;
// Keep the other reads' 120 s allowance when the PR layer and the constraint
// read spend their full budgets, including the provider's process-group
// termination backstop.
export const ARCHITECTURE_MAP_WORKER_TIMEOUT_MS = 120_000 + ARCHITECTURE_MAP_PR_BUDGET_MS + ARCHITECTURE_MAP_CONSTRAINT_BUDGET_MS + 2 * PROCESS_GROUP_CALL_TIMEOUT_OVERHEAD_MS;
export const ARCHITECTURE_MAP_CHILD_ENTRY = fileURLToPath(new URL('./architecture-map-worker.ts', import.meta.url));

export type ArchitectureMapRepositoryCache =
  | { readonly state: 'ready'; readonly map: ArchitectureMapV1 }
  | ArchitectureMapUnavailableV1;

export interface ArchitectureMapCollectorOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly interval_ms?: number;
  /** The gap between two change checks, which is also the quiet period of a changed tree. */
  readonly watch_interval_ms?: number;
  readonly timeout_ms?: number;
  readonly run_process?: SetupProcessRunner;
  /** The open PRs from the Dev Activity cache; without it the PR impact layer stays `dev_activity_pending`. */
  readonly read_pull_requests?: (repositoryId: string) => ArchitecturePullRequestsSource;
  /**
   * The first cycle starts when this settles: `operator serve` passes the Dev Activity
   * collector's first cycle, so the first map does not read the PR source while it is still pending.
   */
  readonly first_cycle_after?: Promise<void>;
  /** The tests collector's cache read; without it the tests layer stays `tests_pending`. */
  readonly read_tests?: (repositoryId: string) => ArchitectureTestsSource;
  /** Collect only repositories leased by `read()` or `measure()`, and evict expired repositories from memory. */
  readonly on_demand?: boolean;
  readonly lease_ms?: number;
}

/** The constraint section of one published map, with the checkout state that its newest evaluation read. */
export interface ArchitectureConstraintEvidence {
  readonly section: ArchitectureWorktreeConstraintsV1;
  /** null when the newest read has no evaluation. */
  readonly snapshot: WorktreeConstraintObservation['snapshot'] | null;
}

export interface ArchitectureMapCollectorHandle {
  /** Cache read only; never starts work. It records that a page shows this map, which the change check needs. */
  readonly read: (repositoryId: string) => ArchitectureMapRepositoryCache;
  /** A repository registered since the last cycle, so a read is pending and not refused until the next one. */
  readonly registered: (repositoryId: string) => void;
  /**
   * Asks for a child of one repository, or for a full cycle. Requests that arrive while a
   * cycle runs share the next one, which then starts at once. A full cycle that is still
   * busy with other repositories serves a repository before them.
   */
  readonly wake: (repositoryId?: string) => void;
  /**
   * The constraint evidence of a child that starts after this call. The running
   * cycle serves it when it has not reached the repository yet. null: that child
   * gave no map, the repository is not registered, or the wait was cancelled.
   */
  readonly measure: (repositoryId: string, signal: AbortSignal) => Promise<ArchitectureConstraintEvidence | null>;
  readonly settled: () => Promise<void>;
  readonly close: () => Promise<void>;
}

const INVALID = { state: 'unavailable', reason: 'architecture_map_invalid' } as const;

/** The child's failure: one of its own reasons, or archctx's codes with the archctx shape. */
function childFailure(record: Record<string, unknown>): ArchitectureMapUnavailableV1 {
  if (record.reason === 'archctx_error') return archctxRefusal(record.code, record.reason_code) ?? INVALID;
  return (ARCHITECTURE_MAP_WORKER_REASONS as readonly unknown[]).includes(record.reason)
    ? { state: 'unavailable', reason: record.reason as ArchitectureMapWorkerReason }
    : INVALID;
}

/** The map of one child, and the constraint read that it made before the map. The read stands when the map failed. */
interface ChildResult { readonly cache: ArchitectureMapRepositoryCache; readonly constraints: WorktreeConstraintRead }

const UNREAD: WorktreeConstraintRead = { kind: 'gap', reason: 'contract_invalid' };
const withoutRead = (cache: ArchitectureMapUnavailableV1): ChildResult => ({ cache, constraints: UNREAD });

function childConstraints(value: unknown): WorktreeConstraintRead {
  try { return decodeWorktreeConstraintRead(value); } catch { return UNREAD; }
}

function childMap(record: Record<string, unknown>, repositoryId: string): ArchitectureMapRepositoryCache {
  if (record.ok === false) return childFailure(record);
  try {
    const map = decodeArchitectureMap(record.snapshot);
    return map.repository_id === repositoryId ? { state: 'ready', map } : INVALID;
  } catch {
    return INVALID;
  }
}

/** The child's one result line, checked against the repository it was asked for. */
function childResult(stdout: string, repositoryId: string): ChildResult {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return withoutRead(INVALID); }
  const record = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (record?.id !== repositoryId) return withoutRead(INVALID);
  return { cache: childMap(record, repositoryId), constraints: childConstraints(record.constraints) };
}

interface Checkout { readonly id: string; readonly path: string }

interface Waiter {
  readonly repositoryId: string;
  readonly settle: (evidence: ArchitectureConstraintEvidence | null) => void;
}

/**
 * Collect at start, or once `first_cycle_after` settles, then every interval after the previous full cycle settles.
 * Cycles never overlap. A repository is published when its child returns, not when the cycle ends.
 * Keep rule: a repository whose child fails keeps no older map, because the map always names the commit it
 * describes. A cycle that throws keeps the last cache.
 */
export function startArchitectureMapCollector(options: ArchitectureMapCollectorOptions = {}): ArchitectureMapCollectorHandle {
  const env = { ...process.env, ...options.env };
  const run = options.run_process ?? runSetupProcess;
  const tests = options.read_tests ?? (() => ({ state: 'unavailable', reason: 'tests_pending' } as const));
  // Cache only the latest overlay per immutable base map. Weak keys release
  // retired maps; repeated display reads refresh the Tests lease but do not
  // re-decode the entire map when that source has not changed.
  const coverage = new WeakMap<ArchitectureMapV1, { source: object | string; map: ArchitectureMapV1 }>();
  const currentCoverage = (map: ArchitectureMapV1, repositoryId: string): ArchitectureMapV1 => {
    let source: ArchitectureTestsSource;
    try {
      source = tests(repositoryId);
      if (source.state === 'ready' && source.snapshot.repository_id !== repositoryId) source = { state: 'unavailable', reason: 'tests_invalid' };
    } catch {
      source = { state: 'unavailable', reason: 'tests_invalid' };
    }
    const key = source.state === 'ready' ? source.snapshot : source.reason;
    const previous = coverage.get(map);
    if (previous?.source === key) return previous.map;
    let next: ArchitectureMapV1;
    try { next = withTestCoverage(map, source); }
    catch { next = withTestCoverage(map, { state: 'unavailable', reason: 'tests_invalid' }); }
    coverage.set(map, { source: key, map: next });
    return next;
  };
  const onDemand = options.on_demand === true;
  const leaseMs = options.lease_ms ?? ARCHITECTURE_MAP_LEASE_MS;

  // By checkout path. A failed child or registry read drops the published map, never this.
  const histories = new Map<string, ConstraintHistory>();
  const leases = new Map<string, number>();
  let knownRegisteredIds: ReadonlySet<string> | null = null;
  let demandResolved = !onDemand;
  let releaseDemand: (() => void) | null = null;
  const demandReady = onDemand ? new Promise<void>((resolve) => { releaseDemand = resolve; }) : undefined;
  const ensureDemanded = () => {
    if (demandResolved) return;
    demandResolved = true;
    releaseDemand?.();
    releaseDemand = null;
  };
  const firstCycleAfter = onDemand
    ? (options.first_cycle_after ? Promise.all([options.first_cycle_after, demandReady]).then(() => {}) : demandReady)
    : options.first_cycle_after;
  const waiters = new Set<Waiter>();
  const settleWaiters = (which: (waiter: Waiter) => boolean) => {
    for (const waiter of [...waiters].filter(which)) { waiters.delete(waiter); waiter.settle(null); }
  };
  /** The repositories to read before the next full cycle. */
  const changed = new Set<string>();
  let inFlightId: string | null = null;
  let requested = false;
  let closed = false;
  // A cycle of one repository does not postpone the others, so the full cycle keeps its own due time.
  const interval = options.interval_ms ?? ARCHITECTURE_MAP_COLLECT_INTERVAL_MS;
  let fullDue = 0;

  const collect = async (repositoryId: string, measured: WorktreeConstraintObservation | null, signal: AbortSignal): Promise<ChildResult> => {
    const pullRequests = options.read_pull_requests?.(repositoryId) ?? { state: 'unavailable', reason: 'dev_activity_pending' };
    const dir = mkdtempSync(join(tmpdir(), 'repo-harness-architecture-prs-'));
    const file = join(dir, 'pull-requests.json');
    const constraintsFile = join(dir, 'constraints.json');
    let result: Awaited<ReturnType<SetupProcessRunner>>;
    try {
      writeFileSync(file, JSON.stringify(pullRequests), { mode: 0o600 });
      writeFileSync(constraintsFile, JSON.stringify(measured), { mode: 0o600 });
      const invoke = () => run([ARCHITECTURE_MAP_CHILD_ENTRY, repositoryId, file, constraintsFile], {
        cwd: process.cwd(), env: executionChildEnvironment(env), service: 'architecture-map-collector',
        timeout_ms: options.timeout_ms ?? ARCHITECTURE_MAP_WORKER_TIMEOUT_MS, signal,
      });
      result = options.run_process ? await invoke() : await withHeavyChildSlot(invoke, signal);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    if (!result.ok) return withoutRead({ state: 'unavailable', reason: result.code === 'timeout' ? 'architecture_map_timeout' : 'architecture_map_process_failed' });
    return childResult(result.stdout, repositoryId);
  };

  /** Adds one constraint read to the checkout's history. */
  const advance = (path: string, read: WorktreeConstraintRead, map: Pick<ArchitectureMapV1, 'commit' | 'archctx_version'>): ArchitectureWorktreeConstraintsV1 => {
    const { history, section } = advanceConstraints(histories.get(path) ?? null, read, map);
    if (history === null) histories.delete(path); else histories.set(path, history);
    return section;
  };

  /** Puts the comparison of the child's constraint read on its map. */
  const compose = (path: string, map: ArchitectureMapV1, constraints: WorktreeConstraintRead): { readonly map: ArchitectureMapV1; readonly evidence: ArchitectureConstraintEvidence } => {
    const composed = withWorktreeConstraints(map, advance(path, constraints, map));
    const section = composed.layers.worktree_constraints;
    const snapshot = constraints.kind === 'observation' && section.measurement.state !== 'unavailable' ? constraints.snapshot : null;
    return { map: composed, evidence: { section, snapshot } };
  };

  const wake = (repositoryId?: string) => {
    ensureDemanded();
    if (repositoryId === undefined) requested = true; else changed.add(repositoryId);
    loop.wake();
  };
  const lease = (repositoryId: string) => {
    if (!onDemand) return;
    leases.set(repositoryId, performance.now() + leaseMs);
    ensureDemanded();
    const state = loop.read();
    const hasEntry = state.state === 'observed' && state.value.registry === 'ok' && state.value.repositories.has(repositoryId);
    if (!hasEntry && inFlightId !== repositoryId && (knownRegisteredIds === null || knownRegisteredIds.has(repositoryId))) {
      changed.add(repositoryId);
      loop.wake();
    }
  };
  const watch = startArchitectureMapWatch({ env, interval_ms: options.watch_interval_ms, changed: wake });
  const loop = startObservationLoop<RepositoryObservation<ArchitectureMapRepositoryCache>, ArchitectureMapUnavailableReason>({
    cycle: async ({ signal, previous, publish }) => {
      const held = previous.state === 'observed' && previous.value.registry === 'ok' ? previous.value.repositories : null;
      const now = performance.now();
      if (onDemand) {
        for (const [id, until] of leases) if (until <= now) leases.delete(id);
      }
      const full = requested || waiters.size > 0 || held === null || now >= fullDue;
      requested = false;
      let repos: readonly Checkout[] = [];
      try {
        try { repos = readRepoHarnessRegistryStrictSnapshot({ env }).repos; }
        catch { knownRegisteredIds = null; return { state: 'observed', value: { registry: 'failed' } }; }
        knownRegisteredIds = new Set(repos.map(repo => repo.id));
        const activeRepos = onDemand
          ? repos.filter(repo => leases.has(repo.id) || [...waiters].some(waiter => waiter.repositoryId === repo.id))
          : repos;
        for (const path of [...histories.keys()]) if (!activeRepos.some(repo => repo.path === path)) histories.delete(path);
        // A repository is published when its child returns, not when the cycle ends. Each cycle starts
        // from the previous cycle's repositories, so a repository not reached yet keeps its older map,
        // as `states = new Map(states).set(id, cache)` did on main.
        const next = new Map<string, ArchitectureMapRepositoryCache>(
          onDemand
            ? [...(held ?? [])].filter(([id]) => activeRepos.some(repo => repo.id === id))
            : (held ?? []),
        );
        // One repository at a time: each child runs archctx and git over the whole tree. A repository that a caller waits for or that changed goes first.
        let left: readonly Checkout[] = full ? activeRepos : activeRepos.filter(repo => changed.has(repo.id));
        let again = false;
        while (left.length > 0) {
          const first = left.find(entry => changed.has(entry.id) || [...waiters].some(waiter => waiter.repositoryId === entry.id));
          // A change that follows the repository's own read does not wait for all the others, but at least every second child serves them.
          const reread: Checkout | undefined = first === undefined && !again ? activeRepos.find(entry => changed.has(entry.id)) : undefined;
          const repo = first ?? reread ?? left[0]!;
          again = reread !== undefined;
          // Before the mark, so that a change during the mark asks for one more child.
          changed.delete(repo.id);
          inFlightId = repo.id;
          try {
          await watch.mark(repo.path, signal);
          if (signal.aborted) return { state: 'unavailable', reason: 'architecture_map_process_failed' };
          left = left.filter(entry => entry !== repo);
          const served = [...waiters].filter(waiter => waiter.repositoryId === repo.id);
          for (const waiter of served) waiters.delete(waiter);
          let evidence: ArchitectureConstraintEvidence | null = null;
          try {
            const { cache, constraints } = await collect(repo.id, histories.get(repo.path)?.latest ?? null, signal)
              .catch(() => withoutRead({ state: 'unavailable', reason: 'architecture_map_process_failed' }));
            if (signal.aborted) return { state: 'unavailable', reason: 'architecture_map_process_failed' };
            if (cache.state === 'ready') {
              const composed = compose(repo.path, cache.map, constraints);
              evidence = composed.evidence;
              const prev = next.get(repo.id);
              next.set(repo.id, { state: 'ready', map: prev?.state === 'ready' ? retainSameCommitCleanMeasurements(prev.map, composed.map) : composed.map });
            } else {
              // An evaluation names its own commit and provider. A gap names neither, so the history stays as it is.
              if (constraints.kind === 'observation') advance(repo.path, constraints, { commit: constraints.snapshot.headSha, archctx_version: constraints.providerVersion });
              next.set(repo.id, cache);
            }
            publish({ registry: 'ok', repositories: new Map(next), complete: !onDemand && !full });
          } finally {
            for (const waiter of served) waiter.settle(evidence);
          }
          } finally {
            if (inFlightId === repo.id) inFlightId = null;
          }
        }
        // A repository that left the registry or whose lease expired keeps no map.
        for (const id of [...next.keys()]) if (!activeRepos.some(repo => repo.id === id)) next.delete(id);
        return { state: 'observed', value: { registry: 'ok', repositories: next, complete: !onDemand } };
      } finally {
        // A repository that this cycle cannot name has no child to wait for.
        settleWaiters(waiter => !repos.some(repo => repo.id === waiter.repositoryId));
        for (const id of changed) if (!repos.some(repo => repo.id === id)) changed.delete(id);
        if (full) fullDue = performance.now() + interval;
      }
    },
    keep: keepObservation,
    failure: 'architecture_map_process_failed',
    interval_ms: () => {
      if (requested || waiters.size > 0 || changed.size > 0) return 0;
      if (onDemand && leases.size === 0) return interval;
      return Math.max(0, fullDue - performance.now());
    },
    first_cycle_after: firstCycleAfter,
  });
  return Object.freeze({
    registered: (repositoryId: string): void => {
      if (knownRegisteredIds !== null) knownRegisteredIds = new Set([...knownRegisteredIds, repositoryId]);
    },
    read: (repositoryId: string): ArchitectureMapRepositoryCache => {
      watch.use(repositoryId);
      lease(repositoryId);
      if (onDemand && knownRegisteredIds !== null && !knownRegisteredIds.has(repositoryId)) {
        return { state: 'unavailable', reason: 'repository_not_found' };
      }
      const read = readRepository(loop.read(), repositoryId, 'architecture_map_pending', knownRegisteredIds?.has(repositoryId));
      if (!('value' in read)) return { state: 'unavailable', reason: read.reason };
      return read.value.state === 'ready' ? { state: 'ready', map: currentCoverage(read.value.map, repositoryId) } : read.value;
    },
    wake,
    measure: (repositoryId: string, signal: AbortSignal) => new Promise<ArchitectureConstraintEvidence | null>(resolve => {
      if (closed || signal.aborted) { resolve(null); return; }
      const waiter: Waiter = { repositoryId, settle: resolve };
      signal.addEventListener('abort', () => { waiters.delete(waiter); resolve(null); }, { once: true });
      waiters.add(waiter);
      if (onDemand) leases.set(repositoryId, performance.now() + leaseMs);
      ensureDemanded();
      loop.wake();
    }),
    settled: () => (demandResolved ? loop.settled() : Promise.resolve()),
    // Aborting kills the running child's process group, so a blocked archctx or git does not hold shutdown.
    close: () => {
      closed = true;
      settleWaiters(() => true);
      const closing = Promise.all([watch.close(), loop.close()]).then(() => {});
      ensureDemanded();
      return closing;
    },
  });
}
