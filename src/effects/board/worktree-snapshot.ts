import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import {
  computeAdvisorySnapshotDigest,
  type AdvisorySnapshotChange,
  type AdvisorySnapshotFile,
} from '../../core/board/advisory-snapshot';
import { byteCompare } from '../../core/evidence/byte-compare';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { gitSpawnSync, withoutRepositorySelectingGitEnv } from '../git/runner';

const OPEN_NOFOLLOW_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const STATUS_ARGS = [
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  'status',
  '--porcelain=v1',
  '-z',
  '--untracked-files=all',
] as const;
const MAX_STATUS_BUFFER_BYTES = 16 * 1024 * 1024;

export interface CaptureWorktreeSnapshotOptions {
  readonly timeoutMs?: number;
  readonly gitBin?: string;
  readonly onAfterRead?: () => void;
}

export type WorktreeSnapshotResult =
  | {
      readonly status: 'captured';
      readonly base_sha: string;
      readonly aggregate_digest: string;
      readonly files: readonly AdvisorySnapshotFile[];
    }
  | {
      readonly status: 'inconsistent';
      readonly reason: string;
    };

interface StatusCandidate {
  readonly path: string;
  readonly change: AdvisorySnapshotChange;
}

type ReadMeta =
  | { readonly kind: 'absent' }
  | { readonly kind: 'directory'; readonly mtimeMs: number; readonly size: number; readonly ino: number }
  | { readonly kind: 'file'; readonly mtimeMs: number; readonly size: number; readonly ino: number }
  | {
      readonly kind: 'symlink';
      readonly mtimeMs: number;
      readonly size: number;
      readonly ino: number;
      readonly target: string;
      readonly realTarget: string;
    };

type ReadEntryResult =
  | { readonly ok: true; readonly file: AdvisorySnapshotFile; readonly meta: ReadMeta }
  | { readonly ok: false; readonly reason: string };

function inconsistent(reason: string): WorktreeSnapshotResult {
  return { status: 'inconsistent', reason };
}

function splitUtf8Nul(buf: Buffer): { readonly ok: true; readonly tokens: string[] } | { readonly ok: false; readonly reason: string } {
  const tokens: string[] = [];
  let start = 0;
  for (let index = 0; index < buf.length; index += 1) {
    if (buf[index] !== 0) continue;
    const slice = buf.subarray(start, index);
    const token = slice.toString('utf-8');
    if (!Buffer.from(token, 'utf-8').equals(slice)) {
      return { ok: false, reason: 'non-UTF-8 path in git status output' };
    }
    tokens.push(token);
    start = index + 1;
  }
  if (start < buf.length) {
    return { ok: false, reason: 'unterminated git status -z output' };
  }
  return { ok: true, tokens };
}

function mergeCandidate(entries: Map<string, AdvisorySnapshotChange>, path: string, change: AdvisorySnapshotChange): void {
  const existing = entries.get(path);
  if (existing === undefined || (existing === 'deleted' && change !== 'deleted')) {
    entries.set(path, change);
  }
}

function parsePorcelainStatusZ(
  buf: Buffer,
): { readonly ok: true; readonly entries: StatusCandidate[] } | { readonly ok: false; readonly reason: string } {
  const split = splitUtf8Nul(buf);
  if (!split.ok) return split;
  const merged = new Map<string, AdvisorySnapshotChange>();
  const { tokens } = split;

  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index]!;
    if (entry.length < 4 || entry[2] !== ' ') {
      return { ok: false, reason: 'malformed git status entry' };
    }
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    const x = xy[0]!;
    const y = xy[1]!;

    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const source = tokens[index + 1];
      index += 1;
      if (!source) {
        return { ok: false, reason: 'missing source path for rename or copy status entry' };
      }
      if (x === 'R' || y === 'R') {
        mergeCandidate(merged, source, 'deleted');
        mergeCandidate(merged, path, y === 'D' ? 'deleted' : 'renamed');
      } else {
        mergeCandidate(merged, path, y === 'D' ? 'deleted' : y !== ' ' ? 'unstaged' : 'staged');
      }
    } else if (xy === '??') {
      mergeCandidate(merged, path, 'untracked');
    } else if (xy === '!!') {
      continue;
    } else if (y === 'D' || (x === 'D' && y === ' ')) {
      mergeCandidate(merged, path, 'deleted');
    } else if (y !== ' ') {
      mergeCandidate(merged, path, 'unstaged');
    } else if (x !== ' ') {
      mergeCandidate(merged, path, 'staged');
    } else {
      return { ok: false, reason: `unexpected git status code: ${xy}` };
    }
  }

  const entries = [...merged.entries()]
    .map(([path, change]) => ({ path, change }))
    .sort((left, right) => byteCompare(left.path, right.path));
  return { ok: true, entries };
}

function isWithinRoot(rootReal: string, candidate: string): boolean {
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  return candidate === rootReal || candidate.startsWith(prefix);
}

function readCandidateEntry(rootReal: string, candidate: StatusCandidate): ReadEntryResult {
  const { path: relPath, change } = candidate;
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) {
    return { ok: false, reason: `invalid path in git status: ${relPath}` };
  }
  const segments = sep === '\\' ? relPath.split(/[\\/]/) : relPath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return { ok: false, reason: `path escapes worktree root: ${relPath}` };
  }

  let current = rootReal;
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = resolve(current, segments[index]!);
    if (!isWithinRoot(rootReal, current)) {
      return { ok: false, reason: `path escapes worktree root: ${relPath}` };
    }
    const parentStat = lstatSync(current, { throwIfNoEntry: false });
    if (parentStat === undefined) {
      if (change === 'deleted') {
        return { ok: true, file: { path: relPath, change, content_digest: null, size: null }, meta: { kind: 'absent' } };
      }
      return { ok: false, reason: `parent directory missing during capture: ${relPath}` };
    }
    if (parentStat.isSymbolicLink()) {
      return { ok: false, reason: `symlink parent refused: ${relPath}` };
    }
    if (!parentStat.isDirectory()) {
      if (change === 'deleted') {
        return { ok: true, file: { path: relPath, change, content_digest: null, size: null }, meta: { kind: 'absent' } };
      }
      return { ok: false, reason: `parent path is not a directory: ${relPath}` };
    }
  }

  const absPath = resolve(current, segments[segments.length - 1]!);
  if (!isWithinRoot(rootReal, absPath)) {
    return { ok: false, reason: `path escapes worktree root: ${relPath}` };
  }

  let leafStat;
  try {
    leafStat = lstatSync(absPath, { throwIfNoEntry: false });
  } catch (error) {
    return { ok: false, reason: `cannot stat ${relPath}: ${(error as Error).message}` };
  }

  if (change === 'deleted') {
    if (leafStat !== undefined) {
      // A deleted tracked file can be replaced by a real directory whose new files appear as separate entries.
      if (!leafStat.isSymbolicLink() && leafStat.isDirectory()) {
        return {
          ok: true,
          file: { path: relPath, change, content_digest: null, size: null },
          meta: { kind: 'directory', mtimeMs: leafStat.mtimeMs, size: leafStat.size, ino: leafStat.ino },
        };
      }
      return { ok: false, reason: `deleted path exists during capture: ${relPath}` };
    }
    return { ok: true, file: { path: relPath, change, content_digest: null, size: null }, meta: { kind: 'absent' } };
  }
  if (leafStat === undefined) {
    return { ok: false, reason: `path disappeared during capture: ${relPath}` };
  }

  if (leafStat.isSymbolicLink()) {
    let target: string;
    try {
      target = readlinkSync(absPath);
    } catch (error) {
      return { ok: false, reason: `cannot read symlink ${relPath}: ${(error as Error).message}` };
    }
    if (!isWithinRoot(rootReal, resolve(dirname(absPath), target))) {
      return { ok: false, reason: `symlink escapes worktree root: ${relPath}` };
    }
    let realTarget: string;
    try {
      realTarget = realpathSync(absPath);
    } catch {
      return { ok: false, reason: `symlink target cannot be verified inside worktree root: ${relPath}` };
    }
    if (!isWithinRoot(rootReal, realTarget)) {
      return { ok: false, reason: `symlink escapes worktree root: ${relPath}` };
    }
    return {
      ok: true,
      file: { path: relPath, change, content_digest: sha256Prefixed(target), size: Buffer.byteLength(target, 'utf-8') },
      meta: { kind: 'symlink', mtimeMs: leafStat.mtimeMs, size: leafStat.size, ino: leafStat.ino, target, realTarget },
    };
  }

  if (!leafStat.isFile()) {
    return { ok: false, reason: `unsupported non-regular entry: ${relPath}` };
  }

  let fd: number;
  try {
    // O_NOFOLLOW blocks a concurrent swap to a symlink between lstat and open.
    fd = openSync(absPath, OPEN_NOFOLLOW_FLAGS);
  } catch (error) {
    return { ok: false, reason: `cannot open ${relPath} safely: ${(error as Error).message}` };
  }
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      return { ok: false, reason: `entry changed to non-regular file during capture: ${relPath}` };
    }
    const bytes = readFileSync(fd);
    if (bytes.byteLength !== fdStat.size) {
      return { ok: false, reason: `file size changed during read: ${relPath}` };
    }
    return {
      ok: true,
      file: { path: relPath, change, content_digest: sha256Prefixed(bytes), size: bytes.byteLength },
      meta: { kind: 'file', mtimeMs: fdStat.mtimeMs, size: fdStat.size, ino: fdStat.ino },
    };
  } catch (error) {
    return { ok: false, reason: `cannot read ${relPath}: ${(error as Error).message}` };
  } finally {
    closeSync(fd);
  }
}

function sameReadResult(first: ReadEntryResult & { ok: true }, second: ReadEntryResult & { ok: true }): boolean {
  if (first.meta.kind !== second.meta.kind) return false;
  if (first.file.content_digest !== second.file.content_digest || first.file.size !== second.file.size) return false;
  if (first.meta.kind === 'absent' || second.meta.kind === 'absent') return true;
  if (first.meta.mtimeMs !== second.meta.mtimeMs || first.meta.size !== second.meta.size || first.meta.ino !== second.meta.ino) {
    return false;
  }
  if (first.meta.kind === 'symlink' && second.meta.kind === 'symlink') {
    return first.meta.target === second.meta.target && first.meta.realTarget === second.meta.realTarget;
  }
  return true;
}

function readGitHead(rootReal: string, env: NodeJS.ProcessEnv, options: CaptureWorktreeSnapshotOptions): string | null {
  const result = gitSpawnSync(['rev-parse', 'HEAD'], {
    cwd: rootReal,
    env,
    gitBin: options.gitBin,
    timeout: options.timeoutMs,
    encoding: 'utf-8',
  });
  if (result.error || result.status !== 0) return null;
  const sha = result.stdout.trim();
  return sha || null;
}

function readGitStatusZ(rootReal: string, env: NodeJS.ProcessEnv, options: CaptureWorktreeSnapshotOptions): Buffer | null {
  const result = gitSpawnSync(STATUS_ARGS, {
    cwd: rootReal,
    env,
    gitBin: options.gitBin,
    timeout: options.timeoutMs,
    encoding: 'buffer',
    maxBuffer: MAX_STATUS_BUFFER_BYTES,
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout;
}

/**
 * Captures changed worktree paths via `git status --porcelain=v1 -z` without
 * writing sidecar cache files. Re-checks HEAD, status, and every file's
 * metadata and digest after reading so torn multi-file states return inconsistent.
 */
export function captureConsistentWorktreeSnapshot(
  worktreeRoot: string,
  options: CaptureWorktreeSnapshotOptions = {},
): WorktreeSnapshotResult {
  let rootReal: string;
  try {
    rootReal = realpathSync(worktreeRoot);
  } catch (error) {
    return inconsistent(`cannot resolve worktree root: ${(error as Error).message}`);
  }

  const env = withoutRepositorySelectingGitEnv();
  const headBefore = readGitHead(rootReal, env, options);
  if (headBefore === null) return inconsistent('cannot resolve HEAD');
  const statusBefore = readGitStatusZ(rootReal, env, options);
  if (statusBefore === null) return inconsistent('git status failed');

  const parsed = parsePorcelainStatusZ(statusBefore);
  if (!parsed.ok) return inconsistent(parsed.reason);

  const firstReads: (ReadEntryResult & { ok: true })[] = [];
  for (const candidate of parsed.entries) {
    const read = readCandidateEntry(rootReal, candidate);
    if (!read.ok) return inconsistent(read.reason);
    firstReads.push(read);
  }

  options.onAfterRead?.();

  const headAfter = readGitHead(rootReal, env, options);
  if (headAfter !== headBefore) return inconsistent('HEAD changed during snapshot capture');
  const statusAfter = readGitStatusZ(rootReal, env, options);
  if (statusAfter === null || !statusAfter.equals(statusBefore)) {
    return inconsistent('git status changed during snapshot capture');
  }

  for (let index = 0; index < parsed.entries.length; index += 1) {
    const candidate = parsed.entries[index]!;
    const first = firstReads[index]!;
    const second = readCandidateEntry(rootReal, candidate);
    if (!second.ok) return inconsistent(second.reason);
    if (!sameReadResult(first, second)) {
      return inconsistent(`file changed during snapshot capture: ${candidate.path}`);
    }
  }

  const files = firstReads.map((entry) => entry.file);
  return {
    status: 'captured',
    base_sha: headBefore,
    aggregate_digest: computeAdvisorySnapshotDigest(files),
    files,
  };
}

/**
 * Reads live content digests for the requested worktree-relative paths without
 * leaving the resolved worktree root. Unreadable, missing, directory, or
 * escaping-symlink entries map to null so callers supersede stale advisories.
 */
export function readWorktreeAdvisoryDigests(
  worktreeRoot: string,
  paths: readonly string[],
): Readonly<Record<string, string | null>> | null {
  let rootReal: string;
  try {
    rootReal = realpathSync(worktreeRoot);
    if (!lstatSync(rootReal).isDirectory()) return null;
  } catch {
    return null;
  }

  const digests: Record<string, string | null> = Object.create(null) as Record<string, string | null>;
  for (const relPath of paths) {
    try {
      const read = readCandidateEntry(rootReal, { path: relPath, change: 'unstaged' });
      digests[relPath] = read.ok ? read.file.content_digest : null;
    } catch {
      digests[relPath] = null;
    }
  }
  return digests;
}
