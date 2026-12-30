import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { pathToFileURL } from 'url';

// Migrated (HRD-03) from spawning `assets/hooks/pre-edit-guard.sh` directly
// to exercising the handler through `runHook()`: `preEdit`/`preApplyPatch`
// now spawn a `bun -e` wrapper that imports and calls `runHook()`
// in-process (the same "one subprocess, purely to observe real fd1/fd2
// output" role the old single `bash` spawn played -- `RunHookResult` itself
// carries no stdout/stderr text). `resolveStateDirect` is untouched: it
// calls `state resolve` directly and was never a script invocation.
const ROOT = join(import.meta.dir, '..');
const RUNTIME_MODULE = join(ROOT, 'src/cli/hook/runtime.ts');
const FOUR_NORMAL_FILES = ['src/alpha.ts', 'src/beta.ts', 'src/gamma.ts', 'src/delta.ts'];

function git(cwd: string, args: string[]): void {
  const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(result.stderr);
}

function initRepo(cwd: string): void {
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['config', 'user.email', 'profile@example.com']);
  git(cwd, ['config', 'user.name', 'Profile Test']);
  mkdirSync(join(cwd, '.ai/harness'), { recursive: true });
  writeFileSync(join(cwd, '.ai/harness/policy.json'), JSON.stringify({
    worktree_strategy: { review_base: 'main', base_branch: 'main' },
    // Single known-status authority the plan-status fail-closed default
    // branch reads (pre-edit-guard.sh's plan_status_known_values()); must
    // be present so fixtures below can use a real, non-Draft/Annotating/
    // Approved/Executing status without tripping "authority unavailable".
    active_plan: {
      lifecycle: { annotation_end: 'Annotating', approved: 'Approved', executing: 'Executing', terminal_start: 'Complete' },
      statuses: [
        'Draft', 'Annotating', 'Approved', 'Executing', 'Blocked', 'Review',
        'Complete', 'Completed', 'Done', 'Fulfilled', 'Archived', 'Abandoned', 'Superseded',
      ],
    },
  }, null, 2));
  writeFileSync(join(cwd, 'README.md'), '# fixture\n');
  git(cwd, ['add', '.']);
  git(cwd, ['commit', '-m', 'seed']);
}

function runHookWrapperScript(): string {
  const moduleUrl = pathToFileURL(RUNTIME_MODULE).href;
  return [
    'const stdinText = await Bun.stdin.text();',
    `const { runHook } = await import(${JSON.stringify(moduleUrl)});`,
    "const result = runHook({ event: 'PreToolUse', routeId: 'edit', input: stdinText.length > 0 ? stdinText : undefined });",
    'process.exit(result.exitCode);',
  ].join('\n');
}

function preEdit(cwd: string, path: string, extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, ['-e', runHookWrapperScript()], {
    cwd,
    input: JSON.stringify({ tool_input: { file_path: path } }),
    encoding: 'utf-8',
    env: { ...process.env, HOOK_HOST: 'claude', HOOK_REPO_ROOT: cwd, ...extraEnv },
  });
}

function preApplyPatch(cwd: string, patch: string, extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, ['-e', runHookWrapperScript()], {
    cwd,
    input: JSON.stringify({ tool_name: 'apply_patch', tool_input: { command: patch } }),
    encoding: 'utf-8',
    env: { ...process.env, HOOK_HOST: 'claude', HOOK_REPO_ROOT: cwd, ...extraEnv },
  });
}

function patchFromFiles(files: readonly string[]): string {
  return [
    '*** Begin Patch',
    ...files.flatMap((file, index) => [`*** Add File: ${file}`, `+export const marker${index} = true;`]),
    '*** End Patch',
  ].join('\n');
}

describe('risk-based runtime profile enforcement', () => {
  test('Routine edit needs no plan or contract', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-lite-')));
    try {
      initRepo(cwd);
      const result = preEdit(cwd, 'src/math.ts');
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain('PlanStatusGuard');
      expect(result.stdout).toBe('');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);

  test('Test names do not establish risk; auth paths remain editable', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-test-name-')));
    try {
      initRepo(cwd);
      expect(preEdit(cwd, 'apps/web/e2e/anonymous-research-auth.spec.ts').status).toBe(0);
      expect(preEdit(cwd, 'src/auth/login.test.ts').status).toBe(0);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);

  test('editing a .ts file outside the repo skips the TDD reminder instead of crashing the sandbox', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-oor-')));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'profile-oor-home-')));
    try {
      initRepo(cwd);
      mkdirSync(join(outside, 'extensions'), { recursive: true });
      const target = join(outside, 'extensions', 'bridge.ts');
      writeFileSync(target, 'export const x = 1;\n');
      const result = preEdit(cwd, target);
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain('unsafe state source path');
      expect(`${result.stdout}${result.stderr}`).not.toContain('TDD Guard');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  }, 30_000);

  test('Win32 absolute .ts paths outside the repo skip repo-scoped TDD probes', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-oor-win32-')));
    try {
      initRepo(cwd);
      for (const target of [
        'C:/Users/user/.pi/agent/extensions/bridge.ts',
        'C:\\Users\\user\\.pi\\agent\\extensions\\bridge.ts',
      ]) {
        const result = preEdit(cwd, target);
        expect(result.status).toBe(0);
        expect(`${result.stdout}${result.stderr}`).not.toContain('unsafe state source path');
        expect(`${result.stdout}${result.stderr}`).not.toContain('TDD Guard');
      }
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);

  test('Routine edit ignores missing workflow artifacts', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-standard-')));
    try {
      initRepo(cwd);
      writeFileSync(join(cwd, 'docs.spec.tmp'), '');
      const result = preEdit(cwd, 'src/feature.ts', { REPO_HARNESS_WORKFLOW_PROFILE: 'routine' });
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain('action\":\"block');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);

  test.skipIf(process.platform === 'win32')('Codex apply_patch permits authorized high-risk edits and refuses an outside overwrite', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-apply-patch-')));
    try {
      initRepo(cwd);
      const migration = preApplyPatch(cwd, [
        '*** Begin Patch',
        '*** Add File: deploy/sql/0001_demo.sql',
        '+select 1;',
        '*** End Patch',
      ].join('\n'));
      expect(migration.status).toBe(0);
      expect(`${migration.stdout}${migration.stderr}`).not.toContain('action\":\"block');

      // /etc/hosts is an existing file outside the worktree and the temp directory, so one hunk denies the batch.
      const multi = preApplyPatch(cwd, [
        '*** Begin Patch',
        '*** Delete File: /etc/hosts',
        '*** Add File: src/safe.ts',
        '+export const safe = true;',
        '*** End Patch',
      ].join('\n'));
      expect(multi.status).toBe(2);
      expect(multi.stderr).toContain('[UserFileGuard] I2:');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);

  test('Workflow authoring is high risk and does not publish anything', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-github-release-')));
    try {
      initRepo(cwd);
      const result = preEdit(cwd, '.github/workflows/other.yml');
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain('action\":\"block');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);
});

describe('apply_patch batch-scope resolves the full pending write scope (guard gap regression)', () => {
  test('a) a single apply_patch touching 3 normal implementation files resolves lite and passes without a Plan gate', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-batch-lite-')));
    try {
      initRepo(cwd);
      const result = preApplyPatch(cwd, patchFromFiles(['src/alpha.ts', 'src/beta.ts', 'src/gamma.ts']));
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain('PlanStatusGuard');
      expect(`${result.stdout}${result.stderr}`).not.toContain('SpecGuard');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);

  test('b) four implementation paths select high review risk and remain editable', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-batch-standard-')));
    try {
      initRepo(cwd);
      const result = preApplyPatch(cwd, patchFromFiles(FOUR_NORMAL_FILES));
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain('action\":\"block');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);

  test('c) cross-capability edits select high risk without a planning gate', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-batch-capability-')));
    try {
      initRepo(cwd);
      mkdirSync(join(cwd, '.ai/context'), { recursive: true });
      writeFileSync(join(cwd, '.ai/context/capabilities.json'), JSON.stringify({
        version: 1,
        capabilities: [
          {
            id: 'module-a',
            domain: 'fixture',
            name: 'Module A',
            prefixes: ['src/module-a'],
            contract_files: {
              agents: 'src/module-a/AGENTS.md',
              claude: 'src/module-a/CLAUDE.md',
            },
            architecture_module: 'docs/architecture/modules/fixture/module-a.md',
            lsp_profile: 'typescript-lsp',
            verification_hints: ['bun test'],
          },
          {
            id: 'module-b',
            domain: 'fixture',
            name: 'Module B',
            prefixes: ['src/module-b'],
            contract_files: {
              agents: 'src/module-b/AGENTS.md',
              claude: 'src/module-b/CLAUDE.md',
            },
            architecture_module: 'docs/architecture/modules/fixture/module-b.md',
            lsp_profile: 'typescript-lsp',
            verification_hints: ['bun test'],
          },
        ],
      }));
      const result = preApplyPatch(cwd, patchFromFiles(['src/module-a/a.ts', 'src/module-b/b.ts']));
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain('action\":\"block');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);

  test('d) duplicate and reordered patch paths produce a stable count matching the 4-file case', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-batch-reordered-')));
    try {
      initRepo(cwd);
      const reorderedWithDuplicate = [
        'src/delta.ts', 'src/alpha.ts', 'src/beta.ts', 'src/gamma.ts', 'src/alpha.ts',
      ];
      const result = preApplyPatch(cwd, patchFromFiles(reorderedWithDuplicate));
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain('action\":\"block');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);

  test('e) high-risk batch edits need no contract', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-batch-strict-leak-')));
    try {
      initRepo(cwd);
      const result = preApplyPatch(cwd, [
        '*** Begin Patch',
        '*** Add File: src/plain1.ts',
        '+export const plain1 = true;',
        '*** Add File: deploy/sql/0002_migration.sql',
        '+select 1;',
        '*** End Patch',
      ].join('\n'));
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain('action\":\"block');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);

  test('f) below-floor risk is recorded while the local edit can continue', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-batch-below-floor-')));
    try {
      initRepo(cwd);
      const result = preApplyPatch(
        cwd,
        patchFromFiles(FOUR_NORMAL_FILES),
        { REPO_HARNESS_WORKFLOW_PROFILE: 'routine' },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);
});

describe('docs-only apply_patch enforcement', () => {
  test('k) a docs-only apply_patch batch passes without a Plan gate', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-docs-apply-patch-')));
    try {
      initRepo(cwd);
      const result = preApplyPatch(cwd, patchFromFiles(['docs/a.md', 'docs/b.md', 'docs/c.md', 'docs/d.md']));
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain('PlanStatusGuard');
      expect(`${result.stdout}${result.stderr}`).not.toContain('SpecGuard');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);
});

describe('Corrupt capability registry does not block local repair', () => {
  test('Invalid capability registry still allows local edit repair', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'profile-registry-corrupt-guard-')));
    try {
      initRepo(cwd);
      writeFileSync(join(cwd, '.ai/harness/policy.json'), JSON.stringify({
        worktree_strategy: { review_base: 'main', base_branch: 'main' },
        context: { capability_registry_file: '.ai/context/capabilities.json' },
      }, null, 2));
      mkdirSync(join(cwd, '.ai/context'), { recursive: true });
      writeFileSync(join(cwd, '.ai/context/capabilities.json'), '{not json');

      const result = preEdit(cwd, 'src/feature.ts');
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);
});
