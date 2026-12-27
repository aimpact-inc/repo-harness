// The change check of the architecture map collector. It tells the collector
// which checkout changed since its newest child read it, so an edit does not
// wait for the full cycle. It runs one `git status` and the file times of the
// changed paths for each checkout whose map a page still reads, and never
// archctx, an index refresh or a map child. A page read only records its time.

import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

import { sha256Hex } from '../../core/evidence/sha256';
import { executionChildEnvironment } from '../git/execution-child-environment';
import { gitExecFile } from '../git/runner';
import { keepObservation, startObservationLoop } from '../observation-loop';
import { readRepoHarnessRegistryStrictSnapshot } from '../repo-registry';

/** The gap between two checks, and the quiet period: a tree counts as changed when two checks in a row see the same new state. */
export const ARCHITECTURE_MAP_WATCH_INTERVAL_MS = 2_000;
/** An open page reads its map every 15 s, so three missed reads mean that no page shows it. */
export const ARCHITECTURE_MAP_IN_USE_MS = 45_000;
const GIT_TIMEOUT_MS = 30_000;

const STATUS_ARGS = [
  '--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--no-renames', '-z', '--untracked-files=all',
] as const;

/** The path of one `git status --porcelain=v2 --no-renames` entry; null for a header. */
function changedPath(record: string): string | null {
  const fields = record.startsWith('1 ') ? 8 : record.startsWith('u ') ? 10 : record.startsWith('? ') ? 1 : 0;
  return fields === 0 ? null : record.split(' ').slice(fields).join(' ');
}

/**
 * One digest of the commit, the branch and the size and time of each changed
 * file. The status text alone does not move when a modified file is edited
 * again. The index state and git's record order, which `git add` moves, are left
 * out, because staging changes no file.
 * null: git gave no answer, so nothing is known about the tree.
 */
async function readTreeState(root: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string | null> {
  let status: string;
  try { status = await gitExecFile(STATUS_ARGS, { cwd: root, env: executionChildEnvironment(env), timeout: GIT_TIMEOUT_MS, signal }); }
  catch { return null; }
  const records = status.split('\0');
  const head = records.filter(record => record.startsWith('# branch.oid ') || record.startsWith('# branch.head '));
  const paths = [...new Set(records.map(changedPath).filter(path => path !== null))].sort();
  const files = await Promise.all(paths.map(async path => {
    const stats = await lstat(join(root, path), { bigint: true }).catch(() => null);
    return [path, stats && `${stats.size} ${stats.mtimeNs}`];
  }));
  return sha256Hex(JSON.stringify([head, files]));
}

export interface ArchitectureMapWatchOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly interval_ms?: number;
  /** The tree of this repository moved since its newest child started, and it is quiet now. */
  readonly changed: (repositoryId: string) => void;
}

export interface ArchitectureMapWatch {
  /** A page read this repository's map. Starts no work. */
  readonly use: (repositoryId: string) => void;
  /** Reads the state of a checkout before its child starts. That child covers each earlier change, and a later state that differs is a new one. */
  readonly mark: (path: string, signal: AbortSignal) => Promise<void>;
  readonly close: () => Promise<void>;
}

export function startArchitectureMapWatch(options: ArchitectureMapWatchOptions): ArchitectureMapWatch {
  const used = new Map<string, number>();
  /** By checkout path: the state that the newest child read, or that a request already names. */
  const read = new Map<string, string | null>();
  const seen = new Map<string, string | null>();
  /**
   * The checkouts that a check saw in another state than `read`, and for which no cycle was asked
   * since. A child can read an edit that is reverted before the tree is quiet, so a return to
   * `read` does not clear this.
   */
  const moved = new Set<string>();

  const loop = startObservationLoop<null, 'watch_failed'>({
    cycle: async ({ signal }) => {
      for (const [id, at] of used) if (performance.now() - at > ARCHITECTURE_MAP_IN_USE_MS) used.delete(id);
      if (used.size > 0) {
        const { repos } = readRepoHarnessRegistryStrictSnapshot({ env: options.env });
        for (const repo of repos.filter(entry => used.has(entry.id))) {
          const state = await readTreeState(repo.path, options.env, signal);
          if (signal.aborted) break;
          const quiet = state !== null && seen.get(repo.path) === state;
          seen.set(repo.path, state);
          if (state !== null && read.get(repo.path) !== state) moved.add(repo.path);
          if (!quiet || !moved.delete(repo.path)) continue;
          read.set(repo.path, state);
          options.changed(repo.id);
        }
      }
      return { state: 'observed', value: null };
    },
    keep: keepObservation,
    failure: 'watch_failed',
    interval_ms: options.interval_ms ?? ARCHITECTURE_MAP_WATCH_INTERVAL_MS,
  });

  return Object.freeze({
    use: (repositoryId: string) => { used.set(repositoryId, performance.now()); },
    mark: async (path: string, signal: AbortSignal) => {
      moved.delete(path);
      read.set(path, await readTreeState(path, options.env, signal));
    },
    close: loop.close,
  });
}
