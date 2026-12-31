import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error The Desktop scripts are plain JavaScript.
import { checkLicenses, npmPackages, writeLicenses } from '../desktop/scripts/licenses.mjs';

let root: string;
let out: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rh-licenses-'));
  out = join(root, 'licenses');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { 'kubai-icons-nsh': '1', bare: '1' }, optionalDependencies: { absent: '1' } }));
  install('kubai-icons-nsh', { license: 'MIT' }, { LICENSE: 'text', 'THIRD-PARTY-NOTICES.txt': 'text' });
  // Like archctx-contracts@0.22.0: a license name in the manifest, and no text.
  install('bare', { license: 'Apache-2.0', optionalDependencies: { '@scope/native': '1' } }, { 'NOTICE.md': 'notice' });
  install('@scope/native', { license: 'MIT' });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function install(name: string, manifest: object, files: Record<string, string> = {}): void {
  const dir = join(root, 'node_modules', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
}
const write = () => writeLicenses(out, root, npmPackages(root));

test('a package without a license text gets the standard text of its license', () => {
  write();
  expect(() => checkLicenses(out, root)).not.toThrow();
  const text = readFileSync(join(out, 'npm/bare-1.0.0/LICENSE-Apache-2.0.txt'), 'utf8');
  expect(text).toContain('bare 1.0.0 names the license "Apache-2.0" and ships no license text.');
  expect(text).toContain('Version 2.0, January 2004');
  expect(readFileSync(join(out, 'npm/bare-1.0.0/NOTICE.md'), 'utf8')).toBe('notice');
});

test('a license name without a known text is refused', () => {
  install('bare', { license: 'LicenseRef-Unknown' });
  write();
  expect(() => checkLicenses(out, root)).toThrow('a license text for bare 1.0.0 (LicenseRef-Unknown)');
});

test('an installed CLI package that the index does not list is refused', () => {
  write();
  install('@scope/late', { license: 'MIT' }, { LICENSE: 'text' });
  expect(() => checkLicenses(out, root)).toThrow('an entry for @scope/late 1.0.0');
});

test('a listed file that the archive lost is refused', () => {
  write();
  rmSync(join(out, 'npm/@scope+native-1.0.0/LICENSE-MIT.txt'));
  expect(() => checkLicenses(out, root)).toThrow('npm/@scope+native-1.0.0/LICENSE-MIT.txt');
});
