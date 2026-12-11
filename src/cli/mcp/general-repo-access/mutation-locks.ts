import { lstatSync, mkdirSync, realpathSync } from 'fs';
import { dirname, resolve } from 'path';
import { repoHarnessRegisteredReposPath } from '../../../effects/repo-registry';
import { sha256Hex } from '../../../core/evidence/sha256';
import {
  acquireExclusiveDirectoryLock,
  ExclusiveLockContentionError,
  type ExclusiveDirectoryLockHandle,
} from '../../../effects/locking/exclusive-directory-lock';
import { isPathInside } from '../../../effects/path-containment';
import { GeneralRepoAccessError, type RepoRecord } from './authority';
import { cachePaths } from './args';
import { MCP_MUTATION_LOCKS_RELATIVE_PATH, MUTATION_FAULT_ENV } from './constants';
import type { GeneralRepoToolContext } from './types';

export function injectMutationFault(point: string): void {
  if ((process.env[MUTATION_FAULT_ENV] ?? '').trim() !== point) return;
  throw new GeneralRepoAccessError('INJECTED_MUTATION_FAULT', `injected mutation fault at ${point}`, { fault_point: point }, true);
}

function mutationLockRoot(repo: RepoRecord): string {
  const harnessHome = dirname(repoHarnessRegisteredReposPath());
  const lockRoot = resolve(harnessHome, MCP_MUTATION_LOCKS_RELATIVE_PATH, repo.repoId);
  mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
  try {
    const homeRealpath = realpathSync(harnessHome);
    const rootStats = lstatSync(lockRoot);
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
      throw new GeneralRepoAccessError('LOCK_UNAVAILABLE', 'mutation lock root is not a trusted directory', {
        lock_root: MCP_MUTATION_LOCKS_RELATIVE_PATH,
      }, true);
    }
    const rootRealpath = realpathSync(lockRoot);
    if (!isPathInside(homeRealpath, rootRealpath)) {
      throw new GeneralRepoAccessError('LOCK_UNAVAILABLE', 'mutation lock root escapes repo-harness home', {
        lock_root: MCP_MUTATION_LOCKS_RELATIVE_PATH,
      }, true);
    }
    return rootRealpath;
  } catch (error) {
    if (error instanceof GeneralRepoAccessError) throw error;
    throw new GeneralRepoAccessError('LOCK_UNAVAILABLE', 'mutation lock root is unavailable', {
      lock_root: MCP_MUTATION_LOCKS_RELATIVE_PATH,
    }, true);
  }
}

function mutationLockName(relativePath: string): string {
  return `${sha256Hex(relativePath).slice(0, 32)}.lock`;
}

function acquireMutationLocks(repo: RepoRecord, paths: string[]): ExclusiveDirectoryLockHandle[] {
  const lockRoot = mutationLockRoot(repo);
  const locks: ExclusiveDirectoryLockHandle[] = [];
  try {
    for (const relativePath of cachePaths(paths)) {
      try {
        // A mutation never waits for another one: a held path is a retryable conflict.
        locks.push(acquireExclusiveDirectoryLock(lockRoot, mutationLockName(relativePath), {
          waitTimeoutMs: 1,
          reclaimStaleEmptyDirectory: true,
        }));
      } catch (error) {
        if (!(error instanceof ExclusiveLockContentionError)) throw error;
        throw new GeneralRepoAccessError('REVISION_CONFLICT', 'path is locked by another repo mutation', { path: relativePath }, true);
      }
    }
    return locks;
  } catch (error) {
    releaseMutationLocks(locks);
    throw error;
  }
}

function releaseMutationLocks(locks: ExclusiveDirectoryLockHandle[]): void {
  for (const lock of locks.reverse()) {
    try {
      lock.release();
    } catch (_error) {
      // Best-effort cleanup: never hide the mutation result behind lock cleanup.
    }
  }
}

export function withMutationLocks<T>(repo: RepoRecord, paths: string[], fn: () => T): T {
  const locks = acquireMutationLocks(repo, paths);
  try {
    return fn();
  } finally {
    releaseMutationLocks(locks);
  }
}

export function beforeMutationCommit(ctx: GeneralRepoToolContext, repo: RepoRecord, tool: string, paths: string[]): void {
  ctx.testHooks?.beforeMutationCommit?.({ repoRoot: repo.canonicalRoot, tool, paths: cachePaths(paths) });
}
