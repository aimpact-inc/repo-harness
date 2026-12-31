import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error The Desktop scripts are plain JavaScript.
import { checkMacosMinimum, machoMinimum } from '../desktop/scripts/macos-minimum.mjs';

let app: string;
beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), 'rh-minimum-'));
  mkdirSync(join(app, 'Contents/MacOS'), { recursive: true });
  writeFileSync(join(app, 'Contents/Info.plist'), '<plist/>');
});
afterEach(() => rmSync(app, { recursive: true, force: true }));

/** A Mach-O file with one LC_UUID and then, unless null, its LC_BUILD_VERSION. */
function thin(minimum: [number, number, number?] | null): Buffer {
  const bytes = Buffer.alloc(32 + 24 + 24);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(minimum ? 2 : 1, 16);
  bytes.writeUInt32LE(0x1b, 32);
  bytes.writeUInt32LE(24, 36);
  if (minimum) {
    bytes.writeUInt32LE(0x32, 56);
    bytes.writeUInt32LE(24, 60);
    bytes.writeUInt32LE(1, 64);
    bytes.writeUInt32LE((minimum[0] << 16) | (minimum[1] << 8) | (minimum[2] ?? 0), 68);
    bytes.writeUInt32LE(26 << 16, 72); // the SDK, which must not count
  }
  return bytes;
}

function fat(...slices: Buffer[]): Buffer {
  const head = Buffer.alloc(8 + slices.length * 20);
  head.writeUInt32BE(0xcafebabe, 0);
  head.writeUInt32BE(slices.length, 4);
  let at = head.length;
  slices.forEach((slice, i) => {
    head.writeUInt32BE(at, 8 + i * 20 + 8);
    head.writeUInt32BE(slice.length, 8 + i * 20 + 12);
    at += slice.length;
  });
  return Buffer.concat([head, ...slices]);
}

const put = (name: string, bytes: Buffer) => writeFileSync(join(app, 'Contents/MacOS', name), bytes);

test('files at or below the declared version pass, whatever SDK built them', () => {
  put('app', thin([14, 0]));
  put('bun', thin([13, 0]));
  put('both', fat(thin([11, 0]), thin([14, 0])));
  expect(() => checkMacosMinimum(app, '14.0')).not.toThrow();
});

test('a newer file is refused by name, also as one slice of a universal file', () => {
  put('app', thin([14, 0]));
  put('late', thin([14, 2]));
  put('both', fat(thin([26, 0]), thin([11, 0])));
  expect(() => checkMacosMinimum(app, '14.0')).toThrow(/late \(14\.2\)/);
  expect(() => checkMacosMinimum(app, '14.0')).toThrow(/both \(26\.0\)/);
  put('late', thin([14, 0, 1]));
  put('both', thin([14, 0]));
  expect(() => checkMacosMinimum(app, '14.0')).toThrow(/late \(14\.0\.1\)/);
  expect(() => checkMacosMinimum(app, '14.0.1')).not.toThrow();
});

test('a Mach-O file without a version, and an app without a Mach-O file, are refused', () => {
  expect(() => checkMacosMinimum(app, '14.0')).toThrow('No Mach-O file');
  put('app', thin(null));
  expect(() => checkMacosMinimum(app, '14.0')).toThrow('no minimum macOS version');
});

test('a Java class file is not a universal file', () => {
  put('A.class', Buffer.from('cafebabe0000003400000000', 'hex'));
  expect(machoMinimum(join(app, 'Contents/MacOS/A.class'))).toBeNull();
});
