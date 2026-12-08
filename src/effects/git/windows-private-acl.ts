// Native Windows private-file ACL primitives (kernel32.dll + advapi32.dll via bun:ffi).
// Replaces per-call powershell.exe spawns while preserving the strict current-user-only protected DACL contract.
// Both public operations run inside a short-lived supervised Bun child process launched with an explicit
// allowlisted environment, --no-env-file, --config=<devNull>, a fixed non-checkout cwd, and a per-call
// stdin/stdout nonce. readPrivateWindowsAclAsync runs asynchronously off the operator event loop;
// stagePrivateWindowsFile runs a clean supervisor child via spawnSync (outer watchdog timeout: deadline + 5 s,
// 15 s by default); on inner deadline expiry (10 s by default), the supervisor kills the ACL child and exits
// without waiting for stalled Windows kernel I/O in the ACL child to unwind.

import { dlopen, ptr, toArrayBuffer, type Pointer } from 'bun:ffi';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { devNull, tmpdir } from 'node:os';
import { resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WINDOWS_ACL_DEADLINE_MS = 10_000;
const WINDOWS_ACL_MAX_OUTPUT_BYTES = 64 * 1024;
const POST_KILL_REAP_MS = 200;
const SUPERVISOR_SAFETY_MARGIN_MS = 5_000;
const HELPER_SCRIPT_PATH = resolve(fileURLToPath(new URL(import.meta.url)));

// Explicit minimal named-key allowlist for the ACL child process (matched case-insensitively for Windows).
// No regex wildcards, no BUN_*, no NODE_*, no credentials, and no user-profile/config directories:
// - systemroot: Windows OS directory required by the Win32 loader for kernel32.dll and advapi32.dll.
// - windir: Legacy alias for SystemRoot read by Windows runtime libraries.
// - systemdrive: System drive root used during Windows system path and DLL resolution.
// - path: System DLL and executable search path.
// - temp / tmp: Windows temporary directory variables used by runtime internals.
// - tmpdir: POSIX temporary directory variable used when cross-platform tests run the supervised child.
const ALLOWED_CHILD_ENV_KEYS = new Set<string>([
  'systemroot',
  'windir',
  'systemdrive',
  'path',
  'temp',
  'tmp',
  'tmpdir',
]);

const FILE_READ_DATA = 0x0000_0001;
const FILE_WRITE_DATA = 0x0000_0002;
const FILE_READ_ATTRIBUTES = 0x0000_0080;
const READ_CONTROL = 0x0002_0000;
const FILE_ALL_ACCESS = 0x001f_01ff;
const FILE_SHARE_ALL = 0x0000_0007;
const CREATE_NEW = 1;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_DIRECTORY = 0x0000_0010;
const FILE_ATTRIBUTE_NORMAL = 0x0000_0080;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x0000_0400;
const FILE_FLAG_OPEN_REPARSE_POINT = 0x0020_0000;
const FILE_ATTRIBUTE_TAG_INFO = 9;
const TOKEN_QUERY = 0x0008;
const TOKEN_USER = 1;
const SE_FILE_OBJECT = 1;
const OWNER_AND_DACL_SECURITY_INFORMATION = 0x0000_0005;
const SE_DACL_PRESENT = 0x0004;
const SE_DACL_PROTECTED = 0x1000;
const SDDL_REVISION_1 = 1;
const ACCESS_ALLOWED_ACE_TYPE = 0;
const MAX_STANDARD_ACE_TYPE = 3;
const INHERIT_ONLY_ACE = 0x08;
const INHERITED_ACE = 0x10;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;

// Non-redirecting regular-file reparse tags permitted before DACL verification.
// Source: Microsoft [MS-FSCC] Section 2.1.2.1 ("Reparse Tags") and Windows SDK winnt.h.
// Directories are always refused via FILE_ATTRIBUTE_DIRECTORY before consulting this allowlist.
// Name-surrogate / path-redirecting tags (e.g., IO_REPARSE_TAG_SYMLINK 0xA000000C,
// IO_REPARSE_TAG_MOUNT_POINT 0xA0000003, IO_REPARSE_TAG_APPEXECLINK 0x8000001B,
// IO_REPARSE_TAG_DFS 0x8000000A) and any unknown tags remain refused.
const ALLOWED_NON_REDIRECTING_FILE_REPARSE_TAGS = new Set<number>([
  0x8000_0013, // IO_REPARSE_TAG_DEDUP (NTFS Data Deduplication regular file)
  0x8000_0017, // IO_REPARSE_TAG_WOF (Windows Overlay Filter compressed regular file)
  0x9000_001a, // IO_REPARSE_TAG_CLOUD (Cloud Files / OneDrive placeholder)
  0x9000_101a, // IO_REPARSE_TAG_CLOUD_1
  0x9000_201a, // IO_REPARSE_TAG_CLOUD_2
  0x9000_301a, // IO_REPARSE_TAG_CLOUD_3
  0x9000_401a, // IO_REPARSE_TAG_CLOUD_4
  0x9000_501a, // IO_REPARSE_TAG_CLOUD_5
  0x9000_601a, // IO_REPARSE_TAG_CLOUD_6
  0x9000_701a, // IO_REPARSE_TAG_CLOUD_7
  0x9000_801a, // IO_REPARSE_TAG_CLOUD_8
  0x9000_901a, // IO_REPARSE_TAG_CLOUD_9
  0x9000_a01a, // IO_REPARSE_TAG_CLOUD_A
  0x9000_b01a, // IO_REPARSE_TAG_CLOUD_B
  0x9000_c01a, // IO_REPARSE_TAG_CLOUD_C
  0x9000_d01a, // IO_REPARSE_TAG_CLOUD_D
  0x9000_e01a, // IO_REPARSE_TAG_CLOUD_E
  0x9000_f01a, // IO_REPARSE_TAG_CLOUD_F
]);

export interface WindowsAclRule {
  readonly sid: string;
  readonly allowed: boolean;
  readonly inherited: boolean;
  readonly readsData: boolean;
}

export interface WindowsAclSnapshot {
  readonly current: string;
  readonly owner: string;
  readonly rules: readonly WindowsAclRule[];
}

/** Thrown when a Windows file's security descriptor or file type violates the private-file contract. */
export class WindowsPrivateAclInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WindowsPrivateAclInvalidError';
  }
}

/** Thrown when a supervised Windows ACL operation exceeds its deadline. */
export class WindowsPrivateAclTimeoutError extends Error {
  constructor(message = 'Windows private ACL operation timed out.') {
    super(message);
    this.name = 'WindowsPrivateAclTimeoutError';
  }
}

export interface WindowsAclSubprocessOptions {
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
}

/** Test-only overrides for exercising child supervision without opening argv injection in production callers. */
export interface WindowsAclChildTestOverrides {
  readonly helperArgv?: readonly string[];
  readonly allowNonWindows?: boolean;
  readonly spawnChild?: typeof spawn;
}

const ptrToI32 = { args: ['ptr'], returns: 'i32' } as const;

function loadApi() {
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) {
    throw new Error('Windows private ACL API unavailable');
  }
  const kernel = dlopen('kernel32.dll', {
    CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'ptr' },
    GetFileInformationByHandleEx: { args: ['ptr', 'i32', 'ptr', 'u32'], returns: 'i32' },
    GetLastError: { args: [], returns: 'u32' },
    GetCurrentProcess: { args: [], returns: 'ptr' },
    CloseHandle: ptrToI32,
    LocalFree: { args: ['ptr'], returns: 'ptr' },
  }).symbols;
  const security = dlopen('advapi32.dll', {
    OpenProcessToken: { args: ['ptr', 'u32', 'ptr'], returns: 'i32' },
    GetTokenInformation: { args: ['ptr', 'i32', 'ptr', 'u32', 'ptr'], returns: 'i32' },
    GetSecurityInfo: { args: ['ptr', 'i32', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'u32' },
    GetSecurityDescriptorControl: { args: ['ptr', 'ptr', 'ptr'], returns: 'i32' },
    IsValidAcl: ptrToI32,
    IsValidSid: ptrToI32,
    EqualSid: { args: ['ptr', 'ptr'], returns: 'i32' },
    GetAce: { args: ['ptr', 'u32', 'ptr'], returns: 'i32' },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ['ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
  }).symbols;
  return { ...kernel, ...security };
}

type WindowsPrivateAclApi = ReturnType<typeof loadApi>;
let loaded: WindowsPrivateAclApi | undefined;
const api = () => loaded ??= loadApi();
const wide = (value: string) => Buffer.from(`${value}\0`, 'utf16le');
const outputPointer = (output: BigUint64Array) => Number(output[0]) as Pointer;
const validHandle = (handle: number): handle is Pointer => Boolean(handle) && handle > 0 && Number.isSafeInteger(handle);

/** Format a binary Win32 SID (`S-<revision>-<authority>-<subAuthorities...>`). */
export function formatWindowsSidBytes(bytes: Uint8Array): string {
  if (bytes.length < 8) throw new WindowsPrivateAclInvalidError('Windows SID is truncated.');
  const revision = bytes[0]!;
  const subAuthorityCount = bytes[1]!;
  const expectedLength = 8 + subAuthorityCount * 4;
  if (revision !== 1 || subAuthorityCount > 15 || bytes.length < expectedLength) {
    throw new WindowsPrivateAclInvalidError('Windows SID is malformed.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, expectedLength);
  const authority = view.getUint16(2, false) * 0x1_0000_0000 + view.getUint32(4, false);
  const formattedAuthority = authority >= 0x1_0000_0000
    ? `0x${authority.toString(16).padStart(12, '0')}`
    : String(authority);
  const parts: string[] = [String(revision), formattedAuthority];
  for (let offset = 8; offset < expectedLength; offset += 4) {
    parts.push(String(view.getUint32(offset, true)));
  }
  return `S-${parts.join('-')}`;
}

let cachedUser: { readonly bytes: Buffer; readonly sid: string } | undefined;

function currentUser(): { readonly bytes: Buffer; readonly sid: string } {
  if (cachedUser) return cachedUser;
  const windows = api();
  const token = new BigUint64Array(1);
  const length = new Uint32Array(1);
  const data = Buffer.alloc(256);
  if (!windows.OpenProcessToken(windows.GetCurrentProcess(), TOKEN_QUERY, ptr(token))) {
    throw new Error(`Windows OpenProcessToken failed (${windows.GetLastError()})`);
  }
  const tokenHandle = outputPointer(token);
  try {
    if (!windows.GetTokenInformation(tokenHandle, TOKEN_USER, ptr(data), data.length, ptr(length))) {
      throw new Error(`Windows GetTokenInformation failed (${windows.GetLastError()})`);
    }
    const baseAddress = BigInt(ptr(data));
    const sidAddress = data.readBigUInt64LE(0);
    const offset = Number(sidAddress - baseAddress);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + 8 > length[0]!) {
      throw new Error('Windows TokenUser SID pointer is out of bounds');
    }
    const subAuthorityCount = data[offset + 1]!;
    const end = offset + 8 + subAuthorityCount * 4;
    if (subAuthorityCount > 15 || end > length[0]!) {
      throw new Error('Windows TokenUser SID length is out of bounds');
    }
    const bytes = Buffer.from(data.subarray(offset, end));
    if (!windows.IsValidSid(ptr(bytes))) throw new Error('Windows TokenUser SID is invalid');
    cachedUser = { bytes, sid: formatWindowsSidBytes(bytes) };
    return cachedUser;
  } finally {
    windows.CloseHandle(tokenHandle);
  }
}

const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;
const WINDOWS_EXTENDED_PREFIX = /^\\\\\?\\/;
const WINDOWS_EXTENDED_ABSOLUTE = /^\\\\\?\\(?:[A-Za-z]:\\|UNC\\[^\\/]+\\[^\\/]+)/i;
const WINDOWS_UNC_ABSOLUTE = /^(?:\\\\|\/\/)(?!\.{1,2}(?:[\\/]|$))[^\\/?][^\\/]*[\\/][^\\/]+/;

function hasDotSegment(path: string): boolean {
  return path.split(/[\\/]/).some(segment => segment === '.' || segment === '..');
}

function isAbsoluteWindowsPath(path: string): boolean {
  if (WINDOWS_EXTENDED_PREFIX.test(path)) {
    return WINDOWS_EXTENDED_ABSOLUTE.test(path) && !hasDotSegment(path.slice(4));
  }
  return WINDOWS_DRIVE_ABSOLUTE.test(path) || WINDOWS_UNC_ABSOLUTE.test(path);
}

function assertAbsoluteAclPath(path: string, allowNonWindows = false): void {
  if (!path || path.includes('\0')) {
    throw new WindowsPrivateAclInvalidError('Windows path is invalid.');
  }
  const absolute = process.platform === 'win32'
    ? isAbsoluteWindowsPath(path)
    : (isAbsoluteWindowsPath(path) || (allowNonWindows && path.startsWith('/')));
  if (!absolute) {
    throw new WindowsPrivateAclInvalidError('Windows private ACL path must be an absolute path.');
  }
}

function namespacedPath(path: string): Buffer {
  assertAbsoluteAclPath(path, process.platform !== 'win32');
  return wide(win32.toNamespacedPath(win32.resolve(path)));
}

function readSidFromPointer(windows: WindowsPrivateAclApi, sidPtr: Pointer, maxBytes?: number): string {
  if (!sidPtr || !Number.isSafeInteger(sidPtr)) {
    throw new WindowsPrivateAclInvalidError('Windows security descriptor SID is invalid.');
  }
  if (maxBytes !== undefined && maxBytes < 8) {
    throw new WindowsPrivateAclInvalidError('Windows ACE SID is truncated.');
  }
  if (!windows.IsValidSid(sidPtr)) {
    throw new WindowsPrivateAclInvalidError('Windows security descriptor SID is invalid.');
  }
  const head = new Uint8Array(toArrayBuffer(sidPtr, 0, 2));
  const subAuthorityCount = head[1]!;
  const length = 8 + subAuthorityCount * 4;
  if (subAuthorityCount > 15 || (maxBytes !== undefined && length > maxBytes)) {
    throw new WindowsPrivateAclInvalidError('Windows security descriptor SID length is invalid.');
  }
  return formatWindowsSidBytes(new Uint8Array(toArrayBuffer(sidPtr, 0, length)));
}

/**
 * Create a new empty regular file with a protected current-user-only FullControl DACL,
 * then verify the actual descriptor on the open handle before releasing it.
 */
function stagePrivateWindowsFileInProcess(path: string): void {
  const windows = api();
  const user = currentUser();
  let filePath: Buffer;
  try { filePath = namespacedPath(path); }
  catch { throw new Error('Could not create a private Windows notify file.'); }
  const sddl = wide(`O:${user.sid}D:P(A;;FA;;;${user.sid})`);
  const sdOut = new BigUint64Array(1);
  if (!windows.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(sddl), SDDL_REVISION_1, ptr(sdOut), null)) {
    throw new Error('Could not create a private Windows notify file.');
  }
  try {
    const attributes = Buffer.alloc(24);
    attributes.writeUInt32LE(attributes.length, 0);
    attributes.writeBigUInt64LE(sdOut[0]!, 8);
    const handle = Number(windows.CreateFileW(
      ptr(filePath),
      FILE_WRITE_DATA | READ_CONTROL,
      0,
      ptr(attributes),
      CREATE_NEW,
      FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
      null,
    ));
    if (!validHandle(handle)) throw new Error('Could not create a private Windows notify file.');
    try {
      const ownerOut = new BigUint64Array(1);
      const daclOut = new BigUint64Array(1);
      const actualSdOut = new BigUint64Array(1);
      if (windows.GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_AND_DACL_SECURITY_INFORMATION,
        ptr(ownerOut), null, ptr(daclOut), null, ptr(actualSdOut)) !== 0) {
        throw new Error('Could not create a private Windows notify file.');
      }
      const actualSd = outputPointer(actualSdOut);
      try {
        const control = new Uint16Array(1);
        const revision = new Uint32Array(1);
        const ownerPtr = outputPointer(ownerOut);
        const daclPtr = outputPointer(daclOut);
        if (!actualSd || !windows.GetSecurityDescriptorControl(actualSd, ptr(control), ptr(revision))
          || (control[0]! & SE_DACL_PRESENT) === 0 || (control[0]! & SE_DACL_PROTECTED) === 0
          || !ownerPtr || !windows.IsValidSid(ownerPtr) || !windows.EqualSid(ownerPtr, ptr(user.bytes))
          || !daclPtr || !windows.IsValidAcl(daclPtr)) {
          throw new Error('Could not create a private Windows notify file.');
        }
        const aceCount = new DataView(toArrayBuffer(daclPtr, 0, 8)).getUint16(4, true);
        if (aceCount !== 1) throw new Error('Could not create a private Windows notify file.');
        const aceOut = new BigUint64Array(1);
        if (!windows.GetAce(daclPtr, 0, ptr(aceOut))) throw new Error('Could not create a private Windows notify file.');
        const acePtr = outputPointer(aceOut);
        if (!acePtr || !Number.isSafeInteger(acePtr)) throw new Error('Could not create a private Windows notify file.');
        const header = new DataView(toArrayBuffer(acePtr, 0, 8));
        const aceType = header.getUint8(0);
        const aceFlags = header.getUint8(1);
        const aceSize = header.getUint16(2, true);
        const accessMask = header.getUint32(4, true);
        const aceSid = (acePtr + 8) as Pointer;
        if (aceType !== ACCESS_ALLOWED_ACE_TYPE || aceFlags !== 0 || aceSize < 8 + user.bytes.length
          || accessMask !== FILE_ALL_ACCESS || !windows.IsValidSid(aceSid)
          || !windows.EqualSid(aceSid, ptr(user.bytes))) {
          throw new Error('Could not create a private Windows notify file.');
        }
      } finally {
        if (actualSd) windows.LocalFree(actualSd);
      }
    } finally {
      windows.CloseHandle(handle);
    }
  } finally {
    const sd = outputPointer(sdOut);
    if (sd) windows.LocalFree(sd);
  }
}

export interface ReadPrivateWindowsAclDeps {
  readonly api?: { readonly [K in keyof WindowsPrivateAclApi]?: (...args: Parameters<WindowsPrivateAclApi[K]>) => ReturnType<WindowsPrivateAclApi[K]> };
  readonly user?: { readonly bytes: Buffer; readonly sid: string };
}

/** Read the current-user SID, owner SID, and DACL rules of a regular Windows file in-process. */
export function readPrivateWindowsAcl(path: string, deps?: ReadPrivateWindowsAclDeps): WindowsAclSnapshot {
  const windows = (deps?.api ?? api()) as WindowsPrivateAclApi;
  const user = deps?.user ?? currentUser();
  const filePath = namespacedPath(path);
  const handle = Number(windows.CreateFileW(
    ptr(filePath),
    READ_CONTROL | FILE_READ_ATTRIBUTES,
    FILE_SHARE_ALL,
    null,
    OPEN_EXISTING,
    FILE_FLAG_OPEN_REPARSE_POINT,
    null,
  ));
  if (!validHandle(handle)) {
    const code = windows.GetLastError();
    if (code === ERROR_FILE_NOT_FOUND || code === ERROR_PATH_NOT_FOUND) {
      throw Object.assign(new Error(`Windows ACL file not found (${code})`), { code: 'ENOENT' });
    }
    throw new Error(`Windows ACL CreateFileW failed (${code})`);
  }
  try {
    const tagInfo = new Uint32Array(2);
    if (!windows.GetFileInformationByHandleEx(handle, FILE_ATTRIBUTE_TAG_INFO, ptr(tagInfo), 8)) {
      throw new Error(`Windows ACL GetFileInformationByHandleEx failed (${windows.GetLastError()})`);
    }
    const fileAttributes = tagInfo[0]!;
    const reparseTag = tagInfo[1]!;
    if ((fileAttributes & FILE_ATTRIBUTE_DIRECTORY) !== 0) {
      throw new WindowsPrivateAclInvalidError('Windows ACL target is not a regular file.');
    }
    if ((fileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0
      && !ALLOWED_NON_REDIRECTING_FILE_REPARSE_TAGS.has(reparseTag)) {
      throw new WindowsPrivateAclInvalidError('Windows ACL target has a disallowed reparse tag.');
    }
    const ownerOut = new BigUint64Array(1);
    const daclOut = new BigUint64Array(1);
    const sdOut = new BigUint64Array(1);
    const status = windows.GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_AND_DACL_SECURITY_INFORMATION,
      ptr(ownerOut), null, ptr(daclOut), null, ptr(sdOut));
    if (status !== 0) throw new Error(`Windows ACL GetSecurityInfo failed (${status})`);
    const sd = outputPointer(sdOut);
    try {
      const control = new Uint16Array(1);
      const revision = new Uint32Array(1);
      if (!sd || !windows.GetSecurityDescriptorControl(sd, ptr(control), ptr(revision))) {
        throw new Error('Windows ACL GetSecurityDescriptorControl failed');
      }
      const owner = readSidFromPointer(windows, outputPointer(ownerOut));
      const daclPtr = outputPointer(daclOut);
      if ((control[0]! & SE_DACL_PRESENT) === 0 || (control[0]! & SE_DACL_PROTECTED) === 0
        || !daclPtr || !windows.IsValidAcl(daclPtr)) {
        throw new WindowsPrivateAclInvalidError('Windows file has no valid protected DACL.');
      }
      const aceCount = new DataView(toArrayBuffer(daclPtr, 0, 8)).getUint16(4, true);
      const aceOut = new BigUint64Array(1);
      const rules: WindowsAclRule[] = [];
      for (let i = 0; i < aceCount; i += 1) {
        if (!windows.GetAce(daclPtr, i, ptr(aceOut))) {
          throw new Error(`Windows ACL GetAce failed at index ${i}`);
        }
        const acePtr = outputPointer(aceOut);
        if (!acePtr || !Number.isSafeInteger(acePtr)) {
          throw new WindowsPrivateAclInvalidError('Windows ACL entry pointer is invalid.');
        }
        const header = new DataView(toArrayBuffer(acePtr, 0, 8));
        const aceType = header.getUint8(0);
        const aceFlags = header.getUint8(1);
        const aceSize = header.getUint16(2, true);
        const accessMask = header.getUint32(4, true);
        const inherited = (aceFlags & INHERITED_ACE) !== 0;
        const inheritOnly = (aceFlags & INHERIT_ONLY_ACE) !== 0;
        const allowed = aceType === ACCESS_ALLOWED_ACE_TYPE;
        if (aceType <= MAX_STANDARD_ACE_TYPE) {
          const sid = readSidFromPointer(windows, (acePtr + 8) as Pointer, aceSize - 8);
          rules.push({ sid, allowed, inherited, readsData: (accessMask & FILE_READ_DATA) !== 0 && !inheritOnly });
        } else {
          // Object/callback/unknown ACE types cannot satisfy the strict allow-only rule; emit a fail-closed entry.
          rules.push({ sid: '', allowed: false, inherited, readsData: false });
        }
      }
      return { current: user.sid, owner, rules };
    } finally {
      if (sd) windows.LocalFree(sd);
    }
  } finally {
    windows.CloseHandle(handle);
  }
}

type WindowsAclHelperResponse =
  | { readonly ok: true; readonly nonce: string; readonly acl?: WindowsAclSnapshot }
  | { readonly ok: false; readonly nonce: string; readonly kind: 'invalid' | 'enoent' | 'timeout' | 'error'; readonly message: string };

function windowsAclChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && ALLOWED_CHILD_ENV_KEYS.has(key.toLowerCase())) env[key] = value;
  }
  return env;
}

function validateDeadline(deadlineMs: number): number {
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    throw new Error('Windows private ACL deadline must be a positive number.');
  }
  return deadlineMs;
}

function assertSupportedRuntime(testOverrides?: WindowsAclChildTestOverrides): void {
  if (!testOverrides?.allowNonWindows && (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch))) {
    throw new Error('Windows private ACL API unavailable');
  }
}

function isWindowsAclSnapshot(value: unknown): value is WindowsAclSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.current !== 'string' || record.current === ''
    || typeof record.owner !== 'string' || record.owner === ''
    || !Array.isArray(record.rules)) {
    return false;
  }
  return record.rules.every((rule: unknown) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return false;
    const entry = rule as Record<string, unknown>;
    return typeof entry.sid === 'string'
      && typeof entry.allowed === 'boolean'
      && typeof entry.inherited === 'boolean'
      && typeof entry.readsData === 'boolean';
  });
}

function buildHelperArgv(helperArgv?: readonly string[]): readonly string[] {
  // Disable automatic .env loading (--no-env-file) and force an empty Bun config (--config=<devNull>)
  // so no checkout bunfig.toml, .env, or preload can run before the installed helper entrypoint.
  return ['--no-env-file', `--config=${devNull}`, ...(helperArgv ?? [HELPER_SCRIPT_PATH])];
}

function runAclChildAsync(
  op: 'stage' | 'read',
  path: string,
  options: {
    readonly deadlineMs: number;
    readonly signal?: AbortSignal;
    readonly helperArgv?: readonly string[];
    readonly postKillReapMs?: number;
    readonly spawnChild?: typeof spawn;
  },
): Promise<WindowsAclHelperResponse> {
  return new Promise((resolvePromise, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('Windows ACL probe aborted.'));
      return;
    }

    const nonce = randomBytes(16).toString('hex');
    let child: ReturnType<typeof spawn>;
    try {
      child = (options.spawnChild ?? spawn)(process.execPath, [...buildHelperArgv(options.helperArgv)], {
        cwd: tmpdir(),
        env: windowsAclChildEnv(),
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      reject(new Error('Windows ACL helper failed to start.'));
      return;
    }

    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let exited: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | null = null;

    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const detachAndKill = (kill: boolean): void => {
      child.stdin?.destroy();
      child.stdout?.destroy();
      if (kill && !exited) {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
      }
      child.unref();
    };
    const fail = (error: Error, kill = false): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const postKillReapMs = options.postKillReapMs ?? 0;
      if (!kill || exited || child.pid === undefined || postKillReapMs <= 0) {
        detachAndKill(kill);
        reject(error);
        return;
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
      let finished = false;
      const done = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(reapTimer);
        child.removeListener('exit', done);
        child.unref();
        reject(error);
      };
      const reapTimer = setTimeout(done, postKillReapMs);
      child.once('exit', done);
      if (exited) done();
    };
    const settleFromOutput = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      detachAndKill(false);
      if (code !== 0 || signal !== null) {
        reject(new Error(`Windows ACL helper exited abnormally (${signal ?? code}).`));
        return;
      }
      let parsed: unknown;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { reject(new Error('Windows ACL helper returned invalid JSON.')); return; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new Error('Windows ACL helper returned malformed response.'));
        return;
      }
      const response = parsed as Record<string, unknown>;
      if (response.nonce !== nonce) {
        reject(new Error('Windows ACL helper response nonce mismatch.'));
        return;
      }
      if (response.ok === true) {
        if (op === 'stage') {
          resolvePromise({ ok: true, nonce });
          return;
        }
        if (isWindowsAclSnapshot(response.acl)) {
          resolvePromise({ ok: true, nonce, acl: response.acl });
          return;
        }
        reject(new Error('Windows ACL helper returned malformed snapshot.'));
        return;
      }
      const message = typeof response.message === 'string' && response.message ? response.message : 'Windows ACL helper failed.';
      if (response.ok === false && response.kind === 'invalid') {
        reject(new WindowsPrivateAclInvalidError(message));
        return;
      }
      if (response.ok === false && response.kind === 'enoent') {
        reject(Object.assign(new Error(message), { code: 'ENOENT' }));
        return;
      }
      reject(new Error(message));
    };

    const onAbort = (): void => fail(new Error('Windows ACL probe aborted.'), true);
    const timer = setTimeout(
      () => fail(new WindowsPrivateAclTimeoutError(op === 'stage'
        ? 'Could not create a private Windows notify file. Timed out.'
        : 'Windows ACL probe timed out.'), true),
      options.deadlineMs,
    );
    child.stdin!.on('error', () => { /* child may exit before consuming stdin */ });
    child.once('error', () => fail(new Error('Windows ACL helper process failed.'), true));
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
      return;
    }

    child.stdin!.end(JSON.stringify({ op, path, nonce }));

    child.stdout!.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > WINDOWS_ACL_MAX_OUTPUT_BYTES) {
        fail(new Error('Windows ACL helper output exceeded limit.'), true);
        return;
      }
      chunks.push(chunk);
    });
    // Match async-child.ts: record { code, signal } on 'exit' and settle from 'close' (after stdout drains)
    // or from the deadline timer, without a fixed drain-grace truncation timer.
    child.once('exit', (code, signal) => {
      exited = { code, signal };
    });
    child.once('close', (code, signal) => {
      exited ??= { code, signal };
      settleFromOutput(exited.code, exited.signal);
    });
  });
}

function runStagePrivateWindowsFile(
  path: string,
  options: WindowsAclSubprocessOptions = {},
  testOverrides?: WindowsAclChildTestOverrides,
): void {
  const deadlineMs = validateDeadline(options.deadlineMs ?? WINDOWS_ACL_DEADLINE_MS);
  assertSupportedRuntime(testOverrides);
  assertAbsoluteAclPath(path, Boolean(testOverrides?.allowNonWindows));
  const nonce = randomBytes(16).toString('hex');
  const supervisorInput = testOverrides?.helperArgv
    ? { op: 'supervise-stage-test', path, nonce, deadlineMs, helperArgv: testOverrides.helperArgv }
    : { op: 'supervise-stage', path, nonce, deadlineMs };
  // Run a clean supervisor child (no Win32 FFI, no checkout cwd/env/config) that spawns the inner ACL child.
  // On deadline expiry, the supervisor kills the inner child, unrefs it, writes a timeout response, and exits
  // immediately without waiting for stalled Windows kernel I/O in the inner child to unwind.
  const result = spawnSync(process.execPath, [...buildHelperArgv()], {
    cwd: tmpdir(),
    env: windowsAclChildEnv(),
    input: JSON.stringify(supervisorInput),
    encoding: 'utf8',
    timeout: deadlineMs + SUPERVISOR_SAFETY_MARGIN_MS,
    killSignal: 'SIGKILL',
    windowsHide: true,
    maxBuffer: WINDOWS_ACL_MAX_OUTPUT_BYTES,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    throw new WindowsPrivateAclTimeoutError('Could not create a private Windows notify file. Timed out.');
  }
  if (result.error || result.signal !== null || result.status !== 0) {
    throw new Error('Could not create a private Windows notify file.');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(result.stdout); }
  catch { throw new Error('Could not create a private Windows notify file.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Could not create a private Windows notify file.');
  }
  const response = parsed as Record<string, unknown>;
  if (response.nonce !== nonce) {
    throw new Error('Could not create a private Windows notify file.');
  }
  if (response.ok === true) return;
  if (response.ok === false && response.kind === 'timeout') {
    throw new WindowsPrivateAclTimeoutError('Could not create a private Windows notify file. Timed out.');
  }
  throw new Error('Could not create a private Windows notify file.');
}

/**
 * Create and verify a private Windows staging file inside a deadline-bounded child process.
 * Runs a clean supervisor child via spawnSync with an outer watchdog timeout of deadline + 5 s (15 s default);
 * on inner deadline expiry (10 s default), the supervisor kills the ACL child without waiting for stalled
 * kernel I/O to unwind, failing closed before any credential bytes are written.
 */
export function stagePrivateWindowsFile(path: string, options: WindowsAclSubprocessOptions = {}): void {
  runStagePrivateWindowsFile(path, options);
}

/** Test-only entry point for injecting child argv or running off-Windows supervision tests. */
export function stagePrivateWindowsFileForTests(
  path: string,
  options: WindowsAclSubprocessOptions & WindowsAclChildTestOverrides = {},
): void {
  runStagePrivateWindowsFile(path, options, options);
}

async function runReadPrivateWindowsAclAsync(
  path: string,
  options: WindowsAclSubprocessOptions = {},
  testOverrides?: WindowsAclChildTestOverrides,
): Promise<WindowsAclSnapshot> {
  const deadlineMs = validateDeadline(options.deadlineMs ?? WINDOWS_ACL_DEADLINE_MS);
  assertSupportedRuntime(testOverrides);
  assertAbsoluteAclPath(path, Boolean(testOverrides?.allowNonWindows));
  const response = await runAclChildAsync('read', path, {
    deadlineMs,
    signal: options.signal,
    helperArgv: testOverrides?.helperArgv,
    spawnChild: testOverrides?.spawnChild,
  });
  if (response.ok !== true || !response.acl) {
    throw new Error('Windows ACL helper returned malformed snapshot.');
  }
  return response.acl;
}

/**
 * Read a Windows file's private ACL snapshot off the event loop in a deadline-bounded child process.
 * A timeout, abort, or helper failure rejects with an operational error (never as protected).
 */
export function readPrivateWindowsAclAsync(path: string, options: WindowsAclSubprocessOptions = {}): Promise<WindowsAclSnapshot> {
  return runReadPrivateWindowsAclAsync(path, options);
}

/** Test-only entry point for injecting child argv or running off-Windows supervision tests. */
export function readPrivateWindowsAclAsyncForTests(
  path: string,
  options: WindowsAclSubprocessOptions & WindowsAclChildTestOverrides = {},
): Promise<WindowsAclSnapshot> {
  return runReadPrivateWindowsAclAsync(path, options, options);
}

async function writeHelperResponse(response: WindowsAclHelperResponse): Promise<void> {
  await new Promise<void>((resolveWrite) => {
    process.stdout.write(`${JSON.stringify(response)}\n`, () => resolveWrite());
  });
}

async function runHelperCli(): Promise<void> {
  let nonce = '';
  try {
    const raw = await Bun.stdin.text();
    const request: unknown = JSON.parse(raw);
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      await writeHelperResponse({ ok: false, nonce, kind: 'error', message: 'Invalid ACL helper request.' });
      return;
    }
    const { op, path, nonce: reqNonce, deadlineMs, helperArgv } = request as Record<string, unknown>;
    if (typeof reqNonce !== 'string' || reqNonce.length === 0) {
      await writeHelperResponse({ ok: false, nonce, kind: 'error', message: 'Missing ACL helper nonce.' });
      return;
    }
    nonce = reqNonce;
    if (typeof path !== 'string') {
      await writeHelperResponse({ ok: false, nonce, kind: 'error', message: 'Invalid ACL helper path.' });
      return;
    }
    assertAbsoluteAclPath(path, process.platform !== 'win32');
    if (op === 'supervise-stage' || op === 'supervise-stage-test') {
      const bound = validateDeadline(typeof deadlineMs === 'number' ? deadlineMs : WINDOWS_ACL_DEADLINE_MS);
      const innerArgv = op === 'supervise-stage-test' && Array.isArray(helperArgv)
        && helperArgv.every((item): item is string => typeof item === 'string')
        ? helperArgv : undefined;
      try {
        await runAclChildAsync('stage', path, {
          deadlineMs: bound,
          helperArgv: innerArgv,
          postKillReapMs: POST_KILL_REAP_MS,
        });
        await writeHelperResponse({ ok: true, nonce });
      } catch (error) {
        await writeHelperResponse({
          ok: false,
          nonce,
          kind: error instanceof WindowsPrivateAclTimeoutError ? 'timeout' : 'error',
          message: error instanceof Error ? error.message : 'Could not create a private Windows notify file.',
        });
      }
      // Exit immediately so any unref'd timed-out inner child cannot keep the supervisor alive.
      process.exit(0);
    }
    if (op === 'stage') {
      stagePrivateWindowsFileInProcess(path);
      await writeHelperResponse({ ok: true, nonce });
      return;
    }
    if (op === 'read') {
      await writeHelperResponse({ ok: true, nonce, acl: readPrivateWindowsAcl(path) });
      return;
    }
    await writeHelperResponse({ ok: false, nonce, kind: 'error', message: 'Unknown ACL helper operation.' });
  } catch (error) {
    if (error instanceof WindowsPrivateAclInvalidError) {
      await writeHelperResponse({ ok: false, nonce, kind: 'invalid', message: error.message });
      return;
    }
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      await writeHelperResponse({ ok: false, nonce, kind: 'enoent', message: error instanceof Error ? error.message : 'File not found.' });
      return;
    }
    await writeHelperResponse({ ok: false, nonce, kind: 'error', message: error instanceof Error ? error.message : 'Windows ACL helper failed.' });
  }
}

if (import.meta.main) {
  await runHelperCli();
}
