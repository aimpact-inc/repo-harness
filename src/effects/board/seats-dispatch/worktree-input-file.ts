import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isRecord } from '../../../core/evidence/is-record';
import { gitSpawnSync, withoutRepositorySelectingGitEnv } from '../../git/runner';
import { isPathInside } from '../../path-containment';
import { readPrivateFile } from '../../terminal/notify-read';
import { BoardCollectError } from '../collect-gh';

export type WorktreeInputSubdirectory = 'review-input' | 'dispatch-input';

export interface WorktreeInputFileLocation {
  readonly worktreePath: string;
  readonly subdirectory: WorktreeInputSubdirectory;
  readonly filename: string;
}

export interface WorktreeInputFileOptions extends WorktreeInputFileLocation {
  readonly content: string;
  /** Integrity-bound ownership verifier run before overwriting an existing file. */
  readonly harnessMarker: (existingContent: string) => boolean;
}

function isSafeRelativeWorktreeInputPath(relativeTargetPath: string): boolean {
  if (relativeTargetPath === '' || relativeTargetPath.startsWith('/') || relativeTargetPath.includes('\0')) return false;
  const segments = relativeTargetPath.replace(/\\/gu, '/').split('/');
  return segments.every(seg => seg !== '' && seg !== '.' && seg !== '..');
}

function isSafeWorktreeInputFilename(filename: string): boolean {
  if (filename === '' || filename === '.' || filename === '..' || filename.startsWith('.')) return false;
  return !filename.includes('/') && !filename.includes('\\') && !filename.includes('\0');
}

function assertSafeWorktreeDirectory(
  realRoot: string,
  dirPath: string,
  label: string,
  subdirectory: WorktreeInputSubdirectory,
): string {
  const existing = lstatSync(dirPath, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new BoardCollectError(`unsafe ${subdirectory} path: ${label} must be a regular directory inside the worktree`);
    }
  } else {
    mkdirSync(dirPath, { recursive: true });
  }
  const realDir = realpathSync.native(dirPath);
  if (!isPathInside(realRoot, realDir)) {
    throw new BoardCollectError(`unsafe ${subdirectory} path: ${label} resolves outside the worktree`);
  }
  return realDir;
}

function isGitPathIgnored(worktreePath: string, env: NodeJS.ProcessEnv, relativeTargetPath: string): boolean {
  const check = gitSpawnSync(['-C', worktreePath, 'check-ignore', '-v', '-z', '--stdin'], {
    env,
    encoding: 'utf8',
    input: `${relativeTargetPath}\0`,
  });
  if (check.error !== undefined) {
    throw new BoardCollectError(`git check-ignore failed in ${worktreePath}: ${check.error.message}`);
  }
  if (check.status === 1) return false;
  if (check.status !== 0) {
    throw new BoardCollectError(`git check-ignore exited ${String(check.status)} in ${worktreePath}: ${(check.stderr ?? '').trim()}`);
  }
  // `-v -z --stdin` emits `<source>\0<linenum>\0<pattern>\0<pathname>\0`; negated patterns (`!...`) leave the path visible.
  const parts = check.stdout.split('\0');
  const pattern = parts.length >= 4 ? parts[2]! : '';
  return pattern !== '' && !pattern.startsWith('!');
}

function writeAllSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    offset += writeSync(fd, data, offset, data.length - offset);
  }
}

/**
 * Ensure `<worktree>/<relativeTargetPath>` is untracked and ignored by git without assuming `<worktree>/.git` is a directory,
 * without mutating shared `info/exclude` when already ignored, and failing closed if still unignored afterward.
 */
export function ensureWorktreeInputExclude(
  worktreePath: string,
  subdirectory: WorktreeInputSubdirectory,
  relativeTargetPath: string,
): { readonly excludeModified: boolean; readonly excludePath: string | null } {
  if (!isSafeRelativeWorktreeInputPath(relativeTargetPath)) {
    throw new BoardCollectError(`invalid relative ${subdirectory} path: ${relativeTargetPath}`);
  }
  const ignoreDir = `.repo-harness/${subdirectory}`;
  const ignoreEntry = `${ignoreDir}/`;
  const env = withoutRepositorySelectingGitEnv();
  const lsFiles = gitSpawnSync(['-C', worktreePath, 'ls-files', '--error-unmatch', '--', relativeTargetPath], { env, encoding: 'utf8' });
  if (lsFiles.error !== undefined) {
    throw new BoardCollectError(`git ls-files failed in ${worktreePath}: ${lsFiles.error.message}`);
  }
  if (lsFiles.status === 0) {
    throw new BoardCollectError(`refusing tracked ${subdirectory} path in ${worktreePath}: ${relativeTargetPath}`);
  }
  if (lsFiles.status !== 1) {
    throw new BoardCollectError(`git ls-files exited ${String(lsFiles.status)} in ${worktreePath}: ${(lsFiles.stderr ?? '').trim()}`);
  }
  if (isGitPathIgnored(worktreePath, env, relativeTargetPath)) {
    return { excludeModified: false, excludePath: null };
  }
  const revParse = gitSpawnSync(['-C', worktreePath, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], { env, encoding: 'utf8' });
  if (revParse.error !== undefined || revParse.status !== 0 || revParse.stdout.trim() === '') {
    throw new BoardCollectError(`git rev-parse --git-path info/exclude failed in ${worktreePath}: ${(revParse.stderr ?? revParse.error?.message ?? '').trim()}`);
  }
  const excludePath = revParse.stdout.trim();
  const stat = lstatSync(excludePath, { throwIfNoEntry: false });
  if (stat !== undefined && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new BoardCollectError(`refusing non-regular git exclude file at ${excludePath}`);
  }
  mkdirSync(dirname(excludePath), { recursive: true });
  const existingBuf = existsSync(excludePath) ? readFileSync(excludePath) : Buffer.alloc(0);
  const alreadyListed = existingBuf.toString('latin1').split(/\r?\n/u).some(line => line.trim() === ignoreEntry || line.trim() === ignoreDir);
  let excludeModified = false;
  if (!alreadyListed) {
    const prefix = existingBuf.length === 0 || existingBuf[existingBuf.length - 1] === 0x0a ? '' : '\n';
    const nofollow = constants.O_NOFOLLOW ?? 0;
    const appendFd = openSync(excludePath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | nofollow, 0o666);
    try {
      if (!fstatSync(appendFd).isFile()) {
        throw new BoardCollectError(`refusing non-regular git exclude file at ${excludePath}`);
      }
      writeAllSync(appendFd, Buffer.from(`${prefix}${ignoreEntry}\n`, 'utf8'));
    } finally {
      closeSync(appendFd);
    }
    excludeModified = true;
  }
  if (!isGitPathIgnored(worktreePath, env, relativeTargetPath)) {
    throw new BoardCollectError(`refusing visible ${subdirectory} destination in ${worktreePath}: ${relativeTargetPath} remains unignored by Git`);
  }
  return { excludeModified, excludePath };
}

/** Refuse a linked or non-directory ancestor before any read or write. Creates nothing. */
function locateWorktreeInputFile({ worktreePath, subdirectory, filename }: WorktreeInputFileLocation) {
  if (!isSafeWorktreeInputFilename(filename)) {
    throw new BoardCollectError(`invalid ${subdirectory} filename: ${filename}`);
  }
  const worktreeStat = lstatSync(worktreePath, { throwIfNoEntry: false });
  if (worktreeStat === undefined || !worktreeStat.isDirectory()) {
    throw new BoardCollectError(`worktree directory does not exist for ${subdirectory}: ${worktreePath}`);
  }
  const realRoot = realpathSync.native(worktreePath);
  const subdirLabel = `.repo-harness/${subdirectory}`;
  const relativePath = `${subdirLabel}/${filename}`;
  const dotHarnessDir = join(realRoot, '.repo-harness');
  const inputDir = join(dotHarnessDir, subdirectory);
  for (const [candidate, label] of [[dotHarnessDir, '.repo-harness'], [inputDir, subdirLabel]] as const) {
    const existingStat = lstatSync(candidate, { throwIfNoEntry: false });
    if (existingStat !== undefined && (existingStat.isSymbolicLink() || !existingStat.isDirectory())) {
      throw new BoardCollectError(`unsafe ${subdirectory} path: ${label} must be a regular directory inside the worktree`);
    }
  }
  return { realRoot, subdirLabel, relativePath, dotHarnessDir, inputDir };
}

/** Read one private input back. Never creates, repairs or replaces it: a missing or altered file must stay a refusal. */
export function readWorktreeInputFile(location: WorktreeInputFileLocation, maxBytes: number): string {
  const { inputDir, relativePath } = locateWorktreeInputFile(location);
  const filePath = join(inputDir, location.filename);
  const stat = lstatSync(filePath, { throwIfNoEntry: false });
  // Windows reports no POSIX permission bits.
  if (stat === undefined || !stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes
    || (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600)) {
    throw new BoardCollectError(`missing or unsafe ${location.subdirectory} file: ${relativePath} must be a private regular file of the expected size`);
  }
  const content = readPrivateFile(filePath, maxBytes);
  if (content === null) throw new BoardCollectError(`missing ${location.subdirectory} file: ${relativePath}`);
  return content;
}

/**
 * Write `<worktree>/.repo-harness/<subdirectory>/<filename>`, verifying worktree symlink containment,
 * `.git/info/exclude` cleanliness, and harness-marker ownership before overwriting an existing file.
 */
export function ensureWorktreeInputFile(options: WorktreeInputFileOptions): string {
  const { subdirectory, filename, content, harnessMarker } = options;
  const { realRoot, subdirLabel, relativePath, dotHarnessDir, inputDir } = locateWorktreeInputFile(options);
  ensureWorktreeInputExclude(realRoot, subdirectory, relativePath);
  assertSafeWorktreeDirectory(realRoot, dotHarnessDir, '.repo-harness', subdirectory);
  const realInputDir = assertSafeWorktreeDirectory(realRoot, inputDir, subdirLabel, subdirectory);
  const filePath = join(realInputDir, filename);
  const nofollow = constants.O_NOFOLLOW ?? 0;
  const stem = filename.replace(/\.md$/u, '');
  const tmpPath = join(realInputDir, `.${stem}.${process.pid}.${randomUUID()}.tmp`);
  let tmpExists = false;
  const tmpFd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | nofollow, 0o600);
  tmpExists = true;
  try {
    try {
      if (!fstatSync(tmpFd).isFile()) {
        throw new BoardCollectError(`unsafe ${subdirectory} file: ${tmpPath} must be a regular file`);
      }
      writeAllSync(tmpFd, Buffer.from(content, 'utf8'));
    } finally {
      closeSync(tmpFd);
    }
    try {
      linkSync(tmpPath, filePath);
      return filePath;
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined;
      if (code !== 'EEXIST') throw error;
    }
    const fileStat = lstatSync(filePath, { throwIfNoEntry: false });
    if (fileStat === undefined || fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new BoardCollectError(`unsafe ${subdirectory} file: ${filePath} must not be a symlink or directory`);
    }
    if (!isPathInside(realInputDir, realpathSync.native(filePath))) {
      throw new BoardCollectError(`unsafe ${subdirectory} path: ${filePath} resolves outside the worktree`);
    }
    const readFd = openSync(filePath, constants.O_RDONLY | nofollow);
    let existing: string;
    try {
      if (!fstatSync(readFd).isFile()) {
        throw new BoardCollectError(`unsafe ${subdirectory} file: ${filePath} must be a regular file`);
      }
      existing = readFileSync(readFd, 'utf8');
    } finally {
      closeSync(readFd);
    }
    if (!harnessMarker(existing)) {
      throw new BoardCollectError(`refusing to overwrite non-harness or locally modified ${subdirectory} file: ${relativePath}`);
    }
    renameSync(tmpPath, filePath);
    tmpExists = false;
    return filePath;
  } finally {
    if (tmpExists) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }
}
