import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { run as runProcess, withTempRepo } from './helpers/repo-fixture';
const ROOT=join(import.meta.dir,'..');
function fixture(contractChecks: string[] = []) {
  const root=mkdtempSync(join(tmpdir(),'explicit-verify-'));
  mkdirSync(join(root,'tests'),{recursive:true}); mkdirSync(join(root,'scripts'));
  mkdirSync(join(root, 'tmp'));
  const scripts: Record<string, string> = { 'check:type': 'bun typecheck.ts', test: 'bun test' };
  for (const check of contractChecks) {
    const script = `${check.split(':').at(-1)}.ts`;
    scripts[check] = `bun ${script}`;
    writeFileSync(join(root, script), `require('fs').appendFileSync('commands.log', ${JSON.stringify(`${check}\n`)});`);
  }
  writeFileSync(join(root,'package.json'),JSON.stringify({scripts}));
  writeFileSync(join(root,'typecheck.ts'),"import { appendFileSync,existsSync } from 'fs'; appendFileSync('commands.log','typecheck\\n'); if(existsSync('bad-types'))process.exit(7);\n");
  writeFileSync(join(root,'tests/affected.test.ts'),"import { test,expect } from 'bun:test'; import {appendFileSync} from 'fs'; appendFileSync('commands.log','affected\\n'); test('real affected behavior',()=>expect(1+1).toBe(2));\n");
  return root;
}
function run(root: string, args: string[]) {
  return runProcess(process.execPath, [join(ROOT, 'src/cli/index.ts'), 'verify', ...args], root, {
    REPO_HARNESS_BUN_BIN: process.execPath,
    TMPDIR: join(root, 'tmp'),
  });
}
describe('explicit verification owner',()=>{
  test('runs typecheck plus only affected tests once without workflow artifacts',()=>{
    const root=fixture(['benchmark:harness']); try {
      const result=run(root,['--test','tests/affected.test.ts']); expect(result.status).toBe(0);
      expect(readFileSync(join(root,'commands.log'),'utf8')).toBe('typecheck\naffected\n');
      expect(existsSync(join(root, '.ai/harness'))).toBe(false);
      expect(existsSync(join(root, 'docs/architecture'))).toBe(false);
    } finally {rmSync(root,{recursive:true,force:true});}
  });
  test.each([false, true])('failed typecheck suppresses later checks with compact=%s', (compact) => {
    const root=fixture(['check:state-boundaries', 'check:cli-manifest']); try {
      writeFileSync(join(root,'bad-types'),'bad');
      const flags = compact ? ['--compact'] : [];
      const result=run(root,[...flags, '--test','tests/affected.test.ts']); expect(result.status).toBe(7);
      expect(readFileSync(join(root,'commands.log'),'utf8')).toBe('typecheck\n');
    } finally {rmSync(root,{recursive:true,force:true});}
  });

  test.each([false, true])('runs declared contract checks in order with compact=%s', (compact) => {
    const root = fixture(['check:cli-manifest', 'check:state-boundaries']);
    try {
      const result = run(root, [...(compact ? ['--compact'] : []), '--test', 'tests/affected.test.ts']);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(join(root, 'commands.log'), 'utf8')).toBe('typecheck\ncheck:state-boundaries\ncheck:cli-manifest\naffected\n');
      if (compact) {
        expect(result.stdout.trimEnd().split('\n')).toEqual([
          '[verify] OK check:type',
          '[verify] OK check:state-boundaries',
          '[verify] OK check:cli-manifest',
          '[verify] OK tests',
          '[verify] PASS',
        ]);
        expect(result.stderr).toBe('');
        expect(readdirSync(join(root, 'tmp'))).toEqual([]);
      } else {
        expect(result.stderr).toContain('real affected behavior');
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('compact verification skips undeclared contract checks', () => {
    const root = fixture();
    try {
      const result = run(root, ['--compact', '--test', 'tests/affected.test.ts']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trimEnd().split('\n')).toEqual(['[verify] OK check:type', '[verify] OK tests', '[verify] PASS']);
      expect(readFileSync(join(root, 'commands.log'), 'utf8')).toBe('typecheck\naffected\n');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test.each([
    ['short', ''],
    ['line limit', 'more\n'.repeat(100)],
    ['byte limit', `${'x'.repeat(5000)}\n`],
  ])('compact reports the failed test and bounds its %s log', (_, padding) => {
    const root = fixture();
    try {
      writeFileSync(join(root, 'failure-output'), `first output\n${padding}`);
      writeFileSync(join(root, 'tests/affected.test.ts'), `
        import { expect, test } from 'bun:test';
        import { readFileSync } from 'node:fs';
        test('affected failure', () => {
          process.stdout.write(readFileSync('failure-output', 'utf8'));
          process.stderr.write('last output\\n');
          expect(1).toBe(2);
        });
      `);
      const result = run(root, ['--compact', '--test', 'tests/affected.test.ts']);
      expect(result.status).toBe(1);
      expect(result.stdout.trimEnd()).toBe('[verify] OK check:type');
      const [failure, ...output] = result.stderr.trimEnd().split('\n');
      expect(failure).toBe('[verify] FAIL tests (exit 1)');
      if (padding) {
        const logPath = output.shift();
        expect(logPath).toContain(join(root, 'tmp', 'rh-verify.'));
        expect(output).not.toContain('first output');
      } else {
        expect(result.stderr).not.toContain('Full log');
        expect(output).toContain('first output');
      }
      expect(output).toContain('last output');
      expect(output.length).toBeLessThanOrEqual(80);
      expect(Buffer.byteLength(`${output.join('\n')}\n`)).toBeLessThanOrEqual(4096);
      expect(readdirSync(join(root, 'tmp'))).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test('base mode keeps the helper output and exit code without local checks',()=>{
    const root=fixture(); try {
      const args=['--base','missing-base'];
      const direct=runProcess('bash',[join(ROOT,'scripts/verify-sprint.sh'),...args],root,{REPO_HARNESS_BUN_BIN:process.execPath});
      const result=run(root,args);
      expect(result.status).toBe(direct.status);
      expect(result.stdout).toBe(direct.stdout);
      expect(result.stderr).toBe(direct.stderr);
      expect(existsSync(join(root,'commands.log'))).toBe(false);
    } finally {rmSync(root,{recursive:true,force:true});}
  });
  test('rejects compact mode with a base before running verification', () => {
    const root = fixture();
    try {
      const result = run(root, ['--compact', '--base', 'main']);
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe('verify: --compact and --base are mutually exclusive');
      expect(existsSync(join(root, 'commands.log'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test('rejects path escape and retired acceptance flags before executing commands',()=>{
    const root=fixture(); try {
      expect(run(root,['--test','../outside.test.ts']).status).not.toBe(0);
      expect(run(root,['--prepare-acceptance']).status).toBe(2);
    } finally {rmSync(root,{recursive:true,force:true});}
  });
  test('provider verification delegates only to the merge gate for the requested base', () => {
    withTempRepo('verify-provider-', (repo) => {
      const bun = join(repo, 'record-argv');
      writeFileSync(bun, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
      const scripts = join(ROOT, 'scripts');
      const result = runProcess('bash', [join(scripts, 'verify-sprint.sh'), '--base', 'origin/main'], repo, {
        REPO_HARNESS_BUN_BIN: bun,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim().split('\n')).toEqual([join(scripts, 'merge-gate.ts'), 'run', '--base', 'origin/main']);
    });
  });
});
