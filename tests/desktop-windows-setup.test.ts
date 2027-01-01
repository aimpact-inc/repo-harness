import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error The Desktop scripts are plain JavaScript.
import { compileWindowsSetup } from '../desktop/scripts/windows-setup.mjs';

let root: string;
let stage: string;
let name: string;
let compiler: string;
let script: string;
let output: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rh-setup-preview-'));
  stage = join(root, 'host');
  name = 'Repo Harness';
  compiler = join(root, 'pinned compiler', 'ISCC.exe');
  script = join(stage, name + '.iss');
  output = join(root, name + '-setup.exe');
  mkdirSync(join(stage, name, 'rh', 'bin'), { recursive: true });
  writeFileSync(join(stage, name, 'rh', 'bin', 'bun.exe'), 'synthetic runtime');
  writeFileSync(script, '[Files]\nSource: "Repo Harness\\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test('recompiles the generated script with the explicit compiler and staged runtime, not the premature installer', () => {
  writeFileSync(join(stage, name + '-setup.exe'), 'premature');
  const result = compileWindowsSetup({
    stage, scratch: root, name, compiler,
    run(cwd: string, ...cmd: string[]) {
      expect(cwd).toBe(stage);
      expect(cmd).toEqual([compiler, '/Q', '/O' + root, script]);
      expect(existsSync(join(stage, name, 'rh', 'bin', 'bun.exe'))).toBe(true);
      writeFileSync(output, 'synthetic installer');
    },
  });
  expect(result).toBe(output);
  expect(result).not.toBe(join(stage, name + '-setup.exe'));
});

test('requires a generated script and refuses a pre-existing preview artifact', () => {
  let calls = 0;
  const run = () => { calls++; };
  rmSync(script);
  expect(() => compileWindowsSetup({ stage, scratch: root, name, compiler, run })).toThrow('did not generate');
  writeFileSync(script, 'synthetic script');
  writeFileSync(output, 'old preview');
  expect(() => compileWindowsSetup({ stage, scratch: root, name, compiler, run })).toThrow('already exists');
  expect(calls).toBe(0);
});

test('propagates compiler failure and rejects missing or empty output', () => {
  const build = (run: () => void) => compileWindowsSetup({ stage, scratch: root, name, compiler, run });
  expect(() => build(() => { throw new Error('compiler failed'); })).toThrow('compiler failed');
  expect(() => build(() => {})).toThrow('non-empty installer');
  expect(() => build(() => writeFileSync(output, ''))).toThrow('non-empty installer');
});
