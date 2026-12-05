import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { systemWorktreeRoot } from '../../core/worktree-location.mjs';
import { publicDevActivityText } from '../../core/public-projections/public-text';
import { decodeWorktrees, type WorktreeLifecycle, type WorktreesSnapshot, type WorktreeSource, type WorktreeView } from '../../core/public-projections/worktrees';
import { managedWorktreeRoot, isManagedWorktreePath } from '../git/managed-worktree';
import { resolveGitCommonDirectory } from '../git/common-directory';
import { readWorktreeRecord, worktreeId } from '../git/worktree-record';
import { worktreeProcesses, type WorktreeProcess } from '../git/worktree-processes';
import { entries, inspectWorktree } from '../state/coordination-worktree-topology';
import { readRepoHarnessRegistryStrictSnapshot, type RepoHarnessRegisteredRepo } from '../repo-registry';
import { requireHome } from '../repo-harness-home';

export interface WorktreeSize { bytes: number | null; observed_at: string; mtime: number }
export type WorktreeSizes = Record<string, WorktreeSize>;
const SIZE_INTERVAL_MS = 15 * 60_000;
export const publicWorktreeText = (text: string): string => publicDevActivityText(text.replace(/[\x00-\x1f\x7f\\]/gu, ' ')).slice(0, 1024) || 'unknown';
const safe = publicWorktreeText;

function directoryBytes(path: string, deadline: number): number {
  if (Date.now() >= deadline) throw new Error('directory size budget reached');
  let bytes = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (Date.now() >= deadline) throw new Error('directory size budget reached');
    const child = join(path, entry.name);
    if (entry.isDirectory()) bytes += directoryBytes(child, deadline);
    else if (entry.isFile()) bytes += lstatSync(child).size;
  }
  return bytes;
}

/** Cache by incarnation and directory mtime, with a minimum interval between size probes. */
export function worktreeSize(path: string, previous: WorktreeSize | undefined, deadline: number, platform = process.platform): { cache?: WorktreeSize; bytes: number | null } {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return { bytes: null };
    if (previous && Date.now() - Date.parse(previous.observed_at) < SIZE_INTERVAL_MS) {
      return { cache: previous, bytes: previous.mtime === stat.mtimeMs ? previous.bytes : null };
    }
    const now = Date.now();
    if (now >= deadline) return { bytes: null };
    const sizeDeadline = Math.min(deadline, now + 2_000);
    let bytes: number | null = null;
    try {
      const count = platform === 'win32' ? directoryBytes(path, sizeDeadline) : Number(execFileSync('du', ['-sk', path], {
        encoding: 'utf8', timeout: sizeDeadline - now, stdio: ['ignore', 'pipe', 'pipe'],
      }).split(/\s/u)[0]) * 1024;
      if (Number.isSafeInteger(count) && count >= 0) bytes = count;
    } catch { /* Failed attempts also observe the low-frequency retry interval. */ }
    return { cache: { bytes, observed_at: new Date().toISOString(), mtime: stat.mtimeMs }, bytes };
  } catch { return { bytes: null }; }
}

export type WorktreeTopologyEntry = ReturnType<typeof entries>[number];
/** Canonical checkout paths of a clone's registered worktrees, each with its Git entry. */
export function registeredWorktreePaths(topology: readonly WorktreeTopologyEntry[]): { readonly path: string; readonly entry: WorktreeTopologyEntry | undefined }[] {
  const canonical = (path: string) => { try { return realpathSync(path); } catch { return path; } };
  return [...new Set(topology.map(entry => canonical(entry.path)))].sort()
    .map(path => ({ path, entry: topology.find(row => row.path === path || canonical(row.path) === path) }));
}

function isDescendant(root: string, path: string): boolean {
  const child = relative(root, path);
  return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

/**
 * One public row. The collector and the cleanup effect both build rows here,
 * so the selection digest of a row the page shows matches the effect's fresh row.
 */
export function repositoryWorktreeRow(input: {
  readonly repo: RepoHarnessRegisteredRepo; readonly common: string; readonly managed_root: string; readonly id: string; readonly path: string;
  readonly entry: WorktreeTopologyEntry | undefined; readonly size_bytes: number | null; readonly size_observed_at: string | null;
  readonly caller_cwd: string | null; readonly env: NodeJS.ProcessEnv; readonly deadline: number; readonly processes: WorktreeProcess[] | null;
}): WorktreeView {
  const { repo, common, path, env } = input;
  const saved = readWorktreeRecord(common, path);
  let record: WorktreeLifecycle | null = null;
  if (saved) record = { creator: saved.creator, purpose: safe(saved.purpose), task_id: saved.task_id === null ? null : safe(saved.task_id), pull_request: saved.pull_request,
    created_at: saved.created_at, ended_at: saved.ended_at, end_state: saved.end_state };
  let source: WorktreeSource = saved?.creator ?? 'unknown';
  if (!saved) {
    if (isManagedWorktreePath(path, input.managed_root, basename(repo.path))) source = 'manual';
    else if (isDescendant(join(repo.path, '.claude', 'worktrees'), path)) source = 'claude';
    else if ((env.HOME || env.USERPROFILE) && isDescendant(join(requireHome(env), '.codex', 'worktrees'), path)) source = 'codex';
    else if (isDescendant(join(systemWorktreeRoot(process.platform, tmpdir()), 'repo-harness-mcp-worktrees'), path)) source = 'mcp';
  }
  return { id: input.id, repository_id: repo.id, directory: safe(basename(path)), branch: input.entry?.branch ? safe(input.entry.branch.replace(/^refs\/heads\//u, '')) : null,
    source, record, size_bytes: input.size_bytes, size_observed_at: input.size_observed_at,
    ...inspectWorktree(repo.path, path, input.caller_cwd, { env, deadline: input.deadline, processes: input.processes }) };
}

export function collectRepositoryWorktrees(repo: RepoHarnessRegisteredRepo, previous: WorktreeSizes = {}, env: NodeJS.ProcessEnv = process.env, platform = process.platform) {
  const deadline = Date.now() + 20_000;
  const common = resolveGitCommonDirectory(repo.path);
  const topology = entries(repo.path, { deadline });
  const root = managedWorktreeRoot(env);
  const processes = worktreeProcesses(Math.min(deadline, Date.now() + 5_000))?.filter(row => row.pid !== process.pid) ?? null;
  // Finish the judgments before optional directory sizes can spend the deadline.
  const inspected = registeredWorktreePaths(topology).map(({ path, entry }) => {
    const row = repositoryWorktreeRow({ repo, common, managed_root: root, id: worktreeId(common, path), path, entry,
      size_bytes: null, size_observed_at: null, caller_cwd: null, env, deadline, processes });
    return { path, row };
  });
  const sizes: WorktreeSizes = {};
  const worktrees = inspected.map(({ path, row }) => {
    const size = worktreeSize(path, previous[row.id], deadline, platform);
    if (size.cache) sizes[row.id] = size.cache;
    return { ...row, size_bytes: size.bytes, size_observed_at: size.cache?.observed_at ?? null };
  });
  const snapshot: WorktreesSnapshot = { version: 1, status: 'ready', collected_at: new Date().toISOString(), unassigned: [], repositories: [
    { repository_id: repo.id, display_name: safe(basename(repo.path)), status: 'ready', worktrees },
  ] };
  return { snapshot: decodeWorktrees(snapshot), sizes };
}

if (import.meta.main) {
  const repo = readRepoHarnessRegistryStrictSnapshot({ env: process.env }).repos.find(row => row.id === process.argv[2]);
  if (!repo) throw new Error('repository unavailable');
  const result = collectRepositoryWorktrees(repo, JSON.parse(process.argv[3] ?? '{}'));
  process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0));
}
