import { randomBytes } from 'crypto';
import { closeSync, existsSync, fsyncSync, linkSync, openSync, renameSync, rmSync, statSync, writeSync } from 'fs';
import { resolve } from 'path';
import { dlopen } from 'bun:ffi';
import { sha256Hex } from '../../../core/evidence/sha256';
import { isPathInside } from '../../../effects/path-containment';
import {
  GeneralRepoAccessError,
  leafName,
  readStableResolvedFile,
  resolveRepoWritePath,
  type IgnorePolicy,
  type RepoRecord,
  type ResolvedRepoPath,
  type ResolvedRepoWritePath,
} from './authority';
import { injectMutationFault } from './mutation-locks';

export function fsyncDirectoryBestEffort(path: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    fsyncSync(fd);
  } catch (_error) {
    // Some filesystems/platforms do not allow directory fsync; the same-directory rename remains atomic.
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch (_error) {
        // Ignore close failures on best-effort directory fsync.
      }
    }
  }
}

export function atomicWriteFile(target: ResolvedRepoWritePath, raw: Buffer, mode: number, opts: { noOverwrite?: boolean; beforeCommit?: () => void } = {}): void {
  const tempPath = resolve(target.parentCanonicalPath, `.${leafName(target.relativePath)}.repo-harness-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.tmp`);
  if (!isPathInside(target.parentCanonicalPath, tempPath)) {
    throw new GeneralRepoAccessError('PATH_OUTSIDE_REPO', 'temporary write path escapes parent directory', { path: target.relativePath });
  }
  const fd = openSync(tempPath, 'wx', mode);
  let committed = false;
  try {
    try {
      writeSync(fd, raw, 0, raw.length, 0);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    opts.beforeCommit?.();
    injectMutationFault('atomic_write_before_rename');
    if (opts.noOverwrite) {
      try {
        linkSync(tempPath, target.canonicalPath);
      } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : '';
        if (code === 'EEXIST') {
          throw new GeneralRepoAccessError('TARGET_EXISTS', 'target already exists at commit time', { path: target.relativePath }, true);
        }
        throw error;
      }
    } else {
      renameSync(tempPath, target.canonicalPath);
    }
    committed = true;
    fsyncDirectoryBestEffort(target.parentCanonicalPath);
  } finally {
    if (!committed || opts.noOverwrite) rmSync(tempPath, { force: true });
  }
}

export function readMutationFile(resolved: ResolvedRepoPath, ignore: IgnorePolicy): { raw: Buffer; sha256: string; mode: number } {
  const raw = readStableResolvedFile(resolved, ignore);
  return {
    raw,
    sha256: sha256Hex(raw),
    mode: statSync(resolved.canonicalPath).mode & 0o777,
  };
}

function revisionConflict(path: string, expectedHash: string, actualHash?: string | null): GeneralRepoAccessError {
  return new GeneralRepoAccessError('REVISION_CONFLICT', 'file changed before mutation commit', {
    path,
    expected_sha256: expectedHash,
    actual_sha256: actualHash ?? null,
  }, true);
}

export function assertExpectedHash(path: string, expectedHash: string, actualHash: string): void {
  if (expectedHash !== actualHash) {
    throw revisionConflict(path, expectedHash, actualHash);
  }
}

export function readExpectedExistingWriteTarget(repo: RepoRecord, ignore: IgnorePolicy, path: unknown, expectedHash: string): { target: ResolvedRepoWritePath; raw: Buffer; beforeHash: string; mode: number } {
  const target = resolveRepoWritePath(repo, path, ignore);
  if (!target.existing) {
    throw revisionConflict(target.relativePath, expectedHash, null);
  }
  const current = readMutationFile(target.existing, ignore);
  assertExpectedHash(target.relativePath, expectedHash, current.sha256);
  return { target, raw: current.raw, beforeHash: current.sha256, mode: current.mode };
}

export function assertWriteTargetAbsent(target: ResolvedRepoWritePath): void {
  if (target.existing || existsSync(target.absolutePath) || existsSync(target.canonicalPath)) {
    throw new GeneralRepoAccessError('TARGET_EXISTS', 'target already exists', { path: target.relativePath }, true);
  }
}

type DarwinRenameLibrary = {
  symbols: {
    renamex_np: (oldPath: Buffer, newPath: Buffer, flags: number) => number;
  };
};

type LinuxSyscallLibrary = {
  symbols: {
    syscall: (syscallNumber: number, oldDirFd: number, oldPath: Buffer, newDirFd: number, newPath: Buffer, flags: number) => bigint;
  };
};

type WindowsMoveFileLibrary = {
  symbols: {
    MoveFileExW: (oldPath: Buffer, newPath: Buffer, flags: number) => boolean;
  };
};

let darwinRenameLibrary: DarwinRenameLibrary | null = null;
let linuxSyscallLibrary: LinuxSyscallLibrary | null = null;
let windowsMoveFileLibrary: WindowsMoveFileLibrary | null = null;

function cPath(value: string): Buffer {
  if (value.includes('\0')) {
    throw new GeneralRepoAccessError('INVALID_RELATIVE_PATH', 'path contains a nul byte');
  }
  return Buffer.from(`${value}\0`);
}

function windowsPath(value: string): Buffer {
  if (value.includes('\0')) {
    throw new GeneralRepoAccessError('INVALID_RELATIVE_PATH', 'path contains a nul byte');
  }
  return Buffer.from(`${value}\0`, 'utf16le');
}

function darwinRenameNoReplace(sourcePath: string, targetPath: string): number {
  const lib = darwinRenameLibrary ??= dlopen('/usr/lib/libSystem.B.dylib', {
    renamex_np: { args: ['cstring', 'cstring', 'u32'], returns: 'i32' },
  }) as unknown as DarwinRenameLibrary;
  return lib.symbols.renamex_np(cPath(sourcePath), cPath(targetPath), 0x00000004);
}

function linuxRenameNoReplace(sourcePath: string, targetPath: string): number {
  const syscallNumber = process.arch === 'x64' ? 316 : process.arch === 'arm64' ? 276 : null;
  if (syscallNumber === null) return -1;
  const lib = linuxSyscallLibrary ??= dlopen('libc.so.6', {
    syscall: { args: ['i64', 'i32', 'cstring', 'i32', 'cstring', 'u32'], returns: 'i64' },
  }) as unknown as LinuxSyscallLibrary;
  const result = lib.symbols.syscall(syscallNumber, -100, cPath(sourcePath), -100, cPath(targetPath), 1);
  return result === 0n ? 0 : -1;
}

function windowsRenameNoReplace(sourcePath: string, targetPath: string): number {
  const lib = windowsMoveFileLibrary ??= dlopen('kernel32.dll', {
    MoveFileExW: { args: ['ptr', 'ptr', 'u32'], returns: 'bool' },
  }) as unknown as WindowsMoveFileLibrary;
  return lib.symbols.MoveFileExW(windowsPath(sourcePath), windowsPath(targetPath), 0x00000008) ? 0 : -1;
}

export function renameNoReplaceNative(sourcePath: string, targetPath: string): number {
  if (process.platform === 'darwin') return darwinRenameNoReplace(sourcePath, targetPath);
  if (process.platform === 'linux') return linuxRenameNoReplace(sourcePath, targetPath);
  if (process.platform === 'win32') return windowsRenameNoReplace(sourcePath, targetPath);
  return -1;
}
