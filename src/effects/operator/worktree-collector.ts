import { fileURLToPath } from 'node:url';
import { basename } from 'node:path';
import { publicDevActivityText } from '../../core/public-projections/public-text';
import { decodeWorktrees, type WorktreesSnapshot } from '../../core/public-projections/worktrees';
import { readRepoHarnessRegistryStrictSnapshot } from '../repo-registry';
import type { SetupProcessRunner } from '../setup/collector';
import type { WorktreeSizes } from './worktree-collector-worker';

export interface WorktreeSizeCache { readonly repositories: ReadonlyMap<string, WorktreeSizes>; readonly orphans: WorktreeSizes }
export const emptyWorktreeSizeCache = (): WorktreeSizeCache => ({ repositories: new Map(), orphans: {} });

/**
 * One collection cycle of `rh worktrees list`: a child per registered
 * repository and one orphan child.
 */
export async function collectWorktreesOnce(options: { env: NodeJS.ProcessEnv; run_process: SetupProcessRunner; signal: AbortSignal; sizes: WorktreeSizeCache }): Promise<{ snapshot: WorktreesSnapshot; sizes: WorktreeSizeCache }> {
  const { env, signal } = options;
  const run = options.run_process;
  const repos = readRepoHarnessRegistryStrictSnapshot({ env }).repos;
  const next: WorktreesSnapshot = { version: 1, status: 'ready', collected_at: new Date().toISOString(), repositories: [], unassigned: [] };
  const nextSizes = new Map<string, WorktreeSizes>();
  let orphanSizes = options.sizes.orphans;
  for (const repo of repos) {
    try {
      const result = await run([fileURLToPath(new URL('./worktree-collector-worker.ts', import.meta.url)), repo.id, JSON.stringify(options.sizes.repositories.get(repo.id) ?? {})],
        { cwd: repo.path, env, signal, timeout_ms: 25_000, service: 'worktree-collector' });
      if (!result.ok) throw new Error('worker unavailable');
      const value = JSON.parse(result.stdout);
      const view = decodeWorktrees(value.snapshot);
      if (view.repositories.length !== 1 || view.repositories[0]!.repository_id !== repo.id) throw new Error('worker identity invalid');
      next.repositories.push(view.repositories[0]!);
      nextSizes.set(repo.id, value.sizes);
    } catch {
      next.status = 'partial';
      next.repositories.push({ repository_id: repo.id, display_name: publicDevActivityText(basename(repo.path)), status: 'unavailable', worktrees: [] });
    }
  }
  try {
    const result = await run([fileURLToPath(new URL('./worktree-orphans-worker.ts', import.meta.url)), JSON.stringify(orphanSizes)],
      { cwd: process.cwd(), env, signal, timeout_ms: 25_000, service: 'worktree-collector' });
    if (!result.ok) throw new Error('orphan probe unavailable');
    const value = JSON.parse(result.stdout), view = decodeWorktrees(value.snapshot);
    for (const group of view.repositories) {
      const target = next.repositories.find(row => row.repository_id === group.repository_id);
      if (!target) throw new Error('orphan repository invalid');
      const known = new Set(target.worktrees.map(row => row.id));
      target.worktrees.push(...group.worktrees.filter(row => !known.has(row.id)));
    }
    next.unassigned = view.unassigned;
    orphanSizes = value.sizes;
  } catch { next.status = 'partial'; }
  return { snapshot: decodeWorktrees(next), sizes: { repositories: nextSizes, orphans: orphanSizes } };
}
