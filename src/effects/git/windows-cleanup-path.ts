import { dlopen, ptr, toArrayBuffer, type Pointer } from 'bun:ffi';
import { closeSync, fsyncSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, writeFileSync, type Stats } from 'node:fs';
import { win32 } from 'node:path';

const READ_CONTROL = 0x00020000;
const DELETE = 0x00010000;
const FILE_WRITE_ATTRIBUTES = 0x100;
const REMOVE_ACCESS = READ_CONTROL | DELETE | FILE_WRITE_ATTRIBUTES;
const FILE_READ_DATA_AND_ATTRIBUTES = 0x81;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const FILE_DIRECTORY_AND_NO_FOLLOW = 0x02200000;
const SHARE_READ_WRITE = 3; // Omit FILE_SHARE_DELETE to pin every opened name.
const CREATE_NEW = 1, OPEN_EXISTING = 3;
// Generic read/execute, SYNCHRONIZE, READ_CONTROL, and file-specific read/execute.
const OTHER_READ_RIGHTS = 0xa01200a9;
const signature = { args: ['ptr'], returns: 'i32' } as const;

function loadApi() {
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) throw new Error('Windows cleanup file access unavailable');
  const kernel = dlopen('kernel32.dll', {
    CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'ptr' },
    CreateDirectoryW: { args: ['ptr', 'ptr'], returns: 'i32' },
    GetFileInformationByHandleEx: { args: ['ptr', 'i32', 'ptr', 'u32'], returns: 'i32' },
    SetFileInformationByHandle: { args: ['ptr', 'i32', 'ptr', 'u32'], returns: 'i32' },
    GetDriveTypeW: { args: ['ptr'], returns: 'u32' },
    GetLastError: { args: [], returns: 'u32' },
    GetCurrentProcess: { args: [], returns: 'ptr' },
    CloseHandle: signature,
    LocalFree: { args: ['ptr'], returns: 'ptr' },
  }).symbols;
  const security = dlopen('advapi32.dll', {
    OpenProcessToken: { args: ['ptr', 'u32', 'ptr'], returns: 'i32' },
    GetTokenInformation: { args: ['ptr', 'i32', 'ptr', 'u32', 'ptr'], returns: 'i32' },
    GetSecurityInfo: { args: ['ptr', 'i32', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'u32' },
    IsValidAcl: signature,
    IsValidSid: signature,
    EqualSid: { args: ['ptr', 'ptr'], returns: 'i32' },
    IsWellKnownSid: { args: ['ptr', 'i32'], returns: 'i32' },
    GetAce: { args: ['ptr', 'u32', 'ptr'], returns: 'i32' },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ['ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
  }).symbols;
  return { ...kernel, ...security };
}
let loaded: ReturnType<typeof loadApi> | undefined;
const api = () => loaded ??= loadApi();
const wide = (value: string) => Buffer.from(value + '\0', 'utf16le');
const outputPointer = (output: BigUint64Array) => Number(output[0]) as Pointer;

let identity: { bytes: Buffer; sid: string } | undefined;
function currentUser() {
  if (identity) return identity;
  const token = new BigUint64Array(1), length = new Uint32Array(1), data = Buffer.alloc(128), windows = api();
  if (!windows.OpenProcessToken(windows.GetCurrentProcess(), 8, ptr(token))) throw new Error('Windows cleanup owner unavailable');
  try {
    if (!windows.GetTokenInformation(outputPointer(token), 1, ptr(data), data.length, ptr(length))) throw new Error('Windows cleanup owner unavailable');
    const offset = Number(data.readBigUInt64LE()) - ptr(data);
    if (offset < 0 || offset + 8 > length[0]!) throw new Error('Windows cleanup owner unavailable');
    const count = data[offset + 1]!, end = offset + 8 + count * 4;
    if (count > 15 || end > length[0]!) throw new Error('Windows cleanup owner unavailable');
    const bytes = Buffer.from(data.subarray(offset, end));
    if (!windows.IsValidSid(ptr(bytes))) throw new Error('Windows cleanup owner unavailable');
    const parts = [bytes[0], bytes.readUIntBE(2, 6)];
    for (let pos = 8; pos < bytes.length; pos += 4) parts.push(bytes.readUInt32LE(pos));
    return identity = { bytes, sid: `S-${parts.join('-')}` };
  } finally { windows.CloseHandle(outputPointer(token)); }
}

function securityAttributes<T>(operation: (attributes: Pointer) => T): T {
  const { sid } = currentUser(), windows = api(), descriptor = new BigUint64Array(1);
  const sddl = wide(`O:${sid}D:P(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`);
  if (!windows.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(sddl), 1, ptr(descriptor), null)) throw new Error('Windows cleanup ACL creation failed');
  try {
    const attributes = Buffer.alloc(24);
    attributes.writeUInt32LE(attributes.length);
    attributes.writeBigUInt64LE(descriptor[0]!, 8);
    return operation(ptr(attributes));
  } finally { windows.LocalFree(outputPointer(descriptor)); }
}

function assertAcl(handle: Pointer, privatePath: boolean): string {
  const windows = api(), user = currentUser();
  const owner = new BigUint64Array(1), dacl = new BigUint64Array(1), descriptor = new BigUint64Array(1);
  if (windows.GetSecurityInfo(handle, 1, 5, ptr(owner), null, ptr(dacl), null, ptr(descriptor)) !== 0) throw new Error('Windows cleanup ACL unreadable');
  try {
    const acl = outputPointer(dacl);
    if (!outputPointer(owner) || !windows.EqualSid(outputPointer(owner), ptr(user.bytes))) throw new Error('Windows cleanup path is foreign-owned');
    if (!acl || !windows.IsValidAcl(acl)) throw new Error('Windows cleanup ACL unproven');
    const count = new DataView(toArrayBuffer(acl, 0, 8)).getUint16(4, true), entry = new BigUint64Array(1);
    for (let i = 0; i < count; i++) {
      if (!windows.GetAce(acl, i, ptr(entry))) throw new Error('Windows cleanup ACL unreadable');
      const ace = outputPointer(entry), header = new DataView(toArrayBuffer(ace, 0, 8));
      const type = header.getUint8(0), flags = header.getUint8(1), mask = header.getUint32(4, true);
      if (type === 1) continue; // A deny ACE cannot grant access.
      if (type !== 0 || header.getUint16(2, true) < 16) throw new Error('Windows cleanup ACL unproven');
      const sid = (ace + 8) as Pointer;
      const trusted = windows.EqualSid(sid, ptr(user.bytes)) || windows.IsWellKnownSid(sid, 22) // LocalSystem
        || windows.IsWellKnownSid(sid, 26) // Builtin Administrators
        || ((flags & 0x08) !== 0 && windows.IsWellKnownSid(sid, 3)); // Inherit-only CREATOR OWNER
      if (!trusted && (privatePath || (mask & ~OTHER_READ_RIGHTS) !== 0)) throw new Error('Windows cleanup ACL grants access to another principal');
    }
    return user.sid;
  } finally { windows.LocalFree(outputPointer(descriptor)); }
}

function errorFromWindows(message: string): Error {
  const code = api().GetLastError();
  return Object.assign(new Error(`${message} (${code})`), { code: code === 2 || code === 3 ? 'ENOENT' : code === 80 || code === 183 ? 'EEXIST' : 'EACCES' });
}

function assertFilename(name: string): void {
  if (!name || /[\\/:*?"<>|\u0000-\u001f]|[. ]$/u.test(name)
    || /^(?:aux|con|nul|prn|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name)) throw new Error('Windows cleanup filename unsupported');
}

export class WindowsCleanupPath {
  private references = 1;
  constructor(readonly path: string, private readonly handle: Pointer, private readonly parent?: WindowsCleanupPath) {
    if (parent) parent.references++;
  }
  get stat(): CleanupStat { return windowsCleanupStat(this.path); }
  owner(privatePath = false): string { return assertAcl(this.handle, privatePath); }
  close(): void {
    if (--this.references !== 0) return;
    api().CloseHandle(this.handle);
    this.parent?.close();
  }
  child(name: string, access = READ_CONTROL): WindowsCleanupPath {
    assertFilename(name);
    return open(win32.join(this.path, name), access, this);
  }
  createDirectory(name: string): void {
    assertFilename(name);
    const path = wide(win32.toNamespacedPath(win32.join(this.path, name)));
    securityAttributes(attributes => {
      if (!api().CreateDirectoryW(ptr(path), attributes)) throw errorFromWindows('Windows cleanup directory creation failed');
    });
  }
  createFile(name: string): WindowsCleanupPath {
    assertFilename(name);
    return securityAttributes(attributes => open(win32.join(this.path, name), READ_CONTROL, this, attributes));
  }
  remove(): void {
    // FILE_DISPOSITION_INFO_EX: delete this handle's entry, including read-only files.
    const flags = new Uint32Array([0x13]);
    if (!api().SetFileInformationByHandle(this.handle, 21, ptr(flags), 4)) throw errorFromWindows('Windows cleanup deletion failed');
  }
  renameTo(destination: WindowsCleanupPath, name: string, replace: boolean): void {
    assertFilename(name);
    const filename = wide(name);
    // FILE_RENAME_INFO on 64-bit Windows. Resolve the new name under the held directory.
    const info = Buffer.alloc(24 + filename.length);
    info[0] = Number(replace);
    info.writeBigUInt64LE(BigInt(destination.handle), 8);
    info.writeUInt32LE(filename.length - 2, 16);
    filename.copy(info, 20);
    if (!api().SetFileInformationByHandle(this.handle, 3, ptr(info), info.length)) throw errorFromWindows('Windows cleanup rename failed');
  }
}

export type CleanupStat = Pick<Stats, 'dev' | 'uid' | 'mode' | 'size' | 'birthtimeMs' | 'mtimeMs' | 'ctimeMs'
  | 'isDirectory' | 'isFile' | 'isSymbolicLink'> & { readonly ino: number | string };

/** Node's number-valued stats can round NTFS file IDs before a caller sees them. */
export function windowsCleanupStat(pathOrFd: string | number): CleanupStat {
  const stat = typeof pathOrFd === 'number' ? fstatSync(pathOrFd, { bigint: true }) : lstatSync(pathOrFd, { bigint: true });
  const dev = Number(stat.dev);
  if (!Number.isSafeInteger(dev) || stat.ino <= 0n) throw new Error('Windows cleanup file identity unavailable');
  return {
    dev, ino: stat.ino.toString(), uid: Number(stat.uid), mode: Number(stat.mode), size: Number(stat.size),
    birthtimeMs: Number(stat.birthtimeNs) / 1e6, mtimeMs: Number(stat.mtimeNs) / 1e6, ctimeMs: Number(stat.ctimeNs) / 1e6,
    isDirectory: () => stat.isDirectory(), isFile: () => stat.isFile(), isSymbolicLink: () => stat.isSymbolicLink(),
  };
}

export function validCleanupInode(ino: unknown): boolean {
  return process.platform === 'win32' ? typeof ino === 'string' && /^[1-9][0-9]{0,19}$/u.test(ino) : Number.isSafeInteger(ino);
}

function open(path: string, access: number, parent?: WindowsCleanupPath, attributes: Pointer | null = null): WindowsCleanupPath {
  const windows = api(), name = wide(win32.toNamespacedPath(path));
  const handle = Number(windows.CreateFileW(ptr(name), access | FILE_READ_DATA_AND_ATTRIBUTES, SHARE_READ_WRITE, attributes,
    attributes ? CREATE_NEW : OPEN_EXISTING, FILE_DIRECTORY_AND_NO_FOLLOW, null)) as Pointer;
  // INVALID_HANDLE_VALUE is pointer-width -1. Bun represents pointers as numbers.
  if (!handle || handle < 0 || !Number.isSafeInteger(handle)) throw errorFromWindows('Windows cleanup path open failed');
  const attributeTag = new Uint32Array(2);
  if (!windows.GetFileInformationByHandleEx(handle, 9, ptr(attributeTag), 8) || (attributeTag[0]! & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) {
    windows.CloseHandle(handle);
    throw new Error('Windows cleanup path is unreadable or a reparse point');
  }
  return new WindowsCleanupPath(path, handle, parent);
}

/** Pin each real path component before using a pathname on Windows. */
export function openWindowsCleanupPath(path: string, access = READ_CONTROL): WindowsCleanupPath {
  const root = win32.parse(path).root;
  if (!/^[a-z]:\\$/iu.test(root) || path !== win32.resolve(path) || path.includes('\0')) throw new Error('Windows cleanup requires a canonical local drive path');
  const drive = api().GetDriveTypeW(ptr(wide(root)));
  if (drive !== 2 && drive !== 3 && drive !== 6) throw new Error('Windows cleanup drive unsupported');
  const parts = path.slice(root.length).split('\\').filter(Boolean);
  let held = open(root, parts.length ? 0 : access);
  try {
    for (const [index, name] of parts.entries()) {
      const child = held.child(name, index === parts.length - 1 ? access : 0);
      held.close();
      held = child;
    }
    return held;
  } catch (error) { held.close(); throw error; }
}

function visitTree(current: WindowsCleanupPath, deadline: number, remove = false): void {
  if (Date.now() >= deadline) throw new Error('Windows cleanup tree operation timed out');
  current.owner();
  if (current.stat.isDirectory()) {
    for (const name of readdirSync(current.path)) {
      const child = current.child(name, remove ? REMOVE_ACCESS : READ_CONTROL);
      try { visitTree(child, deadline, remove); } finally { child.close(); }
    }
  }
  if (remove) current.remove();
}

export function assertWindowsCleanupTree(path: string, deadline: number): void {
  const root = openWindowsCleanupPath(path);
  try { visitTree(root, deadline); } finally { root.close(); }
}

export function windowsCleanupOwner(path: string, privatePath = false): { stat: CleanupStat; sid: string } {
  const held = openWindowsCleanupPath(path);
  try { return { stat: held.stat, sid: held.owner(privatePath) }; } finally { held.close(); }
}

export function createWindowsCleanupDirectory(path: string, allowExisting = false): void {
  const parent = openWindowsCleanupPath(win32.dirname(path));
  const name = win32.basename(path);
  try {
    parent.owner();
    try { parent.createDirectory(name); }
    catch (error) { if (!allowExisting || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const directory = parent.child(name);
    try {
      directory.owner(true);
      if (!directory.stat.isDirectory()) throw new Error('Windows cleanup directory unsafe');
    } finally { directory.close(); }
  } finally { parent.close(); }
}

export function readWindowsCleanupBytes(path: string, privatePath: boolean): Buffer {
  const file = openWindowsCleanupPath(path);
  try {
    file.owner(privatePath);
    if (!file.stat.isFile()) throw new Error('Windows cleanup file unsafe');
    return readFileSync(file.path);
  } finally { file.close(); }
}

export function readWindowsCleanupFile(path: string, privatePath: boolean): string {
  return readWindowsCleanupBytes(path, privatePath).toString('utf8');
}

export function writeWindowsCleanupFile(path: string, content: Buffer, privateParent = true): CleanupStat {
  const parent = openWindowsCleanupPath(win32.dirname(path));
  try {
    parent.owner(privateParent);
    const file = parent.createFile(win32.basename(path));
    try {
      file.owner(true);
      // Open the exclusively created, pinned file without truncation.
      const fd = openSync(file.path, 'r+');
      try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
      return file.stat;
    } finally { file.close(); }
  } finally { parent.close(); }
}

export function moveWindowsCleanupPath(source: string, destination: string, expected: CleanupStat,
  options: { readonly replace?: boolean; readonly treeDeadline?: number; readonly privateDestination?: boolean;
    readonly parentIdentity?: Pick<CleanupStat, 'dev' | 'ino'> } = {}): void {
  const parent = openWindowsCleanupPath(win32.dirname(destination));
  try {
    const privateDestination = options.privateDestination ?? true;
    parent.owner(privateDestination);
    if (options.parentIdentity) {
      const stat = parent.stat;
      if (stat.dev !== options.parentIdentity.dev || stat.ino !== options.parentIdentity.ino) throw new Error('Windows cleanup destination changed');
    }
    let replace = false;
    if (options.replace) {
      try {
        const target = parent.child(win32.basename(destination));
        try {
          target.owner(privateDestination);
          if (!target.stat.isFile()) throw new Error('Windows cleanup replacement target unsafe');
          replace = true;
        } finally { target.close(); }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const from = openWindowsCleanupPath(source, READ_CONTROL | DELETE);
    try {
      if (options.treeDeadline === undefined) from.owner(true);
      else visitTree(from, options.treeDeadline);
      const stat = from.stat;
      if (stat.dev !== expected.dev || stat.ino !== expected.ino || stat.birthtimeMs !== expected.birthtimeMs) throw new Error('Windows cleanup source changed');
      from.renameTo(parent, win32.basename(destination), replace);
    } finally { from.close(); }
  } finally { parent.close(); }
}

export function removeWindowsCleanupPath(path: string, expected: CleanupStat, treeDeadline?: number): void {
  const held = openWindowsCleanupPath(path, REMOVE_ACCESS);
  try {
    held.owner();
    const stat = held.stat;
    if (stat.dev !== expected.dev || stat.ino !== expected.ino || stat.birthtimeMs !== expected.birthtimeMs) throw new Error('Windows cleanup deletion target changed');
    if (treeDeadline === undefined) held.remove();
    else visitTree(held, treeDeadline, true);
  } finally { held.close(); }
}

export function replaceWindowsCleanupFile(path: string, temporary: string, content: Buffer, privateDestination = true): void {
  const created = writeWindowsCleanupFile(temporary, content, privateDestination);
  try { moveWindowsCleanupPath(temporary, path, created, { replace: true, privateDestination }); }
  catch (error) {
    try { removeWindowsCleanupPath(temporary, created); } catch { /* Leave any unproven replacement in place. */ }
    throw error;
  }
}
