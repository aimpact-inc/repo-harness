import { execFile, type ExecFileException } from 'child_process';
import { lstatSync, readdirSync, realpathSync, type Stats } from 'fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'path';
import type { BoardLiveChildParentsResultV1, BoardReapHostPortsV1, BoardSeatTerminalReadV1 } from '../../core/board/board';
import {
  BOARD_REAP_KIND,
  evaluateReapSeat,
  type BoardReapCloseFailureV1,
  type BoardReapKeepReason,
  type BoardReapResultV1,
  type BoardReapSeatInputV1,
  type BoardReapSeatResultV1,
  type BoardReapSelectionV1,
  type ReapChildrenObservationV1,
  type ReapForegroundObservationV1,
  type ReapLaunchCwdObservationV1,
  type ReapMergedPrObservationV1,
  type ReapShellChildrenObservationV1,
  type ReapWorktreesObservationV1,
} from '../../core/board/reap';
import { githubRemoteRepository } from '../../core/board/source';
import { isManagedWorktreePath, managedWorktreeRoot } from '../git/managed-worktree';
import { withoutRepositorySelectingGitEnv } from '../git/runner';
import { entries, protectsCwd } from '../state/coordination-worktree-topology';
import { commonDirectory, nearestExistingDirectory, paneKeepReason, type MergedPrHeadProof } from './closeout';
import { BoardCollectError, GH_MAX_BUFFER_BYTES, readLocalRepositoryIdAsync, type GhAsyncRunner } from './collect';
import { readBoardWorkerCapacity } from './attention-autopilot';

export interface BoardReapInput {
  readonly repo_root: string;
  /** Optional numeric GitHub repository id string when already resolved by the caller. */
  readonly repository_id?: string;
  readonly gh_bin?: string;
  readonly gh_runner?: GhAsyncRunner;
  readonly host: Pick<BoardReapHostPortsV1, 'seatTerminals' | 'liveChildParents' | 'closeTerminal'>
    & Partial<Pick<BoardReapHostPortsV1, 'childProcessCounts'>>;
  readonly apply: boolean;
  /** `HC_TERMINAL_ID` of the caller: reap never closes its own terminal. */
  readonly caller_terminal: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
  /** Test seam for `lstat` error branches (such as `ENOTDIR` or `EACCES`). */
  readonly lstat?: (path: string) => Stats;
}

type PathResolution =
  | { readonly status: 'resolved'; readonly path: string }
  | { readonly status: 'lstat_error'; readonly code: string }
  | { readonly status: 'invalid' };

type ObservedWorktrees = {
  readonly observation: ReapWorktreesObservationV1;
  readonly managed_root: string | null;
  readonly repo_name: string | null;
};

const isMissingCode = (code: string | undefined): boolean => code === 'ENOENT' || code === 'ENOTDIR';

function stripTrailingSeparators(rawPath: string): string {
  let target = rawPath;
  while (target.length > 1 && (target.endsWith('/') || (sep === '\\' && target.endsWith('\\'))) && dirname(target) !== target) {
    target = target.slice(0, -1);
  }
  return target;
}

function hasRelativeSegments(path: string): boolean {
  const parts = sep === '\\' ? path.split(/[\\/]/u) : path.split('/');
  return parts.some(part => part === '.' || part === '..');
}

/**
 * Resolve `rawPath` through its nearest existing ancestor so symlinked roots
 * (such as macOS `/tmp` -> `/private/tmp`) compare canonically for missing checkouts.
 * Any `lstat` error other than `ENOENT` or `ENOTDIR`, or a dangling symlink, fails closed.
 */
function canonicalizePath(rawPath: string, lstat: (path: string) => Stats): PathResolution {
  if (rawPath === '' || rawPath.includes('\0') || !isAbsolute(rawPath)) return { status: 'invalid' };
  const target = stripTrailingSeparators(rawPath);
  if (hasRelativeSegments(target)) return { status: 'invalid' };
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      lstat(current);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      if (!isMissingCode(code)) return { status: 'lstat_error', code };
      const parent = dirname(current);
      const part = basename(current);
      if (parent === current || part === '' || part === '.' || part === '..') return { status: 'lstat_error', code };
      missing.push(part);
      current = parent;
    }
  }
  let resolvedAncestor: string;
  try {
    resolvedAncestor = realpathSync(current);
  } catch (error) {
    return { status: 'lstat_error', code: (error as NodeJS.ErrnoException).code ?? 'UNKNOWN' };
  }
  return { status: 'resolved', path: missing.length === 0 ? resolvedAncestor : join(resolvedAncestor, ...missing.reverse()) };
}

function managedWorktreeOf(canonicalPath: string, managedRoot: string, repoName: string): { readonly root: string; readonly slug: string } | null {
  const rel = relative(managedRoot, canonicalPath);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  const firstSegment = rel.split(sep)[0]!;
  const root = join(managedRoot, firstSegment);
  if (!isManagedWorktreePath(root, managedRoot, repoName)) return null;
  const prefix = `${repoName}-wt-`;
  return { root, slug: firstSegment.slice(prefix.length) };
}

function readExistingWorktrees(repoRoot: string, env: NodeJS.ProcessEnv, lstat: (path: string) => Stats): ObservedWorktrees {
  const fail = (reason: string): ObservedWorktrees => ({
    observation: { status: 'unavailable', reason },
    managed_root: null,
    repo_name: null,
  });
  let managedRoot: string;
  try {
    managedRoot = managedWorktreeRoot(env);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  let topology: ReturnType<typeof entries>;
  try {
    topology = entries(repoRoot);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  if (topology.length === 0) return fail('worktree topology is empty');
  let primary: string;
  try {
    lstat(topology[0]!.path);
    primary = realpathSync(topology[0]!.path);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const repoName = basename(primary);
  const prefix = `${repoName}-wt-`;
  const linked: string[] = [];
  const slugs = new Set<string>();
  for (const entry of topology.slice(1)) {
    try {
      lstat(entry.path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (isMissingCode(code)) continue;
      return fail(error instanceof Error ? error.message : String(error));
    }
    let resolved: string;
    try {
      resolved = realpathSync(entry.path);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    linked.push(resolved);
    if (isManagedWorktreePath(resolved, managedRoot, repoName)) slugs.add(basename(resolved).slice(prefix.length));
  }
  try {
    for (const name of readdirSync(managedRoot)) {
      const candidate = join(managedRoot, name);
      if (!isManagedWorktreePath(candidate, managedRoot, repoName)) continue;
      try {
        lstat(join(candidate, '.git'));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (isMissingCode(code)) continue;
        return fail(error instanceof Error ? error.message : String(error));
      }
      slugs.add(name.slice(prefix.length));
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  return {
    observation: {
      status: 'observed',
      primary,
      linked: Object.freeze(linked),
      slugs: Object.freeze([...slugs]),
    },
    managed_root: managedRoot,
    repo_name: repoName,
  };
}

function observeForeground(
  terminal: BoardSeatTerminalReadV1,
  worktrees: ObservedWorktrees,
  lstat: (path: string) => Stats,
): ReapForegroundObservationV1 {
  const raw = terminal.foreground_cwd;
  if (raw === undefined || raw === null || raw === '') return { status: 'unknown' };
  const resolved = canonicalizePath(raw, lstat);
  if (resolved.status === 'invalid') return { status: 'unknown' };
  if (resolved.status === 'lstat_error') return { status: 'lstat_error', code: resolved.code };
  if (worktrees.observation.status === 'unavailable' || worktrees.managed_root === null || worktrees.repo_name === null) {
    return { status: 'outside_managed_worktree' };
  }
  const managed = managedWorktreeOf(resolved.path, worktrees.managed_root, worktrees.repo_name);
  if (managed === null) return { status: 'outside_managed_worktree' };
  try {
    lstat(managed.root);
    return { status: 'managed_worktree', root: managed.root, slug: managed.slug, root_state: 'exists' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
    if (isMissingCode(code)) {
      return { status: 'managed_worktree', root: managed.root, slug: managed.slug, root_state: 'missing' };
    }
    return { status: 'managed_worktree', root: managed.root, slug: managed.slug, root_state: 'lstat_error', lstat_code: code };
  }
}

function observeLaunchCwd(
  terminal: BoardSeatTerminalReadV1,
  foreground: ReapForegroundObservationV1,
  worktrees: ObservedWorktrees,
  lstat: (path: string) => Stats,
): ReapLaunchCwdObservationV1 {
  if (terminal.cwd === null || terminal.cwd === '') return { status: 'unknown' };
  const resolved = canonicalizePath(terminal.cwd, lstat);
  if (resolved.status !== 'resolved') return { status: 'unknown' };
  if (worktrees.observation.status === 'unavailable') return { status: 'unknown' };
  const worktreeRoot = foreground.status === 'managed_worktree' ? foreground.root : null;
  return {
    status: 'observed',
    in_worktree_root: worktreeRoot !== null && protectsCwd(worktreeRoot, resolved.path),
    in_primary_checkout: protectsCwd(worktrees.observation.primary, resolved.path),
    in_other_existing_checkout: worktrees.observation.linked.some(checkout => protectsCwd(checkout, resolved.path)),
  };
}

type PreparedSeat = {
  readonly input: BoardReapSeatInputV1;
  readonly precheck: BoardReapSelectionV1;
};

type ProcessCountsRead = ReturnType<BoardReapHostPortsV1['childProcessCounts']>;

function observeShellChildren(
  terminal: BoardSeatTerminalReadV1,
  readProcessCounts: () => ProcessCountsRead,
): ReapShellChildrenObservationV1 | undefined {
  if (terminal.state !== 'live' || terminal.status !== null || terminal.foreground_is_shell !== true) return undefined;
  if (terminal.agent_pid === null) return { status: 'unavailable', reason: 'shell_pid_unknown' };
  const countsRead = readProcessCounts();
  if (countsRead.status === 'unavailable') return countsRead;
  return { status: 'observed', has_child_process: (countsRead.counts.get(terminal.agent_pid) ?? 0) > 0 };
}

function prepareSeat(
  terminal: BoardSeatTerminalReadV1,
  nowMs: number,
  callerTerminal: string | null,
  worktrees: ObservedWorktrees,
  lstat: (path: string) => Stats,
  readProcessCounts: () => ProcessCountsRead,
): PreparedSeat {
  const foreground = observeForeground(terminal, worktrees, lstat);
  const launchCwd = observeLaunchCwd(terminal, foreground, worktrees, lstat);
  const shellChildren = observeShellChildren(terminal, readProcessCounts);
  const input: BoardReapSeatInputV1 = {
    terminal,
    now_ms: nowMs,
    caller_terminal: callerTerminal,
    worktrees: worktrees.observation,
    foreground,
    launch_cwd: launchCwd,
    ...(shellChildren === undefined ? {} : { shell_children: shellChildren }),
  };
  return { input, precheck: evaluateReapSeat(input) };
}

function resolveWithChildren(
  prepared: PreparedSeat,
  childRead: BoardLiveChildParentsResultV1,
): BoardReapSelectionV1 {
  const children: ReapChildrenObservationV1 = childRead.status === 'observed'
    ? { status: 'observed', has_live_child: childRead.parents.has(prepared.input.terminal.address) }
    : childRead;
  return evaluateReapSeat({ ...prepared.input, children });
}

async function resolveReapRepositoryId(
  input: Pick<BoardReapInput, 'repo_root' | 'gh_bin'>,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  let id: number | null;
  try {
    id = await readLocalRepositoryIdAsync(
      {
        repo_root: input.repo_root,
        gh_bin: input.gh_bin,
        env,
        signal: new AbortController().signal,
      },
      url => githubRemoteRepository(url) !== null,
    );
  } catch (error) {
    if (error instanceof BoardCollectError) throw error;
    throw new BoardCollectError(error instanceof Error ? error.message : String(error));
  }
  if (id === null) {
    throw new BoardCollectError('the local checkout has no GitHub remote');
  }
  return String(id);
}

const POSITIVE_NUM = /^[1-9][0-9]*$/u;
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const PR_VIEW_TIMEOUT_MS = 30_000;

/** Seat-level guards that still keep a seat even if its bound PR is merged. */
const SEAT_LEVEL_KEEP_REASONS: ReadonlySet<BoardReapKeepReason> = new Set([
  'caller_terminal',
  'seat_label_missing',
  'seat_not_reapable',
  'issue_label_invalid',
  'pr_label_invalid',
  'not_live',
  'status_not_reapable',
  'status_time_unknown',
  'idle_too_recent',
]);

type PrMergeLookup =
  | { readonly status: 'merged'; readonly pr: number; readonly head_oid: string }
  | { readonly status: 'not_merged' }
  | { readonly status: 'unavailable'; readonly reason: string };

interface ReapGhCaches {
  readonly pr: Map<number, Promise<PrMergeLookup>>;
  readonly issue: Map<number, Promise<PrMergeLookup>>;
  repoGraphqlId: Promise<string | null> | null;
}

function positiveLabel(raw: string | undefined): number | null {
  return raw !== undefined && POSITIVE_NUM.test(raw) ? Number(raw) : null;
}

function inspectMergedPrPath(
  rawPath: string,
  repoCommonDir: string,
  mergedPr: MergedPrHeadProof,
  lstat: (path: string) => Stats,
  allowNonRepo: boolean,
): 'gone' | 'clean' | 'non_repo_shell' | 'unsafe' {
  const resolved = nearestExistingDirectory(rawPath, lstat);
  if (resolved.status === 'error') return 'unsafe';
  if (resolved.status === 'missing') {
    const own = commonDirectory(resolved.ancestor);
    if (own === null) return 'gone';
    return paneKeepReason(resolved.ancestor, repoCommonDir, mergedPr) === null ? 'clean' : 'unsafe';
  }
  if (allowNonRepo && commonDirectory(resolved.path) === null) return 'non_repo_shell';
  return paneKeepReason(resolved.path, repoCommonDir, mergedPr) === null ? 'clean' : 'unsafe';
}

function isMergedPrCheckoutSafe(
  terminal: BoardSeatTerminalReadV1,
  shellChildren: ReapShellChildrenObservationV1 | undefined,
  repoCommonDir: string | null,
  mergedPr: MergedPrHeadProof,
  lstat: (path: string) => Stats,
): boolean {
  if (repoCommonDir === null) return false;
  const fg = terminal.foreground_cwd !== undefined && terminal.foreground_cwd !== null && terminal.foreground_cwd !== ''
    ? terminal.foreground_cwd
    : null;
  const launch = terminal.cwd !== null && terminal.cwd !== '' ? terminal.cwd : null;
  if (fg === null && launch === null) return false;
  // A status-null shell idle at its prompt with zero child processes has no job in flight, so a cwd outside any Git checkout is safe (#4043).
  const allowNonRepo = terminal.status === null
    && terminal.foreground_is_shell === true
    && shellChildren?.status === 'observed'
    && !shellChildren.has_child_process;
  const states: Array<'gone' | 'clean' | 'non_repo_shell' | 'unsafe'> = [];
  if (fg !== null) states.push(inspectMergedPrPath(fg, repoCommonDir, mergedPr, lstat, allowNonRepo));
  if (launch !== null && launch !== fg) states.push(inspectMergedPrPath(launch, repoCommonDir, mergedPr, lstat, allowNonRepo));
  return states.every(state => state !== 'unsafe');
}

async function runReapGhAsync(
  input: Pick<BoardReapInput, 'repo_root' | 'gh_bin' | 'gh_runner'>,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr?: string; readonly error?: Error }> {
  if (input.gh_runner !== undefined) return input.gh_runner(args);
  const cleanEnv = withoutRepositorySelectingGitEnv(env);
  delete cleanEnv.GH_REPO;
  return new Promise((resolve) => {
    execFile(input.gh_bin ?? cleanEnv.REPO_HARNESS_GH_BIN ?? 'gh', [...args], {
      cwd: input.repo_root,
      env: { ...cleanEnv, GH_HOST: 'github.com' },
      encoding: 'utf8',
      timeout: PR_VIEW_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: GH_MAX_BUFFER_BYTES,
    }, (error: ExecFileException | null, stdout: string, stderr: string) => {
      if (error === null) resolve({ status: 0, stdout, stderr });
      else if (typeof error.code === 'number') resolve({ status: error.code, stdout, stderr });
      else resolve({ status: null, stdout, stderr, error });
    });
  });
}

function readRepoGraphqlIdAsync(
  input: Pick<BoardReapInput, 'repo_root' | 'gh_bin' | 'gh_runner'>,
  env: NodeJS.ProcessEnv,
  caches: ReapGhCaches,
): Promise<string | null> {
  if (caches.repoGraphqlId !== null) return caches.repoGraphqlId;
  caches.repoGraphqlId = (async (): Promise<string | null> => {
    const result = await runReapGhAsync(input, env, ['repo', 'view', '--json', 'id']);
    if (result.error !== undefined || result.status !== 0) return null;
    try {
      const parsed = JSON.parse(result.stdout) as { id?: unknown } | null;
      return typeof parsed?.id === 'string' && parsed.id !== '' ? parsed.id : null;
    } catch {
      return null;
    }
  })();
  return caches.repoGraphqlId;
}

function readPrMergeStateAsync(
  input: Pick<BoardReapInput, 'repo_root' | 'gh_bin' | 'gh_runner'>,
  env: NodeJS.ProcessEnv,
  pr: number,
  cache: Map<number, Promise<PrMergeLookup>>,
): Promise<PrMergeLookup> {
  const cached = cache.get(pr);
  if (cached !== undefined) return cached;
  const promise = (async (): Promise<PrMergeLookup> => {
    const result = await runReapGhAsync(input, env, ['pr', 'view', String(pr), '--json', 'number,state,headRefOid']);
    if (result.error !== undefined || result.status !== 0) {
      return { status: 'unavailable', reason: result.error?.message ?? `gh pr view exited ${String(result.status)}` };
    }
    try {
      const parsed = JSON.parse(result.stdout) as { number?: unknown; state?: unknown; headRefOid?: unknown } | null;
      if (parsed?.number !== pr || typeof parsed.state !== 'string') {
        return { status: 'unavailable', reason: 'unexpected gh pr view payload' };
      }
      if (parsed.state !== 'MERGED') return { status: 'not_merged' };
      if (typeof parsed.headRefOid !== 'string' || !OID.test(parsed.headRefOid)) {
        return { status: 'unavailable', reason: 'gh pr view has no valid headRefOid' };
      }
      return { status: 'merged', pr, head_oid: parsed.headRefOid };
    } catch {
      return { status: 'unavailable', reason: 'invalid gh pr view json' };
    }
  })();
  cache.set(pr, promise);
  return promise;
}

function readIssueClosingMergedPrAsync(
  input: Pick<BoardReapInput, 'repo_root' | 'gh_bin' | 'gh_runner'>,
  env: NodeJS.ProcessEnv,
  issue: number,
  caches: ReapGhCaches,
): Promise<PrMergeLookup> {
  const cached = caches.issue.get(issue);
  if (cached !== undefined) return cached;
  const promise = (async (): Promise<PrMergeLookup> => {
    const repoId = await readRepoGraphqlIdAsync(input, env, caches);
    if (repoId === null) return { status: 'unavailable', reason: 'gh repo view has no repository id' };
    const result = await runReapGhAsync(input, env, ['issue', 'view', String(issue), '--json', 'number,state,closedByPullRequestsReferences']);
    if (result.error !== undefined || result.status !== 0) {
      return { status: 'unavailable', reason: result.error?.message ?? `gh issue view exited ${String(result.status)}` };
    }
    let parsed: { number?: unknown; state?: unknown; closedByPullRequestsReferences?: unknown } | null;
    try {
      parsed = JSON.parse(result.stdout) as { number?: unknown; state?: unknown; closedByPullRequestsReferences?: unknown } | null;
    } catch {
      return { status: 'unavailable', reason: 'invalid gh issue view json' };
    }
    if (parsed?.number !== issue || typeof parsed.state !== 'string' || !Array.isArray(parsed.closedByPullRequestsReferences)) {
      return { status: 'unavailable', reason: 'unexpected gh issue view payload' };
    }
    if (parsed.state !== 'CLOSED') return { status: 'not_merged' };
    const refs = parsed.closedByPullRequestsReferences.map(entry => entry as { number?: unknown; repository?: { id?: unknown } | null } | null);
    if (!refs.every(entry => Number.isSafeInteger(entry?.number) && (entry!.number as number) >= 1 && typeof entry?.repository?.id === 'string')) {
      return { status: 'unavailable', reason: 'invalid closing pull request reference' };
    }
    const candidatePrs = [...new Set(refs.filter(entry => entry!.repository!.id === repoId).map(entry => entry!.number as number))]
      .sort((left, right) => right - left);
    let unavailableReason: string | null = null;
    for (const prNumber of candidatePrs) {
      const lookup = await readPrMergeStateAsync(input, env, prNumber, caches.pr);
      if (lookup.status === 'merged') return lookup;
      if (lookup.status === 'unavailable' && unavailableReason === null) unavailableReason = lookup.reason;
    }
    return unavailableReason === null ? { status: 'not_merged' } : { status: 'unavailable', reason: unavailableReason };
  })();
  caches.issue.set(issue, promise);
  return promise;
}

async function applyMergedPrObservation(
  prepared: PreparedSeat,
  input: Pick<BoardReapInput, 'repo_root' | 'gh_bin' | 'gh_runner'>,
  env: NodeJS.ProcessEnv,
  repoCommonDir: string | null,
  lstat: (path: string) => Stats,
  caches: ReapGhCaches,
): Promise<PreparedSeat> {
  if (prepared.precheck.selected || prepared.precheck.reason === 'child_terminals_unreadable') return prepared;
  if (SEAT_LEVEL_KEEP_REASONS.has(prepared.precheck.reason)) return prepared;
  const pr = positiveLabel(prepared.input.terminal.labels.pr);
  const issue = pr === null ? positiveLabel(prepared.input.terminal.labels.issue) : null;
  if (pr === null && issue === null) return prepared;
  const lookup = pr !== null
    ? await readPrMergeStateAsync(input, env, pr, caches.pr)
    : await readIssueClosingMergedPrAsync(input, env, issue!, caches);
  const mergedPr: ReapMergedPrObservationV1 = lookup.status === 'merged'
    ? {
        status: 'merged',
        pr: lookup.pr,
        ...(issue === null ? {} : { issue }),
        checkout_safe: isMergedPrCheckoutSafe(
          prepared.input.terminal,
          prepared.input.shell_children,
          repoCommonDir,
          { pr: lookup.pr, head_oid: lookup.head_oid },
          lstat,
        ),
      }
    : lookup.status === 'not_merged'
      ? { status: 'not_merged', ...(pr === null ? {} : { pr }), ...(issue === null ? {} : { issue }) }
      : { status: 'unavailable', ...(pr === null ? {} : { pr }), ...(issue === null ? {} : { issue }), reason: lookup.reason };
  const nextInput: BoardReapSeatInputV1 = { ...prepared.input, merged_pr: mergedPr };
  return { input: nextInput, precheck: evaluateReapSeat(nextInput) };
}

/**
 * Plan or apply `rh board reap` for the current repository. Without `apply`, nothing closes.
 * With `apply`, each selected seat and its live `die_with_parent` children are read again immediately
 * before `closeTerminal` and closed only when the same pure selection rule still passes.
 */
export async function runBoardReap(input: BoardReapInput): Promise<BoardReapResultV1> {
  const env = input.env ?? process.env;
  const now = input.now ?? (() => new Date());
  const lstat = input.lstat ?? lstatSync;
  const repositoryId = input.repository_id ?? await resolveReapRepositoryId(input, env);
  const initialRead = input.host.seatTerminals(repositoryId);
  if (initialRead.status === 'unavailable') {
    throw new BoardCollectError(`the seat terminals are unavailable: ${initialRead.reason}`);
  }
  const observedAt = now();
  const initialWorktrees = readExistingWorktrees(input.repo_root, env, lstat);
  const repoCommonDir = commonDirectory(input.repo_root);
  const caches: ReapGhCaches = { pr: new Map(), issue: new Map(), repoGraphqlId: null };
  const processCountsReader = (): (() => ProcessCountsRead) => {
    let cached: ProcessCountsRead | null = null;
    return () => {
      if (cached !== null) return cached;
      cached = input.host.childProcessCounts !== undefined
        ? input.host.childProcessCounts()
        : { status: 'unavailable', reason: 'process_table_unavailable' };
      return cached;
    };
  };
  const initialProcessCounts = processCountsReader();
  const prepared = await Promise.all(initialRead.terminals.map(terminal =>
    applyMergedPrObservation(
      prepareSeat(terminal, observedAt.getTime(), input.caller_terminal, initialWorktrees, lstat, initialProcessCounts),
      input,
      env,
      repoCommonDir,
      lstat,
      caches,
    )));
  const candidates = prepared.filter(entry => entry.precheck.reason === 'child_terminals_unreadable');
  const initialChildren = candidates.length === 0
    ? null
    : input.host.liveChildParents(candidates.map(entry => entry.input.terminal.address));
  const planned = prepared.map(entry =>
    initialChildren !== null && entry.precheck.reason === 'child_terminals_unreadable'
      ? resolveWithChildren(entry, initialChildren)
      : entry.precheck);

  if (!input.apply) {
    return Object.freeze({
      kind: BOARD_REAP_KIND,
      repository_id: repositoryId,
      apply: false,
      observed_at: observedAt.toISOString(),
      seats: Object.freeze(planned.map((decision): BoardReapSeatResultV1 => Object.freeze({
        address: decision.address,
        seat: decision.seat,
        issue: decision.issue,
        outcome: decision.selected ? 'would_close' : 'kept',
        reason: decision.reason,
        binding: decision.binding,
        worktree_root: decision.worktree_root,
      }))),
      close_failures: Object.freeze([]),
    });
  }

  const seats: BoardReapSeatResultV1[] = [];
  const closeFailures: BoardReapCloseFailureV1[] = [];
  for (const decision of planned) {
    if (!decision.selected) {
      seats.push(Object.freeze({
        address: decision.address,
        seat: decision.seat,
        issue: decision.issue,
        outcome: 'kept',
        reason: decision.reason,
        binding: null,
        worktree_root: null,
      }));
      continue;
    }
    const reread = input.host.seatTerminals(repositoryId);
    if (reread.status === 'unavailable') {
      closeFailures.push(Object.freeze({ address: decision.address, reason: reread.reason }));
      seats.push(Object.freeze({
        address: decision.address,
        seat: decision.seat,
        issue: decision.issue,
        outcome: 'kept',
        reason: reread.reason,
        binding: null,
        worktree_root: null,
      }));
      continue;
    }
    const freshTerminal = reread.terminals.find(row => row.address === decision.address);
    if (freshTerminal === undefined) {
      seats.push(Object.freeze({
        address: decision.address,
        seat: decision.seat,
        issue: decision.issue,
        outcome: 'kept',
        reason: 'terminal_gone',
        binding: null,
        worktree_root: null,
      }));
      continue;
    }
    const freshWorktrees = readExistingWorktrees(input.repo_root, env, lstat);
    const freshPrepared = await applyMergedPrObservation(
      prepareSeat(freshTerminal, now().getTime(), input.caller_terminal, freshWorktrees, lstat, processCountsReader()),
      input,
      env,
      commonDirectory(input.repo_root),
      lstat,
      caches,
    );
    const rechecked = freshPrepared.precheck.reason === 'child_terminals_unreadable'
      ? resolveWithChildren(freshPrepared, input.host.liveChildParents([freshTerminal.address]))
      : freshPrepared.precheck;
    if (!rechecked.selected) {
      seats.push(Object.freeze({
        address: rechecked.address,
        seat: rechecked.seat,
        issue: rechecked.issue,
        outcome: 'kept',
        reason: rechecked.reason,
        binding: null,
        worktree_root: null,
      }));
      continue;
    }
    const closed = input.host.closeTerminal(rechecked.address);
    if (closed.status === 'closed') {
      seats.push(Object.freeze({
        address: rechecked.address,
        seat: rechecked.seat,
        issue: rechecked.issue,
        outcome: 'closed',
        reason: null,
        binding: rechecked.binding,
        worktree_root: rechecked.worktree_root,
      }));
    } else {
      closeFailures.push(Object.freeze({ address: rechecked.address, reason: closed.reason }));
      seats.push(Object.freeze({
        address: rechecked.address,
        seat: rechecked.seat,
        issue: rechecked.issue,
        outcome: 'kept',
        reason: closed.reason,
        binding: null,
        worktree_root: null,
      }));
    }
  }
  const capacity = readBoardWorkerCapacity(input.repo_root, repositoryId, input.host.seatTerminals, env);
  return Object.freeze({
    kind: BOARD_REAP_KIND,
    repository_id: repositoryId,
    apply: true,
    ...(capacity === undefined ? {} : { capacity }),
    observed_at: observedAt.toISOString(),
    seats: Object.freeze(seats),
    close_failures: Object.freeze(closeFailures),
  });
}
