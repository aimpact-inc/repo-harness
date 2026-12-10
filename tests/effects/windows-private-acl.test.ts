import { afterEach, describe, expect, test } from 'bun:test';
import { ptr, toArrayBuffer, type Pointer } from 'bun:ffi';
import { spawnSync, type spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  formatWindowsSidBytes,
  readPrivateWindowsAcl,
  readPrivateWindowsAclAsync,
  readPrivateWindowsAclAsyncForTests,
  WindowsPrivateAclInvalidError,
} from '../../src/effects/git/windows-private-acl';
import { writePrivateFile } from '../../src/effects/terminal/herdr-notify-install';

const CURRENT = 'S-1-5-21-100-200-300-1001';
const OWN_RULE = { sid: CURRENT, allowed: true, inherited: false, readsData: true };
const OWNER_ONLY = { current: CURRENT, owner: CURRENT, rules: [OWN_RULE] };

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function privateFilePath(): string {
  const root = mkdtempSync(join(tmpdir(), 'rh-windows-acl-'));
  roots.push(root);
  const path = join(root, 'private.json');
  writeFileSync(path, '{}');
  return path;
}

/** An operational failure is any rejection other than a private-file contract violation or a missing file. */
async function expectOperationalFailure(read: Promise<unknown>): Promise<Error> {
  const error = await read.then(() => null, (failure: unknown) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(WindowsPrivateAclInvalidError);
  expect((error as NodeJS.ErrnoException).code).not.toBe('ENOENT');
  return error as Error;
}

const sid = (authority: number, subAuthorities: readonly number[]) => {
  const buf = Buffer.alloc(8 + subAuthorities.length * 4);
  buf[0] = 1;
  buf[1] = subAuthorities.length;
  buf.writeUIntBE(authority, 2, 6);
  subAuthorities.forEach((value, index) => buf.writeUInt32LE(value, 8 + index * 4));
  return buf;
};

describe('Windows private ACL read', () => {
  test('classifies CreateFileW and GetFileInformationByHandleEx failures as operational and a reparse point as invalid', () => {
    const path = privateFilePath();
    const fakeUser = { bytes: Buffer.alloc(12), sid: CURRENT };
    let closedHandles = 0;
    const accessDenied = () => readPrivateWindowsAcl(path, {
      user: fakeUser,
      api: { CreateFileW: () => -1 as unknown as Pointer, GetLastError: () => 5 },
    });
    expect(accessDenied).toThrow('Windows ACL CreateFileW failed (5)');
    try { accessDenied(); } catch (error) {
      expect(error).not.toBeInstanceOf(WindowsPrivateAclInvalidError);
      expect((error as NodeJS.ErrnoException).code).not.toBe('ENOENT');
    }
    const tagInfoFailed = () => readPrivateWindowsAcl(path, {
      user: fakeUser,
      api: {
        CreateFileW: () => 4 as unknown as Pointer,
        GetFileInformationByHandleEx: () => 0,
        GetLastError: () => 87,
        CloseHandle: () => { closedHandles += 1; return 1; },
      },
    });
    expect(tagInfoFailed).toThrow('Windows ACL GetFileInformationByHandleEx failed (87)');
    try { tagInfoFailed(); } catch (error) {
      expect(error).not.toBeInstanceOf(WindowsPrivateAclInvalidError);
    }
    expect(closedHandles).toBe(2);
    expect(() => readPrivateWindowsAcl(path, {
      user: fakeUser,
      api: {
        CreateFileW: () => 4 as unknown as Pointer,
        GetFileInformationByHandleEx: (_h, _cls, outPtr) => {
          new DataView(toArrayBuffer(outPtr as Pointer, 0, 8)).setUint32(0, 0x0400, true);
          return 1;
        },
        CloseHandle: () => { closedHandles += 1; return 1; },
      },
    })).toThrow(WindowsPrivateAclInvalidError);
    expect(closedHandles).toBe(3);
  });

  test('supervises the async read child: deadline, startup injection, nonce, path, close order, truncation and abort', async () => {
    const path = privateFilePath();
    // Deadline expiry: the event loop stays responsive and the read fails as operational.
    let loopTicks = 0;
    const ticker = setInterval(() => { loopTicks += 1; }, 10);
    try {
      await expectOperationalFailure(readPrivateWindowsAclAsyncForTests(path, {
        deadlineMs: 250, allowNonWindows: true, helperArgv: ['-e', 'setTimeout(() => {}, 60_000)'],
      }));
    } finally { clearInterval(ticker); }
    expect(loopTicks).toBeGreaterThan(0);

    // Child startup-injection hardening: BUN_OPTIONS preload in parent env and bunfig.toml/.env in parent cwd
    // are ignored.
    const injectDir = mkdtempSync(join(tmpdir(), 'rh-acl-inject-'));
    roots.push(injectDir);
    const markerFile = join(injectDir, 'preload-ran.txt');
    const preloadFile = join(injectDir, 'preload.ts');
    writeFileSync(preloadFile, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'RAN');`);
    writeFileSync(join(injectDir, 'bunfig.toml'), `preload = [${JSON.stringify(preloadFile)}]\n`);
    writeFileSync(join(injectDir, '.env'), `BUN_OPTIONS=${JSON.stringify(`--preload=${preloadFile}`)}\n`);
    const prevCwd = process.cwd();
    const prevBunOptions = process.env.BUN_OPTIONS;
    try {
      process.chdir(injectDir);
      process.env.BUN_OPTIONS = `--preload=${preloadFile}`;
      const read = readPrivateWindowsAclAsyncForTests(path, { allowNonWindows: true });
      // The file has an inherited, unprotected DACL on Windows; elsewhere the Win32 API is missing.
      if (process.platform === 'win32') await expect(read).rejects.toThrow(WindowsPrivateAclInvalidError);
      else await expectOperationalFailure(read);
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      process.chdir(prevCwd);
      if (prevBunOptions === undefined) delete process.env.BUN_OPTIONS;
      else process.env.BUN_OPTIONS = prevBunOptions;
    }

    // Shape-valid JSON without the per-invocation nonce is refused.
    expect((await expectOperationalFailure(readPrivateWindowsAclAsyncForTests(path, {
      allowNonWindows: true,
      helperArgv: ['-e', `console.log(JSON.stringify({ ok: true, acl: ${JSON.stringify(OWNER_ONLY)} }))`],
    }))).message).toBe('Windows ACL helper response nonce mismatch.');

    // Non-absolute paths and extended \\?\ / \\?\UNC\ paths with dot segments are refused before resolve or spawn.
    const relativeReadMarker = join(injectDir, 'relative-read-spawned.txt');
    const fakeUser = { bytes: Buffer.alloc(12), sid: CURRENT };
    for (const nonAbsolute of [
      'relative/private.json',
      './private.json',
      'C:private.json',
      '\\private.json',
      '\\\\?\\C:\\a\\.\\private.json',
      '\\\\?\\C:\\a\\..\\private.json',
      '\\\\?\\UNC\\srv\\sh\\.\\private.json',
      '\\\\?\\UNC\\srv\\sh\\..\\..\\other',
    ]) {
      await expect(readPrivateWindowsAclAsyncForTests(nonAbsolute, {
        allowNonWindows: true,
        helperArgv: ['-e', `require("node:fs").writeFileSync(${JSON.stringify(relativeReadMarker)}, "SPAWNED")`],
      })).rejects.toThrow(WindowsPrivateAclInvalidError);
      expect(() => readPrivateWindowsAcl(nonAbsolute, {
        user: fakeUser,
        api: { CreateFileW: () => { throw new Error('CreateFileW must not run'); } },
      })).toThrow(WindowsPrivateAclInvalidError);
    }
    expect(existsSync(relativeReadMarker)).toBe(false);

    // Stdout arriving after 'exit' (beyond the removed 50 ms grace) is still accepted on 'close';
    // a response truncated by 'close' fails closed.
    expect(await readPrivateWindowsAclAsyncForTests(path, {
      deadlineMs: 5_000,
      allowNonWindows: true,
      spawnChild: (() => {
        const fakeChild = Object.assign(new EventEmitter(), {
          pid: 12345,
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          kill: () => true,
          unref: () => fakeChild,
        });
        const reqChunks: Buffer[] = [];
        fakeChild.stdin.on('data', (chunk: Buffer) => reqChunks.push(chunk));
        fakeChild.stdin.on('end', () => {
          const { nonce } = JSON.parse(Buffer.concat(reqChunks).toString('utf8')) as { nonce: string };
          fakeChild.emit('exit', 0, null);
          setTimeout(() => {
            fakeChild.stdout.write(`${JSON.stringify({ ok: true, nonce, acl: OWNER_ONLY })}\n`);
            fakeChild.stdout.end();
            fakeChild.emit('close', 0, null);
          }, 80);
        });
        return fakeChild;
      }) as unknown as typeof spawn,
    })).toEqual(OWNER_ONLY);
    await expectOperationalFailure(readPrivateWindowsAclAsyncForTests(path, {
      allowNonWindows: true,
      helperArgv: ['-e', 'await Bun.stdin.text(); process.stdout.write(`{"ok":true,"nonce":`);'],
    }));

    // Abort firing in the window between the initial aborted check and listener registration still stops the probe.
    const abortWindowController = new AbortController();
    const abortWindowSignal = abortWindowController.signal;
    const origAddEventListener = abortWindowSignal.addEventListener.bind(abortWindowSignal);
    abortWindowSignal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
      abortWindowController.abort();
      return origAddEventListener(...args);
    }) as AbortSignal['addEventListener'];
    const abortStartedAt = Date.now();
    await expect(readPrivateWindowsAclAsyncForTests(path, {
      deadlineMs: 10_000,
      signal: abortWindowSignal,
      allowNonWindows: true,
      helperArgv: ['-e', 'setTimeout(() => {}, 60_000)'],
    })).rejects.toThrow('Windows ACL probe aborted.');
    expect(Date.now() - abortStartedAt).toBeLessThan(3_000);
  });

  test('filters reparse tags, enforces a protected DACL and formats binary SIDs', () => {
    const path = privateFilePath();
    // An allowed non-redirecting tag (IO_REPARSE_TAG_CLOUD) proceeds to DACL inspection, while redirecting or
    // unknown tags, directories and unprotected DACLs fail closed.
    const currentSidBytes = sid(5, [21, 100, 200, 300, 1001]);
    const fakeAcl = Buffer.alloc(8);
    fakeAcl.writeUInt16LE(1, 4);
    const fakeAce = Buffer.alloc(8 + currentSidBytes.length);
    fakeAce.writeUInt16LE(fakeAce.length, 2);
    fakeAce.writeUInt32LE(0x001f_01ff, 4);
    currentSidBytes.copy(fakeAce, 8);
    const fakeSd = Buffer.alloc(8);
    let closedHandles = 0;
    const probeWithFakeWin32 = (fileAttributes: number, reparseTag: number, controlFlags = 0x1004) => {
      let securityInfoCalls = 0;
      const run = () => readPrivateWindowsAcl(path, {
        user: { bytes: currentSidBytes, sid: CURRENT },
        api: {
          CreateFileW: () => 4 as unknown as Pointer,
          GetFileInformationByHandleEx: (_h, _cls, outPtr) => {
            const view = new DataView(toArrayBuffer(outPtr as Pointer, 0, 8));
            view.setUint32(0, fileAttributes, true);
            view.setUint32(4, reparseTag, true);
            return 1;
          },
          GetSecurityInfo: (_h, _t, _i, ownerOut, _g, daclOut, _s, sdOut) => {
            securityInfoCalls += 1;
            new DataView(toArrayBuffer(ownerOut as Pointer, 0, 8)).setBigUint64(0, BigInt(ptr(currentSidBytes)), true);
            new DataView(toArrayBuffer(daclOut as Pointer, 0, 8)).setBigUint64(0, BigInt(ptr(fakeAcl)), true);
            new DataView(toArrayBuffer(sdOut as Pointer, 0, 8)).setBigUint64(0, BigInt(ptr(fakeSd)), true);
            return 0;
          },
          GetSecurityDescriptorControl: (_sd, ctrlOut) => {
            new DataView(toArrayBuffer(ctrlOut as Pointer, 0, 2)).setUint16(0, controlFlags, true);
            return 1;
          },
          IsValidSid: () => 1,
          IsValidAcl: () => 1,
          GetAce: (_dacl, _idx, aceOut) => {
            new DataView(toArrayBuffer(aceOut as Pointer, 0, 8)).setBigUint64(0, BigInt(ptr(fakeAce)), true);
            return 1;
          },
          LocalFree: () => 0 as unknown as Pointer,
          CloseHandle: () => { closedHandles += 1; return 1; },
        },
      });
      return { run, securityInfoCalls: () => securityInfoCalls };
    };
    const cloudProbe = probeWithFakeWin32(0x0400, 0x9000_001a);
    expect(cloudProbe.run()).toEqual(OWNER_ONLY);
    expect(cloudProbe.securityInfoCalls()).toBe(1);
    for (const [attrs, tag] of [[0x0400, 0xa000_000c], [0x0400, 0x8000_ffff], [0x0410, 0x9000_001a]] as const) {
      const refused = probeWithFakeWin32(attrs, tag);
      expect(() => refused.run()).toThrow(WindowsPrivateAclInvalidError);
      expect(refused.securityInfoCalls()).toBe(0);
    }
    expect(() => probeWithFakeWin32(0x0080, 0, 0x0004).run()).toThrow(WindowsPrivateAclInvalidError);
    expect(closedHandles).toBe(5);

    // Binary SID formatting: decimal below 2^32 and for sub-authorities; 0x + 12 hex digits at/above 2^32 (MS-DTYP).
    expect(formatWindowsSidBytes(sid(1, [0]))).toBe('S-1-1-0');
    expect(formatWindowsSidBytes(sid(0xffff_ffff, [1]))).toBe('S-1-4294967295-1');
    expect(formatWindowsSidBytes(sid(0x1_0000_0000, [1]))).toBe('S-1-0x000100000000-1');
    expect(formatWindowsSidBytes(sid(5, [21, 100, 200, 3_000_000_000, 1001]))).toBe('S-1-5-21-100-200-3000000000-1001');
    expect(() => formatWindowsSidBytes(new Uint8Array([1, 1, 0, 0, 0, 0, 0, 5]))).toThrow(WindowsPrivateAclInvalidError);
  });

  test.skipIf(process.platform !== 'win32')('native Windows reads the private DACL after the notify writer replaces a shared file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rh-windows-acl-'));
    roots.push(root);
    const path = join(root, 'private.json');
    writeFileSync(path, '');
    const grant = spawnSync(join(process.env.SystemRoot!, 'System32', 'icacls.exe'), [path, '/grant', '*S-1-1-0:(R)']);
    expect(grant.status).toBe(0);
    writePrivateFile(path, JSON.stringify({ protocol: 1 }));

    await expect(readPrivateWindowsAclAsync('\\private.json')).rejects.toThrow(WindowsPrivateAclInvalidError);
    const acl = await readPrivateWindowsAclAsync(path);
    expect(acl).toEqual({
      current: expect.stringMatching(/^S-1(?:-\d+)+$/u),
      owner: acl.current,
      rules: [{ sid: acl.current, allowed: true, inherited: false, readsData: true }],
    });
  });
});
