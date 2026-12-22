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
 * | host-config repository ledger directory and `repos/<key>` | sha256(repository id), 64 hex | `hostConfigRepositoryKey` |
 * | registry repo id | `repo_` + sha256(canonical registered root), 16 hex | `repoHarnessRepoIdFor` in `repo-registry.ts` |
 *
 * Gates are worktree-scoped on purpose: an acceptance receipt binds the source
 * snapshot of one checkout, so a clone-scoped gates directory would let one
 * linked worktree overwrite the receipt of another.
 */
import { sha256Hex } from '../../core/evidence/sha256';
import { realpathSync } from 'fs';
import { isAbsolute, join, resolve } from 'path';
import { configuredGitBinary, resolveGitCommonDirectory } from './common-directory';
import { gitExecFileSync } from './runner';

export interface RepositoryIdentity {
  readonly repositoryId: string;
  readonly worktreeId: string;
}

function stripTrailingNewline(value: string): string {
  return value.replace(/\r?\n$/u, '');
}

/** Resolve one Git path value against `cwd` (physical path when relative) and canonicalize symlinks. */
export function canonicalGitPath(cwd: string, value: string, label: string, allowRelative = true): string {
  if (!value.trim()) throw new Error(`${label} is empty for ${cwd}`);
  if (!allowRelative && !isAbsolute(value)) {
    throw new Error(`${label} is not absolute for ${cwd}`);
  }
  return realpathSync(isAbsolute(value) ? value : resolve(realpathSync(cwd), value));
}

export function revParseValue(cwd: string, flag: string, gitBin = configuredGitBinary()): string {
  return stripTrailingNewline(gitExecFileSync(['rev-parse', flag], {
    cwd,
    gitBin,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }));
}

/**
 * Run `git rev-parse` with `args` in one spawn when possible.
 * If the combined output contains more lines than requested flags (for example a checkout path
 * containing an embedded newline), query each flag individually so newlines stay intact.
 */
export function revParseValues(cwd: string, args: readonly string[], gitBin = configuredGitBinary()): string[] {
  const output = gitExecFileSync(['rev-parse', ...args], {
    cwd,
    gitBin,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (output.length === 0) {
    throw new Error(`Unexpected git rev-parse output for ${cwd}: expected ${args.length} lines, got 0`);
  }
  const stripped = stripTrailingNewline(output);
  if (args.length === 1) return [stripped];
  const lines = stripped.split(/\r?\n/u);
  if (lines.length < args.length) {
    throw new Error(`Unexpected git rev-parse output for ${cwd}: expected ${args.length} lines, got ${lines.length}`);
  }
  if (lines.length === args.length) return lines;
  return args.map((flag) => revParseValue(cwd, flag, gitBin));
}

export function resolveRepoIdentity(cwd: string, gitBin = configuredGitBinary()): string {
  return resolveGitCommonDirectory(cwd, gitBin);
}

export function resolveWorktreeId(cwd: string, gitBin = configuredGitBinary()): string {
  return canonicalGitPath(cwd, revParseValue(cwd, '--show-toplevel', gitBin), 'Git worktree top level', false);
}

export function resolveRepositoryIdentity(cwd: string, gitBin = configuredGitBinary()): RepositoryIdentity {
  const [commonRaw, topLevelRaw] = revParseValues(cwd, ['--git-common-dir', '--show-toplevel'], gitBin);
  return {
    repositoryId: canonicalGitPath(cwd, commonRaw!, 'Git common directory'),
    worktreeId: canonicalGitPath(cwd, topLevelRaw!, 'Git worktree top level', false),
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

/** The page store of one clone. A seat that may save pages gets write access to this directory only. */
export function pageStoreDirectory(harnessHome: string, gitCommonDir: string): string {
  return join(harnessHome, 'repos', hostConfigRepositoryKey(gitCommonDir), 'artifacts');
}
