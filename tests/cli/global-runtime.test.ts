import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { runGlobalRuntimeSetup, updateLeftoverSummary, updateRegisteredUpgradeSummary } from '../../src/cli/commands/global-runtime';
import { checkSkillProjection } from '../../src/cli/commands/doctor';
import { installStateStatus, readInstallState } from '../../src/cli/installer/install-profile';
import { antigravitySkillRoot, hostSkillRoot, providerSkillLock, stagedSkillRoot } from '../../src/effects/host-skill-roots';
import { pathRecordKey } from '../../src/effects/host-config/path-records';
import { registerArchitecturePlugin } from '../../src/cli/runtime-transaction';
import { previewRuntimeBlocks } from '../../src/cli/commands/install';
import { runUserUninstall } from '../../src/cli/installer/uninstall';
import { formatUpgradeSummaryLine, type UpgradeResult } from '../../src/cli/commands/upgrade';
import type { LeftoverItem } from '../../src/effects/upgrade/legacy-inventory';
import { RELEASED_PROJECT } from '../helpers/upgrade-fixtures';
import { adoptedRepo, commitAll, git, registeredReposFixture, worktreeSnapshot, writeRegistry, type RegisteredReposFixture } from '../helpers/registered-repos';
import { renderManagedBlock } from '../../src/core/adoption/managed-block';
import { runtimeStateIgnoreOperation } from '../../src/effects/adoption/gitignore-plan';
import { installStateFixturePath } from '../helpers/install-ownership';
import { version as PACKAGE_VERSION } from '../../package.json';
import { bunBootstrapRecordPath, importBunBootstrapRecord } from '../../src/effects/host-config/tools';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { antigravityMcpConfigPath, openHostConfigGate, openRepositoryFileGate } from '../../src/effects/host-config/gate';
import { withHostConfigFileTransaction } from '../../src/effects/host-config/transaction-files';
import { hostConfigPaths, readLedger } from '../../src/effects/host-config/store';
import { jsonFragment } from '../../src/core/host-config/json-fragment';
import { tomlFragment } from '../../src/core/host-config/toml-fragment';
import { HC_MIN_VERSION } from '../../src/core/terminal/herdr-pin';
import type { PluginId } from '../../src/core/skill-surface/plugin-manifest';
import { writeFakeHc } from '../helpers/fake-hc';
import { recordPluginSelection, seedGlobalPackageFixture } from '../helpers/install-ownership';
import { repositoryConfigPaths, resolveHostConfigRepository } from '../../src/effects/host-config/repository';

describe('operator console setup', () => {
  test('installs a published source outside the global root from the registry', () => {
    const root = mkdtempSync(join(tmpdir(), 'published-console-'));
    const source = join(root, 'bunx-123-repo-harness@9.9.9', 'node_modules', 'repo-harness');
    const home = join(root, 'home');
    const bunInstall = join(home, '.bun');
    const modules = join(bunInstall, 'install', 'global', 'node_modules');
    const bun = join(root, 'bun');
    const log = join(root, 'bun.log');
    try {
      mkdirSync(source, { recursive: true });
      mkdirSync(home, { recursive: true });
      writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'repo-harness', version: '9.9.9' }));
      symlinkSync(join(import.meta.dir, '../../assets'), join(source, 'assets'));
      writeFileSync(bun, `#!/bin/bash\nif [[ "$1" == --version ]]; then echo 1.4.3; exit; fi\nprintf '%s\\n' "$*" >> "${log}"\ncase "$3" in\n  repo-harness@*) name=repo-harness ;;\n  *) exit 1 ;;\nesac\nversion="\${3#*@}"\nmkdir -p "${modules}/$name"\nprintf '{"name":"%s","version":"%s"}' "$name" "$version" > "${modules}/$name/package.json"\n`);
      chmodSync(bun, 0o755);
      const result = runGlobalRuntimeSetup({ sourceRoot: source, cwd: root, plugins: ['operator'], syncSkill: false,
        hostAdapters: false, externalSkills: false,
        env: { ...process.env, HOME: home, BUN_INSTALL: bunInstall, REPO_HARNESS_BUN_EXECUTABLE: bun } });
      expect(result.steps.find((step) => step.step === 'install repo-harness CLI')).toMatchObject({ status: 'ok' });
      expect(readFileSync(log, 'utf8')).toBe('add -g repo-harness@9.9.9 --no-cache\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Desktop keeps its own CLI, accepts its own version and names the installer for another one', () => {
    const root = mkdtempSync(join(tmpdir(), 'desktop-console-'));
    const source = join(root, 'app', 'rh');
    const home = join(root, 'home');
    const bun = join(root, 'bun');
    const log = join(root, 'bun.log');
    const runtime = process.execPath;
    try {
      mkdirSync(join(source, 'bin'), { recursive: true });
      mkdirSync(join(home, '.bun/install/global/node_modules'), { recursive: true });
      writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'repo-harness', version: '9.9.9' }));
      symlinkSync(source, join(home, '.bun/install/global/node_modules/repo-harness'));
      writeFileSync(bun, `#!/bin/bash\nif [[ "$1" == --version ]]; then echo 1.5.0; exit; fi\nprintf '%s\\n' "$*" >> "${log}"\n`, { mode: 0o755 });
      process.execPath = join(source, 'bin', 'bun');
      const update = (version: string) => runGlobalRuntimeSetup({ sourceRoot: source, cwd: root, plugins: [], updateMode: true, syncSkill: false,
        hostAdapters: false, externalSkills: false, installSpec: `repo-harness@${version}`,
        env: { ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun'), REPO_HARNESS_BUN_EXECUTABLE: bun } }).steps;
      expect(update('9.9.9')).toContainEqual({ step: 'install repo-harness CLI', status: 'skipped', detail: 'Desktop supplies rh 9.9.9' });
      expect(update('9.9.9')).toContainEqual({ step: 'verify managed runtime dependencies', status: 'ok', detail: 'repo-harness@9.9.9' });
      expect(update('9.9.10').at(-1)).toEqual({ step: 'install repo-harness CLI', status: 'failed',
        detail: 'Desktop supplies rh 9.9.9. To get 9.9.10, run the Desktop installer with REPO_HARNESS_VERSION=9.9.10.' });
      expect(existsSync(log)).toBe(false);
    } finally {
      process.execPath = runtime;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * Regression guard for the #169 base-dropping class on the setup-global surface.
 *
 * `runGlobalRuntimeSetup` builds its one environment record as
 * `bindBunRuntimeEnv(commandEnv(sourceRoot, opts.env), bunExecutable)`
 * (src/cli/commands/global-runtime.ts). With no caller env both helpers used to
 * base on `{}`, so the composed record held one or two keys and the whole
 * process environment was discarded.
 *
 * Most consumers are masked: `homeDir(env)` resolves
 * `env?.HOME ?? process.env.HOME ?? homedir()`, so it re-reads process.env and
 * survives the drop. The one unmasked sink is the very first use of the record,
 * `requireInstallState(env)` -> `installProfileStatePath(env)`
 * (src/cli/installer/install-profile.ts), whose chain is
 * `env.HOME ?? homedir()` with no process.env step. Bun caches `homedir()` at
 * process start, so on a dropped base that resolves to the operator's real home
 * and every caller-visible HOME lever is lost.
 *
 * Observable: a legacy protocol-1 install-state file seeded under an overridden
 * HOME must be the file the install state read fails closed on, and the thrown message
 * carries the resolved path. That read happens before any process spawn or
 * filesystem write, so this guard has no side effects on either code path.
 */
describe('global runtime setup command env base', () => {
  function runWithSeededHome(sourceRoot: string, home: string): () => unknown {
    return () => runGlobalRuntimeSetup({
      sourceRoot,
      cwd: home,
      installCli: false,
      syncSkill: false,
      hostAdapters: false,
      externalSkills: false,
    });
  }

  function withOverriddenHome(label: string, body: (tmp: string, home: string, statePath: string) => void): void {
    const tmp = join(tmpdir(), `repo-harness-global-runtime-env-base-${label}-${Date.now()}`);
    const home = join(tmp, 'home');
    const statePath = installStateFixturePath({ HOME: home });
    const previousHome = process.env.HOME;
    const previousFlag = process.env.REPO_HARNESS_LINK_INSTALLED_COPIES;
    try {
      mkdirSync(join(home, '.repo-harness'), { recursive: true });
      // Retired protocol-1 state: readInstallState fails closed on it and the
      // error names the path it resolved, which is exactly the datum under guard.
      writeFileSync(statePath, JSON.stringify({ protocol: 1, profile: 'full' }));
      process.env.HOME = home;
      delete process.env.REPO_HARNESS_LINK_INSTALLED_COPIES;
      body(tmp, home, statePath);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousFlag === undefined) delete process.env.REPO_HARNESS_LINK_INSTALLED_COPIES;
      else process.env.REPO_HARNESS_LINK_INSTALLED_COPIES = previousFlag;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  test('npx cache source with no caller env keeps process.env as the constructed env base', () => {
    withOverriddenHome('npx', (tmp, home, statePath) => {
      // isNpxCacheSource() matches on the `_npx` path segment, so this drives the
      // branch that injects REPO_HARNESS_LINK_INSTALLED_COPIES with no caller env.
      const source = join(tmp, '_npx', 'abc123', 'node_modules', 'repo-harness');
      mkdirSync(source, { recursive: true });
      expect(runWithSeededHome(source, home)).toThrow(statePath);
    });
  });

  test('non-npx source with no caller env keeps process.env as the constructed env base', () => {
    withOverriddenHome('plain', (tmp, home, statePath) => {
      // commandEnv() passes `undefined` straight through here (a well-defined
      // value downstream); bindBunRuntimeEnv() is the helper that must not
      // materialize a PATH-only record out of it.
      const source = join(tmp, 'installed', 'repo-harness');
      mkdirSync(source, { recursive: true });
      expect(runWithSeededHome(source, home)).toThrow(statePath);
    });
  });
});

describe('update leftover summary', () => {
  // The fake Bun stands in for the installed package entrypoint and runs a bash script.
  function withFakeBun(script: (root: string) => string, body: () => void): void {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-update-leftovers-'));
    const previous = process.env.REPO_HARNESS_BUN_EXECUTABLE;
    try {
      const bun = join(root, 'bun');
      writeFileSync(bun, `#!/bin/bash\n${script(root)}`);
      chmodSync(bun, 0o755);
      process.env.REPO_HARNESS_BUN_EXECUTABLE = bun;
      body();
    } finally {
      if (previous === undefined) delete process.env.REPO_HARNESS_BUN_EXECUTABLE;
      else process.env.REPO_HARNESS_BUN_EXECUTABLE = previous;
      rmSync(root, { recursive: true, force: true });
    }
  }

  // The fake package prints a fixed result for any upgrade call.
  function withFakeUpgrade(stdout: string, stderr: string, body: () => void): void {
    withFakeBun((root) => {
      writeFileSync(join(root, 'stdout.json'), stdout);
      return `cat "${join(root, 'stdout.json')}"\nprintf '%s' '${stderr}' >&2\nexit 1\n`;
    }, body);
  }

  test('an updater forwards the summary line of a newer package whose upgrade --json shape changed', () => {
    withFakeBun(() => [
      'if [[ " $* " == *" --summary-line "* ]]; then echo \'3 leftovers (1 removable). Run: rh upgrade\'; exit 1; fi',
      'echo \'{"leftovers":{"count":3}}\'',
      'exit 1',
      '',
    ].join('\n'), () => {
      expect(updateLeftoverSummary(tmpdir(), false)).toBe('3 leftovers (1 removable). Run: rh upgrade');
    });
  });

  test('an updater reports a package that prints no summary line as a failed check', () => {
    withFakeUpgrade('', 'error: unknown option --summary-line token=hunter2', () => {
      expect(updateLeftoverSummary(tmpdir(), false))
        .toBe('Leftover check failed: error: unknown option --summary-line token=[redacted]. Run: rh upgrade');
    });
  });

  test('an updater forwards the summary line that the real package entrypoint prints', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-update-leftovers-real-'));
    const keys = ['HOME', 'REPO_HARNESS_HOME', 'REPO_HARNESS_BUN_EXECUTABLE'] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    try {
      mkdirSync(join(root, 'home'));
      mkdirSync(join(root, 'cwd'));
      process.env.HOME = join(root, 'home');
      process.env.REPO_HARNESS_HOME = join(root, 'home', '.repo-harness');
      delete process.env.REPO_HARNESS_BUN_EXECUTABLE;
      const cwd = join(root, 'cwd');
      expect(updateLeftoverSummary(cwd, false)).toBe('0 leftovers (0 removable). Run: rh upgrade');
      expect(spawnSync('git', ['init', '-q'], { cwd }).status).toBe(0);
      const ignore = join(cwd, '.gitignore');
      const edited = '# BEGIN: repo-harness generated-runtime\npersonal/\n# END: repo-harness generated-runtime\n';
      writeFileSync(ignore, edited);
      expect(updateLeftoverSummary(cwd, false)).toBe('Managed .gitignore block refresh pending; run rh upgrade --scope project --apply');
      expect(readFileSync(ignore, 'utf8')).toBe(edited);
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  const checkResult = (overrides: Partial<UpgradeResult>): UpgradeResult => ({
    items: [], apply: false, exitCode: 1, removedPaths: [], refreshedPaths: [], keptPaths: [], operatorKept: [], ...overrides,
  });

  test('summary line counts leftovers and keeps secret-like path segments out', () => {
    const items = Array.from({ length: 400 }, (_, index): LeftoverItem => ({
      location: 'global',
      surface: 'skill',
      path: `/fixture/token=abc/skill-${index}`,
      retiredBy: 'fixture',
      ownership: index === 0 ? 'owned-clean' : 'unowned',
      proof: null,
      action: index === 0 ? 'remove' : 'report',
      reason: 'Fixture leftover for the update summary line.',
    }));
    expect(formatUpgradeSummaryLine(checkResult({ items }))).toBe('400 leftovers (1 removable). Run: rh upgrade');
  });

  test('summary line omits raw ignore notices and reports only pending refreshes', () => {
    const ignoreNotice = 'private/path\ntoken=abc';
    expect(formatUpgradeSummaryLine(checkResult({ ignoreNotice }))).toBe('Managed .gitignore block refresh pending; run rh upgrade --scope project --apply');
    expect(formatUpgradeSummaryLine(checkResult({ apply: true, exitCode: 0, ignoreNotice }))).toBe('0 leftovers (0 removable). Run: rh upgrade');
  });

  test('summary line reports a failed check as a warning with redacted error text', () => {
    expect(formatUpgradeSummaryLine(checkResult({ error: 'catalog failed token=hunter2' })))
      .toBe('Leftover check failed: catalog failed token=[redacted]. Run: rh upgrade');
  });

  test('registered summary counts pending ready repos and names skipped and failed repos', () => {
    const repos = [
      { path: '/fixture/a', status: 'ready', pending: true },
      { path: '/fixture/b', status: 'ready', pending: false },
      { path: '/fixture/c', status: 'skipped', reason: 'dirty_worktree' },
      { path: '/fixture/d', status: 'failed', error: 'init plan failed' },
    ];
    withFakeUpgrade(`${JSON.stringify({ revision: `sha256:${'0'.repeat(64)}`, apply: false, exitCode: 1, repos })}\n`, '', () => {
      expect(updateRegisteredUpgradeSummary(tmpdir(), false)).toBe(
        `Registered repos: 1 of 4 have pending project upgrade work (/fixture/a); 1 skipped; 1 failed. Preview: rh upgrade --registered. Apply: rh upgrade --registered --apply --expected-revision sha256:${'0'.repeat(64)}`,
      );
    });
  });

  test('registered summary says when the count cannot be computed instead of printing a number', () => {
    withFakeUpgrade('{"revision":null,"apply":false,"exitCode":2,"repos":[],"error":"registry authority is not valid JSON"}\n', '', () => {
      expect(updateRegisteredUpgradeSummary(tmpdir(), false)).toBe(
        'Registered repo upgrade check could not be computed: registry authority is not valid JSON. Preview: rh upgrade --registered',
      );
    });
    withFakeUpgrade('not json\n', '', () => {
      expect(updateRegisteredUpgradeSummary(tmpdir(), false)).toBe(
        'Registered repo upgrade check could not be computed: upgrade --registered --json returned no repo list. Preview: rh upgrade --registered',
      );
    });
  });
});

describe('update registered repo summary', () => {
  test('runs the real preview and writes nothing in registered repos or the registry', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-update-registered-')));
    const f = registeredReposFixture(root);
    const keys = ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_NOSYSTEM', 'REPO_HARNESS_HOME', 'REPO_HARNESS_WORKTREE_ROOT', 'REPO_HARNESS_BUN_EXECUTABLE'] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    try {
      const current = adoptedRepo(f, 'current');
      const stale = adoptedRepo(f, 'stale');
      writeFileSync(join(stale, 'CLAUDE.md'), RELEASED_PROJECT['CLAUDE.md']!);
      commitAll(f, stale, 'keep released root rules');
      writeRegistry(f, [current, stale, join(root, 'missing')]);
      const registryBefore = readFileSync(f.registry, 'utf8');
      const before = [current, stale].map((repo) => [worktreeSnapshot(repo), git(f, repo, 'status', '--porcelain'), git(f, repo, 'rev-parse', 'HEAD')]);
      for (const key of keys) {
        if (f.env[key] === undefined) delete process.env[key];
        else process.env[key] = f.env[key];
      }
      expect(updateRegisteredUpgradeSummary(root, false)).toMatch(new RegExp(
        `^Registered repos: 1 of 3 have pending project upgrade work \\(${stale}\\); 1 skipped\\. Preview: rh upgrade --registered\\. Apply: rh upgrade --registered --apply --expected-revision sha256:[0-9a-f]{64}$`,
      ));
      expect(readFileSync(f.registry, 'utf8')).toBe(registryBefore);
      expect([current, stale].map((repo) => [worktreeSnapshot(repo), git(f, repo, 'status', '--porcelain'), git(f, repo, 'rev-parse', 'HEAD')])).toEqual(before);
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('runtime ignore rules step', () => {
  const BEGIN = '# BEGIN: repo-harness runtime-state';
  const OLD_BLOCK = renderManagedBlock(runtimeStateIgnoreOperation(''));
  const RETIRE = 'retire user-level runtime ignore block';
  /** A registry fixture with an update runner, a repository maker and a user-level excludes file that holds the old block. */
  function withIgnoreFixture(run: (f: RegisteredReposFixture, update: (extra?: NodeJS.ProcessEnv, plugins?: readonly PluginId[]) => ReturnType<typeof runGlobalRuntimeSetup>, repo: (name: string, adopted?: boolean, ...init: string[]) => string, userExcludes: string) => void): void {
    const f = registeredReposFixture(realpathSync(mkdtempSync(join(tmpdir(), 'runtime-ignore-'))));
    const env = { ...f.env, BUN_INSTALL: join(f.root, 'bun') };
    const userExcludes = join(f.env.XDG_CONFIG_HOME!, 'git', 'ignore');
    mkdirSync(dirname(userExcludes), { recursive: true });
    writeFileSync(userExcludes, `*.log\n\n${OLD_BLOCK}\n`);
    const repo = (name: string, adopted = true, ...init: string[]) => {
      const path = join(f.root, name);
      mkdirSync(path);
      git(f, path, 'init', '-q', ...init);
      if (adopted) { mkdirSync(join(path, '.ai', 'harness'), { recursive: true }); writeFileSync(join(path, '.ai', 'harness', 'policy.json'), '{}\n'); }
      return path;
    };
    try {
      run(f, (extra = {}, plugins: readonly PluginId[] = []) => runGlobalRuntimeSetup({ cwd: f.root, env: { ...env, ...extra }, plugins, updateMode: true, installCli: false, syncSkill: false, hostAdapters: false, externalSkills: false }), repo, userExcludes);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }
  const step = (result: ReturnType<typeof runGlobalRuntimeSetup>, name: string) => result.steps.find(entry => entry.step === name);
  const exclude = (repo: string) => join(repo, '.git', 'info', 'exclude');

  test('failed update restores both levels of Git excludes and the repository ownership ledgers', () => withIgnoreFixture((f, update, repo, userExcludes) => {
    const fresh = repo('fresh'), listed = repo('listed');
    writeRegistry(f, [fresh, listed]);
    const userBytes = readFileSync(userExcludes);
    const freshBytes = readFileSync(exclude(fresh));
    const listedBytes = `*.tmp\n\n${OLD_BLOCK}\n`;
    writeFileSync(exclude(listed), listedBytes);
    const legacyLedger = join(f.env.HOME!, '.repo-harness', 'repository-excludes.json');
    const legacyBytes = JSON.stringify({ version: 1, entries: [{ repo_id: 'id', repo_path: listed, exclude_path: exclude(listed) }] });
    writeFileSync(legacyLedger, legacyBytes);

    // A regular file at the skill root forces syncCrossReviewSkills to fail without short-circuiting ignore rules.
    const codexSkills = join(f.env.HOME!, '.codex', 'skills');
    mkdirSync(dirname(codexSkills), { recursive: true });
    writeFileSync(codexSkills, 'not a directory\n');
    const result = update({}, ['cross-review']);
    expect(result.exitCode).toBe(1);
    expect(result.steps.filter(entry => entry.status === 'failed').map(entry => entry.step)).toEqual(['cross-review skills']);
    expect(step(result, 'write runtime ignore rules')?.status).toBe('ok');
    expect(step(result, RETIRE)?.status).toBe('ok');
    expect(readFileSync(userExcludes)).toEqual(userBytes);
    expect(readFileSync(exclude(fresh))).toEqual(freshBytes);
    expect(readFileSync(exclude(listed), 'utf8')).toBe(listedBytes);
    expect(readFileSync(legacyLedger, 'utf8')).toBe(legacyBytes);
    for (const path of [fresh, listed]) expect(existsSync(repositoryConfigPaths(f.env, resolveHostConfigRepository(path)).ledger)).toBe(false);
  }));

  test('update writes the block into each adopted repository through the ledger of its clone and then retires the user-level block; uninstall reverts each repository ledger', () => withIgnoreFixture((f, update, repo, userExcludes) => {
    const adopted = repo('adopted'), other = repo('not-adopted', false), away = repo('away'), gone = repo('gone'), moved = repo('moved'), fresh = repo('fresh');
    writeRegistry(f, [adopted, other, away, gone, moved, fresh]);
    const triage = '.ai/harness/triage';
    mkdirSync(join(adopted, triage));
    writeFileSync(join(adopted, triage, '.gitkeep'), '');
    writeFileSync(join(adopted, triage, 'inbox.md'), 'Local notes\n');
    rmSync(exclude(fresh));
    const template = readFileSync(exclude(adopted), 'utf8');
    // An escaped trailing space and a trailing blank line: bytes that a trim would change. The block goes before the final line endings.
    const userBytes = `${template}name\\ \n\n`;
    writeFileSync(exclude(adopted), userBytes);
    // An unavailable registered repository keeps the user-level block.
    renameSync(away, `${away}.moved`);
    expect(step(update(), RETIRE)).toMatchObject({ status: 'skipped', detail: `${userExcludes}: kept the runtime-state block until every registered repository holds its own proved block` });
    expect(readFileSync(userExcludes, 'utf8')).toBe(`*.log\n\n${OLD_BLOCK}\n`);
    renameSync(`${away}.moved`, away);
    // rh created this file; the user replaces it with blank lines, and the next update puts the block back in.
    writeFileSync(exclude(fresh), '\n\n');
    // rh run from a Git hook inherits GIT_DIR; each repository still resolves its own exclude file.
    const hookEnv = { GIT_DIR: join(adopted, '.git') };
    const inherited = process.env.GIT_DIR;
    process.env.GIT_DIR = hookEnv.GIT_DIR;
    let run: ReturnType<typeof update>;
    try { run = update(hookEnv); } finally { if (inherited === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = inherited; }
    expect(step(run, 'write runtime ignore rules')).toMatchObject({ status: 'ok', detail: expect.stringContaining(`${exclude(away)}: written`) });
    expect(step(run, RETIRE)).toMatchObject({ status: 'ok' });
    expect(readFileSync(userExcludes, 'utf8')).toBe('*.log\n');
    for (const path of [adopted, away]) expect(git(f, path, 'check-ignore', '.ai/harness/events.jsonl')).toBe('.ai/harness/events.jsonl');
    expect(readFileSync(join(adopted, triage, 'inbox.md'), 'utf8')).toBe('Local notes\n');
    expect(git(f, adopted, 'ls-files', '--others', '--exclude-standard', '--', triage)).toBe(`${triage}/.gitkeep`);
    expect(readFileSync(exclude(adopted), 'utf8')).toBe(`${template}name\\ \n\n${OLD_BLOCK}\n\n`);
    // A repository that is not adopted gets no rule.
    expect(readFileSync(exclude(other), 'utf8')).toBe(template);
    for (const path of [adopted, away]) expect(openRepositoryFileGate(f.env, repositoryConfigPaths(f.env, resolveHostConfigRepository(path))).recorded(exclude(path))).toHaveLength(1);
    expect(existsSync(join(f.env.HOME!, '.repo-harness', 'repository-excludes.json'))).toBe(false);
    // P2: an edit inside a block goes to the vault, a line outside a block stays. P1: a deleted file releases its record. P6: a linked info/ keeps its block.
    writeFileSync(exclude(away), readFileSync(exclude(away), 'utf8').replace(`${BEGIN}\n`, `${BEGIN}\nscratch-*/\n`));
    writeFileSync(exclude(adopted), `${readFileSync(exclude(adopted), 'utf8')}later/\n`);
    rmSync(exclude(gone));
    const info = join(moved, '.git', 'info');
    renameSync(info, join(f.root, 'moved-info'));
    symlinkSync(join(f.root, 'moved-info'), info);
    // Uninstall goes by the repository ledgers, so a repository that left the registry still loses its block.
    writeRegistry(f, []);
    const removal = runUserUninstall({ target: 'both', env: { ...f.env, ...hookEnv } });
    expect(readFileSync(exclude(adopted), 'utf8')).toBe(`${userBytes}later/\n`);
    expect(removal.items).toContainEqual({ path: exclude(away), action: 'reverted', reason: expect.stringContaining('scratch-*/') });
    expect(readFileSync(exclude(away), 'utf8')).toBe(template);
    expect(removal.items).toContainEqual({ path: exclude(moved), action: 'unresolved', reason: expect.stringContaining(`${info} is a link`) });
    expect(readFileSync(exclude(moved), 'utf8')).toContain(OLD_BLOCK);
    // The outside change leaves whole-file ownership unproved: the file and its blank lines stay.
    expect(readFileSync(exclude(fresh), 'utf8')).toBe('\n\n');
    // The identical block put back by hand after the release is the user's.
    writeFileSync(exclude(gone), `${template}\n${OLD_BLOCK}\n`);
    runUserUninstall({ target: 'both', env: f.env });
    expect(readFileSync(exclude(gone), 'utf8')).toBe(`${template}\n${OLD_BLOCK}\n`);
  }));

  test('preview and update cover edited repository and retired user blocks once and keep surrounding bytes', () => withIgnoreFixture((f, update, repo, userExcludes) => {
    const adopted = repo('edited');
    writeRegistry(f, [adopted]);
    const path = exclude(adopted);
    const edited = OLD_BLOCK.replace(`${BEGIN}\n`, `${BEGIN}\nmine/\nsecond/\n`);
    const original = (`before\\ \n\n${edited}\nafter\\ `).replaceAll('\n', '\r\n');
    writeFileSync(path, original);
    writeFileSync(userExcludes, `*.log\n\n${edited}\n`);
    const preview = previewRuntimeBlocks('both', false, f.env, true);
    expect(preview).toContainEqual({ path, selector: 'runtime-state', action: 'replace-edited' });
    expect(preview).toContainEqual({ path: userExcludes, selector: 'runtime-state', action: 'remove-edited' });
    expect(readFileSync(path, 'utf8')).toBe(original);
    const applied = update();
    const notice = step(applied, 'write runtime ignore rules')!.detail!;
    expect(notice.split('replaced-edited:')).toHaveLength(2);
    expect(notice).toContain('"mine/", "second/"');
    expect(readFileSync(notice.match(/copy: ([^;]+);/)![1]!, 'utf8')).toBe(original);
    expect(readFileSync(path, 'utf8')).toBe(original.replace('mine/\r\nsecond/\r\n', ''));
    expect(step(applied, RETIRE)?.detail).toContain(`replaced-edited:${userExcludes}`);
    expect(readFileSync(userExcludes, 'utf8')).toBe('*.log\n');
    const inode = lstatSync(path).ino;
    expect(step(update(), 'write runtime ignore rules')!.detail).not.toContain('replaced-edited:');
    expect(lstatSync(path).ino).toBe(inode);
  }));

  test('update imports the blocks that an earlier release listed: balanced blocks refresh and only edits need recovery', () => withIgnoreFixture((f, update, repo) => {
    const listed = repo('listed'), edited = repo('edited'), unlisted = repo('unlisted'), annotated = repo('annotated');
    writeRegistry(f, [listed, edited, unlisted, annotated]);
    const template = readFileSync(exclude(listed), 'utf8');
    const editedBlock = OLD_BLOCK.replace(`${BEGIN}\n`, `${BEGIN}\nmine/\n`);
    for (const [path, block] of [[listed, OLD_BLOCK], [edited, editedBlock], [unlisted, OLD_BLOCK]] as const) writeFileSync(exclude(path), `${template}\n${block}\n`);
    // A marker must be a whole line: a note after the END line belongs to the user, so the block is unbalanced and stays.
    const annotatedBytes = `${template}*.log\n\n${OLD_BLOCK} (local note)\nscratch/\n`;
    writeFileSync(exclude(annotated), annotatedBytes);
    const list = join(f.env.HOME!, '.repo-harness', 'repository-excludes.json');
    // An invalid list stops the step and stays.
    writeFileSync(list, '{"version":1,"entries":[{}]}\n');
    expect(step(update(), 'write runtime ignore rules')).toMatchObject({ status: 'failed', detail: expect.stringContaining('repository_excludes_ledger_invalid') });
    expect(existsSync(list)).toBe(true);
    writeFileSync(list, JSON.stringify({ version: 1, entries: [listed, edited, annotated].map((path) => ({ repo_id: 'id', repo_path: path, exclude_path: exclude(path) })) }));
    const detail = step(update(), 'write runtime ignore rules')!.detail;
    expect(detail).toContain(`${exclude(listed)}: imported`);
    expect(detail).toContain(`replaced-edited:${exclude(edited)}`);
    expect(detail).toContain('mine/');
    expect(detail).toContain(`${exclude(unlisted)}: current`);
    expect(detail).toContain(`${exclude(annotated)}: not imported (unbalanced runtime-state markers)`);
    expect(detail).toContain(`${exclude(annotated)}: unbalanced repo-harness runtime-state markers; preserving the file`);
    expect(existsSync(list)).toBe(false);
    // A recorded block that the user deleted comes back at the next update, as before the ledger.
    writeFileSync(exclude(listed), template);
    expect(step(update(), 'write runtime ignore rules')!.detail).toContain(`${exclude(listed)}: written`);
    runUserUninstall({ target: 'both', env: f.env });
    expect([listed, edited, unlisted, annotated].map((path) => readFileSync(exclude(path), 'utf8'))).toEqual([template, template, template, annotatedBytes]);
  }));

  test('update refuses a link below the common dir, a target in the rh home, a non-UTF-8 file and reversed markers, and keeps the user-level block', () => {
    const link = (path: string, target: string) => { rmSync(path, { force: true }); symlinkSync(target, path); };
    const rows: { name: string; setup: (repo: string, f: RegisteredReposFixture, userExcludes: string) => string; init?: (f: RegisteredReposFixture) => string[]; reason: (repo: string) => string }[] = [
      { name: 'linked file', reason: (repo) => `${exclude(repo)} is a link`, setup: (repo, f) => { writeFileSync(join(f.root, 'shared'), '# shared\n'); link(exclude(repo), join(f.root, 'shared')); return join(f.root, 'shared'); } },
      { name: 'dangling relative link', reason: (repo) => `${exclude(repo)} is a link`, setup: (repo, f) => { link(exclude(repo), '../../../missing-shared'); return join(f.root, 'missing-shared'); } },
      { name: 'dangling link into the rh home', reason: (repo) => `${exclude(repo)} is a link`, setup: (repo, f) => { link(exclude(repo), join(f.env.HOME!, '.repo-harness', 'stray')); return join(f.env.HOME!, '.repo-harness', 'stray'); } },
      { name: 'linked info directory', reason: (repo) => `${join(repo, '.git', 'info')} is a link`,
        setup: (repo, f) => { renameSync(join(repo, '.git', 'info'), join(f.root, 'info')); symlinkSync(join(f.root, 'info'), join(repo, '.git', 'info')); return join(f.root, 'info', 'exclude'); } },
      { name: 'Git directory in the rh home', reason: () => 'rh does not write host configuration inside', init: f => ['--separate-git-dir', join(f.env.HOME!, '.repo-harness', 'gitdir')],
        setup: (_repo, f) => join(f.env.HOME!, '.repo-harness', 'gitdir', 'info', 'exclude') },
      { name: 'reversed repository markers', reason: () => 'unbalanced repo-harness runtime-state markers', setup: (repo) => { writeFileSync(exclude(repo), `# END: repo-harness runtime-state\ncustom-only/\n${BEGIN}\n`); return exclude(repo); } },
      { name: 'non-UTF-8 file', reason: () => 'not UTF-8 text', setup: (repo) => { writeFileSync(exclude(repo), Buffer.from([0x6e, 0xff, 0x0a])); return exclude(repo); } },
      { name: 'repository exclude is the user-level file', reason: (repo) => `${exclude(repo)} is a link`, setup: (repo, _f, userExcludes) => { link(exclude(repo), userExcludes); return userExcludes; } },
    ];
    for (const row of rows) withIgnoreFixture((f, update, repo, userExcludes) => {
      const path = repo('repo', true, ...(row.init?.(f) ?? []));
      writeRegistry(f, [path]);
      const target = row.setup(path, f, userExcludes);
      const before = existsSync(target) ? readFileSync(target) : null;
      const run = update();
      expect(step(run, 'write runtime ignore rules'), row.name).toMatchObject({ status: 'ok', detail: expect.stringContaining(row.reason(path)) });
      expect(step(run, RETIRE), row.name).toMatchObject({ status: 'skipped' });
      expect(readFileSync(userExcludes, 'utf8').includes(OLD_BLOCK), row.name).toBe(true);
      expect(existsSync(target) ? readFileSync(target) : null, row.name).toEqual(before);
    });
  });
});

// The bootstrap's Bun record (#2853): imported once, and only for the bytes that the bootstrap measured (ownership probe P3).
describe('Bun bootstrap record import', () => {
  test.each([
    { label: 'imports once; a second file of the same record adds nothing and goes', change: 'none' },
    { label: 'a binary that changed since the bootstrap gets no record, and the claim goes', change: 'binary' },
    { label: 'a malformed file stops with a named error and stays', change: 'malformed' },
    { label: 'a recorded Bun that is gone does not block a bootstrap into another BUN_INSTALL', change: 'relocated' },
  ] as const)('%s', ({ change }) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bun-bootstrap-')));
    const env = { HOME: home };
    const bun = join(home, '.bun', 'bin', 'bun');
    try {
      mkdirSync(dirname(bun), { recursive: true });
      writeFileSync(bun, 'bun 1.4.4\n');
      const file = bunBootstrapRecordPath(env);
      const bootstrap = { installed_by: 'rh-bootstrap', version: '1.4.4', path: bun, sha256: sha256Prefixed(Buffer.from('bun 1.4.4\n')), directories: [join(home, '.bun')],
        profile: { file: join(home, '.zshrc'), inserted: '\n# bun\nexport BUN_INSTALL="$HOME/.bun"\n' } };
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, change === 'malformed' ? JSON.stringify({ ...bootstrap, sha256: 'not a hash' }) : JSON.stringify(bootstrap), { mode: 0o600 });
      if (change === 'binary') writeFileSync(bun, 'bun 1.5.0\n');
      const ledgerFile = join(home, '.repo-harness', 'config', 'ledger.json');
      if (change === 'malformed') {
        expect(() => importBunBootstrapRecord(env)).toThrow(`the Bun bootstrap record is malformed, so rh does not import it; it stays: ${file}`);
        expect([existsSync(file), existsSync(ledgerFile)]).toEqual([true, false]);
        return;
      }
      expect(importBunBootstrapRecord(env)).toBe(change === 'binary' ? 'changed' : 'imported');
      expect(existsSync(file)).toBe(false);
      if (change === 'binary') { expect(existsSync(ledgerFile)).toBe(false); return; }
      const { path: _path, sha256, ...rest } = bootstrap;
      expect(JSON.parse(readFileSync(ledgerFile, 'utf8')).tools).toEqual({ bun: { ...rest, removable: false, paths: { [bun]: { committed: { type: 'file', sha256 } } } } });
      // A stop after the ledger write left the file: the next run adds nothing and removes it.
      const ledger = readFileSync(ledgerFile);
      writeFileSync(file, JSON.stringify(bootstrap), { mode: 0o600 });
      expect(importBunBootstrapRecord(env)).toBe('already_recorded');
      expect([existsSync(file), readFileSync(ledgerFile)]).toEqual([false, ledger]);
      if (change !== 'relocated') return;
      // The old binary goes; the user bootstraps Bun again into another BUN_INSTALL.
      rmSync(join(home, '.bun'), { recursive: true });
      const moved = join(home, '.bun2', 'bin', 'bun');
      mkdirSync(dirname(moved), { recursive: true });
      writeFileSync(moved, 'bun 1.4.4\n');
      writeFileSync(file, JSON.stringify({ ...bootstrap, path: moved, directories: [join(home, '.bun2')] }), { mode: 0o600 });
      expect(importBunBootstrapRecord(env)).toBe('imported');
      expect(JSON.parse(readFileSync(ledgerFile, 'utf8')).tools.bun).toEqual({ ...rest, directories: [join(home, '.bun2')], removable: false, paths: { [moved]: { committed: { type: 'file', sha256 } } } });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
