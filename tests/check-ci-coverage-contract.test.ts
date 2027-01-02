import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { analyzeAffectedTests, discoverDailyInputs, localImportClosure, selectAffectedTests, selectCoverage, parseRawDiff, type RawDiffRecord } from '../scripts/select-ci-coverage';
import { auditDroppedTests } from '../scripts/ci-edge-audit';
import { sourceKey, type PathReference } from '../scripts/ci-path-consumers';
import { replayNeedsSource } from '../scripts/replay-ci-coverage';
import { changelogPreamble, checkReleasedSections, fragmentMessage, releasedSections, sectionDrift, unreleasedHeading, withoutUnreleasedSection } from '../scripts/check-changelog-released-sections';
import { assemble, FRAGMENT_PATH_FORM, fragmentPaths, isFragmentPath, KEPT_FILE, parseFragment, renderSection } from '../scripts/changelog-fragments';
import type { ArchitectureDebtOutputV1 } from '../src/cli/commands/architecture-debt-report';
import { ARCHCTX_REQUIRED_VERSION } from '../src/core/architecture/projection';
import { ArchctxClient, runArchctxIndexSeed } from '../src/effects/architecture/archctx-provider';
import { fixtureCommit, fixtureGit, fixtureWrite, fixtureYaml, moduleRepository } from './helpers/module-repository';

const ROOT = resolve(import.meta.dir, '..');
const workflow = Bun.YAML.parse(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')) as any;
const sha = '1'.repeat(40);
const input = { eventName: 'pull_request', event: { pull_request: { draft: true, base: { sha } } }, headSha: sha, actualHead: sha, testedBase: sha };

function writeSelectionFixture(write: (path: string, content: string) => void) {
  write('bunfig.toml', '[test]\npreload = ["./tests/preload.ts"]\n');
  write('tests/preload.ts', 'export {};');
  write('tests/home.test.ts', 'export {};');
  write('package.json', JSON.stringify({ scripts: {} }));
}

const record = `:100644 100644 ${sha} ${sha} M\0src/feature.ts\0`;

describe('single affected verification and daily fallback (extended)', () => {
  test('documentation diffs select named readers; root-process consumers run daily; program-input documents select their readers', () => {
    const repo = mkdtempSync(join(tmpdir(), 'rh-ci-documentation-selection-'));
    const git = (...args: string[]) => { const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' }); if (result.status !== 0) throw Error(result.stderr); return result.stdout.trim(); };
    const write = (path: string, content: string) => { mkdirSync(resolve(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), content); };
    try {
      writeSelectionFixture(write);
      git('init', '-q'); git('config', 'user.name', 'CI fixture'); git('config', 'user.email', 'ci@example.invalid'); git('config', 'commit.gpgsign', 'false');
      write('tsconfig.json', JSON.stringify({ compilerOptions: { noEmit: true }, include: ['src/**/*.ts', 'tests/**/*.ts'] }));
      for (const document of ['docs/guide.md', 'docs/helper.md', 'docs/unread.md', 'docs/named.md', 'docs/area/page.md', 'docs/glob/one.md', 'references/guide.md', 'references/unread.md', 'tasks/lessons.md']) write(document, '# Document');
      // Targets: a module document, and a code path outside docs/architecture/ that the manifest must not turn into documentation.
      const manifest = (extra = {}) => JSON.stringify({ targets: { module: { path: 'docs/architecture/modules/x.md' }, outside: { path: 'src/manifest.ts' }, generated: { path: 'docs/architecture/generated.svg' } }, ...extra });
      write('docs/architecture/.projection-manifest.json', manifest());
      write('docs/architecture/modules/x.md', '# Module');
      write('docs/architecture/generated.svg', '<svg/>');
      write('docs/architecture/source.ts', 'export const source = 1;');
      write('tests/architecture-source.test.ts', "import { source } from '../docs/architecture/source';");
      write('docs/architecture/diagrams/not-a-target.mmd', 'graph TD');
      write('tests/modules.test.ts', "import { join } from 'node:path'; import { readdirSync } from 'node:fs'; const ROOT = join(import.meta.dir, '..'); readdirSync(join(ROOT, 'docs/architecture/modules'));");
      write('src/feature.ts', "export const targetDirectories = ['docs', 'plans'];");
      write('src/manifest.ts', "import { readFileSync } from 'node:fs'; import { join } from 'node:path'; export const manifest = () => readFileSync(join(import.meta.dir, '../docs/architecture/.projection-manifest.json'));");
      write('tests/feature.test.ts', "import { targetDirectories } from '../src/feature';");
      write('tests/manifest.test.ts', "import { manifest } from '../src/manifest'; import { join } from 'node:path'; import { readFileSync } from 'node:fs'; readFileSync(join(import.meta.dir, '..', 'docs/architecture/.projection-manifest.json'));");
      write('tests/guide.test.ts', "import { join } from 'node:path'; import { readFileSync } from 'node:fs'; const ROOT = join(import.meta.dir, '..'); readFileSync(join(ROOT, 'docs/guide.md'));");
      write('tests/ref-guide.test.ts', "import { join } from 'node:path'; import { readFileSync } from 'node:fs'; const ROOT = join(import.meta.dir, '..'); readFileSync(join(ROOT, 'references/guide.md'));");
      write('tests/helpers/doc.ts', "import { join } from 'node:path'; import { readFileSync } from 'node:fs'; export const helper = () => readFileSync(join(import.meta.dir, '../..', 'docs/helper.md'));");
      write('tests/helper.test.ts', "import { helper } from './helpers/doc';");
      // The named-checkout rule: a fixture read of a tracked guide name in a test that resolves checkout code.
      write('tests/named.test.ts', "import { join } from 'node:path'; import { mkdtempSync, readFileSync } from 'node:fs'; const CLI = join(import.meta.dir, '..', 'src/feature.ts'); readFileSync(join(mkdtempSync('fixture'), 'docs/named.md'));");
      write('tests/directory.test.ts', "import { join } from 'node:path'; import { readdirSync } from 'node:fs'; const ROOT = join(import.meta.dir, '..'); readdirSync(join(ROOT, 'docs/area'));");
      write('tests/glob.test.ts', "import { join } from 'node:path'; import { readFileSync } from 'node:fs'; const ROOT = join(import.meta.dir, '..'); for (const name of process.argv) readFileSync(join(ROOT, 'docs/glob', name));");
      write('tests/root.test.ts', "import { join } from 'node:path'; import { spawnSync } from 'node:child_process'; const ROOT = join(import.meta.dir, '..'); spawnSync('bun', ['scripts/check.ts'], { cwd: ROOT });");
      git('add', '.'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
      const event = join(repo, '.git/event.json'); const output = join(repo, '.git/output'); const selected = join(repo, '.ci-affected-tests.json');
      const rows: [string, string[], string, string[] | null, string?, string?][] = [
        ['named read', ['docs/guide.md', 'tasks/lessons.md'], 'affected', ['tests/guide.test.ts']],
        ['helper import', ['docs/helper.md'], 'affected', ['tests/helper.test.ts']],
        ['root-process consumer runs daily only', ['docs/unread.md'], 'documentation', null],
        ['directory prefix', ['docs/area/page.md'], 'affected', ['tests/directory.test.ts']],
        ['glob', ['docs/glob/one.md'], 'affected', ['tests/glob.test.ts']],
        // Deleted documents are matched as well: the base tree still names them.
        ['deleted document keeps its named reader', ['-docs/named.md'], 'affected', ['tests/named.test.ts']],
        ['mixed diff keeps every documentation consumer', ['docs/unread.md', 'src/feature.ts'], 'affected', ['tests/directory.test.ts', 'tests/feature.test.ts', 'tests/glob.test.ts', 'tests/guide.test.ts', 'tests/helper.test.ts', 'tests/manifest.test.ts', 'tests/modules.test.ts', 'tests/named.test.ts', 'tests/ref-guide.test.ts', 'tests/root.test.ts']],
        ['manifest is ordinary documentation and keeps named test', ['docs/architecture/.projection-manifest.json'], 'affected', ['tests/manifest.test.ts']],
        ['old module document keeps directory reader', ['docs/architecture/.projection-manifest.json', 'docs/architecture/modules/x.md'], 'affected', ['tests/manifest.test.ts', 'tests/modules.test.ts']],
        ['manifest with a source path still selects source tests', ['docs/architecture/.projection-manifest.json', 'src/feature.ts'], 'affected', ['tests/directory.test.ts', 'tests/feature.test.ts', 'tests/glob.test.ts', 'tests/guide.test.ts', 'tests/helper.test.ts', 'tests/manifest.test.ts', 'tests/modules.test.ts', 'tests/named.test.ts', 'tests/ref-guide.test.ts', 'tests/root.test.ts']],
        ['code path that a target names stays affected without the manifest', ['src/manifest.ts'], 'affected', ['tests/manifest.test.ts']],
        ['manifest cannot exclude external source coverage', ['docs/architecture/.projection-manifest.json', 'src/manifest.ts'], 'affected', ['tests/directory.test.ts', 'tests/glob.test.ts', 'tests/guide.test.ts', 'tests/helper.test.ts', 'tests/manifest.test.ts', 'tests/modules.test.ts', 'tests/named.test.ts', 'tests/ref-guide.test.ts', 'tests/root.test.ts']],
        ['actual TypeScript under architecture docs stays source', ['docs/architecture/source.ts'], 'affected', ['tests/architecture-source.test.ts']],
        ['unlisted diagram is ordinary documentation', ['docs/architecture/diagrams/not-a-target.mmd'], 'documentation', null],
        ['old static diagram with code still selects real source tests', ['docs/architecture/generated.svg', 'src/feature.ts'], 'affected', ['tests/directory.test.ts', 'tests/feature.test.ts', 'tests/glob.test.ts', 'tests/guide.test.ts', 'tests/helper.test.ts', 'tests/manifest.test.ts', 'tests/modules.test.ts', 'tests/named.test.ts', 'tests/ref-guide.test.ts', 'tests/root.test.ts']],
        ['malformed manifest no longer stops selection', ['docs/architecture/.projection-manifest.json'], 'affected', ['tests/manifest.test.ts'], '{}'],
        ['deleted manifest no longer stops selection and keeps reader', ['-docs/architecture/.projection-manifest.json', 'docs/architecture/modules/x.md'], 'affected', ['tests/manifest.test.ts', 'tests/modules.test.ts']],
        ['unparseable manifest cannot prevent mixed source coverage', ['docs/architecture/.projection-manifest.json', 'src/feature.ts'], 'affected', ['tests/directory.test.ts', 'tests/feature.test.ts', 'tests/glob.test.ts', 'tests/guide.test.ts', 'tests/helper.test.ts', 'tests/manifest.test.ts', 'tests/modules.test.ts', 'tests/named.test.ts', 'tests/ref-guide.test.ts', 'tests/root.test.ts'], 'not-json'],
        ['no reader', ['tasks/lessons.md'], 'documentation', null],
        ['unconsumed reference doc is documentation', ['references/unread.md'], 'documentation', null],
        ['named reference doc read', ['references/guide.md'], 'affected', ['tests/ref-guide.test.ts']],
      ];
      for (const [name, changed, mode, tests, manifestText, message] of rows) {
        rmSync(selected, { force: true }); git('checkout', '-q', '-B', 'candidate', base);
        for (const path of changed) {
          if (path.startsWith('-')) rmSync(join(repo, path.slice(1)));
          else write(path, path.endsWith('.json') ? (manifestText ?? manifest({ changed: true })) : `${readFileSync(join(repo, path), 'utf8')}\nchanged\n`);
        }
        git('add', '.'); git('commit', '-qm', name); const prHead = git('rev-parse', 'HEAD');
        const head = git('commit-tree', git('rev-parse', `${prHead}^{tree}`), '-p', base, '-p', prHead, '-m', 'GitHub merge candidate');
        git('checkout', '-q', '--detach', head);
        writeFileSync(event, JSON.stringify({ number: 42, pull_request: { number: 42, base: { sha: base }, head: { sha: prHead } } }));
        writeFileSync(output, '');
        const result = spawnSync(process.execPath, [join(ROOT, 'scripts/select-ci-coverage.ts')], { cwd: repo, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/42/merge', GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output, GITHUB_SHA: head } });
        if (mode === 'error') { expect({ name, failed: result.status !== 0, stderr: result.stderr.includes(message!) }).toEqual({ name, failed: true, stderr: true }); continue; }
        expect({ name, status: result.status }, result.stderr).toEqual({ name, status: 0 });
        expect({ name, output: readFileSync(output, 'utf8') }).toEqual({ name, output: `mode=${mode}\nsha=${head}\nbase=${base}\n` });
        expect({ name, plan: existsSync(selected) ? JSON.parse(readFileSync(selected, 'utf8')) : null }).toEqual({ name, plan: tests && [tests] });
      }
      // The local affected lane stops after a documentation selection; an affected selection goes on to typecheck.
      for (const file of ['scripts/check-ci.sh', 'scripts/lib/ci-run-tests.sh', 'scripts/lib/architecture-plugin.sh', 'scripts/select-test-suite.ts']) write(file, readFileSync(join(ROOT, file), 'utf8'));
      // The shard plan reader is real; every other bun command is logged only.
      write('bin/bun', '#!/bin/bash\necho "bun $*" >> "$BUN_LOG"\nif [ "$1" = scripts/select-test-suite.ts ]; then exec "$REAL_BUN" "$@"; fi\nif [ "$1" = scripts/select-ci-coverage.ts ]; then echo "mode=$SELECTED_MODE"; fi\n');
      spawnSync('chmod', ['+x', join(repo, 'bin/bun')]);
      writeFileSync(selected, '[[]]');
      for (const [mode, typecheck] of [['documentation', false], ['affected', true]] as const) {
        const log = join(repo, `.git/bun-${mode}.log`);
        const lane = spawnSync('/bin/bash', [join(repo, 'scripts/check-ci.sh'), 'affected', '--base', base], { cwd: repo, encoding: 'utf8',
          env: { PATH: `${join(repo, 'bin')}:/usr/bin:/bin`, HOME: repo, BUN_LOG: log, SELECTED_MODE: mode, REAL_BUN: process.execPath } });
        expect({ mode, status: lane.status }, lane.stderr).toEqual({ mode, status: 0 });
        expect({ mode, exit: lane.stdout.includes('[ci] Documentation-only diff: no build or test job.') }).toEqual({ mode, exit: !typecheck });
        expect({ mode, typecheck: readFileSync(log, 'utf8').includes('bun run check:type') }).toEqual({ mode, typecheck });
      }
      for (const [event, typecheck] of [['pull_request', false], ['workflow_dispatch', true]] as const) {
        const log = join(repo, `.git/bun-${event}.log`);
        const shard = spawnSync('/bin/bash', [join(repo, 'scripts/check-ci.sh'), 'affected'], { cwd: repo, encoding: 'utf8',
          env: { PATH: `${join(repo, 'bin')}:/usr/bin:/bin`, HOME: repo, BUN_LOG: log, GITHUB_EVENT_NAME: event, CI_SHARD: '0/1', REAL_BUN: process.execPath } });
        expect(shard.status, shard.stderr).toBe(0);
        expect(readFileSync(log, 'utf8').includes('bun run check:type')).toBe(typecheck);
      }
      // A shard whose plan does not hold one array per shard starts no test.
      writeFileSync(selected, JSON.stringify([['tests/feature.test.ts']]));
      const shardLog = join(repo, '.git/bun-shard.log');
      const shard = spawnSync('/bin/bash', [join(repo, 'scripts/check-ci.sh'), 'affected'], { cwd: repo, encoding: 'utf8',
        env: { PATH: `${join(repo, 'bin')}:/usr/bin:/bin`, HOME: repo, BUN_LOG: shardLog, CI_SHARD: '1/3', REAL_BUN: process.execPath } });
      expect(shard.status).not.toBe(0);
      expect(shard.stderr).toContain('Invalid shard plan');
      expect(readFileSync(shardLog, 'utf8')).not.toContain('build:hook-bundle');
    } finally { rmSync(repo, { recursive: true, force: true }); }
  }, 120_000);

  test('local base selects committed, staged, unstaged and untracked changes with removed import edges', () => {
    const repo = mkdtempSync(join(tmpdir(), 'rh-ci-local-selection-'));
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      if (result.status !== 0) throw Error(result.stderr);
      return result.stdout.trim();
    };
    const write = (path: string, content: string) => {
      mkdirSync(resolve(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), content);
    };
    const select = (...args: string[]) => spawnSync(process.execPath, [join(ROOT, 'scripts/select-ci-coverage.ts'), ...args], {
      cwd: repo, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_PATH: '', GITHUB_OUTPUT: '' },
    });
    const selected = () => JSON.parse(readFileSync(join(repo, '.ci-affected-tests.json'), 'utf8'));
    try {
      writeSelectionFixture(write);
      git('init', '-q'); git('config', 'user.name', 'CI fixture'); git('config', 'user.email', 'ci@example.invalid'); git('config', 'commit.gpgsign', 'false');
      for (const name of ['committed', 'staged', 'unstaged', 'deleted']) {
        write(`src/${name}.ts`, 'export const value=1;');
        write(`tests/${name}.test.ts`, `import { value } from '../src/${name}';`);
      }
      write('src/deleted-consumer.ts', "import { value } from './deleted'; export { value };");
      write('tests/deleted.test.ts', "import { value } from '../src/deleted-consumer';");
      git('add', '.'); git('commit', '-qm', 'base');
      git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));
      expect(select('--base', 'origin/main').status).toBe(0);
      expect(selected()).toEqual([[]]);
      write('src/committed.ts', 'export const value=2;'); git('add', 'src/committed.ts'); git('commit', '-qm', 'candidate');
      write('src/staged.ts', 'export const value=2;'); git('add', 'src/staged.ts');
      write('src/unstaged.ts', 'export const value=2;');
      git('rm', '-q', 'src/deleted.ts'); write('src/deleted-consumer.ts', 'export const value=2;');
      write('src/untracked.ts', 'export const value=1;');
      write('tests/untracked.test.ts', "import { value } from '../src/untracked';");
      const result = select('--base', 'origin/main');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('mode=affected');
      expect(selected()).toEqual([['tests/committed.test.ts', 'tests/deleted.test.ts', 'tests/staged.test.ts', 'tests/unstaged.test.ts', 'tests/untracked.test.ts']]);
      expect(select('--base', 'origin/main').status).toBe(0);
      write('unknown/product.conf', 'unknown');
      const unknown = select('--base', 'origin/main');
      expect(unknown.status, unknown.stderr).toBe(0);
      expect(select('--base', 'missing-ref').status).not.toBe(0);
      expect(select('--base').status).not.toBe(0);
      expect(select('--base', 'origin/main', '--extra').status).not.toBe(0);
      write('tests/invalid\nname.test.ts', 'export {};');
      expect(select('--base', 'origin/main').stderr).toContain('invalid-diff');
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  test('actual PR selector never emits a green empty plan when a dedicated verification consumer is removed', () => {
    const repo = mkdtempSync(join(tmpdir(), 'rh-ci-uncovered-selection-'));
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      if (result.status !== 0) throw Error(result.stderr);
      return result.stdout.trim();
    };
    const write = (path: string, content: string) => {
      mkdirSync(resolve(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), content);
    };
    const fixture = 'evals/fixtures/current.json';
    const workflow = '.github/workflows/desktop.yml';
    const desktop = 'desktop/app/App.tsx';
    const suite = 'tests/run-skill-evals.test.ts';
    const selected = join(repo, '.ci-affected-tests.json');
    const event = join(repo, '.git/event.json');
    const output = join(repo, '.git/output');
    try {
      writeSelectionFixture(write);
      write(workflow, 'name: Desktop');
      write(desktop, 'export const current = 1;');
      write(fixture, '{"value":1}');
      write(suite, 'export {};');
      write('src/unmapped.ts', 'export const value = 1;');
      git('init', '-q');
      git('config', 'user.name', 'CI fixture'); git('config', 'user.email', 'ci@example.invalid'); git('config', 'commit.gpgsign', 'false');
      git('add', '.'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
      const scenarios = [
        { name: 'desktop workflow removed', delete: workflow, change: desktop, contents: 'export const current = 2;', missing: [desktop, workflow] },
        { name: 'eval consumer removed', delete: suite, change: fixture, contents: '{"value":2}', missing: [fixture] },
        { name: 'ordinary unmapped source', delete: null, change: 'src/unmapped.ts', contents: 'export const value = 2;', missing: [] },
      ];
      for (const scenario of scenarios) {
        rmSync(selected, { force: true });
        git('checkout', '-q', '-B', 'candidate', base);
        if (scenario.delete) git('rm', '-q', scenario.delete);
        write(scenario.change, scenario.contents);
        git('add', '.'); git('commit', '-qm', scenario.name);
        const candidate = git('rev-parse', 'HEAD');
        const head = git('commit-tree', git('rev-parse', `${candidate}^{tree}`), '-p', base, '-p', candidate, '-m', 'GitHub merge candidate');
        git('checkout', '-q', '--detach', head);
        writeFileSync(event, JSON.stringify({ number: 42, pull_request: { number: 42, base: { sha: base }, head: { sha: candidate } } }));
        writeFileSync(output, '');
        const result = spawnSync(process.execPath, [join(ROOT, 'scripts/select-ci-coverage.ts')], { cwd: repo, encoding: 'utf8',
          env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/42/merge', GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output, GITHUB_SHA: head } });
        if (scenario.missing.length) {
          expect(result.status, scenario.name).not.toBe(0);
          for (const path of scenario.missing) expect(result.stderr).toContain(path);
          expect(existsSync(selected)).toBe(false);
          expect(readFileSync(output, 'utf8')).toBe('');
        } else {
          expect(result.status, result.stderr).toBe(0);
          expect(JSON.parse(readFileSync(selected, 'utf8'))).toEqual([['tests/home.test.ts', suite]]);
          expect(readFileSync(output, 'utf8')).toContain('mode=affected');
        }
      }
    } finally { rmSync(repo, { recursive: true, force: true }); }
  }, 120_000);

  test('local affected shell rejects invalid base arguments before running a gate', () => {
    for (const args of [['affected', '--base'], ['all', '--base', 'origin/main'], ['affected', '--base', '--bad'], ['affected', '--base', 'origin/main', '--extra'],
      ['architecture'], ['architecture', '--base', 'origin/main'], ['architecture-advisory'], ['architecture-advisory', '--base']]) {
      const result = spawnSync('/bin/bash', [join(ROOT, 'scripts/check-ci.sh'), ...args], { encoding: 'utf8' });
      expect(result.status).toBe(2); expect(result.stderr).toContain('Usage:');
      expect(result.stdout).not.toContain('[ci] install');
    }
  });

  test('retired static architecture job is absent; actual PR constraints remain in the required static job', () => {
    const { jobs } = workflow;
    expect(jobs.architecture).toBeUndefined();
    expect(jobs.governance.steps.some((step: any) => step.run === 'bash scripts/check-ci.sh governance')).toBe(true);
    const reporter = Bun.YAML.parse(readFileSync(join(ROOT, '.github/workflows/ci-report.yml'), 'utf8')) as any;
    expect(reporter.jobs.report.steps.some((step: any) => step.with?.pattern?.includes('architecture-freshness'))).toBe(false);
    expect(reporter.jobs.report.permissions).toEqual({ actions: 'read', contents: 'read', issues: 'write' });

    const statics = jobs['static-checks'];
    expect(statics.permissions).toBeUndefined();
    expect(jobs.required.steps[0].env.STATIC_RESULT).toBe('${{ needs.static-checks.result }}');
    expect(statics.steps.some((step: any) => step.with?.path === '.git/repo-harness/cache/arch-debt')).toBe(false);
    const warn = statics.steps.find((step: any) => step.name === 'PR architecture constraint and evidence');
    expect(warn.env).toEqual({ BASE_SHA: '${{ github.event.pull_request.base.sha }}', CI_SKIP_INSTALL: '1' });
    expect(statics.steps.find((step: any) => step.uses === 'actions/checkout@v4').with['fetch-depth']).toBe(0);
  });
});

describe('architecture lanes', () => {
  const debtItem = (n: number, capabilityIds: string[] = [`capability.module-${n}`]) => ({
    id: `debt.${String(n).padStart(4, '0')}`, kind: 'flow-proof-failed', nodeIds: capabilityIds, capabilityIds, paths: [`src/module-${n}.ts`],
    reasonCode: 'no-direct-call', action: 'archctx flows check --json', details: {} });
  const debt = (introduced: unknown[], coverage: { head?: string; headCodes?: string[]; base?: string; baseCodes?: string[] } = {}) => JSON.stringify({
    kind: 'repo-harness-architecture-debt',
    head: { sha: 'a'.repeat(40), debt: { coverage: coverage.head ?? 'complete', coverageReasonCodes: coverage.headCodes ?? [], items: introduced } },
    base: { ref: 'abc123', sha: 'b'.repeat(40), debtDigest: 'sha256:base', coverage: coverage.base ?? 'complete', coverageReasonCodes: coverage.baseCodes ?? [] },
    introduced, resolvedIds: ['debt.gone'] });
  const PLUGIN_INTERNALS = 'constraint.surface.plugin-internals';
  const LAYER_DIRECTION = 'constraint.architecture.layer-direction';
  const constraintViolation = (constraintId: string) => ({ constraintId, fromPath: 'src/effects/operator/a.ts', toPath: 'src/effects/terminal/herdr-core.ts',
    fromNode: 'component.operator.primary', toNode: 'component.task-agent-host.primary', severity: constraintId === PLUGIN_INTERNALS ? 'error' : 'warning' });
  // An `archctx constraints check --json` envelope. The layer-direction warning keeps the global status violated, as on main.
  const constraints = (fields: Record<string, unknown> = {}) => JSON.stringify({ schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'constraints', data: {
    schemaVersion: 'archcontext.dependency-constraint-evaluation/v1', status: 'violated', coverage: 'complete', reasonCodes: [], warnings: [],
    constraintIds: [LAYER_DIRECTION, PLUGIN_INTERNALS], importEdgeCount: 5521, unresolvedImports: [], violations: [constraintViolation(LAYER_DIRECTION)], ...fields } });

  const generatedDigest = 'sha256:' + 'a'.repeat(64);
  const generatedObservation = { schemaVersion: 'archcontext.generated-module-build/v1', output: 'dist/oar-process.js',
    producer: 'scripts/build-oar-process-bundle.ts', sourceDigest: generatedDigest, outputDigest: 'sha256:' + 'b'.repeat(64) };
  const generatedEnvelope = (data: unknown) => JSON.stringify({ schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'constraints.generated-build', data });

  // Run the real lane with fixture CLI results, or route its debt command to a real checkout.
  function runLane(args: string[], fixture: { debt?: string; debtCheckout?: { root: string; env: NodeJS.ProcessEnv }; debtExit?: number; indexSeedExit?: number; constraints?: string; generated?: { capture?: string; captureExit?: number; buildExit?: number; observe?: string; observeExit?: number }; changelog?: string; changelogExit?: number; }) {
    const root = mkdtempSync(join(tmpdir(), 'rh-ci-architecture-'));
    const bin = join(root, 'bin');
    try {
      mkdirSync(join(root, 'repo/scripts/lib'), { recursive: true }); mkdirSync(bin);
      for (const path of ['scripts/check-ci.sh', 'scripts/lib/ci-run-tests.sh', 'scripts/lib/architecture-plugin.sh', 'scripts/host-test-queue.ts']) writeFileSync(join(root, 'repo', path), readFileSync(join(ROOT, path)));
      // The advisory imports the action map from the real source tree.
      symlinkSync(join(ROOT, 'src'), join(root, 'repo/src'));
      // The lane records its architecture selection with the package version.
      writeFileSync(join(root, 'repo/package.json'), readFileSync(join(ROOT, 'package.json')));
      writeFileSync(join(root, 'debt.json'), fixture.debt ?? '');
      writeFileSync(join(root, 'constraints.json'), fixture.constraints ?? constraints());
      // Fixture does not purport to be real ArchContext or a real OAR artifact.
      // Exercise the real lane's capture/build/observe ordering and strict receipt parser.
      writeFileSync(join(root, 'capture.json'), fixture.generated?.capture ?? generatedEnvelope({ sourceDigest: generatedDigest }));
      writeFileSync(join(root, 'observe.json'), fixture.generated?.observe ?? generatedEnvelope(generatedObservation));
      mkdirSync(join(root, 'repo/dist'), { recursive: true });
      writeFileSync(join(root, 'repo/dist/oar-process.js.archctx-build.json'), 'stale receipt');

      writeFileSync(join(bin, 'bun'), [
        '#!/bin/bash',
        'if [[ "$1" == install ]]; then exit 0; fi',
        'if [[ "$1" == src/cli/index.ts && "$2" == arch ]]; then',
        '  if [[ -n "${ARCHCONTEXT_CODE_FACTS_STORE_PATH:-}" || -n "${ARCHCONTEXT_LOCAL_STORE_PATH:-}" ]]; then',
        '    echo "leaked store path override into architecture command: $*" >&2; exit 98',
        '  fi',
        'fi',
        `if [[ "$1" == src/cli/index.ts && "$2" == arch && "$3" == index && "$4" == seed ]]; then echo "$ARCHCONTEXT_STATE_DIR" >> ${JSON.stringify(join(root, 'index-seed-calls'))}; exit ${fixture.indexSeedExit ?? 0}; fi`,
        'if [[ -n "$RH_TEST_DEBT_CHECKOUT" && "$1" == src/cli/index.ts && "$2" == arch && "$3" == debt ]]; then',
        '  cd "$RH_TEST_DEBT_CHECKOUT" || exit 1',
        '  set -o pipefail',
        '  if [[ -n "$RH_TEST_DEBT_STATE_DIR" ]]; then ARCHCONTEXT_STATE_DIR="$RH_TEST_DEBT_STATE_DIR" "$RH_TEST_DEBT_BUN" "$RH_TEST_DEBT_CLI" "${@:2}" | tee "$RH_TEST_DEBT_JSON"; else env -u ARCHCONTEXT_STATE_DIR "$RH_TEST_DEBT_BUN" "$RH_TEST_DEBT_CLI" "${@:2}" | tee "$RH_TEST_DEBT_JSON"; fi',
        '  exit $?',
        'fi',
        `if [[ "$1" == run && "$2" == build:oar-process-bundle ]]; then echo build >> ${JSON.stringify(join(root, 'generated-steps'))}; printf 'fixture output' > dist/oar-process.js; exit ${fixture.generated?.buildExit ?? 0}; fi`,
        `if [[ "$1" == src/cli/index.ts && "$2" == arch && "$3" == constraints && "$4" == generated-build && "$5" == --json ]]; then echo capture >> ${JSON.stringify(join(root, 'generated-steps'))}; cat ${JSON.stringify(join(root, 'capture.json'))}; exit ${fixture.generated?.captureExit ?? 0}; fi`,
        `if [[ "$1" == src/cli/index.ts && "$2" == arch && "$3" == constraints && "$4" == generated-build && "$5" == --output && "$6" == dist/oar-process.js && "$7" == --source-digest && "$8" == ${generatedDigest} && "$9" == --json ]]; then echo observe >> ${JSON.stringify(join(root, 'generated-steps'))}; cat ${JSON.stringify(join(root, 'observe.json'))}; exit ${fixture.generated?.observeExit ?? 0}; fi`,
        `if [[ "$1" == src/cli/index.ts && "$2" == arch && "$3" == constraints && "$4" == check ]]; then echo check >> ${JSON.stringify(join(root, 'generated-steps'))}; cat ${JSON.stringify(join(root, 'constraints.json'))}; exit 0; fi`,
        `if [[ "$1" == src/cli/index.ts && "$2" == arch && "$3" == debt ]]; then echo "$*" > ${JSON.stringify(join(root, 'debt-args'))}; cat ${JSON.stringify(join(root, 'debt.json'))}; if [[ ${fixture.debtExit ?? 0} -ne 0 ]]; then echo "$6 does not resolve to a commit" >&2; fi; exit ${fixture.debtExit ?? 0}; fi`,
        `if [[ "$1" == src/cli/index.ts && "$2" == arch && "$3" == projection ]]; then touch ${JSON.stringify(join(root, 'checked'))}; echo "unexpected static projection" >&2; exit 99; fi`,
        `exec ${JSON.stringify(process.execPath)} "$@"`,
      ].join('\n'), { mode: 0o755 });
      // Built-in code facts run through `bun src/cli/index.ts arch index seed`; npm must never run in the architecture lanes.
      writeFileSync(join(bin, 'npm'), [
        '#!/bin/bash',
        'echo "unexpected npm call: $*" >&2; exit 99',
      ].join('\n'), { mode: 0o755 });
      // The released-CHANGELOG check reads git; this stub records its arguments and reports fixture.results.
      writeFileSync(join(root, 'repo/scripts/check-changelog-released-sections.ts'), [
        `await Bun.write(${JSON.stringify(join(root, 'changelog-args'))}, process.argv.slice(2).join(' '));`,
        `if (${JSON.stringify(fixture.changelog ?? '')}) console.log(${JSON.stringify(fixture.changelog ?? '')});`,
        `if (${fixture.changelogExit ?? 0} !== 0) { console.error('[changelog] the merge result does not keep the bytes of the 0.31.0 section.'); process.exit(${fixture.changelogExit ?? 0}); }`,
      ].join('\n'));
      const debtOutput = join(root, 'real-debt.json');
      const result = spawnSync('/bin/bash', ['scripts/check-ci.sh', ...args], {
        cwd: join(root, 'repo'), encoding: 'utf8',
        env: {
          ...process.env, ...fixture.debtCheckout?.env,
          ARCHCONTEXT_CODE_FACTS_STORE_PATH: join(root, 'leaked-code-facts.sqlite'),
          ARCHCONTEXT_LOCAL_STORE_PATH: join(root, 'leaked-local.sqlite'),
          PATH: `${bin}:${process.env.PATH}`,
          RH_TEST_DEBT_CHECKOUT: fixture.debtCheckout?.root,
          RH_TEST_DEBT_STATE_DIR: fixture.debtCheckout?.env.ARCHCONTEXT_STATE_DIR ?? '',
          RH_TEST_DEBT_BUN: process.execPath,
          RH_TEST_DEBT_CLI: join(ROOT, 'src/cli/index.ts'),
          RH_TEST_DEBT_JSON: debtOutput,
        },
      });
      const indexSeedCallsPath = join(root, 'index-seed-calls');
      return {
        status: result.status, stdout: result.stdout, stderr: result.stderr,
        generatedSteps: existsSync(join(root, 'generated-steps')) ? readFileSync(join(root, 'generated-steps'), 'utf8').trim().split('\n') : [],
        generatedReceipt: existsSync(join(root, 'repo/dist/oar-process.js.archctx-build.json')) ? readFileSync(join(root, 'repo/dist/oar-process.js.archctx-build.json'), 'utf8') : null,
        checked: existsSync(join(root, 'checked')),
        indexSeedCalls: existsSync(indexSeedCallsPath) ? readFileSync(indexSeedCallsPath, 'utf8').trim().split('\n').filter(Boolean) : [],
        debtOutput: existsSync(debtOutput) ? readFileSync(debtOutput, 'utf8') : null,
        debtArgs: existsSync(join(root, 'debt-args')) ? readFileSync(join(root, 'debt-args'), 'utf8').trim() : null,
        changelogArgs: existsSync(join(root, 'changelog-args')) ? readFileSync(join(root, 'changelog-args'), 'utf8').trim() : null,
      };
    } finally {
      // Remove the link first, so the recursive delete cannot reach the real source tree.
      if (existsSync(join(root, 'repo/src'))) unlinkSync(join(root, 'repo/src'));
      rmSync(root, { recursive: true, force: true });
    }
  }
  const warnings = (stdout: string) => stdout.split('\n').filter(line => line.startsWith('::warning '));
  const errors = (stdout: string) => stdout.split('\n').filter(line => line.startsWith('::error '));

  test('the PR lane runs the released-CHANGELOG check with the PR base and fails on a changed released section', () => {
    const passed = runLane(['architecture-advisory', '--base', 'abc123'], { debt: debt([]) });
    expect(passed.status, passed.stderr).toBe(0);
    expect(passed.changelogArgs).toBe('--base abc123');
    expect(passed.stdout).toContain('[ci] released CHANGELOG sections');

    // A changed released section stops the lane before the archctx gate.
    const failed = runLane(['architecture-advisory', '--base', 'abc123'], { debt: debt([]), changelogExit: 1 });
    expect(failed.status, failed.stderr).toBe(1);
    expect(failed.stderr).toContain('[changelog] the merge result does not keep the bytes of the 0.31.0 section.');
    expect(errors(failed.stdout)).toEqual(['::error title=Released CHANGELOG sections::scripts/check-changelog-released-sections.ts failed for base abc123. Read the [changelog] line in the job log.']);
    expect(failed.checked).toBe(false);
  });

  test('new PR debt warns once per item without static projection checks and the lane exits 0', () => {
    const result = runLane(['architecture-advisory', '--base', 'abc123'], { debt: debt([debtItem(1), debtItem(2, [])]) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.debtArgs).toBe('src/cli/index.ts arch debt --json --base abc123');
    expect(result.checked).toBe(false);
    expect(result.stdout).toContain('[ci] Architecture debt: head coverage complete. Introduced 2. Resolved 1.');
    expect(warnings(result.stdout)).toEqual([
      '::warning title=Architecture debt introduced::flow-proof-failed (no-direct-call) in capability.module-1. Action: rh arch debt --json',
      '::warning title=Architecture debt introduced::flow-proof-failed (no-direct-call) in src/module-2.ts. Action: rh arch debt --json',
    ]);
  });

  test.each(['primary', 'linked'])('the advisory measures cold-base dependency and flow debt from a %s checkout and gates plugin imports', (layout) => {
    const root = moduleRepository();
    const scratch = mkdtempSync(join(tmpdir(), 'rh-debt-advisory-'));
    const temporary = join(scratch, 'tmp');
    const home = join(scratch, 'home');
    const trace = join(scratch, 'git-trace');
    const env = {
      ...process.env, HOME: home, TMPDIR: temporary, TMP: temporary, TEMP: temporary,
      ARCHCONTEXT_STATE_DIR: join(scratch, 'state'), ARCHCONTEXT_LOCAL_STORE_PATH: undefined,
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TRACE: trace,
      CODEGRAPH_DIR: undefined, CODEGRAPH_NO_DOWNLOAD: '1', DO_NOT_TRACK: '1',
    };
    const policy = { provider: 'archctx', requiredVersion: ARCHCTX_REQUIRED_VERSION, timeoutMs: 30_000 } as const;

    const constraintPath = '.archcontext/model/constraints/constraint.surface.plugin-internals.yaml';
    const constraintBody = readFileSync(join(ROOT, constraintPath), 'utf8');
    const node = (id: string, parent?: string, include?: string[], checkout = root) => {
      fixtureWrite(checkout, `.archcontext/model/nodes/${id}.yaml`, fixtureYaml({
        schemaVersion: 'archcontext.node/v2', id, kind: parent ? 'component' : 'capability', parent,
        name: id, status: 'active', summary: id, ...(include ? { source: { include } } : {}),
      }));
    };
    const cap = 'capability.runtime-harness.';
    const publicPath = 'src/core/architecture/projection.ts';
    const deniedImports = [
      ['src/effects/terminal/runtime-closeout.ts', '../terminal/runtime-closeout'],
      ['src/effects/refactor/recommendations.ts', '../refactor/recommendations'],
      ['src/effects/architecture/new-internal.ts', '../architecture/new-internal'],
    ] as const;
    const importFrom = (path: string) => `import { value } from "${path}";\nexport const answer = value;\n`;
    try {
      mkdirSync(temporary);
      mkdirSync(home);
      fixtureWrite(root, '.gitignore', '.codegraph/\n');
      fixtureWrite(root, constraintPath, constraintBody);
      node(cap + 'operator', undefined, ['src/effects/operator/**']);
      node(cap + 'mcp-sidecar');
      node('capability.organization.task-fleet');
      node('capability.runtime-mcp.general-repo-access');
      node(cap + 'architecture');
      node('capability.verification.codegraph-readiness');
      node(cap + 'task-agent-host', undefined, [deniedImports[0][0]]);
      node(cap + 'refactor-program', undefined, [deniedImports[1][0]]);
      for (const name of ['architecture-read', 'module-view', 'model-reader']) node('component.architecture.' + name, cap + 'architecture');
      node('component.architecture.archctx-closure-core', cap + 'architecture', [publicPath]);
      node('component.codegraph-readiness.mcp-adapter', 'capability.verification.codegraph-readiness');
      fixtureWrite(root, publicPath, 'export const value = 1;\n');
      fixtureWrite(root, 'src/effects/operator/architecture.ts', importFrom('../../core/architecture/projection'));
      fixtureWrite(root, 'src/module/read.ts', 'import { project } from "./core";\nexport function read() { return project(); }\n');
      fixtureWrite(root, 'src/to-resolve.ts', 'export const old = 1;\n');
      const base = fixtureCommit(root);
      const checkout = layout === 'primary' ? root : join(scratch, 'linked');
      if (layout === 'linked') fixtureGit(root, ['worktree', 'add', '--detach', checkout, base]);
      const client = new ArchctxClient(checkout, ARCHCTX_REQUIRED_VERSION, { env });
      runArchctxIndexSeed(checkout, { env, policy });
      expect(existsSync(join(checkout, '.codegraph'))).toBe(false);
      const constraintReport = () => JSON.stringify(client.json(['constraints', 'check', '--json'], policy.timeoutMs));
      const pass = runLane(['architecture-advisory', '--base', base], { constraints: constraintReport(), debt: debt([]) });
      expect(pass.status, pass.stdout + pass.stderr).toBe(0);
      expect(pass.stdout).toContain(`[ci] ${PLUGIN_INTERNALS}: 0 violations, coverage complete.`);

      node('component.architecture.new-internal', cap + 'architecture', [deniedImports[2][0]], checkout);
      for (const [path, specifier] of deniedImports) {
        fixtureWrite(checkout, path, 'export const value = 1;\n');
        fixtureWrite(checkout, `src/effects/operator/${path.split('/').at(-1)}`, importFrom(specifier));
      }
      fixtureWrite(checkout, 'src/module/read.ts', 'export function read() { return 2; }\n');
      rmSync(join(checkout, 'src/to-resolve.ts'));
      const head = fixtureCommit(checkout);
      runArchctxIndexSeed(checkout, { env, policy });
      expect(existsSync(join(checkout, '.codegraph'))).toBe(false);

      const worktrees = fixtureGit(root, ['worktree', 'list', '--porcelain']);
      expect(existsSync(join(root, '.git/archcontext/codegraph'))).toBe(false);
      const ref = 'HEAD^';
      const gated = runLane(['architecture-advisory', '--base', ref], {
        constraints: constraintReport(), debtCheckout: { root: checkout, env },
      });
      expect(gated.status, gated.stdout + gated.stderr).toBe(1);
      expect(gated.debtOutput, gated.stdout + gated.stderr).toBeTruthy();
      const report = JSON.parse(gated.debtOutput!) as ArchitectureDebtOutputV1;
      expect(report).toMatchObject({ kind: 'repo-harness-architecture-debt', head: { sha: head }, base: { ref, sha: base } });
      expect(report.head.debt.checks).toContainEqual({ check: 'dependencies', coverage: 'complete', reasonCodes: [] });
      expect(report.head.debt.checks).toContainEqual({ check: 'flows', coverage: 'complete', reasonCodes: [] });
      expect(report.base?.coverageReasonCodes.filter(code => /^(dependencies|flows):/.test(code))).toEqual([]);
      expect(report.introduced).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'undeclared-dependency' }),
        expect.objectContaining({ kind: 'flow-proof-failed', reasonCode: 'no-direct-call' }),
      ]));
      expect(report.resolvedIds).toHaveLength(1);
      expect(warnings(gated.stdout)).toEqual(expect.arrayContaining([
        expect.stringContaining('Architecture debt introduced::undeclared-dependency'),
        expect.stringContaining('Architecture debt introduced::flow-proof-failed (no-direct-call)'),
      ]));
      expect(fixtureGit(root, ['worktree', 'list', '--porcelain'])).toBe(worktrees);
      const adds = readFileSync(trace, 'utf8').split('\n').filter(line => line.includes('worktree add --detach'));
      expect(adds).toEqual([expect.stringContaining('/archctx-debt-base-')]);
      expect(adds[0]).toContain(base);
      expect(readdirSync(temporary).filter(name => name.startsWith('repo-harness-debt-base-'))).toEqual([]);
      expect(existsSync(join(root, '.git/repo-harness/cache/arch-debt'))).toBe(false);
      expect(errors(gated.stdout)).toHaveLength(3);
      for (const [path] of deniedImports) {
        expect(errors(gated.stdout).some(annotation => annotation.includes(` imports ${path} (`))).toBe(true);
      }
      expect(readFileSync(join(checkout, constraintPath), 'utf8')).toBe(constraintBody);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('a stale-anchor action names the repo-harness anchors command, never a bare archctx from PATH', () => {
    const staleAnchor = { ...debtItem(1), kind: 'stale-anchor', reasonCode: 'missing-path', action: 'archctx docs anchors --json' };
    const result = runLane(['architecture-advisory', '--base', 'abc123'], { debt: debt([staleAnchor]) });
    expect(result.status, result.stderr).toBe(0);
    expect(warnings(result.stdout)).toEqual([
      '::warning title=Architecture debt introduced::stale-anchor (missing-path) in capability.module-1. Action: rh arch projection anchors --json',
    ]);
  });

  test('a PR without new debt needs no static documents and prints no warning', () => {
    const result = runLane(['architecture-advisory', '--base', 'abc123'], { debt: debt([]) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.checked).toBe(false);
    expect(result.indexSeedCalls).toHaveLength(1);
    expect(warnings(result.stdout)).toEqual([]);
    expect(result.stdout).toContain('[ci] No new architecture debt.');
  });

  test('debt annotations stop at 20 and one more warning counts the rest', () => {
    const result = runLane(['architecture-advisory', '--base', 'abc123'], { debt: debt(Array.from({ length: 23 }, (_, n) => debtItem(n))) });
    expect(result.status, result.stderr).toBe(0);
    const debtWarnings = warnings(result.stdout).filter(line => line.startsWith('::warning title=Architecture debt introduced::'));
    expect(debtWarnings).toHaveLength(21);
    expect(debtWarnings[19]).toContain('capability.module-19.');
    expect(debtWarnings[20]).toBe('::warning title=Architecture debt introduced::3 more new debt items have no annotation. Run rh arch debt --json --base abc123 to list them.');
  });

  test('a coverage gap prints its reason codes and never claims that the PR has no debt', () => {
    const result = runLane(['architecture-advisory', '--base', 'abc123'], {
      debt: debt([], { head: 'partial', headCodes: ['practices:not-enabled', 'practices:not-evaluated'], base: 'unknown', baseCodes: ['flows:not-evaluated'] }),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('[ci] Head coverage is partial. Reason codes: practices:not-enabled, practices:not-evaluated. Debt outside the covered checks is not measured.');
    expect(result.stdout).toContain('[ci] Base coverage is unknown. Reason codes: flows:not-evaluated. Debt outside the covered checks is not measured.');
    expect(result.stdout).not.toContain('No new architecture debt');
    expect(warnings(result.stdout)).toEqual([]);
  });

  test('debt failures become warnings, not PR failures', () => {
    const failed = runLane(['architecture-advisory', '--base', 'missing'], { debtExit: 1 });
    expect(failed.status, failed.stderr).toBe(0);
    expect(failed.checked).toBe(false);
    expect(warnings(failed.stdout)[0]).toStartWith('::warning title=Architecture debt check failed::rh arch debt --json --base missing failed: ');
    expect(warnings(failed.stdout)[0]).toContain('missing does not resolve to a commit');
    expect(warnings(failed.stdout)).toHaveLength(1);

    const malformed = runLane(['architecture-advisory', '--base', 'abc123'], { debt: JSON.stringify({ kind: 'repo-harness-architecture-debt', base: null }) });
    expect(malformed.status, malformed.stderr).toBe(0);
    expect(warnings(malformed.stdout)).toHaveLength(1);
    expect(warnings(malformed.stdout)[0]).toContain('not an architecture debt report with a base');

    // Without code facts the debt check only warns; the constraint gate fails.
    const noFacts = runLane(['architecture-advisory', '--base', 'abc123'], { debt: debt([debtItem(1)]), indexSeedExit: 1 });
    expect(noFacts.status, noFacts.stderr).toBe(1);
    expect(noFacts.indexSeedCalls).toHaveLength(1);
    expect(noFacts.debtArgs).toBeNull();
    expect(noFacts.checked).toBe(false);
    expect(warnings(noFacts.stdout).map(line => line.split('::')[1])).toEqual(['warning title=Architecture debt check failed']);
    expect(errors(noFacts.stdout)).toEqual(['::error title=Plugin internals constraint::archctx constraints check --json gave no valid report. Read the job log.']);
  });

  const RULE = 'ADR-0002 rule 5: a surface reads plugin state only through the plugin contract node.';
  test.each([
    ['pass with the layer-direction warning only', constraints(), []],
    ['violation', constraints({ violations: [constraintViolation(LAYER_DIRECTION), constraintViolation(PLUGIN_INTERNALS)] }),
      ['src/effects/operator/a.ts imports src/effects/terminal/herdr-core.ts (component.operator.primary -> component.task-agent-host.primary)']],
    ['undetermined with stale code facts', constraints({ status: 'undetermined', coverage: 'unknown', reasonCodes: ['code-facts-unavailable'], importEdgeCount: 0, violations: [] }),
      ['coverage is unknown', 'reason codes: code-facts-unavailable']],
    ['partial coverage', constraints({ coverage: 'partial' }), ['coverage is partial']],
    ['unresolved import', constraints({ unresolvedImports: [{ from: 'src/effects/operator/a.ts', specifier: './missing' }] }),
      ['unresolved import ./missing from src/effects/operator/a.ts']],
    ['constraint not evaluated', constraints({ constraintIds: [LAYER_DIRECTION] }), [`${PLUGIN_INTERNALS} was not evaluated`]],
  ])('the PR lane gates only on the plugin-internals result: %s', (_name, report, failures) => {
    const result = runLane(['architecture-advisory', '--base', 'abc123'], { debt: debt([]), constraints: report });
    expect(result.status, result.stderr).toBe(failures.length === 0 ? 0 : 1);
    expect(errors(result.stdout)).toEqual(failures.map(failure => `::error title=Plugin internals constraint::${failure}. ${RULE}`));
    if (failures.length === 0) expect(result.stdout).toContain(`[ci] ${PLUGIN_INTERNALS}: 0 violations, coverage complete.`);
    // No static projection command runs even after a genuine gate failure.
    expect(result.checked).toBe(false);
  });

  test('the existing PR constraint check follows one actual build receipt sequence', () => {
    const result = runLane(['architecture-advisory', '--base', 'abc123'], { debt: debt([]) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.generatedSteps).toEqual(['capture', 'build', 'observe', 'check']);
    expect(JSON.parse(result.generatedReceipt!)).toEqual(generatedObservation);
  });

  test.each([
    ['capture refused', { captureExit: 1 }, ['capture']],
    ['invalid capture', { capture: generatedEnvelope({ sourceDigest: 'invalid' }) }, ['capture']],
    ['build refused', { buildExit: 1 }, ['capture', 'build']],
    ['observe refused', { observeExit: 1 }, ['capture', 'build', 'observe']],
    ['mismatched observation', { observe: generatedEnvelope({ ...generatedObservation, sourceDigest: 'sha256:' + 'c'.repeat(64) }) }, ['capture', 'build', 'observe']],
  ] as const)('invalid generated build evidence cannot make the real constraint gate pass: %s', (_name, generated, steps) => {
    const result = runLane(['architecture-advisory', '--base', 'abc123'], { debt: debt([]), generated });
    expect(result.status).toBe(1);
    expect(result.generatedSteps).toEqual([...steps]);
    expect(result.generatedReceipt).toBeNull();
    expect(result.checked).toBe(false);
  });

  test('a failed archctx envelope fails the gate without reading its exit code', () => {
    const result = runLane(['architecture-advisory', '--base', 'abc123'], { debt: debt([]),
      constraints: JSON.stringify({ schemaVersion: 'archcontext.envelope/v1', ok: false, requestId: 'constraints', error: { code: 'AC_CODE_FACTS_UNAVAILABLE' } }) });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('archctx constraints check failed: {"code":"AC_CODE_FACTS_UNAVAILABLE"}');
    expect(errors(result.stdout)).toEqual(['::error title=Plugin internals constraint::archctx constraints check --json gave no valid report. Read the job log.']);
  });

});

describe('historical replay source loading', () => {
  test('loads the files the selector parses, including the bunfig.toml preloads', () => {
    expect(replayNeedsSource('bunfig.toml')).toBe(true);
    expect(replayNeedsSource('scripts/check-ci.sh')).toBe(true);
    expect(replayNeedsSource('src/x.ts')).toBe(true);
    expect(replayNeedsSource('docs/guide.md')).toBe(false);
  });
});

describe('released CHANGELOG sections', () => {
  const CHANGELOG = `# Changelog\n\n## [Unreleased]\n\n### Added\n\n- New entry. (#3)\n\n## [0.31.0] - 2026-11-12\n\n### Added\n\n- Released entry. (#1)\n\n## [0.30.0] - 2026-11-10\n\n### Fixed\n\n- Older entry. (#2)\n`;  // The merge result that git makes when the base renames [Unreleased] to 0.31.0 and the head adds its entry
  // below the old heading: the entry lands inside the released section and the merge is still clean.
  const PLACED_INSIDE = CHANGELOG.replace('- Released entry. (#1)\n', '- Released entry. (#1)\n- New entry. (#3)\n');
  const RELEASE = CHANGELOG.replace('## [Unreleased]\n', '## [Unreleased]\n\n## [0.32.0] - 2026-11-14\n\n### Added\n\n- The release entry. (#4)\n');
  // After the cutover `docs/CHANGELOG.md` holds released sections only, and each PR writes a fragment.
  const CUT = CHANGELOG.replace('## [Unreleased]\n\n### Added\n\n- New entry. (#3)\n\n', '');
  // The preamble of a real `docs/CHANGELOG.md`: the only text that may stand above the first released section.
  const CUT_PREAMBLE = CHANGELOG.slice(0, CHANGELOG.indexOf('## [Unreleased]'));

  // This case does two jobs. It proves that the fragments committed in this repository parse, and it keeps
  // this test file a named reader of `docs/changelog.d` and `docs/CHANGELOG.md`. The CI selection makes a
  // documents-only diff `affected` only when a test names the changed document, and the `architecture-advisory`
  // lane that runs the check starts only in mode `affected`. Without this reader a PR that changes one fragment
  // would select mode `documentation`, skip the lane, and pass `Required / CI` with no changelog check.
  test('every committed fragment parses, and this test reads the fragment directory', () => {
    // The literal path is load-bearing: the CI selection reads this test as a named reader of the fragment
    // directory, and only then does a documents-only changelog diff select mode `affected`.
    // No fragment is a valid state, but no directory is not: the architecture model owns `docs/changelog.d/**`,
    // so the kept file holds the directory after a release commit deletes the last fragment. The directory
    // listing and `fragmentPaths` agree when the same rule excludes the kept file.
    expect(existsSync(join(ROOT, KEPT_FILE))).toBe(true);
    const paths = readdirSync(join(ROOT, 'docs/changelog.d')).map((name) => `docs/changelog.d/${name}`).filter(isFragmentPath).sort();
    expect(fragmentPaths(ROOT)).toEqual(paths);
    for (const path of paths) expect([path, parseFragment(path, readFileSync(join(ROOT, path), 'utf8')).path]).toEqual([path, path]);
    // The released file holds no authoring heading: the fragments are its only authoring path. Released
    // entries quote the heading in prose, so the check reads heading lines only, with the reader of the check.
    const changelog = readFileSync(join(ROOT, 'docs/CHANGELOG.md'), 'utf8');
    expect(unreleasedHeading(changelog)).toBeNull();
    expect(changelog.startsWith('# Changelog')).toBe(true);
  });

  test('a section runs from its heading to the next version heading', () => {
    const sections = releasedSections(CHANGELOG);
    expect([...sections.keys()]).toEqual(['0.31.0', '0.30.0']);
    expect(sections.get('0.31.0')).toBe('## [0.31.0] - 2026-11-12\n\n### Added\n\n- Released entry. (#1)\n\n');
    expect(sections.get('0.30.0')!.endsWith('- Older entry. (#2)\n')).toBe(true);
    // [Unreleased] is not a released section, so its entries are free to change.
    expect(sections.has('Unreleased')).toBe(false);
  });

  // A section counts as released in the rule's own sense: the set is an input, and the fixtures tag the
  // newest one where the case needs it. Every older section is in the set.
  const TAGGED = new Set(['0.31.0', '0.30.0']);

  test('an entry that a merge placed inside a released section is drift', () => {
    expect(sectionDrift(CHANGELOG, PLACED_INSIDE, TAGGED)).toEqual([{ version: '0.31.0', reason: 'changed' }]);
  });

  test('an [Unreleased] entry and a new version section are not drift', () => {
    const entryOnly = CHANGELOG.replace('- New entry. (#3)', '- New entry. (#3) and a second sentence.');
    expect(sectionDrift(CHANGELOG, entryOnly, TAGGED)).toEqual([]);
    expect(sectionDrift(CHANGELOG, RELEASE, TAGGED)).toEqual([]);
  });

  test('a removed released section is drift, and a duplicate version heading fails closed', () => {
    const removed = CHANGELOG.replace(/## \[0\.30\.0\][\s\S]*$/, '');
    expect(sectionDrift(CHANGELOG, removed, TAGGED)).toEqual([{ version: '0.30.0', reason: 'removed' }]);
    // Only the versions the caller lists are guarded, so the newest untagged section is left out.
    expect(sectionDrift(CHANGELOG, removed, new Set(['0.31.0']))).toEqual([]);
    expect(() => releasedSections(`${CHANGELOG}\n## [0.31.0] - 2026-11-13\n`)).toThrow('two sections for version 0.31.0');
  });

  // #3639 prepared an `[0.38.0]` section above the tagged 0.37.5 one, the owner withdrew it, and the withdrawing
  // revert could not pass a check that read the untagged newest heading as released. (#3642)
  test('the newest base section is unreleased without its tag, every older section stays released, and a tagless checkout fails closed', () => {
    const { repo, git, write, commit } = cutoverRepository('rh-changelog-newest-section-');
    try {
      write('docs/CHANGELOG.md', CUT);
      const base = commit('the base');
      // The base holds two version headings and no tag, so the newest one cannot be shown as released.
      expect(() => checkReleasedSections(base, base, repo)).toThrow('holds no v<x.y.z> release tag');
      git('checkout', '-q', '-b', 'withdraw');
      // The newest section is withdrawn, as the 0.38.0 revert does with its unreleased section.
      write('docs/CHANGELOG.md', CUT.replace(/## \[0\.31\.0\][\s\S]*?(?=## \[0\.30\.0\])/u, ''));
      const withdrawn = commit('withdraw the newest section');
      git('checkout', '-q', '-b', 'edit', base);
      write('docs/CHANGELOG.md', CUT.replace('- Older entry. (#2)', '- Older entry. (#2) and a second sentence.'));
      const edited = commit('edit the older section');
      // One tag exists and it names no section: the newest heading is still open, and the older one is guarded.
      git('tag', 'v0.25.0', base);
      const open = checkReleasedSections(base, withdrawn, repo);
      expect(open.drift).toEqual([]);
      expect(open.unreleasedSections).toEqual(['0.31.0']);
      expect(open.sectionsAtBase).toBe(1);
      expect(checkReleasedSections(base, edited, repo).drift).toEqual([{ version: '0.30.0', reason: 'changed' }]);
      // A tag on the newest section releases it, so the same withdrawal drifts and nothing stays open.
      git('tag', 'v0.31.0', base);
      const tagged = checkReleasedSections(base, withdrawn, repo);
      expect(tagged.unreleasedSections).toEqual([]);
      expect(tagged.sectionsAtBase).toBe(2);
      expect(tagged.drift).toEqual([{ version: '0.31.0', reason: 'removed' }]);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  // The real fault from #2622: the released section at the base of the merge result, not of the branch.
  test('the check compares with the PR base of the merge result, not with the merge base of the branch', () => {
    const repo = mkdtempSync(join(tmpdir(), 'rh-changelog-sections-'));
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      if (result.status !== 0) throw Error(result.stderr);
      return result.stdout.trim();
    };
    const commit = (path: string, content: string, message: string) => {
      mkdirSync(resolve(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), content);
      git('add', '.');
      git('commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    };
    try {
      git('init', '-q', '-b', 'main'); git('config', 'user.name', 'CI fixture'); git('config', 'user.email', 'ci@example.invalid'); git('config', 'commit.gpgsign', 'false');
      const before = commit('docs/CHANGELOG.md', CHANGELOG, 'before release');
      // The branch starts before the release commit and adds its entry below [Unreleased].
      git('checkout', '-q', '-b', 'entry');
      const head = commit('docs/CHANGELOG.md', CHANGELOG.replace('- New entry. (#3)', '- New entry. (#3) [the PR entry]'), 'the PR entry');
      // main publishes a release: the new 0.32.0 section takes the entries that were under [Unreleased].
      git('checkout', '-q', 'main');
      const base = commit('docs/CHANGELOG.md', RELEASE, 'release 0.32.0');
      // git places the branch hunk by its context lines, so the entry lands inside the released 0.32.0 section.
      // The newest section is released only with its tag; the older sections stay released without one.
      git('tag', 'v0.32.0', base);
      const report = checkReleasedSections(base, head, repo);
      expect(report.sectionsAtBase).toBe(3);
      expect(report.unreleasedSections).toEqual([]);
      expect(report.drift).toEqual([{ version: '0.32.0', reason: 'changed' }]);
      // The same head against the pre-release base keeps the entry under [Unreleased], so there is no drift:
      // the release commit, not the branch, moved the entry into a released section.
      expect(checkReleasedSections(before, head, repo).drift).toEqual([]);
      // A branch that starts at the release commit and adds its entry under [Unreleased] passes.
      git('checkout', '-q', '-b', 'rebased', base);
      const rebased = commit('docs/CHANGELOG.md', RELEASE.replace('## [Unreleased]\n', '## [Unreleased]\n\n### Added\n\n- Rebased entry. (#5)\n'), 'the rebased entry');
      expect(checkReleasedSections(base, rebased, repo).drift).toEqual([]);
      // A base that git cannot resolve fails with the reason, not with a silent pass.
      expect(() => checkReleasedSections('missing', rebased, repo)).toThrow('is not a commit');
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  function cutoverRepository(name: string) {
    const repo = mkdtempSync(join(tmpdir(), name));
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      if (result.status !== 0) throw Error(result.stderr);
      return result.stdout.trim();
    };
    const write = (path: string, content: string) => {
      mkdirSync(resolve(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), content);
    };
    const commit = (message: string) => { git('add', '.'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'CI fixture');
    git('config', 'user.email', 'ci@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    return { repo, git, write, commit };
  }

  // Contract item 3: the merge result must follow the fragment form, and the error names the path form.
  test('a merge result whose text above the first released section differs from the base fails, and the error names the fragment path form', () => {
    const { repo, git, write, commit } = cutoverRepository('rh-changelog-preamble-');
    try {
      // Two base states, because the rule has one allowed difference and it comes from the base.
      // Base A still holds `## [Unreleased]`: the cutover that removes the block is allowed.
      const PREAMBLE = CUT.slice(0, CUT.indexOf('## [0.31.0]'));
      const BASE_A = `${PREAMBLE}## [Unreleased]\n\n### Added\n\n- The base entry. (#7)\n\n${CUT.slice(PREAMBLE.length)}`;
      // Base B is post-cutover and holds no `[Unreleased]` block: nothing above the first released
      // section may change, so a restored heading fails.
      const BASE_B = CUT;
      // One root commit, then a fresh branch per case: each case starts from the base text it names.
      write('docs/CHANGELOG.md', BASE_B);
      const root = commit('the root commit');
      // One section is released, so the check reads the base as a release and not as a tagless checkout.
      git('tag', 'v0.31.0', root);
      // An unchanged file gives an empty diff, which is a real case here, so the commits allow it.
      const commitCase = (message: string) => { git('add', '-A'); git('commit', '-qm', message, '--allow-empty'); return git('rev-parse', 'HEAD'); };
      const faultsOf = (baseText: string, headText: string, name: string) => {
        git('checkout', '-q', '-B', 'work', root);
        write('docs/CHANGELOG.md', baseText);
        const base = commitCase(`base for ${name}`);
        write('docs/CHANGELOG.md', headText);
        return checkReleasedSections(base, commitCase(name), repo);
      };
      // Each of these changes a byte above the first released section, and none is the allowed cutover.
      const refused = [
        ['an added prose line', BASE_B, `${PREAMBLE}An added sentence.\n\n${CUT.slice(PREAMBLE.length)}`],
        ['a restored [Unreleased] heading', BASE_B, BASE_A],
        ['an entry with no heading', BASE_B, `${PREAMBLE}- Directly authored entry. (#6)\n\n${CUT.slice(PREAMBLE.length)}`],
        ['a star bullet', BASE_B, `${PREAMBLE}* A star bullet.\n\n${CUT.slice(PREAMBLE.length)}`],
        ['an indented heading', BASE_B, `${PREAMBLE}  ### Added\n\n${CUT.slice(PREAMBLE.length)}`],
        // A pre-cutover base allows only the removal. The block may not be kept, and not edited either:
        // the merge result must hold no `## [Unreleased]` block at all.
        ['a kept [Unreleased] block', BASE_A, BASE_A],
        ['an edited [Unreleased] entry', BASE_A, BASE_A.replace('- The base entry. (#7)', '- A different entry. (#8)')],
        // The transform applies to the base side only, so no trailing newline is normalized away: a base
        // preamble that ends with three newlines expects three, and a merge result with two fails.
        ['a trailing blank line', `${PREAMBLE}\n${CUT.slice(PREAMBLE.length)}`, BASE_B],
      ] as const;
      for (const [name, baseText, headText] of refused) {
        const report = faultsOf(baseText, headText, name);
        // The released sections are untouched in every case, so only the preamble rule can fail the merge.
        expect([name, report.drift]).toEqual([name, []]);
        expect([name, report.fragmentFaults.length]).toEqual([name, 1]);
        expect(report.fragmentFaults[0]).toContain('changes the text above its first released section');
        expect(report.fragmentFaults[0]).toContain(FRAGMENT_PATH_FORM);
        // The lane prints one message that names the base, the head and every fault.
        expect(fragmentMessage(report)).toContain(FRAGMENT_PATH_FORM);
      }
      // The allowed forms pass: the cutover from a pre-cutover base, and an unchanged post-cutover file.
      expect(faultsOf(BASE_A, BASE_B, 'the cutover').fragmentFaults).toEqual([]);
      expect(faultsOf(BASE_B, BASE_B, 'unchanged').fragmentFaults).toEqual([]);
      // The preamble reader is the rule's input: the cutover's preamble is the base's minus the block.
      expect(changelogPreamble(BASE_B)).toBe(PREAMBLE);
      expect(changelogPreamble(BASE_A)).toContain('## [Unreleased]');
      // The transform is a cut at the heading and nothing else: a base without the block keeps every byte,
      // trailing newlines included, so the rule never normalizes the merge result either.
      expect(withoutUnreleasedSection(PREAMBLE)).toBe(PREAMBLE);
      expect(withoutUnreleasedSection(`${PREAMBLE}\n`)).toBe(`${PREAMBLE}\n`);
      expect(withoutUnreleasedSection(changelogPreamble(BASE_A))).toBe(PREAMBLE);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  test('a fragment with an unknown category, no entry line or a heading line fails, and a multi-bullet fragment passes', () => {
    const { repo, git, write, commit } = cutoverRepository('rh-changelog-fragment-faults-');
    try {
      write('docs/CHANGELOG.md', CUT);
      const base = commit('the cutover');
      // One section is released, so the check reads the base as a release and not as a tagless checkout.
      git('tag', 'v0.31.0', base);
      git('checkout', '-q', '-b', 'fragments');
      // Contract item 2: a fragment holds "one or more - bullet lines", so two entries of one category are legal.
      write('docs/changelog.d/31.added.md', '- An added entry. (#31)\n- A second entry of the same category. (#31)\n');
      // The kept file is not a fragment, so the check does not parse it.
      write(KEPT_FILE, 'Not a fragment.\n');
      expect(checkReleasedSections(base, commit('a valid fragment'), repo).fragmentFaults).toEqual([]);
      // Every fault is named with its own path, and the check reads each path under the directory.
      const faults = [
        ['docs/changelog.d/32.improved.md', '- An entry. (#32)\n', `the path form is ${FRAGMENT_PATH_FORM}`],
        ['docs/changelog.d/next.fixed.md', '- An entry.\n', `the path form is ${FRAGMENT_PATH_FORM}`],
        ['docs/changelog.d/33.fixed.md', 'An entry with no bullet line.\n', 'holds a line that is not a "- " entry'],
        // A heading would put a section in the released section that no entry accounts for.
        ['docs/changelog.d/34.fixed.md', '- An entry. (#34)\n\n### Upgrade\n\n- Another. (#34)\n', 'holds a line that is not a "- " entry'],
        ['docs/changelog.d/35.fixed.md', '', 'is empty'],
        ['docs/changelog.d/notes.md', '- An entry.\n', `the path form is ${FRAGMENT_PATH_FORM}`],
      ] as const;
      for (const [path, content, fault] of faults) {
        write(path, content);
        const report = checkReleasedSections(base, commit(`fault ${path}`), repo);
        expect([path, report.fragmentFaults.length]).toEqual([path, 1]);
        expect(report.fragmentFaults[0]).toStartWith(`${path} `);
        expect(report.fragmentFaults[0]).toContain(fault);
        unlinkSync(join(repo, path));
        commit(`drop ${path}`);
      }
      expect(checkReleasedSections(base, git('rev-parse', 'HEAD'), repo).fragmentFaults).toEqual([]);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  // Contract item 3: `assemble` writes the section above the newest released section, in category order and
  // issue order, and deletes the fragments. It copies the bullet bytes and adds no reference.
  test('assemble writes the section in category and issue order above the newest release and deletes the fragments', () => {
    const { repo, write } = cutoverRepository('rh-changelog-assemble-');
    try {
      write('docs/CHANGELOG.md', CUT);
      write('docs/changelog.d/42.fixed.md', '- The second fix. (#42)\n- A second bullet of the second fix.\n');
      write('docs/changelog.d/41.fixed.md', '- The first fix. (#41)\n');
      write('docs/changelog.d/43.breaking.md', '- The breaking change. (#43)\n');
      write('docs/changelog.d/43.added.md', '- The added change. (#43)\n');
      write(KEPT_FILE, 'Not a fragment.\n');
      expect(fragmentPaths(repo)).toEqual(['docs/changelog.d/41.fixed.md', 'docs/changelog.d/42.fixed.md', 'docs/changelog.d/43.added.md', 'docs/changelog.d/43.breaking.md']);
      const result = assemble({ version: '0.32.0', date: '2026-11-14', root: repo });
      expect(result.removed).toEqual(['docs/changelog.d/41.fixed.md', 'docs/changelog.d/42.fixed.md', 'docs/changelog.d/43.added.md', 'docs/changelog.d/43.breaking.md']);
      // A section writes its bullets on consecutive lines, as every released section of the file does.
      expect(result.section).toBe('## [0.32.0] - 2026-11-14\n\n### Breaking\n\n- The breaking change. (#43)\n\n### Added\n\n- The added change. (#43)\n\n### Fixed\n\n- The first fix. (#41)\n- The second fix. (#42)\n- A second bullet of the second fix.\n\n');
      const after = readFileSync(join(repo, 'docs/CHANGELOG.md'), 'utf8');
      // The new section takes the place of the deleted [Unreleased] heading, and every older section keeps its bytes.
      expect(after).toBe(`# Changelog\n\n${result.section}${CUT.slice('# Changelog\n\n'.length)}`);
      expect(releasedSections(after).get('0.31.0')).toBe(releasedSections(CUT).get('0.31.0'));
      expect(fragmentPaths(repo)).toEqual([]);
      // The kept file stays, so the release commit keeps the directory.
      expect(readFileSync(join(repo, KEPT_FILE), 'utf8')).toBe('Not a fragment.\n');
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  // A tree from before the fragment form has no `docs/changelog.d`, and git does not track an empty one.
  // Both states must read as zero fragments, with no error and no section.
  test('assemble with no docs/changelog.d and with an empty one gives no error and no section', () => {
    const { repo, git, write, commit } = cutoverRepository('rh-changelog-assemble-empty-');
    try {
      write('docs/CHANGELOG.md', CUT);
      const base = commit('a tree with no fragment directory');
      // One section is released, so the check reads the base as a release and not as a tagless checkout.
      git('tag', 'v0.31.0', base);
      expect(fragmentPaths(repo)).toEqual([]);
      const absent = assemble({ version: '0.32.0', date: '2026-11-14', root: repo });
      expect(absent).toEqual({ version: '0.32.0', section: '', removed: [] });
      // The file is untouched: no section is written.
      expect(readFileSync(join(repo, 'docs/CHANGELOG.md'), 'utf8')).toBe(CUT);
      // An empty directory is the same state. It is not committed, because git cannot hold it.
      mkdirSync(join(repo, 'docs/changelog.d'), { recursive: true });
      expect(fragmentPaths(repo)).toEqual([]);
      expect(assemble({ version: '0.32.0', date: '2026-11-14', root: repo })).toEqual({ version: '0.32.0', section: '', removed: [] });
      // The check reads the same two states as zero fragments, not as a fault.
      expect(checkReleasedSections(base, base, repo).fragmentFaults).toEqual([]);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  test('assemble fails with a fragment that does not parse and with a version that exists', () => {
    const { repo, write } = cutoverRepository('rh-changelog-assemble-faults-');
    try {
      write('docs/CHANGELOG.md', CUT);
      write('docs/changelog.d/44.changed.md', 'no bullet line\n');
      expect(() => assemble({ version: '0.32.0', date: '2026-11-14', root: repo })).toThrow('holds a line that is not a "- " entry');
      write('docs/changelog.d/44.changed.md', '- An entry. (#44)\n');
      expect(() => assemble({ version: '0.31.0', date: '2026-11-14', root: repo })).toThrow('already has a section for 0.31.0');
      // A refused run leaves the file and the fragment as they were.
      expect(readFileSync(join(repo, 'docs/CHANGELOG.md'), 'utf8')).toBe(CUT);
      expect(fragmentPaths(repo)).toEqual(['docs/changelog.d/44.changed.md']);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  test('the fragment parser keeps the bullet bytes and rejects a path outside the form', () => {
    expect(parseFragment('docs/changelog.d/2660.changed.md', '- One entry.\n- Another.\n\n')).toEqual({
      path: 'docs/changelog.d/2660.changed.md', issue: 2660, category: 'changed', block: '- One entry.\n- Another.',
    });
    // The assembler copies the bytes: it adds no reference and rewrites nothing.
    expect(renderSection('0.32.0', '2026-11-14', [parseFragment('docs/changelog.d/7.added.md', '- `x` stays `x`. (#7)\n')]))
      .toBe('## [0.32.0] - 2026-11-14\n\n### Added\n\n- `x` stays `x`. (#7)\n\n');
    expect(() => parseFragment('docs/CHANGELOG.md', '- An entry.\n')).toThrow(FRAGMENT_PATH_FORM);
    // The category is lower case, so a heading form in the file name is not a fragment.
    expect(() => parseFragment('docs/changelog.d/7.Changed.md', '- An entry.\n')).toThrow(FRAGMENT_PATH_FORM);
  });

  // A conflicted merge gives no tree whose released sections are evidence. Before this case, a conflict in a path
  // other than docs/CHANGELOG.md left the released sections equal and the check reported success.
  test('a conflict in any path fails closed and names the conflicted paths', () => {
    const repo = mkdtempSync(join(tmpdir(), 'rh-changelog-conflict-'));
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      if (result.status !== 0) throw Error(result.stderr);
      return result.stdout.trim();
    };
    const write = (path: string, content: string) => { mkdirSync(resolve(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), content); };
    const commit = (message: string) => { git('add', '.'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
    try {
      git('init', '-q', '-b', 'main'); git('config', 'user.name', 'CI fixture'); git('config', 'user.email', 'ci@example.invalid'); git('config', 'commit.gpgsign', 'false');
      write('docs/CHANGELOG.md', CHANGELOG);
      write('src/a.ts', 'export const value = 1;\n');
      write('src/b.ts', 'export const other = 1;\n');
      commit('base');
      // The branch and main change the same line of src/a.ts, so the merge conflicts outside the CHANGELOG.
      git('checkout', '-q', '-b', 'branch');
      write('src/a.ts', 'export const value = 2;\n');
      const head = commit('the branch');
      git('checkout', '-q', 'main');
      write('src/a.ts', 'export const value = 3;\n');
      const base = commit('main moves');
      // The released sections are untouched by both sides, so only the conflict can stop this check.
      expect(() => checkReleasedSections(base, head, repo)).toThrow(/conflicts in src\/a\.ts/);
      // A conflict inside the CHANGELOG is reported the same way, with the path named.
      git('checkout', '-q', '-b', 'changelog', base);
      write('docs/CHANGELOG.md', CHANGELOG.replace('- Older entry. (#2)', '- Older entry. (#2) [branch]'));
      const changelogHead = commit('the branch edits a released line');
      git('checkout', '-q', 'main');
      write('docs/CHANGELOG.md', CHANGELOG.replace('- Older entry. (#2)', '- Older entry. (#2) [main]'));
      const changelogBase = commit('main edits the same line');
      expect(() => checkReleasedSections(changelogBase, changelogHead, repo)).toThrow(/conflicts in docs\/CHANGELOG\.md/);
      // Two paths that conflict are both named, so the reader gets the whole conflict set.
      git('checkout', '-q', 'branch');
      write('src/b.ts', 'export const other = 2;\n');
      const twoPathHead = commit('the branch edits both');
      git('checkout', '-q', 'main');
      write('src/b.ts', 'export const other = 3;\n');
      const twoPathBase = commit('main edits both');
      expect(() => checkReleasedSections(twoPathBase, twoPathHead, repo)).toThrow(/conflicts in src\/a\.ts, src\/b\.ts/);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });
});
