// Native Windows private-file ACL primitives (kernel32.dll + advapi32.dll via bun:ffi).
// Replaces per-call powershell.exe spawns while preserving the strict current-user-only protected DACL contract.

import { dlopen, ptr, toArrayBuffer, type Pointer } from 'bun:ffi';
import { win32 } from 'node:path';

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

function namespacedPath(path: string): Buffer {
  if (!path || path.includes('\0')) throw new WindowsPrivateAclInvalidError('Windows path is invalid.');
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
export function stagePrivateWindowsFile(path: string): void {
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
    if ((tagInfo[0]! & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) !== 0) {
      throw new WindowsPrivateAclInvalidError('Windows ACL target is not a regular file.');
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
      if ((control[0]! & SE_DACL_PRESENT) === 0 || !daclPtr || !windows.IsValidAcl(daclPtr)) {
        throw new WindowsPrivateAclInvalidError('Windows file has no valid DACL.');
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
