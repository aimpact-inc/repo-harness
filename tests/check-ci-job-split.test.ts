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

describe('single affected verification and daily fallback', () => {
  test('affected artifacts bind to the selected SHA and verification checks that checkout', () => {
    const upload = workflow.jobs.selection.steps.find((step: any) => step.uses === 'actions/upload-artifact@v4');
    const download = workflow.jobs.verify.steps.find((step: any) => step.uses === 'actions/download-artifact@v4');
    expect(upload.with.name).toBe('affected-tests-${{ steps.select.outputs.sha }}');
    expect(download.with.name).toBe('affected-tests-${{ needs.selection.outputs.sha }}');
    const binding = workflow.jobs.verify.steps.find((step: any) => step.name === 'Verify selected checkout');
    expect(binding.env.EXPECTED_SHA).toBe('${{ needs.selection.outputs.sha }}');
    expect(binding.run).toBe('test "$(git rev-parse HEAD)" = "$EXPECTED_SHA"');
    expect(workflow.jobs.verify.steps.indexOf(binding)).toBeLessThan(workflow.jobs.verify.steps.findIndex((step: any) => step.run === 'bash scripts/check-ci.sh affected'));
  });

  test('only a validated empty affected shard skips runtime setup and the test runner', () => {
    const steps = workflow.jobs.verify.steps;
    const gate = steps.find((step: any) => step.id === 'shard');
    const runner = steps.find((step: any) => step.run === 'bash scripts/check-ci.sh affected');
    const install = steps.find((step: any) => step.name === 'Install pinned herdr-core runtime');
    const checkout = steps.find((step: any) => step.name === 'Verify selected checkout');
    const upload = steps.find((step: any) => step.uses === 'actions/upload-artifact@v4');
    expect(gate.env.CI_SHARD).toBe(runner.env.CI_SHARD);
    expect(steps.indexOf(checkout)).toBeLessThan(steps.indexOf(gate));
    expect(steps.indexOf(gate)).toBeLessThan(steps.indexOf(install));
    expect(steps.indexOf(install)).toBeLessThan(steps.indexOf(runner));
    expect(install.if).toBe("steps.shard.outputs.has_tests == 'true'");
    expect(runner.if).toBe(install.if);
    expect(upload.if).toBe("${{ !cancelled() && steps.shard.outputs.has_tests == 'true' }}");
    const dir = mkdtempSync(join(tmpdir(), 'rh-ci-empty-shard-'));
    try {
      mkdirSync(join(dir, 'scripts'));
      writeFileSync(join(dir, 'scripts/select-test-suite.ts'), readFileSync(join(ROOT, 'scripts/select-test-suite.ts')));
      const output = join(dir, 'output');
      const plan = join(dir, '.ci-affected-tests.json');
      const realPlan = [['tests/second.test.ts', 'tests/first.test.ts'], [], [], []];
      const run = (value: string | null, shard: string) => {
        if (value === null) rmSync(plan, { force: true });
        else writeFileSync(plan, value);
        writeFileSync(output, '');
        const result = spawnSync('/bin/bash', ['-e', '-o', 'pipefail', '-c', gate.run], {
          cwd: dir, encoding: 'utf8',
          env: { ...process.env, CI_SHARD: shard, GITHUB_OUTPUT: output, PATH: resolve(process.execPath, '..') + ':' + (process.env.PATH ?? '') },
        });
        return { result, output: readFileSync(output, 'utf8') };
      };
      const nonempty = run(JSON.stringify(realPlan), '0/4');
      expect(nonempty.result.status, nonempty.result.stderr).toBe(0);
      expect(nonempty.output).toBe('has_tests=true\n');
      // The normal runner reads the same plan unchanged and in the same order.
      const selected = spawnSync(process.execPath, ['scripts/select-test-suite.ts', 'shard', '0/4'], { cwd: dir, encoding: 'utf8' });
      expect(selected.status, selected.stderr).toBe(0);
      expect(selected.stdout.trim().split('\n')).toEqual(realPlan[0]!);
      const empty = run(JSON.stringify(realPlan), '1/4');
      expect(empty.result.status, empty.result.stderr).toBe(0);
      expect(empty.output).toBe('has_tests=false\n');
      expect(empty.result.stdout).toContain('No affected tests');
      for (const value of [null, '{', '[[]]', JSON.stringify([['tests/a.test.ts'], ['tests/a.test.ts'], [], []]),
        JSON.stringify([['../tests/a.test.ts'], [], [], []])]) {
        const invalid = run(value, '1/4');
        expect(invalid.result.status).not.toBe(0);
        expect(invalid.output).toBe('');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('resolved static import specifiers do not read a different directory with the same name', async () => {
    const root = 'docs/feature-tree.yaml';
    const module = 'scripts/i18n/docs.ts';
    const consumer = 'scripts/i18n/index.ts';
    const moduleTest = 'tests/module.test.ts';
    const dataTest = 'tests/data.test.ts';
    const sources = new Map([
      [root, 'schema: fixture'], [module, 'export {};'],
      [consumer, "import './docs';"],
      [moduleTest, "import '../scripts/i18n/index';"],
      [dataTest, "readFileSync(join(import.meta.dir, '../docs/feature-tree.yaml'));"],
    ]);
    const selected = await analyzeAffectedTests([root], sources, []);
    expect(selected.tests).toEqual([dataTest]);
    const baseline = new Map([[root, new Set([consumer, dataTest])], [consumer, new Set([moduleTest])]]);
    const moduleSource = sources.get(consumer)!;
    const baselineReference = { path: 'docs', operation: 'literal' as const, rooted: false, start: moduleSource.indexOf("'./docs'"), end: moduleSource.indexOf("'./docs'") + "'./docs'".length };
    const baselineRefs = new Map([[sourceKey(consumer, moduleSource), [baselineReference]]]);
    const cut = await auditDroppedTests([root], [moduleTest], baseline, selected.graph, sources, new Map(), baselineRefs);
    expect(cut.witnesses[0]?.reason).toBe('resolved-static-import');
    expect(cut.edges[0]?.evidence?.[0]?.text).toBe("'./docs'");
    // A legacy edge without the exact old source span, or with an additional
    // old reference, cannot be excused solely by the new graph proof.
    const opaque = await auditDroppedTests([root], [moduleTest], baseline, selected.graph, sources, new Map());
    expect(opaque.witnesses[0]?.reason).not.toBe('resolved-static-import');
    const competing = new Map([[sourceKey(consumer, moduleSource), [baselineReference, { ...baselineReference, start: 0, end: 5 }]]]);
    const competingCut = await auditDroppedTests([root], [moduleTest], baseline, selected.graph, sources, new Map(), competing);
    expect(competingCut.witnesses[0]?.reason).not.toBe('resolved-static-import');
    const genuine = await analyzeAffectedTests([module], sources, []);
    expect(genuine.tests).toContain(moduleTest);
    // Directory-index imports keep the real module; unresolved or ambiguous
    // targets preserve conservative aliases. A second real path literal is not
    // removed merely because the same text appears in an import.
    const directory = new Map(sources); directory.delete(module);
    directory.set('scripts/i18n/docs/index.ts', 'export {};');
    expect((await analyzeAffectedTests([root], directory, [])).tests).toEqual([dataTest]);
    expect((await analyzeAffectedTests(['scripts/i18n/docs/index.ts'], directory, [])).tests).toContain(moduleTest);
    const ambiguous = new Map(directory); ambiguous.set(module, 'export {};');
    expect((await analyzeAffectedTests([root], ambiguous, [])).tests).toContain(moduleTest);
    const unresolved = new Map(sources); unresolved.delete(module);
    expect((await analyzeAffectedTests([root], unresolved, [])).tests).toContain(moduleTest);
    const actualData = new Map(sources); actualData.set(consumer, "import './docs'; readdirSync('./docs');");
    expect((await analyzeAffectedTests([root], actualData, [])).tests).toContain(moduleTest);
    const wildcard = new Map(sources); wildcard.set(consumer, "import './docs'; import './docs/*';");
    expect((await analyzeAffectedTests([root], wildcard, [])).tests).toContain(moduleTest);
  });

  test('directory-kind checks omit only ordinary content changes with exact Git endpoint evidence', async () => {
    const root = 'docs/feature-tree.yaml';
    const meta = 'src/effects/meta.ts';
    const metaTest = 'tests/meta.test.ts';
    const dataTest = 'tests/data.test.ts';
    const source = "import { lstatSync } from 'node:fs'; import { join } from 'node:path'; export function check(worktree: string) { const docs = join(worktree, 'docs'); const stat = lstatSync(docs, { throwIfNoEntry: false }); return stat === undefined || stat.isSymbolicLink() || !stat.isDirectory(); }";
    const sources = new Map([
      [root, 'new'], [meta, source], [metaTest, "import '../src/effects/meta';"],
      [dataTest, "readFileSync(join(import.meta.dir, '../docs/feature-tree.yaml'));"],
    ]);
    const previous = new Map([[root, 'old']]);
    const raw = `:100644 100644 ${sha} ${'2'.repeat(40)} M\0${root}\0`;
    const records = parseRawDiff(raw)!;
    const selected = await analyzeAffectedTests([root], sources, [], previous, records);
    expect(selected.tests).toEqual([dataTest]);
    expect(selected.uncovered).toEqual([]);
    const baselineStart = source.indexOf('lstatSync(docs');
    const baselineEnd = source.indexOf('); return', baselineStart) + 1;
    const baselineReference: PathReference = { path: 'docs', operation: 'data', rooted: false, start: baselineStart, end: baselineEnd };
    const baselineRefs = new Map([[sourceKey(meta, source), [baselineReference]]]);
    const cut = await auditDroppedTests([root], [metaTest], new Map([
      [root, new Set([meta, dataTest])], [meta, new Set([metaTest])],
    ]), selected.graph, sources, previous, baselineRefs);
    expect(cut.witnesses[0]?.reason).toBe('unchanged-directory-kind');
    expect(cut.edges[0]?.evidence?.[0]?.record).toEqual(records[0]);
    expect(cut.edges[0]?.evidence?.[0]?.text).toContain('lstatSync(docs');
    const unsafe: RawDiffRecord[] = [
      { ...records[0]!, status: 'A', oldMode: '000000', oldSha: '0'.repeat(40) },
      { ...records[0]!, status: 'D', newMode: '000000', newSha: '0'.repeat(40) },
      { ...records[0]!, newMode: '120000' },
      { ...records[0]!, newMode: '100755' },
      { ...records[0]!, oldMode: '120000', newMode: '120000' },
      { ...records[0]!, newSha: '0'.repeat(40) },
      { ...records[0]!, newSha: records[0]!.oldSha },
    ];
    for (const record of unsafe) {
      expect((await analyzeAffectedTests([root], sources, [], previous, [record])).tests).toContain(metaTest);
    }
    expect((await analyzeAffectedTests([root], sources, [], previous)).tests).toContain(metaTest);
    expect((await analyzeAffectedTests([root], sources, [], new Map(), records)).tests).toContain(metaTest);
    for (const code of [
      source.replace('stat.isSymbolicLink()', 'stat.size > 0'),
      source.replace('return stat === undefined', 'consume(stat); return stat === undefined'),
      source.replace('return stat === undefined', 'const other = stat; return stat === undefined'),
      source.replace('const stat =', 'let stat ='),
      source.replace("'node:fs'", "'custom-fs'"),
      source.replace('stat.isSymbolicLink()', 'stat.isSymbolicLink(true)'),
      source.replace('return stat === undefined', "readdirSync(docs); return stat === undefined"),
    ]) {
      const retained = new Map(sources); retained.set(meta, code);
      expect((await analyzeAffectedTests([root], retained, [], previous, records)).tests).toContain(metaTest);
    }
  });

  test('rooted paths do not select suffix collisions and unknown roots keep consumers', async () => {
    const sources = new Map([
      ['scripts/tool.ts', 'export {};'], ['fixtures/scripts/tool.ts', 'export {};'],
      ['assets/x.json', '{}'],
      ['tests/rooted.test.ts', "readFileSync(join(import.meta.dir, '../scripts/tool.ts'));"],
      ['tests/unknown.test.ts', "readFileSync(join(root(), 'assets', 'x.json'));"],
      ['tests/concat.test.ts', "const ROOT = join(import.meta.dir, '..'); readFileSync(ROOT + '/scripts/tool.ts');"],
      ['tests/fixture.test.ts', "readFileSync(join(import.meta.dir, '../fixtures/scripts/tool.ts'));"],
    ]);
    expect(await selectAffectedTests(['scripts/tool.ts'], sources, [])).toEqual(['tests/concat.test.ts', 'tests/rooted.test.ts']);
    expect(await selectAffectedTests(['fixtures/scripts/tool.ts'], sources, [])).toEqual(['tests/fixture.test.ts']);
    expect(await selectAffectedTests(['assets/x.json'], sources, [])).toEqual(['tests/unknown.test.ts']);
  });

  test('launcher arguments use child cwd and inherited or unknown cwd keeps execution aliases', async () => {
    const sources = new Map([
      ['src/base.ts', 'export {};'], ['src/other.ts', 'export {};'],
      ['scripts/tasks/run.ts', "import '../../src/base';"],
      ['scripts/other/run.ts', "import '../../src/other';"],
      ['tests/direct.test.ts', "import '../src/base';"],
      ['tests/cwd.test.ts', "spawnSync('bun', ['run.ts'], { cwd: join(import.meta.dir, '../scripts/tasks') });"],
      ['tests/options.test.ts', "const cwd = join(import.meta.dir, '../scripts/tasks'); const options = { cwd }; spawnSync('bun', ['run.ts'], options);"],
      ['tests/other.test.ts', "spawnSync('bun', ['run.ts'], { cwd: join(import.meta.dir, '../scripts/other') });"],
      ['tests/inherited.test.ts', "spawnSync('bun', ['run.ts']);"],
      ['tests/unknown.test.ts', "spawnSync('bun', ['run.ts'], { cwd: target() });"],
    ]);
    expect(await selectAffectedTests(['src/base.ts'], sources, [])).toEqual(['tests/cwd.test.ts', 'tests/direct.test.ts', 'tests/inherited.test.ts', 'tests/options.test.ts', 'tests/unknown.test.ts']);
    expect(await selectAffectedTests(['src/other.ts'], sources, [])).toEqual(['tests/inherited.test.ts', 'tests/other.test.ts', 'tests/unknown.test.ts']);
  });

  test('absolute launcher targets retain their root for inherited and unknown child cwd', async () => {
    const sources = new Map([
      ['src/base.ts', 'export {};'], ['src/other.ts', 'export {};'],
      ['scripts/tasks/run.ts', "import '../../src/base';"],
      ['fixtures/scripts/tasks/run.ts', "import '../../../src/other';"],
      ['tests/inherited.test.ts', "spawnSync('bun', [join(import.meta.dir, '../scripts/tasks/run.ts')]);"],
      ['tests/unknown.test.ts', "const ENTRY = join(import.meta.dir, '../scripts/tasks/run.ts'); spawnSync(process.execPath, [ENTRY], { cwd: target() });"],
      ['tests/executable.test.ts', "spawnSync(join(import.meta.dir, '../scripts/tasks/run.ts'), [], { cwd: target() });"],
      ['tests/relative.test.ts', "spawnSync('bun', ['run.ts'], { cwd: target() });"],
      ['tests/fixture.test.ts', "spawnSync('bun', [join(import.meta.dir, '../fixtures/scripts/tasks/run.ts')]);"],
    ]);
    expect(await selectAffectedTests(['src/base.ts'], sources, [])).toEqual([
      'tests/executable.test.ts', 'tests/inherited.test.ts', 'tests/relative.test.ts', 'tests/unknown.test.ts',
    ]);
    expect(await selectAffectedTests(['src/other.ts'], sources, [])).toEqual(['tests/fixture.test.ts', 'tests/relative.test.ts']);
  });

  test('opaque cwd wrappers, changed options and spreads keep execution coverage', async () => {
    const sources = new Map([
      ['src/base.ts', 'export {};'],
      ['scripts/tasks/run.ts', "import '../../src/base';"],
      ['tests/direct.test.ts', "import '../src/base';"],
      ['tests/wrapper.test.ts', "spawnSync('bun', ['run.ts'], { cwd: choose(join(import.meta.dir, '../scripts/other')) });"],
      ['tests/mutated.test.ts', "const options = { cwd: join(import.meta.dir, '../scripts/other') }; options.cwd = target(); spawnSync('bun', ['run.ts'], options);"],
      ['tests/spread.test.ts', "Bun.spawn({ cmd: ['bun', 'run.ts'], cwd: join(import.meta.dir, '../scripts/other'), ...options });"],
    ]);
    expect(await selectAffectedTests(['src/base.ts'], sources, [])).toEqual(['tests/direct.test.ts', 'tests/mutated.test.ts', 'tests/spread.test.ts', 'tests/wrapper.test.ts']);
  });

  test('an unknown path wrapper cannot prove that a read is outside the checkout', async () => {
    const sources = new Map([
      ['scripts/tool.ts', 'export {};'],
      ['tests/wrapper.test.ts', "readFileSync(join(choose('/outside'), 'scripts', 'tool.ts'));"],
    ]);
    expect(await selectAffectedTests(['scripts/tool.ts'], sources, [])).toEqual(['tests/wrapper.test.ts']);
  });

  test('unresolved data roots keep the real installed-copy projection consumer', async () => {
    const sources = new Map([
      ['SKILL.md', '# Skill'],
      ['tests/direct.test.ts', "readFileSync(join(import.meta.dir, '../SKILL.md'));"],
      ['tests/installed-copy-sync.test.ts', readFileSync(join(ROOT, 'tests/installed-copy-sync.test.ts'), 'utf8')],
    ]);
    expect(await selectAffectedTests(['SKILL.md'], sources, [])).toEqual(['tests/direct.test.ts', 'tests/installed-copy-sync.test.ts']);
  });

  test('round 2: launcher data arguments keep aliases under a known cwd', async () => {
    const sources = new Map([
      ['assets/templates/a.md', '# A'], ['assets/templates/b.md', '# B'],
      ['scripts/render.ts', "readFileSync(asset(process.argv[2]));"],
      ['tests/other.test.ts', "readFileSync(join(import.meta.dir, '../assets/templates/a.md'));"],
      ['tests/render.test.ts', "spawnSync('bun', ['scripts/render.ts', 'templates/a.md'], { cwd: join(import.meta.dir, '..') });"],
      ['tests/negative.test.ts', "spawnSync('bun', ['scripts/render.ts', 'templates/b.md'], { cwd: join(import.meta.dir, '..') });"],
    ]);
    expect(await selectAffectedTests(['assets/templates/a.md'], sources, [])).toEqual(['tests/other.test.ts', 'tests/render.test.ts']);
    expect(await selectAffectedTests(['assets/templates/b.md'], sources, [])).toEqual(['tests/negative.test.ts']);
    const audit = await auditDroppedTests(['assets/templates/a.md'], ['tests/render.test.ts'],
      new Map([['assets/templates/a.md', new Set(['tests/render.test.ts'])]]),
      { reverse: new Map(), data: new Map() }, sources, new Map());
    expect(audit.edges[0]?.reason).toBe('unclassified');
  });

  test('round 2: a script cwd stays unresolved when a test supplies another cwd', async () => {
    const sources = new Map([
      ['scripts/tasks/config.json', '{}'],
      ['scripts/tasks/run.ts', "const ROOT = process.cwd(); readFileSync(join(ROOT, 'config.json'));"],
      ['tests/other.test.ts', "readFileSync(join(import.meta.dir, '../scripts/tasks/config.json'));"],
      ['tests/cwd.test.ts', "spawnSync('bun', ['run.ts'], { cwd: join(import.meta.dir, '../scripts/tasks') });"],
      ['tests/negative.test.ts', "spawnSync('bun', ['other.ts'], { cwd: join(import.meta.dir, '../scripts/elsewhere') });"],
    ]);
    expect(await selectAffectedTests(['scripts/tasks/config.json'], sources, [])).toEqual(['tests/cwd.test.ts', 'tests/other.test.ts']);
    const result = await analyzeAffectedTests(['scripts/tasks/config.json'], sources, []);
    expect(result.graph.reverse.get('scripts/tasks/config.json')?.has('scripts/tasks/run.ts')).toBe(true);
  });

  test('eval fixtures select the eval suite and fail closed without it', async () => {
    const fixture = 'evals/fixtures/prd-to-issues/docs/prds/20260101-0000-sample-feature.prd.md';
    const withConsumer = new Map([[ 'tests/run-skill-evals.test.ts', '' ], [fixture, '']]);
    expect(await analyzeAffectedTests([fixture], withConsumer, [])).toMatchObject({ tests: ['tests/run-skill-evals.test.ts'], uncovered: [] });
    const withoutConsumer = new Map([[fixture, '']]);
    expect(await analyzeAffectedTests([fixture], withoutConsumer, [])).toMatchObject({ tests: [], uncovered: [fixture] });
  });

  test('desktop paths are covered by the desktop workflow and fail closed without it', async () => {
    const paths = ['desktop/app/App.tsx', '.github/workflows/desktop.yml'];
    const withWorkflow = new Map([['desktop/app/App.tsx', ''], ['.github/workflows/desktop.yml', '']]);
    expect(await analyzeAffectedTests(paths, withWorkflow, [])).toMatchObject({ tests: [], uncovered: [] });
    const withoutWorkflow = new Map([['desktop/app/App.tsx', '']]);
    expect(await analyzeAffectedTests(paths, withoutWorkflow, [])).toMatchObject({ tests: [], uncovered: paths });
  });

  test('round 2: directory audit cites the matching reference and does not hide an execution edge', async () => {
    const root = 'src/base.ts', dependency = 'src/entry.ts', consumer = 'tests/final.test.ts';
    const baseline = new Map([[root, new Set([dependency])], [dependency, new Set([consumer])]]);
    const current = { reverse: new Map([[root, new Set([dependency])]]), data: new Map([[dependency, new Set([consumer])]]) };
    const source = "const ROOT = join(import.meta.dir, '..');\nreaddirSync(join(ROOT, 'src'));";
    const audit = await auditDroppedTests([root], [consumer], baseline, current, new Map([[consumer, source]]), new Map());
    expect(audit.edges[0]?.reason).toBe('directory-data-not-transitive');
    expect(audit.edges[0]?.evidence?.[0]?.line).toBe(2);
    expect(audit.edges[0]?.evidence?.[0]?.text).toContain("join(ROOT, 'src')");
    const ambiguous = await auditDroppedTests([root], [consumer], baseline, current,
      new Map([[consumer, source + "\nspawnSync('bun', ['entry.ts']);"]]), new Map());
    expect(ambiguous.edges[0]?.reason).toBe('unclassified');
    expect(ambiguous.witnesses[0]?.reason).toBe('unclassified');
  });

  test('round 3: implicit resolve keeps consumers after process.chdir', async () => {
    const sources = new Map([
      ['scripts/tool.ts', 'export {};'], ['fixtures/scripts/tool.ts', 'export {};'],
      ['tests/chdir.test.ts', "process.chdir('fixtures'); readFileSync(resolve('scripts/tool.ts'));"],
      ['tests/namespace.test.ts', "process.chdir('fixtures'); readFileSync(path.resolve('scripts', 'tool.ts'));"],
      ['tests/cwd.test.ts', "process.chdir('fixtures'); readFileSync(join(process.cwd(), 'scripts/tool.ts'));"],
      ['tests/default.test.ts', "readFileSync(resolve('scripts/tool.ts'));"],
      ['tests/absolute.test.ts', "process.chdir('fixtures'); readFileSync(resolve(import.meta.dir, '../scripts/tool.ts'));"],
      ['tests/other.test.ts', "readFileSync(join(import.meta.dir, '../fixtures/scripts/tool.ts'));"],
    ]);
    expect(await selectAffectedTests(['fixtures/scripts/tool.ts'], sources, [])).toEqual([
      'tests/chdir.test.ts', 'tests/cwd.test.ts', 'tests/namespace.test.ts', 'tests/other.test.ts',
    ]);
    expect(await selectAffectedTests(['scripts/tool.ts'], sources, [])).toEqual([
      'tests/absolute.test.ts', 'tests/chdir.test.ts', 'tests/cwd.test.ts', 'tests/default.test.ts', 'tests/namespace.test.ts',
    ]);
  });

  test('round 3: product reads keep unresolved implicit roots without treating layouts as reads', async () => {
    const sources = new Map([
      ['fixtures/scripts/tool.ts', 'export {};'],
      ['src/resolver.ts', "export const read = () => readFileSync(path.resolve('scripts/tool.ts'));"],
      ['src/relative.ts', "export const read = () => readFileSync('scripts/tool.ts');"],
      ['src/opaque.ts', "import { consume } from './consume'; export const read = () => consume(resolve('scripts/tool.ts'));"],
      ['src/consume.ts', "export const consume = (path: string) => readFileSync(path);"],
      ['src/url.ts', "export const read = () => readFileSync(new URL('scripts/tool.ts', base()));"],
      ['src/layout.ts', "export const output = join(process.cwd(), 'scripts/tool.ts');"],
      ['tests/resolver.test.ts', "import '../src/resolver';"],
      ['tests/relative.test.ts', "import '../src/relative';"],
      ['tests/opaque.test.ts', "import '../src/opaque';"],
      ['tests/url.test.ts', "import '../src/url';"],
      ['tests/layout.test.ts', "import '../src/layout';"],
      ['tests/other.test.ts', "readFileSync(join(import.meta.dir, '../fixtures/scripts/tool.ts'));"],
    ]);
    expect(await selectAffectedTests(['fixtures/scripts/tool.ts'], sources, [])).toEqual([
      'tests/opaque.test.ts', 'tests/other.test.ts', 'tests/relative.test.ts', 'tests/resolver.test.ts', 'tests/url.test.ts',
    ]);
    const audit = await auditDroppedTests(['fixtures/scripts/tool.ts'], ['tests/relative.test.ts'], new Map([
      ['fixtures/scripts/tool.ts', new Set(['src/relative.ts'])],
      ['src/relative.ts', new Set(['tests/relative.test.ts'])],
    ]), { reverse: new Map(), data: new Map() }, sources, new Map());
    expect(audit.edges[0]?.reason).toBe('unclassified');
  });

  test('round 3: absolute resolve inputs retain their root in product code', async () => {
    const sources = new Map([
      ['scripts/tool.ts', 'export {};'], ['fixtures/scripts/tool.ts', 'export {};'],
      ['src/absolute.ts', "export const read = () => readFileSync(resolve('ignored', import.meta.dir, '../scripts/tool.ts'));"],
      ['src/external.ts', "export const read = () => readFileSync(resolve('/outside', 'scripts/tool.ts'));"],
      ['tests/absolute.test.ts', "import '../src/absolute';"],
      ['tests/external.test.ts', "import '../src/external';"],
      ['tests/fixture.test.ts', "readFileSync(join(import.meta.dir, '../fixtures/scripts/tool.ts'));"],
    ]);
    expect(await selectAffectedTests(['scripts/tool.ts'], sources, [])).toEqual(['tests/absolute.test.ts']);
    expect(await selectAffectedTests(['fixtures/scripts/tool.ts'], sources, [])).toEqual(['tests/fixture.test.ts']);
  });

  test('path values exclude words, comments and target-repository paths but keep anchored reads', async () => {
    const sources = new Map([
      ['assets/item.json', '{}'],
      ['src/words.ts', "export const command = 'assets'; // 'assets/item.json'"],
      ['src/target.ts', "export const target = join(process.cwd(), 'assets/item.json');"],
      ['src/reader.ts', "const ROOT = join(import.meta.dir, '..'); readFileSync(join(ROOT, 'assets', name));"],
      ['tests/words.test.ts', "import '../src/words';"],
      ['tests/target.test.ts', "import '../src/target';"],
      ['src/template.ts', "const ROOT = join(import.meta.dir, '..'); readFileSync(`${ROOT}/assets/item.json`);"],
      ['tests/template.test.ts', "import '../src/template';"],
      ['tests/reader.test.ts', "import '../src/reader';"],
      ['tests/list.test.ts', "const ROOT = join(import.meta.dir, '..'); readdirSync(join(ROOT, 'assets'));"],
    ]);
    expect(await selectAffectedTests(['assets/item.json'], sources, [])).toEqual(['tests/list.test.ts', 'tests/reader.test.ts', 'tests/template.test.ts']);
  });

  test('directory content edges apply to direct changes while execution edges propagate', async () => {
    const sources = new Map([
      ['src/base.ts', 'export const value = 1'],
      ['src/copied/entry.ts', "import '../base';"],
      ['tests/wrapper.test.ts', "const launch = (paths: string[]) => spawnSync('bun', paths); launch(['src/copied']);"],
      ['tests/read.test.ts', "readFileSync(join(ROOT, 'src/copied'));"],
      ['tests/execute.test.ts', "import { spawnSync as launch } from 'node:child_process'; launch('bun', ['src/copied']);"],
    ]);
    expect(await selectAffectedTests(['src/base.ts'], sources, [])).toEqual(['tests/execute.test.ts', 'tests/wrapper.test.ts']);
    expect(await selectAffectedTests(['src/copied/entry.ts'], sources, [])).toEqual(['tests/execute.test.ts', 'tests/read.test.ts', 'tests/wrapper.test.ts']);
  });

  test('directory construction is not a read but passing it to a helper keeps coverage', async () => {
    const sources = new Map([
      ['scripts/smoke.sh', 'echo ok'],
      ['scripts/paths.ts', "const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url)); const ROOT = join(SCRIPT_DIR, '..'); export const name = basename(SCRIPT_DIR);"],
      ['tests/paths.test.ts', "import '../scripts/paths';"],
      ['tests/read.test.ts', "const DIR = join(import.meta.dir, '..', 'scripts'); consumeDirectory(DIR);"],
      ['tests/options.test.ts', "const DIR = join(import.meta.dir, '..', 'scripts'); const options = { directory: DIR }; consumeDirectory({...options});"],
    ]);
    expect(await selectAffectedTests(['scripts/smoke.sh'], sources, [])).toEqual(['tests/options.test.ts', 'tests/read.test.ts']);
  });

  test('retired Setup Fleet source edge is gone but exported directory roots stay covered', async () => {
    const sources = new Map([
      ['agents/fleet/example.md', '# Role'],
      ['src/cli/commands/setup-snapshot.ts', readFileSync(join(ROOT, 'src/cli/commands/setup-snapshot.ts'), 'utf8')],
      ['tests/setup.test.ts', "import { readHostSkillRoots } from '../src/cli/commands/setup-snapshot'; readHostSkillRoots();"],
      ['src/root.ts', "const DIR = join(import.meta.dir, '../agents/fleet'); export { DIR };"],
      ['tests/export.test.ts', "import { DIR } from '../src/root'; consume(DIR);"],
      ['src/default.ts', "const DIR = join(import.meta.dir, '../agents/fleet'); function read(directory = DIR) { return readdirSync(directory); } export function run(value) { return read(value); }"],
      ['tests/default.test.ts', "import '../src/default';"],
    ]);
    expect(await selectAffectedTests(['agents/fleet/example.md'], sources, [])).toEqual(['tests/default.test.ts', 'tests/export.test.ts']);
  });

  test('a root parameter of an exported entry with no local caller keeps the real global rules consumer', async () => {
    const rules = 'docs/reference-configs/global-working-rules.md';
    const sources = new Map([
      [rules, '# Rules'],
      ['src/cli/installer/global-context.ts', readFileSync(join(ROOT, 'src/cli/installer/global-context.ts'), 'utf8')],
      ['tests/unit/herdr-peer-harness.test.ts', readFileSync(join(ROOT, 'tests/unit/herdr-peer-harness.test.ts'), 'utf8')],
    ]);
    expect(await selectAffectedTests([rules], sources, [])).toEqual(['tests/unit/herdr-peer-harness.test.ts']);
  });

  test('retains directories returned through a named constant and an environment branch', async () => {
    const source = [
      "import { dirname, isAbsolute, join, resolve } from 'path';",
      "import { fileURLToPath } from 'url';",
      "export const SKILL_NAME = 'example-skill';",
      "const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');",
      'export function skillRoot(): string {',
      '  const sourceRoot = process.env.REPO_HARNESS_SOURCE_ROOT?.trim();',
      "  if (sourceRoot) return join(sourceRoot, 'assets', 'skills', SKILL_NAME);",
      "  return join(PACKAGE_ROOT, 'assets', 'skills', SKILL_NAME);",
      '}',
    ].join('\n');
    const sources = new Map([
      ['assets/skills/example-skill/SKILL.md', '# Skill'],
      ['src/cli/example-skill/source.ts', source],
      ['tests/skill-root.test.ts', "import '../src/cli/example-skill/source';"],
    ]);
    expect(await selectAffectedTests(['assets/skills/example-skill/SKILL.md'], sources, [])).toEqual(['tests/skill-root.test.ts']);
  });

  test('path transformations retain directories passed through returned or exported values', async () => {
    const sources = new Map([
      ['assets/file.json', '{}'],
      ['src/url.ts', "const DIR = join(import.meta.dir, '../assets'); export const url = pathToFileURL(DIR);"],
      ['src/normalized.ts', "const DIR = join(import.meta.dir, '../assets'); export const root = () => normalize(DIR);"],
      ['src/relative.ts', "const DIR = join(import.meta.dir, '../assets'); export const root = relative(process.cwd(), DIR);"],
      ['tests/url.test.ts', "import '../src/url';"],
      ['tests/normalized.test.ts', "import '../src/normalized';"],
      ['tests/relative.test.ts', "import '../src/relative';"],
    ]);
    expect(await selectAffectedTests(['assets/file.json'], sources, [])).toEqual(['tests/normalized.test.ts', 'tests/relative.test.ts', 'tests/url.test.ts']);
  });

  test('retains imports in executable templates and variable dynamic imports', async () => {
    const sources = new Map([
      ['src/feature.ts', 'export {}'],
      ['assets/templates/helper.ts', "import '../../src/feature';"],
      ['src/dynamic.ts', "const modulePath = './feature'; export const load = () => import(modulePath);"],
      ['tests/template.test.ts', "import '../assets/templates/helper';"],
      ['tests/dynamic.test.ts', "import '../src/dynamic';"],
    ]);
    expect(await selectAffectedTests(['src/feature.ts'], sources, [])).toEqual(['tests/dynamic.test.ts', 'tests/template.test.ts']);
  });

  test('removed-edge audit checks competing baseline paths instead of accepting one harmless witness', async () => {
    const root = 'src/input.ts', test = 'tests/final.test.ts';
    const baseline = new Map([
      [root, new Set(['tests/comment.ts', 'tests/reader.ts'])],
      ['tests/comment.ts', new Set([test])], ['tests/reader.ts', new Set([test])],
    ]);
    const reverse = new Map([...baseline].filter(([file]) => file !== root));
    const sources = new Map([
      [root, 'export {}'], ['tests/comment.ts', "// 'src/input.ts'"],
      ['tests/reader.ts', "readFileSync('../src/input.ts');"], [test, "import './comment'; import './reader';"],
    ]);
    const audit = await auditDroppedTests([root], [test], baseline, { reverse, data: new Map() }, sources, new Map());
    expect(audit.witnesses[0]!.reason).toBe('comment-not-code');
    expect(audit.edges).toContainEqual({ dependency: root, consumer: 'tests/reader.ts', reason: 'unclassified' });
    const kept = await auditDroppedTests([root], [test], baseline, { reverse, data: new Map([[root, new Set(['tests/comment.ts'])]]) }, sources, new Map());
    expect(kept.witnesses[0]!.reason).toBe('unclassified');
  });

  test('edge evidence distinguishes compiler comments and string inspection from reads', async () => {
    const root = 'scripts/tool.ts', test = 'tests/final.test.ts';
    const consumers = new Map([
      ['src/comment.ts', '/** `scripts/` describes a boundary. */\nexport {};'],
      ['src/inspect.ts', "const root = import.meta.url; export const check = (path: string) => path.startsWith('scripts/') && path.length > 'scripts/'.length;"],
      ['src/read.ts', "const root = import.meta.url; readFileSync('scripts/'); // real read"],
      ['src/string.ts', 'const root = import.meta.url; const text = "// \'scripts/\'";'],
    ]);
    const baseline = new Map([[root, new Set(consumers.keys())], ...[...consumers.keys()].map(file => [file, new Set([test])] as const)]);
    const audit = await auditDroppedTests([root], [test], baseline, { reverse: new Map(), data: new Map() }, consumers, new Map());
    expect(audit.edges.find(edge => edge.consumer === 'src/comment.ts')?.reason).toBe('comment-not-code');
    expect(audit.edges.find(edge => edge.consumer === 'src/inspect.ts')?.reason).toBe('string-length-only+string-predicate-argument');
    expect(audit.edges.find(edge => edge.consumer === 'src/read.ts')?.reason).toBe('unclassified');
    expect(audit.edges.find(edge => edge.consumer === 'src/string.ts')?.reason).toBe('unclassified');
  });

  test('removed path fragments cite their full source expression and keep unresolved reads blocked', async () => {
    const dependency = 'scripts/tasks/run.ts', test = 'tests/final.test.ts';
    const consumers = new Map([
      ['tests/other.ts', "spawnSync('bun', ['run.ts'], { cwd: join(import.meta.dir, '../scripts/other') });"],
      ['tests/unresolved.ts', "spawnSync('bun', ['run.ts'], { cwd: unknown() });"],
      ['tests/fragment.ts', "readFileSync(join(import.meta.dir, '../fixtures/scripts/tasks', 'run.ts'));"],
    ]);
    const baseline = new Map([[dependency, new Set(consumers.keys())], ...[...consumers.keys()].map(file => [file, new Set([test])] as const)]);
    const audit = await auditDroppedTests([dependency], [test], baseline, { reverse: new Map(), data: new Map() }, consumers, new Map());
    for (const consumer of ['tests/other.ts', 'tests/fragment.ts']) {
      const edge = audit.edges.find(edge => edge.consumer === consumer)!;
      expect(edge.reason).toBe('path-fragment-resolves-elsewhere');
      expect(edge.evidence?.[0]?.source).toMatch(new RegExp(`^${consumer}:[a-f0-9]{64}$`));
      expect(edge.evidence?.[0]?.line).toBe(1);
      expect(edge.evidence?.[0]?.text).toContain('run.ts');
    }
    expect(audit.edges.find(edge => edge.consumer === 'tests/unresolved.ts')?.reason).toBe('unclassified');
  });

  test('deleted paths retain old imports and unmapped paths fall back cleanly', async () => {
    const coreFallback = new Map([['tests/core.test.ts', 'export {}']]);
    expect(await selectAffectedTests(['src/standalone.ts'], coreFallback, [], new Map([['src/standalone.ts', 'export {}']]))).toEqual(['tests/core.test.ts']);
    const old = new Map([['src/gone.ts', 'export const value = 1'], ['tests/gone.test.ts', "import '../src/gone';"]]);
    expect(await selectAffectedTests(['src/gone.ts', 'tests/gone.test.ts'], new Map(), [], old)).toEqual([]);
    const sources = new Map([['src/live.ts', 'export {}'], ['tests/live.test.ts', "import '../src/live';"]]);
    const previous = new Map([...old, ['src/live.ts', "import './gone';"]]);
    expect(await selectAffectedTests(['src/gone.ts', 'src/live.ts'], sources, [], previous)).toEqual(['tests/live.test.ts']);
    expect(await selectAffectedTests(['unknown/new.ts'], sources, [])).toEqual([]);
  });

  test('dependency manifests select every test without failing on unknown non-code paths', async () => {
    const sources = new Map([['tests/a.test.ts', 'export {}'], ['tests/b.test.ts', 'export {}']]);
    for (const path of ['package.json', 'bun.lock', 'bunfig.toml', 'tsconfig.json']) {
      expect(await selectAffectedTests([path], sources, [])).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
    }
    const coverage = await analyzeAffectedTests(['package.json', 'bun.lock'], sources, []);
    expect(coverage.fullReasons).toEqual(['package.json', 'bun.lock']);
    expect(await selectAffectedTests(['bun.lock', 'unknown/new.ts'], sources, [])).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
  });

  test('test preloads, their imports and the CI test runner select every test', async () => {
    const sources = new Map([
      ['bunfig.toml', '[test]\npreload = ["./tests/preload.ts"]'],
      ['tests/preload.ts', "import '../scripts/lib/iso.mjs';"],
      ['scripts/lib/iso.mjs', 'export {}'],
      ['scripts/lib/ci-run-tests.sh', '#!/usr/bin/env bash'],
      ['tests/a.test.ts', 'export {}'],
      ['tests/b.test.ts', 'export {}'],
    ]);
    for (const path of ['tests/preload.ts', 'scripts/lib/iso.mjs', 'scripts/lib/ci-run-tests.sh']) {
      expect(await selectAffectedTests([path], sources, [])).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
      expect((await analyzeAffectedTests([path], sources, [])).fullReasons).toEqual([path]);
    }
    expect(await selectAffectedTests(['tests/preload.ts', 'unknown/new.ts'], sources, [])).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
  });

  test('deleted preload helpers select every test from the base import closure', async () => {
    const sources = new Map([
      ['bunfig.toml', '[test]\npreload = ["./tests/preload.ts"]'],
      ['tests/preload.ts', 'export {};'],
      ['tests/a.test.ts', 'export {};'], ['tests/b.test.ts', 'export {};'],
    ]);
    const previous = new Map([
      ['tests/preload.ts', "import '../scripts/lib/gone.ts';"],
      ['scripts/lib/gone.ts', 'export {};'],
    ]);
    expect(await selectAffectedTests(['scripts/lib/gone.ts'], sources, [], previous)).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
    expect(await selectAffectedTests(['scripts/lib/gone.ts', 'unknown/new.ts'], sources, [], previous)).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
  });

  test('daily inputs stop at the matching functional fi', async () => {
    const sources = new Map([
      ['scripts/check-ci.sh', 'if [[ "$lane" == all || "$lane" == functional ]]; then\n  if true; then\n    bash scripts/nested.sh\n  fi\n  echo "fi"\n  bash scripts/daily.sh\nfi\nbash scripts/after.sh'],
      ['scripts/nested.sh', 'echo nested'], ['scripts/daily.sh', 'echo daily'], ['scripts/after.sh', 'echo after'],
      ['tests/core.test.ts', 'export {}'],
    ]);
    expect([...discoverDailyInputs(sources)]).toEqual(['scripts/nested.sh', 'scripts/daily.sh']);
    expect((await analyzeAffectedTests(['scripts/daily.sh'], sources, [])).dailyOnly).toEqual(['scripts/daily.sh']);
    expect(await selectAffectedTests(['scripts/after.sh'], sources, [])).toEqual(['tests/core.test.ts']);
  });

  test('persisted path references give the full-parse result on hit, partial hit, miss and corrupt input', () => {
    const directory = mkdtempSync(join(tmpdir(), 'rh-ci-path-cache-'));
    const sources = [
      ['tests/guide.test.ts', "import { readFileSync } from 'node:fs'; readFileSync('docs/guide.md'); // comment"],
      ['scripts/run.ts', "import { spawnSync } from 'node:child_process'; spawnSync('bash', ['scripts/tool.sh'], { cwd: '/repo' });"],
      ['src/data.ts', "import { join } from 'node:path'; export const data = join(import.meta.dir, '../templates/data.json');"],
    ];
    // A fresh process per row, so only the persisted file can supply an entry.
    const parse = (cache: string, save = false) => {
      const result = spawnSync(process.execPath, ['-e', `
        const { discoverPathReferences, loadPathReferences, savePathReferences, sourceEvidence, sourceKey } = await import(${JSON.stringify(join(ROOT, 'scripts/ci-path-consumers.ts'))});
        const sources = JSON.parse(process.env.SOURCES);
        const loaded = loadPathReferences(process.env.CACHE, 'analyzer-1');
        const references = await discoverPathReferences(sources);
        if (process.env.SAVE) savePathReferences(process.env.CACHE, 'analyzer-1', sources);
        console.log(JSON.stringify({ loaded, entries: sources.map(([file, source]) => [references.get(sourceKey(file, source)), sourceEvidence.get(sourceKey(file, source))]) }));
      `], { encoding: 'utf8', env: { ...process.env, SOURCES: JSON.stringify(sources), CACHE: cache, SAVE: save ? '1' : '' } });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout) as { loaded: number; entries: unknown[] };
    };
    try {
      const full = join(directory, 'full.json');
      const baseline = parse(full, true);
      expect(baseline.loaded).toBe(0);
      expect(baseline.entries.every(entry => Array.isArray((entry as unknown[])[0]))).toBe(true);
      const saved = JSON.parse(readFileSync(full, 'utf8'));
      const keys = Object.keys(saved.entries);
      expect(keys).toHaveLength(sources.length);
      const variant = (name: string, content: string) => { const file = join(directory, name); writeFileSync(file, content); return file; };
      const rows: [string, string, number][] = [
        ['hit', full, sources.length],
        ['partial hit', variant('partial.json', JSON.stringify({ ...saved, entries: { [keys[0]!]: saved.entries[keys[0]!] } })), 1],
        ['miss: no file', join(directory, 'absent.json'), 0],
        ['miss: another analyzer', variant('analyzer.json', JSON.stringify({ ...saved, analyzer: 'analyzer-2' })), 0],
        ['corrupt file', variant('corrupt.json', '{"analyzer":'), 0],
        ['corrupt entry', variant('entry.json', JSON.stringify({ ...saved, entries: { ...saved.entries, [keys[1]!]: { references: [{ path: 1 }], evidence: [] } } })), sources.length - 1],
      ];
      for (const [name, cache, loaded] of rows) {
        const result = parse(cache);
        expect({ name, loaded: result.loaded }).toEqual({ name, loaded });
        expect({ name, entries: result.entries }).toEqual({ name, entries: baseline.entries });
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 60_000);

  test('exact complete diff is required, including draft candidates', () => {
    expect(selectCoverage({ ...input, diffRaw: record })).toEqual({ mode: 'affected', reason: 'complete-diff', paths: ['src/feature.ts'], records: [{ path: 'src/feature.ts', oldMode: '100644', newMode: '100644', oldSha: sha, newSha: sha, status: 'M' }] });
    for (const diffRaw of [null, '', record.slice(0, -1), record + '\0', record.replace(' M\0', ' R100\0'), record.replace(sha, 'bad'), record.replace('src/feature.ts', 'src/../feature.ts')]) {
      expect(selectCoverage({ ...input, diffRaw }).mode).toBe('invalid');
    }
    expect(selectCoverage({ ...input, actualHead: '2'.repeat(40), diffRaw: record }).mode).toBe('invalid');
    expect(selectCoverage({ ...input, testedBase: undefined, diffRaw: record }).reason).toBe('pull-request-base-unverified');
    expect(selectCoverage({ ...input, eventName: 'schedule', diffRaw: null }).mode).toBe('daily');
    expect(selectCoverage({ ...input, eventName: 'push', event: { before: sha }, diffRaw: record }).mode).toBe('report');
    expect(selectCoverage({ ...input, eventName: 'merge_group', event: { merge_group: { base_sha: sha } }, diffRaw: record })).toEqual({ mode: 'invalid', reason: 'unknown-event', paths: [], records: [] });
  });

  test('real dependency and runtime consumers expand transitively; unknown coverage fails instead of full-suite', async () => {
    const sources = new Map([
      ['src/core/feature.ts', 'export const feature = 1'],
      ['src/effects/feature.ts', "import { feature } from '../core/feature'; export const result = feature"],
      ['tests/unit/feature.test.ts', "import { result } from '../../src/effects/feature';"],
      ['src/cli/index.ts', "import { result } from '../effects/feature';"],
      ['tests/cli/consumer.test.ts', "const CLI = join(ROOT, 'src/cli/index.ts'); spawnSync('bun', [CLI]);"],
      ['tests/unrelated.test.ts', "import { other } from '../src/other';"],
    ]);
    expect(await selectAffectedTests(['src/core/feature.ts'], sources, [])).toEqual(['tests/cli/consumer.test.ts', 'tests/unit/feature.test.ts']);
    expect(await selectAffectedTests(['tests/unrelated.test.ts'], sources, [])).toEqual(['tests/unrelated.test.ts']);
    expect(await selectAffectedTests(['docs/researches/observation.md'], sources, [])).toEqual([]);
    expect(await selectAffectedTests(['DEBUG.md', 'examples/agent-architecture.md'], sources, [])).toEqual([]);
    expect(await selectAffectedTests(['tasks/lessons.md'], sources, [])).toEqual([]);
    expect(await selectAffectedTests(['tasks/todos.md'], sources, [])).toEqual([]);
    expect(await selectAffectedTests(['plans/plan.md'], sources, [])).toEqual([]);
    expect(await selectAffectedTests(['unknown/product.conf'], sources, [])).toEqual([]);
    const hub = new Map([...sources, ['tests/docs.test.ts', 'export {}'], ['src/core/feature.ts', "export const targetFiles = ['plans', 'docs/guide.md']; export const feature = 1"]]);
    expect(await selectAffectedTests(['tasks/lessons.md', 'docs/guide.md'], hub, ['tests/docs.test.ts'])).toEqual(['tests/docs.test.ts']);
    expect(await selectAffectedTests(['docs/guide.md', 'src/core/feature.ts'], hub, ['tests/docs.test.ts'])).toEqual(['tests/cli/consumer.test.ts', 'tests/docs.test.ts', 'tests/unit/feature.test.ts']);
    expect(await selectAffectedTests(['src/core/deleted.ts'], new Map([...sources, ['src/core/deleted.ts', 'export const feature=1'], ['src/effects/feature.ts', "// old imported edge kept for this diff\nimport { feature } from '../core/deleted';"]]), [])).toEqual(['tests/cli/consumer.test.ts', 'tests/unit/feature.test.ts']);
  });

  test('unowned experiment paths allow empty affected selection', async () => {
    const sources = new Map<string, string>();
    for (const path of ['experiments/private/unregistered/runner.ts', 'experiments/public/runner.ts', 'unknown/product.conf']) {
      expect(await selectAffectedTests([path], sources, [])).toEqual([]);
    }
  });

  test('canonical changelog uses the docs policy and keeps real consumer coverage', async () => {
    expect(await selectAffectedTests(['docs/CHANGELOG.md'], new Map(), [])).toEqual([]);
    const sources = new Map([
      ['tests/release-notes.test.ts', "readFileSync('docs/CHANGELOG.md');"],
    ]);
    expect(await selectAffectedTests(['docs/CHANGELOG.md'], sources, ['tests/release-notes.test.ts'])).toEqual(['tests/release-notes.test.ts']);
    for (const path of ['CHANGELOG.md', 'RELEASE.md', 'release/CHANGELOG.md', 'unknown/product.conf']) {
      expect(await selectAffectedTests([path], new Map(), [])).toEqual([]);
    }
  });

  test('workflow confines full and matrix jobs to fixed main daily snapshots', () => {
    const { jobs } = workflow;
    expect(workflow.on.schedule).toEqual([{ cron: '17 19 * * *' }]);
    expect(jobs.required.name).toBe("Required / CI${{ github.event.pull_request.draft && ' (draft-fast only)' || '' }}");
    expect(jobs.required.needs).toEqual(['selection', 'static-checks', 'verify']);
    // One job holds the static checks. A failed check does not hide the later checks.
    const statics = jobs['static-checks'];
    expect(statics.needs).toBe('selection');
    expect(statics.if).toBe("github.event_name != 'push'");
    expect(statics['continue-on-error']).toBeUndefined();
    const checks = statics.steps.slice(statics.steps.findIndex((step: any) => step.id === 'install') + 1);
    const afterInstall = "!cancelled() && steps.install.outcome == 'success'";
    const publishedCheck = checks.find((step: any) => step.id === 'archctx-release');
    const publishedArtifact = checks.find((step: any) => step.with?.name === 'archctx-published-clean-room-${{ github.run_attempt }}');
    const publishedCommand = [
      "before=\"$(git show \"$BASE_SHA:package.json\" | bun -e 'const m=JSON.parse(await Bun.stdin.text()); console.log(JSON.stringify([m.dependencies?.archctx,m.dependencies?.[\"archctx-contracts\"]]));')\"",
      "current=\"$(bun -e 'const m=await Bun.file(\"package.json\").json(); console.log(JSON.stringify([m.dependencies?.archctx,m.dependencies?.[\"archctx-contracts\"]]));')\"",
      "if [[ \"$before\" != \"$current\" ]]; then",
      "  bun run check:archctx-integration --out \"${RUNNER_TEMP}/archctx-published-clean-room.json\"",
      "  echo \"verified=true\" >> \"$GITHUB_OUTPUT\"",
      "fi",
      "",
    ].join('\n');
    expect(publishedCheck.env).toEqual({ BASE_SHA: '${{ github.event.pull_request.base.sha }}' });
    expect(publishedArtifact.uses).toBe('actions/upload-artifact@v4');
    expect(publishedArtifact.with).toEqual({ name: 'archctx-published-clean-room-${{ github.run_attempt }}', path: '${{ runner.temp }}/archctx-published-clean-room.json', 'if-no-files-found': 'error' });
    expect(checks.map((step: any) => [step.name, step.if, step.run])).toEqual([
      ['Typecheck', "needs.selection.outputs.mode != 'documentation'", 'bun run check:type'],
      ['State boundaries', `\${{ ${afterInstall} && needs.selection.outputs.mode != 'documentation' }}`, 'bun run check:state-boundaries'],
      ['Release versions', `\${{ ${afterInstall} && needs.selection.outputs.mode != 'documentation' }}`, 'bun scripts/check-skill-version.ts --project .'],
      ['PR architecture constraint and evidence', `\${{ ${afterInstall} && needs.selection.outputs.mode == 'affected' && github.event.pull_request.draft != true }}`, 'bash scripts/check-ci.sh architecture-advisory --base "$BASE_SHA"'],
      ['Published ArchContext integration evidence', `\${{ ${afterInstall} && github.event_name == 'pull_request' && github.event.pull_request.draft != true }}`, publishedCommand],
      [undefined, "steps.archctx-release.outputs.verified == 'true'", undefined],
      // ADR and feature-tree contracts run on each PR, including documentation-only PRs.
      ['ADR and feature tree', `\${{ ${afterInstall} && github.event_name == 'pull_request' }}`, 'bash scripts/check-ci.sh contracts --base "$BASE_SHA"'],
    ]);
    // The two shell lanes consume the same successful install, not a second or third one.
    const installation = statics.steps.find((step: any) => step.id === 'install');
    expect(installation.run).toBe('bun install --frozen-lockfile');
    const reused = checks.filter((step: any) => step.env?.CI_SKIP_INSTALL === '1');
    expect(reused.map((step: any) => step.name)).toEqual(['PR architecture constraint and evidence', 'ADR and feature tree']);
    for (const step of reused) {
      expect(step.if).toContain(afterInstall);
      expect(statics.steps.indexOf(installation)).toBeLessThan(statics.steps.indexOf(step));
    }
    // Other jobs own their installs; daily governance must retain its actual static checks.
    for (const job of Object.values(jobs) as any[]) {
      expect(job.env?.CI_SKIP_INSTALL).toBeUndefined();
      expect(job.env?.CI_SKIP_STATIC_DUPLICATES).toBeUndefined();
      for (const step of job.steps ?? []) {
        if (!reused.includes(step)) expect(step.env?.CI_SKIP_INSTALL).toBeUndefined();
        expect(step.env?.CI_SKIP_STATIC_DUPLICATES).toBeUndefined();
      }
    }
    for (const step of checks) expect(step['continue-on-error']).toBeUndefined();
    // A ready code PR runs 7 jobs, each on Linux: every other job is daily.
    const prJobs = Object.entries(jobs).filter(([, job]: [string, any]) => job.if !== "needs.selection.outputs.mode == 'daily'");
    expect(prJobs.map(([id]) => id)).toEqual(['selection', 'static-checks', 'verify', 'required']);
    for (const [id, job] of prJobs as [string, any][]) expect([id, job['runs-on']]).toEqual([id, 'ubuntu-latest']);
    expect(workflow.on.merge_group).toBeUndefined();
    // A reopen re-runs the unchanged head; ready_for_review promotes a draft PR to full CI.
    expect(workflow.on.pull_request.types).toEqual(['opened', 'synchronize', 'reopened', 'ready_for_review']);
    expect(jobs.selection.if).toBeUndefined();
    expect(jobs.required.if).toBe("always() && github.event_name == 'pull_request'");
    const pushJobs = Object.entries(jobs).filter(([, job]: [string, any]) => !job.needs && job.if !== "github.event_name != 'push'").map(([id]) => id);
    expect(pushJobs).toEqual(['selection']);
    expect(jobs.selection.steps.some((step: any) => step.run === 'bun run check:state-boundaries')).toBe(false);
    const select = jobs.selection.steps.find((step: any) => step.id === 'select');
    const referenceCache = jobs.selection.steps.find((step: any) => step.uses === 'actions/cache@v4' && step.with.path === select.env.CI_PATH_REFERENCE_CACHE);
    expect(referenceCache.with).toEqual({ path: '${{ runner.temp }}/ci-path-references.json', key: 'ci-path-references-${{ github.sha }}', 'restore-keys': 'ci-path-references-' });
    expect(jobs.selection.steps.indexOf(referenceCache)).toBeLessThan(jobs.selection.steps.indexOf(select));
    expect(jobs.verify.if).toBe("needs.selection.outputs.mode == 'affected' && github.event.pull_request.draft != true");
    const affected = jobs.verify.steps.find((step: any) => step.run === 'bash scripts/check-ci.sh affected');
    const total = Number(/^\$\{\{ matrix\.shard \}\}\/(\d+)$/.exec(affected.env.CI_SHARD)![1]);
    expect(jobs.verify.name).toBe(`Affected tests (shard \${{ matrix.shard }}/${total})`);
    expect(jobs.verify.strategy).toEqual({ 'fail-fast': false, matrix: { shard: Array.from({ length: total }, (_, index) => index) } });
    expect(total).toBe(4);
    expect(affected.env.BUN_TEST_JOBS).toBe('4');
    // The selection job writes one plan array per verify shard from the durations that only the daily run on main saves.
    expect(select.env.CI_SHARD_TOTAL).toBe(total);
    const winSteps = jobs['projection-provider-windows'].steps;
    const winCache = winSteps.find((step: any) => step.uses === 'actions/cache@v4');
    expect(winCache.with).toEqual({
      path: '~/.bun/install/cache',
      key: "bun-install-${{ runner.os }}-${{ hashFiles('bun.lock') }}",
      'restore-keys': 'bun-install-${{ runner.os }}-',
    });
    expect(winSteps.indexOf(winCache)).toBeLessThan(winSteps.findIndex((step: any) => step.run === 'bun install --frozen-lockfile'));
    const durationRestore = jobs.selection.steps.find((step: any) => step.uses === 'actions/cache/restore@v4');
    expect(durationRestore.with).toEqual({ path: select.env.TEST_DURATIONS_FILE, key: 'test-durations-${{ github.run_id }}', 'restore-keys': 'test-durations-' });
    expect(jobs.selection.steps.indexOf(durationRestore)).toBeLessThan(jobs.selection.steps.indexOf(select));
    const durationSaves = Object.values(jobs).flatMap((job: any) => job.steps ?? []).filter((step: any) => /^actions\/cache(\/save)?@/.test(step.uses ?? '') && String(step.with?.key).startsWith('test-durations-'));
    expect(durationSaves).toEqual([jobs.test.steps.find((step: any) => step.uses === 'actions/cache/save@v4')]);
    expect(durationSaves[0].if).toBe("${{ !cancelled() && github.ref == 'refs/heads/main' && steps.durations.outcome == 'success' }}");
    expect(durationSaves[0].with).toEqual({ path: '${{ runner.temp }}/test-durations.json', key: 'test-durations-${{ github.run_id }}-${{ github.run_attempt }}' });
    expect(jobs.test.steps.find((step: any) => step.id === 'durations').if).toBe("${{ !cancelled() && github.ref == 'refs/heads/main' }}");
    const upload = jobs.selection.steps.find((step: any) => step.uses === 'actions/upload-artifact@v4');
    expect(upload.with.path).toBe('.ci-affected-tests.json');
    expect(upload.with['include-hidden-files']).toBe(true);
    expect(upload.with['if-no-files-found']).toBe('error');
    for (const id of ['governance', 'test', 'native-path-matrix']) {
      expect(jobs[id].if).toBe("needs.selection.outputs.mode == 'daily'");
      expect(jobs[id].steps.find((step: any) => step.uses === 'actions/checkout@v4').with.ref).toBe('${{ needs.selection.outputs.sha }}');
      expect(jobs[id]['continue-on-error']).toBeUndefined();
      expect(jobs[id]['timeout-minutes']).toBeGreaterThan(0);
    }
    const reporter = Bun.YAML.parse(readFileSync(join(ROOT, '.github/workflows/ci-report.yml'), 'utf8')) as any;
    expect(reporter.on.workflow_run.types).toEqual(['completed']);
    expect(reporter.jobs.report.if).toContain("head_branch == 'main'");
    expect(reporter.jobs.report.steps.find((step: any) => step.uses === 'actions/checkout@v4').with.ref).toBe('main');
  });

  test('daily native path matrix owns the Windows protected helper contract and Git-layout smoke', () => {
    for (const retired of ['pm-acceptance.yml', 'windows-protected-helper.yml']) {
      expect(existsSync(join(ROOT, '.github/workflows', retired))).toBe(false);
    }
    for (const lane of ['governance', 'test', 'native-path-matrix']) {
      expect(workflow.jobs[lane].if).toBe("needs.selection.outputs.mode == 'daily'");
    }
    const job = workflow.jobs['native-path-matrix'];
    expect(job['continue-on-error']).toBeUndefined();
    const testFiles = (command: string): string[] => command.match(/tests\/[\w/.-]+\.test\.ts/g) ?? [];
    const matrix = job.steps.find((step: any) => step.name === 'Run the native path tests');
    expect(testFiles(matrix.run)).toContain('tests/unit/windows-protected-helper-platform-contract.test.ts');
    const forced = job.steps.filter((step: any) => step.name === 'Run smoke with each installed internal Git first on PATH');
    expect(forced).toHaveLength(1);
    expect(forced[0].if).toBe("matrix.os == 'windows-latest'");
    expect(forced[0].shell).toBe('bash');
    expect(forced[0].env.REPO_HARNESS_WINDOWS_PROTECTED_HELPER_SMOKE).toBe('1');
    expect(forced[0].run).toContain('for layout in mingw64 ucrt64');
    expect(forced[0].run).toContain('[[ ! -f "$internal/git.exe" ]]');
    expect(forced[0].run).toContain('export PATH="$internal:$PATH"');
    expect(forced[0].run).toContain('test "$tested" -gt 0');
    expect(testFiles(forced[0].run)).toEqual(['tests/cli/windows-protected-helper-runtime-smoke.test.ts']);
    for (const step of job.steps) {
      expect(step['continue-on-error']).toBeUndefined();
      if (step.shell !== 'bash') continue;
      const syntax = spawnSync('/bin/bash', ['-n'], { input: step.run, encoding: 'utf8' });
      expect(syntax.status, syntax.stderr).toBe(0);
    }
  });

  test('windows-path-tests job runs the #3942 Windows suites on windows-latest without changing Linux or macOS selections', () => {
    const { jobs } = workflow;
    const job = jobs['windows-path-tests'];
    expect(job).toBeDefined();
    expect(job.name).toBe('Windows path tests (windows-latest)');
    expect(job.needs).toBe('selection');
    expect(job['runs-on']).toBe('windows-latest');
    expect(job['continue-on-error']).toBeUndefined();
    expect(job['timeout-minutes']).toBeGreaterThan(0);
    expect(job.if).toBe("needs.selection.outputs.mode == 'daily'");
    expect(jobs.required.needs).not.toContain('windows-path-tests');
    const cache = job.steps.find((step: any) => step.uses === 'actions/cache@v4');
    expect(cache.with).toEqual({
      path: '~/.bun/install/cache',
      key: "bun-install-${{ runner.os }}-${{ hashFiles('bun.lock') }}",
      'restore-keys': 'bun-install-${{ runner.os }}-',
    });
    expect(job.steps.indexOf(cache)).toBeLessThan(job.steps.findIndex((step: any) => step.run === 'bun install --frozen-lockfile'));
    const runStep = job.steps.find((step: any) => step.name === 'Run the Windows path tests');
    expect(runStep.shell).toBe('bash');
    expect(runStep.env.BUN_TEST_MAX_CONCURRENCY).toBe('1');
    const syntax = spawnSync('/bin/bash', ['-n'], { input: runStep.run, encoding: 'utf8' });
    expect(syntax.status, syntax.stderr).toBe(0);
    const listed = runStep.run.match(/tests\/[\w/.-]+\.test\.tsx?/g) ?? [];
    expect(listed.length).toBeGreaterThan(0);
    for (const file of listed) {
      expect(existsSync(join(ROOT, file)), file).toBe(true);
    }
    expect(listed).toEqual(expect.arrayContaining([
      'tests/effects/herdr-core-transport.test.ts',
      'tests/effects/native-task-session.test.ts',
      'tests/effects/notify-relay.test.ts',
      'tests/effects/operator-board-observer.test.ts',
      'tests/effects/operator-runtime-status.test.ts',
      'tests/effects/operator-worktrees.test.ts',
      'tests/install-scripts.test.ts',
      'tests/maintenance-triage.test.ts',
      'tests/cli/doctor.test.ts',
      'tests/cli/quota.test.ts',
      'tests/cli/setup-check.test.ts',
    ]));
    // Negative: Linux and macOS job selections stay unchanged.
    expect(jobs['home-isolation'].steps.find((step: any) => step.name === 'Run the isolation tests').run.match(/tests\/[\w/.-]+\.test\.tsx?/g)).toEqual([
      'tests/preload-home-isolation.test.ts',
      'tests/unit/trusted-gh-executable.test.ts',
    ]);
    expect(jobs['native-path-matrix'].strategy.matrix.os).toEqual(['macos-15-intel', 'windows-latest']);
  });

  test('real aggregate shell reports distinct Draft fast and unchanged Ready results', () => {
    const command = workflow.jobs.required.steps[0].run;
    const run = (selection: string, verification: string, mode: string, statics = 'success', draft = 'false') =>
      spawnSync('/bin/bash', ['-e', '-o', 'pipefail', '-c', command], { encoding: 'utf8', env: { ...process.env,
        PR_DRAFT: draft, SELECTION_RESULT: selection, STATIC_RESULT: statics, COVERAGE_MODE: mode, VERIFY_RESULT: verification,
      } }).status;
    // A Draft result belongs to the distinct draft-fast check. The exact Required / CI
    // context is only evaluated when the PR is Ready.
    for (const draft of ['true', 'false']) {
      for (const selection of ['success', 'failure', 'cancelled', 'skipped', '']) {
        for (const verification of ['success', 'failure', 'cancelled', 'skipped', '']) {
          for (const mode of ['affected', 'documentation', 'daily', 'invalid', '']) {
            const pass = selection === 'success' && (draft === 'true'
              ? verification === 'skipped' && (mode === 'affected' || mode === 'documentation')
              : (verification === 'success' && mode === 'affected') || (verification === 'skipped' && mode === 'documentation'));
            expect(run(selection, verification, mode, 'success', draft) === 0).toBe(pass);
          }
        }
      }
    }
    // The static job must succeed in each mode; Actual contract validation remains required.
    for (const statics of ['success', 'failure', 'cancelled', 'skipped', '']) {
      expect(run('success', 'success', 'affected', statics) === 0).toBe(statics === 'success');
      expect(run('success', 'skipped', 'documentation', statics) === 0).toBe(statics === 'success');
      expect(run('success', 'skipped', 'affected', statics, 'true') === 0).toBe(statics === 'success');
      expect(run('success', 'skipped', 'documentation', statics, 'true') === 0).toBe(statics === 'success');
    }
  });

  test('the actual workflow graph keeps the literal Required / CI prefix and existing needs', async () => {
    const { parseWorkflowGraph, placeFailedJobs } = await import('../src/core/evidence/workflow-needs');
    const graph = parseWorkflowGraph(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8'));
    expect(graph).not.toBeNull();
    expect(graph!.jobs.find(job => job.id === 'required')).toEqual({ id: 'required', prefix: 'Required / CI', exact: null });
    expect(graph!.needs.get('required')).toEqual(['selection', 'static-checks', 'verify']);
    for (const context of ['Required / CI', 'Required / CI (draft-fast only)']) {
      const placement = placeFailedJobs(graph!, context, ['Select test coverage', 'Static checks', 'Affected tests (shard 0/4)']);
      expect(placement!.direct).toBe(false);
      expect([...placement!.failed]).toEqual([
        ['Select test coverage', 'needed'], ['Static checks', 'needed'], ['Affected tests (shard 0/4)', 'needed'],
      ]);
    }
  });

  test('draft PRs run fast checks and skip heavy workflows (#3825)', () => {
    const { jobs } = workflow;
    expect(workflow['run-name']).toContain('CI (draft-fast)');
    expect(workflow['run-name']).toContain('CI (full)');
    // A delayed draft synchronize event cannot supersede Ready's full check.
    // Non-PR runs still keep their original run-id group and do not cancel.
    expect(workflow.concurrency).toEqual({
      group: "${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}${{ github.event_name == 'pull_request' && (github.event.pull_request.draft && '-draft-fast' || '-full') || '' }}",
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
    });
    // Draft PRs keep only fast jobs and skip heavy affected jobs.
    expect(jobs.selection.if).toBeUndefined();
    expect(jobs['static-checks'].if).not.toContain('draft');
    for (const id of ['projection-provider-windows', 'test-projection']) expect(jobs[id].if).toBe("needs.selection.outputs.mode == 'daily'");
  });

  test('the Desktop packages run on a daily schedule and a PR that changes desktop/ runs only the Linux checks', () => {
    const desktop = Bun.YAML.parse(readFileSync(join(ROOT, '.github/workflows/desktop.yml'), 'utf8')) as any;
    expect(Object.keys(desktop.on)).toEqual(['pull_request', 'schedule', 'workflow_dispatch']);
    expect(desktop.on.schedule).toHaveLength(1);
    const reporter = Bun.YAML.parse(readFileSync(join(ROOT, '.github/workflows/ci-report.yml'), 'utf8')) as any;
    expect(reporter.on.workflow_run.workflows).toEqual([workflow.name, desktop.name]);
    expect(desktop.on.pull_request.paths).toEqual(['desktop/**', '.github/workflows/desktop.yml']);
    expect(desktop.concurrency.group).toBe('desktop-${{ github.event.pull_request.number || github.run_id }}');
    const notPr = "github.event_name != 'pull_request'";
    expect(desktop.jobs.macos.if).toBe(notPr);
    expect(desktop.jobs.windows.if).toBe(notPr);
    expect(desktop.jobs.linux.if).toBeUndefined();
    const { steps } = desktop.jobs.linux;
    for (const script of ['check:ui', 'typecheck', 'test']) expect(steps.find((step: any) => step.run === `bun run ${script}`).if).toBeUndefined();
    const build = steps.findIndex((step: any) => step.run === 'bun run build');
    expect(steps.slice(build).map((step: any) => step.if)).toEqual([notPr, notPr, notPr]);
  });

  test('the local import closure follows real imports and stops on a missing source', () => {
    const sources = new Map([
      ['tests/home.test.ts', "import '../src/home'; import './preload';"], ['src/home.ts', "import './nested';"],
      ['src/nested.ts', 'export {};'], ['src/unrelated.ts', 'export {};'], ['tests/preload.ts', 'export {};'],
    ]);
    expect([...localImportClosure(['tests/home.test.ts'], sources)].sort()).toEqual(['src/home.ts', 'src/nested.ts', 'tests/home.test.ts', 'tests/preload.ts']);
    expect(() => localImportClosure(['tests/missing.ts'], sources)).toThrow('requires source');
    expect(() => localImportClosure(['tests/broken.ts'], new Map([['tests/broken.ts', "import './missing';"]]))).toThrow('Unresolved');
  });

  test('the HOME isolation matrix runs daily on three systems', () => {
    const home = workflow.jobs['home-isolation'];
    expect(home.if).toBe("needs.selection.outputs.mode == 'daily'");
    expect(home['runs-on']).toBe('${{ matrix.os }}');
    expect(home.strategy.matrix.os).toEqual(['ubuntu-latest', 'macos-15-intel', 'windows-latest']);
    expect(home.steps.some((step: any) => step.name === 'Run the isolation tests')).toBe(true);
    expect(Object.keys(workflow.jobs.selection.outputs)).toEqual(['mode', 'sha']);
  });

  test('selector uses actual complete Git PR diff and outputs selected files', () => {
    const repo = mkdtempSync(join(tmpdir(), 'rh-ci-selection-'));
    const git = (...args: string[]) => { const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' }); if (result.status !== 0) throw Error(result.stderr); return result.stdout.trim(); };
    const write = (path: string, content: string) => { mkdirSync(resolve(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), content); };
    try {
      writeSelectionFixture(write);
      git('init', '-q'); git('config', 'user.name', 'CI fixture'); git('config', 'user.email', 'ci@example.invalid'); git('config', 'commit.gpgsign', 'false');
      write('src/feature.ts', 'export const feature=1;');
      write('tests/feature.test.ts', "import { feature } from '../src/feature';");
      git('add', '.'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
      write('src/feature.ts', 'export const feature=2;'); git('add', '.'); git('commit', '-qm', 'candidate'); const prHead = git('rev-parse', 'HEAD');
      const head = git('commit-tree', git('rev-parse', `${prHead}^{tree}`), '-p', base, '-p', prHead, '-m', 'GitHub merge candidate');
      git('checkout', '-q', '--detach', head);
      const event = join(repo, '.git/event.json'); const output = join(repo, '.git/output');
      writeFileSync(event, JSON.stringify({ number: 42, pull_request: { number: 42, draft: true, base: { sha: base }, head: { sha: prHead } } })); writeFileSync(output, '');
      const result = spawnSync(process.execPath, [join(ROOT, 'scripts/select-ci-coverage.ts')], { cwd: repo, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/42/merge', GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output, GITHUB_SHA: head } });
      expect(result.status).toBe(0);
      expect(JSON.parse(readFileSync(join(repo, '.ci-affected-tests.json'), 'utf8'))).toEqual([['tests/feature.test.ts']]);
      expect(readFileSync(output, 'utf8')).toBe(`mode=affected\nsha=${head}\nbase=${base}\n`);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  test('stale event base cannot add merged changes or hide a reversal on the tested first parent', () => {
    const repo = mkdtempSync(join(tmpdir(), 'rh-ci-tested-pr-base-'));
    const git = (...args: string[]) => { const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' }); if (result.status !== 0) throw Error(result.stderr); return result.stdout.trim(); };
    const write = (path: string, content: string) => { mkdirSync(resolve(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), content); };
    try {
      writeSelectionFixture(write);
      git('init', '-q'); git('config', 'user.name', 'CI fixture'); git('config', 'user.email', 'ci@example.invalid'); git('config', 'commit.gpgsign', 'false');
      for (const name of ['feature', 'reader', 'unrelated']) {
        write(`src/${name}.ts`, 'export const value=1;');
        write(`tests/${name}.test.ts`, `import { value } from '../src/${name}';`);
      }
      git('add', '.'); git('commit', '-qm', 'event base'); const stale = git('rev-parse', 'HEAD');
      // Main introduces work after the event. The PR reverses a main change
      // and deletes the file that only the actual base reader imported.
      write('src/unrelated.ts', 'export const value=2;');
      write('src/reader.ts', "import { value } from './temporary'; export { value };");
      write('src/temporary.ts', 'export const value=3;');
      git('add', '.'); git('commit', '-qm', 'current main'); const first = git('rev-parse', 'HEAD');
      write('src/feature.ts', 'export const value=2;');
      write('src/reader.ts', 'export const value=1;'); rmSync(join(repo, 'src/temporary.ts'));
      git('add', '.'); git('commit', '-qm', 'PR head'); const second = git('rev-parse', 'HEAD');
      const tree = git('rev-parse', `${second}^{tree}`);
      const candidate = git('commit-tree', tree, '-p', first, '-p', second, '-m', 'GitHub merge candidate');
      const wrongOrder = git('commit-tree', tree, '-p', second, '-p', first, '-m', 'wrong parent order');
      const unrelated = git('commit-tree', tree, '-m', 'rewritten base lineage');
      const extra = git('commit-tree', tree, '-p', first, '-p', second, '-p', unrelated, '-m', 'extra merge parent');
      expect(git('diff', '--name-only', stale, candidate).split('\n')).toEqual(['src/feature.ts', 'src/unrelated.ts']);
      expect(git('diff', '--name-only', first, candidate).split('\n')).toEqual(['src/feature.ts', 'src/reader.ts', 'src/temporary.ts']);
      const event = join(repo, '.git/event.json'), output = join(repo, '.git/output'), plan = join(repo, '.ci-affected-tests.json');
      const payload = (base: string, head: string, number: number | string = 42) => ({ number, pull_request: { number, base: { sha: base }, head: { sha: head } } });
      const run = (checkout: string, body: unknown, ref = 'refs/pull/42/merge', sha = checkout) => {
        git('checkout', '-q', '--detach', checkout);
        rmSync(plan, { force: true });
        writeFileSync(event, JSON.stringify(body)); writeFileSync(output, '');
        return spawnSync(process.execPath, [join(ROOT, 'scripts/select-ci-coverage.ts')], { cwd: repo, encoding: 'utf8',
          env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: ref, GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output, GITHUB_SHA: sha, CI_SHARD_TOTAL: '1' } });
      };
      const result = run(candidate, payload(stale, second));
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(`base=${first}\nevent_base=${stale}`);
      expect(readFileSync(output, 'utf8')).toBe(`mode=affected\nsha=${candidate}\nbase=${first}\n`);
      // Reading the old source from the stale event base would miss the
      // removed main-only file's previous import and fail unknown coverage.
      expect(JSON.parse(readFileSync(plan, 'utf8'))).toEqual([['tests/feature.test.ts', 'tests/reader.test.ts']]);
      const same = run(candidate, payload(first, second));
      expect(same.status, same.stderr).toBe(0);
      expect(JSON.parse(readFileSync(plan, 'utf8'))).toEqual([['tests/feature.test.ts', 'tests/reader.test.ts']]);

      const invalid: [string, string, unknown, string, string?, string?][] = [
        ['wrong ref', candidate, payload(stale, second), 'refs/pull/43/merge', undefined, 'pull-request-identity-unverified'],
        ['missing ref', candidate, payload(stale, second), '', undefined, 'pull-request-identity-unverified'],
        ['head ref instead of merge ref', candidate, payload(stale, second), 'refs/pull/42/head', undefined, 'pull-request-identity-unverified'],
        ['noncanonical number', candidate, payload(stale, second, '42'), 'refs/pull/42/merge', undefined, 'pull-request-identity-unverified'],
        ['mismatched number', candidate, { ...payload(stale, second), number: 43 }, 'refs/pull/43/merge', undefined, 'pull-request-identity-unverified'],
        ['missing head', candidate, { number: 42, pull_request: { base: { sha: stale } } }, 'refs/pull/42/merge', undefined, 'pull-request-identity-unverified'],
        ['bad base', candidate, payload('bad', second), 'refs/pull/42/merge', undefined, 'pull-request-identity-unverified'],
        ['checkout mismatch', candidate, payload(stale, second), 'refs/pull/42/merge', second, 'checkout-mismatch'],
        ['single parent', second, payload(stale, second), 'refs/pull/42/merge', undefined, 'pull-request-merge-parents-unverified'],
        ['wrong order', wrongOrder, payload(stale, second), 'refs/pull/42/merge', undefined, 'pull-request-merge-parents-unverified'],
        ['wrong event head', candidate, payload(stale, first), 'refs/pull/42/merge', undefined, 'pull-request-merge-parents-unverified'],
        ['extra parent', extra, payload(stale, second), 'refs/pull/42/merge', undefined, 'pull-request-merge-parents-unverified'],
        ['rewritten base', candidate, payload(unrelated, second), 'refs/pull/42/merge', undefined, 'pull-request-base-ancestry-unverified'],
        ['unknown base', candidate, payload('f'.repeat(40), second), 'refs/pull/42/merge', undefined, 'pull-request-base-ancestry-unverified'],
      ];
      for (const [name, checkout, body, ref, sha, error] of invalid) {
        const rejected = run(checkout, body, ref, sha);
        expect({ name, failed: rejected.status !== 0, classified: rejected.stderr.includes(error!) }).toEqual({ name, failed: true, classified: true });
        expect(readFileSync(output, 'utf8'), name).toBe('');
        expect(existsSync(plan), name).toBe(false);
      }
      // Unknown non-code changed file allows empty affected selection cleanly.
      git('checkout', '-q', '--detach', second);
      write('unknown/product.conf', 'unknown'); git('add', '.'); git('commit', '-qm', 'unowned change'); const unowned = git('rev-parse', 'HEAD');
      const unownedMerge = git('commit-tree', git('rev-parse', `${unowned}^{tree}`), '-p', first, '-p', unowned, '-m', 'unknown candidate');
      const allowed = run(unownedMerge, payload(stale, unowned));
      expect(allowed.status, allowed.stderr).toBe(0);
      expect(readFileSync(output, 'utf8')).toBe(`mode=affected\nsha=${unownedMerge}\nbase=${first}\n`);
      expect(JSON.parse(readFileSync(plan, 'utf8'))).toEqual([['tests/feature.test.ts', 'tests/reader.test.ts']]);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  }, 120_000);
});
