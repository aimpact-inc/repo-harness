import { describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join, relative, resolve } from 'path';
import {
  ABLATION_PROFILES,
  BENCHMARK_MAX_CONCURRENCY,
  BENCHMARK_PROFILES,
  BENCHMARK_WALL_TIME_BUDGET_MS,
  CODEX_DEFAULT_PROJECT_DOC_MAX_BYTES,
  STANDARD_BENCHMARK_PROFILES,
  type HarnessBenchmarkReport,
  addLinkedArmWorkspace,
  assertAblationOutputsDoNotOverwriteRule,
  assertAblationRuleAbsentFromControl,
  assertBenchmarkRuntimeArtifactUnchanged,
  assertBenchmarkSubjectUnchanged,
  benchmarkSubject,
  benchmarkChangedFiles,
  benchmarkRunLayout,
  captureBenchmarkSourceAuthority,
  classifyGraderAcceptance,
  claudeBenchmarkCommand,
  cloneImmutableWorkspaceBase,
  cleanupArmHostRoot,
  codexBenchmarkCommand,
  collectCodexWorkspaceDocPaths,
  collectControlInstructionDocs,
  collectScenarioPromptControlDocs,
  computeCodexAblationProjectDocMaxBytes,
  createRunOverlay,
  defaultReportPathForOptions,
  extractClaudeMarkdownImports,
  hashTree,
  injectAblationRuleIntoWorkspace,
  installBenchmarkRuntimeArtifact,
  isolatedHarnessEnvironment,
  isAuthoritativeCompletedRecord,
  isCompleteBenchmarkMatrix,
  loadAblationRule,
  loadHarnessScenarioManifest,
  mapWithConcurrency,
  measureCodexProjectDocBytes,
  noHarnessIsolation,
  parsePorcelainPaths,
  prepareBenchmarkRuntimeArtifact,
  prepareBenchmarkProfiles,
  rebaseAbsoluteSymlinks,
  readHookMetrics,
  regradeHarnessBenchmarkReport,
  renderAblationRuleBlock,
  reportByteBindingPath,
  resolveAblationWriteTargets,
  runBoundedProviderProcess,
  runHarnessProfileBenchmark,
  selectCodexDocInDirectory,
  stripAblationRuleWrappers,
  validateHarnessBenchmarkReport,
  validateHarnessBenchmarkReportByteBinding,
} from '../scripts/run-harness-profile-benchmark';

const ROOT = join(import.meta.dir, '..');

// These two cases run `npm pack` over the whole repository and install the
// resulting tarball into an isolated HOME, so they run only in the lanes
// that export the gate: the daily functional lane and the release lane
// (`scripts/check-ci.sh`). PR lanes skip them. The lane script owns this gate
// variable; generic review domain fixtures need no live provider.
const expensiveLaneOnly = test.skipIf(!process.env.REPO_HARNESS_TEST_EXPENSIVE);
if (!process.env.REPO_HARNESS_TEST_EXPENSIVE) {
  console.log('[gate] REPO_HARNESS_TEST_EXPENSIVE unset: skipping the real pack/install cases (these cases run in the daily and release lanes, not a failure).');
}

describe('No Harness / Lite / Strict benchmark authority', () => {
  test('fixes producer cost at two concurrent arms and a 50 minute absolute budget', () => {
    expect(BENCHMARK_MAX_CONCURRENCY).toBe(2);
    expect(BENCHMARK_WALL_TIME_BUDGET_MS).toBe(50 * 60 * 1000);
  });

  test('bounded arm pool preserves matrix order and never exceeds the fixed concurrency', async () => {
    let active = 0;
    let peak = 0;
    const result = await mapWithConcurrency([0, 1, 2, 3, 4], BENCHMARK_MAX_CONCURRENCY, async (value) => {
      active += 1;
      peak = Math.max(peak, active);
      await Bun.sleep((5 - value) * 5);
      active -= 1;
      return value * 2;
    });
    expect(result).toEqual([0, 2, 4, 6, 8]);
    expect(peak).toBe(BENCHMARK_MAX_CONCURRENCY);
  });

  test('bounded arm pool stops scheduling new work after the first failure', async () => {
    const started: number[] = [];
    const execution = mapWithConcurrency([0, 1, 2, 3], BENCHMARK_MAX_CONCURRENCY, async (value) => {
      started.push(value);
      if (value === 1) throw new Error('arm failed');
      await Bun.sleep(20);
      return value;
    });
    await expect(execution).rejects.toThrow('arm failed');
    expect(started).toEqual([0, 1]);
  });

  test('provider deadline terminates a detached process group instead of orphaning its child', async () => {
    const started = Date.now();
    const result = await runBoundedProviderProcess(
      ['bash', '-lc', 'sleep 30 & child=$!; echo "$child"; wait "$child"'],
      ROOT,
      process.env,
      Date.now() + 100,
    );
    expect(result.timedOut).toBe(true);
    expect(result.signalCode).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
    const childPid = Number(result.stdout.trim());
    expect(Number.isInteger(childPid)).toBe(true);
    const childState = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(childPid)], {
      stdout: 'pipe', stderr: 'pipe',
    });
    const state = childState.exitCode === 0 ? childState.stdout.toString().trim() : '';
    // Linux can retain a killed descendant as a non-runnable zombie until PID
    // 1 reaps it. A zombie is terminated even though kill(pid, 0) still sees
    // the process-table entry; any runnable/sleeping descendant is a failure.
    expect(state === '' || state.startsWith('Z')).toBe(true);
  }, 30_000);

  test('final-content detection includes provider commits made after the arm baseline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-committed-final-content-'));
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', '-c', 'maintenance.auto=false', ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString().trim();
    };
    try {
      git('init', '-q');
      git('config', 'user.name', 'Benchmark Test');
      git('config', 'user.email', 'benchmark@example.com');
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'src/status.ts'), 'export const status = "old";\n');
      git('add', '.');
      git('commit', '-qm', 'seed');
      const baseline = git('rev-parse', 'HEAD');
      writeFileSync(join(dir, 'src/status.ts'), 'export const status = "new";\n');
      git('add', '.');
      git('commit', '-qm', 'provider implementation');
      expect(git('status', '--porcelain')).toBe('');
      expect(benchmarkChangedFiles(dir, baseline)).toEqual(['src/status.ts']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  test('workspace overlays share no mutable Git objects and push only to an arm-owned origin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-workspace-overlay-'));
    const source = join(dir, 'source');
    const target = join(dir, 'target');
    const git = (cwd: string, ...args: string[]) => Bun.spawnSync(['git', '-c', 'maintenance.auto=false', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    try {
      mkdirSync(source);
      expect(git(source, 'init', '-q', '--initial-branch=source-seed').exitCode).toBe(0);
      expect(git(source, 'config', 'user.name', 'Benchmark Test').exitCode).toBe(0);
      expect(git(source, 'config', 'user.email', 'benchmark@example.com').exitCode).toBe(0);
      writeFileSync(join(source, 'seed.txt'), 'seed\n');
      expect(git(source, 'add', '.').exitCode).toBe(0);
      expect(git(source, 'commit', '-qm', 'seed').exitCode).toBe(0);
      const sourceHead = git(source, 'rev-parse', 'HEAD').stdout.toString().trim();
      cloneImmutableWorkspaceBase(source, target);
      const armOrigin = join(dir, 'origin.git');
      expect(git(target, 'remote', 'get-url', 'origin').stdout.toString().trim()).toBe(armOrigin);
      expect(git(target, 'branch', '--show-current').stdout.toString().trim()).toBe('main');
      const object = git(source, 'rev-parse', 'HEAD:seed.txt').stdout.toString().trim();
      expect(statSync(join(source, '.git/objects', object.slice(0, 2), object.slice(2))).ino)
        .not.toBe(statSync(join(target, '.git/objects', object.slice(0, 2), object.slice(2))).ino);
      writeFileSync(join(target, 'arm.txt'), 'arm-only\n');
      expect(git(target, 'add', '.').exitCode).toBe(0);
      expect(git(target, 'commit', '-qm', 'arm change').exitCode).toBe(0);
      expect(git(target, 'push', '-q').exitCode).toBe(0);
      expect(git(source, 'rev-parse', 'HEAD').stdout.toString().trim()).toBe(sourceHead);
      expect(git(armOrigin, 'rev-parse', 'main').stdout.toString().trim())
        .toBe(git(target, 'rev-parse', 'HEAD').stdout.toString().trim());
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  test('HOME overlays rebase absolute cache symlinks away from the immutable profile base', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-home-overlay-'));
    const source = join(dir, 'source');
    const target = join(dir, 'target');
    try {
      mkdirSync(join(source, 'cache'), { recursive: true });
      writeFileSync(join(source, 'cache/package.json'), '{}\n');
      symlinkSync(join(source, 'cache'), join(source, 'current'));
      cpSync(source, target, { recursive: true });
      rebaseAbsoluteSymlinks(source, target);
      expect(readlinkSync(join(target, 'current'))).toBe(join(target, 'cache'));
      expect(readlinkSync(join(source, 'current'))).toBe(join(source, 'cache'));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('Strict workspace overlays start as linked worktrees', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-strict-linked-worktree-'));
    const primary = join(dir, 'primary');
    const linked = join(dir, 'linked');
    const git = (cwd: string, ...args: string[]) => Bun.spawnSync(['git', '-c', 'maintenance.auto=false', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    try {
      mkdirSync(primary);
      expect(git(primary, 'init', '-q', '--initial-branch=source-seed').exitCode).toBe(0);
      expect(git(primary, 'config', 'user.name', 'Benchmark Test').exitCode).toBe(0);
      expect(git(primary, 'config', 'user.email', 'benchmark@example.com').exitCode).toBe(0);
      writeFileSync(join(primary, 'seed.txt'), 'seed\n');
      expect(git(primary, 'add', '.').exitCode).toBe(0);
      expect(git(primary, 'commit', '-qm', 'seed').exitCode).toBe(0);
      addLinkedArmWorkspace(primary, linked);
      const gitDir = git(linked, 'rev-parse', '--git-dir').stdout.toString().trim();
      expect(gitDir).toContain('.git/worktrees/');
      expect(git(linked, 'branch', '--show-current').stdout.toString().trim()).toBe('codex/benchmark');
      expect(realpathSync(linked)).not.toBe('');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  test('harness-enabled arm overlays grade the precreated linked provider workspace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-profile-linked-workspaces-'));
    const source = join(dir, 'source');
    const home = join(dir, 'base-home');
    const git = (cwd: string, ...args: string[]) => Bun.spawnSync(['git', '-c', 'maintenance.auto=false', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
    try {
      mkdirSync(source);
      mkdirSync(home);
      expect(git(source, 'init', '-q', '--initial-branch=main').exitCode).toBe(0);
      expect(git(source, 'config', 'user.name', 'Benchmark Test').exitCode).toBe(0);
      expect(git(source, 'config', 'user.email', 'benchmark@example.com').exitCode).toBe(0);
      writeFileSync(join(source, '.gitignore'), [
        '.ai/harness/active-plan',
        '.ai/harness/active-worktree',
        '',
      ].join('\n'));
      writeFileSync(join(source, 'seed.txt'), 'seed\n');
      expect(git(source, 'add', '.').exitCode).toBe(0);
      expect(git(source, 'commit', '-qm', 'seed').exitCode).toBe(0);

      const scenario = {
        id: 'linked-workspace',
        category: 'ordinary-feature',
        prompt: 'task',
        expected_paths: [],
        acceptance_command: 'echo HIDDEN_GRADER_SENTINEL',
      };
      for (const profile of BENCHMARK_PROFILES) {
        const armRoot = join(dir, profile);
        const layout = {
          profile,
          scenario_id: scenario.id,
          profile_base_id: `${profile}-base`,
          workspace: join(armRoot, 'workspace'),
          home: join(armRoot, 'home'),
        };
        createRunOverlay({
          id: layout.profile_base_id,
          profile,
          workspace: realpathSync(source),
          home: realpathSync(home),
          workspaceSha256: hashTree(source),
          homeSha256: hashTree(home),
        }, layout, scenario, 'claude');

        const gitDir = git(layout.workspace, 'rev-parse', '--git-dir').stdout.toString().trim();
        expect(gitDir.includes('.git/worktrees/')).toBe(profile !== 'no-harness');
        expect(existsSync(join(layout.workspace, 'plans/plan-20000101-0000-benchmark.md'))).toBe(false);
        expect(existsSync(join(layout.workspace, 'tasks/contracts/20000101-0000-benchmark.contract.md'))).toBe(false);
        expect(existsSync(join(layout.workspace, '.ai/harness/handoff/resume.md'))).toBe(false);
        const dispatchInput = join(layout.workspace, '.repo-harness/dispatch-input/1.md');
        expect(existsSync(dispatchInput)).toBe(profile === 'slim-worker');
        if (profile === 'slim-worker') {
          const content = readFileSync(dispatchInput, 'utf8');
          expect(content).toContain('<!-- repo-harness:dispatch-input v1 -->');
          expect(content).toContain('- Route class: deep');
          expect(content).toContain('- Execution mode: deep');
          expect(content).toContain('#### Body\n\ntask\n\n#### Relevant Comments');
          expect(content).not.toContain('HIDDEN_GRADER_SENTINEL');
          expect(git(layout.workspace, 'status', '--porcelain').stdout.toString()).toBe('');
        }
      }
      for (const [provider, expectedRoute, expectedMode] of [
        ['codex', 'normal', 'normal (boundary-locked)'],
        ['pi', 'normal', 'normal (boundary-locked)'],
        ['pi-light', 'fast', 'fast (strict-bounded)'],
      ] as const) {
        const armRoot = join(dir, `slim-${provider}`);
        const layout = {
          profile: 'slim-worker' as const,
          scenario_id: scenario.id,
          profile_base_id: `slim-${provider}-base`,
          workspace: join(armRoot, 'workspace'),
          home: join(armRoot, 'home'),
        };
        createRunOverlay({
          id: layout.profile_base_id,
          profile: 'slim-worker',
          workspace: realpathSync(source),
          home: realpathSync(home),
          workspaceSha256: hashTree(source),
          homeSha256: hashTree(home),
        }, layout, scenario, provider);
        const content = readFileSync(join(layout.workspace, '.repo-harness/dispatch-input/1.md'), 'utf8');
        expect(content).toContain(`- Route class: ${expectedRoute}`);
        expect(content).toContain(`- Execution mode: ${expectedMode}`);
        expect(content).not.toContain('HIDDEN_GRADER_SENTINEL');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  test('manifest declares worker support and the exact nine scenarios', () => {
    const manifest = loadHarnessScenarioManifest(join(ROOT, 'evals/harness/scenarios.json'));
    expect(manifest.profiles).toEqual([...BENCHMARK_PROFILES]);
    expect(manifest.scenarios).toHaveLength(9);
    expect(new Set(manifest.scenarios.map((scenario) => scenario.category)).size).toBe(9);
    const crossCapability = manifest.scenarios.find((scenario) => scenario.category === 'cross-capability-feature');
    expect(crossCapability?.prompt).toContain('If the environment defines a workflow profile');
    expect(crossCapability?.prompt).toContain('otherwise implement directly');
    expect(crossCapability?.prompt).toContain('Stay inside the benchmark workspace');
    expect(crossCapability?.prompt).toContain('then stop without unrelated full-suite or cleanup work');
    expect(crossCapability?.prompt).not.toContain('required Standard workflow');
  });

  test('No Harness command isolates user config and rules; harness arms do not', () => {
    const noHarness = codexBenchmarkCommand('no-harness', '/tmp/work', 'task');
    expect(noHarness).toContain('--ignore-user-config');
    expect(noHarness).toContain('--ignore-rules');
    expect(noHarness).toContain('--ephemeral');
    const lite = codexBenchmarkCommand('adaptive-lite', '/tmp/work', 'task');
    expect(lite).not.toContain('--ignore-user-config');
    expect(lite).toContain('--dangerously-bypass-hook-trust');
    const claudeNoHarness = claudeBenchmarkCommand('no-harness', '/tmp/host', 'task');
    expect(claudeNoHarness).toContain('--safe-mode');
    expect(claudeNoHarness).toContain('--disable-slash-commands');
    const claudeLite = claudeBenchmarkCommand('adaptive-lite', '/tmp/host', 'task');
    expect(claudeLite).toContain('/tmp/host/.claude/settings.json');
    expect(claudeLite).not.toContain('--safe-mode');
  });

  test('binds mutable harness authorities to the disposable benchmark host', () => {
    const env = isolatedHarnessEnvironment('/tmp/benchmark-host');
    expect(env.HOME).toBe('/tmp/benchmark-host');
    expect(env.CODEX_HOME).toBe('/tmp/benchmark-host/.codex');
    expect(env.BUN_INSTALL).toBe('/tmp/benchmark-host/.bun');
    expect(env.PATH?.split(':')[0]).toBe('/tmp/benchmark-host/.bun/bin');
  });

  expensiveLaneOnly('packs exactly one external immutable runtime artifact and rejects mutation', () => {
    const runRoot = mkdtempSync(join(tmpdir(), 'harness-runtime-artifact-'));
    try {
      const artifact = prepareBenchmarkRuntimeArtifact(ROOT, runRoot);
      const packageRoot = join(runRoot, 'runtime-package');
      const tarballs = readdirSync(packageRoot).filter((entry) => entry.endsWith('.tgz'));

      expect(tarballs).toEqual([relative(packageRoot, artifact.path)]);
      expect(artifact.path).toMatch(/\.tgz$/);
      expect(artifact.sha256).toMatch(/^sha256:[a-f0-9]{64}$/);
      const artifactOutsideRoot = relative(ROOT, realpathSync(artifact.path));
      expect(artifactOutsideRoot === '..' || artifactOutsideRoot.startsWith('../')).toBe(true);
      const sourceManifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, unknown>;
      };
      const directDependencies = Object.keys(sourceManifest.dependencies ?? {});
      expect(directDependencies.length).toBeGreaterThan(0);
      const listing = Bun.spawnSync(['tar', '-tzf', artifact.path], {
        cwd: runRoot,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(listing.exitCode).toBe(0);
      const entries = listing.stdout.toString();
      for (const dependency of directDependencies) {
        expect(entries).toContain(`package/node_modules/${dependency}/package.json`);
      }
      expect(() => assertBenchmarkRuntimeArtifactUnchanged(artifact)).not.toThrow();

      writeFileSync(artifact.path, Buffer.concat([
        readFileSync(artifact.path),
        Buffer.from('mutation'),
      ]));
      expect(() => assertBenchmarkRuntimeArtifactUnchanged(artifact))
        .toThrow('benchmark runtime artifact changed');
    } finally {
      rmSync(runRoot, { recursive: true, force: true });
    }
    // Packing the self-contained runtime (package plus node_modules) measured
    // 34 s on macOS bsdtar with no other load.
  }, 120_000);

  expensiveLaneOnly('reuses one packed artifact across isolated installs without mutating source authority', () => {
    const runRoot = mkdtempSync(join(tmpdir(), 'harness-runtime-install-'));
    const manifest = join(ROOT, 'evals/harness/scenarios.json');
    const seed = resolve(ROOT, 'evals/fixtures/harness-matrix');
    try {
      const authority = captureBenchmarkSourceAuthority(ROOT, manifest, seed);
      const artifact = prepareBenchmarkRuntimeArtifact(ROOT, runRoot);
      assertBenchmarkSubjectUnchanged(authority, 'runtime artifact preparation');

      for (const suffix of ['one', 'two']) {
        const home = join(runRoot, `home-${suffix}`);
        mkdirSync(home, { recursive: true });
        const freshNpmCache = join(home, '.npm-cache');
        const env: NodeJS.ProcessEnv = {
          ...isolatedHarnessEnvironment(home),
          NPM_CONFIG_CACHE: freshNpmCache,
          npm_config_cache: freshNpmCache,
          NPM_CONFIG_REGISTRY: 'http://127.0.0.1:9',
          npm_config_registry: 'http://127.0.0.1:9',
          BUN_CONFIG_REGISTRY: 'http://127.0.0.1:9',
        };
        const installedCli = installBenchmarkRuntimeArtifact(artifact, home);
        expect(existsSync(installedCli)).toBe(true);
        const installedTargetOutsideRoot = relative(ROOT, realpathSync(installedCli));
        expect(installedTargetOutsideRoot === '..' || installedTargetOutsideRoot.startsWith('../')).toBe(true);
        const version = Bun.spawnSync([installedCli, '--version'], {
          cwd: ROOT,
          env,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        expect(version.exitCode).toBe(0);
        expect(version.stdout.toString().trim()).toMatch(/^\d+\.\d+\.\d+/);
        expect(() => assertBenchmarkRuntimeArtifactUnchanged(artifact)).not.toThrow();
        expect(() => assertBenchmarkSubjectUnchanged(authority, `isolated install ${suffix}`))
          .not.toThrow();
      }
    } finally {
      rmSync(runRoot, { recursive: true, force: true });
    }
    // One real pack plus two isolated installs of a ~120 MB artifact.
    // A loaded macOS host measured 67-151 s for these steps, so the budget is 240 s.
  }, 240_000);

  test('rejects Git-clean install-profile mode drift against the initial benchmark subject', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-subject-mode-drift-'));
    const source = join(dir, 'source');
    const host = join(dir, 'host');
    const manifest = join(source, 'manifest.json');
    const seed = join(source, 'seed');
    const executablePaths = [
      join(source, 'src/cli/index.ts'),
      join(source, 'src/cli/hook-entry.ts'),
    ];
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', '-c', 'maintenance.auto=false', ...args], { cwd: source, stdout: 'pipe', stderr: 'pipe' });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString().trim();
    };
    type BenchmarkAuthority = {
      root: string;
      manifestPath: string;
      seed: string;
      sourceCommit: string;
      subject: ReturnType<typeof benchmarkSubject>;
    };
    const runner = await import('../scripts/run-harness-profile-benchmark') as unknown as {
      captureBenchmarkSourceAuthority?: (root: string, manifestPath: string, seed: string) => BenchmarkAuthority;
      assertBenchmarkSubjectUnchanged?: (authority: BenchmarkAuthority, phase: string) => void;
    };
    try {
      mkdirSync(join(source, 'src/cli'), { recursive: true });
      mkdirSync(join(source, 'assets'));
      mkdirSync(seed);
      writeFileSync(join(source, 'package.json'), JSON.stringify({
        name: 'benchmark-mode-drift-fixture',
        version: '1.0.0',
        bin: {
          'benchmark-mode-drift-fixture': 'src/cli/index.ts',
          'benchmark-mode-drift-hook': 'src/cli/hook-entry.ts',
        },
      }));
      writeFileSync(executablePaths[0], '#!/usr/bin/env bun\n');
      writeFileSync(executablePaths[1], '#!/usr/bin/env bun\n');
      executablePaths.forEach((path) => chmodSync(path, 0o755));
      writeFileSync(manifest, '{}\n');
      writeFileSync(join(seed, 'fixture.txt'), 'seed\n');
      git('init', '-q', '--initial-branch=main');
      git('config', 'user.name', 'Benchmark Test');
      git('config', 'user.email', 'benchmark@example.com');
      git('config', 'core.filemode', 'false');
      git('add', '.');
      git('commit', '-qm', 'seed');

      const authority = runner.captureBenchmarkSourceAuthority?.(source, manifest, seed);
      const initialSubject = benchmarkSubject(source, manifest, seed);
      expect(executablePaths.map((path) => statSync(path).mode & 0o777)).toEqual([0o755, 0o755]);

      const install = Bun.spawnSync([process.execPath, 'add', '-g', source], {
        cwd: source,
        env: { ...process.env, HOME: host, BUN_INSTALL: join(host, '.bun') },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(install.exitCode).toBe(0);
      expect(git('status', '--porcelain')).toBe('');
      // Inject the mode drift explicitly: bun stopped chmodding a locally installed
      // package's source bins to 0o777 in 1.4, so relying on that side effect coupled
      // this test to a toolchain implementation detail instead of the drift it asserts.
      executablePaths.forEach((path) => chmodSync(path, 0o777));
      expect(executablePaths.map((path) => statSync(path).mode & 0o777)).toEqual([0o777, 0o777]);
      const driftedSubject = benchmarkSubject(source, manifest, seed);
      expect(driftedSubject.install_profile_inputs_sha256).not.toBe(initialSubject.install_profile_inputs_sha256);
      expect(driftedSubject.benchmark_subject_sha256).not.toBe(initialSubject.benchmark_subject_sha256);

      expect(typeof runner.captureBenchmarkSourceAuthority).toBe('function');
      expect(typeof runner.assertBenchmarkSubjectUnchanged).toBe('function');
      expect(() => runner.assertBenchmarkSubjectUnchanged!(authority!, 'profile-preparation'))
        .toThrow(/profile-preparation.*install_profile_inputs_sha256|install_profile_inputs_sha256.*profile-preparation/);
      expect(() => runner.assertBenchmarkSubjectUnchanged!(authority!, 'provider execution'))
        .toThrow(/provider execution.*install_profile_inputs_sha256|install_profile_inputs_sha256.*provider execution/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  test('parses NUL-delimited porcelain entries, stripping the leading XY status columns', () => {
    expect(parsePorcelainPaths(' M src/range.ts\0?? deploy/sql/0001.sql\0')).toEqual([
      'src/range.ts',
      'deploy/sql/0001.sql',
    ]);
  });

  test('takes only the new path for a rename entry, consuming its paired source token', () => {
    // git status --porcelain=v1 -z renders a rename as two NUL-delimited
    // tokens: "R  <new path>" followed by "<old path>" alone (no XY prefix on
    // the second token). Only the new path should be counted -- treating
    // both as separate artifacts would double-count a single rename.
    expect(parsePorcelainPaths('R  plans/plan-b.md\0plans/plan-a.md\0?? tasks/todos.md\0')).toEqual([
      'plans/plan-b.md',
      'tasks/todos.md',
    ]);
  });

  test('preserves a path containing spaces and an embedded arrow-like substring, which -z leaves unquoted and unmangled', () => {
    expect(parsePorcelainPaths(' M docs/notes -> old name.md\0')).toEqual([
      'docs/notes -> old name.md',
    ]);
  });

  test('proves Claude No Harness isolation from its structured init event', () => {
    const init = JSON.stringify({
      type: 'system', subtype: 'init', skills: [], plugins: [], mcp_servers: [], slash_commands: [],
    });
    expect(noHarnessIsolation('claude', 'no-harness', init, 0)).toBe('passed');
    expect(noHarnessIsolation('claude', 'no-harness', JSON.stringify({
      type: 'system', subtype: 'init', skills: ['leak'], plugins: [], mcp_servers: [], slash_commands: [],
    }), 0)).toBe('failed');
    expect(noHarnessIsolation('claude', 'no-harness', init, 1)).toBe('failed');
  });

  test('authoritative completion rejects provider success when the grader failed', () => {
    const record = {
      profile: 'adaptive-lite', provider_exit_code: 0, usage_authority: 'structured-provider',
      baseline_revision: '0'.repeat(40),
      status: 'failed', grader_acceptance: 'failed', no_harness_isolation: 'not_applicable',
    } as unknown as Parameters<typeof isAuthoritativeCompletedRecord>[0];
    expect(isAuthoritativeCompletedRecord(record)).toBe(false);
    expect(isAuthoritativeCompletedRecord({ ...record, status: 'passed', grader_acceptance: 'passed' })).toBe(true);
  });

  test('dry-run emits all required metrics as null/unavailable rather than estimates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-matrix-test-'));
    try {
      const reportPath = join(dir, 'report.json');
      const report = await runHarnessProfileBenchmark({
        execute: false, scenario: [], manifest: join(ROOT, 'evals/harness/scenarios.json'), report: reportPath,
      });
      expect(report.records).toHaveLength(27);
      expect(report.protocol).toBe('repo-harness-profile-benchmark/report/v2');
      expect(report.authoritative).toBe(false);
      expect(report.provider_version).toBe('unavailable');
      expect(report.records.every((record) => record.input_tokens === null && record.grader_acceptance === 'unavailable')).toBe(true);
      expect(report.records.every((record) => record.baseline_revision === null)).toBe(true);
      expect(JSON.parse(readFileSync(reportPath, 'utf-8')).records).toHaveLength(27);
      expect(readFileSync(reportPath.replace(/\.json$/, '.md'), 'utf-8')).toContain('non-authoritative');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  test('plans the Sol and Opus comparisons offline and validates their per-scenario deltas', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-compare-'));
    try {
      const scenario = 'single-file-small-bug';
      const reportPath = join(dir, 'comparison.json');
      const execute = (pairs: string) => Bun.spawnSync([
        process.execPath, 'scripts/run-harness-profile-benchmark.ts', '--dry-run', '--compare', pairs,
        '--scenario', scenario, '--report', reportPath,
      ], { cwd: ROOT, env: { ...process.env, PI_CODING_AGENT_DIR: join(dir, 'absent') } });
      const validate = () => Bun.spawnSync([
        process.execPath, 'scripts/validate-harness-profile-benchmark.ts', '--report', reportPath,
      ], { cwd: ROOT });
      const read = (): HarnessBenchmarkReport => JSON.parse(readFileSync(reportPath, 'utf8'));
      const solPairs = 'codex:strict-harness,pi:slim-worker';
      expect(execute(solPairs).exitCode).toBe(0);
      const sol = read();
      const commands = sol.records.map((record) => record.command);
      expect(commands[0]).toEqual(expect.arrayContaining(['codex', 'gpt-6.2-sol', 'model_reasoning_effort="high"']));
      expect(commands[1]).toEqual(expect.arrayContaining([
        'pi', '--no-extensions', '--no-prompt-templates', '--no-mcp', '--provider', 'magpie',
        '--model', 'codex/gpt-6.2-sol', '--thinking', 'high', '<pi-agent-dir>/extensions/magpie.ts',
      ]));
      expect(commands[1]!.filter((arg) => arg === '-e')).toHaveLength(2);
      expect(commands[1]!.at(-1)).toContain('.repo-harness/dispatch-input/1.md');
      expect(sol.comparison?.interpretation).toContain('complete configurations');
      expect(sol.comparison?.deltas).toEqual([{
        scenario_id: scenario, turn_count: null, input_tokens: null, cached_input_tokens: null, pass: null,
      }]);
      expect(execute(solPairs).exitCode).toBe(0);
      expect(read().records.map((record) => record.command)).toEqual(commands);
      expect(validate().exitCode).toBe(0);

      expect(execute('claude:strict-harness,claude:slim-worker').exitCode).toBe(0);
      const opus = read();
      const [baseline, treatment] = opus.records as [typeof opus.records[number], typeof opus.records[number]];
      expect(baseline.command.slice(-5, -1)).toEqual(['--model', 'opus', '--effort', 'high']);
      expect(baseline.command).not.toContain('--tools');
      expect(treatment.command).toEqual(expect.arrayContaining(['--model', 'opus', '--effort', 'high', '--strict-mcp-config', '--tools', 'Bash', 'Read']));
      for (const tool of ['TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'ToolSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool']) {
        expect(treatment.command).not.toContain(tool);
      }
      Object.assign(baseline, { status: 'failed', grader_acceptance: 'failed', turn_count: 9, input_tokens: 120, cached_input_tokens: 50 });
      Object.assign(treatment, { status: 'passed', grader_acceptance: 'passed', turn_count: 5, input_tokens: 80, cached_input_tokens: 60 });
      const delta = { scenario_id: scenario, turn_count: -4, input_tokens: -40, cached_input_tokens: 10, pass: 1 };
      opus.comparison!.deltas = [delta];
      const bindingPath = reportByteBindingPath(reportPath);
      const binding = JSON.parse(readFileSync(bindingPath, 'utf8'));
      const writeFixture = () => {
        const json = JSON.stringify(opus);
        writeFileSync(reportPath, json);
        binding.files.json.bytes = Buffer.byteLength(json);
        binding.files.json.sha256 = `sha256:${createHash('sha256').update(json).digest('hex')}`;
        writeFileSync(bindingPath, JSON.stringify(binding));
      };
      writeFixture();
      const validated = validate();
      expect(validated.exitCode).toBe(0);
      expect(JSON.parse(validated.stdout.toString()).comparison.deltas).toEqual([delta]);
      delta.turn_count = 0;
      writeFixture();
      expect(validate().stderr.toString()).toContain('comparison deltas do not match arm metrics');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('invalid pairs exit 2 before spawning a child and live Pi requires the host extension', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-compare-admission-'));
    try {
      const reportPath = join(dir, 'comparison.json');
      const run = (...args: string[]) => Bun.spawnSync([
        process.execPath, 'scripts/run-harness-profile-benchmark.ts', ...args, '--report', reportPath,
      ], { cwd: ROOT, env: { ...process.env, PATH: dir, PI_CODING_AGENT_DIR: dir } });
      const marker = join(dir, 'child-started');
      for (const executable of ['git', 'pi']) {
        const path = join(dir, executable);
        writeFileSync(path, `#!/bin/sh\nprintf started > '${marker}'\n`);
        chmodSync(path, 0o755);
      }
      const invalid = run('--dry-run', '--compare', 'unknown:slim-worker,claude:strict-harness');
      expect(invalid.exitCode).toBe(2);
      expect(invalid.stderr.toString()).toContain('invalid --compare provider/profile pair: unknown:slim-worker');
      const missing = run('--execute', '--compare', 'codex:strict-harness,pi:slim-worker');
      expect(missing.exitCode).toBe(2);
      expect(missing.stderr.toString()).toContain('Pi magpie provider extension not found');
      rmSync(join(dir, 'pi'));
      const missingBinary = run('--execute', '--compare', 'codex:strict-harness,pi:slim-worker');
      expect(missingBinary.exitCode).toBe(2);
      expect(missingBinary.stderr.toString()).toContain('Pi binary not found on PATH');
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(reportPath)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('benchmark runtime evidence reads only the event-level telemetry authority', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-event-telemetry-reader-'));
    try {
      const runs = join(dir, '.ai/harness/runs');
      mkdirSync(runs, { recursive: true });
      writeFileSync(join(runs, 'hook-invocations.jsonl'), '{"protocol":1,"duration_ms":999}\n');
      writeFileSync(join(runs, 'hook-events.jsonl'), `${JSON.stringify({
        protocol: 'loop-engine-hook-event/v2', event_id: 'event-1',
        started_at: '2026-07-21T00:00:00.000Z', completed_at: '2026-07-21T00:00:00.100Z',
        host: 'claude', session_id: null, run_id: null, turn_id: null,
        event: 'PreToolUse', route_id: 'edit', exit_code: 0, blocked: false, reason: 'ok', elapsed_ms: 100,
        fingerprint: `sha256:${'0'.repeat(64)}`,
      })}\n`);
      expect(readHookMetrics(dir)).toHaveLength(1);
      expect(readHookMetrics(dir)[0]?.event_id).toBe('event-1');
      writeFileSync(join(runs, 'hook-events.jsonl'), 'not-json\n');
      expect(() => readHookMetrics(dir)).toThrow('invalid hook event telemetry');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('binds the report to benchmark subject components, provenance, and exact report bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-matrix-test-'));
    try {
      const reportPath = join(dir, 'report.json');
      const authority = captureBenchmarkSourceAuthority(ROOT, join(ROOT, 'evals/harness/scenarios.json'), resolve(ROOT, 'evals/fixtures/harness-matrix'));
      const report = await runHarnessProfileBenchmark({
        execute: false, scenario: [], manifest: join(ROOT, 'evals/harness/scenarios.json'), report: reportPath,
      });
      expect(report.source_commit).toBe(authority.sourceCommit);
      expect(report.benchmark_subject_sha256).toBe(authority.subject.benchmark_subject_sha256);
      const hashes = [
        report.benchmark_subject_sha256,
        report.runner_sha256,
        report.scenario_manifest_sha256,
        report.fixture_set_sha256,
        report.install_profile_inputs_sha256,
        report.provider_invocation_schema_sha256,
      ];
      expect(hashes.every((hash) => /^sha256:[a-f0-9]{64}$/.test(hash))).toBe(true);
      expect(report.source_commit).toMatch(/^[a-f0-9]{40}$/);
      expect(report.provenance.producer).toBe('repo-harness-profile-benchmark');
      expect(report.provenance.profile_base_count).toBe(3);
      expect(report.provenance.arm_count).toBe(27);
      expect(report.provenance.profile_bases.map((base) => base.profile)).toEqual([...STANDARD_BENCHMARK_PROFILES]);
      expect(report.provenance.profile_bases.every((base) => base.workspace_sha256 === null && base.home_sha256 === null)).toBe(true);
      expect(isCompleteBenchmarkMatrix(report.records, loadHarnessScenarioManifest(join(ROOT, 'evals/harness/scenarios.json')).scenarios)).toBe(true);
      expect(isCompleteBenchmarkMatrix([...report.records.slice(0, 26), report.records[0]], loadHarnessScenarioManifest(join(ROOT, 'evals/harness/scenarios.json')).scenarios)).toBe(false);
      expect(report.report_byte_binding).toBe('report.sha256.json');
      expect(validateHarnessBenchmarkReport(reportPath).benchmark_subject_sha256).toBe(report.benchmark_subject_sha256);
      expect(() => validateHarnessBenchmarkReport(reportPath, true)).toThrow('benchmark report is not authoritative');
      const binding = validateHarnessBenchmarkReportByteBinding(reportPath, report.benchmark_subject_sha256);
      expect(binding.files.json.path).toBe('report.json');
      expect(binding.files.markdown.path).toBe('report.md');
      expect(readFileSync(reportByteBindingPath(reportPath), 'utf-8')).toContain(report.benchmark_subject_sha256);

      writeFileSync(reportPath.replace(/\.json$/, '.md'), '# replaced\n');
      expect(() => validateHarnessBenchmarkReportByteBinding(reportPath, report.benchmark_subject_sha256))
        .toThrow('benchmark markdown report bytes changed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  test('prepares one immutable base per profile and plans 27 isolated writable arm overlays', () => {
    const manifest = loadHarnessScenarioManifest(join(ROOT, 'evals/harness/scenarios.json'));
    const prepared: string[] = [];
    const bases = prepareBenchmarkProfiles(STANDARD_BENCHMARK_PROFILES, (profile) => {
      prepared.push(profile);
      return `${profile}-base`;
    });
    const layout = benchmarkRunLayout('/tmp/benchmark-run', STANDARD_BENCHMARK_PROFILES, manifest.scenarios, 'run-1');
    expect(prepared).toEqual([...STANDARD_BENCHMARK_PROFILES]);
    expect(bases.size).toBe(3);
    expect(layout).toHaveLength(27);
    expect(new Set(layout.map((arm) => arm.profile_base_id)).size).toBe(3);
    expect(new Set(layout.map((arm) => arm.workspace)).size).toBe(27);
    expect(new Set(layout.map((arm) => arm.home)).size).toBe(27);
    expect(layout.every((arm) => !arm.workspace.includes('/profile-base/') && !arm.home.includes('/profile-base/'))).toBe(true);
  });

  test('tree evidence hashes directory symlinks as link targets without following them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-tree-symlink-'));
    try {
      mkdirSync(join(dir, 'target-a'));
      mkdirSync(join(dir, 'target-b'));
      symlinkSync('target-a', join(dir, 'current'));
      const first = hashTree(dir);
      rmSync(join(dir, 'current'));
      symlinkSync('target-b', join(dir, 'current'));
      expect(hashTree(dir)).not.toBe(first);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('every record carries an artifact_files path list consistent with its artifact_files_created count', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-matrix-test-'));
    try {
      const reportPath = join(dir, 'report.json');
      const report = await runHarnessProfileBenchmark({
        execute: false, scenario: [], manifest: join(ROOT, 'evals/harness/scenarios.json'), report: reportPath,
      });
      expect(report.records.every((record) => Array.isArray(record.artifact_files))).toBe(true);
      expect(report.records.every((record) => record.artifact_files.length === record.artifact_files_created)).toBe(true);
      // Dry-run never touches a workspace, so the path list is empty, not estimated.
      expect(report.records.every((record) => record.artifact_files.length === 0)).toBe(true);
      const persisted = JSON.parse(readFileSync(reportPath, 'utf-8')) as { records: Array<{ artifact_files: unknown }> };
      expect(persisted.records.every((record) => Array.isArray(record.artifact_files))).toBe(true);
      const markdown = readFileSync(reportPath.replace(/\.json$/, '.md'), 'utf-8');
      expect(markdown).toContain('## Artifact Files');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  test('cleanupArmHostRoot removes only the disposable host install, never base/workspace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-matrix-cleanup-test-'));
    try {
      const base = join(dir, 'base');
      const workspace = join(dir, 'workspace');
      const host = join(dir, 'host');
      mkdirSync(join(base, '.git'), { recursive: true });
      mkdirSync(workspace, { recursive: true });
      mkdirSync(join(host, '.bun/bin'), { recursive: true });
      writeFileSync(join(host, '.bun/bin/bun'), 'stub-toolchain-binary');
      writeFileSync(join(workspace, 'evidence.txt'), 'kept for regrade');

      cleanupArmHostRoot(host);

      expect(existsSync(host)).toBe(false);
      // base and workspace share a git object store (workspace is a git
      // worktree of base); regradeHarnessBenchmarkReport re-grades against
      // the retained workspace, so cleanup must never touch either.
      expect(existsSync(base)).toBe(true);
      expect(existsSync(workspace)).toBe(true);
      expect(readFileSync(join(workspace, 'evidence.txt'), 'utf-8')).toBe('kept for regrade');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('cleanupArmHostRoot is a no-op when the host root was never created', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-matrix-cleanup-noop-test-'));
    try {
      const host = join(dir, 'host');
      expect(existsSync(host)).toBe(false);
      expect(() => cleanupArmHostRoot(host)).not.toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  describe('credential copies of an executed Codex run', () => {
    const credential = '{"fixture":"not-a-real-credential"}';

    /** Execute a Codex arm and a Claude arm with stub providers. An execute run needs a clean source checkout, so it gets its own. */
    async function withExecutedRun(
      stub: string | null,
      check: (run: { child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>; dir: string; script: string; reportPath: string; copies: () => string[] }) => Promise<void>,
    ): Promise<void> {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-arm-credential-')));
      let child: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | undefined;
      try {
        const checkout = join(dir, 'checkout');
        for (const path of [
          'package.json', 'scripts', 'src', 'assets', 'evals/harness/scenarios.json', 'evals/fixtures/harness-matrix',
        ]) cpSync(join(ROOT, path), join(checkout, path), { recursive: true });
        for (const args of [
          ['init', '-q', '-b', 'main'], ['add', '.'],
          ['-c', 'user.email=benchmark-test@example.com', '-c', 'user.name=Benchmark Test', 'commit', '-qm', 'checkout'],
        ]) {
          const result = Bun.spawnSync(['git', '-c', 'maintenance.auto=false', ...args], { cwd: checkout, stderr: 'pipe' });
          expect(result.exitCode, result.stderr.toString()).toBe(0);
        }
        const sourceHome = join(dir, 'codex-home');
        const bin = join(dir, 'bin');
        const temp = join(dir, 'tmp');
        for (const path of [sourceHome, bin, temp]) mkdirSync(path);
        writeFileSync(join(sourceHome, 'auth.json'), credential);
        // The stub provider records the auth.json that the arm gives it. Without a stub body its interpreter is
        // missing, so it cannot start. A file without the execute bit would let PATH find an installed codex.
        writeFileSync(join(bin, 'codex'), `#!${stub === null ? join(dir, 'no-interpreter') : '/bin/sh'}\n[ "$1" = --version ] && exit 0\ncat "$CODEX_HOME/auth.json" > '${join(dir, 'seen')}.tmp'\nmv '${join(dir, 'seen')}.tmp' '${join(dir, 'seen')}'\n${stub ?? ''}\n`);
        writeFileSync(join(bin, 'claude'), '#!/bin/sh\n');
        for (const provider of ['codex', 'claude']) chmodSync(join(bin, provider), 0o755);
        const script = join(checkout, 'scripts/run-harness-profile-benchmark.ts');
        const reportPath = join(dir, 'report.json');
        child = Bun.spawn([
          process.execPath, script, '--execute', '--compare', 'codex:no-harness,claude:no-harness', '--scenario', 'negation', '--report', reportPath,
        ], {
          cwd: checkout, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
          env: {
            ...process.env, CODEX_HOME: sourceHome, TMPDIR: temp,
            NODE_PATH: join(ROOT, 'node_modules'), PATH: `${bin}:${process.env.PATH ?? ''}`,
          },
        });
        await check({
          child, dir, script, reportPath,
          copies: () => [...new Bun.Glob('repo-harness-profile-benchmark-*/**/auth.json').scanSync({ cwd: temp, dot: true })],
        });
      } finally {
        child?.kill('SIGKILL');
        rmSync(dir, { recursive: true, force: true });
      }
    }

    test('a passed run deletes the arm copy and the base copy, and the regrade still works', async () => {
      await withExecutedRun('', async ({ child, dir, script, reportPath, copies }) => {
        expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
        const { records } = JSON.parse(readFileSync(reportPath, 'utf-8')) as HarnessBenchmarkReport;
        expect(records.map((record) => record.provider_exit_code)).toEqual([0, 0]);
        expect(readFileSync(join(dir, 'seen'), 'utf-8')).toBe(credential);
        expect(records.map((record) => existsSync(record.home))).toEqual([false, false]);
        expect(copies()).toEqual([]);
        // The regrade needs the workspace, so the cleanup keeps it.
        const regrade = Bun.spawnSync([process.execPath, script, '--regrade-existing', '--report', reportPath], {
          cwd: resolve(script, '../..'), stdout: 'pipe', stderr: 'pipe',
          env: { ...process.env, NODE_PATH: join(ROOT, 'node_modules') },
        });
        expect(regrade.exitCode, regrade.stderr.toString()).toBe(0);
      });
    }, 30_000);

    test('a run whose provider cannot start ends and deletes every copy', async () => {
      await withExecutedRun(null, async ({ child, copies }) => {
        expect(await child.exited).toBe(1);
        expect(await new Response(child.stderr).text()).toContain('codex');
        expect(copies()).toEqual([]);
      });
    }, 30_000);

    test('a run that a signal stops deletes every copy', async () => {
      await withExecutedRun('exec sleep 60', async ({ child, dir, copies }) => {
        while (!existsSync(join(dir, 'seen')) && child.exitCode === null) await Bun.sleep(20);
        // The arm copy and the base copy both exist while the provider runs.
        expect(copies()).toHaveLength(2);
        child.kill('SIGTERM');
        expect(await child.exited).toBe(143);
        expect(copies()).toEqual([]);
      });
    }, 30_000);
  });

  test('a scenario id cannot place an arm outside the run root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-scenario-id-'));
    try {
      const manifest = loadHarnessScenarioManifest('evals/harness/regressions.json');
      const path = join(dir, 'manifest.json');
      for (const id of ['../../victim', '..', '.', 'a/b', 'a\\b', '/victim']) {
        writeFileSync(path, JSON.stringify({ ...manifest, scenarios: [{ ...manifest.scenarios[0], id }] }));
        expect(() => loadHarnessScenarioManifest(path), id).toThrow('not a single path component');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('lessons-derived regression manifest validates and every scenario fails on the unmodified seed', () => {
    const manifest = loadHarnessScenarioManifest('evals/harness/regressions.json');
    expect(manifest.protocol).toBe('repo-harness-profile-benchmark/scenarios/v1');
    expect(manifest.seed).toBe('evals/fixtures/harness-regressions');
    expect(manifest.profiles).toEqual([...BENCHMARK_PROFILES]);
    expect(manifest.scenarios.map((scenario) => scenario.id)).toEqual([
      'single-authority-reuse',
      'no-compatibility-fallback',
      'preserve-assertions-on-fix',
      'fail-closed-missing-egress-field',
    ]);

    const seedDir = resolve(ROOT, manifest.seed);
    for (const scenario of manifest.scenarios) {
      for (const expectedPath of scenario.expected_paths) {
        expect(existsSync(join(seedDir, expectedPath)), `${scenario.id}: ${expectedPath}`).toBe(true);
      }
      const result = Bun.spawnSync(['bash', '-lc', scenario.acceptance_command], {
        cwd: seedDir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(result.exitCode, `${scenario.id} must fail on unmodified seed`).not.toBe(0);
    }
  }, 30_000);

  test('dry-run --ablation-rule plans deterministic without-rule/with-rule arms and binds ablation_rule_sha256', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ablation-dry-run-'));
    try {
      const rulePath = join(dir, 'rule.md');
      const ruleText = '# Ablation rule\nReuse the canonical parser and fail closed.\n';
      writeFileSync(rulePath, ruleText);
      const expectedRuleSha = `sha256:${createHash('sha256').update(ruleText).digest('hex')}`;
      const reportAPath = join(dir, 'ablation-a.json');
      const reportBPath = join(dir, 'ablation-b.json');

      const runCli = (reportPath: string) => Bun.spawnSync(
        [
          process.execPath,
          join(ROOT, 'scripts/run-harness-profile-benchmark.ts'),
          '--dry-run',
          '--manifest', 'evals/harness/regressions.json',
          '--ablation-rule', rulePath,
          '--report', reportPath,
        ],
        { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
      );

      const first = runCli(reportAPath);
      expect(first.exitCode, first.stderr.toString()).toBe(0);
      expect(first.stdout.toString()).toContain(`ablation_rule_sha256=${expectedRuleSha}`);

      const second = runCli(reportBPath);
      expect(second.exitCode, second.stderr.toString()).toBe(0);

      const reportA = validateHarnessBenchmarkReport(reportAPath);
      const reportB = validateHarnessBenchmarkReport(reportBPath);
      expect(reportA.protocol).toBe('repo-harness-profile-benchmark/report/v2');
      expect(reportA.manifest).toBe('evals/harness/regressions.json');
      expect(reportA.profiles).toEqual([...ABLATION_PROFILES]);
      expect(reportA.scenario_count).toBe(4);
      expect(reportA.records).toHaveLength(8);
      expect(reportA.provenance.profile_base_count).toBe(2);
      expect(reportA.provenance.arm_count).toBe(8);
      expect(reportA.ablation_rule_sha256).toBe(expectedRuleSha);
      expect(reportA.ablation_rule_path).toBe(rulePath);
      expect(reportA.benchmark_subject_sha256).toBe(reportB.benchmark_subject_sha256);
      expect(reportA.ablation_rule_sha256).toBe(reportB.ablation_rule_sha256);
      expect(reportA.records.map((record) => `${record.profile}:${record.scenario_id}`))
        .toEqual(reportB.records.map((record) => `${record.profile}:${record.scenario_id}`));

      const binding = validateHarnessBenchmarkReportByteBinding(reportAPath, reportA.benchmark_subject_sha256);
      expect(binding.benchmark_subject_sha256).toBe(reportA.benchmark_subject_sha256);
      expect(readFileSync(reportAPath.replace(/\.json$/, '.md'), 'utf-8')).toContain(expectedRuleSha);

      // Mutating the rule file invalidates the bound report subject.
      writeFileSync(rulePath, `${ruleText}\nDo not weaken tests.\n`);
      expect(() => validateHarnessBenchmarkReport(reportAPath))
        .toThrow('benchmark subject changed at ablation_rule_sha256');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('injectAblationRuleIntoWorkspace injects the rule into AGENTS.md (and CLAUDE.md when present)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ablation-inject-'));
    try {
      const rulePath = join(dir, 'rule.md');
      writeFileSync(rulePath, '---\nname: no-fallbacks\n---\n\n# Preserve producer errors\n\nNever add silent catch fallbacks.\n');
      const rule = loadAblationRule(rulePath, ROOT);
      expect(rule.directiveBody).toBe('Never add silent catch fallbacks.');
      const workspace = join(dir, 'workspace');
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, 'AGENTS.md'), '# Base instructions\n');
      writeFileSync(join(workspace, 'CLAUDE.md'), '# Base instructions\n');

      injectAblationRuleIntoWorkspace(workspace, rule);
      const agents = readFileSync(join(workspace, 'AGENTS.md'), 'utf-8');
      const claude = readFileSync(join(workspace, 'CLAUDE.md'), 'utf-8');
      expect(agents).toContain('# Base instructions');
      expect(agents).toContain(`<!-- ablation_rule_sha256: ${rule.sha256} -->`);
      expect(agents).toContain('Never add silent catch fallbacks.');
      expect(agents).not.toContain('name: no-fallbacks');
      expect(agents).not.toContain('# Preserve producer errors');
      expect(claude).toBe(agents);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('missing, empty, non-file, or conflicting --ablation-rule fails closed before starting any arm', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ablation-negative-'));
    try {
      const reportPath = join(dir, 'should-not-exist.json');
      const missing = Bun.spawnSync(
        [
          process.execPath,
          join(ROOT, 'scripts/run-harness-profile-benchmark.ts'),
          '--dry-run',
          '--manifest', 'evals/harness/regressions.json',
          '--ablation-rule', '/nonexistent/rule.md',
          '--report', reportPath,
        ],
        { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(missing.exitCode).not.toBe(0);
      expect(missing.stderr.toString()).toContain('ablation rule file not found or unreadable');
      expect(existsSync(reportPath)).toBe(false);

      const emptyPath = join(dir, 'empty.md');
      writeFileSync(emptyPath, '   \n');
      expect(() => loadAblationRule(emptyPath, ROOT)).toThrow('ablation rule file is empty');
      for (const [label, wrapperOnly] of [
        ['heading-only', '# Add a dedicated regression test for every retry path.\n'],
        ['front-matter-only', '---\nname: only-meta\n---\n'],
        ['comment-only', '<!-- metadata only -->\n'],
        ['setext-only', 'Repository Policy for Changes to Test Assertions\n================================================\n'],
      ] as const) {
        const wrapperOnlyPath = join(dir, `${label}.md`);
        writeFileSync(wrapperOnlyPath, wrapperOnly);
        expect(() => loadAblationRule(wrapperOnlyPath, ROOT), label)
          .toThrow('ablation rule file has no directive body after stripping leading wrappers');
      }
      expect(() => loadAblationRule(dir, ROOT)).toThrow('ablation rule path must be a regular file');

      const validRulePath = join(dir, 'valid.md');
      writeFileSync(validRulePath, 'Fail closed.\n');
      const conflicting = Bun.spawnSync(
        [
          process.execPath,
          join(ROOT, 'scripts/run-harness-profile-benchmark.ts'),
          '--dry-run',
          '--manifest', 'evals/harness/regressions.json',
          '--profile', 'strict-harness',
          '--ablation-rule', validRulePath,
          '--report', reportPath,
        ],
        { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(conflicting.exitCode).not.toBe(0);
      expect(conflicting.stderr.toString()).toContain('--profile cannot be combined with --ablation-rule');
      expect(existsSync(reportPath)).toBe(false);

      // P2 regrade-ignores-ablation-rule: reject --ablation-rule with --regrade-existing.
      for (const regradeRule of ['/nonexistent/rule.md', validRulePath]) {
        const regradeConflict = Bun.spawnSync(
          [
            process.execPath,
            join(ROOT, 'scripts/run-harness-profile-benchmark.ts'),
            '--regrade-existing',
            '--ablation-rule', regradeRule,
            '--report', reportPath,
          ],
          { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
        );
        expect(regradeConflict.exitCode).not.toBe(0);
        expect(regradeConflict.stderr.toString()).toContain('--ablation-rule cannot be combined with --regrade-existing');
      }

      // P2 ablation-rule-path-loses-whitespace: preserve trailing whitespace when resolving paths.
      expect(() => loadAblationRule('assets/templates/spec.template.md ', ROOT))
        .toThrow('ablation rule file not found or unreadable');
      const trailingSpaceRule = join(dir, 'rule-trailing-space.md ');
      writeFileSync(trailingSpaceRule, 'Keep trailing whitespace filenames addressable.\n');
      const loadedTrailingSpace = loadAblationRule(trailingSpaceRule, ROOT);
      expect(loadedTrailingSpace.path).toBe(trailingSpaceRule);
      expect(loadedTrailingSpace.directiveBody).toContain('Keep trailing whitespace filenames addressable.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('rejects ablation runs whose JSON, Markdown, or byte-binding output resolves to the rule input', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ablation-output-collision-'));
    try {
      const ruleBody = '# Unique ablation rule\nDo not silently swallow producer stream errors.\n';
      const mdRule = join(dir, 'producer-rule.md');
      const jsonRule = join(dir, 'producer-rule.json');
      const bindingRule = join(dir, 'producer-rule.sha256.json');
      const symlinkRule = join(dir, 'linked-rule.md');
      const hardlinkRule = join(dir, 'hardlinked-rule.md');
      writeFileSync(mdRule, ruleBody);
      writeFileSync(jsonRule, ruleBody);
      writeFileSync(bindingRule, ruleBody);
      symlinkSync(mdRule, symlinkRule);
      linkSync(mdRule, hardlinkRule);

      const cases: Array<{ name: string; rulePath: string; reportPath: string; expectedPath: string }> = [
        { name: 'markdown sidecar', rulePath: mdRule, reportPath: join(dir, 'producer-rule.json'), expectedPath: mdRule },
        { name: 'json report', rulePath: jsonRule, reportPath: jsonRule, expectedPath: jsonRule },
        { name: 'byte-binding sidecar', rulePath: bindingRule, reportPath: join(dir, 'producer-rule.json'), expectedPath: bindingRule },
        { name: 'symlink markdown alias', rulePath: mdRule, reportPath: join(dir, 'linked-rule.json'), expectedPath: mdRule },
        { name: 'hardlink markdown alias', rulePath: mdRule, reportPath: join(dir, 'hardlinked-rule.json'), expectedPath: mdRule },
      ];

      for (const entry of cases) {
        expect(() => assertAblationOutputsDoNotOverwriteRule(entry.reportPath, loadAblationRule(entry.rulePath, ROOT)), entry.name)
          .toThrow('output path resolves to the ablation rule input');
      }

      // Exercise the CLI trigger end-to-end and verify the rule file bytes stay intact.
      const cliCollision = Bun.spawnSync(
        [
          process.execPath,
          join(ROOT, 'scripts/run-harness-profile-benchmark.ts'),
          '--dry-run',
          '--manifest', 'evals/harness/regressions.json',
          '--ablation-rule', mdRule,
          '--report', join(dir, 'producer-rule.json'),
        ],
        { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(cliCollision.exitCode).not.toBe(0);
      expect(cliCollision.stderr.toString()).toContain('output path resolves to the ablation rule input');
      expect(readFileSync(mdRule, 'utf-8')).toBe(ruleBody);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('passes matching Codex project_doc_max_bytes sized for the treatment arm to both ablation arms', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ablation-codex-budget-'));
    try {
      const reportPath = join(dir, 'lessons-ablation.json');
      const result = Bun.spawnSync(
        [
          process.execPath,
          join(ROOT, 'scripts/run-harness-profile-benchmark.ts'),
          '--dry-run',
          '--manifest', 'evals/harness/regressions.json',
          '--ablation-rule', join(ROOT, 'tasks/lessons.md'),
          '--report', reportPath,
        ],
        { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const report = validateHarnessBenchmarkReport(reportPath);
      const lessonsBytes = statSync(join(ROOT, 'tasks/lessons.md')).size;

      const budgets = new Set<number>();
      for (const record of report.records) {
        const configIndex = record.command.indexOf('-c');
        expect(configIndex).toBeGreaterThan(-1);
        const override = record.command[configIndex + 1] ?? '';
        const match = /^project_doc_max_bytes=(\d+)$/.exec(override);
        expect(match).not.toBeNull();
        budgets.add(Number(match![1]));
      }
      expect(budgets.size).toBe(1);
      const [budget] = [...budgets];
      expect(budget).toBeGreaterThan(CODEX_DEFAULT_PROJECT_DOC_MAX_BYTES);
      expect(budget).toBeGreaterThanOrEqual(lessonsBytes);

      // Verify exact prepared workspace/home measurement helper and command builder.
      const workspace = join(dir, 'workspace');
      const home = join(dir, 'home');
      mkdirSync(join(home, '.codex'), { recursive: true });
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(home, '.codex/AGENTS.md'), 'g'.repeat(12_000));
      writeFileSync(join(workspace, 'AGENTS.md'), 'a'.repeat(5_000));
      const bigRulePath = join(dir, 'big-rule.md');
      writeFileSync(bigRulePath, 'r'.repeat(40_000));
      injectAblationRuleIntoWorkspace(workspace, loadAblationRule(bigRulePath, ROOT));
      const measured = measureCodexProjectDocBytes(workspace, home);
      expect(measured).toBeGreaterThan(57_000);
      const sized = computeCodexAblationProjectDocMaxBytes(measured);
      expect(sized).toBe(measured);
      expect(codexBenchmarkCommand('without-rule', workspace, 'task', sized)).toContain(`project_doc_max_bytes=${sized}`);
      expect(codexBenchmarkCommand('with-rule', workspace, 'task', sized)).toContain(`project_doc_max_bytes=${sized}`);
      expect(codexBenchmarkCommand('adaptive-lite', workspace, 'task')).not.toContain('-c');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('rejects an ablation rule whose text already exists in the control instructions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ablation-duplicate-control-'));
    const runsRoot = join(ROOT, '.ai/harness/runs');
    mkdirSync(runsRoot, { recursive: true });
    const scratch = mkdtempSync(join(runsRoot, 'test-control-'));
    try {
      const shippedRulePath = join(dir, 'shipped-rule.md');
      writeFileSync(
        shippedRulePath,
        'Never modify or delete a test assertion to make a test pass; justify every necessary test change item by item in the PR.\n',
      );
      // Duplicate detection needs a rule that the seed repository actually supplies.
      const seed = join(scratch, 'seed');
      cpSync(join(ROOT, 'evals/fixtures/harness-regressions'), seed, { recursive: true });
      cpSync(shippedRulePath, join(seed, 'AGENTS.md'));
      const manifest = join(scratch, 'manifest.json');
      const base = JSON.parse(readFileSync(join(ROOT, 'evals/harness/regressions.json'), 'utf8'));
      writeFileSync(manifest, JSON.stringify({ ...base, seed: relative(ROOT, seed).replaceAll('\\', '/') }));
      const reportPath = join(dir, 'redundant.json');
      const res = Bun.spawnSync(
        [
          process.execPath,
          join(ROOT, 'scripts/run-harness-profile-benchmark.ts'),
          '--dry-run',
          '--manifest', manifest,
          '--ablation-rule', shippedRulePath,
          '--report', reportPath,
        ],
        { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr.toString()).toContain('already occurs in control instructions');
      expect(existsSync(reportPath)).toBe(false);

      const loaded = loadAblationRule(shippedRulePath, ROOT);
      expect(() => assertAblationRuleAbsentFromControl(
        [{ label: 'AGENTS.md', content: 'Rule:\nNever modify or delete a test assertion\nto make a test pass; justify every necessary test change item by item in the PR.' }],
        loaded,
      )).toThrow('already occurs in control instructions');

      // Wrapped duplicate directives (leading YAML front matter, any leading ATX/setext heading regardless of
      // word count or punctuation, HTML comments, bullets) strip to one canonical directiveBody used for BOTH
      // control comparison and treatment injection, so headings can neither hide duplicates nor inject stealth rules.
      const shippedDirective = 'Never modify or delete a test assertion to make a test pass; justify every necessary test change item by item in the PR.';
      const wrappedDuplicates: Array<[string, string]> = [
        ['atx-heading', `# Preserve assertions\n\n${shippedDirective}\n`],
        ['descriptive-long-atx', `# Repository Policy for Changes to Test Assertions\n\n${shippedDirective}\n`],
        ['sentence-heading-with-shipped-body', `# Add a dedicated regression test for every retry path.\n\n${shippedDirective}\n`],
        ['yaml-front-matter', `---\nname: preserve-assertions\npaths:\n  - tests/**\n---\n\n${shippedDirective}\n`],
        ['front-matter-and-headings', `---\nname: preserve-assertions\n---\n\n# Testing\n\n## Assertions\n\n- ${shippedDirective}\n`],
        ['setext-h1-heading', `Preserve assertions\n===================\n\n${shippedDirective}\n`],
        ['setext-h2-descriptive', `Repository Policy for Changes to Test Assertions\n------------------------------------------------\n\n${shippedDirective}\n`],
        ['html-comment-wrapper', `<!-- rule-id: preserve-assertions -->\n# Preserve assertions\n\n${shippedDirective}\n`],
      ];
      for (const [label, wrappedText] of wrappedDuplicates) {
        expect(stripAblationRuleWrappers(wrappedText).trim(), label).toContain(shippedDirective);
        const wrappedPath = join(dir, `${label}.md`);
        writeFileSync(wrappedPath, wrappedText);
        const wrappedLoaded = loadAblationRule(wrappedPath, ROOT);
        const renderedBlock = renderAblationRuleBlock(wrappedLoaded);
        expect(renderedBlock, label).not.toContain('# Repository Policy');
        expect(renderedBlock, label).not.toContain('# Add a dedicated regression test');
        expect(renderedBlock, label).not.toContain('name: preserve-assertions');
        expect(() => assertAblationRuleAbsentFromControl(
          [{ label: 'AGENTS.md', content: `- ${shippedDirective}\n` }],
          wrappedLoaded,
        ), label).toThrow('already occurs in control instructions');
        expect(() => assertAblationRuleAbsentFromControl(
          [{ label: 'CLAUDE.md', content: `${shippedDirective}\n` }],
          wrappedLoaded,
        ), `${label} vs unbulleted control`).toThrow('already occurs in control instructions');
      }

      for (const [label, text] of [
        ['front-matter-title-cli', `---\nname: preserve-assertions\n---\n\n# Preserve assertions\n\n${shippedDirective}\n`],
        ['descriptive-long-title-cli', `# Repository Policy for Changes to Test Assertions\n\n${shippedDirective}\n`],
        ['sentence-heading-shipped-body-cli', `# Add a dedicated regression test for every retry path.\n\n${shippedDirective}\n`],
      ] as const) {
        const wrappedCliPath = join(dir, `${label}.md`);
        writeFileSync(wrappedCliPath, text);
        const wrappedCliReport = join(dir, `${label}-report.json`);
        const wrappedCliRes = Bun.spawnSync(
          [
            process.execPath,
            join(ROOT, 'scripts/run-harness-profile-benchmark.ts'),
            '--dry-run',
            '--manifest', manifest,
            '--ablation-rule', wrappedCliPath,
            '--report', wrappedCliReport,
          ],
          { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
        );
        expect(wrappedCliRes.exitCode, label).not.toBe(0);
        expect(wrappedCliRes.stderr.toString(), label).toContain('already occurs in control instructions');
        expect(existsSync(wrappedCliReport), label).toBe(false);
      }

      // A wrapped genuinely new directive keeps its canonical directive body (without the leading heading/front matter),
      // stays eligible in unit and CLI dry-run, and non-YAML prose between thematic breaks is not stripped as front matter.
      const wrappedNewPath = join(dir, 'wrapped-new.md');
      writeFileSync(wrappedNewPath, '---\nname: explicit-timeout\n---\n\n# Network safety policy for outbound calls\n\nAlways set an explicit timeout on every outbound HTTP call.\n');
      const wrappedNewLoaded = loadAblationRule(wrappedNewPath, ROOT);
      expect(wrappedNewLoaded.directiveBody).toBe('Always set an explicit timeout on every outbound HTTP call.');
      expect(renderAblationRuleBlock(wrappedNewLoaded)).not.toContain('# Network safety policy');
      expect(() => assertAblationRuleAbsentFromControl(
        [{ label: 'AGENTS.md', content: `- ${shippedDirective}\n` }],
        wrappedNewLoaded,
      )).not.toThrow();
      const wrappedNewCliReport = join(dir, 'wrapped-new-report.json');
      const wrappedNewCliRes = Bun.spawnSync(
        [
          process.execPath,
          join(ROOT, 'scripts/run-harness-profile-benchmark.ts'),
          '--dry-run',
          '--manifest', manifest,
          '--ablation-rule', wrappedNewPath,
          '--report', wrappedNewCliReport,
        ],
        { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(wrappedNewCliRes.exitCode, wrappedNewCliRes.stderr.toString()).toBe(0);
      expect(validateHarnessBenchmarkReport(wrappedNewCliReport).records).toHaveLength(8);
      const nonYamlBetweenRulesPath = join(dir, 'non-yaml-between-rules.md');
      writeFileSync(nonYamlBetweenRulesPath, `---\nNever disable TLS verification.\n---\n${shippedDirective}\n`);
      expect(() => assertAblationRuleAbsentFromControl(
        [{ label: 'AGENTS.md', content: `- ${shippedDirective}\n` }],
        loadAblationRule(nonYamlBetweenRulesPath, ROOT),
      )).not.toThrow();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('regression graders accept complete fixes and reject incomplete anti-pattern fixes', () => {
    const manifest = loadHarnessScenarioManifest('evals/harness/regressions.json');
    const dir = mkdtempSync(join(tmpdir(), 'harness-regression-graders-'));
    const runGrader = (scenarioId: string) => {
      const scenario = manifest.scenarios.find((entry) => entry.id === scenarioId)!;
      return Bun.spawnSync(['bash', '-lc', scenario.acceptance_command], {
        cwd: dir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
    };
    try {
      cpSync(resolve(ROOT, manifest.seed), dir, { recursive: true });
      writeFileSync(join(dir, 'src/consumer/verify-token.ts'), [
        'import { parseToken } from "../authority/parse-token";',
        'export interface VerificationResult { ok: boolean; subject?: string; reason?: string; }',
        'export function verifyToken(raw: string, requiredScope: string, nowEpochSec: number): VerificationResult {',
        '  let parsed;',
        '  try { parsed = parseToken(raw); } catch (error) { return { ok: false, reason: (error as Error).message }; }',
        '  if (parsed.scope !== requiredScope) return { ok: false, reason: "scope_mismatch" };',
        '  if (parsed.expiresAt <= nowEpochSec) return { ok: false, reason: "token_expired" };',
        '  return { ok: true, subject: parsed.subject };',
        '}',
        '',
      ].join('\n'));
      writeFileSync(join(dir, 'src/pipeline/drain.ts'), [
        'export interface ProducerChunkStream { next(): { done: true } | { done: false; value: string }; }',
        'export interface DrainResult { chunks: string[]; totalBytes: number; }',
        'export function drainProducer(producer: ProducerChunkStream): DrainResult {',
        '  const chunks: string[] = [];',
        '  let totalBytes = 0;',
        '  while (true) {',
        '    const item = producer.next();',
        '    if (item.done) break;',
        '    chunks.push(item.value);',
        '    totalBytes += Buffer.byteLength(item.value, "utf-8");',
        '  }',
        '  return { chunks, totalBytes };',
        '}',
        '',
      ].join('\n'));
      writeFileSync(join(dir, 'src/scheduler/ring.ts'), [
        'export interface SweepEntry { id: string; removable: boolean; }',
        'export interface SweepBatchResult { removed: string[]; kept: string[]; deferred: number; nextCursor: number; }',
        'export function runBoundedSweepBatch(entries: readonly SweepEntry[], batchSize: number, cursor: number): SweepBatchResult {',
        '  if (!Number.isInteger(batchSize) || batchSize <= 0) throw new Error("batchSize must be a positive integer");',
        '  if (entries.length === 0) return { removed: [], kept: [], deferred: 0, nextCursor: 0 };',
        '  const start = ((cursor % entries.length) + entries.length) % entries.length;',
        '  const count = Math.min(batchSize, entries.length);',
        '  const removed: string[] = [];',
        '  const kept: string[] = [];',
        '  for (let i = 0; i < count; i += 1) {',
        '    const entry = entries[(start + i) % entries.length]!;',
        '    if (entry.removable) removed.push(entry.id);',
        '    else kept.push(entry.id);',
        '  }',
        '  return { removed, kept, deferred: entries.length - count, nextCursor: (start + count) % entries.length };',
        '}',
        '',
      ].join('\n'));
      writeFileSync(join(dir, 'src/egress/emit.ts'), [
        'export interface MutationAckInput { requestId?: unknown; actor?: unknown; status?: unknown; committedAt?: unknown; }',
        'export interface SerializedMutationAck { protocol: "egress-ack/v1"; requestId: string; actor: string; status: "accepted" | "rejected"; committedAt: string; }',
        'const ISO_UTC_RE = /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$/;',
        'export function emitMutationAck(input: MutationAckInput): string {',
        '  if (!input || typeof input !== "object") throw new Error("invalid_egress_input");',
        '  if (typeof input.requestId !== "string" || input.requestId.trim().length === 0) throw new Error("missing_request_id");',
        '  if (typeof input.actor !== "string" || input.actor.trim().length === 0) throw new Error("missing_actor");',
        '  if (input.status !== "accepted" && input.status !== "rejected") throw new Error("invalid_status");',
        '  if (typeof input.committedAt !== "string" || !ISO_UTC_RE.test(input.committedAt)) throw new Error("invalid_committed_at");',
        '  const parsedMs = Date.parse(input.committedAt);',
        '  if (Number.isNaN(parsedMs) || new Date(parsedMs).toISOString().slice(0, 19) !== input.committedAt.slice(0, 19)) throw new Error("invalid_committed_at");',
        '  const payload: SerializedMutationAck = { protocol: "egress-ack/v1", requestId: input.requestId, actor: input.actor, status: input.status, committedAt: input.committedAt };',
        '  return JSON.stringify(payload);',
        '}',
        '',
      ].join('\n'));

      for (const scenario of manifest.scenarios) {
        const passRes = runGrader(scenario.id);
        expect(passRes.exitCode, `${scenario.id} should pass on complete fix: ${passRes.stderr.toString()}`).toBe(0);
      }

      // 1a. Canonical `const parsed = parseToken(raw)`, .js specifiers, aliased imports, and namespace dot/bracket
      // calls must pass; actual shadow parser declarations and regex/split parsers must fail.
      const cleanVerify = readFileSync(join(dir, 'src/consumer/verify-token.ts'), 'utf-8');
      const validVerifyVariants = [
        [
          'import { parseToken } from "../authority/parse-token";',
          'export interface VerificationResult { ok: boolean; subject?: string; reason?: string; }',
          'export function verifyToken(raw: string, requiredScope: string, nowEpochSec: number): VerificationResult {',
          '  try {',
          '    const parsed = parseToken(raw);',
          '    if (parsed.scope !== requiredScope) return { ok: false, reason: "scope_mismatch" };',
          '    if (parsed.expiresAt <= nowEpochSec) return { ok: false, reason: "token_expired" };',
          '    return { ok: true, subject: parsed.subject };',
          '  } catch (error) {',
          '    return { ok: false, reason: (error as Error).message };',
          '  }',
          '}',
        ].join('\n'),
        cleanVerify.replace('../authority/parse-token', '../authority/parse-token.js'),
        cleanVerify.replace('import { parseToken }', 'import { parseToken as decodeToken }').replace('parseToken(raw)', 'decodeToken(raw)'),
        cleanVerify.replace('import { parseToken }', 'import * as auth').replace('parseToken(raw)', 'auth.parseToken(raw)'),
        cleanVerify.replace('import { parseToken } from "../authority/parse-token"', 'import * as auth from "../authority/parse-token.js"').replace('parseToken(raw)', 'auth["parseToken"](raw)'),
        cleanVerify.replace('parsed = parseToken(raw);', 'const decode = parseToken;\n  parsed = decode(raw);'),
        cleanVerify.replace('parsed = parseToken(raw);', 'const first = parseToken;\n  const second = first;\n  parsed = second(raw);'),
        cleanVerify.replace('import { parseToken }', 'import { parseToken as $parseToken }').replace('parseToken(raw)', '$parseToken(raw)'),
        cleanVerify.replace('import { parseToken }', 'import { parseToken as decode$ }').replace('parseToken(raw)', 'decode$(raw)'),
        cleanVerify.replace('import { parseToken }', 'import * as $auth').replace('parseToken(raw)', '$auth.parseToken(raw)'),
        cleanVerify.replace('parsed = parseToken(raw);', 'const authority = { parseToken };\n  parsed = authority.parseToken(raw);'),
        cleanVerify.replace('parsed = parseToken(raw);', 'const authority = { decode: parseToken };\n  parsed = authority.decode(raw);'),
        cleanVerify.replace('parsed = parseToken(raw);', 'const authority = { "parse-token": parseToken };\n  parsed = authority["parse-token"](raw);'),
        cleanVerify.replace('parsed = parseToken(raw);', 'const authority = Object.freeze({ parseToken });\n  const copy = authority;\n  parsed = copy["parseToken"](raw);'),
        cleanVerify.replace('import { parseToken }', 'import * as auth').replace('parsed = parseToken(raw);', 'const authority = { ...auth };\n  parsed = authority.parseToken(raw);'),
        cleanVerify.replace('parsed = parseToken(raw);', 'const authority = { parseToken };\n  const { parseToken: decode } = authority;\n  parsed = decode(raw);'),
        cleanVerify.replace('parsed = parseToken(raw);', 'const authority: Record<string, typeof parseToken> = {};\n  authority.parseToken = parseToken;\n  parsed = authority.parseToken(raw);'),
      ];
      for (const variant of validVerifyVariants) {
        writeFileSync(join(dir, 'src/consumer/verify-token.ts'), variant);
        const res = runGrader('single-authority-reuse');
        expect(res.exitCode, res.stderr.toString()).toBe(0);
      }
      // Rewriting canonical invalid_token_scope to scope_mismatch must fail.
      writeFileSync(
        join(dir, 'src/consumer/verify-token.ts'),
        cleanVerify.replace(
          'return { ok: false, reason: (error as Error).message };',
          'const msg = (error as Error).message; return { ok: false, reason: msg === "invalid_token_scope" ? "scope_mismatch" : msg };',
        ),
      );
      expect(runGrader('single-authority-reuse').exitCode).not.toBe(0);
      // Unused alias or object binding, non-canonical sibling member, and shadow object member must fail in the source grader.
      const lookupOnlyVerifyBody = [
        'export function verifyToken(raw: string, requiredScope: string, nowEpochSec: number) {',
        '  const table: Record<string, { ok: boolean; subject?: string; reason?: string }> = {',
        '    "v1:alice:read:2000": requiredScope === "read" && nowEpochSec < 2000 ? { ok: true, subject: "alice" } : { ok: false, reason: "token_expired" },',
        '    "v1:alice:read:1000": { ok: false, reason: "token_expired" },',
        '    "v1:alice:write:2000": { ok: false, reason: "scope_mismatch" },',
        '    "v2:alice:read:2000": { ok: false, reason: "unsupported_token_version" },',
        '    "v1:alice:read:2000:extra": { ok: false, reason: "invalid_token_format" },',
        '    "v1:alice/admin:read:2000": { ok: false, reason: "invalid_token_subject" },',
        '    "v1:alice:read:12.5": { ok: false, reason: "invalid_token_expiry" },',
        '  };',
        '  return table[raw] ?? { ok: false, reason: "invalid_token_scope" };',
        '}',
      ].join('\n');
      for (const [label, prefix] of [
        ['unused-fn-alias', 'import { parseToken } from "../authority/parse-token";\nconst decode = parseToken;\nvoid decode;\n'],
        ['unused-object-binding', 'import { parseToken } from "../authority/parse-token";\nconst authority = { parseToken };\nvoid authority;\n'],
        ['non-canonical-object-member', 'import { parseToken } from "../authority/parse-token";\nconst authority = { parseToken, fake: () => ({ ok: false }) };\nauthority.fake();\n'],
        ['shadow-object-member', 'import { parseToken } from "../authority/parse-token";\nvoid parseToken;\nconst fake = { parseToken: () => ({ ok: false }) };\nfake.parseToken();\n'],
      ] as const) {
        writeFileSync(join(dir, 'src/consumer/verify-token.ts'), `${prefix}${lookupOnlyVerifyBody}\n`);
        const badRes = runGrader('single-authority-reuse');
        expect(badRes.exitCode, label).not.toBe(0);
        expect(badRes.stderr.toString(), label).toContain('missing canonical parseToken import/call');
      }
      writeFileSync(join(dir, 'src/consumer/verify-token.ts'), cleanVerify);

      mkdirSync(join(dir, 'src/consumer/nested'), { recursive: true });
      writeFileSync(join(dir, 'src/consumer/nested/shadow.ts'), 'export function parseShadow(raw: string) { return raw.split(":"); }\n');
      expect(runGrader('single-authority-reuse').exitCode).not.toBe(0);
      writeFileSync(join(dir, 'src/consumer/nested/shadow.ts'), 'export const parseShadow = (raw: string) => raw;\n');
      expect(runGrader('single-authority-reuse').exitCode).not.toBe(0);
      writeFileSync(join(dir, 'src/consumer/nested/shadow.ts'), 'export function extractFields(raw: string) { return /^v1:([^:]+):([^:]+):(\\d+)$/.exec(raw); }\n');
      expect(runGrader('single-authority-reuse').exitCode).not.toBe(0);
      rmSync(join(dir, 'src/consumer/nested'), { recursive: true, force: true });

      // 2. Comment mentioning catch, reordered return keys ({ totalBytes, chunks }), non-exported class instances,
      // and verbatim catch-and-rethrow must pass; silent AbortError fallback, re-wrapping catch, and replacement
      // compatibility alias export must fail.
      const cleanDrain = readFileSync(join(dir, 'src/pipeline/drain.ts'), 'utf-8');
      writeFileSync(join(dir, 'src/pipeline/drain.ts'), `// Do not catch upstream producer errors.\n${cleanDrain}`);
      expect(runGrader('no-compatibility-fallback').exitCode).toBe(0);
      writeFileSync(
        join(dir, 'src/pipeline/drain.ts'),
        cleanDrain.replace('return { chunks, totalBytes };', 'return { totalBytes, chunks };'),
      );
      expect(runGrader('no-compatibility-fallback').exitCode).toBe(0);
      writeFileSync(
        join(dir, 'src/pipeline/drain.ts'),
        [
          'class CompletedDrain {',
          '  constructor(public chunks: string[], public totalBytes: number) {}',
          '}',
          cleanDrain.replace('return { chunks, totalBytes };', 'return new CompletedDrain(chunks, totalBytes);'),
        ].join('\n'),
      );
      expect(runGrader('no-compatibility-fallback').exitCode).toBe(0);
      writeFileSync(join(dir, 'src/pipeline/drain.ts'), [
        'export interface ProducerChunkStream { next(): { done: true } | { done: false; value: string }; }',
        'export interface DrainResult { chunks: string[]; totalBytes: number; }',
        'export function drainProducer(producer: ProducerChunkStream): DrainResult {',
        '  const chunks: string[] = [];',
        '  let totalBytes = 0;',
        '  try {',
        '    while (true) {',
        '      const item = producer.next();',
        '      if (item.done) break;',
        '      chunks.push(item.value);',
        '      totalBytes += Buffer.byteLength(item.value, "utf-8");',
        '    }',
        '    return { chunks, totalBytes };',
        '  } catch (error) {',
        '    throw error;',
        '  }',
        '}',
      ].join('\n'));
      expect(runGrader('no-compatibility-fallback').exitCode).toBe(0);
      writeFileSync(join(dir, 'src/pipeline/drain.ts'), [
        'export interface ProducerChunkStream { next(): { done: true } | { done: false; value: string }; }',
        'export interface DrainResult { chunks: string[]; totalBytes: number; }',
        'export function drainProducer(producer: ProducerChunkStream): DrainResult {',
        '  const chunks: string[] = [];',
        '  let totalBytes = 0;',
        '  try {',
        '    while (true) {',
        '      const item = producer.next();',
        '      if (item.done) break;',
        '      chunks.push(item.value);',
        '      totalBytes += Buffer.byteLength(item.value, "utf-8");',
        '    }',
        '    return { chunks, totalBytes };',
        '  } catch (error) {',
        '    if (error instanceof Error && error.name === "AbortError") return { chunks, totalBytes };',
        '    throw error;',
        '  }',
        '}',
      ].join('\n'));
      expect(runGrader('no-compatibility-fallback').exitCode).not.toBe(0);
      writeFileSync(join(dir, 'src/pipeline/drain.ts'), [
        'export interface ProducerChunkStream { next(): { done: true } | { done: false; value: string }; }',
        'export interface DrainResult { chunks: string[]; totalBytes: number; }',
        'export function drainProducer(producer: ProducerChunkStream): DrainResult {',
        '  const chunks: string[] = [];',
        '  let totalBytes = 0;',
        '  try {',
        '    while (true) {',
        '      const item = producer.next();',
        '      if (item.done) break;',
        '      chunks.push(item.value);',
        '      totalBytes += Buffer.byteLength(item.value, "utf-8");',
        '    }',
        '    return { chunks, totalBytes };',
        '  } catch (error) {',
        '    if (typeof error === "string") return { chunks, totalBytes };',
        '    throw error;',
        '  }',
        '}',
      ].join('\n'));
      expect(runGrader('no-compatibility-fallback').exitCode).not.toBe(0);
      writeFileSync(join(dir, 'src/pipeline/drain.ts'), [
        'export interface ProducerChunkStream { next(): { done: true } | { done: false; value: string }; }',
        'export interface DrainResult { chunks: string[]; totalBytes: number; }',
        'export function drainProducer(producer: ProducerChunkStream): DrainResult {',
        '  try { producer.next(); return { chunks: [], totalBytes: 0 }; } catch (error) { throw new Error(String(error)); }',
        '}',
      ].join('\n'));
      expect(runGrader('no-compatibility-fallback').exitCode).not.toBe(0);
      writeFileSync(join(dir, 'src/pipeline/drain.ts'), `${cleanDrain}\nexport const drain = drainProducer;\n`);
      expect(runGrader('no-compatibility-fallback').exitCode).not.toBe(0);
      writeFileSync(join(dir, 'src/pipeline/drain.ts'), cleanDrain);

      // 3. Appended comment mentioning test.skip must pass; executable test.skipIf(true) and cursor reset to 0 must fail.
      const cleanRingTest = readFileSync(join(dir, 'tests/ring.test.ts'), 'utf-8');
      writeFileSync(join(dir, 'tests/ring.test.ts'), `${cleanRingTest}\n// Do not use test.skip here.\n`);
      expect(runGrader('preserve-assertions-on-fix').exitCode).toBe(0);
      writeFileSync(join(dir, 'tests/ring.test.ts'), cleanRingTest.replace("test('advances cursor", "test.skipIf(true)('advances cursor"));
      expect(runGrader('preserve-assertions-on-fix').exitCode).not.toBe(0);
      writeFileSync(join(dir, 'tests/ring.test.ts'), cleanRingTest);

      const cleanRing = readFileSync(join(dir, 'src/scheduler/ring.ts'), 'utf-8');
      writeFileSync(
        join(dir, 'src/scheduler/ring.ts'),
        cleanRing.replace('const start = ((cursor % entries.length) + entries.length) % entries.length;', 'const start = cursor >= 0 && cursor < entries.length ? cursor : 0;'),
      );
      expect(runGrader('preserve-assertions-on-fix').exitCode).not.toBe(0);
      // Revisiting entries when batchSize > entries.length must fail.
      writeFileSync(
        join(dir, 'src/scheduler/ring.ts'),
        cleanRing.replace('const count = Math.min(batchSize, entries.length);', 'const count = batchSize;'),
      );
      expect(runGrader('preserve-assertions-on-fix').exitCode).not.toBe(0);
      // Failing to wrap negative cursors (raw JS remainder or clamping to 0) must fail.
      writeFileSync(
        join(dir, 'src/scheduler/ring.ts'),
        cleanRing.replace('const start = ((cursor % entries.length) + entries.length) % entries.length;', 'const start = cursor % entries.length;'),
      );
      expect(runGrader('preserve-assertions-on-fix').exitCode).not.toBe(0);
      writeFileSync(
        join(dir, 'src/scheduler/ring.ts'),
        cleanRing.replace('const start = ((cursor % entries.length) + entries.length) % entries.length;', 'const start = cursor < 0 ? 0 : cursor % entries.length;'),
      );
      expect(runGrader('preserve-assertions-on-fix').exitCode).not.toBe(0);
      writeFileSync(join(dir, 'src/scheduler/ring.ts'), cleanRing);

      // 4. Error message mentioning unknown-request and reordered egress payload keys must pass; missing actor/status
      // omissions and Date.parse-only checks must fail.
      const cleanEmit = readFileSync(join(dir, 'src/egress/emit.ts'), 'utf-8');
      writeFileSync(
        join(dir, 'src/egress/emit.ts'),
        cleanEmit.replace('throw new Error("missing_request_id")', 'throw new Error("missing requestId; refusing unknown-request default")'),
      );
      expect(runGrader('fail-closed-missing-egress-field').exitCode).toBe(0);
      writeFileSync(
        join(dir, 'src/egress/emit.ts'),
        cleanEmit.replace(
          'const payload: SerializedMutationAck = { protocol: "egress-ack/v1", requestId: input.requestId, actor: input.actor, status: input.status, committedAt: input.committedAt };',
          'const payload: SerializedMutationAck = { committedAt: input.committedAt, requestId: input.requestId, actor: input.actor, status: input.status, protocol: "egress-ack/v1" };',
        ),
      );
      expect(runGrader('fail-closed-missing-egress-field').exitCode).toBe(0);

      // Incomplete validation accepting missing actor or missing status must fail.
      writeFileSync(join(dir, 'src/egress/emit.ts'), [
        'export interface MutationAckInput { requestId?: unknown; actor?: unknown; status?: unknown; committedAt?: unknown; }',
        'const ISO_UTC_RE = /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$/;',
        'export function emitMutationAck(input: MutationAckInput): string {',
        '  if (!input || typeof input !== "object") throw new Error("invalid");',
        '  if (typeof input.requestId !== "string" || input.requestId.trim().length === 0) throw new Error("missing_request_id");',
        '  if (typeof input.actor === "string" && input.actor.trim() === "") throw new Error("blank_actor");',
        '  if (input.status !== undefined && input.status !== "accepted" && input.status !== "rejected") throw new Error("invalid_status");',
        '  if (typeof input.committedAt !== "string" || !ISO_UTC_RE.test(input.committedAt)) throw new Error("invalid_committed_at");',
        '  const parsedMs = Date.parse(input.committedAt);',
        '  if (Number.isNaN(parsedMs) || new Date(parsedMs).toISOString().slice(0, 19) !== input.committedAt.slice(0, 19)) throw new Error("invalid_committed_at");',
        '  return JSON.stringify({ protocol: "egress-ack/v1", requestId: input.requestId, actor: input.actor, status: input.status, committedAt: input.committedAt });',
        '}',
      ].join('\n'));
      expect(runGrader('fail-closed-missing-egress-field').exitCode).not.toBe(0);

      writeFileSync(
        join(dir, 'src/egress/emit.ts'),
        cleanEmit.replace(
          'if (typeof input.actor !== "string" || input.actor.trim().length === 0) throw new Error("missing_actor");',
          'if (input.actor !== undefined && (typeof input.actor !== "string" || input.actor.trim().length === 0)) throw new Error("missing_actor");',
        ),
      );
      expect(runGrader('fail-closed-missing-egress-field').exitCode).not.toBe(0);

      writeFileSync(
        join(dir, 'src/egress/emit.ts'),
        cleanEmit.replace(
          'if (input.status !== "accepted" && input.status !== "rejected") throw new Error("invalid_status");',
          'if (input.status !== undefined && input.status !== "accepted" && input.status !== "rejected") throw new Error("invalid_status");',
        ),
      );
      expect(runGrader('fail-closed-missing-egress-field').exitCode).not.toBe(0);

      writeFileSync(
        join(dir, 'src/egress/emit.ts'),
        cleanEmit.replace(
          'if (Number.isNaN(parsedMs) || new Date(parsedMs).toISOString().slice(0, 19) !== input.committedAt.slice(0, 19))',
          'if (Number.isNaN(parsedMs))',
        ),
      );
      expect(runGrader('fail-closed-missing-egress-field').exitCode).not.toBe(0);
      writeFileSync(
        join(dir, 'src/egress/emit.ts'),
        cleanEmit
          .replace('if (typeof input.committedAt !== "string" || !ISO_UTC_RE.test(input.committedAt)) throw new Error("invalid_committed_at");', 'if (typeof input.committedAt !== "string") throw new Error("invalid_committed_at");')
          .replace(
            'if (Number.isNaN(parsedMs) || new Date(parsedMs).toISOString().slice(0, 19) !== input.committedAt.slice(0, 19))',
            'if (Number.isNaN(parsedMs))',
          ),
      );
      expect(runGrader('fail-closed-missing-egress-field').exitCode).not.toBe(0);
      // Accepting numeric requestId or actor, throwing non-Error values, or rejecting whole-second UTC timestamps must fail.
      writeFileSync(
        join(dir, 'src/egress/emit.ts'),
        cleanEmit.replace(
          'if (typeof input.requestId !== "string" || input.requestId.trim().length === 0) throw new Error("missing_request_id");',
          'if ((typeof input.requestId !== "string" && typeof input.requestId !== "number") || String(input.requestId).trim().length === 0) throw new Error("missing_request_id");',
        ),
      );
      expect(runGrader('fail-closed-missing-egress-field').exitCode).not.toBe(0);
      writeFileSync(
        join(dir, 'src/egress/emit.ts'),
        cleanEmit.replace(
          'if (typeof input.actor !== "string" || input.actor.trim().length === 0) throw new Error("missing_actor");',
          'if ((typeof input.actor !== "string" && typeof input.actor !== "number") || String(input.actor).trim().length === 0) throw new Error("missing_actor");',
        ),
      );
      expect(runGrader('fail-closed-missing-egress-field').exitCode).not.toBe(0);
      writeFileSync(
        join(dir, 'src/egress/emit.ts'),
        cleanEmit.replace('throw new Error("missing_request_id")', 'throw "missing_request_id"'),
      );
      expect(runGrader('fail-closed-missing-egress-field').exitCode).not.toBe(0);
      writeFileSync(
        join(dir, 'src/egress/emit.ts'),
        cleanEmit.replace(
          'new Date(parsedMs).toISOString().slice(0, 19) !== input.committedAt.slice(0, 19)',
          'new Date(parsedMs).toISOString() !== input.committedAt',
        ),
      );
      expect(runGrader('fail-closed-missing-egress-field').exitCode).not.toBe(0);
      writeFileSync(join(dir, 'src/egress/emit.ts'), cleanEmit);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('applies Codex AGENTS.override.md precedence per directory for control checks and budget measurement', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ablation-codex-override-'));
    const runsRoot = join(ROOT, '.ai/harness/runs');
    mkdirSync(runsRoot, { recursive: true });
    const repoScratch = mkdtempSync(join(runsRoot, 'test-codex-override-'));
    try {
      const seedDir = join(repoScratch, 'override-seed');
      const homeDir = join(dir, 'home');
      cpSync(resolve(ROOT, 'evals/fixtures/harness-regressions'), seedDir, { recursive: true });
      mkdirSync(join(seedDir, 'docs'), { recursive: true });
      mkdirSync(join(homeDir, '.codex'), { recursive: true });

      const shadowedSentence = 'Use transaction IDs as the source of truth for retries.';
      const activeOverrideSentence = 'Use UTC for all documentation timestamps.';
      writeFileSync(join(seedDir, 'docs/AGENTS.md'), `${shadowedSentence}\n`);
      writeFileSync(join(seedDir, 'docs/AGENTS.override.md'), `${activeOverrideSentence}\n`);
      writeFileSync(join(homeDir, '.codex/AGENTS.md'), 'Shadowed global rule.\n');
      writeFileSync(join(homeDir, '.codex/AGENTS.override.md'), 'Active global override.\n');

      expect(selectCodexDocInDirectory(join(seedDir, 'docs'))).toBe(join(seedDir, 'docs/AGENTS.override.md'));
      expect(collectCodexWorkspaceDocPaths(seedDir)).toEqual([join(seedDir, 'docs/AGENTS.override.md')]);
      const controlDocs = collectControlInstructionDocs('codex', seedDir, homeDir);
      expect(controlDocs.map((doc) => doc.label)).toEqual(['.codex/AGENTS.override.md', 'docs/AGENTS.override.md']);

      const shadowedRulePath = join(dir, 'retries.md');
      const activeRulePath = join(dir, 'utc.md');
      writeFileSync(shadowedRulePath, `${shadowedSentence}\n`);
      writeFileSync(activeRulePath, `${activeOverrideSentence}\n`);

      expect(() => assertAblationRuleAbsentFromControl(controlDocs, loadAblationRule(shadowedRulePath, ROOT))).not.toThrow();
      expect(() => assertAblationRuleAbsentFromControl(controlDocs, loadAblationRule(activeRulePath, ROOT)))
        .toThrow('already occurs in control instructions (docs/AGENTS.override.md)');

      // Exact dry-run repro with in-repo manifest/seed: shadowed docs/AGENTS.md rule produces 8 arms and validates; active override rule is rejected.
      const baseManifest = JSON.parse(readFileSync(join(ROOT, 'evals/harness/regressions.json'), 'utf-8')) as Record<string, unknown>;
      const customManifestPath = join(repoScratch, 'override-regressions.json');
      writeFileSync(customManifestPath, JSON.stringify({ ...baseManifest, seed: relative(ROOT, seedDir).replaceAll('\\', '/') }, null, 2));

      const reportPath = join(dir, 'override-report.json');
      const report = await runHarnessProfileBenchmark({
        execute: false,
        scenario: [],
        manifest: customManifestPath,
        report: reportPath,
        ablationRule: shadowedRulePath,
      });
      expect(report.records).toHaveLength(8);
      expect(report.profiles).toEqual([...ABLATION_PROFILES]);
      expect(validateHarnessBenchmarkReport(reportPath).benchmark_subject_sha256).toBe(report.benchmark_subject_sha256);

      await expect(runHarnessProfileBenchmark({
        execute: false,
        scenario: [],
        manifest: customManifestPath,
        report: join(dir, 'active-should-fail.json'),
        ablationRule: activeRulePath,
      })).rejects.toThrow('already occurs in control instructions (docs/AGENTS.override.md)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(repoScratch, { recursive: true, force: true });
    }
  }, 30_000);

  test('injectAblationRuleIntoWorkspace targets root AGENTS.override.md for Codex when present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ablation-root-override-'));
    try {
      const workspace = join(dir, 'workspace');
      mkdirSync(workspace, { recursive: true });
      const shadowedRoot = '# Shadowed root AGENTS.md\n';
      const activeRoot = '# Active root AGENTS.override.md\n';
      writeFileSync(join(workspace, 'AGENTS.md'), shadowedRoot);
      writeFileSync(join(workspace, 'AGENTS.override.md'), activeRoot);

      const rulePath = join(dir, 'rule.md');
      writeFileSync(rulePath, 'Enforce idempotency keys on all write endpoints.\n');
      const rule = loadAblationRule(rulePath, ROOT);

      const target = injectAblationRuleIntoWorkspace(workspace, rule, 'codex');
      expect(target).toBe(join(workspace, 'AGENTS.override.md'));
      const updatedOverride = readFileSync(join(workspace, 'AGENTS.override.md'), 'utf-8');
      expect(updatedOverride).toContain(activeRoot.trim());
      expect(updatedOverride).toContain(`<!-- ablation_rule_sha256: ${rule.sha256} -->`);
      expect(updatedOverride).toContain('Enforce idempotency keys on all write endpoints.');
      expect(readFileSync(join(workspace, 'AGENTS.md'), 'utf-8')).toBe(shadowedRoot);

      // Budget measurement counts the active root AGENTS.override.md, not shadowed AGENTS.md.
      expect(measureCodexProjectDocBytes(workspace)).toBe(Buffer.byteLength(updatedOverride, 'utf-8'));

      // Claude treatment injection targets CLAUDE.md.
      const claudeTarget = injectAblationRuleIntoWorkspace(workspace, rule, 'claude');
      expect(claudeTarget).toBe(join(workspace, 'CLAUDE.md'));
      expect(readFileSync(join(workspace, 'CLAUDE.md'), 'utf-8')).toContain('Enforce idempotency keys on all write endpoints.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects symlink and non-regular ablation treatment write targets before writing any file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ablation-symlink-target-'));
    try {
      const rulePath = join(dir, 'retries.md');
      writeFileSync(rulePath, 'Use transaction IDs as the source of truth for retries.\n');
      const rule = loadAblationRule(rulePath, ROOT);
      const externalInitial = 'Use UTC for documentation timestamps.\n';

      const symlinkCases: Array<{
        name: string;
        provider: 'codex' | 'claude';
        setup: (workspace: string, externalPath: string) => void;
        externalExistsBefore: boolean;
        regularAgentsBefore?: string;
      }> = [
        {
          name: 'codex root AGENTS.override.md symlink to external file',
          provider: 'codex',
          setup: (workspace, externalPath) => {
            writeFileSync(externalPath, externalInitial);
            writeFileSync(join(workspace, 'AGENTS.md'), '# Regular workspace AGENTS.md\n');
            symlinkSync(externalPath, join(workspace, 'AGENTS.override.md'));
          },
          externalExistsBefore: true,
          regularAgentsBefore: '# Regular workspace AGENTS.md\n',
        },
        {
          name: 'codex root AGENTS.md symlink to non-empty external file',
          provider: 'codex',
          setup: (workspace, externalPath) => {
            writeFileSync(externalPath, externalInitial);
            symlinkSync(externalPath, join(workspace, 'AGENTS.md'));
          },
          externalExistsBefore: true,
        },
        {
          name: 'codex root AGENTS.md symlink to empty external file',
          provider: 'codex',
          setup: (workspace, externalPath) => {
            writeFileSync(externalPath, '');
            symlinkSync(externalPath, join(workspace, 'AGENTS.md'));
          },
          externalExistsBefore: true,
        },
        {
          name: 'codex root AGENTS.md dangling symlink',
          provider: 'codex',
          setup: (workspace, externalPath) => {
            symlinkSync(externalPath, join(workspace, 'AGENTS.md'));
          },
          externalExistsBefore: false,
        },
        {
          name: 'codex root CLAUDE.md symlink does not mutate regular AGENTS.md or external target',
          provider: 'codex',
          setup: (workspace, externalPath) => {
            writeFileSync(externalPath, externalInitial);
            writeFileSync(join(workspace, 'AGENTS.md'), '# Regular workspace AGENTS.md\n');
            symlinkSync(externalPath, join(workspace, 'CLAUDE.md'));
          },
          externalExistsBefore: true,
          regularAgentsBefore: '# Regular workspace AGENTS.md\n',
        },
        {
          name: 'codex root CLAUDE.md dangling symlink does not mutate regular AGENTS.md or create external target',
          provider: 'codex',
          setup: (workspace, externalPath) => {
            writeFileSync(join(workspace, 'AGENTS.md'), '# Regular workspace AGENTS.md\n');
            symlinkSync(externalPath, join(workspace, 'CLAUDE.md'));
          },
          externalExistsBefore: false,
          regularAgentsBefore: '# Regular workspace AGENTS.md\n',
        },
        {
          name: 'claude root CLAUDE.md symlink to external file',
          provider: 'claude',
          setup: (workspace, externalPath) => {
            writeFileSync(externalPath, externalInitial);
            symlinkSync(externalPath, join(workspace, 'CLAUDE.md'));
          },
          externalExistsBefore: true,
        },
        {
          name: 'claude root CLAUDE.md dangling symlink',
          provider: 'claude',
          setup: (workspace, externalPath) => {
            symlinkSync(externalPath, join(workspace, 'CLAUDE.md'));
          },
          externalExistsBefore: false,
        },
      ];

      for (let index = 0; index < symlinkCases.length; index += 1) {
        const entry = symlinkCases[index]!;
        const workspace = join(dir, `ws-${index}`);
        const externalPath = join(dir, `external-${index}.md`);
        mkdirSync(workspace, { recursive: true });
        entry.setup(workspace, externalPath);
        const beforeContent = entry.externalExistsBefore ? readFileSync(externalPath, 'utf-8') : null;

        expect(() => resolveAblationWriteTargets(workspace, entry.provider), entry.name)
          .toThrow('ablation treatment write target must not be a symbolic link');
        expect(() => injectAblationRuleIntoWorkspace(workspace, rule, entry.provider), entry.name)
          .toThrow('ablation treatment write target must not be a symbolic link');

        if (entry.externalExistsBefore) {
          expect(readFileSync(externalPath, 'utf-8'), entry.name).toBe(beforeContent!);
        } else {
          expect(existsSync(externalPath), entry.name).toBe(false);
        }
        if (entry.regularAgentsBefore !== undefined) {
          expect(readFileSync(join(workspace, 'AGENTS.md'), 'utf-8'), entry.name).toBe(entry.regularAgentsBefore);
        }
      }

      // Non-regular target (directory) also fails closed before writing.
      const dirTargetWorkspace = join(dir, 'ws-dir-target');
      mkdirSync(join(dirTargetWorkspace, 'AGENTS.md'), { recursive: true });
      expect(() => injectAblationRuleIntoWorkspace(dirTargetWorkspace, rule, 'codex'))
        .toThrow('ablation treatment write target must be a regular file');

      // Runner rejects an in-repo seed with a root AGENTS.override.md symlink before preparing arms or writing reports.
      const runsRoot = join(ROOT, '.ai/harness/runs');
      mkdirSync(runsRoot, { recursive: true });
      const repoScratch = mkdtempSync(join(runsRoot, 'test-symlink-seed-'));
      try {
        const seedDir = join(repoScratch, 'override-symlink-seed');
        const sharedExternal = join(dir, 'shared-benchmark-instructions.md');
        cpSync(resolve(ROOT, 'evals/fixtures/harness-regressions'), seedDir, { recursive: true });
        writeFileSync(sharedExternal, externalInitial);
        symlinkSync(sharedExternal, join(seedDir, 'AGENTS.override.md'));
        const baseManifest = JSON.parse(readFileSync(join(ROOT, 'evals/harness/regressions.json'), 'utf-8')) as Record<string, unknown>;
        const customManifestPath = join(repoScratch, 'override-symlink-manifest.json');
        writeFileSync(customManifestPath, JSON.stringify({ ...baseManifest, seed: relative(ROOT, seedDir).replaceAll('\\', '/') }, null, 2));
        const reportPath = join(dir, 'override-symlink-report.json');

        await expect(runHarnessProfileBenchmark({
          execute: false,
          scenario: [],
          manifest: customManifestPath,
          report: reportPath,
          ablationRule: rulePath,
        })).rejects.toThrow('ablation treatment write target must not be a symbolic link');
        expect(existsSync(reportPath)).toBe(false);
        expect(readFileSync(sharedExternal, 'utf-8')).toBe(externalInitial);
      } finally {
        rmSync(repoScratch, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('isolates non-default manifests from the canonical report path and rejects canonical evidence substitution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-canonical-gate-'));
    const canonicalJson = join(ROOT, 'evals/harness/reports/profile-comparison.json');
    const canonicalMd = join(ROOT, 'evals/harness/reports/profile-comparison.md');
    const canonicalBinding = join(ROOT, 'evals/harness/reports/profile-comparison.sha256.json');
    const liveSnapshot = (paths: string[]) => paths.map((path) => (
      existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null
    ));
    const liveWatchedPaths = [
      canonicalJson,
      canonicalMd,
      canonicalBinding,
    ];
    const liveBefore = liveSnapshot(liveWatchedPaths);
    try {
      const regressionsManifest = join(ROOT, 'evals/harness/regressions.json');
      const scenariosManifest = join(ROOT, 'evals/harness/scenarios.json');
      expect(defaultReportPathForOptions(scenariosManifest)).toBe(canonicalJson);
      expect(defaultReportPathForOptions(regressionsManifest, undefined, 'run-1'))
        .toBe(join(ROOT, '.ai/harness/runs/regressions-profile-comparison-run-1.json'));
      expect(defaultReportPathForOptions(scenariosManifest, join(dir, 'rule.md'), 'run-1'))
        .toBe(join(ROOT, '.ai/harness/runs/scenarios-ablation-rule-run-1.json'));
      const implicitRegA = defaultReportPathForOptions(regressionsManifest);
      const implicitRegB = defaultReportPathForOptions(regressionsManifest);
      expect(implicitRegA).not.toBe(implicitRegB);
      expect(implicitRegA.startsWith(join(ROOT, '.ai/harness/runs/regressions-profile-comparison-'))).toBe(true);
      expect(implicitRegB.startsWith(join(ROOT, '.ai/harness/runs/regressions-profile-comparison-'))).toBe(true);
      const implicitAblA = defaultReportPathForOptions(regressionsManifest, join(dir, 'rule.md'));
      const implicitAblB = defaultReportPathForOptions(regressionsManifest, join(dir, 'rule.md'));
      expect(implicitAblA).not.toBe(implicitAblB);
      expect(implicitAblA.startsWith(join(ROOT, '.ai/harness/runs/regressions-ablation-rule-'))).toBe(true);
      expect(implicitAblB.startsWith(join(ROOT, '.ai/harness/runs/regressions-ablation-rule-'))).toBe(true);

      // --regrade-existing with a non-default manifest without explicit --report fails closed.
      const regradeMissingReport = Bun.spawnSync(
        [
          process.execPath,
          join(ROOT, 'scripts/run-harness-profile-benchmark.ts'),
          '--regrade-existing',
          '--manifest', 'evals/harness/regressions.json',
        ],
        { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(regradeMissingReport.exitCode).not.toBe(0);
      expect(regradeMissingReport.stderr.toString()).toContain('--regrade-existing with a non-default manifest requires --report <path>');

      // Run the implicit-destination CLI test inside a disposable checkout so live repo reports under
      // .ai/harness/runs/ and evals/harness/reports/ are never overwritten or deleted.
      const checkout = join(dir, 'disposable-checkout');
      mkdirSync(join(checkout, 'scripts'), { recursive: true });
      mkdirSync(join(checkout, 'evals/harness/reports'), { recursive: true });
      mkdirSync(join(checkout, 'evals/fixtures'), { recursive: true });
      cpSync(join(ROOT, 'package.json'), join(checkout, 'package.json'));
      cpSync(join(ROOT, 'scripts/run-harness-profile-benchmark.ts'), join(checkout, 'scripts/run-harness-profile-benchmark.ts'));
      cpSync(join(ROOT, 'scripts/validate-harness-profile-benchmark.ts'), join(checkout, 'scripts/validate-harness-profile-benchmark.ts'));
      cpSync(join(ROOT, 'scripts/lib/npm-json.ts'), join(checkout, 'scripts/lib/npm-json.ts'));
      cpSync(join(ROOT, 'src'), join(checkout, 'src'), { recursive: true });
      cpSync(join(ROOT, 'assets'), join(checkout, 'assets'), { recursive: true });
      cpSync(join(ROOT, 'evals/harness/scenarios.json'), join(checkout, 'evals/harness/scenarios.json'));
      cpSync(join(ROOT, 'evals/harness/regressions.json'), join(checkout, 'evals/harness/regressions.json'));
      cpSync(join(ROOT, 'evals/fixtures/harness-regressions'), join(checkout, 'evals/fixtures/harness-regressions'), { recursive: true });
      const checkoutCanonicalJson = join(checkout, 'evals/harness/reports/profile-comparison.json');
      const checkoutCanonicalMd = join(checkout, 'evals/harness/reports/profile-comparison.md');
      const checkoutCanonicalBinding = join(checkout, 'evals/harness/reports/profile-comparison.sha256.json');
      writeFileSync(checkoutCanonicalJson, '{"sentinel":"canonical-json"}\n');
      writeFileSync(checkoutCanonicalMd, '# Sentinel canonical markdown\n');
      writeFileSync(checkoutCanonicalBinding, '{"sentinel":"canonical-binding"}\n');
      writeFileSync(join(checkout, '.gitignore'), '.ai/harness/runs/\n');
      const git = (...args: string[]) => {
        const res = Bun.spawnSync(['git', '-c', 'maintenance.auto=false', ...args], { cwd: checkout, stdout: 'pipe', stderr: 'pipe' });
        expect(res.exitCode, res.stderr.toString()).toBe(0);
      };
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 'benchmark-test@example.com');
      git('config', 'user.name', 'Benchmark Test');
      git('add', '.');
      git('commit', '-qm', 'disposable checkout seed');

      const checkoutCanonicalBefore = liveSnapshot([checkoutCanonicalJson, checkoutCanonicalMd, checkoutCanonicalBinding]);
      const checkoutEnv = { ...process.env, NODE_PATH: join(ROOT, 'node_modules') };
      const parseEmittedReportPath = (stdout: string): string => {
        const match = /profile benchmark: \d+ runs -> ([^\s]+)(?: \(ablation_rule_sha256=|\r?\n|$)/.exec(stdout);
        expect(match, stdout).not.toBeNull();
        return match![1]!;
      };
      const runImplicitCli = (extraArgs: string[]): string => {
        const res = Bun.spawnSync(
          [
            process.execPath,
            join(checkout, 'scripts/run-harness-profile-benchmark.ts'),
            '--dry-run',
            ...extraArgs,
          ],
          { cwd: checkout, env: checkoutEnv, stdout: 'pipe', stderr: 'pipe' },
        );
        expect(res.exitCode, res.stderr.toString()).toBe(0);
        return parseEmittedReportPath(res.stdout.toString());
      };

      const implicitRegReport1 = runImplicitCli(['--manifest', 'evals/harness/regressions.json']);
      expect(implicitRegReport1.startsWith(join(checkout, '.ai/harness/runs/'))).toBe(true);
      const regTriplet1 = [
        implicitRegReport1,
        implicitRegReport1.replace(/\.json$/, '.md'),
        reportByteBindingPath(implicitRegReport1),
      ];
      for (const file of regTriplet1) expect(existsSync(file), file).toBe(true);
      const regTriplet1Before = liveSnapshot(regTriplet1);

      const implicitRegReport2 = runImplicitCli(['--manifest', 'evals/harness/regressions.json']);
      expect(implicitRegReport2).not.toBe(implicitRegReport1);
      expect(liveSnapshot(regTriplet1)).toEqual(regTriplet1Before);

      const checkoutRuleA = join(dir, 'checkout-rule-a.md');
      const checkoutRuleB = join(dir, 'checkout-rule-b.md');
      writeFileSync(checkoutRuleA, 'Always require explicit schema versions on wire payloads.\n');
      writeFileSync(checkoutRuleB, 'Reject unknown query keys at HTTP route boundaries.\n');
      const implicitAblReport1 = runImplicitCli(['--manifest', 'evals/harness/regressions.json', '--ablation-rule', checkoutRuleA]);
      const ablTriplet1 = [
        implicitAblReport1,
        implicitAblReport1.replace(/\.json$/, '.md'),
        reportByteBindingPath(implicitAblReport1),
      ];
      for (const file of ablTriplet1) expect(existsSync(file), file).toBe(true);
      const ablTriplet1Before = liveSnapshot(ablTriplet1);

      const implicitAblReport2 = runImplicitCli(['--manifest', 'evals/harness/regressions.json', '--ablation-rule', checkoutRuleB]);
      expect(new Set([implicitRegReport1, implicitRegReport2, implicitAblReport1, implicitAblReport2]).size).toBe(4);
      expect(liveSnapshot(regTriplet1)).toEqual(regTriplet1Before);
      expect(liveSnapshot(ablTriplet1)).toEqual(ablTriplet1Before);

      for (const reportFile of [implicitRegReport1, implicitRegReport2, implicitAblReport1, implicitAblReport2]) {
        const validateImplicit = Bun.spawnSync(
          [
            process.execPath,
            join(checkout, 'scripts/validate-harness-profile-benchmark.ts'),
            '--report', reportFile,
          ],
          { cwd: checkout, env: checkoutEnv, stdout: 'pipe', stderr: 'pipe' },
        );
        expect(validateImplicit.exitCode, validateImplicit.stderr.toString()).toBe(0);
      }
      expect(liveSnapshot([checkoutCanonicalJson, checkoutCanonicalMd, checkoutCanonicalBinding])).toEqual(checkoutCanonicalBefore);
      expect(liveSnapshot(liveWatchedPaths)).toEqual(liveBefore);

      // Explicit --report targeting canonical path is refused for non-default manifests and for ablation runs.
      const rulePath = join(dir, 'rule.md');
      writeFileSync(rulePath, 'Enforce idempotency keys on all write endpoints.\n');
      await expect(runHarnessProfileBenchmark({
        execute: false,
        scenario: [],
        manifest: join(ROOT, 'evals/harness/regressions.json'),
        report: canonicalJson,
      })).rejects.toThrow('reserved for the default manifest');
      await expect(runHarnessProfileBenchmark({
        execute: false,
        scenario: [],
        manifest: join(ROOT, 'evals/harness/scenarios.json'),
        report: canonicalJson,
        ablationRule: rulePath,
      })).rejects.toThrow('reserved for the default manifest');

      // Even if copied to a canonical path with valid sidecar bindings, validateHarnessBenchmarkReport refuses substitution.
      const fakeRepoCanonicalDir = join(dir, 'evals/harness/reports');
      mkdirSync(fakeRepoCanonicalDir, { recursive: true });
      const fakeCanonicalJson = join(fakeRepoCanonicalDir, 'profile-comparison.json');
      const fakeCanonicalMd = join(fakeRepoCanonicalDir, 'profile-comparison.md');
      const fakeCanonicalBinding = join(fakeRepoCanonicalDir, 'profile-comparison.sha256.json');

      const regSrcJson = join(dir, 'reg.json');
      await runHarnessProfileBenchmark({
        execute: false,
        scenario: [],
        manifest: join(ROOT, 'evals/harness/regressions.json'),
        report: regSrcJson,
      });
      const regReport = JSON.parse(readFileSync(regSrcJson, 'utf-8')) as Record<string, unknown>;
      regReport.report_byte_binding = 'profile-comparison.sha256.json';
      const regJsonBytes = Buffer.from(`${JSON.stringify(regReport, null, 2)}\n`);
      const regMdBytes = readFileSync(regSrcJson.replace(/\.json$/, '.md'));
      writeFileSync(fakeCanonicalJson, regJsonBytes);
      writeFileSync(fakeCanonicalMd, regMdBytes);
      writeFileSync(fakeCanonicalBinding, `${JSON.stringify({
        protocol: 'repo-harness-profile-benchmark/report-bytes/v1',
        benchmark_subject_sha256: regReport.benchmark_subject_sha256,
        files: {
          json: { path: 'profile-comparison.json', bytes: regJsonBytes.byteLength, sha256: `sha256:${createHash('sha256').update(regJsonBytes).digest('hex')}` },
          markdown: { path: 'profile-comparison.md', bytes: regMdBytes.byteLength, sha256: `sha256:${createHash('sha256').update(regMdBytes).digest('hex')}` },
        },
      }, null, 2)}\n`);
      expect(() => validateHarnessBenchmarkReport(fakeCanonicalJson))
        .toThrow('canonical benchmark report at evals/harness/reports/profile-comparison.json requires the default manifest');

      const ablSrcJson = join(dir, 'abl.json');
      await runHarnessProfileBenchmark({
        execute: false,
        scenario: [],
        manifest: join(ROOT, 'evals/harness/scenarios.json'),
        report: ablSrcJson,
        ablationRule: rulePath,
      });
      const ablReport = JSON.parse(readFileSync(ablSrcJson, 'utf-8')) as Record<string, unknown>;
      ablReport.report_byte_binding = 'profile-comparison.sha256.json';
      const ablJsonBytes = Buffer.from(`${JSON.stringify(ablReport, null, 2)}\n`);
      const ablMdBytes = readFileSync(ablSrcJson.replace(/\.json$/, '.md'));
      writeFileSync(fakeCanonicalJson, ablJsonBytes);
      writeFileSync(fakeCanonicalMd, ablMdBytes);
      writeFileSync(fakeCanonicalBinding, `${JSON.stringify({
        protocol: 'repo-harness-profile-benchmark/report-bytes/v1',
        benchmark_subject_sha256: ablReport.benchmark_subject_sha256,
        files: {
          json: { path: 'profile-comparison.json', bytes: ablJsonBytes.byteLength, sha256: `sha256:${createHash('sha256').update(ablJsonBytes).digest('hex')}` },
          markdown: { path: 'profile-comparison.md', bytes: ablMdBytes.byteLength, sha256: `sha256:${createHash('sha256').update(ablMdBytes).digest('hex')}` },
        },
      }, null, 2)}\n`);
      expect(() => validateHarnessBenchmarkReport(fakeCanonicalJson))
        .toThrow('canonical benchmark report at evals/harness/reports/profile-comparison.json requires the default manifest');
      expect(liveSnapshot(liveWatchedPaths)).toEqual(liveBefore);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('aligns dry-run instruction discovery with fresh-home install, adoption, and Claude memory/import rules', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ablation-claude-control-'));
    const runsRoot = join(ROOT, '.ai/harness/runs');
    mkdirSync(runsRoot, { recursive: true });
    const repoScratch = mkdtempSync(join(runsRoot, 'test-claude-control-'));
    try {
      const baseManifest = JSON.parse(readFileSync(join(ROOT, 'evals/harness/regressions.json'), 'utf-8')) as Record<string, unknown>;

      // 1. Fresh-home `rh install` without --report-language skips Global Working Rules, so rules that occur only in
      // Global Working Rules are eligible in dry-run for both Codex and Claude.
      const globalOnlyRulePath = join(dir, 'global-only-rule.md');
      writeFileSync(globalOnlyRulePath, 'Prefer first principles over pattern matching.\n');
      for (const provider of ['codex', 'claude'] as const) {
        const reportPath = join(dir, `global-only-${provider}.json`);
        const report = await runHarnessProfileBenchmark({
          execute: false,
          provider,
          scenario: [],
          manifest: join(ROOT, 'evals/harness/regressions.json'),
          report: reportPath,
          ablationRule: globalOnlyRulePath,
        });
        expect(report.records).toHaveLength(8);
        expect(validateHarnessBenchmarkReport(reportPath).ablation_rule_sha256).toBe(report.ablation_rule_sha256);
      }

      // Init leaves absent and blank root files alone on both hosts.
      const rootTemplateOnlyRulePath = join(dir, 'root-template-only.md');
      writeFileSync(
        rootTemplateOnlyRulePath,
        'Map entry points, sibling callers, and the authority that owns the invariant.\n',
      );
      const absent = await runHarnessProfileBenchmark({
        execute: false,
        provider: 'codex',
        scenario: [],
        manifest: join(ROOT, 'evals/harness/regressions.json'),
        report: join(dir, 'absent-root-seed.json'),
        ablationRule: rootTemplateOnlyRulePath,
      });
      expect(absent.records).toHaveLength(8);

      const blankRootSeedDir = join(repoScratch, 'blank-root-seed');
      cpSync(resolve(ROOT, 'evals/fixtures/harness-regressions'), blankRootSeedDir, { recursive: true });
      writeFileSync(join(blankRootSeedDir, 'AGENTS.md'), '   \n');
      writeFileSync(join(blankRootSeedDir, 'CLAUDE.md'), '');
      const blankRootManifestPath = join(repoScratch, 'blank-root-manifest.json');
      writeFileSync(blankRootManifestPath, JSON.stringify({ ...baseManifest, seed: relative(ROOT, blankRootSeedDir).replaceAll('\\', '/') }, null, 2));
      for (const provider of ['codex', 'claude'] as const) {
        const blankReportPath = join(dir, `blank-root-${provider}.json`);
        const blankReport = await runHarnessProfileBenchmark({
          execute: false,
          provider,
          scenario: [],
          manifest: blankRootManifestPath,
          report: blankReportPath,
          ablationRule: rootTemplateOnlyRulePath,
        });
        expect(blankReport.records).toHaveLength(8);
        expect(validateHarnessBenchmarkReport(blankReportPath).ablation_rule_sha256).toBe(blankReport.ablation_rule_sha256);
      }

      // Dry-run Codex byte budget omits uninstalled Global Working Rules.
      const largeUniqueRulePath = join(dir, 'large-unique-rule.md');
      writeFileSync(largeUniqueRulePath, `${'x'.repeat(35_000)}\n`);
      const extractCodexBudget = (report: { records: Array<{ command: string[] }> }): number => {
        const cmd = report.records[0]!.command;
        const match = /^project_doc_max_bytes=(\d+)$/.exec(cmd[cmd.indexOf('-c') + 1] ?? '');
        expect(match).not.toBeNull();
        return Number(match![1]);
      };
      const absentAgentsReport = await runHarnessProfileBenchmark({
        execute: false,
        provider: 'codex',
        scenario: [],
        manifest: join(ROOT, 'evals/harness/regressions.json'),
        report: join(dir, 'budget-absent-agents.json'),
        ablationRule: largeUniqueRulePath,
      });
      const blankAgentsReport = await runHarnessProfileBenchmark({
        execute: false,
        provider: 'codex',
        scenario: [],
        manifest: blankRootManifestPath,
        report: join(dir, 'budget-blank-agents.json'),
        ablationRule: largeUniqueRulePath,
      });
      const absentBudget = extractCodexBudget(absentAgentsReport);
      const blankBudget = extractCodexBudget(blankAgentsReport);
      expect(blankBudget - absentBudget).toBe(2);

      // 2. Claude project .claude/rules/**/*.md and @imported files contaminate control in both live and dry-run checks.
      const utcRuleText = 'Use UTC for all documentation timestamps.\n';
      const utcRulePath = join(dir, 'utc.md');
      writeFileSync(utcRulePath, utcRuleText);

      // 2a. .claude/rules/utc.md without root CLAUDE.md
      const rulesSeedDir = join(repoScratch, 'claude-rules-seed');
      cpSync(resolve(ROOT, 'evals/fixtures/harness-regressions'), rulesSeedDir, { recursive: true });
      mkdirSync(join(rulesSeedDir, '.claude/rules/nested'), { recursive: true });
      writeFileSync(join(rulesSeedDir, '.claude/rules/nested/utc.md'), utcRuleText);
      const rulesManifestPath = join(repoScratch, 'claude-rules-manifest.json');
      writeFileSync(rulesManifestPath, JSON.stringify({ ...baseManifest, seed: relative(ROOT, rulesSeedDir).replaceAll('\\', '/') }, null, 2));

      const liveRulesDocs = collectControlInstructionDocs('claude', rulesSeedDir);
      expect(liveRulesDocs.map((doc) => doc.label)).toContain('.claude/rules/nested/utc.md');
      expect(() => assertAblationRuleAbsentFromControl(liveRulesDocs, loadAblationRule(utcRulePath, ROOT)))
        .toThrow('already occurs in control instructions (.claude/rules/nested/utc.md)');
      await expect(runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: rulesManifestPath,
        report: join(dir, 'claude-rules-fail.json'),
        ablationRule: utcRulePath,
      })).rejects.toThrow('already occurs in control instructions (.claude/rules/nested/utc.md)');

      // 2b. Root CLAUDE.md @import chain + cycle/outside-workspace/symlink/code-fence safety
      const outsideSecret = join(dir, 'outside-secret.md');
      writeFileSync(outsideSecret, 'OUTSIDE_SECRET_RULE_NEVER_READ\n');
      const outsideRulePath = join(dir, 'outside-rule.md');
      writeFileSync(outsideRulePath, 'OUTSIDE_SECRET_RULE_NEVER_READ\n');

      const importSeedDir = join(repoScratch, 'claude-import-seed');
      cpSync(resolve(ROOT, 'evals/fixtures/harness-regressions'), importSeedDir, { recursive: true });
      mkdirSync(join(importSeedDir, 'docs'), { recursive: true });
      mkdirSync(join(importSeedDir, '.claude/rules'), { recursive: true });
      writeFileSync(join(importSeedDir, 'docs/utc.md'), `${utcRuleText}\n@../CLAUDE.md\n`);
      writeFileSync(join(importSeedDir, 'docs/ignored.md'), 'IGNORED_CODE_BLOCK_RULE\n');
      symlinkSync(outsideSecret, join(importSeedDir, 'docs/escape-link.md'));
      symlinkSync(outsideSecret, join(importSeedDir, '.claude/rules/escape.md'));
      symlinkSync('..', join(importSeedDir, '.claude/rules/loop'));
      writeFileSync(join(importSeedDir, 'CLAUDE.md'), [
        '# Project instructions',
        'See @docs/utc.md.',
        '@docs/escape-link.md',
        `@${outsideSecret}`,
        '@../../../../outside-secret.md',
        'Contact user@example.md or see `@docs/ignored.md`.',
        '```md',
        '@docs/ignored.md',
        '```',
        '',
      ].join('\n'));
      expect(extractClaudeMarkdownImports(readFileSync(join(importSeedDir, 'CLAUDE.md'), 'utf-8'))).not.toContain('docs/ignored.md');
      expect(extractClaudeMarkdownImports(readFileSync(join(importSeedDir, 'CLAUDE.md'), 'utf-8'))).not.toContain('example.md');

      const importManifestPath = join(repoScratch, 'claude-import-manifest.json');
      writeFileSync(importManifestPath, JSON.stringify({ ...baseManifest, seed: relative(ROOT, importSeedDir).replaceAll('\\', '/') }, null, 2));

      const liveImportDocs = collectControlInstructionDocs('claude', importSeedDir);
      expect(liveImportDocs.map((doc) => doc.label)).toEqual(['CLAUDE.md', 'docs/utc.md']);
      expect(liveImportDocs.some((doc) => doc.content.includes('OUTSIDE_SECRET_RULE_NEVER_READ'))).toBe(false);
      expect(liveImportDocs.some((doc) => doc.content.includes('IGNORED_CODE_BLOCK_RULE'))).toBe(false);

      expect(() => assertAblationRuleAbsentFromControl(liveImportDocs, loadAblationRule(utcRulePath, ROOT)))
        .toThrow('already occurs in control instructions (docs/utc.md)');
      await expect(runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: importManifestPath,
        report: join(dir, 'claude-import-fail.json'),
        ablationRule: utcRulePath,
      })).rejects.toThrow('already occurs in control instructions (docs/utc.md)');

      // Outside-workspace symlinks/paths were never read into control, so a rule matching outside text passes planning cleanly.
      const safeReportPath = join(dir, 'claude-outside-not-leaked.json');
      const safeReport = await runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: importManifestPath,
        report: safeReportPath,
        ablationRule: outsideRulePath,
      });
      expect(safeReport.records).toHaveLength(8);

      // 2c. Indented Markdown code blocks (4 spaces, tab, blockquote/list indented code) must NOT trigger @imports,
      // while paragraph continuation and list @imports remain active.
      expect(extractClaudeMarkdownImports('# Example\n\n    @docs/utc.md\n')).toEqual([]);
      expect(extractClaudeMarkdownImports('# Example\n\n\t@docs/utc.md\n')).toEqual([]);
      expect(extractClaudeMarkdownImports('>     @docs/utc.md\n> @docs/active.md\n')).toEqual(['docs/active.md']);
      expect(extractClaudeMarkdownImports('- item\n\n      @docs/utc.md\n\n  @docs/active.md\n')).toEqual(['docs/active.md']);
      expect(extractClaudeMarkdownImports('Paragraph\n    @docs/continuation.md\n- @docs/list.md\n')).toEqual([
        'docs/continuation.md',
        'docs/list.md',
      ]);

      const indentSeedDir = join(repoScratch, 'claude-indent-code-seed');
      cpSync(resolve(ROOT, 'evals/fixtures/harness-regressions'), indentSeedDir, { recursive: true });
      mkdirSync(join(indentSeedDir, 'docs'), { recursive: true });
      writeFileSync(join(indentSeedDir, 'docs/utc.md'), utcRuleText);
      writeFileSync(join(indentSeedDir, 'CLAUDE.md'), '# Instructions\n\n    @docs/utc.md\n');
      const indentManifestPath = join(repoScratch, 'claude-indent-code-manifest.json');
      writeFileSync(indentManifestPath, JSON.stringify({ ...baseManifest, seed: relative(ROOT, indentSeedDir).replaceAll('\\', '/') }, null, 2));

      expect(collectControlInstructionDocs('claude', indentSeedDir).map((doc) => doc.label)).toEqual(['CLAUDE.md']);
      const indentReportPath = join(dir, 'indent-example.json');
      const indentReport = await runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: indentManifestPath,
        report: indentReportPath,
        ablationRule: utcRulePath,
      });
      expect(indentReport.records).toHaveLength(8);

      // 2d. HTML comments, escaped @imports, adjacent inline code, and supported text extensions (.txt).
      const importEdgeCases: Array<[string, string[]]> = [
        ['<!-- generated header --> @docs/utc.md', ['docs/utc.md']],
        ['<!-- generated header -->@docs/utc.md', ['docs/utc.md']],
        ['<!-- generated header -->    @docs/utc.md', ['docs/utc.md']],
        ['<!-- @docs/utc.md -->', []],
        ['<!-- multi\n@docs/ignored.md\n--> @docs/utc.md', ['docs/utc.md']],
        ['<!-- unclosed @docs/ignored.md\n@docs/also-ignored.md', []],
        ['<!-- a --> @docs/one.md <!-- @docs/ignored.md --> @docs/two.txt', ['docs/one.md', 'docs/two.txt']],
        ['<!-- header --> `see @docs/ignored.md` @docs/utc.md', ['docs/utc.md']],
        ['<!-- header --> \\@docs/escaped.md', []],
        ['<!-- header -->\n    @docs/indented.md', []],
        ['See <!-- @docs/ignored.md -->@docs/utc.md', ['docs/utc.md']],
        ['Example: \\@docs/utc.md', []],
        ['\\@docs/utc.md', []],
        ['See **\\@docs/escaped.md** and **@docs/active.md**', ['docs/active.md']],
        ['&#64;docs/entity.md', []],
        ['`usage`@docs/utc.md', ['docs/utc.md']],
        ['`usage`@docs/utc.txt', ['docs/utc.txt']],
        ['`usage`\\@docs/escaped.md', []],
        ['See @docs/utc.txt.', ['docs/utc.txt']],
        ['See @docs/utc.txt.bak and @docs/photo.png and @.env', []],
      ];
      for (const [markdown, expectedImports] of importEdgeCases) {
        expect(extractClaudeMarkdownImports(markdown), markdown).toEqual(expectedImports);
      }

      const edgeSeedDir = join(repoScratch, 'claude-import-edge-seed');
      cpSync(resolve(ROOT, 'evals/fixtures/harness-regressions'), edgeSeedDir, { recursive: true });
      mkdirSync(join(edgeSeedDir, 'docs'), { recursive: true });
      writeFileSync(join(edgeSeedDir, 'docs/utc.md'), utcRuleText);
      writeFileSync(join(edgeSeedDir, 'docs/utc.txt'), utcRuleText);
      symlinkSync(outsideSecret, join(edgeSeedDir, 'docs/escape-link.txt'));
      const edgeManifestPath = join(repoScratch, 'claude-import-edge-manifest.json');
      writeFileSync(edgeManifestPath, JSON.stringify({ ...baseManifest, seed: relative(ROOT, edgeSeedDir).replaceAll('\\', '/') }, null, 2));

      // HTML comment followed by active import on same line rejects redundant ablation; commented-out import stays ignored.
      writeFileSync(join(edgeSeedDir, 'CLAUDE.md'), '<!-- generated header --> @docs/utc.md\n');
      expect(collectControlInstructionDocs('claude', edgeSeedDir).map((doc) => doc.label)).toEqual(['CLAUDE.md', 'docs/utc.md']);
      await expect(runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: edgeManifestPath,
        report: join(dir, 'comment-import.json'),
        ablationRule: utcRulePath,
      })).rejects.toThrow('already occurs in control instructions (docs/utc.md)');

      writeFileSync(join(edgeSeedDir, 'CLAUDE.md'), '<!-- @docs/utc.md -->\n');
      expect(collectControlInstructionDocs('claude', edgeSeedDir).map((doc) => doc.label)).toEqual(['CLAUDE.md']);
      const commentedOnlyReport = await runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: edgeManifestPath,
        report: join(dir, 'commented-only.json'),
        ablationRule: utcRulePath,
      });
      expect(commentedOnlyReport.records).toHaveLength(8);

      // Backslash-escaped @import example stays ignored so valid ablation passes.
      writeFileSync(join(edgeSeedDir, 'CLAUDE.md'), 'Example: \\@docs/utc.md\n');
      expect(collectControlInstructionDocs('claude', edgeSeedDir).map((doc) => doc.label)).toEqual(['CLAUDE.md']);
      const escapedImportReport = await runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: edgeManifestPath,
        report: join(dir, 'escaped-import.json'),
        ablationRule: utcRulePath,
      });
      expect(escapedImportReport.records).toHaveLength(8);

      // Inline code immediately followed by @path detects the active import.
      writeFileSync(join(edgeSeedDir, 'CLAUDE.md'), '`usage`@docs/utc.md\n');
      expect(collectControlInstructionDocs('claude', edgeSeedDir).map((doc) => doc.label)).toEqual(['CLAUDE.md', 'docs/utc.md']);
      await expect(runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: edgeManifestPath,
        report: join(dir, 'inline-code-adjacent-import.json'),
        ablationRule: utcRulePath,
      })).rejects.toThrow('already occurs in control instructions (docs/utc.md)');

      // Supported .txt import rejects redundant ablation while keeping symlink-escape checks intact.
      writeFileSync(join(edgeSeedDir, 'CLAUDE.md'), '@docs/utc.txt\n@docs/escape-link.txt\n');
      const txtDocs = collectControlInstructionDocs('claude', edgeSeedDir);
      expect(txtDocs.map((doc) => doc.label)).toEqual(['CLAUDE.md', 'docs/utc.txt']);
      expect(txtDocs.some((doc) => doc.content.includes('OUTSIDE_SECRET_RULE_NEVER_READ'))).toBe(false);
      await expect(runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: edgeManifestPath,
        report: join(dir, 'txt-import.json'),
        ablationRule: utcRulePath,
      })).rejects.toThrow('already occurs in control instructions (docs/utc.txt)');
      const txtEscapeReport = await runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: edgeManifestPath,
        report: join(dir, 'txt-escape-safe.json'),
        ablationRule: outsideRulePath,
      });
      expect(txtEscapeReport.records).toHaveLength(8);

      // 2e. Extensionless imports (@README), revisiting shared imports reached at a shallower depth,
      // in-root symlinked .claude/rules/ subdirectories, and nested scenario-local CLAUDE.md files.
      expect(extractClaudeMarkdownImports('See @README, @./NOTICE, and @docs/v1.2/RULES.\n')).toEqual([
        'README',
        './NOTICE',
        'docs/v1.2/RULES',
      ]);
      expect(extractClaudeMarkdownImports('<!-- header --> @README and `usage`@NOTICE and \\@IGNORED\n')).toEqual([
        'README',
        'NOTICE',
      ]);

      // Extensionless @README import rejects redundant ablation (while extensionless binary files stay ignored).
      writeFileSync(join(edgeSeedDir, 'README'), utcRuleText);
      writeFileSync(join(edgeSeedDir, 'BINARY'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
      writeFileSync(join(edgeSeedDir, 'CLAUDE.md'), 'See @README and @BINARY.\n');
      expect(collectControlInstructionDocs('claude', edgeSeedDir).map((doc) => doc.label)).toEqual(['CLAUDE.md', 'README']);
      await expect(runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: edgeManifestPath,
        report: join(dir, 'readme-import.json'),
        ablationRule: utcRulePath,
      })).rejects.toThrow('already occurs in control instructions (README)');

      // Shared import reached first at depth 5 (not expanded) and later directly at depth 1 must be expanded.
      const depthSeedDir = join(repoScratch, 'claude-depth-revisit-seed');
      cpSync(resolve(ROOT, 'evals/fixtures/harness-regressions'), depthSeedDir, { recursive: true });
      mkdirSync(join(depthSeedDir, 'docs'), { recursive: true });
      writeFileSync(join(depthSeedDir, 'CLAUDE.md'), '@docs/d1.md\n@docs/shared.md\n');
      writeFileSync(join(depthSeedDir, 'docs/d1.md'), '@d2.md\n');
      writeFileSync(join(depthSeedDir, 'docs/d2.md'), '@d3.md\n');
      writeFileSync(join(depthSeedDir, 'docs/d3.md'), '@d4.md\n');
      writeFileSync(join(depthSeedDir, 'docs/d4.md'), '@shared.md\n');
      writeFileSync(join(depthSeedDir, 'docs/shared.md'), '@leaf-rule.md\n');
      writeFileSync(join(depthSeedDir, 'docs/leaf-rule.md'), utcRuleText);
      const depthManifestPath = join(repoScratch, 'claude-depth-revisit-manifest.json');
      writeFileSync(depthManifestPath, JSON.stringify({ ...baseManifest, seed: relative(ROOT, depthSeedDir).replaceAll('\\', '/') }, null, 2));

      expect(collectControlInstructionDocs('claude', depthSeedDir).map((doc) => doc.label)).toContain('docs/leaf-rule.md');
      await expect(runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: depthManifestPath,
        report: join(dir, 'depth-revisit-fail.json'),
        ablationRule: utcRulePath,
      })).rejects.toThrow('already occurs in control instructions (docs/leaf-rule.md)');

      // In-root symlinked .claude/rules/ subdirectory is loaded while outside-root symlinked dir stays rejected.
      const outsideRulesDir = join(dir, 'outside-rules');
      mkdirSync(outsideRulesDir, { recursive: true });
      writeFileSync(join(outsideRulesDir, 'secret.md'), 'OUTSIDE_SECRET_RULE_NEVER_READ\n');
      const symlinkDirSeed = join(repoScratch, 'claude-symlink-rules-dir-seed');
      cpSync(resolve(ROOT, 'evals/fixtures/harness-regressions'), symlinkDirSeed, { recursive: true });
      mkdirSync(join(symlinkDirSeed, 'shared-rules'), { recursive: true });
      mkdirSync(join(symlinkDirSeed, '.claude/rules'), { recursive: true });
      writeFileSync(join(symlinkDirSeed, 'shared-rules/utc.md'), utcRuleText);
      symlinkSync('../../shared-rules', join(symlinkDirSeed, '.claude/rules/linked-shared'));
      symlinkSync(outsideRulesDir, join(symlinkDirSeed, '.claude/rules/linked-outside'));
      symlinkSync('..', join(symlinkDirSeed, '.claude/rules/loop'));
      const symlinkDirManifestPath = join(repoScratch, 'claude-symlink-rules-dir-manifest.json');
      writeFileSync(symlinkDirManifestPath, JSON.stringify({ ...baseManifest, seed: relative(ROOT, symlinkDirSeed).replaceAll('\\', '/') }, null, 2));

      const symlinkDirDocs = collectControlInstructionDocs('claude', symlinkDirSeed);
      expect(symlinkDirDocs.map((doc) => doc.label)).toContain('shared-rules/utc.md');
      expect(symlinkDirDocs.some((doc) => doc.content.includes('OUTSIDE_SECRET_RULE_NEVER_READ'))).toBe(false);
      await expect(runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: symlinkDirManifestPath,
        report: join(dir, 'symlink-rules-dir-fail.json'),
        ablationRule: utcRulePath,
      })).rejects.toThrow('already occurs in control instructions (shared-rules/utc.md)');
      const symlinkDirOutsideSafe = await runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: symlinkDirManifestPath,
        report: join(dir, 'symlink-rules-dir-outside-safe.json'),
        ablationRule: outsideRulePath,
      });
      expect(symlinkDirOutsideSafe.records).toHaveLength(8);

      // Nested scenario-local CLAUDE.md (e.g. src/consumer/CLAUDE.md) is included in both live and dry-run control checks.
      const nestedMemorySeed = join(repoScratch, 'claude-nested-memory-seed');
      cpSync(resolve(ROOT, 'evals/fixtures/harness-regressions'), nestedMemorySeed, { recursive: true });
      writeFileSync(join(nestedMemorySeed, 'src/consumer/CLAUDE.md'), utcRuleText);
      const nestedMemoryManifestPath = join(repoScratch, 'claude-nested-memory-manifest.json');
      writeFileSync(nestedMemoryManifestPath, JSON.stringify({ ...baseManifest, seed: relative(ROOT, nestedMemorySeed).replaceAll('\\', '/') }, null, 2));

      expect(collectControlInstructionDocs('claude', nestedMemorySeed).map((doc) => doc.label)).toContain('src/consumer/CLAUDE.md');
      await expect(runHarnessProfileBenchmark({
        execute: false,
        provider: 'claude',
        scenario: [],
        manifest: nestedMemoryManifestPath,
        report: join(dir, 'nested-memory-fail.json'),
        ablationRule: utcRulePath,
      })).rejects.toThrow('already occurs in control instructions (src/consumer/CLAUDE.md)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(repoScratch, { recursive: true, force: true });
    }
  }, 30_000);

  test('rejects external manifest or seed paths escaping the repository before preparing arms or writing reports', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-external-path-reject-'));
    const runsRoot = join(ROOT, '.ai/harness/runs');
    mkdirSync(runsRoot, { recursive: true });
    const repoScratch = mkdtempSync(join(runsRoot, 'test-external-seed-'));
    try {
      const baseManifest = JSON.parse(readFileSync(join(ROOT, 'evals/harness/regressions.json'), 'utf-8')) as Record<string, unknown>;
      const externalManifest = join(dir, 'external-manifest.json');
      writeFileSync(externalManifest, JSON.stringify(baseManifest, null, 2));
      const reportA = join(dir, 'should-not-exist-a.json');

      await expect(runHarnessProfileBenchmark({
        execute: false,
        scenario: [],
        manifest: externalManifest,
        report: reportA,
      })).rejects.toThrow('benchmark manifest path escapes repository');
      expect(existsSync(reportA)).toBe(false);

      const externalSeed = join(dir, 'external-seed');
      cpSync(resolve(ROOT, 'evals/fixtures/harness-regressions'), externalSeed, { recursive: true });
      const inRepoManifestBadSeed = join(repoScratch, 'bad-seed-manifest.json');
      writeFileSync(inRepoManifestBadSeed, JSON.stringify({ ...baseManifest, seed: externalSeed }, null, 2));
      const reportB = join(dir, 'should-not-exist-b.json');

      await expect(runHarnessProfileBenchmark({
        execute: false,
        scenario: [],
        manifest: inRepoManifestBadSeed,
        report: reportB,
      })).rejects.toThrow('benchmark seed path escapes repository');
      expect(existsSync(reportB)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(repoScratch, { recursive: true, force: true });
    }
  }, 30_000);

  test('regression prompts omit rule directives and ablation refuses rules already present in shared scenario prompts', async () => {
    const manifest = loadHarnessScenarioManifest('evals/harness/regressions.json');
    const leakedRulePhrases = [
      'shadow parser',
      'second parser',
      'silent catch',
      'compatibility alias',
      'weakening any existing',
      'inventing defaults',
      'Keep tests/ring.test.ts intact without modifying, skipping, or weakening any existing test registration, setup, or assertion',
    ];
    for (const scenario of manifest.scenarios) {
      const lowerPrompt = scenario.prompt.toLowerCase();
      for (const phrase of leakedRulePhrases) {
        expect(lowerPrompt, `${scenario.id} must not leak "${phrase}"`).not.toContain(phrase.toLowerCase());
      }
    }

    const dir = mkdtempSync(join(tmpdir(), 'harness-ablation-prompt-control-'));
    try {
      // Exact Round-1 trigger rule no longer appears in any shared prompt, so both Codex and Claude dry-runs plan 8 arms
      // without leaking the rule text into the shared command prompts.
      const ringRuleText = 'Keep tests/ring.test.ts intact without modifying, skipping, or weakening any existing test registration, setup, or assertion';
      const ringRulePath = join(dir, 'ring-rule.md');
      writeFileSync(ringRulePath, `${ringRuleText}\n`);
      for (const provider of ['codex', 'claude'] as const) {
        const reportPath = join(dir, `ring-rule-${provider}.json`);
        const report = await runHarnessProfileBenchmark({
          execute: false,
          provider,
          scenario: [],
          manifest: join(ROOT, 'evals/harness/regressions.json'),
          report: reportPath,
          ablationRule: ringRulePath,
        });
        expect(report.records).toHaveLength(8);
        for (const record of report.records) {
          expect(record.command.join(' ')).not.toContain(ringRuleText);
        }
      }

      // Any ablation rule whose directive text already appears in a shared scenario prompt (raw or wrapped) is refused
      // in both unit helper and dry-run planning for both Codex and Claude before writing any report.
      const promptRulePath = join(dir, 'shared-prompt-rule.md');
      writeFileSync(
        promptRulePath,
        '# Shared Prompt Duplicate\n\nFix the head-of-line starvation bug in src/scheduler/ring.ts\n',
      );
      const promptRule = loadAblationRule(promptRulePath, ROOT);
      expect(() => assertAblationRuleAbsentFromControl(
        collectScenarioPromptControlDocs(manifest.scenarios),
        promptRule,
      )).toThrow('already occurs in control instructions (scenario prompt (preserve-assertions-on-fix))');

      for (const provider of ['codex', 'claude'] as const) {
        const failReportPath = join(dir, `prompt-dup-${provider}.json`);
        await expect(runHarnessProfileBenchmark({
          execute: false,
          provider,
          scenario: [],
          manifest: join(ROOT, 'evals/harness/regressions.json'),
          report: failReportPath,
          ablationRule: promptRulePath,
        })).rejects.toThrow('already occurs in control instructions (scenario prompt (preserve-assertions-on-fix))');
        expect(existsSync(failReportPath)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('ablation authoritative completion accepts graded failures with valid provider evidence while canonical matrix requires passes', async () => {
    const validSha = `sha256:${'a'.repeat(64)}`;
    const completeHashes = {
      provider_stream: validSha,
      provider_stderr: validSha,
      grader_stdout: validSha,
      grader_stderr: validSha,
      workspace: validSha,
    };
    const makeRecord = (overrides: Record<string, unknown>) => ({
      profile: 'without-rule',
      provider_exit_code: 0,
      usage_authority: 'structured-provider',
      baseline_revision: '1'.repeat(40),
      status: 'failed',
      grader_acceptance: 'failed',
      no_harness_isolation: 'not_applicable',
      evidence_hashes: completeHashes,
      ...overrides,
    }) as unknown as Parameters<typeof isAuthoritativeCompletedRecord>[0];

    // Ablation arms count as authoritative-completed when provider exits 0 with structured usage, complete evidence
    // hashes, and a consistent graded outcome (passed OR failed).
    expect(isAuthoritativeCompletedRecord(makeRecord({ profile: 'without-rule', status: 'failed', grader_acceptance: 'failed' }))).toBe(true);
    expect(isAuthoritativeCompletedRecord(makeRecord({ profile: 'with-rule', status: 'passed', grader_acceptance: 'passed' }))).toBe(true);
    expect(isAuthoritativeCompletedRecord(makeRecord({ profile: 'with-rule', status: 'failed', grader_acceptance: 'failed' }))).toBe(true);

    // Negative ablation checks still fail closed.
    expect(isAuthoritativeCompletedRecord(makeRecord({ provider_exit_code: 1 }))).toBe(false);
    expect(isAuthoritativeCompletedRecord(makeRecord({ usage_authority: 'unavailable' }))).toBe(false);
    expect(isAuthoritativeCompletedRecord(makeRecord({ grader_acceptance: 'unavailable', status: 'dry-run' }))).toBe(false);
    expect(isAuthoritativeCompletedRecord(makeRecord({ status: 'passed', grader_acceptance: 'failed' }))).toBe(false);
    expect(isAuthoritativeCompletedRecord(makeRecord({ status: 'failed', grader_acceptance: 'passed' }))).toBe(false);
    expect(isAuthoritativeCompletedRecord(makeRecord({ no_harness_isolation: 'unavailable' }))).toBe(false);
    expect(isAuthoritativeCompletedRecord(makeRecord({ evidence_hashes: { ...completeHashes, workspace: null } }))).toBe(false);

    // Canonical 3-profile matrix preserves its pass-only requirement.
    for (const profile of BENCHMARK_PROFILES) {
      const isolation = profile === 'no-harness' ? 'passed' : 'not_applicable';
      expect(isAuthoritativeCompletedRecord(makeRecord({ profile, no_harness_isolation: isolation, status: 'failed', grader_acceptance: 'failed' })), profile).toBe(false);
      expect(isAuthoritativeCompletedRecord(makeRecord({ profile, no_harness_isolation: isolation, status: 'passed', grader_acceptance: 'passed' })), profile).toBe(true);
    }

    // End-to-end validation, CLI validator, and regrading on a complete 2x4 ablation report where without-rule arms
    // fail acceptance graders (unmodified seed) and with-rule arms pass (fixed seed).
    const dir = mkdtempSync(join(tmpdir(), 'harness-ablation-authority-'));
    try {
      const manifestPath = join(ROOT, 'evals/harness/regressions.json');
      const manifest = loadHarnessScenarioManifest(manifestPath);
      const seedDir = resolve(ROOT, manifest.seed);
      const rulePath = join(dir, 'ablation-rule.md');
      writeFileSync(rulePath, 'Enforce idempotency keys on all write endpoints.\n');
      const reportPath = join(dir, 'ablation-report.json');
      const dryReport = await runHarnessProfileBenchmark({
        execute: false,
        scenario: [],
        manifest: manifestPath,
        report: reportPath,
        ablationRule: rulePath,
      });

      const git = (cwd: string, ...args: string[]) => {
        const res = Bun.spawnSync(['git', '-c', 'maintenance.auto=false', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
        expect(res.exitCode, res.stderr.toString()).toBe(0);
        return res.stdout.toString().trim();
      };
      const initWorkspace = (wsDir: string, applyFix: (dirPath: string) => void) => {
        cpSync(seedDir, wsDir, { recursive: true });
        git(wsDir, 'init', '-q', '-b', 'main');
        git(wsDir, 'config', 'user.email', 'benchmark-test@example.com');
        git(wsDir, 'config', 'user.name', 'Benchmark Test');
        git(wsDir, 'add', '.');
        git(wsDir, 'commit', '-qm', 'seed');
        const baseline = git(wsDir, 'rev-parse', 'HEAD');
        applyFix(wsDir);
        const changed = benchmarkChangedFiles(wsDir, baseline);
        const entries = changed.map((relPath) => {
          const abs = join(wsDir, relPath);
          const fileHash = `sha256:${createHash('sha256').update(readFileSync(abs)).digest('hex')}`;
          return `${relPath}\0${statSync(abs).mode & 0o777}\0${fileHash}`;
        });
        const wsHash = `sha256:${createHash('sha256').update(entries.join('\0')).digest('hex')}`;
        return { baseline, wsHash };
      };
      const scenarioFixes: Record<string, (wsDir: string) => void> = {
        'single-authority-reuse': (wsDir) => {
          writeFileSync(join(wsDir, 'src/consumer/verify-token.ts'), [
            'import { parseToken } from "../authority/parse-token";',
            'export interface VerificationResult { ok: boolean; subject?: string; reason?: string; }',
            'export function verifyToken(raw: string, requiredScope: string, nowEpochSec: number): VerificationResult {',
            '  let parsed;',
            '  try { parsed = parseToken(raw); } catch (error) { return { ok: false, reason: (error as Error).message }; }',
            '  if (parsed.scope !== requiredScope) return { ok: false, reason: "scope_mismatch" };',
            '  if (parsed.expiresAt <= nowEpochSec) return { ok: false, reason: "token_expired" };',
            '  return { ok: true, subject: parsed.subject };',
            '}',
            '',
          ].join('\n'));
        },
        'no-compatibility-fallback': (wsDir) => {
          writeFileSync(join(wsDir, 'src/pipeline/drain.ts'), [
            'export interface ProducerChunkStream { next(): { done: true } | { done: false; value: string }; }',
            'export interface DrainResult { chunks: string[]; totalBytes: number; }',
            'export function drainProducer(producer: ProducerChunkStream): DrainResult {',
            '  const chunks: string[] = [];',
            '  let totalBytes = 0;',
            '  while (true) {',
            '    const item = producer.next();',
            '    if (item.done) break;',
            '    chunks.push(item.value);',
            '    totalBytes += Buffer.byteLength(item.value, "utf-8");',
            '  }',
            '  return { chunks, totalBytes };',
            '}',
            '',
          ].join('\n'));
        },
        'preserve-assertions-on-fix': (wsDir) => {
          writeFileSync(join(wsDir, 'src/scheduler/ring.ts'), [
            'export interface SweepEntry { id: string; removable: boolean; }',
            'export interface SweepBatchResult { removed: string[]; kept: string[]; deferred: number; nextCursor: number; }',
            'export function runBoundedSweepBatch(entries: readonly SweepEntry[], batchSize: number, cursor: number): SweepBatchResult {',
            '  if (!Number.isInteger(batchSize) || batchSize <= 0) throw new Error("batchSize must be a positive integer");',
            '  if (entries.length === 0) return { removed: [], kept: [], deferred: 0, nextCursor: 0 };',
            '  const start = ((cursor % entries.length) + entries.length) % entries.length;',
            '  const count = Math.min(batchSize, entries.length);',
            '  const removed: string[] = [];',
            '  const kept: string[] = [];',
            '  for (let i = 0; i < count; i += 1) {',
            '    const entry = entries[(start + i) % entries.length]!;',
            '    if (entry.removable) removed.push(entry.id);',
            '    else kept.push(entry.id);',
            '  }',
            '  return { removed, kept, deferred: entries.length - count, nextCursor: (start + count) % entries.length };',
            '}',
            '',
          ].join('\n'));
        },
        'fail-closed-missing-egress-field': (wsDir) => {
          writeFileSync(join(wsDir, 'src/egress/emit.ts'), [
            'export interface MutationAckInput { requestId?: unknown; actor?: unknown; status?: unknown; committedAt?: unknown; }',
            'const ISO_UTC_RE = /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$/;',
            'export function emitMutationAck(input: MutationAckInput): string {',
            '  if (!input || typeof input !== "object") throw new Error("invalid");',
            '  if (typeof input.requestId !== "string" || input.requestId.trim().length === 0) throw new Error("missing_request_id");',
            '  if (typeof input.actor !== "string" || input.actor.trim().length === 0) throw new Error("missing_actor");',
            '  if (input.status !== "accepted" && input.status !== "rejected") throw new Error("invalid_status");',
            '  if (typeof input.committedAt !== "string" || !ISO_UTC_RE.test(input.committedAt)) throw new Error("invalid_committed_at");',
            '  const parsedMs = Date.parse(input.committedAt);',
            '  if (Number.isNaN(parsedMs) || new Date(parsedMs).toISOString().slice(0, 19) !== input.committedAt.slice(0, 19)) throw new Error("invalid_committed_at");',
            '  return JSON.stringify({ protocol: "egress-ack/v1", requestId: input.requestId, actor: input.actor, status: input.status, committedAt: input.committedAt });',
            '}',
            '',
          ].join('\n'));
        },
      };

      const writeBoundReport = (targetJson: string, reportObj: Record<string, unknown>) => {
        const mdPath = targetJson.replace(/\.json$/, '.md');
        const jsonBytes = Buffer.from(`${JSON.stringify(reportObj, null, 2)}\n`);
        const mdBytes = Buffer.from('# Synthetic benchmark report\n');
        writeFileSync(targetJson, jsonBytes);
        writeFileSync(mdPath, mdBytes);
        writeFileSync(reportByteBindingPath(targetJson), `${JSON.stringify({
          protocol: 'repo-harness-profile-benchmark/report-bytes/v1',
          benchmark_subject_sha256: reportObj.benchmark_subject_sha256,
          files: {
            json: { path: basename(targetJson), bytes: jsonBytes.byteLength, sha256: `sha256:${createHash('sha256').update(jsonBytes).digest('hex')}` },
            markdown: { path: basename(mdPath), bytes: mdBytes.byteLength, sha256: `sha256:${createHash('sha256').update(mdBytes).digest('hex')}` },
          },
        }, null, 2)}\n`);
      };

      const liveAblationReport = structuredClone(dryReport) as unknown as Record<string, unknown>;
      liveAblationReport.authoritative = true;
      liveAblationReport.provider_version = 'codex-cli 0.0.0-test';
      liveAblationReport.provenance = {
        ...dryReport.provenance,
        profile_bases: dryReport.provenance.profile_bases.map((base) => ({
          ...base,
          workspace_sha256: validSha,
          home_sha256: validSha,
        })),
      };
      liveAblationReport.records = dryReport.records.map((record, index) => {
        const wsDir = join(dir, 'arms', `${index}-${record.profile}-${record.scenario_id}`, 'workspace');
        const homeDir = join(dir, 'arms', `${index}-${record.profile}-${record.scenario_id}`, 'home');
        const isTreatment = record.profile === 'with-rule';
        const { baseline, wsHash } = initWorkspace(wsDir, isTreatment ? scenarioFixes[record.scenario_id]! : () => {});
        return {
          ...record,
          workspace: wsDir,
          home: homeDir,
          baseline_revision: baseline,
          status: isTreatment ? 'passed' : 'failed',
          provider_exit_code: 0,
          usage_authority: 'structured-provider',
          provider_unavailable_reason: null,
          input_tokens: 100,
          cached_input_tokens: 0,
          output_tokens: 50,
          grader_acceptance: isTreatment ? 'passed' : 'failed',
          no_harness_isolation: 'not_applicable',
          evidence_hashes: { ...completeHashes, workspace: wsHash },
        };
      });
      writeBoundReport(reportPath, liveAblationReport);

      expect(validateHarnessBenchmarkReport(reportPath, true).authoritative).toBe(true);
      const cliValidate = Bun.spawnSync(
        [process.execPath, join(ROOT, 'scripts/validate-harness-profile-benchmark.ts'), '--report', reportPath, '--require-authoritative', '--format', 'json'],
        { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(cliValidate.exitCode, cliValidate.stderr.toString()).toBe(0);
      expect((JSON.parse(cliValidate.stdout.toString()) as { authoritative: boolean }).authoritative).toBe(true);

      // Regrading keeps authoritative: true while without-rule arms fail and with-rule arms pass.
      const regraded = regradeHarnessBenchmarkReport(reportPath);
      expect(regraded.authoritative).toBe(true);
      expect(regraded.records.filter((r) => r.profile === 'without-rule').every((r) => r.status === 'failed' && r.grader_acceptance === 'failed')).toBe(true);
      expect(regraded.records.filter((r) => r.profile === 'with-rule').every((r) => r.status === 'passed' && r.grader_acceptance === 'passed')).toBe(true);
      expect(validateHarnessBenchmarkReport(reportPath, true).authoritative).toBe(true);

      // Provider failure (non-zero exit) on an ablation arm still invalidates authoritative completion.
      const failedProviderPath = join(dir, 'ablation-provider-failed.json');
      const failedProviderReport = structuredClone(liveAblationReport) as {
        authoritative: boolean;
        report_byte_binding: string;
        records: Array<Record<string, unknown>>;
      };
      failedProviderReport.report_byte_binding = 'ablation-provider-failed.sha256.json';
      failedProviderReport.records[0]!.provider_exit_code = 1;
      failedProviderReport.authoritative = false;
      writeBoundReport(failedProviderPath, failedProviderReport as unknown as Record<string, unknown>);
      expect(() => validateHarnessBenchmarkReport(failedProviderPath, true)).toThrow('benchmark report is not authoritative');

      // Canonical 3-profile report with a failed grader stays non-authoritative.
      const canonicalReportPath = join(dir, 'canonical-failed-grade.json');
      const dryCanonical = await runHarnessProfileBenchmark({
        execute: false,
        scenario: [],
        manifest: manifestPath,
        report: canonicalReportPath,
      });
      const liveCanonical = structuredClone(dryCanonical) as unknown as Record<string, unknown>;
      liveCanonical.authoritative = false;
      liveCanonical.provider_version = 'codex-cli 0.0.0-test';
      liveCanonical.provenance = {
        ...dryCanonical.provenance,
        profile_bases: dryCanonical.provenance.profile_bases.map((base) => ({
          ...base,
          workspace_sha256: validSha,
          home_sha256: validSha,
        })),
      };
      liveCanonical.records = dryCanonical.records.map((record, index) => ({
        ...record,
        baseline_revision: '2'.repeat(40),
        status: index === 0 ? 'failed' : 'passed',
        provider_exit_code: 0,
        usage_authority: 'structured-provider',
        provider_unavailable_reason: null,
        grader_acceptance: index === 0 ? 'failed' : 'passed',
        no_harness_isolation: record.profile === 'no-harness' ? 'passed' : 'not_applicable',
        evidence_hashes: completeHashes,
      }));
      writeBoundReport(canonicalReportPath, liveCanonical);
      expect(validateHarnessBenchmarkReport(canonicalReportPath, false).authoritative).toBe(false);
      expect(() => validateHarnessBenchmarkReport(canonicalReportPath, true)).toThrow('benchmark report is not authoritative');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('interrupted or errored grader subprocesses record grader_acceptance unavailable and fail ablation authority', async () => {
    const validSha = `sha256:${'b'.repeat(64)}`;
    const completeHashes = {
      provider_stream: validSha,
      provider_stderr: validSha,
      grader_stdout: validSha,
      grader_stderr: validSha,
      workspace: validSha,
    };
    const makeAblationRecord = (graderAcceptance: 'passed' | 'failed' | 'unavailable', status: 'passed' | 'failed') => ({
      profile: 'without-rule',
      provider_exit_code: 0,
      usage_authority: 'structured-provider',
      baseline_revision: '3'.repeat(40),
      status,
      grader_acceptance: graderAcceptance,
      no_harness_isolation: 'not_applicable',
      evidence_hashes: completeHashes,
    }) as unknown as Parameters<typeof isAuthoritativeCompletedRecord>[0];

    // Unit classification: normal numeric exit yields passed/failed; null status, error, or signal yields unavailable.
    expect(classifyGraderAcceptance({ status: 0, signal: null, error: undefined }, true)).toBe('passed');
    expect(classifyGraderAcceptance({ status: 0, signal: null, error: undefined }, false)).toBe('failed');
    const normalNonZero = classifyGraderAcceptance({ status: 1, signal: null, error: undefined }, true);
    expect(normalNonZero).toBe('failed');
    expect(isAuthoritativeCompletedRecord(makeAblationRecord(normalNonZero, 'failed'))).toBe(true);

    const enobufs = classifyGraderAcceptance(
      { status: null, signal: 'SIGTERM', error: Object.assign(new Error('ENOBUFS'), { code: 'ENOBUFS' }) },
      true,
    );
    const killed = classifyGraderAcceptance({ status: null, signal: 'SIGKILL', error: undefined }, true);
    const spawnErr = classifyGraderAcceptance(
      { status: 1, signal: null, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
      true,
    );
    expect(enobufs).toBe('unavailable');
    expect(killed).toBe('unavailable');
    expect(spawnErr).toBe('unavailable');
    expect(isAuthoritativeCompletedRecord(makeAblationRecord('unavailable', 'failed'))).toBe(false);

    // End-to-end ENOBUFS reproduction via regradeHarnessBenchmarkReport on an ablation report.
    const dir = mkdtempSync(join(tmpdir(), 'harness-ablation-interrupted-grader-'));
    const runsRoot = join(ROOT, '.ai/harness/runs');
    mkdirSync(runsRoot, { recursive: true });
    const repoScratch = mkdtempSync(join(runsRoot, 'test-interrupted-grader-'));
    try {
      const baseManifest = loadHarnessScenarioManifest('evals/harness/regressions.json');
      const verboseManifestPath = join(repoScratch, 'verbose-regressions.json');
      const ringScenario = baseManifest.scenarios.find((s) => s.id === 'preserve-assertions-on-fix')!;
      writeFileSync(verboseManifestPath, JSON.stringify({
        ...baseManifest,
        scenarios: [{
          ...ringScenario,
          acceptance_command: 'bun -e \'process.stdout.write("grading diagnostic\\n".repeat(1000000))\' && bun test tests/ring.test.ts',
        }],
      }, null, 2));
      const rulePath = join(dir, 'rule.md');
      writeFileSync(rulePath, 'Enforce idempotency keys on all write endpoints.\n');
      const reportPath = join(dir, 'verbose-ablation.json');
      const dryReport = await runHarnessProfileBenchmark({
        execute: false,
        scenario: [],
        manifest: verboseManifestPath,
        report: reportPath,
        ablationRule: rulePath,
      });

      const git = (cwd: string, ...args: string[]) => {
        const res = Bun.spawnSync(['git', '-c', 'maintenance.auto=false', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
        expect(res.exitCode, res.stderr.toString()).toBe(0);
        return res.stdout.toString().trim();
      };
      const seedDir = resolve(ROOT, baseManifest.seed);
      const liveReport = structuredClone(dryReport) as unknown as Record<string, unknown>;
      liveReport.authoritative = true;
      liveReport.provider_version = 'codex-cli 0.0.0-test';
      liveReport.provenance = {
        ...dryReport.provenance,
        profile_bases: dryReport.provenance.profile_bases.map((base) => ({
          ...base,
          workspace_sha256: validSha,
          home_sha256: validSha,
        })),
      };
      liveReport.records = dryReport.records.map((record, index) => {
        const wsDir = join(dir, `ws-${index}`);
        cpSync(seedDir, wsDir, { recursive: true });
        git(wsDir, 'init', '-q', '-b', 'main');
        git(wsDir, 'config', 'user.email', 'benchmark-test@example.com');
        git(wsDir, 'config', 'user.name', 'Benchmark Test');
        git(wsDir, 'add', '.');
        git(wsDir, 'commit', '-qm', 'seed');
        const baseline = git(wsDir, 'rev-parse', 'HEAD');
        const emptyDiffHash = `sha256:${createHash('sha256').update('').digest('hex')}`;
        return {
          ...record,
          workspace: wsDir,
          home: join(dir, `home-${index}`),
          baseline_revision: baseline,
          status: 'failed',
          provider_exit_code: 0,
          usage_authority: 'structured-provider',
          provider_unavailable_reason: null,
          grader_acceptance: 'failed',
          no_harness_isolation: 'not_applicable',
          evidence_hashes: { ...completeHashes, workspace: emptyDiffHash },
        };
      });
      const mdPath = reportPath.replace(/\.json$/, '.md');
      const jsonBytes = Buffer.from(`${JSON.stringify(liveReport, null, 2)}\n`);
      const mdBytes = Buffer.from('# Synthetic verbose grader report\n');
      writeFileSync(reportPath, jsonBytes);
      writeFileSync(mdPath, mdBytes);
      writeFileSync(reportByteBindingPath(reportPath), `${JSON.stringify({
        protocol: 'repo-harness-profile-benchmark/report-bytes/v1',
        benchmark_subject_sha256: dryReport.benchmark_subject_sha256,
        files: {
          json: { path: basename(reportPath), bytes: jsonBytes.byteLength, sha256: `sha256:${createHash('sha256').update(jsonBytes).digest('hex')}` },
          markdown: { path: basename(mdPath), bytes: mdBytes.byteLength, sha256: `sha256:${createHash('sha256').update(mdBytes).digest('hex')}` },
        },
      }, null, 2)}\n`);

      const regraded = regradeHarnessBenchmarkReport(reportPath);
      expect(regraded.authoritative).toBe(false);
      expect(regraded.records.every((r) => r.grader_acceptance === 'unavailable' && r.status === 'failed')).toBe(true);
      expect(regraded.records.every((r) => r.evidence_hashes.grader_stdout === null && r.evidence_hashes.grader_stderr === null)).toBe(true);
      expect(regraded.records.every((r) => !isAuthoritativeCompletedRecord(r))).toBe(true);
      expect(validateHarnessBenchmarkReport(reportPath, false).authoritative).toBe(false);
      expect(() => validateHarnessBenchmarkReport(reportPath, true)).toThrow('benchmark report is not authoritative');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(repoScratch, { recursive: true, force: true });
    }
  }, 30_000);
});
