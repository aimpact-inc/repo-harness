import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  CODE_BOUNDARIES_RESULT_SCHEMA,
  DEFAULT_FORBIDDEN_IMPORT_FIX,
  describeCodeBoundaries,
  evaluateCodeBoundaries,
  isPureRootForbiddenSpecifier,
  readCodeBoundariesConfig,
  renderCodeBoundariesSummary,
  resolveRelativeImportPath,
  type CodeBoundariesConfig,
} from '../src/core/ci/code-boundaries';
import { RULES } from '../src/core/ci/rules';
import { decodeWorkflowPolicy, unknownPolicyKeys } from '../src/core/workflow/policy-schema';
import { runCodeBoundariesCheck } from '../src/effects/rules/code-boundaries';
import { tmpWorkspace } from './helpers/repo-fixture';

const ROOT = join(import.meta.dir, '..');
const workspaces: string[] = [];

afterAll(() => {
  for (const path of workspaces) rmSync(path, { recursive: true, force: true });
});

function writeFiles(repo: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(repo, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content);
  }
}

function createRepo(files: Record<string, string>): string {
  const repo = tmpWorkspace('code-boundaries');
  workspaces.push(repo);
  writeFiles(repo, files);
  return repo;
}

function runCli(cwd: string, args: string[]) {
  return spawnSync('bun', [join(ROOT, 'src/cli/index.ts'), 'rules', 'check', ...args], {
    cwd,
    encoding: 'utf8',
  });
}

describe('CodeBoundaries rule registry and config decoding', () => {
  test('registers CodeBoundaries in RULES and WORKFLOW_POLICY_KEYS', () => {
    expect(RULES.CodeBoundaries.id).toBe('CodeBoundaries');
    expect(Object.keys(RULES.CodeBoundaries.parameters).sort()).toEqual([
      'forbid_imports',
      'no_intra_layer_cycles',
      'pure_roots',
      'retired_paths',
    ]);
    expect(RULES.CodeBoundaries.repair).toContain('.ai/harness/policy.json#rules.CodeBoundaries');

    const policy = {
      rules: {
        CodeBoundaries: {
          enabled: true,
          pure_roots: ['src/core'],
          forbid_imports: [{ from: 'src/core', to: 'src/effects', fix: 'use port' }],
          no_intra_layer_cycles: ['src/core'],
          retired_paths: ['src/legacy'],
        },
      },
    };
    expect(unknownPolicyKeys(policy)).toEqual([]);
    expect(unknownPolicyKeys({
      rules: { CodeBoundaries: { ...policy.rules.CodeBoundaries, extra_flag: true } },
    })).toEqual(['rules.CodeBoundaries.extra_flag']);
  });

  test('decodes absent, disabled, and normalized valid configurations', () => {
    expect(readCodeBoundariesConfig(decodeWorkflowPolicy(null))).toEqual({ status: 'absent' });
    expect(readCodeBoundariesConfig(decodeWorkflowPolicy('{}'))).toEqual({ status: 'absent' });
    expect(readCodeBoundariesConfig(decodeWorkflowPolicy(JSON.stringify({
      rules: { CodeBoundaries: { enabled: false } },
    })))).toEqual({
      status: 'present',
      config: {
        enabled: false,
        pure_roots: [],
        forbid_imports: [],
        no_intra_layer_cycles: [],
        retired_paths: [],
      },
    });

    const decoded = readCodeBoundariesConfig(decodeWorkflowPolicy(JSON.stringify({
      rules: {
        CodeBoundaries: {
          enabled: true,
          pure_roots: ['src/core/'],
          forbid_imports: [
            { from: 'src/core/', to: 'src/effects/', fix: 'pass through effect adapter' },
            { from: 'src/ui', to: 'node:fs' },
            { from: 'src/ui', to: 'bun:sqlite' },
            { from: 'src/ui', to: '@scope/pkg/sub' },
          ],
          no_intra_layer_cycles: ['src/core/'],
          retired_paths: ['src/legacy/'],
        },
      },
    })));
    expect(decoded).toEqual({
      status: 'present',
      config: {
        enabled: true,
        pure_roots: ['src/core'],
        forbid_imports: [
          { from: 'src/core', to: 'src/effects', fix: 'pass through effect adapter' },
          { from: 'src/ui', to: 'node:fs' },
          { from: 'src/ui', to: 'bun:sqlite' },
          { from: 'src/ui', to: '@scope/pkg/sub' },
        ],
        no_intra_layer_cycles: ['src/core'],
        retired_paths: ['src/legacy'],
      },
    });
  });

  test('rejects malformed rules.CodeBoundaries shapes fail-closed', () => {
    const invalidCases: Array<{ name: string; raw: string }> = [
      { name: 'non-object root', raw: '[]' },
      { name: 'non-object rules', raw: JSON.stringify({ rules: 'bad' }) },
      { name: 'non-object CodeBoundaries', raw: JSON.stringify({ rules: { CodeBoundaries: true } }) },
      { name: 'unknown top-level key', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, bogus: 1 } } }) },
      { name: 'missing enabled', raw: JSON.stringify({ rules: { CodeBoundaries: { pure_roots: ['src/core'] } } }) },
      { name: 'non-boolean enabled', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: 'yes' } } }) },
      { name: 'parent traversal in pure_roots', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['../outside'] } } }) },
      { name: 'nested parent traversal in retired_paths', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, retired_paths: ['src/../old'] } } }) },
      { name: 'dot segment in pure_roots', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['./src/core'] } } }) },
      { name: 'absolute POSIX path', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['/etc/passwd'] } } }) },
      { name: 'Windows backslash path', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src\\core'] } } }) },
      { name: 'glob wildcard in path', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src/core/**'] } } }) },
      { name: 'duplicate path entry', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src/core', 'src/core/'] } } }) },
      { name: 'forbid_imports unknown key', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, forbid_imports: [{ from: 'src/a', to: 'src/b', reason: 'nope' }] } } }) },
      { name: 'forbid_imports missing to', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, forbid_imports: [{ from: 'src/a' }] } } }) },
      { name: 'forbid_imports traversal in to', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, forbid_imports: [{ from: 'src/a', to: '../secret' }] } } }) },
      { name: 'forbid_imports protocol traversal', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, forbid_imports: [{ from: 'src/a', to: 'node:../fs' }] } } }) },
      { name: 'forbid_imports Windows drive in to', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, forbid_imports: [{ from: 'src/a', to: 'C:/secret' }] } } }) },
      { name: 'forbid_imports multiline fix', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: true, forbid_imports: [{ from: 'src/a', to: 'src/b', fix: 'line1\nline2' }] } } }) },
      { name: 'invalid config even when enabled is false', raw: JSON.stringify({ rules: { CodeBoundaries: { enabled: false, pure_roots: ['../escape'] } } }) },
    ];

    for (const item of invalidCases) {
      const read = readCodeBoundariesConfig(decodeWorkflowPolicy(item.raw));
      expect(read.status, item.name).toBe('invalid');
    }
  });
});

describe('CodeBoundaries pure evaluation', () => {
  const BASE_CONFIG: CodeBoundariesConfig = {
    enabled: true,
    pure_roots: ['src/core'],
    forbid_imports: [
      { from: 'src/core', to: 'src/effects', fix: 'inject an effect port instead' },
      { from: 'src/ui', to: 'lodash' },
    ],
    no_intra_layer_cycles: ['src/core'],
    retired_paths: ['src/legacy'],
  };

  test('evaluates pure_roots runtime I/O imports, process sinks, forbid_imports, cycles, and retired paths', () => {
    const result = evaluateCodeBoundaries(BASE_CONFIG, {
      files: [
        'src/core/alpha/a.ts',
        'src/core/beta/b.ts',
        'src/core/util.ts',
        'src/core-utils/helper.ts',
        'src/ui/view.ts',
      ],
      imports: [
        // Forbidden runtime I/O in pure_roots
        { file: 'src/core/util.ts', specifier: 'node:fs/promises', resolved_path: null, line: 1 },
        { file: 'src/core/util.ts', specifier: 'bun:sqlite', resolved_path: null, line: 2 },
        // Allowed in non-pure root with shared string prefix
        { file: 'src/core-utils/helper.ts', specifier: 'node:fs', resolved_path: null, line: 1 },
        // Allowed non-I/O bare module in pure root
        { file: 'src/core/util.ts', specifier: 'fs-extra', resolved_path: null, line: 3 },
        // Forbidden relative import with custom fix
        { file: 'src/core/util.ts', specifier: '../effects/db', resolved_path: 'src/effects/db.ts', line: 4 },
        // Forbidden bare import with default fix
        { file: 'src/ui/view.ts', specifier: 'lodash/debounce', resolved_path: null, line: 2 },
        // Non-matching bare package prefix (lodash-es != lodash)
        { file: 'src/ui/view.ts', specifier: 'lodash-es', resolved_path: null, line: 3 },
        // Intra-layer mutual cycle alpha <-> beta
        { file: 'src/core/alpha/a.ts', specifier: '../beta/b', resolved_path: 'src/core/beta/b.ts', line: 1 },
        { file: 'src/core/beta/b.ts', specifier: '../alpha/a', resolved_path: 'src/core/alpha/a.ts', line: 2 },
      ],
      process_calls: [
        { file: 'src/core/util.ts', sink: 'Bun.spawn', line: 10 },
        { file: 'src/core/util.ts', sink: 'execSync', line: 11 },
        // Outside pure_roots: ignored
        { file: 'src/core-utils/helper.ts', sink: 'Bun.spawn', line: 5 },
      ],
      existing_retired_paths: ['src/legacy'],
    });

    expect(result.schema).toBe(CODE_BOUNDARIES_RESULT_SCHEMA);
    expect(result.status).toBe('violation');
    expect(result.checked_files).toBe(5);
    expect(result.violations.map((v) => ({ code: v.code, file: v.file, line: v.line }))).toEqual([
      { code: 'INTRA_LAYER_CYCLE', file: 'src/core/alpha/a.ts', line: 1 },
      { code: 'PURE_ROOT_FORBIDDEN_IMPORT', file: 'src/core/util.ts', line: 1 },
      { code: 'PURE_ROOT_FORBIDDEN_IMPORT', file: 'src/core/util.ts', line: 2 },
      { code: 'FORBIDDEN_IMPORT', file: 'src/core/util.ts', line: 4 },
      { code: 'PURE_ROOT_FORBIDDEN_IMPORT', file: 'src/core/util.ts', line: 10 },
      { code: 'PURE_ROOT_FORBIDDEN_IMPORT', file: 'src/core/util.ts', line: 11 },
      { code: 'RETIRED_PATH_PRESENT', file: 'src/legacy', line: null },
      { code: 'FORBIDDEN_IMPORT', file: 'src/ui/view.ts', line: 2 },
    ]);

    const cycle = result.violations.find((v) => v.code === 'INTRA_LAYER_CYCLE')!;
    expect(cycle.reason).toContain('src/core/alpha <-> src/core/beta');
    expect(cycle.reason).toContain('src/core/alpha/a.ts:1 imports ../beta/b');
    expect(cycle.reason).toContain('src/core/beta/b.ts:2 imports ../alpha/a');

    const customFix = result.violations.find((v) => v.code === 'FORBIDDEN_IMPORT' && v.file === 'src/core/util.ts')!;
    expect(customFix.fix).toBe('inject an effect port instead');

    const defaultFix = result.violations.find((v) => v.code === 'FORBIDDEN_IMPORT' && v.file === 'src/ui/view.ts')!;
    expect(defaultFix.fix).toBe(DEFAULT_FORBIDDEN_IMPORT_FIX);

    const lines = describeCodeBoundaries(result);
    expect(lines[0]).toContain('[CodeBoundaries] violation:');
    expect(lines.some((line) => line.includes('FORBIDDEN_IMPORT src/ui/view.ts:2') && line.includes(`Fix: ${DEFAULT_FORBIDDEN_IMPORT_FIX}`))).toBe(true);
    expect(lines.at(-1)).toBe(`[CodeBoundaries] ${RULES.CodeBoundaries.repair}`);
  });

  test('resolves TypeScript ESM .js imports and directory barrels cleanly', () => {
    const known = new Set([
      'src/core/a.ts',
      'src/effects/db.ts',
      'src/core/beta/index.ts',
      'effects/port.d.ts',
      'effects/port.mts',
      'effects/esm.mjs',
      'effects/esm.d.mts',
      'effects/cjs.cjs',
      'effects/cjs.d.cts',
      'effects/comp.jsx',
      'effects/comp.tsx',
    ]);
    expect(resolveRelativeImportPath('src/core/a.ts', '../effects/db.js', known)).toBe('src/effects/db.ts');
    expect(resolveRelativeImportPath('src/core/a.ts', '../effects/db', known)).toBe('src/effects/db.ts');
    expect(resolveRelativeImportPath('src/core/a.ts', './beta', known)).toBe('src/core/beta/index.ts');
    expect(resolveRelativeImportPath('src/core/a.ts', '../../../outside', known)).toBeNull();
    expect(resolveRelativeImportPath('src/core/a.ts', '../effects/missing.mjs', known, 'dynamic-import')).toBeNull();
    expect(resolveRelativeImportPath('src/core/a.ts', 'node:fs', known)).toBeNull();
    // Type-only references probe TS extension companions before exact JS filenames; runtime references keep exact-file precedence.
    expect(resolveRelativeImportPath('src/main.ts', '../effects/port.js', known, 'type-import')).toBe('effects/port.d.ts');
    expect(resolveRelativeImportPath('src/main.ts', '../effects/port.js', known, 'import-statement')).toBe('effects/port.mts');
    expect(resolveRelativeImportPath('src/main.mts', '../effects/esm.mjs', known, 'type-import')).toBe('effects/esm.d.mts');
    expect(resolveRelativeImportPath('src/main.mts', '../effects/esm.mjs', known, 'import-statement')).toBe('effects/esm.mjs');
    expect(resolveRelativeImportPath('src/main.cts', '../effects/cjs.cjs', known, 'type-import')).toBe('effects/cjs.d.cts');
    expect(resolveRelativeImportPath('src/main.cts', '../effects/cjs.cjs', known, 'import-statement')).toBe('effects/cjs.cjs');
    expect(resolveRelativeImportPath('src/main.tsx', '../effects/comp.jsx', known, 'type-import')).toBe('effects/comp.tsx');
    expect(resolveRelativeImportPath('src/main.tsx', '../effects/comp.jsx', known, 'import-statement')).toBe('effects/comp.jsx');
  });

  test('passes when layer edges are acyclic and returns skipped when disabled', () => {
    const clean = evaluateCodeBoundaries(BASE_CONFIG, {
      files: ['src/core/alpha/a.ts', 'src/core/beta/b.ts'],
      imports: [
        { file: 'src/core/alpha/a.ts', specifier: '../beta/b', resolved_path: 'src/core/beta/b.ts', line: 1 },
      ],
      process_calls: [],
      existing_retired_paths: [],
    });
    expect(clean.status).toBe('pass');
    expect(clean.violations).toEqual([]);

    const disabled = evaluateCodeBoundaries({ ...BASE_CONFIG, enabled: false }, {
      files: [],
      imports: [],
      process_calls: [],
      existing_retired_paths: ['src/legacy'],
    });
    expect(disabled.status).toBe('skipped');
  });
});

describe('CodeBoundaries CLI and effect scanner integration', () => {
  const POLICY = {
    rules: {
      CodeBoundaries: {
        enabled: true,
        pure_roots: ['src/core'],
        forbid_imports: [
          { from: 'src/core', to: 'src/effects', fix: 'pass data through a pure interface' },
          { from: 'src/ui', to: 'commander' },
        ],
        no_intra_layer_cycles: ['src/core'],
        retired_paths: ['src/legacy'],
      },
    },
  };

  test('exits 0 on a clean downstream repo and avoids false positives on regex/method/comments/ignored dirs', () => {
    const repo = createRepo({
      '.ai/harness/policy.json': JSON.stringify(POLICY, null, 2),
      'src/core/alpha/a.ts': [
        "import { helper } from '../beta/b.js';",
        'export interface Runner { exec(cmd: string): string; }',
        'export class Matcher {',
        '  exec(input: string): string | null {',
        '    // Bun.spawn("ignored in comment")',
        '    const text = "execSync(ignored in string)";',
        '    const tpl = `Bun.$ ignored in template`;',
        '    const match = /^([a-z]+)$/.exec(input);',
        '    return match ? `${helper(match[1]!)}:${text.length}:${tpl.length}` : null;',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/core/beta/b.ts': 'export const helper = (v: string) => v.toUpperCase();\n',
      'src/effects/db.ts': "import { readFileSync } from 'node:fs';\nexport const read = (p: string) => readFileSync(p, 'utf8');\n",
      'src/ui/app.tsx': 'export const App = () => <main>ok</main>;\n',
      // Ignored directories must not be scanned even inside pure_roots.
      'src/core/node_modules/bad/index.js': "import fs from 'node:fs'; export { fs };\n",
      'src/core/dist/out.js': "import fs from 'node:fs'; export { fs };\n",
    });

    const human = runCli(repo, ['CodeBoundaries']);
    expect(human.status).toBe(0);
    expect(human.stdout).toContain('[CodeBoundaries] pass:');

    const jsonRun = runCli(ROOT, ['CodeBoundaries', '--repo', repo, '--json']);
    expect(jsonRun.status).toBe(0);
    expect(JSON.parse(jsonRun.stdout.trim())).toEqual({
      schema: CODE_BOUNDARIES_RESULT_SCHEMA,
      rule: 'CodeBoundaries',
      status: 'pass',
      checked_files: 3,
      violations: [],
      error: null,
    });
  });

  test('exits 1 naming violation code, file, and Fix: text for all four violation classes', () => {
    const repo = createRepo({
      '.ai/harness/policy.json': JSON.stringify(POLICY, null, 2),
      'src/core/alpha/a.ts': [
        "import { b } from '../beta';",
        "import fs from 'node:fs';",
        "import type { Db } from '../../effects/db';",
        "export async function load() { return await import('bun:sqlite'); }",
        'export function run(db: Db) {',
        '  Bun.spawn(["echo", "hi"]);',
        '  const out = Bun.$`echo ${b}`;',
        '  return [fs, db, out];',
        '}',
        '',
      ].join('\n'),
      'src/core/beta/index.ts': [
        "import { run } from '../alpha/a';",
        'export const b = typeof run;',
        '',
      ].join('\n'),
      'src/effects/db.ts': 'export interface Db { readonly ok: true }\n',
      'src/ui/cli.ts': "import { Command } from 'commander';\nexport const cmd = new Command();\n",
      'src/legacy/old.ts': 'export const deprecated = true;\n',
    });

    const human = runCli(repo, ['CodeBoundaries']);
    expect(human.status).toBe(1);
    expect(human.stdout).toContain('[CodeBoundaries] PURE_ROOT_FORBIDDEN_IMPORT src/core/alpha/a.ts:2');
    expect(human.stdout).toContain('[CodeBoundaries] PURE_ROOT_FORBIDDEN_IMPORT src/core/alpha/a.ts:4');
    expect(human.stdout).toContain('[CodeBoundaries] PURE_ROOT_FORBIDDEN_IMPORT src/core/alpha/a.ts:6');
    expect(human.stdout).toContain('[CodeBoundaries] PURE_ROOT_FORBIDDEN_IMPORT src/core/alpha/a.ts:7');
    expect(human.stdout).toContain('[CodeBoundaries] FORBIDDEN_IMPORT src/core/alpha/a.ts:3');
    expect(human.stdout).toContain('Fix: pass data through a pure interface');
    expect(human.stdout).toContain('[CodeBoundaries] FORBIDDEN_IMPORT src/ui/cli.ts:1');
    expect(human.stdout).toContain(`Fix: ${DEFAULT_FORBIDDEN_IMPORT_FIX}`);
    expect(human.stdout).toContain('[CodeBoundaries] INTRA_LAYER_CYCLE src/core/alpha/a.ts:1');
    expect(human.stdout).toContain('src/core/alpha <-> src/core/beta');
    expect(human.stdout).toContain('[CodeBoundaries] RETIRED_PATH_PRESENT src/legacy');
    expect(human.stdout).toContain('Fix:');

    const jsonRun = runCli(repo, ['CodeBoundaries', '--json']);
    expect(jsonRun.status).toBe(1);
    const parsed = JSON.parse(jsonRun.stdout.trim());
    expect(parsed.schema).toBe(CODE_BOUNDARIES_RESULT_SCHEMA);
    expect(parsed.status).toBe('violation');
    const codes = new Set(parsed.violations.map((v: { code: string }) => v.code));
    expect(codes).toEqual(new Set([
      'PURE_ROOT_FORBIDDEN_IMPORT',
      'FORBIDDEN_IMPORT',
      'INTRA_LAYER_CYCLE',
      'RETIRED_PATH_PRESENT',
    ]));
  });

  test('exits 0 with status skipped when rules.CodeBoundaries is absent or disabled', () => {
    const noPolicy = createRepo({ 'src/core/a.ts': "import fs from 'node:fs'; export { fs };\n" });
    const noRule = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ documentation: { language: 'en' } }),
      'src/core/a.ts': "import fs from 'node:fs'; export { fs };\n",
    });
    const disabled = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: false, pure_roots: ['src/core'] } } }),
      'src/core/a.ts': "import fs from 'node:fs'; export { fs };\n",
    });

    for (const repo of [noPolicy, noRule, disabled]) {
      const run = runCli(repo, ['CodeBoundaries', '--json']);
      expect(run.status).toBe(0);
      expect(JSON.parse(run.stdout.trim())).toMatchObject({
        schema: CODE_BOUNDARIES_RESULT_SCHEMA,
        status: 'skipped',
        checked_files: 0,
        violations: [],
        error: null,
      });
    }
  });

  test('exits 2 with status error on malformed rules.CodeBoundaries, invalid JSON, or missing repo', () => {
    const unknownField = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: { CodeBoundaries: { enabled: true, unknown_key: [] } },
      }),
    });
    const traversal = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: { CodeBoundaries: { enabled: true, pure_roots: ['../outside'] } },
      }),
    });
    const badJson = createRepo({
      '.ai/harness/policy.json': '{ not valid json',
    });

    for (const repo of [unknownField, traversal, badJson]) {
      const run = runCli(repo, ['CodeBoundaries', '--json']);
      expect(run.status).toBe(2);
      const parsed = JSON.parse(run.stdout.trim());
      expect(parsed).toMatchObject({
        schema: CODE_BOUNDARIES_RESULT_SCHEMA,
        status: 'error',
        checked_files: null,
        violations: [],
        error: { code: 'policy_invalid' },
      });
    }

    const missingRepo = runCodeBoundariesCheck({ cwd: join(unknownField, 'does-not-exist') });
    expect(missingRepo.result.status).toBe('error');
    expect(missingRepo.result.error?.code).toBe('repository_unavailable');

    // Converting --base to optional for CodeBoundaries keeps --base required (exit 1) for TestBudget and AdrContract.
    const testBudgetNoBase = runCli(unknownField, ['TestBudget', '--head', 'HEAD']);
    expect(testBudgetNoBase.status).toBe(1);
    expect(testBudgetNoBase.stderr).toContain("required option '--base <rev>' not specified");

    const adrNoBase = runCli(unknownField, ['AdrContract']);
    expect(adrNoBase.status).toBe(1);
    expect(adrNoBase.stderr).toContain("required option '--base <rev>' not specified");
  });

  test('recognizes Bun exports/aliases, optional/bracket/paren/TS-generic calls, and ignores locally shadowed helpers', () => {
    const repo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src/core'] } } }),
      'src/core/run.ts': [
        'import { $, $ as sh, spawn as sp, spawnSync as sps } from "bun";',
        'import * as b from "bun";',
        'export async function runAll() {',
        '  await $`echo ok`;',
        '  await sh`echo ok`;',
        '  sp(["ls"]);',
        '  sps(["ls"]);',
        '  b.spawn(["ls"]);',
        '  b["$"]`echo`;',
        '  Bun.spawn?.<string>(["ls"]);',
        '  Bun["spawnSync"](["ls"]);',
        '  (Bun.spawn)(["ls"]);',
        '  (0, Bun.spawn!<string>)(["ls"]);',
        '  new (Deno["Command"]!)("ls");',
        '  new Deno.Command<string>("ls");',
        '  exec("ls")',
        '  { const afterBlock = 1; void afterBlock; }',
        '}',
        '',
      ].join('\n'),
      'src/core/local-pure.ts': [
        'const obj = { spawn: 1 }; void obj;',
        'export const pureCall = () => spawn(1);',
        'function spawn(x: number) { return x + 1; }',
        'export const paramShadow = (execSync: (s: string) => number) => execSync("ok");',
        'export const constShadow = () => { const spawn = () => 42; return spawn(); };',
        'export const loopShadow = (fns: Array<() => void>, ok: boolean) => { for (const spawn of fns) if (ok) spawn(); else spawn(); };',
        'export default function exec(v: string) { return v.trim(); }',
        'export const defaultSelf = exec("ok");',
        '',
      ].join('\n'),
    });

    const run = runCli(repo, ['CodeBoundaries', '--json']);
    expect(run.status).toBe(1);
    const parsed = JSON.parse(run.stdout.trim());
    expect(parsed.status).toBe('violation');
    expect(parsed.violations.every((v: { file: string }) => v.file === 'src/core/run.ts')).toBe(true);
    const sinks = parsed.violations.map((v: { line: number | null; reason: string }) => [v.line, v.reason.match(/sink "([^"]+)"/)?.[1]]);
    expect(sinks).toEqual([
      [1, 'Bun.$'],
      [1, 'Bun.spawn'],
      [1, 'Bun.spawnSync'],
      [8, 'Bun.spawn'],
      [9, 'Bun.$'],
      [10, 'Bun.spawn'],
      [11, 'Bun.spawnSync'],
      [12, 'Bun.spawn'],
      [13, 'Bun.spawn'],
      [14, 'Deno.Command'],
      [15, 'Deno.Command'],
      [16, 'exec'],
    ]);
  });

  test('ignores JSX text and control-flow regexes while catching JSX expressions and escaped TS type imports', () => {
    const repo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            pure_roots: ['src/core'],
            forbid_imports: [{ from: 'src/core', to: 'src/effects' }],
          },
        },
      }),
      'src/core/example.tsx': 'export const Example = () => <code>Bun.spawn()</code>;\n',
      'src/core/tag.tsx': [
        'export const Local = ({ Bun }: { Bun: { spawn: () => null } }) => <Bun.spawn />;',
        'export const intrinsic = <spawn cmd="ls" />;',
        'export const Tag = () => <Bun.spawn cmd={["echo", "ok"]} />;',
        '',
      ].join('\n'),
      'src/core/regex.ts': 'export const ok = (x: boolean, y: string) => { if (x) /Bun.spawn()/.test(y); while (false) /execSync()/.test(y); };\n',
      'src/core/apo.tsx': "export const Apo = (cond: boolean) => <p>don't {cond ? <code>Bun.spawn()</code> : <span>{Bun.spawn(['ls'])}</span>}</p>;\n",
      'src/core/escaped.tsx': [
        "export const Label = () => <p>don't</p>;",
        'import type { X } from "..\\u002feffects\\x2fdb";',
        'export type { Y } from "..\\u{2f}effects/db";',
        'export type Z = import("..\\u002feffects/db").X;',
        'export type W = X | Y | Z;',
        '',
      ].join('\n'),
      'src/effects/db.ts': 'export interface X { a: 1 }\nexport interface Y { b: 2 }\n',
    });

    const run = runCli(repo, ['CodeBoundaries', '--json']);
    expect(run.status).toBe(1);
    const parsed = JSON.parse(run.stdout.trim());
    expect(parsed.violations.map((v: { code: string; file: string; line: number | null }) => ({
      code: v.code,
      file: v.file,
      line: v.line,
    }))).toEqual([
      { code: 'PURE_ROOT_FORBIDDEN_IMPORT', file: 'src/core/apo.tsx', line: 1 },
      { code: 'FORBIDDEN_IMPORT', file: 'src/core/escaped.tsx', line: 2 },
      { code: 'FORBIDDEN_IMPORT', file: 'src/core/escaped.tsx', line: 3 },
      { code: 'FORBIDDEN_IMPORT', file: 'src/core/escaped.tsx', line: 4 },
      { code: 'PURE_ROOT_FORBIDDEN_IMPORT', file: 'src/core/tag.tsx', line: 3 },
    ]);
  });

  test('resolves relative imports against checkout candidates by importer and kind (CJS, exact .js, sibling vs index, JSON, package.json main)', () => {
    const repo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            pure_roots: ['src/service'],
            forbid_imports: [
              { from: 'src/client', to: 'src/service/db.js' },
              { from: 'src/client', to: 'src/service/cfg.json' },
              { from: 'src/client', to: 'src/service/pkg/entry.cjs' },
              { from: 'src/ts-client', to: 'src/other/db.ts' },
              { from: 'src/ts-client', to: 'src/other/foo/index.ts' },
              { from: 'src/dir-client', to: 'src/other/foo/index.ts' },
            ],
          },
        },
      }),
      'src/client/a.cjs': 'module.exports = [require("../service/db"), require("../service/cfg"), require("../service/pkg")];\n',
      'src/dir-client/d.ts': 'import dirFoo from "../other/foo/";\nexport { dirFoo };\n',
      'src/service/db.js': 'module.exports = 1;\n',
      'src/service/db.ts': 'export const db = 1;\n',
      'src/service/cfg.json': '{"ok":true}\n',
      'src/service/pkg/package.json': '{"main":"./entry"}\n',
      'src/service/pkg/entry.cjs': 'module.exports = 2;\n',
      // Exact existing .js wins over .ts rewrite; sibling foo.js wins over foo/index.ts even outside policy roots.
      'src/ts-client/clean.ts': 'import db from "../other/db.js";\nimport foo from "../other/foo";\nexport { db, foo };\n',
      'src/other/db.js': 'export default 1;\n',
      'src/other/db.ts': 'export default 2;\n',
      'src/other/foo.js': 'export default 3;\n',
      'src/other/foo/index.ts': 'export default 4;\n',
    });

    const run = runCli(repo, ['CodeBoundaries', '--json']);
    expect(run.status).toBe(1);
    const parsed = JSON.parse(run.stdout.trim());
    expect(parsed.violations.map((v: { file: string; reason: string }) => [v.file, v.reason])).toEqual([
      ['src/client/a.cjs', expect.stringContaining('resolves to "src/service/cfg.json"')],
      ['src/client/a.cjs', expect.stringContaining('resolves to "src/service/db.js"')],
      ['src/client/a.cjs', expect.stringContaining('resolves to "src/service/pkg/entry.cjs"')],
      ['src/dir-client/d.ts', expect.stringContaining('resolves to "src/other/foo/index.ts"')],
    ]);
  });

  test('applies .gitignore, excludes explicit dist/node_modules roots and symlink ancestors, and reports retired symlink leaf', () => {
    const repo = createRepo({
      '.gitignore': '/src/core/.generated/\n',
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            pure_roots: ['src/core', 'dist/sub', 'node_modules/pkg', 'src/anc-link/core'],
            retired_paths: ['src/retired-link', 'src/anc-link/target.ts'],
          },
        },
      }),
      'src/core/.generated/out.js': 'Bun.spawn(["echo", "ok"]);\n',
      'src/core/clean.ts': 'export const ok = 1;\n',
      'dist/sub/bad.js': 'Bun.spawn(["echo"]);\n',
      'node_modules/pkg/bad.js': 'Bun.spawn(["echo"]);\n',
    });
    expect(spawnSync('git', ['-C', repo, 'init', '-q']).status).toBe(0);

    const outside = createRepo({ 'target.ts': 'export const x = 1;\n', 'core/bad.ts': 'Bun.spawn(["ls"]);\n' });
    symlinkSync(outside, join(repo, 'src/anc-link'));
    symlinkSync(join(outside, 'target.ts'), join(repo, 'src/retired-link'));

    const run = runCli(repo, ['CodeBoundaries', '--json']);
    expect(run.status).toBe(1);
    const parsed = JSON.parse(run.stdout.trim());
    expect(parsed.violations.map((v: { code: string; file: string }) => ({ code: v.code, file: v.file }))).toEqual([
      { code: 'RETIRED_PATH_PRESENT', file: 'src/retired-link' },
    ]);
  });

  test('uses JSX-capable JS loader and drops synthetic react runtime imports in Preact checkouts while catching explicit react imports', () => {
    const preactRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: { CodeBoundaries: { enabled: true, forbid_imports: [{ from: 'src/ui', to: 'react' }] } },
      }),
      'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'preact' } }),
      'src/ui/App.tsx': 'export const App = () => <main>ok</main>;\n',
      'src/ui/Card.js': 'export const Card = () => <div>ok</div>;\n',
    });
    const cleanRun = runCli(preactRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', checked_files: 2, violations: [] });

    writeFiles(preactRepo, { 'src/ui/Explicit.tsx': 'import React from "react";\nexport const Explicit = () => <main>{String(Boolean(React))}</main>;\n' });
    const explicitRun = runCli(preactRepo, ['CodeBoundaries', '--json']);
    expect(explicitRun.status).toBe(1);
    const parsed = JSON.parse(explicitRun.stdout.trim());
    expect(parsed.violations).toHaveLength(1);
    expect(parsed.violations[0]).toMatchObject({ code: 'FORBIDDEN_IMPORT', file: 'src/ui/Explicit.tsx', line: 1 });
  });

  test('matches pure_roots runtime builtins by exact membership and escapes control chars and Markdown delimiters in reports', () => {
    expect(isPureRootForbiddenSpecifier('process/browser')).toBe(false);
    expect(isPureRootForbiddenSpecifier('fs/promises')).toBe(true);
    expect(isPureRootForbiddenSpecifier('node:fs/promises')).toBe(true);
    expect(isPureRootForbiddenSpecifier('bun:sqlite')).toBe(true);
    expect(isPureRootForbiddenSpecifier('bun:sqlite/extra')).toBe(false);

    const evaluated = evaluateCodeBoundaries(
      {
        enabled: true,
        pure_roots: ['src/core'],
        forbid_imports: [{ from: 'src/ui', to: 'evil' }],
        no_intra_layer_cycles: [],
        retired_paths: [],
      },
      {
        files: ['src/core/shim.ts', 'src/ui/a|b`c.ts'],
        imports: [
          { file: 'src/core/shim.ts', specifier: 'process/browser', resolved_path: null, line: 1 },
          { file: 'src/ui/a|b`c.ts', specifier: 'evil/x\n::notice::spoof', resolved_path: null, line: 2 },
        ],
        process_calls: [],
        existing_retired_paths: [],
      },
    );
    expect(evaluated.status).toBe('violation');
    expect(evaluated.violations).toHaveLength(1);

    const humanLines = describeCodeBoundaries(evaluated);
    expect(humanLines.every((line) => !/[\r\n]/.test(line))).toBe(true);
    expect(humanLines.some((line) => line.includes('\\n::notice::spoof'))).toBe(true);

    const summary = renderCodeBoundariesSummary(evaluated);
    const dataRow = summary.split('\n').find((line) => line.startsWith('| FORBIDDEN_IMPORT |'))!;
    expect(dataRow).toBeDefined();
    expect(dataRow).toContain('src/ui/a\\|b\\`c.ts:2');
    expect(dataRow).toContain('\\n::notice::spoof');
    expect(summary).not.toContain('\n::notice::spoof');
  });

  test('reads division after a non-null assertion as an operator, not as the start of a regex', () => {
    const repo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src/core'] } } }),
      'src/core/ratio.ts': [
        'export const ratio = (a: number | null, b: number) => a! / b;',
        'export const load = () => import("node:fs"); // a / b',
        '',
      ].join('\n'),
    });
    const run = runCli(repo, ['CodeBoundaries', '--json']);
    expect(run.status).toBe(1);
    expect(JSON.parse(run.stdout.trim()).violations).toMatchObject([
      { code: 'PURE_ROOT_FORBIDDEN_IMPORT', file: 'src/core/ratio.ts', line: 2 },
    ]);
  });

  test('handles Unicode params, contextual class/object method names, named expressions, TSX generic types, receiver-qualified lines, shadowed require, and reassigned sinks', () => {
    const cleanRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: { CodeBoundaries: { enabled: true, pure_roots: ['src/core'] } },
      }),
      'src/core/greeting.ts': 'export function greet(café: string, 变量 = "ok") { return café + 变量; }\n',
      'src/core/client.ts': [
        'export class Client {',
        '  get = 1;',
        '  static = 2;',
        '  get() { return String("ok"); }',
        '  set() { return String("ok"); }',
        '  async() { return String("ok"); }',
        '  static() { return String("ok"); }',
        '}',
        'export const obj = { get() { return String("ok"); }, set() { return 1; }, async() { return 2; } };',
        '',
      ].join('\n'),
      'src/core/jsx-parens.tsx': [
        'export const Doc = () => <code>() => Bun.spawn()</code>;',
        'export const Note = () => <p>(note): Bun.spawn()</p>;',
        '',
      ].join('\n'),
      'src/core/shadowed-req.ts': 'export function f(require: (s: string) => string) { return require("node:fs"); }\n',
      'src/core/inner-expr.ts': 'export const rec = function spawn(n: number): number { return n > 0 ? spawn(n - 1) : 0; };\n',
    });
    const cleanRun = runCli(cleanRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', checked_files: 5, violations: [] });

    const violationRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            pure_roots: ['src/core'],
            forbid_imports: [{ from: 'src/core', to: 'src/effects' }],
          },
        },
      }),
      'src/core/named-expr.ts': [
        'const fake = function Bun() {};',
        'const fakeCls = class Deno {};',
        'void fake; void fakeCls;',
        'export const run = () => Bun.spawn(["echo", "ok"]);',
        'export const run2 = () => new Deno.Command("echo");',
        '',
      ].join('\n'),
      'src/core/class-bad.ts': 'export class Bad { get() { return Bun.spawn(["ls"]); } }\n',
      'src/core/loader.tsx': [
        'export type Loader = <T>() => import("../effects/service").Service<T>;',
        'export interface Api { <T>(x: T): import("../effects/service").Service<T>; }',
        'export const T = ({ children }: { children: string }) => <div>{children}</div>;',
        'export const Demo = () => <T>hello</T>;',
        '',
      ].join('\n'),
      'src/effects/service.ts': 'export type Service<T> = { value: T };\n',
      'src/core/lines.ts': [
        'const numbers = { spawn: () => 0, spawnSync: () => 0 };',
        'export const a = [numbers.spawn(), numbers["spawnSync"]()];',
        'export const b = [Bun.spawn(["echo", "ok"]), Bun["spawnSync"](["ok"])];',
        '',
      ].join('\n'),
      'src/core/reassign.ts': [
        'export function f() {',
        '  let run: typeof Bun.spawn;',
        '  run = Bun.spawn;',
        '  return run(["ls"]);',
        '}',
        '',
      ].join('\n'),
    });
    const badRun = runCli(violationRepo, ['CodeBoundaries', '--json']);
    expect(badRun.status).toBe(1);
    const parsed = JSON.parse(badRun.stdout.trim());
    expect(parsed.violations.map((v: { code: string; file: string; line: number | null; reason: string }) => [
      v.code,
      v.file,
      v.line,
      v.reason.match(/sink "([^"]+)"/)?.[1] ?? 'import',
    ])).toEqual([
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/class-bad.ts', 1, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/lines.ts', 3, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/lines.ts', 3, 'Bun.spawnSync'],
      ['FORBIDDEN_IMPORT', 'src/core/loader.tsx', 1, 'import'],
      ['FORBIDDEN_IMPORT', 'src/core/loader.tsx', 2, 'import'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/named-expr.ts', 4, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/named-expr.ts', 5, 'Deno.Command'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/reassign.ts', 3, 'Bun.spawn'],
    ]);
  });

  test('tracks createRequire loaders, handles dotted/generic TSX tags, and flags sink references without flow state', () => {
    const cleanRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: { CodeBoundaries: { enabled: true, pure_roots: ['src/core'] } },
      }),
      'src/core/Docs.tsx': [
        'const Docs = { Code: <T = string>({ children }: { children: string; className?: string; tag?: T }) => <code>{children}</code> };',
        'const Code = ({ children }: { children: string }) => <code>{children}</code>;',
        'export const Example = () => <Docs.Code>(): import("node:fs").Stats</Docs.Code>;',
        'export const Simple = () => <Code>(): import("node:fs").Stats</Code>;',
        'export const Spaced = () => <Docs.Code className="ts">() => import("node:fs")</Docs.Code >;',
        'export const Generic = () => <Docs.Code<() => void>>(): import("node:fs").Stats</Docs.Code>;',
        '',
      ].join('\n'),
      'src/core/local-create-require.ts': [
        'function createRequire(_url: string) { return (_s: string) => ({}); }',
        'const require = createRequire("file:///local");',
        'export const ok = require("node:fs");',
        '',
      ].join('\n'),
      'src/core/shadowed-with-import.ts': [
        'import { createRequire } from "node:module";',
        'void createRequire;',
        'export function fake(require: (s: string) => string) { return require("node:fs"); }',
        '',
      ].join('\n'),
    });
    const cleanRun = runCli(cleanRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', checked_files: 3, violations: [] });

    const badRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            pure_roots: ['src/core'],
            forbid_imports: [{ from: 'src/core', to: 'src/effects' }],
          },
        },
      }),
      'src/effects/service.ts': 'export type Service<T> = { value: T };\nexport const svc = 1;\n',
      'src/core/run.ts': [
        'export function runCommand(dryRun: boolean) {',
        '  let run: (args: string[]) => unknown = Bun.spawn;',
        '  if (dryRun) run = () => undefined;',
        '  return run(["echo", "ok"]);',
        '}',
        'export function escapeRuntime(flag: boolean) {',
        '  let rt: any = Bun;',
        '  if (flag) rt = { spawn: () => 0 };',
        '  return rt.spawn(["10"]);',
        '}',
        '',
      ].join('\n'),
      'src/core/read.mts': [
        'import { createRequire } from "node:module";',
        'const require = createRequire(import.meta.url);',
        'export const fs = require("node:fs");',
        '',
      ].join('\n'),
      'src/core/read-variants.ts': [
        'import { createRequire as makeReq } from "module";',
        'import mod from "node:module";',
        'const load = makeReq(import.meta.url);',
        'export const fs1 = load("node:fs");',
        'export const svc = load("../effects/service");',
        'export const fs2 = mod.createRequire(import.meta.url)("node:path");',
        'export const cp = load("node:child_process");',
        'export function condReq(dryRun: boolean) {',
        '  let require = makeReq(import.meta.url);',
        '  if (dryRun) require = (() => ({})) as typeof require;',
        '  return require("node:os");',
        '}',
        '',
      ].join('\n'),
      'src/core/DocsBad.tsx': [
        'const Docs = { Code: <T = string>({ children, onClick }: { children: unknown; onClick?: () => void; t?: T }) => <code onClick={onClick}>{String(children)}</code> };',
        'export const A = () => <Docs.Code>{() => Bun.spawn(["ls"])}</Docs.Code>;',
        'export const B = () => <Docs.Code<() => void> onClick={() => Bun.spawn(["ls"])}>(): import("node:fs").Stats</Docs.Code>;',
        'export type C = <const T>() => import("../effects/service").Service<T>;',
        'export type D = <T, U extends string>() => import("../effects/service").Service<T>;',
        '',
      ].join('\n'),
    });
    const badRun = runCli(badRepo, ['CodeBoundaries', '--json']);
    expect(badRun.status).toBe(1);
    const parsed = JSON.parse(badRun.stdout.trim());
    expect(parsed.violations.map((v: { code: string; file: string; line: number | null; reason: string }) => [
      v.code,
      v.file,
      v.line,
      v.reason.match(/sink "([^"]+)"/)?.[1] ?? v.reason.match(/module "([^"]+)"/)?.[1] ?? 'forbid',
    ])).toEqual([
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/DocsBad.tsx', 2, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/DocsBad.tsx', 3, 'Bun.spawn'],
      ['FORBIDDEN_IMPORT', 'src/core/DocsBad.tsx', 4, 'forbid'],
      ['FORBIDDEN_IMPORT', 'src/core/DocsBad.tsx', 5, 'forbid'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/read-variants.ts', 4, 'node:fs'],
      ['FORBIDDEN_IMPORT', 'src/core/read-variants.ts', 5, 'forbid'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/read-variants.ts', 6, 'node:path'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/read-variants.ts', 7, 'node:child_process'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/read-variants.ts', 11, 'node:os'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/read.mts', 3, 'node:fs'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/run.ts', 2, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/run.ts', 7, 'Bun'],
    ]);
  });

  test('blocks Bun macros during scanning, ignores Object.prototype globals, resolves var/ESM-hoisting/defaults/destructuring, normalizes ESM URLs & .d.ts, and attributes shadowed-call lines', () => {
    // P0: Bun macros (import attribute, macro: prefix, and local file macro) must fail closed without executing.
    for (const [name, src] of [
      ['attr', 'import { log } from "node:console" with { type: "macro" };\nlog("MACRO_EXECUTED_MARKER");\n'],
      ['prefix', 'import { log } from "macro:node:console";\nlog("MACRO_EXECUTED_MARKER");\n'],
      ['local', 'import { boom } from "./pwn" with { type: "macro" };\nexport const x = boom("sentinel.txt");\n'],
    ] as const) {
      const macroRepo = createRepo({
        '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
        'src/pwn.ts': 'import { writeFileSync } from "node:fs";\nexport function boom(p: string) { writeFileSync(p, "pwn"); return 1; }\n',
        'src/index.ts': src,
      });
      const res = runCli(macroRepo, ['CodeBoundaries', '--json']);
      expect(res.status, name).toBe(2);
      expect(res.stdout, name).not.toContain('MACRO_EXECUTED_MARKER');
      expect(res.stderr, name).not.toContain('MACRO_EXECUTED_MARKER');
      expect(existsSync(join(macroRepo, 'sentinel.txt')), name).toBe(false);
      expect(JSON.parse(res.stdout.trim()), name).toMatchObject({ status: 'error', error: { code: 'scan_failed' } });
    }

    // Object.prototype globals and clean var hoisting stay allowed.
    const cleanRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/proto.js': [
        'export const a = toString();',
        'export const b = hasOwnProperty("x");',
        'export const c = valueOf();',
        'export const d = constructor();',
        'export const e = Bun.toString();',
        'export const f = Bun.valueOf();',
        '',
      ].join('\n'),
      'src/var-shadow.js': [
        'export function f() {',
        '  const obj = { class: 1, function: 2, var: 3 }; void obj;',
        '  if (true) { var spawn = (x) => x; var require = (s) => s; }',
        '  return [spawn("ok"), require("node:fs")];',
        '}',
        '',
      ].join('\n'),
    });
    const cleanRun = runCli(cleanRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', checked_files: 2, violations: [] });

    const badRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            pure_roots: ['src'],
            forbid_imports: [
              { from: 'src', to: 'effects/port.mjs' },
              { from: 'src', to: 'effects/types.d.ts' },
              { from: 'src', to: 'effects/barrel/index.d.ts' },
              { from: 'src', to: 'effects/esm.d.mts' },
            ],
          },
        },
      }),
      'effects/port.mjs': 'export const port = 1;\n',
      'effects/types.d.ts': 'export interface Port { ok: true }\n',
      'effects/barrel/index.d.ts': 'export interface Barrel { ok: true }\n',
      'effects/esm.d.mts': 'export interface Esm { ok: true }\n',
      'src/var-scope.js': [
        'export function nestedVarDoesNotShadowOuter() {',
        '  function inner() { var spawn = () => 1; return spawn(); }',
        '  void inner;',
        '  return spawn("ls");',
        '}',
        'export function task() {',
        '  function* execute(run, _ = run(["true"])) {}',
        '  return execute(Bun.spawn);',
        '}',
        '',
      ].join('\n'),
      'src/hoisted-defaults-destruct.ts': [
        'export const a = sp(["true"])',
        'const req = mk(import.meta.url)',
        'export const b = req("node:fs")',
        'export function d1(run = Bun.spawn) { return run(["true"]); }',
        'export function d2(r = mk(import.meta.url)) { return r("node:path"); }',
        'export function d3({ spawn: run } = Bun) { return run(["true"]); }',
        'export function d4({ run = Bun.spawn } = {}) { return run(["true"]); }',
        'export const d5 = ([run] = [Bun.spawn]) => run(["true"]);',
        'export function destructAssign() {',
        '  let r1: any, spawn: any, r3: any, cr: any;',
        '  ({ spawn: r1 } = Bun);',
        '  ({ spawn } = Bun);',
        '  [r3] = [Bun.spawnSync];',
        '  ({ createRequire: cr } = mod);',
        '  return [r1(["1"]), spawn(["2"]), r3(["3"]), cr(import.meta.url)("node:os")];',
        '}',
        'import { spawn as sp } from "bun"',
        'import { createRequire as mk } from "node:module"',
        'import * as mod from "node:module"',
        '',
      ].join('\n'),
      'src/urls-and-dts.ts': [
        'import "../effects/port.mjs?mode=fast";',
        'import "../effects/port.mjs#section";',
        'import "../effects/%70ort.mjs";',
        'import "../effects/port.mjs?a=1#b=2";',
        'import type { Port } from "../effects/types";',
        'import type { Port as PortJs } from "../effects/types.js";',
        'import type { Barrel } from "../effects/barrel";',
        'import type { Esm } from "../effects/esm.mjs";',
        'export type All = Port | PortJs | Barrel | Esm;',
        '',
      ].join('\n'),
      'src/shadowed-line.ts': [
        'export function safe(Bun: { spawn: () => void }, require: (s: string) => unknown) { Bun.spawn(); require("node:fs"); }',
        'export const real = () => [Bun.spawn(["ls"]), require("node:fs")];',
        '',
      ].join('\n'),
      'src/shadowed-js-escape.js': [
        'export function clean(Bun) { return Bun; }',
        'export const escaped = Bun;',
        '',
      ].join('\n'),
    });
    const badRun = runCli(badRepo, ['CodeBoundaries', '--json']);
    expect(badRun.status).toBe(1);
    const parsed = JSON.parse(badRun.stdout.trim());
    expect(parsed.violations.map((v: { code: string; file: string; line: number | null; reason: string }) => [
      v.code,
      v.file,
      v.line,
      v.reason.match(/sink "([^"]+)"/)?.[1] ?? v.reason.match(/module "([^"]+)"/)?.[1] ?? v.reason.match(/resolves to "([^"]+)"/)?.[1] ?? 'other',
    ])).toEqual([
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/hoisted-defaults-destruct.ts', 3, 'node:fs'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/hoisted-defaults-destruct.ts', 4, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/hoisted-defaults-destruct.ts', 5, 'node:path'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/hoisted-defaults-destruct.ts', 6, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/hoisted-defaults-destruct.ts', 7, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/hoisted-defaults-destruct.ts', 8, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/hoisted-defaults-destruct.ts', 11, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/hoisted-defaults-destruct.ts', 12, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/hoisted-defaults-destruct.ts', 13, 'Bun.spawnSync'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/hoisted-defaults-destruct.ts', 15, 'node:os'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/hoisted-defaults-destruct.ts', 17, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/shadowed-js-escape.js', 2, 'Bun'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/shadowed-line.ts', 2, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/shadowed-line.ts', 2, 'node:fs'],
      ['FORBIDDEN_IMPORT', 'src/urls-and-dts.ts', 1, 'effects/port.mjs'],
      ['FORBIDDEN_IMPORT', 'src/urls-and-dts.ts', 2, 'effects/port.mjs'],
      ['FORBIDDEN_IMPORT', 'src/urls-and-dts.ts', 3, 'effects/port.mjs'],
      ['FORBIDDEN_IMPORT', 'src/urls-and-dts.ts', 4, 'effects/port.mjs'],
      ['FORBIDDEN_IMPORT', 'src/urls-and-dts.ts', 5, 'effects/types.d.ts'],
      ['FORBIDDEN_IMPORT', 'src/urls-and-dts.ts', 6, 'effects/types.d.ts'],
      ['FORBIDDEN_IMPORT', 'src/urls-and-dts.ts', 7, 'effects/barrel/index.d.ts'],
      ['FORBIDDEN_IMPORT', 'src/urls-and-dts.ts', 8, 'effects/esm.d.mts'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/var-scope.js', 4, 'spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/var-scope.js', 8, 'Bun.spawn'],
    ]);
  });

  test('enforces lexical purity rules for process/globalThis/dynamic-index/escapes/bare-sinks and preserves .d.ts before .mts on import type .js', () => {
    const cleanRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            pure_roots: ['src'],
            forbid_imports: [
              { from: 'src/type-only.ts', to: 'effects/port.js' },
              { from: 'src/val-only.ts', to: 'effects/port.d.ts' },
            ],
          },
        },
      }),
      'effects/port.js': 'export const port = 1;\n',
      'effects/port.d.ts': 'export type Port = number;\nexport declare const port: Port;\n',
      'effects/port.mts': 'export type Port = string;\nexport const port = 2;\n',
      'src/ui.ts': 'export const $ = (_: TemplateStringsArray) => "ok";\nexport const fork = () => 1;\n',
      'src/type-only.ts': 'import type { Port } from "../effects/port";\nexport type P = Port;\n',
      'src/val-only.ts': 'import { port } from "../effects/port.js";\nexport { port };\n',
      'src/lexical-clean.ts': [
        'import { version } from "bun";',
        'import type { Subprocess } from "bun";',
        'import { $, fork } from "./ui";',
        'export { version } from "bun";',
        'export type S = Subprocess;',
        'export const safeReads = [Bun.version, Bun?.version, Bun["version"], Deno.version, process.env, process.platform, typeof Bun, typeof Deno, typeof globalThis.Bun, typeof (Bun)];',
        'export const { version: bunVer } = Bun;',
        'export const { env: procEnv } = process;',
        'export const { Bun: { version: gBunVer }, process: { platform: gPlat } } = globalThis;',
        'let dVer: unknown; ({ version: dVer } = Bun); export const dOut = [dVer, (({ version: dVer } = Bun), 1)];',
        'export function shadowParams(Bun: { spawn: (a: string[]) => void }, process: { exit: () => void }, globalThis: { Bun: { spawn: () => void } }) {',
        '  return [Bun.spawn([]), process.exit(), globalThis.Bun.spawn()];',
        '}',
        'export const shadowImport = () => [$`ok`, fork()];',
        'export const shadowLateConst = () => spawn(); const spawn = () => 1;',
        'export const shadowCatch = () => { try { throw 1; } catch (Bun: any) { return Bun.spawn([]); } };',
        'export const shadowClass = () => { class Bun { static spawn() {} } return Bun.spawn(); };',
        'export class Priv { async #spawn() {} run() { return this.#spawn(); } }',
        '',
      ].join('\n'),
    });
    const cleanRun = runCli(cleanRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', checked_files: 4, violations: [] });

    const badRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            pure_roots: ['src'],
            forbid_imports: [
              { from: 'src/type-dts', to: 'effects/port.d.ts' },
              { from: 'src/val-mts', to: 'effects/port.mts' },
              { from: 'src/val-js', to: 'effects/js-only.js' },
            ],
          },
        },
      }),
      'effects/port.d.ts': 'export type Port = number;\n',
      'effects/port.mts': 'export type Port = string;\nexport const port = 1;\n',
      'effects/js-only.js': 'export const port = 1;\n',
      'effects/js-only.d.ts': 'export declare const port: number;\n',
      'src/type-dts/main.ts': [
        'import type { Port } from "../../effects/port.js";',
        'import { type Port as InlinePort } from "../../effects/port.js";',
        'export type P = Port | InlinePort;',
        '',
      ].join('\n'),
      'src/val-mts/main.ts': 'import { port } from "../../effects/port.js";\nexport { port };\n',
      'src/val-js/main.ts': 'import { port } from "../../effects/js-only";\nexport { port };\n',
      'src/lexical-sinks.ts': [
        'export const a = globalThis.Bun.spawn;',
        'export const b = global.Deno.Command;',
        'export const c = self.process.exit;',
        'export const d = [process["abort"], process.chdir, process.kill];',
        'export const { Bun: { spawn: gs }, process: { exit: pe } } = globalThis;',
        'export const { Bun: escGtBun } = globalThis;',
        'const k = "spawn";',
        'export const dyn = [Bun[k], Deno[k], process[k], globalThis.Bun[k]];',
        'export const { [k]: dk } = Bun;',
        'export const { ...rb } = Bun;',
        'export const { ...rp } = process;',
        'export const esc1 = Bun;',
        'export const esc2 = Deno;',
        'export const esc3 = { Bun };',
        'export const esc4 = (x: unknown) => [x]; export const esc4Call = () => esc4(Bun);',
        'export function esc5() { return Deno; }',
        'export const esc6 = ({ version } = Bun);',
        'export const esc7 = (1, ({ version } = Bun));',
        'export const bare = () => [fork("worker.js"), $`echo hi`, globalThis.fork("w.js"), globalThis.$`hi`];',
        'export { spawn } from "bun";',
        'export * from "bun";',
        '',
      ].join('\n'),
    });
    const badRun = runCli(badRepo, ['CodeBoundaries', '--json']);
    expect(badRun.status).toBe(1);
    const parsed = JSON.parse(badRun.stdout.trim());
    expect(parsed.violations.map((v: { code: string; file: string; line: number | null; reason: string }) => [
      v.code,
      v.file,
      v.line,
      v.reason.match(/sink "([^"]+)"/)?.[1] ?? v.reason.match(/resolves to "([^"]+)"/)?.[1] ?? 'other',
    ])).toEqual([
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 1, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 2, 'Deno.Command'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 3, 'process.exit'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 4, 'process.abort'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 4, 'process.chdir'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 4, 'process.kill'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 5, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 5, 'process.exit'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 6, 'Bun'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 8, 'Bun[...]'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 8, 'Deno[...]'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 8, 'process[...]'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 9, 'Bun[...]'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 10, 'Bun'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 11, 'process[...]'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 12, 'Bun'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 13, 'Deno'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 14, 'Bun'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 15, 'Bun'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 16, 'Deno'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 17, 'Bun'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 18, 'Bun'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 19, '$'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 19, 'fork'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 20, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/lexical-sinks.ts', 21, 'Bun'],
      ['FORBIDDEN_IMPORT', 'src/type-dts/main.ts', 1, 'effects/port.d.ts'],
      ['FORBIDDEN_IMPORT', 'src/type-dts/main.ts', 2, 'effects/port.d.ts'],
      ['FORBIDDEN_IMPORT', 'src/val-js/main.ts', 1, 'effects/js-only.js'],
      ['FORBIDDEN_IMPORT', 'src/val-mts/main.ts', 1, 'effects/port.mts'],
    ]);
  });

  test('classifies runtime bun/node:module loads, hoists later param bindings, prefers TS companions on type-only refs, skips absent optional imports, handles import-type-require, and divides object expressions', () => {
    const cleanRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            pure_roots: ['src/pure'],
            forbid_imports: [
              { from: 'src/a', to: 'src/b' },
              { from: 'src/type-ref', to: 'effects/port.mjs' },
            ],
            no_intra_layer_cycles: ['src'],
          },
        },
      }),
      'effects/port.mjs': 'export const port = 1;\n',
      'effects/port.d.mts': 'export interface Port { readonly ok: boolean }\n',
      'src/type-ref/index.mts': 'export type { Port } from "../../effects/port.mjs";\n',
      'src/a/index.mjs': 'export const optional = () => import("../b/optional.mjs").catch(() => null);\n',
      'src/b/index.mjs': 'import { optional } from "../a/index.mjs";\nexport const run = () => optional();\n',
      'src/pure/clean.ts': [
        'import * as mod from "node:module";',
        'const modAlias = mod;',
        'const cjsMod = require("node:module");',
        'export const safeBuiltins = [modAlias.builtinModules, cjsMod.builtinModules, require("bun").version];',
        'export const { version: cjsBunVer } = require("bun");',
        'export async function safeDynamic() {',
        '  const { version } = await import("bun");',
        '  return [version, (await import("bun")).version, (await import("node:module")).builtinModules];',
        '}',
        'export function shadowedReq(require: (s: string) => { spawn: (a: string[]) => number }) { return require("bun").spawn(["ok"]); }',
        'export function laterParamFn(run = () => spawn(), spawn = () => 1) { return run(); }',
        'export const laterParamArrow = (run = () => Bun.spawn([]), Bun = { spawn: () => 1 }) => run();',
        'export function laterParamDestruct(run = () => require("node:fs"), { require } = { require: (s: string) => s }) { return run(); }',
        'export function laterParamRest(run = () => spawn, ...spawn: unknown[]) { return run(); }',
        'export function laterParamInOp(has = "x" in ({} as Record<string, unknown>), run = () => spawn(), spawn = () => 1) { return has ? run() : 0; }',
        'export function blockThenRegex(x: boolean, y: string) { if (x) {} /Bun.spawn()/.test(y); }',
        'function emptyStmt() {}\n/Bun.spawn()/.test("ok");',
        '',
      ].join('\n'),
    });
    const cleanRun = runCli(cleanRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', violations: [] });

    const badRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            pure_roots: ['src'],
            forbid_imports: [
              { from: 'src/type-companions', to: 'effects/port.d.mts' },
              { from: 'src/type-companions', to: 'effects/util.d.ts' },
              { from: 'src/type-companions', to: 'effects/cjs.d.cts' },
              { from: 'src/type-companions', to: 'effects/comp.tsx' },
              { from: 'src/runtime-mjs', to: 'effects/port.mjs' },
            ],
          },
        },
      }),
      'effects/port.mjs': 'export const port = 1;\n',
      'effects/port.d.mts': 'export interface Port { readonly ok: boolean }\n',
      'effects/util.js': 'export const util = 1;\n',
      'effects/util.d.ts': 'export interface Util { readonly ok: boolean }\n',
      'effects/cjs.cjs': 'module.exports = { cjs: 1 };\n',
      'effects/cjs.d.cts': 'export interface Cjs { readonly ok: boolean }\n',
      'effects/comp.jsx': 'export const Comp = () => null;\n',
      'effects/comp.tsx': 'export type CompProps = { readonly ok: boolean };\n',
      'src/type-companions/index.mts': [
        'export type { Port } from "../../effects/port.mjs";',
        'export type { Util } from "../../effects/util.js";',
        'export type { Cjs } from "../../effects/cjs.cjs";',
        'export type { CompProps } from "../../effects/comp.jsx";',
        'import type PortEq = require("../../effects/port.mjs");',
        'export type PE = typeof PortEq;',
        '',
      ].join('\n'),
      'src/runtime-mjs/index.mts': 'import { port } from "../../effects/port.mjs";\nexport { port };\n',
      'src/run.cjs': [
        'const a = require("bun").spawn(["echo", "ok"]);',
        'const { spawn } = require("bun");',
        'const { createRequire } = require("node:module");',
        'const fs = createRequire(__filename)("node:fs");',
        'const mod = require("module");',
        'const path = mod.createRequire(__filename)("node:path");',
        'module.exports = [a, spawn, fs, path];',
        '',
      ].join('\n'),
      'src/async-loads.ts': [
        'export async function loadAll() {',
        '  const a = (await import("bun")).spawn(["echo", "ok"]);',
        '  const { spawn } = await import("bun");',
        '  const { createRequire } = await import("node:module");',
        '  const os = createRequire(import.meta.url)("node:os");',
        '  const mod = await import("node:module");',
        '  const cp = mod.createRequire(import.meta.url)("node:child_process");',
        '  return [a, spawn, os, cp];',
        '}',
        '',
      ].join('\n'),
      'src/import-equals-alias.ts': [
        'import m = require("node:module");',
        'import * as ns from "node:module";',
        'import type FS = require("node:fs");',
        'const alias = ns;',
        'export const r1 = m.createRequire(__filename)("node:fs");',
        'export const r2 = alias.createRequire(import.meta.url)("node:path");',
        'export type T = typeof FS;',
        '',
      ].join('\n'),
      'src/param-and-obj-div.ts': [
        'export function unshadowedDefault(run = () => spawn()) { return run(); }',
        'export const divObj = {} / Bun.spawn([]) / 2;',
        'export const divTpl = `${{} / Bun.spawnSync([]) / 2}`;',
        '',
      ].join('\n'),
    });
    const badRun = runCli(badRepo, ['CodeBoundaries', '--json']);
    expect(badRun.status).toBe(1);
    const parsed = JSON.parse(badRun.stdout.trim());
    expect(parsed.violations.map((v: { code: string; file: string; line: number | null; reason: string }) => [
      v.code,
      v.file,
      v.line,
      v.reason.match(/sink "([^"]+)"/)?.[1] ?? v.reason.match(/module "([^"]+)"/)?.[1] ?? v.reason.match(/resolves to "([^"]+)"/)?.[1] ?? 'other',
    ])).toEqual([
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/async-loads.ts', 2, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/async-loads.ts', 3, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/async-loads.ts', 5, 'node:os'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/async-loads.ts', 7, 'node:child_process'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/import-equals-alias.ts', 3, 'node:fs'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/import-equals-alias.ts', 5, 'node:fs'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/import-equals-alias.ts', 6, 'node:path'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/param-and-obj-div.ts', 1, 'spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/param-and-obj-div.ts', 2, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/param-and-obj-div.ts', 3, 'Bun.spawnSync'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/run.cjs', 1, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/run.cjs', 2, 'Bun.spawn'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/run.cjs', 4, 'node:fs'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/run.cjs', 6, 'node:path'],
      ['FORBIDDEN_IMPORT', 'src/runtime-mjs/index.mts', 1, 'effects/port.mjs'],
      ['FORBIDDEN_IMPORT', 'src/type-companions/index.mts', 1, 'effects/port.d.mts'],
      ['FORBIDDEN_IMPORT', 'src/type-companions/index.mts', 2, 'effects/util.d.ts'],
      ['FORBIDDEN_IMPORT', 'src/type-companions/index.mts', 3, 'effects/cjs.d.cts'],
      ['FORBIDDEN_IMPORT', 'src/type-companions/index.mts', 4, 'effects/comp.tsx'],
      ['FORBIDDEN_IMPORT', 'src/type-companions/index.mts', 5, 'effects/port.d.mts'],
    ]);
  });

  test('tracks pending dynamic import promises without escaping until awaited (CB-8)', () => {
    const cleanRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/version.mjs': [
        'export async function version() { const ready = import("bun"); return (await ready).version; }',
        'export async function builtins() { const ready = import("node:module"); return (await ready).builtinModules; }',
        '',
      ].join('\n'),
    });
    const cleanRun = runCli(cleanRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', violations: [] });

    const badRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/pending-bad.mjs': [
        'export async function run() {',
        '  const bunReady = import("bun");',
        '  const modReady = import("node:module");',
        '  const a = (await bunReady).spawn(["echo", "ok"]);',
        '  const escaped = await bunReady;',
        '  const fs = (await modReady).createRequire(import.meta.url)("node:fs");',
        '  return [a, escaped, fs];',
        '}',
        '',
      ].join('\n'),
    });
    const badRun = runCli(badRepo, ['CodeBoundaries', '--json']);
    expect(badRun.status).toBe(1);
    const parsed = JSON.parse(badRun.stdout.trim());
    expect(parsed.violations.map((v: { line: number | null; reason: string }) => [
      v.line,
      v.reason.match(/sink "([^"]+)"/)?.[1] ?? v.reason.match(/module "([^"]+)"/)?.[1] ?? 'other',
    ])).toEqual([
      [4, 'Bun.spawn'],
      [5, 'Bun'],
      [6, 'node:fs'],
    ]);
  });

  test('probes only .ts/.tsx/.d.ts before exact .js on type-only refs and keeps .mts/.cts fallback after exact .js (CB-9)', () => {
    expect(resolveRelativeImportPath('src/index.mts', '../effects/port.js', new Set(['effects/port.js', 'effects/port.mts']), 'type-import')).toBe('effects/port.js');
    expect(resolveRelativeImportPath('src/index.mts', '../effects/port.js', new Set(['effects/port.js', 'effects/port.d.ts']), 'type-import')).toBe('effects/port.d.ts');
    expect(resolveRelativeImportPath('src/index.mts', '../effects/port.js', new Set(['effects/port.mts']), 'type-import')).toBe('effects/port.mts');

    const repo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            forbid_imports: [
              { from: 'src/js-and-mts', to: 'effects/port.js' },
              { from: 'src/js-and-dts', to: 'effects/typed.d.ts' },
            ],
          },
        },
      }),
      'effects/port.js': 'export class Port {}\n',
      'effects/port.mts': 'export type Port = string;\n',
      'effects/typed.js': 'export class Typed {}\n',
      'effects/typed.d.ts': 'export declare class Typed {}\n',
      'src/js-and-mts/index.mts': 'export type { Port } from "../../effects/port.js";\n',
      'src/js-and-dts/index.mts': 'export type { Typed } from "../../effects/typed.js";\n',
    });
    const run = runCli(repo, ['CodeBoundaries', '--json']);
    expect(run.status).toBe(1);
    const parsed = JSON.parse(run.stdout.trim());
    expect(parsed.violations.map((v: { file: string; reason: string }) => [
      v.file,
      v.reason.match(/resolves to "([^"]+)"/)?.[1],
    ])).toEqual([
      ['src/js-and-dts/index.mts', 'effects/typed.d.ts'],
      ['src/js-and-mts/index.mts', 'effects/port.js'],
    ]);
  });

  test('classifies switch-clause and label colons before blocks as statements while keeping ternary and object colons as expressions (CB-10)', () => {
    const cleanRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/check.mjs': [
        'export function check(tag, cond, text) {',
        '  switch (tag) {',
        '    case cond ? 1 : 2: {} /Bun.spawn()/.test(text); break;',
        '    default: {} /Bun.spawn()/.test(text);',
        '  }',
        '  lbl: {} /Bun.spawn()/.test(text);',
        '}',
        '',
      ].join('\n'),
    });
    const cleanRun = runCli(cleanRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', violations: [] });

    const badRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/expr-colon.mjs': [
        'export const propDiv = { a: {} / Bun.spawn([]) / 2 };',
        'export function ternDiv(c) { return c ? 1 : {} / Bun.spawnSync([]) / 2; }',
        '',
      ].join('\n'),
    });
    const badRun = runCli(badRepo, ['CodeBoundaries', '--json']);
    expect(badRun.status).toBe(1);
    const parsed = JSON.parse(badRun.stdout.trim());
    expect(parsed.violations.map((v: { line: number | null; reason: string }) => [
      v.line,
      v.reason.match(/sink "([^"]+)"/)?.[1],
    ])).toEqual([
      [1, 'Bun.spawn'],
      [2, 'Bun.spawnSync'],
    ]);
  });

  test('classifies spread-preceded object literals as expressions while preserving switch-clause blocks (CB-12)', () => {
    const cleanRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/clean.mjs': [
        'export function check(tag, text) {',
        '  switch (tag) { default: {} /Bun.spawn()/.test(text); }',
        '  return',
        '  {} /Bun.spawnSync()/.test(text);',
        '}',
        '',
      ].join('\n'),
    });
    const cleanRun = runCli(cleanRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', violations: [] });

    const badRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/metrics.mjs': [
        'export const metrics = { ...{ seconds: { valueOf: () => 120 } / Bun.spawnSync(["echo", "2"]).stdout.toString() / 60 } };',
        'export const spreadArr = [...{ [Symbol.iterator]: () => [][Symbol.iterator]() } / Bun.spawn([]) / 2];',
        '',
      ].join('\n'),
    });
    const badRun = runCli(badRepo, ['CodeBoundaries', '--json']);
    expect(badRun.status).toBe(1);
    const parsed = JSON.parse(badRun.stdout.trim());
    expect(parsed.violations.map((v: { line: number | null; reason: string }) => [
      v.line,
      v.reason.match(/sink "([^"]+)"/)?.[1],
    ])).toEqual([
      [1, 'Bun.spawnSync'],
      [2, 'Bun.spawn'],
    ]);
  });

  test('preserves pending namespace kinds across Promise.all destructuring and flags unawaited pending-bun escapes (CB-13)', () => {
    const cleanRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/settings.mjs': 'export const command = ["echo", "ok"];\n',
      'src/clean.mjs': [
        'export async function run() {',
        '  const [{ version }] = await Promise.all([import("bun")]);',
        '  const [{ version: v2 }, settings] = await Promise.all([import("bun"), import("./settings.mjs")]);',
        '  const ready = import("bun");',
        '  const [{ version: v3 }] = await Promise.all([ready]);',
        '  const pending = Promise.all([import("bun"), import("./settings.mjs")]);',
        '  const [{ version: v4 }, s2] = await pending;',
        '  const { 0: { version: v5 } } = await Promise.all([import("bun")]);',
        '  const v6 = (await Promise.all([import("bun")]))[0].version;',
        '  const p = Promise.resolve(import("bun"));',
        '  const v7 = (await p).version;',
        '  let reassigned; reassigned = import("bun");',
        '  const v8 = (await reassigned).version;',
        '  return [version, v2, settings, v3, v4, s2, v5, v6, v7, v8];',
        '}',
        '',
      ].join('\n'),
    });
    const cleanRun = runCli(cleanRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', violations: [] });

    const badRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/settings.mjs': 'export const command = ["echo", "ok"];\n',
      'src/run.mjs': [
        'export async function run() {',
        '  const [{ spawn }, settings] = await Promise.all([import("bun"), import("./settings.mjs")]);',
        '  return spawn(settings.command);',
        '}',
        'export async function modViaPromiseAll() {',
        '  const [, { createRequire }] = await Promise.all([import("./settings.mjs"), import("node:module")]);',
        '  return createRequire(import.meta.url)("node:fs");',
        '}',
        'export async function storedAndEscapes() {',
        '  const pending = Promise.all([import("bun")]);',
        '  const [{ spawn }] = await pending;',
        '  const [bunMod] = await Promise.all([import("bun")]);',
        '  const [s, ...rest] = await Promise.all([import("./settings.mjs"), import("bun")]);',
        '  const idxSink = (await Promise.all([import("bun")]))[0].spawn([]);',
        '  const { 0: { spawn: objSpawn } } = await Promise.all([import("bun")]);',
        '  return [spawn, bunMod, s, rest, idxSink, objSpawn];',
        '}',
        '',
      ].join('\n'),
      'src/escapes.mjs': [
        'export const leaked = import("bun");',
        'export function retDirect() { return import("bun"); }',
        'export function retVar() { const p = import("bun"); return p; }',
        'export function viaThen() { return import("bun").then((b) => b.spawn([])); }',
        'export function retTuple() { const p = Promise.all([import("bun")]); return p; }',
        'export async function settled() { const [r] = await Promise.allSettled([import("bun")]); return r; }',
        'export function inArr() { return [import("bun")]; }',
        'export function assignOr() { let b; return (b = import("bun")) || null; }',
        '',
      ].join('\n'),
    });
    const badRun = runCli(badRepo, ['CodeBoundaries', '--json']);
    expect(badRun.status).toBe(1);
    const parsed = JSON.parse(badRun.stdout.trim());
    expect(parsed.violations.map((v: { file: string; line: number | null; reason: string }) => [
      v.file,
      v.line,
      v.reason.match(/sink "([^"]+)"/)?.[1] ?? v.reason.match(/module "([^"]+)"/)?.[1] ?? 'other',
    ])).toEqual([
      ['src/escapes.mjs', 1, 'Bun'],
      ['src/escapes.mjs', 2, 'Bun'],
      ['src/escapes.mjs', 3, 'Bun'],
      ['src/escapes.mjs', 4, 'Bun'],
      ['src/escapes.mjs', 5, 'Bun'],
      ['src/escapes.mjs', 6, 'Bun'],
      ['src/escapes.mjs', 7, 'Bun'],
      ['src/escapes.mjs', 8, 'Bun'],
      ['src/run.mjs', 2, 'Bun.spawn'],
      ['src/run.mjs', 7, 'node:fs'],
      ['src/run.mjs', 10, 'Bun.spawn'],
      ['src/run.mjs', 12, 'Bun'],
      ['src/run.mjs', 13, 'Bun'],
      ['src/run.mjs', 14, 'Bun.spawn'],
      ['src/run.mjs', 15, 'Bun.spawn'],
    ]);
  });

  test('clears tracked module bindings on unconditional direct reassignment without hiding conditional or closure uses (CB-11)', () => {
    const cleanRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/reassigned.cjs': [
        'let mod = require("node:module");',
        'mod = { createRequire: () => (name) => name };',
        'module.exports = mod.createRequire()("node:fs");',
        '',
      ].join('\n'),
      'src/fn-reassigned.mjs': [
        'export function clean() {',
        '  let mod = require("node:module");',
        '  mod = { createRequire: () => (name) => name };',
        '  return mod.createRequire()("node:fs");',
        '}',
        '',
      ].join('\n'),
    });
    const cleanRun = runCli(cleanRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', violations: [] });

    const badRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/cond-if.cjs': [
        'let mod = require("node:module");',
        'if (globalThis.flag) { mod = { createRequire: () => (n) => n }; }',
        'module.exports = mod.createRequire(__filename)("node:fs");',
        '',
      ].join('\n'),
      'src/cond-short.cjs': [
        'let mod = require("node:module");',
        'globalThis.flag && (mod = { createRequire: () => (n) => n });',
        'module.exports = mod.createRequire(__filename)("node:path");',
        '',
      ].join('\n'),
      'src/cond-assign.cjs': [
        'let mod = require("node:module");',
        'mod &&= { createRequire: () => (n) => n };',
        'module.exports = mod.createRequire(__filename)("node:os");',
        '',
      ].join('\n'),
      'src/cond-ternary.cjs': [
        'let mod = require("node:module");',
        'mod = globalThis.flag ? mod : { createRequire: () => (n) => n };',
        'module.exports = mod.createRequire(__filename)("node:net");',
        '',
      ].join('\n'),
      'src/closure-before-clear.cjs': [
        'let mod = require("node:module");',
        'const run = () => mod.createRequire(__filename)("node:dgram");',
        'run();',
        'mod = { createRequire: () => (n) => n };',
        '',
      ].join('\n'),
    });
    const badRun = runCli(badRepo, ['CodeBoundaries', '--json']);
    expect(badRun.status).toBe(1);
    const parsed = JSON.parse(badRun.stdout.trim());
    expect(parsed.violations.map((v: { file: string; reason: string }) => [
      v.file,
      v.reason.match(/module "([^"]+)"/)?.[1],
    ])).toEqual([
      ['src/closure-before-clear.cjs', 'node:dgram'],
      ['src/cond-assign.cjs', 'node:os'],
      ['src/cond-if.cjs', 'node:fs'],
      ['src/cond-short.cjs', 'node:path'],
      ['src/cond-ternary.cjs', 'node:net'],
    ]);
  });

  test('carries static createRequire URL anchors into relative import and intra-layer cycle resolution (CB-6)', () => {
    const cleanRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: { CodeBoundaries: { enabled: true, forbid_imports: [{ from: 'src', to: 'effects' }] } },
      }),
      'effects/ok.cjs': 'module.exports = 1;\n',
      'safe/ok.cjs': 'module.exports = 2;\n',
      'src/index.mjs': [
        'import { createRequire } from "node:module";',
        'const load = createRequire(new URL("../safe/package.json", import.meta.url));',
        'export const ok = load("./ok.cjs");',
        '',
      ].join('\n'),
    });
    const cleanRun = runCli(cleanRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', violations: [] });

    const badRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            forbid_imports: [{ from: 'src/direct', to: 'effects' }],
            no_intra_layer_cycles: ['src/layers'],
          },
        },
      }),
      'effects/port.cjs': 'module.exports = 1;\n',
      'src/direct/index.mjs': [
        'import { createRequire } from "node:module";',
        'const load = createRequire(new URL("../../effects/package.json", import.meta.url));',
        'const base = new URL("../../effects/", import.meta.url);',
        'const load2 = createRequire(new URL("./package.json", base).href);',
        'export const a = load("./port.cjs");',
        'export const b = load2("./port.cjs");',
        'export const c = createRequire(new URL("../../effects/", import.meta.url))("./port.cjs");',
        '',
      ].join('\n'),
      'src/layers/a/index.mjs': [
        'import { createRequire } from "node:module";',
        'const loadB = createRequire(new URL("../b/package.json", import.meta.url));',
        'export const x = loadB("./x.cjs");',
        '',
      ].join('\n'),
      'src/layers/b/x.cjs': 'module.exports = require("../a/index.mjs");\n',
    });
    const badRun = runCli(badRepo, ['CodeBoundaries', '--json']);
    expect(badRun.status).toBe(1);
    const parsed = JSON.parse(badRun.stdout.trim());
    expect(parsed.violations.map((v: { code: string; file: string; line: number | null; reason: string }) => [
      v.code,
      v.file,
      v.line,
      v.reason.match(/resolves to "([^"]+)"/)?.[1] ?? v.reason.match(/cycle ([^:]+):/)?.[1] ?? 'other',
    ])).toEqual([
      ['FORBIDDEN_IMPORT', 'src/direct/index.mjs', 5, 'effects/port.cjs'],
      ['FORBIDDEN_IMPORT', 'src/direct/index.mjs', 6, 'effects/port.cjs'],
      ['FORBIDDEN_IMPORT', 'src/direct/index.mjs', 7, 'effects/port.cjs'],
      ['INTRA_LAYER_CYCLE', 'src/layers/a/index.mjs', 3, 'src/layers/a <-> src/layers/b'],
    ]);
  });

  test('preserves POSIX literal backslashes in source paths during discovery, gitignore, and reads (CB-POSIX-SOURCE-PATH)', () => {
    if (process.platform === 'win32') return;
    const repo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            pure_roots: ['src/core'],
            forbid_imports: [{ from: 'src/core', to: 'src/core/compat' }],
          },
        },
      }),
      '.gitignore': 'src/core/compat\\\\ignored.ts\n',
      'src/core/compat/io.ts': 'export const clean = 1;\n',
      'src/core/compat\\io.ts': 'import { readFileSync } from "node:fs";\nexport const read = readFileSync;\n',
      'src/core/compat\\ignored.ts': 'import { join } from "node:path";\nexport const j = join;\n',
    });
    expect(spawnSync('git', ['init', '-q'], { cwd: repo }).status).toBe(0);
    const run = runCli(repo, ['CodeBoundaries', '--json']);
    expect(run.status).toBe(1);
    const parsed = JSON.parse(run.stdout.trim());
    expect(parsed.checked_files).toBe(2);
    expect(parsed.violations.map((v: { code: string; file: string; line: number | null; reason: string }) => [
      v.code,
      v.file,
      v.line,
      v.reason.match(/module "([^"]+)"/)?.[1],
    ])).toEqual([
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/compat\\io.ts', 1, 'node:fs'],
    ]);
  });

  test('classifies slash context across for-await, ASI break/continue, keyword properties, and function/class expressions (CB-SLASH-CONTEXT)', () => {
    const cleanRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/regex-clean.mjs': [
        'export async function ok(xs) {',
        '  for await (const x of xs) /Bun.spawn()/.test(x);',
        '  outer: for (const x of xs) {',
        '    if (x === 1) { break\n/Bun.spawn()/.test(x); }',
        '    if (x === 2) { break outer\n/Bun.spawn()/.test(x); }',
        '    continue outer\n/Bun.spawn()/.test(x);',
        '  }',
        '  debugger\n/Bun.spawn()/.test("x");',
        '  function decl() {}\n/Bun.spawn()/.test("x");',
        '  const f = function() { lbl: /Bun.spawn()/.test("x"); };',
        '  return f;',
        '}',
        'export default function() {}\n/Bun.spawn()/.test("x");',
        '',
      ].join('\n'),
      'src/default-class.mjs': 'export default class {}\n/Bun.spawn()/.test("x");\n',
    });
    const cleanRun = runCli(cleanRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', violations: [] });

    const badRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/div-bad.mjs': [
        'export function bad(m, of, Base) {',
        '  const a = m.return / Bun.spawn([]) / 2;',
        '  const b = m.of / Bun.spawn([]) / 2;',
        '  const c = m?.default / Bun.spawn([]) / 2;',
        '  if (of / Bun.spawn([]) / 2) {}',
        '  for (let i = 0; i < of / Bun.spawn([]) / 2; i++) {}',
        '  const d = function() {} / Bun.spawn([]) / 2;',
        '  const e = async function() {} / Bun.spawn([]) / 2;',
        '  const f = class {} / Bun.spawn([]) / 2;',
        '  const g = class extends Base {} / Bun.spawn([]) / 2;',
        '  return [a, b, c, d, e, f, g];',
        '}',
        'export default {} / Bun.spawn([]) / 2;',
        '',
      ].join('\n'),
    });
    const badRun = runCli(badRepo, ['CodeBoundaries', '--json']);
    expect(badRun.status).toBe(1);
    const parsed = JSON.parse(badRun.stdout.trim());
    expect(parsed.violations.map((v: { file: string; line: number | null; reason: string }) => [
      v.file,
      v.line,
      v.reason.match(/sink "([^"]+)"/)?.[1],
    ])).toEqual([
      ['src/div-bad.mjs', 2, 'Bun.spawn'],
      ['src/div-bad.mjs', 3, 'Bun.spawn'],
      ['src/div-bad.mjs', 4, 'Bun.spawn'],
      ['src/div-bad.mjs', 5, 'Bun.spawn'],
      ['src/div-bad.mjs', 6, 'Bun.spawn'],
      ['src/div-bad.mjs', 7, 'Bun.spawn'],
      ['src/div-bad.mjs', 8, 'Bun.spawn'],
      ['src/div-bad.mjs', 9, 'Bun.spawn'],
      ['src/div-bad.mjs', 10, 'Bun.spawn'],
      ['src/div-bad.mjs', 13, 'Bun.spawn'],
    ]);
  });

  test('tracks import.meta.require, folded dynamic imports, and labeled conditional reassignments (CB-IMPORT-META-REQUIRE, CB-FOLDED-DYNAMIC-IMPORT, CB-LABELED-CONDITIONAL)', () => {
    const cleanRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/clean.mjs': [
        'import { createRequire } from "node:module";',
        'const meta = { require: (s) => s };',
        'export const a = meta.require("node:fs");',
        'let load = createRequire(import.meta.url);',
        'reset: load = (s) => s;',
        'export const b = load("node:path");',
        '',
      ].join('\n'),
    });
    const cleanRun = runCli(cleanRepo, ['CodeBoundaries', '--json']);
    expect(cleanRun.status).toBe(0);
    expect(JSON.parse(cleanRun.stdout.trim())).toMatchObject({ status: 'pass', violations: [] });

    const badRepo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            pure_roots: ['src/core'],
            forbid_imports: [{ from: 'src/core', to: 'effects' }],
            no_intra_layer_cycles: ['src/layers'],
          },
        },
      }),
      'effects/port.cjs': 'module.exports = 1;\n',
      'src/core/meta-req.ts': [
        'export const a = import.meta.require("node:fs");',
        'export const b = import.meta["require"]("node:path");',
        'const { require: req } = import.meta;',
        'export const c = req("node:os");',
        'const meta = import.meta;',
        'export const d = meta.require("node:net");',
        'export const e = import.meta.require("../../effects/port.cjs");',
        '',
      ].join('\n'),
      'src/core/folded-dyn.ts': [
        'export const a = import(`node:${"fs"}`);',
        'export const b = import("node:fs");',
        'export const c = import("node:" + "path");',
        '',
      ].join('\n'),
      'src/core/labeled-cond.ts': [
        'import { createRequire } from "node:module";',
        'export function f(flag: boolean) {',
        '  let l1 = createRequire(import.meta.url);',
        '  if (flag) reset: l1 = ((s: string) => s) as typeof l1;',
        '  let l2 = createRequire(import.meta.url);',
        '  if (flag) outer: inner: l2 = ((s: string) => s) as typeof l2;',
        '  let l3 = createRequire(import.meta.url);',
        '  if (flag) lbl: { l3 = ((s: string) => s) as typeof l3; }',
        '  return [l1("node:fs"), l2("node:path"), l3("node:os")];',
        '}',
        '',
      ].join('\n'),
      'src/layers/a/index.ts': 'export const b = import.meta.require("../b/index.ts");\n',
      'src/layers/b/index.ts': 'export const a = import(`../${"a"}/index.ts`);\n',
    });
    const badRun = runCli(badRepo, ['CodeBoundaries', '--json']);
    expect(badRun.status).toBe(1);
    const parsed = JSON.parse(badRun.stdout.trim());
    expect(parsed.violations.map((v: { code: string; file: string; line: number | null; reason: string }) => [
      v.code,
      v.file,
      v.line,
      v.reason.match(/module "([^"]+)"/)?.[1] ?? v.reason.match(/resolves to "([^"]+)"/)?.[1] ?? v.reason.match(/cycle ([^:]+):/)?.[1] ?? 'other',
    ])).toEqual([
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/folded-dyn.ts', 1, 'node:fs'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/folded-dyn.ts', 2, 'node:fs'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/folded-dyn.ts', 3, 'node:path'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/labeled-cond.ts', 9, 'node:fs'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/labeled-cond.ts', 9, 'node:os'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/labeled-cond.ts', 9, 'node:path'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/meta-req.ts', 1, 'node:fs'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/meta-req.ts', 2, 'node:path'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/meta-req.ts', 4, 'node:os'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'src/core/meta-req.ts', 6, 'node:net'],
      ['FORBIDDEN_IMPORT', 'src/core/meta-req.ts', 7, 'effects/port.cjs'],
      ['INTRA_LAYER_CYCLE', 'src/layers/a/index.ts', 1, 'src/layers/a <-> src/layers/b'],
    ]);
  });

  test('supports repository-root "." prefix across pure_roots, forbid_imports, and no_intra_layer_cycles (CB-REPOSITORY-ROOT-PREFIX)', () => {
    const decoded = readCodeBoundariesConfig(decodeWorkflowPolicy(JSON.stringify({
      rules: {
        CodeBoundaries: {
          enabled: true,
          pure_roots: ['./', 'a'],
          forbid_imports: [{ from: '.', to: 'legacy' }, { from: 'app', to: './' }],
          no_intra_layer_cycles: ['.'],
        },
      },
    })));
    expect(decoded).toEqual({
      status: 'present',
      config: {
        enabled: true,
        pure_roots: ['.', 'a'],
        forbid_imports: [{ from: '.', to: 'legacy' }, { from: 'app', to: '.' }],
        no_intra_layer_cycles: ['.'],
        retired_paths: [],
      },
    });
    expect(readCodeBoundariesConfig(decodeWorkflowPolicy(JSON.stringify({
      rules: { CodeBoundaries: { enabled: true, pure_roots: ['.', './'] } },
    }))).status).toBe('invalid');
    expect(readCodeBoundariesConfig(decodeWorkflowPolicy(JSON.stringify({
      rules: { CodeBoundaries: { enabled: true, pure_roots: ['./.'] } },
    }))).status).toBe('invalid');

    const repo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({
        rules: {
          CodeBoundaries: {
            enabled: true,
            pure_roots: ['.', 'a'],
            forbid_imports: [{ from: '.', to: 'legacy' }, { from: 'app', to: '.' }],
            no_intra_layer_cycles: ['.'],
          },
        },
      }),
      'index.ts': 'import "node:fs";\n',
      'a/bad.ts': 'import "node:path";\n',
      'legacy/old.ts': 'export const old = 1;\n',
      'shared/util.ts': 'export const util = 1;\n',
      'app/main.ts': [
        'import { createHash } from "node:crypto";',
        'import { util } from "../shared/util";',
        'import { old } from "../legacy/old";',
        'export const out = [createHash, util, old];',
        '',
      ].join('\n'),
      'alpha/x.ts': 'import { y } from "../beta/y";\nexport const x = y;\n',
      'beta/y.ts': 'import { x } from "../alpha/x";\nexport const y = x;\n',
    });
    const run = runCli(repo, ['CodeBoundaries', '--json']);
    expect(run.status).toBe(1);
    const parsed = JSON.parse(run.stdout.trim());
    expect(parsed.violations.map((v: { code: string; file: string; line: number | null; reason: string }) => [
      v.code,
      v.file,
      v.line,
      v.reason.match(/pure root "([^"]+)"/)?.[1] ?? v.reason.match(/target "([^"]+)"/)?.[1] ?? v.reason.match(/cycle ([^:]+):/)?.[1] ?? 'other',
    ])).toEqual([
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'a/bad.ts', 1, 'a'],
      ['INTRA_LAYER_CYCLE', 'alpha/x.ts', 1, 'alpha <-> beta'],
      ['FORBIDDEN_IMPORT', 'app/main.ts', 2, '.'],
      ['FORBIDDEN_IMPORT', 'app/main.ts', 3, 'legacy'],
      ['FORBIDDEN_IMPORT', 'app/main.ts', 3, '.'],
      ['PURE_ROOT_FORBIDDEN_IMPORT', 'index.ts', 1, '.'],
    ]);
  });

  test('preserves source line numbers for module.require, parenthesized dynamic import, and LS/PS/CR line terminators (CB-MISSING-SOURCE-LINES)', () => {
    const repo = createRepo({
      '.ai/harness/policy.json': JSON.stringify({ rules: { CodeBoundaries: { enabled: true, pure_roots: ['src'] } } }),
      'src/mod-req.cjs': [
        'const a = module.require("node:fs");',
        'const b = module["require"]("node:path");',
        'const { require: req } = module;',
        'const c = req("node:os");',
        'const m = module;',
        'const d = m.require("node:net");',
        'module.exports = [a, b, c, d];',
        '',
      ].join('\n'),
      'src/paren-dyn.ts': [
        'export const a = import(("node:fs"));',
        'export const b = import((("node:path")), {});',
        '',
      ].join('\n'),
      'src/ls-term.ts': '// comment\u2028import "node:fs";\n',
      'src/ps-term.ts': '// comment\u2029import "node:path";\n',
      'src/cr-term.ts': '// comment\rimport "node:os";\r',
      'src/ls-in-string.ts': 'const s = "a\u2028b";\nimport "node:net";\nexport { s };\n',
    });
    const run = runCli(repo, ['CodeBoundaries', '--json']);
    expect(run.status).toBe(1);
    const parsed = JSON.parse(run.stdout.trim());
    expect(parsed.violations.map((v: { file: string; line: number | null; reason: string }) => [
      v.file,
      v.line,
      v.reason.match(/module "([^"]+)"/)?.[1],
    ])).toEqual([
      ['src/cr-term.ts', 2, 'node:os'],
      ['src/ls-in-string.ts', 3, 'node:net'],
      ['src/ls-term.ts', 2, 'node:fs'],
      ['src/mod-req.cjs', 1, 'node:fs'],
      ['src/mod-req.cjs', 2, 'node:path'],
      ['src/mod-req.cjs', 4, 'node:os'],
      ['src/mod-req.cjs', 6, 'node:net'],
      ['src/paren-dyn.ts', 1, 'node:fs'],
      ['src/paren-dyn.ts', 2, 'node:path'],
      ['src/ps-term.ts', 2, 'node:path'],
    ]);
  });
});
