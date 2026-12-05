import { spawnSync } from 'node:child_process';
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { dirname, isAbsolute, join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { decodeRuntimeCaptureSnapshot, RUNTIME_CAPTURE_MAX_BYTES, type RuntimeCaptureSnapshot } from '../../core/operator/runtime-capture';
import { createFileExclusiveDurably, publishFileByRename } from '../atomic-append';
import { windowsPowershellPath } from '../host-config/tools';

export const RUNTIME_CAPTURE_OWNERSHIP_UNSUPPORTED = 'runtime_capture_ownership_unsupported' as const;

export interface RuntimeCaptureOwnershipEnv {
  readonly platform?: NodeJS.Platform;
  readonly getuid?: (() => number) | null;
  readonly readWindowsAcl?: (directory: string) => WindowsAcl;
}

/** The current user's SID and the directory's security descriptor in SDDL. */
export interface WindowsAcl { readonly user: string; readonly sddl: string }

const WINDOWS_ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$sddl = (Get-Acl -LiteralPath $env:RH_RUNTIME_CAPTURE_ACL_PATH).Sddl',
  '[Console]::Out.Write((@{ user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; sddl = $sddl } | ConvertTo-Json -Compress))',
].join('\n');

function readWindowsAcl(directory: string): WindowsAcl {
  const powershell = windowsPowershellPath(process.env);
  if (!powershell) throw new Error('runtime_capture_output_directory');
  // The path goes in the environment, never in the command line.
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_ACL_SCRIPT], { env: { ...process.env, RH_RUNTIME_CAPTURE_ACL_PATH: directory }, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  if (result.status !== 0) throw new Error('runtime_capture_output_directory');
  const value = JSON.parse(result.stdout) as Partial<WindowsAcl>;
  if (typeof value.user !== 'string' || typeof value.sddl !== 'string') throw new Error('runtime_capture_output_directory');
  return { user: value.user, sddl: value.sddl };
}

const WINDOWS_TRUSTED_SIDS = new Set(['SY', 'BA', 'LA', 'S-1-5-18', 'S-1-5-32-544']);
const WINDOWS_CREATOR_SIDS = new Set(['CO', 'OW', 'S-1-3-0', 'S-1-3-4']);
const SDDL_RE = /^O:(S-1-[\d-]+|[A-Z]{2})(?:G:(?:S-1-[\d-]+|[A-Z]{2}))?D:([A-Z_]*)((?:\([^()]*\))*)/;

/**
 * Windows counterpart of the POSIX owner and mode check. The user, SYSTEM or
 * Administrators owns the directory, and each allow entry, also an inheritable
 * one, names only them or the creator. A new file in the directory inherits
 * only these entries when it is created, before any snapshot byte is written.
 */
function windowsAclIsPrivate({ user, sddl }: WindowsAcl): boolean {
  const match = SDDL_RE.exec(sddl);
  if (!match || match[2].includes('NO_ACCESS_CONTROL')) return false;
  const trusted = (sid: string) => sid === user || WINDOWS_TRUSTED_SIDS.has(sid);
  if (!trusted(match[1])) return false;
  for (const [, ace] of match[3].matchAll(/\(([^()]*)\)/g)) {
    const fields = ace.split(';'), type = fields[0], sid = fields[5] ?? '';
    if (type === 'D' || type === 'OD' || type === 'XD') continue;
    if (!['A', 'OA', 'XA', 'ZA'].includes(type) || !(trusted(sid) || WINDOWS_CREATOR_SIDS.has(sid))) return false;
  }
  return true;
}

export function runtimeCaptureUid(env: RuntimeCaptureOwnershipEnv = {}): number | null {
  const platform = env.platform ?? process.platform;
  if (platform === 'win32') return null;
  const getuid = 'getuid' in env ? env.getuid : (typeof process.getuid === 'function' ? () => process.getuid!() : null);
  if (typeof getuid !== 'function') throw new Error(RUNTIME_CAPTURE_OWNERSHIP_UNSUPPORTED);
  return getuid();
}

function sameFile(a: BigIntStats, b: BigIntStats, windows: boolean): boolean {
  return a.dev === b.dev && a.ino === b.ino && (windows || a.uid === b.uid);
}
/** Refuse shared or replaced storage. This writer never changes directory permissions. */
export class RuntimeCaptureWriter {
  private readonly windows: boolean;
  private readonly parent: string;
  private readonly target: string;
  private readonly directoryIdentity: BigIntStats;
  private fileIdentity: BigIntStats;
  private previous: RuntimeCaptureSnapshot;
  private failed = false;
  constructor(path: string, initial: RuntimeCaptureSnapshot, env: RuntimeCaptureOwnershipEnv = {}) {
    this.windows = (env.platform ?? process.platform) === 'win32';
    const uid = runtimeCaptureUid(env);
    if (!isAbsolute(path) || path.includes('\0')) throw new Error('runtime_capture_output_path');
    const directory = lstatSync(dirname(path), { bigint: true });
    if (!directory.isDirectory() || directory.isSymbolicLink() || (!this.windows && (directory.uid !== BigInt(uid!) || (directory.mode & 0o022n) !== 0n))) throw new Error('runtime_capture_output_directory');
    // Read once: a PowerShell start per heartbeat costs too much. Each later file inherits the same entries.
    if (this.windows && !windowsAclIsPrivate((env.readWindowsAcl ?? readWindowsAcl)(dirname(path)))) throw new Error('runtime_capture_output_directory');
    this.parent = realpathSync(dirname(path)); this.target = join(this.parent, basename(path));
    this.directoryIdentity = directory; this.previous = decodeRuntimeCaptureSnapshot(initial);
    if (this.windows) {
      if (lstatSync(this.target, { throwIfNoEntry: false })) throw new Error('runtime_capture_output_exists');
      createFileExclusiveDurably(this.target, Buffer.from(JSON.stringify(this.previous), 'utf8'));
      const created = lstatSync(this.target, { bigint: true });
      if (!created.isFile() || created.isSymbolicLink()) throw new Error('runtime_capture_file_replaced');
      this.fileIdentity = created;
      return;
    }
    const fd = openSync(this.target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try { this.fileIdentity = fstatSync(fd, { bigint: true }); writeFileSync(fd, JSON.stringify(this.previous)); }
    finally { closeSync(fd); }
  }
  write(value: RuntimeCaptureSnapshot): void {
    if (this.failed) throw new Error('runtime_capture_writer_unavailable');
    let temporary: string | null = null, temporaryIdentity: BigIntStats | null = null;
    try {
      const next = decodeRuntimeCaptureSnapshot(value);
      if (next.source_id !== this.previous.source_id || next.generation !== this.previous.generation || next.provider !== this.previous.provider || next.format !== this.previous.format || next.sequence <= this.previous.sequence) throw new Error('runtime_capture_writer_generation');
      this.verify();
      temporary = join(this.parent, `.runtime-capture-${randomUUID()}.tmp`);
      if (this.windows) {
        publishFileByRename(this.target, Buffer.from(JSON.stringify(next), 'utf8'), temporary);
        temporary = null;
        const published = lstatSync(this.target, { bigint: true });
        if (!published.isFile() || published.isSymbolicLink()) throw new Error('runtime_capture_file_replaced');
        this.fileIdentity = published;
      } else {
        const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        try { temporaryIdentity = fstatSync(fd, { bigint: true }); writeFileSync(fd, JSON.stringify(next)); }
        finally { closeSync(fd); }
        this.verify();
        renameSync(temporary, this.target); temporary = null;
        this.fileIdentity = temporaryIdentity;
      }
      this.previous = next;
    } catch {
      this.failed = true;
      if (temporary && temporaryIdentity) {
        try { if (sameFile(lstatSync(temporary, { bigint: true }), temporaryIdentity, this.windows)) unlinkSync(temporary); } catch { /* Preserve a replacement owned by someone else. */ }
      }
      throw new Error('runtime_capture_snapshot_unavailable');
    }
  }
  private verify(): void {
    const maximum = BigInt(RUNTIME_CAPTURE_MAX_BYTES);
    const directory = lstatSync(this.parent, { bigint: true });
    if (!sameFile(directory, this.directoryIdentity, this.windows) || !directory.isDirectory() || directory.isSymbolicLink() || (!this.windows && (directory.mode & 0o022n) !== 0n)) throw new Error('runtime_capture_directory_replaced');
    const before = lstatSync(this.target, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || !sameFile(before, this.fileIdentity, this.windows) || (!this.windows && (before.mode & 0o077n) !== 0n) || before.size > maximum) throw new Error('runtime_capture_file_replaced');
    // O_NONBLOCK also closes the lstat/open race if a FIFO replaces this inode on POSIX.
    const openFlags = this.windows ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const fd = openSync(this.target, openFlags);
    try {
      const identity = fstatSync(fd, { bigint: true });
      if (!sameFile(identity, this.fileIdentity, this.windows) || !identity.isFile() || (!this.windows && (identity.mode & 0o077n) !== 0n) || identity.size > maximum) throw new Error('runtime_capture_file_replaced');
      const bytes = Buffer.alloc(RUNTIME_CAPTURE_MAX_BYTES + 1);
      let length = 0, count: number;
      while (length < bytes.length && (count = readSync(fd, bytes, length, bytes.length - length, null)) > 0) length += count;
      if (length > RUNTIME_CAPTURE_MAX_BYTES) throw new Error('runtime_capture_file_limit');
      const current = decodeRuntimeCaptureSnapshot(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))));
      if (current.source_id !== this.previous.source_id || current.generation !== this.previous.generation || current.sequence !== this.previous.sequence || JSON.stringify(current) !== JSON.stringify(this.previous)) throw new Error('runtime_capture_owner_changed');
    } finally { closeSync(fd); }
  }
}
