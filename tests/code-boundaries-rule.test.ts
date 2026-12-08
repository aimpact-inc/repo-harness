import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  CODE_BOUNDARIES_RESULT_SCHEMA,
  DEFAULT_FORBIDDEN_IMPORT_FIX,
  describeCodeBoundaries,
  evaluateCodeBoundaries,
  readCodeBoundariesConfig,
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
    const known = new Set(['src/core/a.ts', 'src/effects/db.ts', 'src/core/beta/index.ts']);
    expect(resolveRelativeImportPath('src/core/a.ts', '../effects/db.js', known)).toBe('src/effects/db.ts');
    expect(resolveRelativeImportPath('src/core/a.ts', '../effects/db', known)).toBe('src/effects/db.ts');
    expect(resolveRelativeImportPath('src/core/a.ts', './beta', known)).toBe('src/core/beta/index.ts');
    expect(resolveRelativeImportPath('src/core/a.ts', '../../../outside', known)).toBeNull();
    expect(resolveRelativeImportPath('src/core/a.ts', 'node:fs', known)).toBeNull();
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

    // Converting --base to optional for CodeBoundaries keeps --base required for TestBudget and AdrContract.
    const testBudgetNoBase = runCli(unknownField, ['TestBudget', '--head', 'HEAD']);
    expect(testBudgetNoBase.status).toBe(2);
    expect(testBudgetNoBase.stderr).toContain("required option '--base <rev>' not specified");

    const adrNoBase = runCli(unknownField, ['AdrContract']);
    expect(adrNoBase.status).toBe(2);
    expect(adrNoBase.stderr).toContain("required option '--base <rev>' not specified");
  });
});
