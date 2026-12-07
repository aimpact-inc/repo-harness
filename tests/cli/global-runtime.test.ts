import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { RETIRED_CODEGRAPH_HOST_CONFIG_STEP, RETIRED_WAZA_HOST_SURFACES_STEP, runGlobalRuntimeSetup, removeBrainRootConfiguration, updateLeftoverSummary, updateRegisteredUpgradeSummary } from '../../src/cli/commands/global-runtime';
import { checkSkillProjection } from '../../src/cli/commands/doctor';
import { installStateStatus, readInstallState, RETIRED_WAZA_SKILL_NAMES } from '../../src/cli/installer/install-profile';
import { antigravitySkillRoot, hostSkillRoot, providerSkillLock, stagedSkillRoot } from '../../src/effects/host-skill-roots';
import { pathRecordKey } from '../../src/effects/host-config/path-records';
import { registerArchitecturePlugin } from '../../src/cli/runtime-transaction';
import { runUserUninstall } from '../../src/cli/installer/uninstall';
import { formatUpgradeSummaryLine, type UpgradeResult } from '../../src/cli/commands/upgrade';
import type { LeftoverItem } from '../../src/effects/upgrade/legacy-inventory';
import type { LegacyWorktreeCandidate } from '../../src/effects/upgrade/legacy-worktree-cleanup';
import { adoptedRepo, commitAll, git, registeredReposFixture, worktreeSnapshot, writeRegistry, type RegisteredReposFixture } from '../helpers/registered-repos';
import { renderManagedBlock } from '../../src/core/adoption/managed-block';
import { runtimeStateIgnoreOperation } from '../../src/effects/adoption/gitignore-plan';
import { installStateFixturePath } from '../helpers/install-ownership';
import { version as PACKAGE_VERSION } from '../../package.json';
import { bunBootstrapRecordPath, importBunBootstrapRecord } from '../../src/effects/host-config/tools';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { antigravityMcpConfigPath, openHostConfigGate, openRepositoryFileGate } from '../../src/effects/host-config/gate';
import { hostConfigPaths, readLedger } from '../../src/effects/host-config/store';
import { jsonFragment } from '../../src/core/host-config/json-fragment';
import { tomlFragment } from '../../src/core/host-config/toml-fragment';
import { HC_MIN_VERSION } from '../../src/core/terminal/herdr-pin';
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

describe('retired brainRoot configuration key', () => {
  // rh no longer has a vault surface (issue #2937). Update removes the key once and keeps every other byte.
  test('removes only the brainRoot member and keeps the rest of the document byte-identical', () => {
    const rows: Array<readonly [string, string, string]> = [
      ['first member', '{\n    "brainRoot": "/v",\n    "security":   { "mode": "strict" },\n    "custom": [1, 2, 3]\n}\n', '{\n    "security":   { "mode": "strict" },\n    "custom": [1, 2, 3]\n}\n'],
      ['last member', '{\n  "security": { "mode": "strict" },\n  "brainRoot": "/v"\n}\n', '{\n  "security": { "mode": "strict" }\n}\n'],
      ['nested unique members', '{"brainRoot":"/v","custom":[{"a":1},{"a":2}],"text":"雪 { \\"a\\": 1 }"}\n', '{"custom":[{"a":1},{"a":2}],"text":"雪 { \\"a\\": 1 }"}\n'],
      ['only member', '{\n  "brainRoot": "/v"\n}\n', '{}\n'],
      // A Windows checkout converts LF to CRLF; the renderer keeps its line ending.
      ['CRLF', '{\r\n  "brainRoot": "/v",\r\n  "a": 1\r\n}\r\n', '{\r\n  "a": 1\r\n}\r\n'],
    ];
    for (const [name, original, expected] of rows) {
      const home = mkdtempSync(join(tmpdir(), 'repo-harness-brainroot-key-'));
      try {
        const env = { ...process.env, HOME: home };
        mkdirSync(join(home, '.repo-harness'), { recursive: true });
        const path = join(home, '.repo-harness', 'config.json');
        writeFileSync(path, original);
        expect(removeBrainRootConfiguration(env), name).toBe(true);
        expect(readFileSync(path, 'utf8'), name).toBe(expected);
        // The next run finds no key, so the file stays as it is.
        expect(removeBrainRootConfiguration(env), name).toBe(false);
        expect(readFileSync(path, 'utf8'), name).toBe(expected);
      } finally { rmSync(home, { recursive: true, force: true }); }
    }
  });

  test.each([
    ['duplicate scalar', Buffer.from('{"brainRoot":"/v","custom":1,"custom":2}'), 'duplicate member names'],
    ['duplicate object', Buffer.from('{"brainRoot":"/v","custom":{"a":1},"custom":{"b":2}}'), 'duplicate member names'],
    ['duplicate retired key', Buffer.from('{"brainRoot":"/v","brainRoot":"/w"}'), 'duplicate member names'],
    ['nested duplicate', Buffer.from('{"brainRoot":"/v","custom":{"a":1,"a":2}}'), 'duplicate member names'],
    ['array-nested escaped duplicate', Buffer.from('{"brainRoot":"/v","custom":[{"a":1,"\\u0061":2}]}'), 'duplicate member names'],
    ['invalid UTF-8', Buffer.concat([Buffer.from('{"brainRoot":"/v","custom":"'), Buffer.from([0xff]), Buffer.from('"}')]), 'invalid UTF-8'],
  ])('refuses %s without changing any configuration bytes', (_name, original, reason) => {
    const home = mkdtempSync(join(tmpdir(), 'repo-harness-brainroot-invalid-'));
    try {
      const env = { ...process.env, HOME: home };
      mkdirSync(join(home, '.repo-harness'), { recursive: true });
      const path = join(home, '.repo-harness', 'config.json');
      writeFileSync(path, original);
      expect(() => removeBrainRootConfiguration(env)).toThrow(reason);
      expect(readFileSync(path)).toEqual(original);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test('leaves a configuration without the key untouched and fails closed on invalid JSON', () => {
    const home = mkdtempSync(join(tmpdir(), 'repo-harness-brainroot-absent-'));
    try {
      const env = { ...process.env, HOME: home };
      mkdirSync(join(home, '.repo-harness'), { recursive: true });
      const path = join(home, '.repo-harness', 'config.json');
      const text = '{ "security": { "mode": "strict" } }\n';
      writeFileSync(path, text);
      expect(removeBrainRootConfiguration(env)).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe(text);
      writeFileSync(path, '{invalid');
      expect(() => removeBrainRootConfiguration(env)).toThrow('not a valid JSON object');
      expect(readFileSync(path, 'utf8')).toBe('{invalid');
    } finally { rmSync(home, { recursive: true, force: true }); }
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
      expect(updateLeftoverSummary(join(root, 'cwd'), false)).toBe('0 leftovers (0 removable). Run: rh upgrade');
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

  test('summary line reports a failed check as a warning with redacted error text', () => {
    expect(formatUpgradeSummaryLine(checkResult({ error: 'catalog failed token=hunter2' })))
      .toBe('Leftover check failed: catalog failed token=[redacted]. Run: rh upgrade');
  });

  test('summary line reports a removable legacy sibling worktree as pending, not failed', () => {
    const candidates: LegacyWorktreeCandidate[] = [
      { path: '/fixture/repo-old', branch: 'feat/old', head: 'a'.repeat(40), verdict: 'remove', reason: 'merged into origin/main', rebuild: 'git worktree add -b feat/old /fixture/repo-old aaa' },
      { path: '/fixture/repo-squash', branch: 'feat/squash', head: 'b'.repeat(40), verdict: 'keep', reason: 'merge proof needs the provider; checked only with --apply', rebuild: null },
    ];
    expect(formatUpgradeSummaryLine(checkResult({ legacyWorktrees: { candidates } }))).toBe(
      '0 leftovers (0 removable). Run: rh upgrade; 1 legacy sibling worktree can be removed; run rh upgrade --scope project --apply',
    );
  });

  test('summary line counts a deferred legacy sibling worktree as pending and names the provider proof', () => {
    const candidate = (name: string, verdict: LegacyWorktreeCandidate['verdict']): LegacyWorktreeCandidate => ({ path: `/fixture/${name}`, branch: `feat/${name}`, head: 'c'.repeat(40), verdict, reason: 'fixture', rebuild: null });
    const hint = (candidates: LegacyWorktreeCandidate[]) => formatUpgradeSummaryLine(checkResult({ legacyWorktrees: { candidates } }));
    expect(hint([candidate('old', 'remove'), candidate('squash', 'deferred'), candidate('dirty', 'keep')])).toBe(
      '0 leftovers (0 removable). Run: rh upgrade; 2 legacy sibling worktrees can be removed (1 needs provider proof); run rh upgrade --scope project --apply',
    );
    expect(hint([candidate('a', 'deferred'), candidate('b', 'deferred')])).toBe(
      '0 leftovers (0 removable). Run: rh upgrade; 2 legacy sibling worktrees can be removed (2 need provider proof); run rh upgrade --scope project --apply',
    );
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
      rmSync(join(stale, 'deploy/README.md'));
      commitAll(f, stale, 'drop managed file');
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
  function withIgnoreFixture(run: (f: RegisteredReposFixture, update: (extra?: NodeJS.ProcessEnv, obsidianSkills?: boolean) => ReturnType<typeof runGlobalRuntimeSetup>, repo: (name: string, adopted?: boolean, ...init: string[]) => string, userExcludes: string) => void): void {
    const f = registeredReposFixture(realpathSync(mkdtempSync(join(tmpdir(), 'runtime-ignore-'))));
    const env = { ...f.env, BUN_INSTALL: join(f.root, 'bun') };
    const userExcludes = join(f.env.XDG_CONFIG_HOME!, 'git', 'ignore');
    mkdirSync(dirname(userExcludes), { recursive: true });
    writeFileSync(userExcludes, `*.log\n\n${OLD_BLOCK}\n`);
    const repo = (name: string, adopted = true, ...init: string[]) => {
      const path = join(f.root, name);
      mkdirSync(path);
      git(f, path, 'init', '-q', ...init);
      if (adopted) { mkdirSync(join(path, '.ai', 'harness'), { recursive: true }); writeFileSync(join(path, '.ai', 'harness', 'workflow-contract.json'), '{}\n'); }
      return path;
    };
    try {
      run(f, (extra = {}, obsidianSkills) => runGlobalRuntimeSetup({ cwd: f.root, env: { ...env, ...extra }, plugins: [], updateMode: true, installCli: false, syncSkill: false, hostAdapters: false, externalSkills: false, obsidianSkills }), repo, userExcludes);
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

    const result = update({}, true);
    expect(result.exitCode).toBe(1);
    expect(step(result, 'configure Obsidian companion Skills')?.status).toBe('failed');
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
    expect(readFileSync(exclude(adopted), 'utf8')).toBe(`${template}name\\ \n\n${OLD_BLOCK}\n\n`);
    // A repository that is not adopted gets no rule.
    expect(readFileSync(exclude(other), 'utf8')).toBe(template);
    for (const path of [adopted, away]) expect(openRepositoryFileGate(f.env, repositoryConfigPaths(f.env, resolveHostConfigRepository(path))).recorded(exclude(path))).toHaveLength(1);
    expect(existsSync(join(f.env.HOME!, '.repo-harness', 'repository-excludes.json'))).toBe(false);
    // P2: an edit inside a block keeps it, a line outside a block stays. P1: a deleted file releases its record. P6: a linked info/ keeps its block.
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
    expect(removal.items).toContainEqual({ path: exclude(away), action: 'unresolved', reason: expect.stringContaining('changed since rh wrote it; preserved') });
    expect(readFileSync(exclude(away), 'utf8')).toContain('scratch-*/');
    expect(removal.items).toContainEqual({ path: exclude(moved), action: 'unresolved', reason: expect.stringContaining(`${info} is a link`) });
    expect(readFileSync(exclude(moved), 'utf8')).toContain(OLD_BLOCK);
    // The outside change leaves whole-file ownership unproved: the file and its blank lines stay.
    expect(readFileSync(exclude(fresh), 'utf8')).toBe('\n\n');
    // The identical block put back by hand after the release is the user's.
    writeFileSync(exclude(gone), `${template}\n${OLD_BLOCK}\n`);
    runUserUninstall({ target: 'both', env: f.env });
    expect(readFileSync(exclude(gone), 'utf8')).toBe(`${template}\n${OLD_BLOCK}\n`);
  }));

  test('update imports the blocks that an earlier release listed: only a listed block with shipped text becomes a record', () => withIgnoreFixture((f, update, repo) => {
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
    expect(detail).toContain(`${exclude(edited)}: not imported (the block was edited)`);
    expect(detail).toContain(`${exclude(unlisted)}: kept a block that rh cannot prove it wrote`);
    expect(detail).toContain(`${exclude(annotated)}: not imported (unbalanced runtime-state markers)`);
    expect(detail).toContain(`${exclude(annotated)}: unbalanced repo-harness runtime-state markers; preserving the file`);
    expect(existsSync(list)).toBe(false);
    // A recorded block that the user deleted comes back at the next update, as before the ledger.
    writeFileSync(exclude(listed), template);
    expect(step(update(), 'write runtime ignore rules')!.detail).toContain(`${exclude(listed)}: written`);
    runUserUninstall({ target: 'both', env: f.env });
    expect([listed, edited, unlisted, annotated].map((path) => readFileSync(exclude(path), 'utf8'))).toEqual([template, `${template}\n${editedBlock}\n`, `${template}\n${OLD_BLOCK}\n`, annotatedBytes]);
  }));

  test('update refuses a link below the common dir, a target in the rh home, a non-UTF-8 file and an unproved block, and keeps the user-level block', () => {
    const link = (path: string, target: string) => { rmSync(path, { force: true }); symlinkSync(target, path); };
    const rows: { name: string; setup: (repo: string, f: RegisteredReposFixture, userExcludes: string) => string; init?: (f: RegisteredReposFixture) => string[]; reason: (repo: string) => string }[] = [
      { name: 'linked file', reason: (repo) => `${exclude(repo)} is a link`, setup: (repo, f) => { writeFileSync(join(f.root, 'shared'), '# shared\n'); link(exclude(repo), join(f.root, 'shared')); return join(f.root, 'shared'); } },
      { name: 'dangling relative link', reason: (repo) => `${exclude(repo)} is a link`, setup: (repo, f) => { link(exclude(repo), '../../../missing-shared'); return join(f.root, 'missing-shared'); } },
      { name: 'dangling link into the rh home', reason: (repo) => `${exclude(repo)} is a link`, setup: (repo, f) => { link(exclude(repo), join(f.env.HOME!, '.repo-harness', 'stray')); return join(f.env.HOME!, '.repo-harness', 'stray'); } },
      { name: 'linked info directory', reason: (repo) => `${join(repo, '.git', 'info')} is a link`,
        setup: (repo, f) => { renameSync(join(repo, '.git', 'info'), join(f.root, 'info')); symlinkSync(join(f.root, 'info'), join(repo, '.git', 'info')); return join(f.root, 'info', 'exclude'); } },
      { name: 'Git directory in the rh home', reason: () => 'rh does not write host configuration inside', init: f => ['--separate-git-dir', join(f.env.HOME!, '.repo-harness', 'gitdir')],
        setup: (_repo, f) => join(f.env.HOME!, '.repo-harness', 'gitdir', 'info', 'exclude') },
      { name: 'edited repository block', reason: () => 'kept a block that rh cannot prove it wrote', setup: (repo) => { writeFileSync(exclude(repo), `${BEGIN}\ncustom-only/\n# END: repo-harness runtime-state\n`); return exclude(repo); } },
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

describe('one-shot CodeGraph host-config retirement in rh update', () => {
  function withCodegraphHome(run: (ctx: {
    root: string;
    home: string;
    bin: string;
    env: NodeJS.ProcessEnv;
    codexConfig: string;
    claudeJson: string;
    claudeSettings: string;
    antigravityMcp: string;
    codexUser: string;
    claudeJsonUser: string;
    antigravityUser: string;
  }) => void): void {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'rh-retire-codegraph-')));
    registerArchitecturePlugin();
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    const bunInstall = join(home, '.bun');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      BUN_INSTALL: bunInstall,
      PATH: `${bin}:/usr/bin:/bin`,
      REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun'),
    };
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'bun'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.4.4; fi\nexit 0\n');
      chmodSync(join(bin, 'bun'), 0o755);
      writeFakeHc(bin);
      seedGlobalPackageFixture(env);
      recordPluginSelection(env, ['architecture']);

      const codexConfig = join(home, '.codex', 'config.toml');
      const claudeJson = join(home, '.claude.json');
      const claudeSettings = join(home, '.claude', 'settings.json');
      const antigravityMcp = antigravityMcpConfigPath(env);
      const codexUser = 'default_mode_request_user_input = true\n\n[profiles.user]\nmodel = "user-model"\n';
      const claudeJsonUser = '{\n  "numStartups": 1,\n  "mcpServers": {\n    "user": {\n      "command": "user-mcp"\n    }\n  }\n}\n';
      const claudeSettingsUser = '{\n  "permissions": {\n    "allow": [\n      "Bash(ls)"\n    ]\n  }\n}\n';
      const antigravityUser = '{\n  "mcpServers": {\n    "personal": {\n      "command": "my-tool"\n    }\n  }\n}\n';
      for (const [file, content] of [
        [codexConfig, codexUser],
        [claudeJson, claudeJsonUser],
        [claudeSettings, claudeSettingsUser],
        [antigravityMcp, antigravityUser],
      ] as const) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
      }
      const gate = openHostConfigGate({ env });
      gate.apply([
        { path: codexConfig, fragments: [{ owner: 'architecture', selector: 'mcp_servers.codegraph', kind: 'add', strategy: tomlFragment, value: '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp"]\n' }] },
        { path: claudeJson, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'] } }] },
        { path: claudeSettings, fragments: [{ owner: 'architecture', selector: 'permissions.allow[mcp__codegraph__*]', kind: 'add', strategy: jsonFragment, value: 'mcp__codegraph__*' }] },
        { path: antigravityMcp, fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph', args: ['serve', '--mcp'] } }] },
      ]);
      run({ root, home, bin, env, codexConfig, claudeJson, claudeSettings, antigravityMcp, codexUser, claudeJsonUser, antigravityUser });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test('same-version rh update removes all 4 unchanged rh-recorded entries and second update is an idempotent no-op, while rh install and --no-hooks skip it', () => {
    withCodegraphHome(({ root, env, codexConfig, claudeJson, claudeSettings, antigravityMcp, codexUser, claudeJsonUser, antigravityUser }) => {
      // rh install (updateMode: false) must NOT run the one-shot retirement step.
      const installed = runGlobalRuntimeSetup({
        cwd: root, env, plugins: ['architecture'], updateMode: false, installCli: false, syncSkill: false, hostAdapters: true, externalSkills: false,
      });
      expect(installed.exitCode, installed.stdout).toBe(0);
      expect(installed.steps.find((step) => step.step === RETIRED_CODEGRAPH_HOST_CONFIG_STEP)).toBeUndefined();
      expect(readFileSync(codexConfig, 'utf8')).toContain('[mcp_servers.codegraph]');
      expect(JSON.parse(readFileSync(claudeJson, 'utf8')).mcpServers.codegraph).toBeDefined();
      expect(JSON.parse(readFileSync(claudeSettings, 'utf8')).permissions.allow).toContain('mcp__codegraph__*');
      expect(JSON.parse(readFileSync(antigravityMcp, 'utf8')).mcpServers.codegraph).toBeDefined();
      expect(readLedger(hostConfigPaths(env)).codegraph_retired).toBeUndefined();

      // rh update --no-hooks (hostAdapters: false) skips host-config retirement and writes no markers.
      const noHooks = runGlobalRuntimeSetup({
        cwd: root, env, plugins: ['architecture'], updateMode: true, installCli: false, syncSkill: false, hostAdapters: false, externalSkills: false,
      });
      expect(noHooks.exitCode, noHooks.stdout).toBe(0);
      expect(noHooks.steps.find((step) => step.step === RETIRED_CODEGRAPH_HOST_CONFIG_STEP)).toBeUndefined();
      expect(JSON.parse(readFileSync(antigravityMcp, 'utf8')).mcpServers.codegraph).toBeDefined();
      expect(readLedger(hostConfigPaths(env)).codegraph_retired).toBeUndefined();

      // Same-version rh update removes all 4 unchanged CodeGraph entries and records markers for all 3 hosts.
      const updated = runGlobalRuntimeSetup({
        cwd: root, env, plugins: ['architecture'], updateMode: true, installCli: false, syncSkill: false, hostAdapters: true, externalSkills: false,
      });
      expect(updated.exitCode, updated.stdout).toBe(0);
      const retireStep = updated.steps.find((step) => step.step === RETIRED_CODEGRAPH_HOST_CONFIG_STEP);
      expect(retireStep?.status).toBe('ok');
      for (const path of [codexConfig, claudeJson, claudeSettings, antigravityMcp]) {
        expect(retireStep?.detail).toContain(path);
      }
      expect(readFileSync(codexConfig, 'utf8')).toBe(codexUser);
      expect(readFileSync(claudeJson, 'utf8')).toBe(claudeJsonUser);
      expect(JSON.parse(readFileSync(claudeSettings, 'utf8')).permissions.allow).toEqual(['Bash(ls)']);
      expect(readFileSync(antigravityMcp, 'utf8')).toBe(antigravityUser);
      const ledger = readLedger(hostConfigPaths(env));
      expect(ledger.fragments.filter((fragment) => fragment.owner === 'architecture')).toEqual([]);
      expect(ledger.files[antigravityMcp]).toBeUndefined();
      expect(ledger.codegraph_retired).toEqual({
        codex: { host: 'codex', release: PACKAGE_VERSION, at: expect.any(String) },
        claude: { host: 'claude', release: PACKAGE_VERSION, at: expect.any(String) },
        antigravity: { host: 'antigravity', release: PACKAGE_VERSION, at: expect.any(String) },
      });

      // Second rh update is an idempotent no-op and preserves the existing markers.
      const second = runGlobalRuntimeSetup({
        cwd: root, env, plugins: ['architecture'], updateMode: true, installCli: false, syncSkill: false, hostAdapters: true, externalSkills: false,
      });
      expect(second.exitCode, second.stdout).toBe(0);
      expect(second.steps.find((step) => step.step === RETIRED_CODEGRAPH_HOST_CONFIG_STEP)).toBeUndefined();
      expect(readFileSync(codexConfig, 'utf8')).toBe(codexUser);
      expect(readFileSync(claudeJson, 'utf8')).toBe(claudeJsonUser);
      expect(readFileSync(antigravityMcp, 'utf8')).toBe(antigravityUser);
      expect(readLedger(hostConfigPaths(env)).codegraph_retired).toEqual(ledger.codegraph_retired);

      // Uninstall keeps working with codegraph_retired markers present and preserves them.
      const uninstalled = runUserUninstall({ target: 'both', env });
      expect(uninstalled.status, uninstalled.lines.join('\n')).toBe('complete');
      expect(readLedger(hostConfigPaths(env)).codegraph_retired).toEqual(ledger.codegraph_retired);
    });
  }, 30_000);

  test('full update writes codegraph_retired markers for every selected host even when no host has a CodeGraph record', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'rh-retire-codegraph-empty-')));
    registerArchitecturePlugin();
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    const bunInstall = join(home, '.bun');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      BUN_INSTALL: bunInstall,
      PATH: `${bin}:/usr/bin:/bin`,
      REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun'),
    };
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'bun'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.4.4; fi\nexit 0\n');
      chmodSync(join(bin, 'bun'), 0o755);
      writeFakeHc(bin);
      seedGlobalPackageFixture(env);
      recordPluginSelection(env, []);

      const updated = runGlobalRuntimeSetup({
        cwd: root, env, plugins: [], updateMode: true, installCli: false, syncSkill: false, hostAdapters: true, externalSkills: false,
      });
      expect(updated.exitCode, updated.stdout).toBe(0);
      expect(updated.steps.find((step) => step.step === RETIRED_CODEGRAPH_HOST_CONFIG_STEP)).toBeUndefined();
      expect(readLedger(hostConfigPaths(env)).codegraph_retired).toEqual({
        codex: { host: 'codex', release: PACKAGE_VERSION, at: expect.any(String) },
        claude: { host: 'claude', release: PACKAGE_VERSION, at: expect.any(String) },
        antigravity: { host: 'antigravity', release: PACKAGE_VERSION, at: expect.any(String) },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('post-removal failure rolls back all 4 host files (including Antigravity mcp_config.json) and the ledger', () => {
    withCodegraphHome(({ root, bin, env, codexConfig, claudeJson, claudeSettings, antigravityMcp }) => {
      // Fail deterministic step AFTER RETIRED_CODEGRAPH_HOST_CONFIG_STEP: unlink the launcher symlink before writing a failing hc.
      rmSync(join(bin, 'hc'));
      writeFileSync(join(bin, 'hc'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "hc ${HC_MIN_VERSION}"; exit 0; fi\necho "injected post-retirement failure" >&2\nexit 1\n`);
      chmodSync(join(bin, 'hc'), 0o755);

      const beforeCodex = readFileSync(codexConfig);
      const beforeClaudeJson = readFileSync(claudeJson);
      const beforeClaudeSettings = readFileSync(claudeSettings);
      const beforeAntigravity = readFileSync(antigravityMcp);
      const beforeLedger = readFileSync(hostConfigPaths(env).ledger);

      const failed = runGlobalRuntimeSetup({
        cwd: root, env, plugins: ['architecture'], updateMode: true, installCli: false, syncSkill: false, hostAdapters: true, externalSkills: false,
      });
      expect(failed.exitCode).toBe(1);
      expect(failed.steps.find((step) => step.step === RETIRED_CODEGRAPH_HOST_CONFIG_STEP)?.status).toBe('ok');
      expect(failed.steps.some((step) => step.status === 'failed')).toBe(true);
      expect(readFileSync(codexConfig)).toEqual(beforeCodex);
      expect(readFileSync(claudeJson)).toEqual(beforeClaudeJson);
      expect(readFileSync(claudeSettings)).toEqual(beforeClaudeSettings);
      expect(readFileSync(antigravityMcp)).toEqual(beforeAntigravity);
      expect(readFileSync(hostConfigPaths(env).ledger)).toEqual(beforeLedger);
      expect(readLedger(hostConfigPaths(env)).codegraph_retired).toBeUndefined();
    });
  }, 30_000);

  test('user-edited entries stay untouched with kept_edited reported and corrupt ledger fails closed', () => {
    withCodegraphHome(({ root, env, codexConfig, claudeJson, claudeSettings, antigravityMcp }) => {
      const editedCodex = 'default_mode_request_user_input = true\n[mcp_servers.codegraph]\ncommand = "/user/codegraph"\n';
      const editedAntigravity = '{\n  "mcpServers": {\n    "personal": { "command": "my-tool" },\n    "codegraph": { "command": "/user/codegraph" }\n  }\n}\n';
      writeFileSync(codexConfig, editedCodex);
      writeFileSync(antigravityMcp, editedAntigravity);

      const updated = runGlobalRuntimeSetup({
        cwd: root, env, plugins: ['architecture'], updateMode: true, installCli: false, syncSkill: false, hostAdapters: true, externalSkills: false,
      });
      expect(updated.exitCode, updated.stdout).toBe(0);
      const retireStep = updated.steps.find((step) => step.step === RETIRED_CODEGRAPH_HOST_CONFIG_STEP);
      expect(retireStep?.status).toBe('ok');
      expect(retireStep?.detail).toContain(`kept_edited ${codexConfig}`);
      expect(retireStep?.detail).toContain(`kept_edited ${antigravityMcp}`);
      expect(readFileSync(codexConfig, 'utf8')).toBe(editedCodex);
      expect(readFileSync(antigravityMcp, 'utf8')).toBe(editedAntigravity);
      expect(JSON.parse(readFileSync(claudeJson, 'utf8')).mcpServers.codegraph).toBeUndefined();
      expect(JSON.parse(readFileSync(claudeSettings, 'utf8')).permissions.allow).toEqual(['Bash(ls)']);

      // Corrupt ledger fails closed before any host-file write.
      writeFileSync(hostConfigPaths(env).ledger, '{corrupt-ledger');
      expect(() => runGlobalRuntimeSetup({
        cwd: root, env, plugins: ['architecture'], updateMode: true, installCli: false, syncSkill: false, hostAdapters: true, externalSkills: false,
      })).toThrow();
      expect(readFileSync(codexConfig, 'utf8')).toBe(editedCodex);
      expect(readFileSync(antigravityMcp, 'utf8')).toBe(editedAntigravity);
    });
  }, 30_000);

  test('targeted rh update --target codex|claude|antigravity retires only the selected host and skips --target antigravity --no-hooks', () => {
    const cli = join(import.meta.dir, '../../src/cli/index.ts');
    const runCli = (cwd: string, env: NodeJS.ProcessEnv, args: string[]) =>
      spawnSync(process.execPath, ['--no-env-file', cli, ...args], { cwd, env, encoding: 'utf8' });

    // --target codex touches only ~/.codex/config.toml and records only the codex marker; a later full update adds claude and antigravity.
    withCodegraphHome(({ root, env, codexConfig, claudeJson, claudeSettings, antigravityMcp, codexUser, claudeJsonUser, antigravityUser }) => {
      recordPluginSelection(env, []);
      const beforeClaudeJson = readFileSync(claudeJson);
      const beforeClaudeSettings = readFileSync(claudeSettings);
      const beforeAntigravity = readFileSync(antigravityMcp);
      const res = runCli(root, env, ['update', '--no-cli', '--no-sync-skill', '--target', 'codex', '--json']);
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
      expect(readFileSync(codexConfig, 'utf8')).toBe(codexUser);
      expect(readFileSync(claudeJson)).toEqual(beforeClaudeJson);
      expect(readFileSync(claudeSettings)).toEqual(beforeClaudeSettings);
      expect(readFileSync(antigravityMcp)).toEqual(beforeAntigravity);
      const codexOnlyMarkers = readLedger(hostConfigPaths(env)).codegraph_retired;
      expect(codexOnlyMarkers).toEqual({
        codex: { host: 'codex', release: PACKAGE_VERSION, at: expect.any(String) },
      });

      const full = runCli(root, env, ['update', '--no-cli', '--no-sync-skill', '--json']);
      expect(full.status, `${full.stdout}\n${full.stderr}`).toBe(0);
      expect(readFileSync(claudeJson, 'utf8')).toBe(claudeJsonUser);
      expect(JSON.parse(readFileSync(claudeSettings, 'utf8')).permissions.allow).toEqual(['Bash(ls)']);
      expect(readFileSync(antigravityMcp, 'utf8')).toBe(antigravityUser);
      expect(readLedger(hostConfigPaths(env)).codegraph_retired).toEqual({
        codex: codexOnlyMarkers!.codex,
        claude: { host: 'claude', release: PACKAGE_VERSION, at: expect.any(String) },
        antigravity: { host: 'antigravity', release: PACKAGE_VERSION, at: expect.any(String) },
      });
    });

    // --target claude touches only ~/.claude.json and ~/.claude/settings.json and records only the claude marker.
    withCodegraphHome(({ root, env, codexConfig, claudeJson, claudeSettings, antigravityMcp, claudeJsonUser }) => {
      recordPluginSelection(env, []);
      const beforeCodex = readFileSync(codexConfig);
      const beforeAntigravity = readFileSync(antigravityMcp);
      const res = runCli(root, env, ['update', '--no-cli', '--no-sync-skill', '--target', 'claude', '--json']);
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
      expect(readFileSync(claudeJson, 'utf8')).toBe(claudeJsonUser);
      expect(JSON.parse(readFileSync(claudeSettings, 'utf8')).permissions.allow).toEqual(['Bash(ls)']);
      expect(readFileSync(codexConfig)).toEqual(beforeCodex);
      expect(readFileSync(antigravityMcp)).toEqual(beforeAntigravity);
      expect(readLedger(hostConfigPaths(env)).codegraph_retired).toEqual({
        claude: { host: 'claude', release: PACKAGE_VERSION, at: expect.any(String) },
      });
    });

    // --target antigravity --no-hooks skips retirement and writes no marker; --target antigravity removes only Antigravity mcp_config.json and records only antigravity.
    withCodegraphHome(({ root, env, codexConfig, claudeJson, claudeSettings, antigravityMcp, antigravityUser }) => {
      const beforeCodex = readFileSync(codexConfig);
      const beforeClaudeJson = readFileSync(claudeJson);
      const beforeClaudeSettings = readFileSync(claudeSettings);
      const beforeAntigravity = readFileSync(antigravityMcp);

      const noHooks = runCli(root, env, ['update', '--target', 'antigravity', '--no-hooks', '--json']);
      expect(noHooks.status, `${noHooks.stdout}\n${noHooks.stderr}`).toBe(0);
      expect(readFileSync(antigravityMcp)).toEqual(beforeAntigravity);
      expect(readLedger(hostConfigPaths(env)).codegraph_retired).toBeUndefined();

      const agy = runCli(root, env, ['update', '--target', 'antigravity', '--json']);
      expect(agy.status, `${agy.stdout}\n${agy.stderr}`).toBe(0);
      const parsed = JSON.parse(agy.stdout) as { exitCode: number; lines: string[] };
      expect(parsed.lines.some((line) => line.includes('text_removed') && line.includes(antigravityMcp))).toBe(true);
      expect(readFileSync(antigravityMcp, 'utf8')).toBe(antigravityUser);
      expect(readLedger(hostConfigPaths(env)).files[antigravityMcp]).toBeUndefined();
      expect(readLedger(hostConfigPaths(env)).codegraph_retired).toEqual({
        antigravity: { host: 'antigravity', release: PACKAGE_VERSION, at: expect.any(String) },
      });
      expect(readFileSync(codexConfig)).toEqual(beforeCodex);
      expect(readFileSync(claudeJson)).toEqual(beforeClaudeJson);
      expect(readFileSync(claudeSettings)).toEqual(beforeClaudeSettings);
    });
  }, 60_000);

  test('cloud update previews and retires recorded CodeGraph entries with adapters off', () => {
    withCodegraphHome(({ root, env, codexConfig, claudeJson, claudeSettings, antigravityMcp }) => {
      recordPluginSelection(env, ['architecture'], ['architecture'], 'cloud');
      const cli = join(import.meta.dir, '../../src/cli/index.ts');
      const preview = (extra: string[]) => {
        const result = spawnSync(process.execPath, [cli, 'update', '--dry-run', '--json', ...extra], { cwd: root, env, encoding: 'utf8' });
        expect(result.status, result.stdout + result.stderr).toBe(0);
        return JSON.parse(result.stdout).host_config.items.filter(({ selector }: { selector: string }) => selector.includes('codegraph'));
      };
      const ledgerPath = hostConfigPaths(env).ledger;
      expect(preview([]).map(({ path, selector, action }: { path: string; selector: string; action: string }) => [path, selector, action]))
        .toEqual([
          [codexConfig, 'mcp_servers.codegraph', 'remove'],
          [ledgerPath, 'codegraph_retired.codex', 'record'],
          [claudeJson, 'mcpServers.codegraph', 'remove'],
          [claudeSettings, 'permissions.allow[mcp__codegraph__*]', 'remove'],
          [ledgerPath, 'codegraph_retired.claude', 'record'],
          [antigravityMcp, 'mcpServers.codegraph', 'remove'],
          [ledgerPath, 'codegraph_retired.antigravity', 'record'],
        ]);
      expect(preview(['--no-hooks'])).toEqual([]);

      const updated = runGlobalRuntimeSetup({
        cwd: root, env, plugins: ['architecture'], updateMode: true, installCli: false, syncSkill: false, externalSkills: false,
      });
      expect(updated.exitCode, updated.stdout + updated.stderr).toBe(0);
      expect(updated.steps.find(step => step.step === 'install host adapters')?.status).toBe('skipped');
      expect(readLedger(hostConfigPaths(env)).fragments.filter(fragment => fragment.owner === 'architecture')).toEqual([]);
    });
  }, 60_000);

  test('rh update --dry-run previews ledger-gated CodeGraph retirements per --target (including --target antigravity) without writing', () => {
    const cli = join(import.meta.dir, '../../src/cli/index.ts');
    withCodegraphHome(({ root, env, codexConfig, claudeJson, claudeSettings, antigravityMcp }) => {
      // Edit Codex entry to prove dry-run reports host_config_user_value_kept for edited entries and remove for unchanged entries.
      const editedCodex = 'default_mode_request_user_input = true\n[mcp_servers.codegraph]\ncommand = "/user/codegraph"\n';
      writeFileSync(codexConfig, editedCodex);
      const snapshots = [codexConfig, claudeJson, claudeSettings, antigravityMcp, hostConfigPaths(env).ledger].map((file) => readFileSync(file));

      const dryRun = (args: string[]) => {
        const res = spawnSync(process.execPath, ['--no-env-file', cli, 'update', ...args, '--dry-run', '--json'], { cwd: root, env, encoding: 'utf8' });
        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
        return JSON.parse(res.stdout).host_config.items as Array<{ path: string; selector: string; action: string }>;
      };

      const ledgerPath = hostConfigPaths(env).ledger;
      const bothItems = dryRun(['--no-cli']);
      expect(bothItems).toContainEqual({ path: codexConfig, selector: 'mcp_servers.codegraph', action: 'host_config_user_value_kept' });
      expect(bothItems).toContainEqual({ path: claudeJson, selector: 'mcpServers.codegraph', action: 'remove' });
      expect(bothItems).toContainEqual({ path: claudeSettings, selector: 'permissions.allow[mcp__codegraph__*]', action: 'remove' });
      expect(bothItems).toContainEqual({ path: antigravityMcp, selector: 'mcpServers.codegraph', action: 'remove' });
      expect(bothItems).toContainEqual({ path: ledgerPath, selector: 'codegraph_retired.codex', action: 'record' });
      expect(bothItems).toContainEqual({ path: ledgerPath, selector: 'codegraph_retired.claude', action: 'record' });
      expect(bothItems).toContainEqual({ path: ledgerPath, selector: 'codegraph_retired.antigravity', action: 'record' });

      const codexItems = dryRun(['--no-cli', '--target', 'codex']);
      expect(codexItems).toContainEqual({ path: codexConfig, selector: 'mcp_servers.codegraph', action: 'host_config_user_value_kept' });
      expect(codexItems).toContainEqual({ path: ledgerPath, selector: 'codegraph_retired.codex', action: 'record' });
      expect(codexItems.some((item) => item.selector === 'codegraph_retired.claude' || item.selector === 'codegraph_retired.antigravity')).toBe(false);
      expect(codexItems.some((item) => item.path === claudeJson || item.path === claudeSettings || item.path === antigravityMcp)).toBe(false);

      const claudeItems = dryRun(['--no-cli', '--target', 'claude']);
      expect(claudeItems).toContainEqual({ path: claudeJson, selector: 'mcpServers.codegraph', action: 'remove' });
      expect(claudeItems).toContainEqual({ path: claudeSettings, selector: 'permissions.allow[mcp__codegraph__*]', action: 'remove' });
      expect(claudeItems).toContainEqual({ path: ledgerPath, selector: 'codegraph_retired.claude', action: 'record' });
      expect(claudeItems.some((item) => item.selector === 'codegraph_retired.codex' || item.selector === 'codegraph_retired.antigravity')).toBe(false);
      expect(claudeItems.some((item) => item.path === codexConfig || item.path === antigravityMcp)).toBe(false);

      const agyItems = dryRun(['--target', 'antigravity']);
      expect(agyItems).toContainEqual({ path: antigravityMcp, selector: 'mcpServers.codegraph', action: 'remove' });
      expect(agyItems).toContainEqual({ path: ledgerPath, selector: 'codegraph_retired.antigravity', action: 'record' });
      expect(agyItems.some((item) => item.selector === 'codegraph_retired.codex' || item.selector === 'codegraph_retired.claude')).toBe(false);
      expect(agyItems.some((item) => item.path === codexConfig || item.path === claudeJson || item.path === claudeSettings)).toBe(false);

      const noHooksItems = dryRun(['--no-cli', '--no-hooks']);
      expect(noHooksItems.some((item) => item.selector.includes('codegraph'))).toBe(false);
      const agyNoHooksItems = dryRun(['--target', 'antigravity', '--no-hooks']);
      expect(agyNoHooksItems.some((item) => item.selector.includes('codegraph'))).toBe(false);

      // Dry-run wrote zero bytes to host files or ledger.
      expect([codexConfig, claudeJson, claudeSettings, antigravityMcp, hostConfigPaths(env).ledger].map((file) => readFileSync(file))).toEqual(snapshots);

      // Once codex already holds a marker, dry-run omits codegraph_retired.codex and previews only the remaining hosts.
      const ledgerJson = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      ledgerJson.codegraph_retired = { codex: { host: 'codex', release: PACKAGE_VERSION, at: '2026-12-07T10:20:00.000Z' } };
      writeFileSync(ledgerPath, `${JSON.stringify(ledgerJson, null, 2)}\n`);
      const afterCodexMarked = dryRun(['--no-cli']);
      expect(afterCodexMarked.some((item) => item.selector === 'codegraph_retired.codex')).toBe(false);
      expect(afterCodexMarked).toContainEqual({ path: ledgerPath, selector: 'codegraph_retired.claude', action: 'record' });
      expect(afterCodexMarked).toContainEqual({ path: ledgerPath, selector: 'codegraph_retired.antigravity', action: 'record' });
    });
  }, 60_000);
});

describe('one-shot Waza host-surface retirement in rh update', () => {
  function withWazaHome(run: (ctx: {
    root: string;
    home: string;
    bin: string;
    env: NodeJS.ProcessEnv;
    claudeRule: string;
    codexRule: string;
    stagedRule: string;
    editedRule: string;
    unrecordedRule: string;
    lockPath: string;
    stagedDirs: readonly string[];
    skillLinks: readonly { readonly path: string; readonly target: string }[];
  }) => void): void {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'rh-retire-waza-')));
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    const bunInstall = join(home, '.bun');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      BUN_INSTALL: bunInstall,
      PATH: `${bin}:/usr/bin:/bin`,
      REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun'),
    };
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'bun'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.4.4; fi\nexit 0\n');
      chmodSync(join(bin, 'bun'), 0o755);
      writeFakeHc(bin);
      seedGlobalPackageFixture(env);
      recordPluginSelection(env, []);

      // Keep `~/.claude/rules` absent before gate write so `ledger.directories` records it (verifying rollback parent restoration).
      mkdirSync(join(home, '.claude'), { recursive: true });
      mkdirSync(join(home, '.codex'), { recursive: true });
      mkdirSync(join(home, '.agents'), { recursive: true });
      const claudeRule = join(home, '.claude', 'rules', 'anti-patterns.md');
      const codexRule = join(home, '.codex', 'rules', 'chinese.md');
      const stagedRule = join(home, '.agents', 'rules', 'english.md');
      const editedRule = join(home, '.codex', 'rules', 'durable-context.md');
      const unrecordedRule = join(home, '.claude', 'rules', 'english.md');
      const gate = openHostConfigGate({ env });
      gate.writePaths([
        { path: claudeRule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# anti-patterns\n') } },
        { path: codexRule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# chinese\n') } },
        { path: stagedRule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# english\n') } },
        { path: editedRule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# durable-context\n') } },
      ]);
      writeFileSync(editedRule, '# user edited durable-context\n');
      writeFileSync(unrecordedRule, '# english\n');

      // Seed Waza staged dirs + host symlinks (claude, codex, pi, antigravity) + .skill-lock.json (Waza + Mermaid + user).
      const stagedDirs: string[] = [];
      const skillLinks: { path: string; target: string }[] = [];
      for (const name of RETIRED_WAZA_SKILL_NAMES) {
        const staged = join(stagedSkillRoot(home), name);
        stagedDirs.push(staged);
        const src = join(root, 'waza-src', name);
        mkdirSync(src, { recursive: true });
        writeFileSync(join(src, 'SKILL.md'), `# ${name} content\n`);
        gate.writePaths([{ path: staged, owner: 'core', entry: { type: 'directory', source: src } }]);
        for (const [dir, owner] of [
          [hostSkillRoot(home, 'claude', env), 'core' as const],
          [hostSkillRoot(home, 'codex', env), 'core' as const],
          [hostSkillRoot(home, 'pi', env), 'pi' as const],
          [antigravitySkillRoot(home), 'core' as const],
        ] as const) {
          const dest = join(dir, name);
          skillLinks.push({ path: dest, target: staged });
          gate.writePaths([{ path: dest, owner, entry: { type: 'symlink', target: staged } }]);
        }
      }
      const lockPath = providerSkillLock(home, env).path;
      mkdirSync(dirname(lockPath), { recursive: true });
      writeFileSync(lockPath, `${JSON.stringify({ version: 3, skills: { 'user-custom': { source: 'user/repo' } } }, null, 2)}\n`);
      gate.delegate([
        { path: lockPath, owner: 'core', selectors: [...RETIRED_WAZA_SKILL_NAMES.map((name) => `skills.${name}`), 'skills.mermaid'] },
      ], () => {
        const data = JSON.parse(readFileSync(lockPath, 'utf8'));
        for (const name of RETIRED_WAZA_SKILL_NAMES) data.skills[name] = { source: 'tw93/Waza' };
        data.skills.mermaid = { source: 'BfdCampos/dotfiles' };
        writeFileSync(lockPath, `${JSON.stringify(data, null, 2)}\n`);
      });

      run({ root, home, bin, env, claudeRule, codexRule, stagedRule, editedRule, unrecordedRule, lockPath, stagedDirs, skillLinks });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test('same-version rh update retires Waza rules, releases skills/.skill-lock.json byte-identically, keeps rh install untouched, and passes doctor/state checks', () => {
    withWazaHome(({ root, home, env, claudeRule, codexRule, stagedRule, editedRule, unrecordedRule, lockPath, stagedDirs, skillLinks }) => {
      const lockBefore = readFileSync(lockPath);

      // rh install (updateMode: false) must NOT retire recorded Waza rules or skills.
      const installed = runGlobalRuntimeSetup({
        cwd: root, env, plugins: [], updateMode: false, installCli: false, syncSkill: false, hostAdapters: true, externalSkills: false,
      });
      expect(installed.exitCode, installed.stdout).toBe(0);
      expect(installed.steps.find((step) => step.step === RETIRED_WAZA_HOST_SURFACES_STEP)).toBeUndefined();
      expect([existsSync(claudeRule), existsSync(codexRule), existsSync(stagedRule)]).toEqual([true, true, true]);

      // Same-version rh update retires unchanged rules, preserves edited/unrecorded rules, and releases Waza skills/.skill-lock.json without disk writes.
      const updated = runGlobalRuntimeSetup({
        cwd: root, env, plugins: [], updateMode: true, installCli: false, syncSkill: false, hostAdapters: true, externalSkills: false,
      });
      expect(updated.exitCode, updated.stdout).toBe(0);
      const retireStep = updated.steps.find((step) => step.step === RETIRED_WAZA_HOST_SURFACES_STEP);
      expect(retireStep?.status).toBe('ok');
      expect(retireStep?.detail).toContain(`removed ${claudeRule}`);
      expect(retireStep?.detail).toContain(`removed ${codexRule}`);
      expect(retireStep?.detail).toContain(`removed ${stagedRule}`);
      expect(retireStep?.detail).toContain(`kept_edited ${editedRule}`);
      expect([existsSync(claudeRule), existsSync(codexRule), existsSync(stagedRule)]).toEqual([false, false, false]);
      expect(readFileSync(editedRule, 'utf8')).toBe('# user edited durable-context\n');
      expect(readFileSync(unrecordedRule, 'utf8')).toBe('# english\n');

      // All Waza skill directories, symlinks, and .skill-lock.json bytes are byte-identical on disk while ledger claims are released.
      expect(readFileSync(lockPath)).toEqual(lockBefore);
      const ledger = readLedger(hostConfigPaths(env));
      for (const staged of stagedDirs) {
        expect(existsSync(join(staged, 'SKILL.md'))).toBe(true);
        expect(ledger.paths[pathRecordKey(env, staged)]).toBeUndefined();
      }
      for (const { path, target } of skillLinks) {
        expect(readlinkSync(path)).toBe(target);
        expect(ledger.paths[pathRecordKey(env, path)]).toBeUndefined();
      }
      expect(ledger.fragments.filter((fragment) => fragment.file === realpathSync(lockPath)).map((fragment) => fragment.selector)).toEqual(['skills.mermaid']);

      // rh install --state & rh doctor skill-projection report clean ownership with zero unsupported or drifted Waza records.
      const status = installStateStatus(readInstallState(env)!, env);
      expect(status.ownership_unsupported).toEqual([]);
      expect(status.drift.surface_drift).toEqual([]);
      const doctorProjection = checkSkillProjection('both', env);
      expect(doctorProjection.detail).toContain('"surface_drift":[]');
      expect(doctorProjection.detail).not.toContain(join(home, '.codex', 'skills', 'think'));

      // Second rh update is an idempotent no-op.
      const second = runGlobalRuntimeSetup({
        cwd: root, env, plugins: [], updateMode: true, installCli: false, syncSkill: false, hostAdapters: true, externalSkills: false,
      });
      expect(second.exitCode, second.stdout).toBe(0);
      expect(second.steps.find((step) => step.step === RETIRED_WAZA_HOST_SURFACES_STEP)).toBeUndefined();
      expect(readFileSync(lockPath)).toEqual(lockBefore);
    });
  }, 30_000);

  test('post-retirement failure rolls back deleted Waza rules (recreating rh-created rules/ dir) and restores Waza skill/.skill-lock.json ledger claims', () => {
    withWazaHome(({ root, home, bin, env, claudeRule, codexRule, stagedRule, lockPath, unrecordedRule }) => {
      // Remove the unrecorded file in ~/.claude/rules so retiring claudeRule empties and rmdirs the rh-created ~/.claude/rules dir.
      rmSync(unrecordedRule);
      // Fail deterministically AFTER RETIRED_WAZA_HOST_SURFACES_STEP inside Herdr skill setup.
      rmSync(join(bin, 'hc'));
      writeFileSync(join(bin, 'hc'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "hc ${HC_MIN_VERSION}"; exit 0; fi\necho "injected post-waza-retirement failure" >&2\nexit 1\n`);
      chmodSync(join(bin, 'hc'), 0o755);

      const lockBefore = readFileSync(lockPath);
      const claudeRuleBefore = readFileSync(claudeRule);
      const codexRuleBefore = readFileSync(codexRule);
      const stagedRuleBefore = readFileSync(stagedRule);
      const beforeLedger = readLedger(hostConfigPaths(env));

      const failed = runGlobalRuntimeSetup({
        cwd: root, env, plugins: [], updateMode: true, installCli: false, syncSkill: false, hostAdapters: true, externalSkills: false,
      });
      expect(failed.exitCode).toBe(1);
      expect(failed.steps.find((step) => step.step === RETIRED_WAZA_HOST_SURFACES_STEP)?.status).toBe('ok');
      expect(failed.steps.some((step) => step.status === 'failed')).toBe(true);
      expect(readFileSync(claudeRule)).toEqual(claudeRuleBefore);
      expect(readFileSync(codexRule)).toEqual(codexRuleBefore);
      expect(readFileSync(stagedRule)).toEqual(stagedRuleBefore);
      expect(readFileSync(lockPath)).toEqual(lockBefore);
      const afterLedger = readLedger(hostConfigPaths(env));
      expect(afterLedger.directories).toContain(pathRecordKey(env, join(home, '.claude', 'rules')));
      expect(afterLedger.paths[pathRecordKey(env, claudeRule)]).toBeDefined();
      expect(afterLedger.paths[pathRecordKey(env, join(hostSkillRoot(home, 'claude', env), 'think'))]).toBeDefined();
      expect(afterLedger.fragments.filter((fragment) => fragment.file === realpathSync(lockPath)).map((fragment) => fragment.selector).sort())
        .toEqual(beforeLedger.fragments.filter((fragment) => fragment.file === realpathSync(lockPath)).map((fragment) => fragment.selector).sort());
    });
  }, 30_000);

  test('rh update --dry-run previews Waza rule removals, kept_edited rules, and skill/.skill-lock.json releases per --target without writing', () => {
    const cli = join(import.meta.dir, '../../src/cli/index.ts');
    withWazaHome(({ root, home, env, claudeRule, codexRule, stagedRule, editedRule, lockPath }) => {
      const ledgerPath = hostConfigPaths(env).ledger;
      const snapshots = [claudeRule, codexRule, stagedRule, editedRule, lockPath, ledgerPath].map((file) => readFileSync(file));

      const dryRun = (args: string[]) => {
        const res = spawnSync(process.execPath, ['--no-env-file', cli, 'update', ...args, '--dry-run', '--json'], { cwd: root, env, encoding: 'utf8' });
        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
        return JSON.parse(res.stdout).host_config.items as Array<{ path: string; selector: string; action: string }>;
      };

      const bothItems = dryRun(['--no-cli']);
      expect(bothItems).toContainEqual({ path: pathRecordKey(env, claudeRule), selector: 'waza-rule', action: 'remove' });
      expect(bothItems).toContainEqual({ path: pathRecordKey(env, codexRule), selector: 'waza-rule', action: 'remove' });
      expect(bothItems).toContainEqual({ path: pathRecordKey(env, stagedRule), selector: 'waza-rule', action: 'remove' });
      expect(bothItems).toContainEqual({ path: pathRecordKey(env, editedRule), selector: 'waza-rule', action: 'host_config_user_value_kept' });
      expect(bothItems).toContainEqual({ path: pathRecordKey(env, join(stagedSkillRoot(home), 'think')), selector: 'waza-skill', action: 'record' });
      expect(bothItems).toContainEqual({ path: realpathSync(lockPath), selector: 'skills.think', action: 'record' });

      const codexItems = dryRun(['--no-cli', '--target', 'codex']);
      expect(codexItems).toContainEqual({ path: pathRecordKey(env, codexRule), selector: 'waza-rule', action: 'remove' });
      expect(codexItems).toContainEqual({ path: pathRecordKey(env, editedRule), selector: 'waza-rule', action: 'host_config_user_value_kept' });
      expect(codexItems.some((item) => item.path === pathRecordKey(env, claudeRule) || item.path === pathRecordKey(env, stagedRule))).toBe(false);
      expect(codexItems.some((item) => item.path === realpathSync(lockPath))).toBe(false);

      const claudeItems = dryRun(['--no-cli', '--target', 'claude']);
      expect(claudeItems).toContainEqual({ path: pathRecordKey(env, claudeRule), selector: 'waza-rule', action: 'remove' });
      expect(claudeItems.some((item) => item.path === pathRecordKey(env, codexRule) || item.path === pathRecordKey(env, stagedRule))).toBe(false);

      // Even with --no-hooks, Waza retirement preview stays active.
      const noHooksItems = dryRun(['--no-cli', '--no-hooks']);
      expect(noHooksItems).toContainEqual({ path: pathRecordKey(env, claudeRule), selector: 'waza-rule', action: 'remove' });

      // Dry-run wrote zero bytes to host files or ledger.
      expect([claudeRule, codexRule, stagedRule, editedRule, lockPath, ledgerPath].map((file) => readFileSync(file))).toEqual(snapshots);
      expect(lstatSync(join(hostSkillRoot(home, 'codex', env), 'think')).isSymbolicLink()).toBe(true);
    });
  }, 60_000);
});
