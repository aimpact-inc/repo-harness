import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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

test('Bun and the fonts carry their license texts, and the check does not take the list from the source directory', () => {
  write();
  expect(readFileSync(join(out, 'Bun-LICENSE-MIT.txt'), 'utf8')).toMatch(/has no copyright line[\s\S]+Permission is hereby granted, free of charge/);
  expect(readFileSync(join(out, 'Bun-LICENSE.md'), 'utf8')).toContain('Linked libraries');
  const index = JSON.parse(readFileSync(join(out, 'index.json'), 'utf8')) as { kind: string; name: string; files: string[] }[];
  const files = index.filter(entry => entry.kind === 'file').flatMap(entry => entry.files);
  expect([...files].sort()).toEqual(readdirSync(out).filter(name => /\.(txt|md)$/.test(name)).sort());
  // Every text that this repository keeps is in use.
  for (const name of readdirSync(join(import.meta.dir, '../desktop/licenses'))) if (name !== 'spdx') expect(files).toContain(name);
  for (const file of files) {
    const text = readFileSync(join(out, file), 'utf8');
    writeFileSync(join(out, file), 'Bun itself is MIT-licensed.\n');
    expect(() => checkLicenses(out, root), file).toThrow(file);
    writeFileSync(join(out, file), text);
  }
  expect(() => checkLicenses(out, root)).not.toThrow();
});

test('a license with AND needs each text, and a choice needs one', () => {
  const bare = (license: string) => install('bare', { license, optionalDependencies: { '@scope/native': '1' } });
  bare('MIT AND BSD-3-Clause');
  write();
  const both = readFileSync(join(out, 'npm/bare-1.0.0/LICENSE-MIT+BSD-3-Clause.txt'), 'utf8');
  expect(both).toContain('Permission is hereby granted, free of charge');
  expect(both).toContain('Redistributions in binary form');
  rmSync(out, { recursive: true });
  // The package ships the text of one of its two licenses.
  install('kubai-icons-nsh', { license: 'MIT AND Apache-2.0' }, { LICENSE: 'text' });
  write();
  expect(readFileSync(join(out, 'npm/kubai-icons-nsh-1.0.0/LICENSE'), 'utf8')).toBe('text');
  expect(readFileSync(join(out, 'npm/kubai-icons-nsh-1.0.0/LICENSE-MIT+Apache-2.0.txt'), 'utf8')).toContain('Version 2.0, January 2004');
  rmSync(out, { recursive: true });
  bare('LicenseRef-Unknown OR MIT');
  write();
  expect(() => checkLicenses(out, root)).not.toThrow();
  rmSync(out, { recursive: true });
  bare('MIT AND LicenseRef-Unknown');
  write();
  expect(() => checkLicenses(out, root)).toThrow('a license text for bare 1.0.0');
  rmSync(out, { recursive: true });
  // The number of files proves nothing: both hold the same license.
  const mit = readFileSync(join(import.meta.dir, '../desktop/licenses/spdx/MIT.txt'), 'utf8');
  install('bare', { license: '(Apache-2.0 OR MIT) AND BSD-3-Clause', optionalDependencies: { '@scope/native': '1' } }, { 'LICENSE-MIT': mit, 'LICENSE-BSD': mit });
  write();
  expect(readFileSync(join(out, 'npm/bare-1.0.0/LICENSE-BSD-3-Clause.txt'), 'utf8')).toContain('ships no text of BSD-3-Clause.');
  expect(() => checkLicenses(out, root)).not.toThrow();
  rmSync(out, { recursive: true });
  // The beginning of a text is not the text, and an exception is a part of the license.
  const apache = readFileSync(join(import.meta.dir, '../desktop/licenses/spdx/Apache-2.0.txt'), 'utf8');
  install('bare', { license: 'MIT AND Apache-2.0', optionalDependencies: { '@scope/native': '1' } }, { 'LICENSE-MIT': mit, 'LICENSE-APACHE': apache.slice(0, 200) });
  write();
  expect(readFileSync(join(out, 'npm/bare-1.0.0/LICENSE-Apache-2.0.txt'), 'utf8')).toContain('END OF TERMS AND CONDITIONS');
  rmSync(out, { recursive: true });
  install('bare', { license: 'Apache-2.0 WITH LLVM-exception', optionalDependencies: { '@scope/native': '1' } }, { 'LICENSE-MIT': '', 'LICENSE-APACHE': apache });
  write();
  expect(() => checkLicenses(out, root)).toThrow('a license text for bare 1.0.0 (Apache-2.0-WITH-LLVM-exception)');
  rmSync(out, { recursive: true });
  bare('MIT AND ISC');
  write();
  expect(() => checkLicenses(out, root)).toThrow('a license text for bare 1.0.0 (ISC)');
});

test('the pinned OAR runtime artifact carries its exact bundled dependency notice', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  manifest.devDependencies = { '@botiverse/oar': '0.161.0' };
  writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist/oar-process.js'), 'export {};');
  expect(write).toThrow('OAR process bundle or notice');
  rmSync(out, { recursive: true });
  const notice = '=== @botiverse/oar@0.161.0 (MIT) ===\n--- LICENSE ---\nlicense text\n';
  writeFileSync(join(root, 'dist/oar-process-NOTICE.txt'), notice);
  write();
  expect(readFileSync(join(out, 'OAR-PROCESS-NOTICE.txt'), 'utf8')).toBe(notice);
  expect(() => checkLicenses(out, root)).not.toThrow();
  writeFileSync(join(out, 'OAR-PROCESS-NOTICE.txt'), 'wrong');
  expect(() => checkLicenses(out, root)).toThrow('OAR-PROCESS-NOTICE.txt');
});
