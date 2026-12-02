/**
 * Repository identity (R-T9). Git owns both ids; a directory name or the
 * invoking cwd never does.
 *
 * - Repository id: the realpath of `git rev-parse --git-common-dir`, written
 *   `{common}`. Every linked worktree of one clone shares it.
 * - Worktree id: the realpath of `git rev-parse --show-toplevel`. Each checkout
 *   of the clone has its own.
 *
 * Every stored identifier is a deterministic projection of one or both ids,
 * and each projection has exactly one function. The projections keep the bytes
 * of the identifiers that existed before these ids were named, so no stored
 * record moves:
 *
 * | Identifier | Projection | Function |
 * | --- | --- | --- |
 * | coordination `repository_id` | repository id, verbatim | `resolveRepoIdentity` |
 * | worktree trash prefix | sha256(repository id), 32 hex | `worktreeTrashPrefix` |
 * | task-agent session key | sha256(JSON[repository id, task, role]) | `taskSessionKey` |
 * | task-workspace key | sha256(JSON[repository id, worktree id]) | `taskWorkspaceKey` |
 * | gates directory | sha256(worktree id), 64 hex | `gatesDirectoryName` |
 * | host-config repository ledger directory | sha256(repository id), 64 hex | `hostConfigRepositoryKey` |
 * | registry repo id | `repo_` + sha256(canonical registered root), 16 hex | `repoHarnessRepoIdFor` in `repo-registry.ts` |
 *
 * Gates are worktree-scoped on purpose: an acceptance receipt binds the source
 * snapshot of one checkout, so a clone-scoped gates directory would let one
 * linked worktree overwrite the receipt of another.
 */
import { sha256Hex } from '../../core/evidence/sha256';
import { realpathSync } from 'fs';
import { isAbsolute, resolve } from 'path';
import { configuredGitBinary, resolveGitCommonDirectory } from './common-directory';
import { gitExecFileSync } from './runner';

export interface RepositoryIdentity {
  readonly repositoryId: string;
  readonly worktreeId: string;
}

/** Resolve one Git path output against `cwd` (physical path when relative) and canonicalize symlinks. */
export function canonicalGitPath(cwd: string, raw: string, label: string): string {
  const value = raw.trim();
  if (!value) throw new Error(`${label} is empty for ${cwd}`);
  return realpathSync(isAbsolute(value) ? value : resolve(realpathSync(cwd), value));
}

/** Run `git rev-parse` with `args` and return the exact expected number of lines. */
export function revParseLines(cwd: string, args: readonly string[], expected: number, gitBin = configuredGitBinary()): string[] {
  const output = gitExecFileSync(['rev-parse', ...args], {
    cwd,
    gitBin,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const lines = output.split(/\r?\n/u);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length !== expected) {
    throw new Error(`Unexpected git rev-parse output for ${cwd}: expected ${expected} lines, got ${lines.length}`);
  }
  return lines;
}

export function resolveRepoIdentity(cwd: string, gitBin = configuredGitBinary()): string {
  return resolveGitCommonDirectory(cwd, gitBin);
}

export function resolveWorktreeId(cwd: string, gitBin = configuredGitBinary()): string {
  const topLevel = gitExecFileSync(['rev-parse', '--show-toplevel'], {
    cwd,
    gitBin,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return canonicalGitPath(cwd, topLevel, 'Git worktree top level');
}

export function resolveRepositoryIdentity(cwd: string, gitBin = configuredGitBinary()): RepositoryIdentity {
  const [commonRaw, topLevelRaw] = revParseLines(cwd, ['--git-common-dir', '--show-toplevel'], 2, gitBin);
  return {
    repositoryId: canonicalGitPath(cwd, commonRaw!, 'Git common directory'),
    worktreeId: canonicalGitPath(cwd, topLevelRaw!, 'Git worktree top level'),
  };
}

export function worktreeTrashPrefix(repositoryId: string): string {
  return `.repo-harness-wt-trash-${sha256Hex(repositoryId).slice(0, 32)}-`;
}

export function taskSessionKey(repositoryId: string, task: string, role: string): string {
  return sha256Hex(JSON.stringify([repositoryId, task, role]));
}

export function taskWorkspaceKey(repositoryId: string, worktreeId: string): string {
  return sha256Hex(JSON.stringify([repositoryId, worktreeId]));
}

export function gatesDirectoryName(worktreeId: string): string {
  return sha256Hex(worktreeId);
}

/** One ledger per clone: every linked worktree of the clone shares it (#2854 D5). */
export function hostConfigRepositoryKey(repositoryId: string): string {
  return sha256Hex(repositoryId);
}
