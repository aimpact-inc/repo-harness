import { execFileSync } from 'child_process';
import { lstatSync, readdirSync, readlinkSync, realpathSync, type Stats } from 'fs';
import { dirname, isAbsolute, sep } from 'path';
import { hcStatusClass, isBusyWorkerStatus } from '../../core/board/desk';
import { parseRefs } from '../../core/board/source';
import type { BoardWorkerCapacityV1 } from '../../core/board/autopilot';
import type { BoardHostPortsV1, BoardReapHostPortsV1, BoardSeatTerminalReadV1 } from '../../core/board/board';
import { gitSpawnSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import type { WorktreeProcess } from '../git/worktree-processes';
import { assertNoOwner, checkoutPath, entries, isBlockedByIgnoredWorktreeReason, protectsCwd, releaseClosedWorktreeMarker, removeExactWorktree } from '../state/coordination-worktree-topology';
import { cleanupTaskWorktree } from '../terminal/runtime-closeout';
import { BoardCollectError, readGhJson, readRepositoryId, type GhInput } from './collect';
import type { WorktreeHookCounts } from './lifecycle-index';
import { readBoardWorkerCapacity } from './attention-autopilot';

export { isBlockedByIgnoredWorktreeReason };

/**
 * The post-merge closeout of one pull request (#2005, #4043). Every merge proof comes first; a missing one stops
 * before any pane closes. Each finished seat terminal bound to the PR then closes only when it is not the caller,
 * has no running turn, and its checkout is clean with nothing outside `origin/<branch>` (or its cwd is gone).
 * A missing worktree proof skips only the worktree removal, reporting the reason, never the pane close.
 * When the PR head worktree proof holds, it is removed through the exact closeout path of `contract-worktree
 * cleanup`, only after all bound panes close and no process runs in it. Everything that fails a check stays.
 */
export const BOARD_CLOSEOUT_KIND = 'repo-harness.board-closeout' as const;

export interface BoardCloseoutPaneV1 {
  readonly address: string;
  readonly seat: string | null;
  readonly outcome: 'closed' | 'kept';
  readonly reason: string | null;
}

export interface BoardCloseoutV1 {
  readonly kind: typeof BOARD_CLOSEOUT_KIND;
  readonly pr: number;
  readonly merge_commit: string;
  readonly capacity?: BoardWorkerCapacityV1;
  readonly panes: readonly BoardCloseoutPaneV1[];
  /**
   * The finished seat terminals of other pull requests whose cwd directory is gone (#2675): `closed` when the pass removed
   * the record, `kept` with the host reason when the removal failed, which does not keep the worktree. A live record, a
   * finished record whose cwd exists and a record without a seat label stay out of this list.
   */
  readonly stale_terminals: readonly BoardCloseoutPaneV1[];
  /** `partial`: one of the checkout and the local branch is gone; the two flags say which. `unknown`: a flag is null because its readback failed. */
  readonly worktree: {
    readonly path: string | null; readonly outcome: 'removed' | 'kept' | 'partial' | 'unknown'; readonly reason: string | null;
    readonly checkout_present: boolean | null; readonly branch_present: boolean | null;
  };
  /** Failures stopping CodeGraph MCP servers bound to the worktree; it never blocks removal. */
  readonly codegraph_stop_failures: readonly string[];
  /** PIDs of the CodeGraph MCP servers bound to the worktree that closeout stopped; the seat that started them is gone. */
  readonly stopped_codegraph_servers: readonly number[];
  /** The hook event counts of the PR head worktree, read before the removal step; null when its log is missing or unreadable. */
  readonly hook_summary: { readonly branch: string; readonly counts_by_code: WorktreeHookCounts } | null;
}

export interface CodegraphStop { readonly stopped: readonly number[]; readonly failures: readonly string[] }

export interface BoardCloseoutInput extends GhInput {
  readonly pr: number;
  readonly host: Pick<BoardReapHostPortsV1, 'closeoutTerminals' | 'liveChildParents' | 'closeTerminal'>;
  /** The process inventory (`worktreeProcesses`); null means occupancy is unproven, which keeps the worktree. */
  readonly processes: (deadline: number) => WorktreeProcess[] | null;
  /** Sends SIGTERM to the CodeGraph MCP servers bound to exactly this worktree among the given processes that hold it; returns the signalled PIDs and the signal failures. */
  readonly stopCodegraphServers: (worktree: string, processes: readonly WorktreeProcess[]) => CodegraphStop;
  /** `HC_TERMINAL_ID` of the caller: closeout never ends its own terminal. */
  readonly caller_terminal: string | null;
  /** The hook event counts of a worktree (`summarizeWorktreeHooks`): it writes no log record, holds the log's rotation lock at most 1 s and never throws. */
  readonly summarizeHooks: (worktree: string) => WorktreeHookCounts | null;
  /**
   * Unattended automatic closeout guard (I2, #3901, #4039): when true, allow
   * only the verified `.ai/harness/active-worktree` self-marker,
   * `.ci-affected-tests.json`, known `.codegraph/` files (`.gitignore`,
   * `codegraph.db*`, `daemon.{pid,log,sock}`, `writer.pid`), and the fixed-name
   * harness runtime files (`runs/hook-events.jsonl`,
   * `runs/hook-events.jsonl.archive/<ts>-<uuid>.jsonl`,
   * `runs/continuation/attempts.jsonl`, empty `runs/continuation/attempts.lock/`
   * directory, `state/agent-notice*`, `state/circuit-breaker.json`,
   * `state/protected-paths.json`, `failures/latest.jsonl`). Fail closed on
   * `node_modules/`, opaque build trees (`dist/`, `build/`, `coverage/`,
   * `.next/`), wildcard runtime outputs (`runs/verification-*`,
   * `runs/junit/*.xml`, `runs/task-agent-outbox/*`), `.ai/harness/checks/*`,
   * symlinks, and any other ignored entry.
   */
  readonly fail_closed_on_ignored?: boolean;
}

interface MergedPullRequest {
  readonly number: number;
  readonly head_ref: string;
  readonly head_oid: string;
  readonly merge_commit: string;
  readonly closing_issues: readonly number[];
  /** The closing issues plus the `Refs #n` issues of the PR body. */
  readonly referenced_issues: readonly number[];
}

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

function readMergedPullRequest(input: BoardCloseoutInput): MergedPullRequest {
  const read = readGhJson(input, ['pr', 'view', String(input.pr), '--json', 'number,state,baseRefName,headRefName,headRefOid,mergeCommit,closingIssuesReferences,body']) as {
    number?: unknown; state?: unknown; baseRefName?: unknown; headRefName?: unknown; headRefOid?: unknown; mergeCommit?: { oid?: unknown } | null; closingIssuesReferences?: unknown; body?: unknown;
  } | null;
  if (read?.number !== input.pr) throw new BoardCollectError(`gh pr view ${input.pr} returned another pull request`);
  if (read.state !== 'MERGED') throw new BoardCollectError(`#${input.pr} is not merged (${String(read.state)}); closeout runs only after a merge`);
  if (read.baseRefName !== 'main') throw new BoardCollectError(`#${input.pr} merged into ${String(read.baseRefName)}; closeout proves merges into main only`);
  const merge = read.mergeCommit?.oid;
  if (typeof read.headRefName !== 'string' || typeof read.headRefOid !== 'string' || !OID.test(read.headRefOid)
    || typeof merge !== 'string' || !OID.test(merge) || !Array.isArray(read.closingIssuesReferences) || typeof read.body !== 'string') {
    throw new BoardCollectError(`gh pr view ${input.pr} has no head branch, head sha, merge commit or closing issue list or body`);
  }
  const repository = (readGhJson(input, ['repo', 'view', '--json', 'id']) as { id?: unknown } | null)?.id;
  if (typeof repository !== 'string' || repository === '') throw new BoardCollectError('gh repo view has no repository id');
  const references = read.closingIssuesReferences.map(entry => entry as { number?: unknown; repository?: { id?: unknown } | null } | null);
  if (!references.every(entry => Number.isSafeInteger(entry?.number) && typeof entry?.repository?.id === 'string')) {
    throw new BoardCollectError(`gh pr view ${input.pr} has an invalid closing issue`);
  }
  // Seat issue labels name issues of this repository, so an issue that the PR closes elsewhere binds no pane.
  const closing = references.filter(entry => entry!.repository!.id === repository).map(entry => entry!.number as number);
  return { number: input.pr, head_ref: read.headRefName, head_oid: read.headRefOid, merge_commit: merge, closing_issues: closing, referenced_issues: [...closing, ...parseRefs(read.body)] };
}

/** `status` is null when git did not run to an exit (spawn error, timeout or signal). */
function git(cwd: string, args: readonly string[]): { readonly ok: boolean; readonly status: number | null; readonly out: string } {
  // The directory selects the repository, so a git variable of this process must not.
  const run = gitSpawnSync([...args], { cwd, env: withoutRepositorySelectingGitEnv(), encoding: 'utf8', timeout: 10_000 });
  const status = run.error === undefined ? run.status : null;
  return { ok: status === 0, status, out: (run.stdout ?? '').trim() };
}

/** The canonical common Git directory of the checkout at `cwd`, or null when git cannot read it. */
export function commonDirectory(cwd: string): string | null {
  const read = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!read.ok) return null;
  try { return realpathSync(read.out); } catch { return null; }
}

export type NearestExistingPath =
  | { readonly status: 'existing'; readonly path: string }
  | { readonly status: 'missing'; readonly ancestor: string }
  | { readonly status: 'error' };

/**
 * Resolves `rawPath` to either its canonical existing directory (`existing`) or, when `rawPath` is missing
 * (`ENOENT` / `ENOTDIR`), its nearest existing canonical ancestor directory (`missing`). Relative paths,
 * `.` / `..` segments, non-directory existing paths, dangling symlinks and non-missing `lstat` errors fail closed.
 */
export function nearestExistingDirectory(rawPath: string, lstat: (path: string) => Stats = lstatSync): NearestExistingPath {
  if (rawPath === '' || rawPath.includes('\0') || !isAbsolute(rawPath)) return { status: 'error' };
  let target = rawPath;
  while (target.length > 1 && (target.endsWith('/') || (sep === '\\' && target.endsWith('\\'))) && dirname(target) !== target) {
    target = target.slice(0, -1);
  }
  const parts = sep === '\\' ? target.split(/[\\/]/u) : target.split('/');
  if (parts.some(part => part === '.' || part === '..')) return { status: 'error' };

  let current = target;
  let missing = false;
  for (;;) {
    try {
      lstat(current);
      let resolved: string;
      try {
        resolved = realpathSync(current);
      } catch {
        return { status: 'error' };
      }
      let stat: Stats;
      try {
        stat = lstat(resolved);
      } catch {
        return { status: 'error' };
      }
      if (!missing) return stat.isDirectory() ? { status: 'existing', path: resolved } : { status: 'error' };
      if (stat.isDirectory()) return { status: 'missing', ancestor: resolved };
      const parent = dirname(current);
      if (parent === current) return { status: 'error' };
      current = parent;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return { status: 'error' };
      const parent = dirname(current);
      if (parent === current) return { status: 'error' };
      missing = true;
      current = parent;
    }
  }
}

/**
 * True when `terminal` is finished, its cwd directory is gone, and its nearest existing ancestor directory is not
 * inside any Git checkout (#2658, #4043). A missing subdir inside an existing checkout is not treated as gone.
 */
function workGone(terminal: BoardSeatTerminalReadV1): boolean {
  if (terminal.state !== 'finished' || terminal.cwd === null) return false;
  const resolved = nearestExistingDirectory(terminal.cwd);
  return resolved.status === 'missing' && commonDirectory(resolved.ancestor) === null;
}

export interface MergedPrHeadProof {
  readonly pr: number;
  readonly head_oid: string;
}

/** True when `HEAD` equals or is an ancestor of `mergedPr.head_oid`, fetching `refs/pull/<pr>/head` without touching `FETCH_HEAD` if the commit is not local (#4043). */
function isReachableFromMergedHead(cwd: string, mergedPr: MergedPrHeadProof): boolean {
  if (!Number.isSafeInteger(mergedPr.pr) || mergedPr.pr < 1 || !OID.test(mergedPr.head_oid)) return false;
  if (!git(cwd, ['cat-file', '-e', `${mergedPr.head_oid}^{commit}`]).ok) {
    if (!git(cwd, ['fetch', '--quiet', '--no-write-fetch-head', 'origin', `refs/pull/${mergedPr.pr}/head`]).ok) return false;
    if (!git(cwd, ['cat-file', '-e', `${mergedPr.head_oid}^{commit}`]).ok) return false;
  }
  return git(cwd, ['merge-base', '--is-ancestor', 'HEAD', mergedPr.head_oid]).ok;
}

/** Checkout keep reason for a reported `foreground_cwd` on a live pane admitted by the merged-head fallback (#4043). */
function foregroundKeepReason(foregroundCwd: string, common: string, mergedPr: MergedPrHeadProof): string | null {
  const resolved = nearestExistingDirectory(foregroundCwd);
  if (resolved.status === 'error') return 'foreground_cwd_unreadable';
  if (resolved.status === 'missing') {
    return commonDirectory(resolved.ancestor) === null ? null : paneKeepReason(resolved.ancestor, common, mergedPr);
  }
  return paneKeepReason(resolved.path, common, mergedPr);
}

/** Checkout keep reason for a bound pane; a finished pane with a missing cwd still checks any enclosing checkout (#4043). */
function boundPaneKeepReason(terminal: BoardSeatTerminalReadV1, common: string, mergedPr: MergedPrHeadProof): string | null {
  if (terminal.state === 'finished' && terminal.cwd !== null) {
    const resolved = nearestExistingDirectory(terminal.cwd);
    if (resolved.status === 'error') return 'cwd_unreadable';
    if (resolved.status === 'missing') {
      return commonDirectory(resolved.ancestor) === null ? null : paneKeepReason(resolved.ancestor, common, mergedPr);
    }
    return paneKeepReason(resolved.path, common, mergedPr);
  }
  const direct = paneKeepReason(terminal.cwd, common);
  if (direct === null) return null;
  const fallback = paneKeepReason(terminal.cwd, common, mergedPr);
  if (fallback !== null) return fallback;
  if (terminal.state === 'live' && terminal.foreground_cwd !== undefined && terminal.foreground_cwd !== null && terminal.foreground_cwd !== '') {
    return foregroundKeepReason(terminal.foreground_cwd, common, mergedPr);
  }
  return null;
}

/**
 * The reason to keep the pane of `cwd`, or null when its checkout is clean and either fully on `origin/<branch>`
 * or (when `mergedPr` is given, e.g. after GitHub auto-deletes the merged head branch) its `HEAD` equals or is an
 * ancestor of `mergedPr.head_oid` (#4043).
 */
export function paneKeepReason(cwd: string | null, common: string, mergedPr?: MergedPrHeadProof): string | null {
  if (cwd === null) return 'cwd_unknown';
  // A label can outlive its checkout: the pane must work in a checkout of this repository.
  const own = commonDirectory(cwd);
  if (own === null) return 'repository_unproven';
  if (own !== common) return 'other_repository';
  const status = git(cwd, ['status', '--porcelain', '--untracked-files=all']);
  if (!status.ok) return 'git_status_failed';
  if (status.out !== '') return 'dirty';
  const branch = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!branch.ok) {
    return mergedPr !== undefined && isReachableFromMergedHead(cwd, mergedPr) ? null : 'no_branch';
  }
  const ahead = git(cwd, ['rev-list', '--count', `refs/remotes/origin/${branch.out}..HEAD`]);
  if (!ahead.ok) {
    return mergedPr !== undefined && isReachableFromMergedHead(cwd, mergedPr) ? null : `no_origin_branch origin/${branch.out}`;
  }
  if (ahead.out === '0') return null;
  return mergedPr !== undefined && isReachableFromMergedHead(cwd, mergedPr) ? null : `unpushed ${ahead.out} commit(s) on ${branch.out}`;
}

/** The integration branch that every proof and the exact removal bind to. */
const TARGET_REF = 'refs/remotes/origin/main';

type WorktreeProof =
  | { readonly status: 'proved'; readonly path: string }
  | { readonly status: 'unproved'; readonly path: string | null; readonly reason: string };

/**
 * The merge proof that every side effect needs, plus the separate worktree proof (#4043).
 * A missing merge proof stops closeout before it closes a pane; a missing worktree proof skips only worktree removal.
 */
interface CloseoutProof {
  readonly main: string;
  /** The canonical common Git directory of this repository; every pane checkout must share it. */
  readonly common: string;
  readonly target_oid: string;
  readonly worktree: WorktreeProof;
}

function proveWorktree(main: string, topology: ReturnType<typeof entries>, pr: MergedPullRequest): WorktreeProof {
  const entry = topology.slice(1).find(row => row.branch === `refs/heads/${pr.head_ref}`);
  if (entry === undefined) return { status: 'unproved', path: null, reason: `no linked worktree has ${pr.head_ref}` };
  const path = checkoutPath(entry.path);
  if (entry.head !== pr.head_oid) return { status: 'unproved', path, reason: `worktree HEAD ${entry.head ?? 'unknown'} is not the PR head ${pr.head_oid}` };
  if (entry.locked) return { status: 'unproved', path, reason: `worktree ${path} is locked` };
  if (protectsCwd(path, realpathSync(process.cwd()))) return { status: 'unproved', path, reason: `the caller runs inside ${path}` };
  const status = git(path, ['status', '--porcelain', '--untracked-files=all']);
  if (!status.ok || status.out !== '') return { status: 'unproved', path, reason: `worktree ${path} is dirty or unreadable` };
  // The worktree's own marker is the closeout's to drop; any other marker that names it is another owner.
  try { assertNoOwner(main, path, {}, true); } catch (error) { return { status: 'unproved', path, reason: `worktree ${path}: ${(error as Error).message}` }; }
  return { status: 'proved', path };
}

function proveCloseout(input: BoardCloseoutInput, pr: MergedPullRequest): CloseoutProof {
  const fail = (message: string): never => { throw new BoardCollectError(`closeout of #${pr.number} stopped before any side effect: ${message}`); };
  const topology = entries(input.repo_root);
  const main = checkoutPath(topology[0]!.path);
  if (checkoutPath(input.repo_root) !== main) fail(`closeout runs in the primary checkout ${main}`);
  const common = commonDirectory(main);
  if (common === null) fail('the common Git directory is unreadable');
  if (!git(main, ['fetch', '--quiet', 'origin', 'main']).ok) fail('git fetch origin main failed');
  const target = git(main, ['rev-parse', '--verify', `${TARGET_REF}^{commit}`]);
  if (!target.ok) fail(`${TARGET_REF} is unavailable`);
  if (!git(main, ['merge-base', '--is-ancestor', pr.merge_commit, target.out]).ok) fail(`merge commit ${pr.merge_commit} is not in ${TARGET_REF}`);
  return { main, common: common!, target_oid: target.out, worktree: proveWorktree(main, topology, pr) };
}

/** True when `cwd` is inside the proved PR head worktree on the PR head branch; the worktree is a linked one, so the primary checkout never matches. */
function inHeadWorktree(cwd: string | null, pr: MergedPullRequest, proof: CloseoutProof): boolean {
  if (proof.worktree.status !== 'proved' || cwd === null || commonDirectory(cwd) !== proof.common) return false;
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  const branch = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  try { return top.ok && branch.ok && branch.out === pr.head_ref && realpathSync(top.out) === realpathSync(proof.worktree.path); } catch { return false; }
}

/**
 * The binding of a seat terminal to the PR: its pr label, a closing-issue label, or (a `Refs`-only PR has no closing issue, #2071)
 * a cwd in the PR head worktree whose seat carries an issue label that the PR references.
 * A binding without the pr label next to the pr label of another PR is a conflict; closeout refuses that pane.
 * A terminal without a seat label is a task session; the runtime cleanup of the worktree owns it.
 */
function paneBinding(terminal: BoardSeatTerminalReadV1, pr: MergedPullRequest, proof: CloseoutProof): 'bound' | 'conflict' | 'none' {
  const { labels } = terminal;
  if (labels.seat === undefined) return 'none';
  if (labels.pr === String(pr.number)) return 'bound';
  const closes = labels.issue !== undefined && pr.closing_issues.some(issue => String(issue) === labels.issue);
  const refs = labels.issue !== undefined && pr.referenced_issues.some(issue => String(issue) === labels.issue);
  if (!closes && !(refs && inHeadWorktree(terminal.cwd, pr, proof))) return 'none';
  return labels.pr === undefined ? 'bound' : 'conflict';
}

/** The result entry of a stale record: `closed` when the pass removed it, `kept` with the host reason when hc rm failed. */
function staleTerminal(terminal: BoardSeatTerminalReadV1, removed: ReturnType<BoardHostPortsV1['closeTerminal']>): BoardCloseoutPaneV1 {
  const base = { address: terminal.address, seat: terminal.labels.seat ?? null };
  return removed.status === 'closed' ? { ...base, outcome: 'closed', reason: null } : { ...base, outcome: 'kept', reason: removed.reason };
}

function closePanes(input: BoardCloseoutInput, pr: MergedPullRequest, proof: CloseoutProof, repositoryId: string): Pick<BoardCloseoutV1, 'panes' | 'stale_terminals'> {
  const read = input.host.closeoutTerminals(repositoryId);
  if (read.status === 'unavailable') throw new BoardCollectError(`the seat terminals are unavailable: ${read.reason}`);
  type PlannedTerminal =
    | { readonly kind: 'stale'; readonly terminal: BoardSeatTerminalReadV1 }
    | {
        readonly kind: 'bound';
        readonly terminal: BoardSeatTerminalReadV1;
        readonly pane: { readonly address: string; readonly seat: string | null };
        readonly keep: string | null;
      };
  const planned: PlannedTerminal[] = [];
  for (const terminal of read.terminals) {
    const binding = paneBinding(terminal, pr, proof);
    // A finished seat terminal whose cwd directory is gone and has no enclosing checkout protects no work of any pull request,
    // so this pass removes its record also when no merge binds it (#2675, #4043). A record without a seat label is a task
    // session that the runtime cleanup owns, and the caller's own terminal is never removed, as on the bound path.
    if (binding === 'none') {
      if (terminal.labels.seat !== undefined && terminal.address !== input.caller_terminal && workGone(terminal)) {
        planned.push({ kind: 'stale', terminal });
      }
      continue;
    }
    const pane = { address: terminal.address, seat: terminal.labels.seat ?? null };
    const keep = binding === 'conflict' ? `conflicting_binding pr ${terminal.labels.pr}`
      : terminal.address === input.caller_terminal ? 'caller_terminal'
      : terminal.state === 'live' && isBusyWorkerStatus(terminal.status) ? `seat_not_done (${hcStatusClass(terminal.status)})`
      : boundPaneKeepReason(terminal, proof.common, { pr: pr.number, head_oid: pr.head_oid });
    planned.push({ kind: 'bound', terminal, pane, keep });
  }
  const liveCandidates = planned
    .filter((entry): entry is Extract<PlannedTerminal, { readonly kind: 'bound' }> =>
      entry.kind === 'bound' && entry.keep === null && entry.terminal.state === 'live')
    .map(entry => entry.terminal.address);
  const childRead = liveCandidates.length === 0 ? null : input.host.liveChildParents(liveCandidates);
  const panes: BoardCloseoutPaneV1[] = [];
  const stale_terminals: BoardCloseoutPaneV1[] = [];
  for (const entry of planned) {
    if (entry.kind === 'stale') {
      stale_terminals.push(staleTerminal(entry.terminal, input.host.closeTerminal(entry.terminal.address)));
      continue;
    }
    const { terminal, pane, keep } = entry;
    if (keep !== null) {
      panes.push({ ...pane, outcome: 'kept', reason: keep });
      continue;
    }
    if (terminal.state === 'live' && childRead !== null) {
      if (childRead.status === 'unavailable') {
        panes.push({ ...pane, outcome: 'kept', reason: 'child_terminals_unreadable' });
        continue;
      }
      if (childRead.parents.has(terminal.address)) {
        panes.push({ ...pane, outcome: 'kept', reason: 'live_child' });
        continue;
      }
    }
    const closed = input.host.closeTerminal(terminal.address);
    panes.push(closed.status === 'closed' ? { ...pane, outcome: 'closed', reason: null } : { ...pane, outcome: 'kept', reason: closed.reason });
  }
  return { panes, stale_terminals };
}

/** Waits up to 5 s for the programs of the closed panes to leave the checkout. */
async function processesGone(input: BoardCloseoutInput, path: string): Promise<string | null> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const processes = input.processes(Date.now() + 5_000);
    if (processes === null) return 'process_unknown';
    if (!processes.some(item => protectsCwd(path, item.cwd))) return null;
    if (Date.now() >= deadline) return 'process_in_use';
    await Bun.sleep(200);
  }
}

/** The exact closeout path of `contract-worktree cleanup`: runtime cleanup, CodeGraph MCP server stop, then the exact removal, which drops only this worktree's own marker. */
async function removeWorktree(input: BoardCloseoutInput, pr: MergedPullRequest, proof: CloseoutProof, panes: readonly BoardCloseoutPaneV1[]): Promise<WorktreeOutcome> {
  if (proof.worktree.status === 'unproved') return keptUnprovedWorktree(proof, pr, proof.worktree);
  const path = proof.worktree.path;
  if (panes.some(pane => pane.outcome === 'kept')) return observed(proof.main, path, pr, 'a pane of the pull request is kept', []);
  let failures: readonly string[] = [];
  let stopped: readonly number[] = [];
  const failClosedOnIgnored = input.fail_closed_on_ignored === true;
  try {
    const runtime = await cleanupTaskWorktree(proof.main, path, false, undefined,
      (root, checkout, gitBin) => releaseClosedWorktreeMarker(root, checkout, gitBin, input.processes, failClosedOnIgnored));
    if (runtime.status !== 'closed' && runtime.status !== 'not_registered') {
      return observed(proof.main, path, pr, `runtime ${runtime.status}${'reason' in runtime && runtime.reason ? ` (${runtime.reason})` : ''}`, failures);
    }
    // Only a server bound to exactly this path stops; any other process still keeps the worktree.
    const inventory = input.processes(Date.now() + 5_000);
    if (inventory !== null) {
      const stop = input.stopCodegraphServers(path, inventory.filter(item => protectsCwd(path, item.cwd)));
      stopped = stop.stopped; failures = stop.failures;
    }
    const busy = await processesGone(input, path);
    if (busy !== null) return observed(proof.main, path, pr, busy, failures, stopped);
    removeExactWorktree(proof.main, { worktree: path, branch: pr.head_ref, head_sha: pr.head_oid, target_ref: TARGET_REF, target_oid: proof.target_oid,
      merge_commit_sha: pr.merge_commit }, { closeout: true, closeoutMergeFromProvider: true, closeoutProcesses: input.processes, closeoutFailClosedOnIgnored: failClosedOnIgnored });
    return observed(proof.main, path, pr, null, failures, stopped);
  } catch (error) {
    return observed(proof.main, path, pr, (error as Error).message.split('\n')[0]!, failures, stopped);
  }
}

type WorktreeOutcome = Pick<BoardCloseoutV1, 'worktree' | 'codegraph_stop_failures' | 'stopped_codegraph_servers'>;

function checkoutPresent(path: string | null): boolean | null {
  if (path === null) return false;
  try { lstatSync(path); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : null; }
}

function branchPresent(main: string, headRef: string): boolean | null {
  // show-ref exits 1 only for a proven absent ref; any other result leaves the branch state unknown.
  const ref = git(main, ['show-ref', '--verify', '--quiet', `refs/heads/${headRef}`]).status;
  return ref === 0 ? true : ref === 1 ? false : null;
}

/** No removal ran because the worktree proof did not hold (#4043); report the observed state as `kept` with the proof reason. */
function keptUnprovedWorktree(
  proof: CloseoutProof,
  pr: MergedPullRequest,
  worktree: Extract<WorktreeProof, { readonly status: 'unproved' }>,
): WorktreeOutcome {
  return {
    worktree: {
      path: worktree.path,
      outcome: 'kept',
      reason: worktree.reason,
      checkout_present: checkoutPresent(worktree.path),
      branch_present: branchPresent(proof.main, pr.head_ref),
    },
    codegraph_stop_failures: [],
    stopped_codegraph_servers: [],
  };
}

/** The worktree result as observed after the last step, so a partial removal reports what is left. */
function observed(main: string, path: string, pr: MergedPullRequest, reason: string | null, codegraph_stop_failures: readonly string[], stopped_codegraph_servers: readonly number[] = []): WorktreeOutcome {
  const checkout_present = checkoutPresent(path);
  const branch_present = branchPresent(main, pr.head_ref);
  const unknown = checkout_present === null || branch_present === null;
  const outcome = unknown ? 'unknown' : !checkout_present && !branch_present && reason === null ? 'removed' : checkout_present && branch_present ? 'kept' : 'partial';
  return { worktree: { path, outcome, reason: unknown && reason === null ? 'worktree or branch readback failed' : reason, checkout_present, branch_present }, codegraph_stop_failures, stopped_codegraph_servers };
}

export async function runBoardCloseout(input: BoardCloseoutInput): Promise<BoardCloseoutV1> {
  const pr = readMergedPullRequest(input);
  const proof = proveCloseout(input, pr);
  const repositoryId = String(readRepositoryId(input));
  const { panes, stale_terminals } = closePanes(input, pr, proof, repositoryId);
  // The hook log lives in the worktree, so it is read before the removal.
  const counts = proof.worktree.status === 'proved' ? input.summarizeHooks(proof.worktree.path) : null;
  const hook_summary = counts === null ? null : { branch: pr.head_ref, counts_by_code: counts };
  const worktree = await removeWorktree(input, pr, proof, panes);
  const capacity = readBoardWorkerCapacity(input.repo_root, repositoryId, input.host.closeoutTerminals);
  return { kind: BOARD_CLOSEOUT_KIND, pr: pr.number, merge_commit: pr.merge_commit, panes, stale_terminals, hook_summary, ...worktree, ...(capacity === undefined ? {} : { capacity }) };
}

/** The paths that process `pid` holds open; null when the platform probe cannot prove them. */
function openPaths(pid: number): string[] | null {
  try {
    if (process.platform === 'linux') return readdirSync(`/proc/${pid}/fd`).map(fd => readlinkSync(`/proc/${pid}/fd/${fd}`));
    if (process.platform !== 'darwin') return null;
    const output = execFileSync('/usr/sbin/lsof', ['-p', String(pid), '-Ffn'], { cwd: '/', encoding: 'utf8', timeout: 5_000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    // An `f` field opens each record; only a numeric descriptor is an open file (cwd, txt and mem are not).
    const paths: string[] = [];
    let isFile = false;
    for (const line of output.split('\n')) {
      if (line.startsWith('f')) isFile = /^f\d+$/u.test(line);
      else if (line.startsWith('n') && isFile) paths.push(line.slice(1));
    }
    return paths;
  } catch { return null; }
}

/**
 * The processes of `processes` that are a CodeGraph MCP server of `worktree`. An orphaned one outlives its seat pane and keeps the checkout in use.
 * The caller passes only processes that hold the worktree. A server is bound to the worktree by an open file under its `.codegraph/` index and a command that ends with `--path <worktree>`.
 * Accepted residual: `ps` flattens argv, so a server of another worktree is stopped if its path argument itself contains ` --path <worktree>`, it holds this index through a symlink and its cwd is in this worktree. The worst case stops one CodeGraph server; no data is lost (#2030).
 */
export function codegraphServersOf(worktree: string, processes: readonly WorktreeProcess[]): number[] {
  const index = `${realpathSync(worktree)}/.codegraph/`;
  return processes.filter(item => {
    try {
      const command = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(item.pid)], { cwd: '/', encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] });
      return /codegraph\.js serve --mcp\b/u.test(command) && command.trimEnd().endsWith(` --path ${worktree}`) && (openPaths(item.pid) ?? []).some(path => path.startsWith(index));
    } catch { return false; }
  }).map(item => item.pid);
}

/** SIGTERM to the CodeGraph MCP servers bound to exactly `worktree`; the watchdog child of a server exits when its parent's pipe closes. */
export function stopCodegraphServers(worktree: string, processes: readonly WorktreeProcess[]): CodegraphStop {
  const stopped: number[] = [], failures: string[] = [];
  for (const pid of codegraphServersOf(worktree, processes)) {
    try { process.kill(pid, 'SIGTERM'); stopped.push(pid); }
    catch (error) {
      // A server that exited since the inventory is already stopped.
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failures.push(`codegraph server ${pid}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
    }
  }
  return { stopped, failures };
}
