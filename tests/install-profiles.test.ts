import { stageInstalledSkillCopy } from '../src/cli/installer/skill-sync';
import { syncCrossReviewSkills } from '../src/cli/commands/init';
import { architectureSelectionReport, assertPluginCommandSelected, readRecordedSelection } from '../src/cli/installer/architecture-selection';
import { configureRequiredHerdrSkill } from '../src/cli/commands/herdr-skill';
import { ownedSkillIsIntact } from '../src/effects/host-config/herdr-skill-marker';
import { loadSkillSurfaceCatalog } from '../src/core/skill-surface/bundled-catalog';
import { describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { spawnSync, type SpawnSyncReturns } from 'child_process';
import { createHash } from 'crypto';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import {
  applyInstallSelection,
  assertArchitecturePolicySelection,
  beginInstallHostTransaction,
  canonicalEvidenceMatchesAll,
  commitInstallHostTransaction,
  effectiveSkillRoots,
  executableCandidatePaths,
  formatRetiredWazaHostSurfaceEntry,
  ownerForInstallPath,
  installProfileHostMutationPaths,
  installProfileTransactionPaths,
  installStateStatus,
  planInstallSelection,
  prepareInParentTransaction,
  planSkillSync,
  retirePluginSkills,
  prepareInstallSelectionSwitch,
  previewWazaHostConfigRetirement,
  readInstallState,
  recoverRetiredWazaRules,
  resolveRecordedSelection,
  RETIRED_WAZA_RULE_FILES,
  RETIRED_WAZA_SKILL_NAMES,
  retireWazaHostSurfaces,
  rollbackInstallHostTransaction,
  rollbackInstallSelection,
  rollbackRuntimeHostConfig,
  versions,
  withHostConfigTransaction,
  type InstallState,
} from '../src/cli/installer/install-profile';
import {
  enabledPlugins,
  installProfileStatePath,
  InstallStateError,
  parseInstallProfile,
  parseRecordedInstallState,
  type InstallProfile,
} from '../src/effects/host-config/install-state';
import { isCommandPlugin, ownerEnabled, PLUGIN_IDS, PLUGIN_TIERS, type PluginId, type PluginSelection, type SurfaceOwner } from '../src/core/skill-surface/plugin-manifest';
import { installSelection, runTransactionalRuntimeRefresh } from '../src/cli/runtime-transaction';
import { buildProgram } from '../src/cli/index';
import { assertCommandRunsInEnvironment, RemoteOnlyCommandError } from '../src/cli/installer/command-environment';
import { CANDIDATE_RECONCILE_STEP, type GlobalRuntimeOptions, type GlobalRuntimeResult } from '../src/cli/commands/global-runtime';
import { CandidateRequestProtocolRetiredError, parseCandidateRequest } from '../src/cli/commands/candidate-reconciliation';
import { installPiPackage, ownedPiPackages } from '../src/cli/installer/pi-package';
import { adapterCodegraphGateHosts, assertCodegraphRetirementGate, inspectHostCodegraphRetirement, recordFreshHostCodegraphMarkers, runtimeCodegraphGateHosts } from '../src/cli/installer/codegraph-retirement';
import { withHostConfigFileTransaction } from '../src/effects/host-config/transaction-files';
import { bunGlobalPackageRoot } from '../src/cli/installer/skill-projection';
import { antigravitySkillRoot, hostSkillRoot, providerSkillLock, stagedSkillRoot } from '../src/effects/host-skill-roots';
import { MANAGED_AGENTS } from '../src/effects/terminal/task-role-profiles';
import { assertDirectUpgrade } from '../src/cli/installer/host-state';
import { FLOOR_COMMANDS, installStateFixturePath, PRE_FLOOR_HOSTS, recordInstallOwnership, recordPiEntry, recordPluginSelection, seedGlobalPackageFixture, seedPathRecords } from './helpers/install-ownership';
import { hashManagedTree } from '../src/effects/managed-tree';
import { HostConfigError, type PathRecord } from '../src/core/host-config/types';
import { buildManagedHooks } from '../src/cli/installer/managed-entries';
import { runUserUninstall } from '../src/cli/installer/uninstall';
import { writeOlderSkill, writeTree } from './helpers/upgrade-fixtures';
import { writeFakeHc } from './helpers/fake-hc';
import { writeBunWrapper, writeShellExecutableFixture } from './helpers/repo-fixture';
import { HC_MIN_VERSION } from '../src/core/terminal/herdr-pin';
import { AntigravityHooksPathError, antigravityMcpConfigPath, openHostConfigGate, rollbackHostConfigTransaction } from '../src/effects/host-config/gate';
import { observeEntryIdentity, observePathEntry } from '../src/effects/host-config/whole-path';
import { hostConfigPaths, readLedger, writeLedger } from '../src/effects/host-config/store';
import { ownedPath, pathRecordHost, pathRecordIsCurrent, pathRecordKey, readPathRecords, readPathRecordSet, writePathRecords } from '../src/effects/host-config/path-records';
import { tomlFragment } from '../src/core/host-config/toml-fragment';
import { jsonFragment } from '../src/core/host-config/json-fragment';

const ROOT = join(import.meta.dir, '..');
const CLI = join(ROOT, 'src/cli/index.ts');

/** What `all` resolves to on a host without `pi` on PATH. */
const ALL_PLUGINS = ['architecture', 'cross-review', 'operator', 'peer-runtime', 'platform', 'product'] as const satisfies readonly PluginId[];
const ALL_WITH_PI = ['architecture', 'cross-review', 'operator', 'peer-runtime', 'pi', 'platform', 'product'] as const satisfies readonly PluginId[];
/** The plugins with owner probe rows; command plugins have none. */
const PROBE_PLUGINS = ALL_PLUGINS.filter(id => !isCommandPlugin(id));
/** The plugins that own host files, including peer-runtime's Claude portal skill. */
const HOST_FILE_PLUGINS = ALL_PLUGINS.filter(id => id !== 'operator');
const CORE_FACADES = ['repo-harness-autopilot', 'repo-harness-check', 'repo-harness-issue-flow', 'repo-harness-test'];
const WAZA_SKILLS = ['think', 'hunt', 'check', 'health', 'mermaid'];
/** The host roots and skills each plugin owns (the herdr portal ships for Claude only). */
const PLUGIN_SKILLS: Readonly<Partial<Record<PluginId, readonly (readonly ['codex' | 'claude', string])[]>>> = {
  architecture: [['codex', 'repo-harness-architecture'], ['codex', 'repo-harness-archimap']],
  'cross-review': [['codex', 'repo-harness-cross-review']],
  'peer-runtime': [['claude', 'repo-harness-herdr-portal'], ['claude', 'repo-harness-orchestrator'], ['claude', 'repo-harness-seat-handoff']],
  platform: [['codex', 'windows-python-first']],
  product: [['codex', 'repo-harness-product'], ['codex', 'repo-harness-feature-tree']],
};
const PROVIDER_SKILLS = ['repo-harness-cross-review', 'repo-harness-herdr-portal'];
const FACADE_SOURCES = new Map(loadSkillSurfaceCatalog().packages.flatMap(pkg => (pkg.kind === 'facade' && pkg.source ? [[pkg.name, pkg.source] as const] : [])));

/**
 * A scratch HOME, provider lock, runtime home and Bun root. PATH holds Bun and
 * the system tools only, so neither a real `pi` nor a global repo-harness
 * leaks into a probe.
 */
function withHome(run: (env: NodeJS.ProcessEnv) => void): void {
  const home = mkdtempSync(join(tmpdir(), 'repo-harness-profile-'));
  const tools = join(home, 'tool-bin');
  mkdirSync(tools);
  writeBunWrapper(home, join(tools, 'bun'));
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun'), XDG_STATE_HOME: join(home, '.local', 'state'),
    REPO_HARNESS_HOME: join(home, '.repo-harness'), PATH: `${tools}:/usr/bin:/bin`,
  };
  seedGlobalPackageFixture(env, { mutable: true });
  for (const key of ['CODEX_SKILLS_ROOT', 'CLAUDE_SKILLS_ROOT', 'PI_CODING_AGENT_DIR', 'REPO_HARNESS_INSTALL_PLUGINS', 'REPO_HARNESS_HOST_PROFILE', 'REPO_HARNESS_INCLUDE_PI']) delete env[key];
  try { run(env); } finally { rmSync(home, { recursive: true, force: true }); }
}

/** A fake `pi` on a PATH of explicit directories. It keeps its user packages in `~/.pi/agent/settings.json`, written as Pi writes it. */
function withPi(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const bin = join(env.HOME!, 'pi-bin');
  if (!existsSync(join(bin, 'pi'))) {
    writePath(join(bin, 'pi'), [
      `#!${process.execPath}`,
      "const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('fs'); const { join, relative, resolve } = require('path');",
      "const dir = join(process.env.HOME, '.pi', 'agent'); const file = join(dir, 'settings.json');",
      "const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}; const packages = settings.packages ?? [];",
      "const save = (next) => { mkdirSync(dir, { recursive: true }); writeFileSync(file, JSON.stringify({ ...settings, packages: next }, null, 2) + '\\n'); };",
      "const [command, source] = process.argv.slice(2);",
      "if (command === 'list') { if (packages.length) { console.log('User packages:'); for (const entry of packages) console.log('  ' + entry); } else console.log('No packages installed.'); }",
      "else if (command === 'install') save([...packages, source.startsWith('npm:') ? source : relative(dir, resolve(source))]);",
      "else if (command === 'remove') save(packages.filter((entry) => resolve(dir, entry) !== resolve(source)));",
      "else if (command === '--version') console.log('1.4.0');",
      '',
    ].join('\n'));
    chmodSync(join(bin, 'pi'), 0o755);
    writePath(join(bunGlobalPackageRoot(env)!, 'package.json'), JSON.stringify({ name: 'repo-harness', version: '0.0.0', pi: { extensions: ['./extension.ts'] } }));
  }
  return { ...env, PATH: `${bin}:${env.PATH}` };
}

/** The Skills CLI as the runtime runs it: a delegated writer of the staged skill and, when named, of its lock entry. */
function stageSkill(env: NodeJS.ProcessEnv, path: string, owner: string, text: string, transaction?: string, lock?: { readonly path: string; readonly content: string }): void {
  const name = path.split('/').at(-1)!;
  openHostConfigGate({ env }).delegate([{ path, owner }, ...(lock ? [{ path: lock.path, owner, selectors: [`skills.${name}`] }] : [])], () => {
    writePath(join(path, 'SKILL.md'), text);
    if (lock) writePath(lock.path, lock.content);
  }, { transaction });
}

function skillLock(env: NodeJS.ProcessEnv): string {
  return providerSkillLock(env.HOME!, env).path;
}

function writePath(path: string, content = ''): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

// Mirrors effects/managed-tree.ts hashManagedTree for a
// single-file directory, so tests can
// construct a facade whose owner marker is provably unmodified without
// running an actual install/sync.
function writeMarkedFacade(dest: string, skillMdContent: string): void {
  writePath(join(dest, 'SKILL.md'), skillMdContent);
  const hash = createHash('sha256');
  hash.update('F\0SKILL.md\0');
  hash.update(Buffer.from(skillMdContent));
  hash.update('\0');
  writeFileSync(join(dest, '.repo-harness-owner.json'), JSON.stringify({
    owner: 'repo-harness',
    surface: 'command-facade',
    content_hash: `sha256:${hash.digest('hex')}`,
  }));
}

// The skill sync writer resolves its catalog adapter from the source root.
function seedSyncRuntime(source: string): void {
  mkdirSync(join(source, 'scripts'), { recursive: true });
  cpSync(join(ROOT, 'scripts', 'skill-surface-select.ts'), join(source, 'scripts', 'skill-surface-select.ts'));
  cpSync(join(ROOT, 'src'), join(source, 'src'), { recursive: true });
  mkdirSync(join(source, 'assets', 'skill-commands'), { recursive: true });
  cpSync(join(ROOT, 'assets', 'skill-commands', 'manifest.json'), join(source, 'assets', 'skill-commands', 'manifest.json'));
}

function runSkillSync(env: NodeJS.ProcessEnv, extra: Record<string, string>): SpawnSyncReturns<string> {
  return spawnSync('bash', [join(ROOT, 'scripts', 'sync-codex-installed-copies.sh')], {
    cwd: ROOT, encoding: 'utf-8', env: { ...env, ...extra },
  });
}

// The shell reports each skill root it syncs. This is the drift check for effectiveSkillRoots.
function syncedSkillRoots(stdout: string): string[] {
  return [...stdout.matchAll(/^\[sync-installed\] command facades \(\w+\): \d+ into (.+)$/gm)].map((match) => match[1]!);
}

function treeSnapshot(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const visit = (path: string, relative: string): void => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) entries[relative] = `link:${readlinkSync(path)}`;
    else if (stat.isDirectory()) {
      entries[relative] = 'dir';
      for (const name of readdirSync(path).sort()) visit(join(path, name), relative ? `${relative}/${name}` : name);
    } else entries[relative] = `file:${readFileSync(path, 'utf-8')}`;
  };
  if (existsSync(root)) visit(root, '');
  return entries;
}

/** Write the probe evidence of core and of each given plugin. */
function writeManagedHostSurfaces(
  env: NodeJS.ProcessEnv,
  plugins: readonly PluginId[] = [],
  profile: InstallProfile = 'local',
): { canonical: string; source: string } {
  const home = env.HOME!;
  const source = join(home, 'package-source');
  const canonical = join(home, '.codex', 'skills', 'repo-harness');
  mkdirSync(source, { recursive: true });
  mkdirSync(join(home, '.codex', 'skills'), { recursive: true });
  writePath(join(source, 'SKILL.md'), '# managed\n');
  for (const relative of [
    'src/cli/hook/mutation-guard.ts',
    'scripts/contract-worktree.sh',
    'references/handoff.md',
    'scripts/verify-sprint.sh',
    'scripts/ship-worktrees.sh',
  ]) writePath(join(source, relative), '# managed\n');
  writePath(join(source, 'src/core/workflow/profile.ts'), '// managed\n');
  // Owner-marked copies of facades that the canonical source ships, as an install leaves them.
  const markedFacade = (dest: string) => {
    writePath(join(source, FACADE_SOURCES.get(basename(dest))!, 'SKILL.md'), '# managed\n');
    writeMarkedFacade(dest, '# managed\n');
    // A host root that holds a facade also holds its canonical router copy, which proves the facade canonical.
    const router = join(dirname(dest), 'repo-harness');
    if (dirname(dest) !== dirname(canonical) && !existsSync(router)) symlinkSync(source, router);
  };
  for (const facade of CORE_FACADES) markedFacade(join(home, '.codex', 'skills', facade));
  if (profile === 'cloud') {
    for (const facade of [...CORE_FACADES, 'repo-harness-cloud-bridge']) markedFacade(join(home, '.claude', 'skills', facade));
  }
  for (const skill of WAZA_SKILLS) writePath(join(home, '.codex', 'skills', skill, 'SKILL.md'), '# external\n');
  for (const agent of MANAGED_AGENTS) writePath(join(home, '.codex', 'agents', `${agent}.toml`), '# managed\n');
  for (const id of plugins) {
    // Provider skills sync without an owner marker; facades carry one.
    for (const [host, skill] of PLUGIN_SKILLS[id] ?? []) {
      if (PROVIDER_SKILLS.includes(skill)) writePath(join(home, `.${host}`, 'skills', skill, 'SKILL.md'), '# managed\n');
      else markedFacade(join(home, `.${host}`, 'skills', skill));
    }
  }
  if (plugins.includes('architecture')) {
    writePath(join(home, '.bun', 'bin', 'codegraph'), '#!/bin/sh\n');
    symlinkSync(join(source, 'SKILL.md'), join(home, '.bun', 'bin', 'archctx'));
  }
  writePath(join(home, '.bun', 'bin', 'rh'), '#!/bin/sh\n');
  symlinkSync(source, canonical);
  writeFileSync(join(home, '.codex', 'hooks.json'), JSON.stringify({
    theme: 'user-owned',
    hooks: buildManagedHooks('codex', env),
  }));
  // Each fixture names the paths that its synthetic gate-backed writers created.
  const paths = [canonical, ...CORE_FACADES.map(name => join(home, '.codex/skills', name)),
    ...WAZA_SKILLS.map(name => join(home, '.codex/skills', name)),
    ...MANAGED_AGENTS.map(agent => join(home, '.codex/agents', agent + '.toml')),
    ...plugins.flatMap(id => (PLUGIN_SKILLS[id] ?? []).map(([host, skill]) => join(home, '.' + host, 'skills', skill)))];
  const routers = paths.filter(path => dirname(path).endsWith('/skills')).map(path => join(dirname(path), 'repo-harness'));
  recordFixturePaths([...new Set([...paths, ...routers])], env);
  return { canonical, source };
}

function recordFixturePaths(paths: readonly string[], env: NodeJS.ProcessEnv): void {
  const records = { ...readPathRecords(env) };
  for (const path of paths) {
    const committed = observePathEntry(path);
    if (!committed) continue;
    records[pathRecordKey(env, path)] = { owner: ownerForInstallPath(path, env) ?? 'core', host: pathRecordHost(env, path)!,
      kind: 'created', baseline: { state: 'known', existed: false }, committed };
  }
  seedPathRecords(env, records);
}

function discardRemovedFixtureRecords(env: NodeJS.ProcessEnv): void {
  seedPathRecords(env, Object.fromEntries(Object.entries(readPathRecords(env)).filter(([key]) => lstatSync(key, { throwIfNoEntry: false }))));
}

function seededState(plugins: readonly PluginId[], selection: PluginSelection): object {
  return { protocol: 5, ...versions(plugins), selection, transaction_id: 'seeded', applied_at: '2026-11-01T00:00:00.000Z', previous: null };
}

/** The ledger's path records as a list, keyed as the product keys them (parent links followed). */
function records(env: NodeJS.ProcessEnv) {
  return Object.entries(readPathRecords(env)).map(([path, record]) => ({ path, ...record }));
}

function installStateCode(run: () => unknown): string | undefined {
  try { run(); } catch (error) { if (error instanceof InstallStateError) return error.code; throw error; }
  return undefined;
}

describe('install selection', () => {
  test('one managed tree hash matches the actual copy projection with embedded Git metadata', () => withHome((env) => {
    const source = join(env.HOME!, 'release-skill');
    const copied = join(env.HOME!, 'copied-skill');
    writeOlderSkill(source);
    expect(spawnSync('git', ['init', '-q', source], { env }).status).toBe(0);
    const contract = JSON.parse(readFileSync(join(ROOT, 'assets/workflow-contract.v1.json'), 'utf8'));
    cpSync(stageInstalledSkillCopy(source, 'canonical-skill', env.HOME!, contract), copied, { recursive: true });
    expect(existsSync(join(source, '.git'))).toBe(true);
    expect(existsSync(join(copied, '.git'))).toBe(false);
    const marker = JSON.parse(readFileSync(join(copied, '.repo-harness-owner.json'), 'utf8'));
    const excludes: string[] = JSON.parse(readFileSync(join(ROOT, 'assets/workflow-contract.v1.json'), 'utf8')).installedCopyExcludes;
    expect(hashManagedTree(source, { excludes })).toBe(marker.content_hash);
    expect(hashManagedTree(copied)).toBe(marker.content_hash);
    expect(hashManagedTree(source)).not.toBe(marker.content_hash);
  }));

  test.each(['existing directory', 'dangling symlink'])('private staged copy cannot replace an unowned %s', kind => withHome(env => {
    const source = join(env.HOME!, 'source');
    const dest = join(env.HOME!, '.codex/skills/repo-harness');
    const target = join(env.HOME!, 'missing-target');
    writePath(join(source, 'SKILL.md'), 'source bytes\n');
    mkdirSync(dirname(dest), { recursive: true });
    if (kind === 'dangling symlink') symlinkSync(target, dest);
    else writePath(join(dest, 'SKILL.md'), 'user bytes\n');
    const contract = JSON.parse(readFileSync(join(ROOT, 'assets/workflow-contract.v1.json'), 'utf8'));
    expect(() => withHostConfigTransaction(env, undefined, transaction => {
      const staged = stageInstalledSkillCopy(source, 'canonical-skill', transaction, contract);
      openHostConfigGate({ env }).writePaths([{ path: dest, owner: 'core', entry: { type: 'directory', source: staged } }], { transaction });
    })).toThrow(`rh has no record of it, so rh does not replace it: ${dest}`);
    if (kind === 'dangling symlink') {
      expect(readlinkSync(dest)).toBe(target);
      expect(existsSync(target)).toBe(false);
    } else {
      expect(readFileSync(join(dest, 'SKILL.md'), 'utf8')).toBe('user bytes\n');
      expect(existsSync(join(dest, '.repo-harness-owner.json'))).toBe(false);
    }
  }));

  test('refresh retains a markerless owned directory record under its owner and writes the records in key order', () => withHome((env) => {
    const path = join(env.HOME!, '.codex/skills/repo-harness-cross-review');
    const fleet = join(env.HOME!, '.codex/agents/explorer.toml');
    writeTree(path, { 'SKILL.md': '# Older release\n' });
    writePath(fleet, '# managed\n');
    const previousHash = hashManagedTree(path);
    recordInstallOwnership([path, fleet], env);
    const written = [installProfileStatePath(env), hostConfigPaths(env).ledger];
    const before = written.map(file => readFileSync(file));
    // A refresh that changes nothing rewrites no bytes.
    openHostConfigGate({ env }).writePaths([{ path, owner: 'cross-review', entry: { type: 'directory', source: path } },
      { path: fleet, owner: 'core', entry: { type: 'file', bytes: readFileSync(fleet) } }]);
    expect(written.map(file => readFileSync(file))).toEqual(before);

    openHostConfigGate({ env }).writePaths([{ path, owner: 'cross-review', entry: { type: 'directory', source: join(ROOT, 'assets/skills/repo-harness-cross-review') } }]);
    expect(existsSync(join(path, '.repo-harness-owner.json'))).toBe(false);
    const receipt = ownedPath(env, path)!;
    expect(receipt.owner).toBe('cross-review');
    expect(receipt.committed).toEqual({ type: 'directory', sha256: hashManagedTree(path) });
    expect(hashManagedTree(path)).not.toBe(previousHash);
    expect(receipt.kind).toBe('created');
    expect(Object.keys(readPathRecords(env))).toEqual([fleet, path].map(entry => pathRecordKey(env, entry)));
  }));

  test('install state protocol 5 names the plugins, and every hook route is core', () => withHome((env) => {
    expect(PLUGIN_IDS).toEqual(['architecture', 'cross-review', 'operator', 'peer-runtime', 'pi', 'platform', 'product']);
    expect(Object.values(buildManagedHooks('codex', env)).flat()).toHaveLength(4);
    expect(Object.values(buildManagedHooks('claude', env)).flat()).toHaveLength(5);
    expect(planInstallSelection('all', { run: ALL_PLUGINS, record: ALL_PLUGINS }, null, env).protocol).toBe(5);
  }));

  test('install state filters retired plugin ids from current and previous snapshots while rejecting unknown ids', () => withHome((env) => {
    const version = versions([]).core.version;
    const rawSnapshot = (plugins: readonly string[], selection: readonly string[]) => ({
      protocol: 5,
      core: { version },
      plugins: plugins.map(id => ({ id, version })),
      selection,
      profile: 'local',
      transaction_id: 'retired-plugin-upgrade',
      applied_at: '2026-12-01T00:00:00.000Z',
    });
    const parsed = parseRecordedInstallState({
      ...rawSnapshot(['architecture', 'colab', 'mcp', 'product', 'strategy-memory'], ['architecture', 'colab', 'mcp', 'product', 'strategy-memory']),
      previous: rawSnapshot(['colab', 'mcp', 'strategy-memory'], ['colab', 'mcp', 'strategy-memory']),
    }, '/tmp/install-state.json');
    expect(enabledPlugins(parsed)).toEqual(['architecture', 'product']);
    expect(parsed.selection).toEqual(['architecture', 'product']);
    expect(parsed.previous?.plugins).toEqual([]);
    expect(parsed.previous?.selection).toEqual([]);
    expect(() => parseRecordedInstallState({
      ...rawSnapshot(['architecture', 'unknown-plugin'], ['architecture', 'unknown-plugin']),
      previous: null,
    }, '/tmp/install-state.json')).toThrow('unknown plugin');
    expect(() => parseRecordedInstallState({
      ...rawSnapshot(['architecture'], ['architecture', 'unknown-plugin']),
      previous: null,
    }, '/tmp/install-state.json')).toThrow('no valid selection');
  }));

  test.each(Object.keys(PRE_FLOOR_HOSTS))('%s: rh update changes nothing and names both upgrade commands (#4505)', (name) => withHome((env) => {
    PRE_FLOOR_HOSTS[name]!(env);
    writePath(join(env.HOME!, '.codex', 'agents', 'explorer.toml'), '# mine\n');
    const files = () => ['.repo-harness', '.codex', '.claude'].filter((root) => existsSync(join(env.HOME!, root))).flatMap((root) =>
      readdirSync(join(env.HOME!, root), { recursive: true }).map((file) => join(env.HOME!, root, String(file))))
      .sort().map((file) => [file, lstatSync(file).isFile() ? readFileSync(file, 'utf8') : null]);
    const before = files();
    const update = spawnSync(process.execPath, [CLI, 'update', '--no-cli', '--json'], { cwd: ROOT, encoding: 'utf-8', env });
    expect(update.status).not.toBe(0);
    for (const command of FLOOR_COMMANDS) expect(update.stdout + update.stderr).toContain(command);
    expect(files()).toEqual(before);
  }), 60_000);

  test('the refusal of a protocol 1 or 2 install state puts the 0.25.x steps before the bridge that refuses it (#4505)', () => {
    const refusal = (protocol: number): string => {
      let message = '';
      withHome((env) => {
        PRE_FLOOR_HOSTS[`a protocol ${protocol} install state`]!(env);
        try { assertDirectUpgrade(env); } catch (error) { message = String(error); }
      });
      return message;
    };
    const protocol2 = `First run: bun add -g repo-harness@0.25.4 --no-cache && repo-harness update --version 0.25.4. Then run: ${FLOOR_COMMANDS.join('. Then run: ')}`;
    expect(refusal(2)).toEndWith(protocol2);
    expect(refusal(1)).toEndWith(`First run: bun add -g repo-harness@0.25.3 --no-cache, and its protocol 1 migration (repo-harness install --help in 0.25.3 names it). ${protocol2.replace('First', 'Then')}`);
    for (const protocol of [3, 4]) expect(refusal(protocol)).toEndWith(`First run: ${FLOOR_COMMANDS.join('. Then run: ')}`);
  });

  test('a host whose interrupted change was restored through the bridge upgrades directly (#4505)', () => withHome((env) => {
    PRE_FLOOR_HOSTS['an interrupted configuration receipt']!(env);
    expect(() => assertDirectUpgrade(env)).toThrow('restore each fragment from its value, then remove its entry from the block');
    // 0.40.2 keeps the block when the user removed its last entry.
    const receipt = join(env.HOME!, '.repo-harness', 'configuration-restore.json');
    writeFileSync(receipt, JSON.stringify({ protocol: 1, changes: [], pending: { id: 'x', before: [] } }));
    expect(() => assertDirectUpgrade(env)).not.toThrow();
  }));

  test('a protocol 1 candidate request is refused with the command of this release', () => {
    const request = Buffer.from(JSON.stringify({ protocol: 1, profile: 'full' }), 'utf-8').toString('base64url');
    // The candidate names its own release, whose command is rh.
    const current = versions([]).core.version;
    expect(() => parseCandidateRequest(request, current)).toThrow(CandidateRequestProtocolRetiredError);
    expect(() => parseCandidateRequest(request, current)).toThrow(`bun add -g repo-harness@${current} --no-cache && rh update`);
  });

  test('fresh install dry-run selects all and skips the host plugins this host cannot run', () => withHome((env) => {
    const result = spawnSync(process.execPath, [CLI, 'install', '--dry-run', '--json'], {
      cwd: ROOT,
      encoding: 'utf-8',
      env,
    });
    expect(result.status, result.stderr).toBe(0);
    const plan = JSON.parse(result.stdout);
    expect(plan.selection).toBe('all');
    expect(plan.requested_plugins).toEqual([...ALL_PLUGINS]);
    expect(plan.skipped.map(({ id, command }: { id: string; command: string }) => [id, command])).toEqual([
      ['pi', 'rh update'],
    ]);
  }), 30_000);

  test('a runnable optional plugin needs an explicit selection on install and update', () => withHome((base) => {
    // Use the real Pi plugin as an optional fixture. A 0.38.1 host without Pi
    // recorded the other plugins under all. Pi is now available on this host.
    const env = withPi(base);
    const originalTier = PLUGIN_TIERS.pi;
    Object.defineProperty(PLUGIN_TIERS, 'pi', { value: 'optional' });
    try {
      const released = {
        protocol: 5, core: { version: '0.38.1' },
        plugins: ALL_PLUGINS.map(id => ({ id, version: '0.38.1' })),
        selection: 'all', transaction_id: 'released', applied_at: '2026-11-29T00:00:00.000Z', previous: null,
      };
      const fresh = resolveRecordedSelection({ selection: 'all', plugins: [] }, 'both', env);
      expect(fresh).toMatchObject({ run: ALL_PLUGINS, record: ALL_PLUGINS, skipped: [] });
      writePath(installStateFixturePath(env), JSON.stringify(released));
      const current = readInstallState(env)!;
      const refreshed = resolveRecordedSelection(current, 'both', env);
      expect(refreshed.record).toEqual(ALL_PLUGINS);
      expect(resolveRecordedSelection(current, 'both', env, { partial: true }).notAdded).toEqual([]);

      const explicit = resolveRecordedSelection({ selection: ['pi'], plugins: [] }, 'both', env);
      const plan = planInstallSelection(['pi'], explicit, current, env);
      expect(plan.install).toEqual(['pi']);
      const installed = { ...released, plugins: [{ id: 'pi', version: '0.38.1' }], selection: ['pi'] };
      writePath(installStateFixturePath(env), JSON.stringify(installed));
      const recorded = readInstallState(env)!;
      expect(resolveRecordedSelection(recorded, 'both', env)).toEqual(explicit);
      const narrowed = resolveRecordedSelection({ selection: [], plugins: recorded.plugins }, 'both', env);
      expect(planInstallSelection([], narrowed, recorded, env).remove).toEqual(['pi']);
    } finally {
      Object.defineProperty(PLUGIN_TIERS, 'pi', { value: originalTier });
    }
  }));

  test('dry-run plan is explicit and has no side effects', () => withHome((env) => {
    const plan = planInstallSelection('all', { run: ALL_PLUGINS, record: ALL_PLUGINS }, null, env);
    expect(plan.selection).toBe('all');
    expect(plan.install).toContain('architecture');
    expect(plan.remove).toEqual([]);
    expect(readInstallState(env)).toBeNull();
  }));

  test('apply is idempotent: a no-change apply keeps the state bytes and previous', () => withHome((env) => {
    writeManagedHostSurfaces(env, ['product']);
    const first = applyInstallSelection([], [], env, new Date('2026-01-01T00:00:00Z'));
    const second = applyInstallSelection(['product'], ['product'], env, new Date('2026-01-02T00:00:00Z'));
    const bytes = readFileSync(installProfileStatePath(env));
    const third = applyInstallSelection(['product'], ['product'], env, new Date('2026-01-03T00:00:00Z'));
    expect(third.plan.install).toEqual([]);
    expect(third.plan.remove).toEqual([]);
    expect(readFileSync(installProfileStatePath(env))).toEqual(bytes);
    expect(third.state).toEqual(second.state);
    expect(third.state.previous?.transaction_id).toBe(first.state.transaction_id);
  }));

  test('switch lists removals and rollback restores the previous selection', () => withHome((env) => {
    writeManagedHostSurfaces(env, ALL_PLUGINS);
    applyInstallSelection('all', ALL_PLUGINS, env, new Date('2026-01-01T00:00:00Z'));
    const switched = applyInstallSelection([], [], env, new Date('2026-01-02T00:00:00Z'));
    expect(switched.plan.remove).toContain('architecture');
    expect(switched.plan.remove).toContain('cross-review');
    const restored = rollbackInstallSelection(env);
    expect(restored.selection).toBe('all');
    expect(enabledPlugins(restored)).toEqual([...ALL_PLUGINS]);
  }));

  test('a rebuilt ledger keeps each current surface whose owner stays selected, and uninstall still plans it', () => {
    for (const writer of ['rollback', 'apply'] as const) withHome((env) => {
      const { source } = writeManagedHostSurfaces(env, ['platform']);
      applyInstallSelection(['platform'], ['platform'], env, new Date('2026-01-01T00:00:00Z'));
      // `install --plugins product` adds core Waza surfaces that discovery does not find: a staging copy and a rule.
      const forward = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
      prepareInstallSelectionSwitch(['product'], env, forward.backup_root, 'local');
      const rule = join(env.HOME!, '.agents', 'rules', 'english.md');
      const staged = join(env.HOME!, '.agents', 'skills', 'think');
      openHostConfigGate({ env }).writePaths([{ path: rule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# rule\n') } }], { transaction: forward.backup_root });
      stageSkill(env, staged, 'core', '# think\n', forward.backup_root);
      for (const [, skill] of PLUGIN_SKILLS.product!) {
        const productSource = join(source, FACADE_SOURCES.get(skill)!);
        writePath(join(productSource, 'SKILL.md'), '# managed\n');
        openHostConfigGate({ env }).writePaths([{ path: join(env.HOME!, '.codex/skills', skill), owner: 'product', entry: { type: 'directory', source: productSource } }], { transaction: forward.backup_root });
      }
      applyInstallSelection(['product'], ['product'], env, new Date('2026-01-02T00:00:00Z'), forward);
      commitInstallHostTransaction(forward);
      const productSurfaces = records(env).filter(({ owner }) => owner === 'product').map(({ path }) => path);
      expect(productSurfaces.length, writer).toBeGreaterThan(0);

      // Back to platform: the switch removes product, and the projection writes the platform facade again.
      const back = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
      prepareInstallSelectionSwitch(['platform'], env, back.backup_root, 'local');
      openHostConfigGate({ env }).writePaths(PLUGIN_SKILLS.platform!.map(([host, skill]) => ({ path: join(env.HOME!, '.' + host, 'skills', skill), owner: 'platform', entry: { type: 'directory' as const, source: join(source, FACADE_SOURCES.get(skill)!) } })), { transaction: back.backup_root });
      if (writer === 'rollback') rollbackInstallSelection(env, back);
      else applyInstallSelection(['platform'], ['platform'], env, new Date('2026-01-03T00:00:00Z'), back);
      commitInstallHostTransaction(back);

      const state = readInstallState(env)!;
      expect(state.selection, writer).toEqual(['platform']);
      const owned = records(env).map(({ path }) => path);
      expect([owned.includes(pathRecordKey(env, rule)), owned.includes(pathRecordKey(env, staged))], writer).toEqual([true, true]);
      expect(records(env).filter(({ owner }) => owner === 'product'), writer).toEqual([]);
      for (const path of productSurfaces) expect(existsSync(path), `${writer}: ${path}`).toBe(false);
      const planned = new Set(runUserUninstall({ target: 'both', dryRun: true, env }).items.map(({ path }) => path));
      expect(owned.filter(path => !planned.has(path)), writer).toEqual([]);
    });
  });

  test.skipIf(process.platform === 'win32')('applyInstallSelection keeps core-owned Antigravity seat agent records across empty and full selections', () => withHome((env) => {
    writeManagedHostSurfaces(env, ALL_PLUGINS);
    const agentFile = join(env.HOME!, '.gemini', 'config', 'agents', 'rh-advisor-0123456789ab', 'agent.md');
    const agentBytes = Buffer.from('---\nname: rh-advisor-0123456789ab\n---\n', 'utf8');
    openHostConfigGate({ env }).writePaths([{ path: agentFile, owner: 'core', entry: { type: 'file', bytes: agentBytes, mode: 0o600 } }]);

    applyInstallSelection('all', ALL_PLUGINS, env, new Date('2026-01-01T00:00:00Z'));
    expect(records(env)).toContainEqual(expect.objectContaining({ path: pathRecordKey(env, agentFile), host: 'antigravity', owner: 'core' }));

    applyInstallSelection([], [], env, new Date('2026-01-02T00:00:00Z'));
    expect(records(env)).toContainEqual(expect.objectContaining({ path: pathRecordKey(env, agentFile), host: 'antigravity', owner: 'core' }));
    expect(readFileSync(agentFile, 'utf8')).toBe('---\nname: rh-advisor-0123456789ab\n---\n');
  }));

  test('a rollback that cannot complete its projection names the missing owner', () => withHome((env) => {
    writeManagedHostSurfaces(env, ALL_PLUGINS);
    applyInstallSelection('all', ALL_PLUGINS, env, new Date('2026-01-01T00:00:00Z'));
    applyInstallSelection([], [], env, new Date('2026-01-02T00:00:00Z'));
    rmSync(join(env.HOME!, '.codex', 'skills', 'repo-harness-product'), { recursive: true });
    expect(() => rollbackInstallSelection(env)).toThrow('rollback projection is incomplete: missing=product(skills)');
  }));

  test('state is machine readable: protocol 5 with versions, selection and profile, and the ledger records the owned paths', () => withHome((env) => {
    writeManagedHostSurfaces(env, ALL_PLUGINS);
    const applied = applyInstallSelection('all', ALL_PLUGINS, env);
    const persisted = JSON.parse(readFileSync(applied.plan.state_path, 'utf-8'));
    const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'));
    expect(persisted.protocol).toBe(5);
    expect(persisted.profile).toBe('local');
    expect('pi_packages' in persisted).toBe(false);
    expect('ownership_manifest' in persisted).toBe(false);
    expect(persisted.core).toEqual({ version });
    expect(persisted.plugins).toEqual(ALL_PLUGINS.map(id => ({ id, version })));
    expect(persisted.selection).toBe('all');
    const owned = records(env);
    expect(owned.length).toBeGreaterThan(0);
    expect(owned.every(entry => (
      ['core', ...ALL_PLUGINS].includes(entry.owner)
      && entry.kind === 'created'
      && entry.path.startsWith(pathRecordKey(env, join(env.HOME!, 'x')).slice(0, -1))
      && (entry.committed.type === 'symlink' || ('sha256' in entry.committed && entry.committed.sha256.startsWith('sha256:')) || 'proof' in entry.committed)
    ))).toBe(true);
    expect(ownedPath(env, join(env.HOME!, '.bun', 'bin', 'rh'))).toBeNull();
    expect(ownedPath(env, join(env.HOME!, '.codex', 'skills', 'repo-harness'))?.kind).toBe('created');
    expect(installStateStatus(applied.state, env).drift.status).toBe('consistent');
  }));

  test('the strict reader rejects a selection that differs from its plugins, a missing selection and an unknown plugin', () => withHome((env) => {
    const statePath = installStateFixturePath(env);
    const { selection: _selection, ...withoutSelection } = seededState(['platform'], ['platform']) as Record<string, unknown>;
    const { previous: _previous, ...snapshotWithoutSelection } = withoutSelection;
    const plugin = (id: string) => ({ id, version: versions([]).core.version });
    for (const [state, message] of [
      [seededState(['platform'], ['platform', 'product']), 'does not equal its plugins'],
      [seededState(['platform', 'product'], ['product', 'platform']), 'does not equal its plugins'],
      [withoutSelection, 'has no valid selection'],
      [seededState(['platform'], 'full' as PluginSelection), 'has no valid selection'],
      [{ ...seededState(['platform'], 'all'), plugins: [plugin('platform'), plugin('future-plugin')] }, 'names unknown plugin "future-plugin"'],
      // The removed DSH plugin (M45) has no reader: a recorded dsh entry fails closed like any unknown id.
      [{ ...seededState(['platform'], 'all'), plugins: [plugin('dsh'), plugin('platform')] }, 'names unknown plugin "dsh"'],
      [{ ...seededState(['platform'], ['platform']), selection: ['dsh', 'platform'], plugins: [plugin('dsh'), plugin('platform')] }, 'names unknown plugin "dsh"'],
      [{ ...seededState([], []), previous: snapshotWithoutSelection }, 'previous state has no valid selection'],
      [{ ...seededState(['platform'], ['platform']), profile: 'remote' }, 'state has no valid profile (local or cloud)'],
      [{ ...seededState(['platform'], ['platform']), profile: null }, 'state has no valid profile (local or cloud)'],
    ] as const) {
      writePath(statePath, `${JSON.stringify(state)}\n`);
      expect(installStateCode(() => readInstallState(env))).toBe('install_state_invalid');
      expect(() => readInstallState(env)).toThrow(message);
    }
  }));

  test('a protocol 5 state of an earlier release has no profile key and reads as local; the next change writes the key', () => withHome((env) => {
    const statePath = installStateFixturePath(env);
    const released = (plugins: readonly PluginId[], selection: PluginSelection, id: string) => ({
      protocol: 5 as const, ...versions(plugins), selection, transaction_id: id, applied_at: '2026-11-01T00:00:00.000Z',
    });
    writePath(statePath, `${JSON.stringify({ ...released(['product'], ['product'], 'current'), previous: released([], [], 'before') })}\n`);
    expect(readInstallState(env)).toEqual({
      ...released(['product'], ['product'], 'current'), profile: 'local',
      previous: { ...released([], [], 'before'), profile: 'local' },
    });
    writeManagedHostSurfaces(env, ['architecture', 'product']);
    applyInstallSelection(['architecture', 'product'], ['architecture', 'product'], env);
    const written = JSON.parse(readFileSync(statePath, 'utf-8'));
    expect([written.protocol, written.profile, written.previous.profile]).toEqual([5, 'local', 'local']);
  }));

  test('an install records its profile, probes cloud-only skills on cloud, and keeps the recorded profile when omitted', () => withHome((env) => {
    writeManagedHostSurfaces(env, ['architecture', 'product'], 'cloud');
    const claudeBridge = join(env.HOME!, '.claude', 'skills', 'repo-harness-cloud-bridge');
    rmSync(claudeBridge, { recursive: true, force: true });
    // Without repo-harness-cloud-bridge on Claude, cloud apply fails closed on core-skills.
    expect(() => applyInstallSelection(['architecture', 'product'], ['architecture', 'product'], env, new Date('2026-12-01T00:00:00Z'), undefined, { profile: 'cloud' }))
      .toThrow('missing=core(core-skills)');
    writeMarkedFacade(claudeBridge, '# managed\n');
    const cloud = applyInstallSelection(['architecture', 'product'], ['architecture', 'product'], env, new Date('2026-12-01T00:00:00Z'), undefined, { profile: 'cloud' });
    expect(cloud.state.profile).toBe('cloud');
    expect(cloud.plan.skill_projections.some(entry => entry.host === 'claude' && entry.name === 'repo-harness-cloud-bridge')).toBe(true);
    expect(cloud.plan.skill_projections.some(entry => entry.host === 'codex' && entry.name === 'repo-harness-cloud-bridge')).toBe(false);
    expect(readRecordedSelection(env)).toEqual({ status: 'recorded', selection: ['architecture', 'product'], plugins: ['architecture', 'product'], profile: 'cloud' });
    const bytes = readFileSync(installProfileStatePath(env));
    // update and the candidate pass no profile: a no-change apply keeps the state bytes.
    applyInstallSelection(['architecture', 'product'], ['architecture', 'product'], env, new Date('2026-12-02T00:00:00Z'));
    expect(readFileSync(installProfileStatePath(env))).toEqual(bytes);
    const local = applyInstallSelection(['architecture', 'product'], ['architecture', 'product'], env, new Date('2026-12-03T00:00:00Z'), undefined, { profile: 'local' });
    expect([local.state.profile, local.state.previous?.profile]).toEqual(['local', 'cloud']);
    expect(local.plan.skill_projections.some(entry => entry.name === 'repo-harness-cloud-bridge')).toBe(false);
    expect(rollbackInstallSelection(env).profile).toBe('cloud');
  }));

  test('the cloud profile sync projects repo-harness-cloud-bridge to Claude only and retires it when switching to local', () => withHome((env) => {
    const source = join(env.HOME!, 'package-source');
    seedSyncRuntime(source);
    writePath(join(source, 'SKILL.md'), '# managed\n');
    cpSync(join(ROOT, 'assets', 'skills', 'repo-harness-cloud-bridge'), join(source, 'assets', 'skills', 'repo-harness-cloud-bridge'), { recursive: true });
    const claudeBridge = join(env.HOME!, '.claude', 'skills', 'repo-harness-cloud-bridge');
    const codexBridge = join(env.HOME!, '.codex', 'skills', 'repo-harness-cloud-bridge');

    const localFirst = runSkillSync(env, { REPO_HARNESS_SOURCE_ROOT: source, REPO_HARNESS_LINK_INSTALLED_COPIES: '1', REPO_HARNESS_INSTALL_PLUGINS: 'architecture,product', REPO_HARNESS_HOST_PROFILE: 'local' });
    expect(localFirst.status, localFirst.stderr).toBe(0);
    expect(existsSync(claudeBridge)).toBe(false);
    expect(existsSync(codexBridge)).toBe(false);

    const cloudSync = runSkillSync(env, { REPO_HARNESS_SOURCE_ROOT: source, REPO_HARNESS_LINK_INSTALLED_COPIES: '1', REPO_HARNESS_INSTALL_PLUGINS: 'architecture,product', REPO_HARNESS_HOST_PROFILE: 'cloud' });
    expect(cloudSync.status, cloudSync.stderr).toBe(0);
    expect(readlinkSync(claudeBridge)).toBe(join(source, 'assets', 'skills', 'repo-harness-cloud-bridge'));
    expect(existsSync(codexBridge)).toBe(false);
    expect(ownedPath(env, claudeBridge)?.owner).toBe('core');

    const switchToLocal = runSkillSync(env, { REPO_HARNESS_SOURCE_ROOT: source, REPO_HARNESS_LINK_INSTALLED_COPIES: '1', REPO_HARNESS_INSTALL_PLUGINS: 'architecture,product', REPO_HARNESS_HOST_PROFILE: 'local' });
    expect(switchToLocal.status, switchToLocal.stderr).toBe(0);
    expect(existsSync(claudeBridge)).toBe(false);
    expect(existsSync(codexBridge)).toBe(false);
  }));

  test('the cloud profile records its fixed plugin set for the Claude host only and refuses a plugin flag', () => {
    expect(installSelection('cloud', 'claude', undefined)).toEqual(['architecture', 'product']);
    expect(() => installSelection('cloud', 'both', undefined)).toThrow('--profile cloud requires --target claude, not --target both');
    expect(() => installSelection('cloud', 'claude', 'product')).toThrow('--profile cloud selects the plugins architecture,product; remove --plugins or --no-plugins');
    expect(() => installSelection('cloud', 'claude', false)).toThrow('remove --plugins or --no-plugins');
    expect(installSelection('local', 'both', undefined)).toBe('all');
    expect(installSelection('local', 'both', false)).toEqual([]);
    expect(installSelection('local', 'codex', 'product,architecture')).toEqual(['architecture', 'product']);
    expect(() => parseInstallProfile('remote')).toThrow('unknown install profile "remote"; expected one of local, cloud');
  });

  test('a cloud install dry run plans the fixed selection and names the profile without writing', () => withHome((env) => {
    const result = spawnSync(process.execPath, [CLI, 'install', '--target', 'claude', '--profile', 'cloud', '--dry-run', '--json'], { cwd: ROOT, encoding: 'utf-8', env });
    expect(result.status, result.stderr).toBe(0);
    const plan = JSON.parse(result.stdout);
    expect([plan.profile, plan.selection, plan.requested_plugins]).toEqual(['cloud', ['architecture', 'product'], ['architecture', 'product']]);
    expect(plan.skill_projections.some((entry: { host: string; name: string }) => entry.host === 'claude' && entry.name === 'repo-harness-cloud-bridge')).toBe(true);
    expect(plan.skill_projections.some((entry: { host: string; name: string }) => entry.host === 'codex' && entry.name === 'repo-harness-cloud-bridge')).toBe(false);
    expect(readInstallState(env)).toBeNull();
    const refused = spawnSync(process.execPath, [CLI, 'install', '--profile', 'cloud', '--state'], { cwd: ROOT, encoding: 'utf-8', env });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('--profile cannot be combined with --state, --rollback, or --location');
  }), 30_000);

  test('selection never discovers ownership of an unrecorded retired facade in either host root', () => {
    // A retired facade keeps its receipt until skill sync removes it. In the
    // Pi root the receipt stays with the pi plugin, never core.
    const rows: readonly { readonly label: string; readonly plugins: readonly PluginId[]; readonly root: (env: NodeJS.ProcessEnv) => string; readonly owner: SurfaceOwner }[] = [
      { label: 'codex root, product', plugins: ['product'], root: env => join(env.HOME!, '.codex', 'skills'), owner: 'core' },
      { label: 'Pi root, pi and product', plugins: ['pi', 'product'], root: env => hostSkillRoot(env.HOME!, 'pi', env), owner: 'pi' },
    ];
    for (const row of rows) withHome((base) => {
      const env = row.plugins.includes('pi') ? withPi(base) : base;
      const { source } = writeManagedHostSurfaces(env, row.plugins);
      const codexSkills = join(env.HOME!, '.codex', 'skills');

      // Canonical control: repo-harness-product is still shipped by the package
      // (source gets it at its assets/skills/ location), so it keeps its plugin owner.
      writePath(join(source, 'assets', 'skills', 'repo-harness-product', 'SKILL.md'), '# managed\n');
      writeMarkedFacade(join(codexSkills, 'repo-harness-product'), '# managed\n');

      // Retired: physically present on host (e.g. left over from a broader
      // sync), but the package no longer ships its source directory at all.
      const retiredDest = join(row.root(env), 'repo-harness-retired-demo');
      writeMarkedFacade(retiredDest, '---\nname: repo-harness-retired-demo\n---\n');

      if (row.plugins.includes('pi')) expect(installPiPackage(bunGlobalPackageRoot(env)!, true, env).created, row.label).toBe(true);
      const applied = applyInstallSelection([...row.plugins], row.plugins, env, new Date('2026-01-01T00:00:00Z'));
      const planSurface = ownedPath(env, join(codexSkills, 'repo-harness-product'));
      const retiredSurface = ownedPath(env, retiredDest);
      expect(planSurface?.owner, row.label).toBe('product');
      expect(retiredSurface, row.label).toBeNull();
      expect(readFileSync(join(retiredDest, 'SKILL.md'), 'utf8'), row.label).toBe('---\nname: repo-harness-retired-demo\n---\n');
      expect(installStateStatus(applied.state, env).drift.status, row.label).toBe('consistent');
      expect(readInstallState(env), row.label).toEqual(applied.state);
    });
  });

  test('the ledger keeps a formerly managed facade record readable after its catalog retirement', () => withHome((env) => {
    writeManagedHostSurfaces(env);
    const retired = join(env.HOME!, '.claude', 'skills', 'repo-harness-handoff');
    const oldSource = join(env.HOME!, 'old-package', 'assets', 'skill-commands', 'repo-harness-handoff');
    writePath(join(oldSource, 'SKILL.md'), '# old\n');
    mkdirSync(join(retired, '..'), { recursive: true });
    symlinkSync(oldSource, retired);
    const receipt = { owner: 'core', host: 'claude', kind: 'created', baseline: { state: 'unknown' }, committed: { type: 'symlink', target: oldSource } } as const;
    writePath(installStateFixturePath(env), `${JSON.stringify(seededState([], []))}\n`);
    seedPathRecords(env, { [pathRecordKey(env, retired)]: receipt });
    expect(ownedPath(env, retired)).toEqual({ ...receipt, identity: observeEntryIdentity(retired)! });

    applyInstallSelection([], [], env, new Date('2026-01-02T00:00:00Z'));
    expect(ownedPath(env, retired)).toEqual({ ...receipt, identity: observeEntryIdentity(retired)! });

    // A record outside the root of its host, or on a path that no install surface names, is never read as owned; both are reported.
    const elsewhere = join(env.HOME!, 'elsewhere', 'repo-harness-handoff');
    const foreign = join(env.HOME!, '.claude', 'skills', 'foreign-skill');
    seedPathRecords(env, { [pathRecordKey(env, elsewhere)]: receipt, [pathRecordKey(env, foreign)]: receipt });
    expect(readPathRecordSet(env)).toEqual({ records: {}, outside: [pathRecordKey(env, elsewhere)], unsupported: [pathRecordKey(env, foreign)] });
  }));

  for (const plugins of ['platform', undefined] as const) {
    for (const mode of ['0', '1'] as const) {
      test(`${plugins === undefined ? 'all' : plugins} sync projects windows-python-first to both hosts in ${mode === '0' ? 'copy' : 'link'} mode`, () => withHome((env) => {
        const { source } = writeManagedHostSurfaces(env, plugins === undefined ? ALL_PLUGINS : [plugins]);
        rmSync(join(env.HOME!, '.codex', 'skills', 'windows-python-first'), { recursive: true });
        seedSyncRuntime(source);
        const skillSource = join(source, 'assets', 'skills', 'windows-python-first');
        cpSync(join(ROOT, 'assets', 'skills', 'windows-python-first'), skillSource, { recursive: true });
        const sync = runSkillSync(env, {
          REPO_HARNESS_SOURCE_ROOT: source,
          REPO_HARNESS_LINK_INSTALLED_COPIES: mode,
          ...(plugins === undefined ? {} : { REPO_HARNESS_INSTALL_PLUGINS: plugins }),
        });
        expect(sync.status, sync.stderr).toBe(0);
        for (const host of ['.codex', '.claude']) {
          const destination = join(env.HOME!, host, 'skills', 'windows-python-first');
          for (const file of ['SKILL.md', 'agents/openai.yaml']) {
            expect(readFileSync(join(destination, file))).toEqual(readFileSync(join(skillSource, file)));
          }
          expect(lstatSync(destination).isSymbolicLink()).toBe(mode === '1');
          if (mode === '1') {
            expect(readlinkSync(destination)).toBe(skillSource);
          } else {
            expect(JSON.parse(readFileSync(join(destination, '.repo-harness-owner.json'), 'utf-8'))).toMatchObject({
              owner: 'repo-harness', surface: 'command-facade',
            });
          }
        }
      }));
    }
  }

  test('copy-mode sync gives a non-prefixed plugin facade an ownership receipt that uninstall honors', () => withHome((env) => {
    const { source } = writeManagedHostSurfaces(env);
    seedSyncRuntime(source);
    cpSync(join(ROOT, 'assets', 'skills', 'windows-python-first'), join(source, 'assets', 'skills', 'windows-python-first'), { recursive: true });
    const sync = runSkillSync(env, { REPO_HARNESS_SOURCE_ROOT: source, REPO_HARNESS_LINK_INSTALLED_COPIES: '0', REPO_HARNESS_INSTALL_PLUGINS: 'platform' });
    expect(sync.status, sync.stderr).toBe(0);
    const copies = ['.codex', '.claude'].map((host) => join(env.HOME!, host, 'skills', 'windows-python-first'));
    for (const copy of copies) expect(existsSync(join(copy, '.repo-harness-owner.json'))).toBe(true);

    const applied = applyInstallSelection(['platform'], ['platform'], env, new Date('2026-01-01T00:00:00Z'));
    for (const copy of copies) {
      // The record's proof is the marker's content hash: the tree hash without the marker.
      const marker = JSON.parse(readFileSync(join(copy, '.repo-harness-owner.json'), 'utf-8'));
      expect(ownedPath(env, copy)).toMatchObject({ owner: 'platform', kind: 'created', committed: { type: 'directory', sha256: marker.content_hash } });
    }
    expect(readInstallState(env)).toEqual(applied.state);

    const [unchanged, edited] = copies;
    writeFileSync(join(edited!, 'SKILL.md'), '# user edit\n');
    const uninstall = runUserUninstall({ target: 'both', env });
    expect(uninstall.status).toBe('partial');
    expect(existsSync(unchanged!)).toBe(false);
    expect(readFileSync(join(edited!, 'SKILL.md'), 'utf-8')).toBe('# user edit\n');
    expect(ownedPath(env, edited!)).not.toBeNull();
  }));

  test.skipIf(process.platform !== 'darwin')('copy-mode sync refreshes a directory record after the device number changes', () => withHome((env) => {
    const source = join(env.HOME!, 'package-source');
    writePath(join(source, 'SKILL.md'), '# managed\n');
    seedSyncRuntime(source);
    // A custom root selects copy mode when the link-mode override is absent.
    env.CODEX_SKILLS_ROOT = join(env.HOME!, '.codex', 'copy-skills');
    env.REPO_HARNESS_INSTALL_PLUGINS = '';
    delete env.REPO_HARNESS_LINK_INSTALLED_COPIES;
    const path = join(env.CODEX_SKILLS_ROOT, 'repo-harness');
    const sync = () => runSkillSync(env, {
      REPO_HARNESS_SOURCE_ROOT: source,
      REPO_HARNESS_RUNTIME_TRANSACTION: mkdtempSync(join(env.HOME!, 'tx-')),
    });
    const installed = sync();
    expect(installed.status, installed.stderr).toBe(0);
    expect(lstatSync(path).isDirectory()).toBe(true);

    const key = pathRecordKey(env, path);
    const records = readPathRecords(env);
    const record = records[key]!;
    const identity = observeEntryIdentity(path)!;
    expect(record.identity).toBe(identity);
    const staleIdentity = identity.replace(/^\d+/u, (device) => String(BigInt(device) + 1n));
    writePathRecords(env, { ...records, [key]: { ...record, identity: staleIdentity } });

    const refreshed = sync();
    expect(refreshed.status, refreshed.stderr).toBe(0);
    expect(lstatSync(path).isDirectory()).toBe(true);
    expect(ownedPath(env, path)).toEqual({ ...record, identity: observeEntryIdentity(path)! });
  }));

  for (const linkedRoot of [false, true]) {
    test(`host transaction rollback restores a retired facade that skill sync removed${linkedRoot ? ' through a symlinked skill root' : ''}`, () => withHome((env) => {
      const source = join(env.HOME!, 'package-source');
      seedSyncRuntime(source);
      writePath(join(source, 'SKILL.md'), '# managed\n');
      const roots = ['.codex', '.claude'].map((host) => join(env.HOME!, host, 'skills'));
      // A dotfiles setup can link a host skill root. The sync writer follows that link.
      const realRoots = linkedRoot ? roots.map((root) => join(env.HOME!, 'dotfiles', basename(dirname(root)))) : roots;
      for (const [index, root] of roots.entries()) {
        mkdirSync(realRoots[index]!, { recursive: true });
        if (linkedRoot) {
          mkdirSync(dirname(root), { recursive: true });
          symlinkSync(realRoots[index]!, root);
        }
        writeMarkedFacade(join(root, 'repo-harness-retired-demo'), '# retired\n');
      }
      recordFixturePaths(roots.map(root => join(root, 'repo-harness-retired-demo')), env);
      const before = realRoots.map(treeSnapshot);

      const transaction = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
      const sync = runSkillSync(env, { REPO_HARNESS_RUNTIME_TRANSACTION: transaction.backup_root, REPO_HARNESS_SOURCE_ROOT: source, REPO_HARNESS_LINK_INSTALLED_COPIES: '1', REPO_HARNESS_INSTALL_PLUGINS: '' });
      expect(sync.status, sync.stderr).toBe(0);
      expect(syncedSkillRoots(sync.stdout)).toEqual([...effectiveSkillRoots([], env)]);
      for (const root of roots) expect(existsSync(join(root, 'repo-harness-retired-demo'))).toBe(false);
      rollbackInstallHostTransaction(transaction);

      expect(realRoots.map(treeSnapshot)).toEqual(before);
    }));
  }

  for (const claudeOverride of [true, false]) {
    test(`host transaction rollback restores effective custom skill roots${claudeOverride ? '' : ' when only CODEX_SKILLS_ROOT is set'}`, () => withHome((env) => {
      const source = join(env.HOME!, 'package-source');
      seedSyncRuntime(source);
      writePath(join(source, 'SKILL.md'), '# managed\n');
      writePath(join(source, 'assets', 'skill-commands', 'repo-harness-check', 'SKILL.md'), '# check\n');
      const codexRoot = join(env.HOME!, 'custom', 'codex-skills');
      const claudeRoot = claudeOverride ? join(env.HOME!, 'custom', 'claude-skills') : join(env.HOME!, '.claude', 'skills');
      const { CLAUDE_SKILLS_ROOT: _claude, ...base } = env;
      const custom = { ...base, CODEX_SKILLS_ROOT: codexRoot, ...(claudeOverride ? { CLAUDE_SKILLS_ROOT: claudeRoot } : {}) };
      writeMarkedFacade(join(claudeOverride ? claudeRoot : codexRoot, 'repo-harness-retired-demo'), '# retired\n');
      writePath(join(codexRoot, 'user-skill', 'SKILL.md'), '# user\n');
      if (!claudeOverride) writeMarkedFacade(join(claudeRoot, 'repo-harness-retired-demo'), '# not synced\n');
      recordFixturePaths([join(claudeOverride ? claudeRoot : codexRoot, 'repo-harness-retired-demo')], custom);
      const before = [codexRoot, claudeRoot].map(treeSnapshot);

      const transaction = beginInstallHostTransaction(installProfileTransactionPaths(custom), custom);
      const sync = runSkillSync(custom, { REPO_HARNESS_RUNTIME_TRANSACTION: transaction.backup_root, REPO_HARNESS_SOURCE_ROOT: source, REPO_HARNESS_LINK_INSTALLED_COPIES: '1', REPO_HARNESS_INSTALL_PLUGINS: '' });
      expect(sync.status, sync.stderr).toBe(0);
      expect(syncedSkillRoots(sync.stdout)).toEqual([...effectiveSkillRoots([], custom)]);
      expect(readlinkSync(join(codexRoot, 'repo-harness'))).toBe(source);
      if (claudeOverride) {
        expect(readlinkSync(join(claudeRoot, 'repo-harness-check'))).toBe(join(source, 'assets', 'skill-commands', 'repo-harness-check'));
      } else {
        expect(existsSync(join(claudeRoot, 'repo-harness-check'))).toBe(false);
      }
      rollbackInstallHostTransaction(transaction);

      expect([codexRoot, claudeRoot].map(treeSnapshot)).toEqual(before);
    }));
  }

  test('skill sync takes its roots from the TypeScript root rule', () => withHome((env) => {
    const source = join(env.HOME!, 'package-source');
    seedSyncRuntime(source);
    writePath(join(source, 'SKILL.md'), '# managed\n');
    const codexRoot = join(env.HOME!, 'custom', 'codex-skills');
    const claudeRoot = join(env.HOME!, 'custom', 'claude-skills');
    const custom = { ...env, CODEX_SKILLS_ROOT: `${codexRoot}/`, CLAUDE_SKILLS_ROOT: `${claudeRoot}/` };
    const sync = runSkillSync(custom, { REPO_HARNESS_SOURCE_ROOT: source, REPO_HARNESS_LINK_INSTALLED_COPIES: '1', REPO_HARNESS_INSTALL_PLUGINS: '' });
    expect(sync.status, sync.stderr).toBe(0);
    expect(syncedSkillRoots(sync.stdout)).toEqual([codexRoot, claudeRoot]);
    expect(effectiveSkillRoots([], custom)).toEqual([codexRoot, claudeRoot]);

  }));

  test('status detects actual managed host surface drift', () => withHome((env) => {
    const { canonical } = writeManagedHostSurfaces(env);
    const applied = applyInstallSelection([], [], env);
    expect(installStateStatus(applied.state, env).drift.status).toBe('consistent');

    rmSync(canonical);
    const foreign = join(env.HOME!, 'foreign-source');
    mkdirSync(foreign);
    symlinkSync(foreign, canonical);

    const status = installStateStatus(applied.state, env);
    expect(status.drift.status).toBe('drift');
    expect(status.drift.missing_owners).toContain('core');
    expect(status.probes.core?.missing).toContain('workflow');
  }));

  test('adapter probe requires the complete core route projection, and ignores user content beside it', () => withHome((env) => {
    writeManagedHostSurfaces(env);
    const applied = applyInstallSelection([], [], env);
    const adapter = join(env.HOME!, '.codex', 'hooks.json');
    const original = readFileSync(adapter, 'utf-8');
    // A user key and a user hook entry of its own beside the managed entries leave the projection complete.
    const edited = JSON.parse(original);
    edited.theme = 'changed-by-user';
    edited.hooks.SessionStart.push({ hooks: [{ type: 'command', command: 'echo user-owned-sibling', timeout: 30 }] });
    writeFileSync(adapter, JSON.stringify(edited));
    expect(installStateStatus(applied.state, env).drift.status).toBe('consistent');
    // A changed managed command is not rh's route any more.
    edited.hooks.SessionStart[0].hooks[0].command = ': repo-harness-managed-hook-v1; changed';
    writeFileSync(adapter, JSON.stringify(edited));
    expect(installStateStatus(applied.state, env).probes.core?.missing).toContain('host-adapters');
    const config = JSON.parse(original);
    delete config.hooks.SessionStart;
    writeFileSync(adapter, JSON.stringify(config));
    const status = installStateStatus(applied.state, env);
    expect(status.probes.core?.missing).toContain('host-adapters');
    expect(status.drift.missing_owners).toContain('core');
    writeFileSync(adapter, original);
    rmSync(join(bunGlobalPackageRoot(env)!, 'dist/hook-entry.js'));
    expect(installStateStatus(applied.state, env).probes.core?.missing).toContain('host-adapters');
  }));

  test('install state is not committed without a complete host projection', () => withHome((env) => {
    expect(() => applyInstallSelection([], [], env)).toThrow('install projection is incomplete');
    expect(existsSync(installProfileStatePath(env))).toBe(false);
  }));

  test('plugin probes do not infer plugin skills from the core projection alone', () => withHome((env) => {
    writeManagedHostSurfaces(env);
    const core = applyInstallSelection([], [], env).state;
    const forged: InstallState = { ...core, ...versions(ALL_PLUGINS), selection: 'all' };
    const status = installStateStatus(forged, env);
    for (const id of PROBE_PLUGINS) expect(status.probes[id]?.status, id).toBe('missing');
    expect(status.probes.core?.status).toBe('present');
    expect(status.drift.status).toBe('drift');
  }));

  test('a plugin probe reads only the host roots of the selection, never staging', () => {
    const rows: readonly { readonly root: (env: NodeJS.ProcessEnv) => string; readonly plugins: readonly PluginId[]; readonly status: 'present' | 'missing' }[] = [
      { root: env => join(env.HOME!, '.agents', 'skills'), plugins: ['product'], status: 'missing' },
      // A copy left in the Pi root is evidence only when the selection has `pi`.
      { root: env => hostSkillRoot(env.HOME!, 'pi', env), plugins: ['product'], status: 'missing' },
      { root: env => hostSkillRoot(env.HOME!, 'pi', env), plugins: ['pi', 'product'], status: 'present' },
    ];
    for (const row of rows) withHome((env) => {
      writeManagedHostSurfaces(env);
      const core = applyInstallSelection([], [], env).state;
      for (const [, skill] of PLUGIN_SKILLS.product!) writePath(join(row.root(env), skill, 'SKILL.md'), '# outside the host roots\n');
      const status = installStateStatus({ ...core, ...versions(row.plugins), selection: row.plugins }, env);
      expect(status.probes.product?.status, `${row.root(env)} ${row.plugins}`).toBe(row.status);
    });
  });

  test('a target without a host for a plugin skips it under all, fails an explicit list and probes per host root', () => withHome((base) => {
    const env = withPi(base);
    const rows: readonly { readonly id: PluginId; readonly target: 'claude' | 'codex'; readonly reason: string | null }[] = [
      { id: 'peer-runtime', target: 'codex', reason: null },
      { id: 'peer-runtime', target: 'claude', reason: null },
      { id: 'pi', target: 'claude', reason: '--target claude does not include the Pi host' },
      { id: 'pi', target: 'codex', reason: '--target codex does not include the Pi host' },
      { id: 'product', target: 'claude', reason: null },
      { id: 'cross-review', target: 'codex', reason: null },
    ];
    writeManagedHostSurfaces(env);
    const core = applyInstallSelection([], [], env).state;
    for (const { id, target, reason } of rows) {
      const label = `${id}/${target}`;
      const all = resolveRecordedSelection({ selection: 'all', plugins: [] }, target, env);
      expect(all.run.includes(id), label).toBe(reason === null);
      expect(all.skipped.find(entry => entry.id === id), label)
        .toEqual(reason === null ? undefined : { id, reason, command: 'rh install --target both' });
      // A recorded plugin that the target cannot run stays in the record.
      const recorded = resolveRecordedSelection({ selection: 'all', plugins: versions([id]).plugins }, target, env);
      expect(recorded.record.includes(id), label).toBe(true);
      expect(recorded.kept.map(entry => entry.id), label).toEqual(reason === null ? [] : [id]);
      expect(installStateCode(() => resolveRecordedSelection({ selection: [id], plugins: versions([id]).plugins }, target, env)), label)
        .toBe(reason === null ? undefined : 'install_plugin_unavailable');
      if (reason === null && isCommandPlugin(id)) {
        expect(installStateStatus({ ...core, ...versions([id]), selection: [id] }, env).probes[id], label).toBeUndefined();
      } else if (reason === null) {
        // The probe of a skill plugin needs only the root of the target's host.
        for (const [, skill] of PLUGIN_SKILLS[id]!) writePath(join(env.HOME!, `.${target}`, 'skills', skill, 'SKILL.md'), '# managed\n');
        expect(installStateStatus({ ...core, ...versions([id]), selection: [id] }, env).probes[id]?.status, label).toBe('present');
      }
    }
  }));

  test('mutation-path rollback coverage includes the plugin-owned facades on both hosts', () => withHome((env) => {
    const paths = installProfileHostMutationPaths(env);
    for (const host of ['.codex', '.claude']) {
      for (const facade of ['repo-harness-check', 'repo-harness-product', 'repo-harness-test']) {
        expect(paths).toContain(join(env.HOME!, host, 'skills', facade));
      }
    }
  }));

  test('the next runtime transaction settles its own copies and keeps retired host snapshots', () => withHome(env => {
    const home = env.HOME!, transactions = join(home, '.repo-harness/transactions');
    const host = join(home, '.claude.json');
    writePath(host, 'user before\n');
    const killed = spawnSync(process.execPath, ['-e', 'const ip = await import(process.env.IP_MODULE); const env = process.env; ip.beginInstallHostTransaction(ip.installProfileTransactionPaths(env), env); process.kill(process.pid, "SIGKILL");'],
      { env: { ...env, IP_MODULE: join(ROOT, 'src/cli/installer/install-profile.ts') }, encoding: 'utf8' });
    expect(killed.signal, killed.stderr).toBe('SIGKILL');
    const [orphan] = readdirSync(transactions).filter(name => name.startsWith('install-'));
    const owner = JSON.parse(readFileSync(join(transactions, orphan!, 'owner.json'), 'utf8'));
    expect(owner.paths).not.toContain(host);
    writeFileSync(host, 'user after\n');
    const legacy = join(transactions, 'install-legacy');
    writePath(join(legacy, 'owner.json'), JSON.stringify({ pid: killed.pid, start_time: null, paths: [host] }));
    writeFileSync(join(legacy, '0'), 'retained earlier copy\n');
    // The same dead owner with a user-edited `.gitignore`: only the exact rh guard goes with a settled orphan (#2854).
    const edited = join(transactions, 'install-edited');
    writePath(join(edited, 'owner.json'), readFileSync(join(transactions, orphan!, 'owner.json'), 'utf8'));
    writeFileSync(join(edited, '.gitignore'), '*\nmine/\n');
    expect(readFileSync(join(transactions, orphan!, '.gitignore'), 'utf8')).toBe('*\n');
    commitInstallHostTransaction(beginInstallHostTransaction(installProfileTransactionPaths(env), env));
    expect(existsSync(join(transactions, orphan!))).toBe(false);
    expect(readFileSync(join(edited, '.gitignore'), 'utf8')).toBe('*\nmine/\n');
    expect(readFileSync(host, 'utf8')).toBe('user after\n');
    expect(readFileSync(join(legacy, '0'), 'utf8')).toBe('retained earlier copy\n');
    expect(existsSync(hostConfigPaths(env).vault)).toBe(false);
  }));

  test('a rollback under Desktop keeps what another process did to the global Bun packages', () => withHome((env) => {
    const bunRoot = join(env.HOME!, '.bun');
    const global = join(bunRoot, 'install/global');
    const env2 = { ...env, BUN_INSTALL: bunRoot };
    const files = [join(global, 'package.json'), join(global, 'bun.lock'), join(global, 'node_modules/archctx/package.json')];
    const statePath = installProfileStatePath(env2);
    const run = (runtime: string) => {
      for (const file of files.slice(0, 2)) writePath(file, 'before\n');
      rmSync(join(global, 'node_modules'), { recursive: true, force: true });
      writePath(statePath, 'before\n');
      const actual = process.execPath;
      process.execPath = runtime;
      try {
        const transaction = beginInstallHostTransaction(installProfileTransactionPaths(env2), env2);
        // `bun add -g archctx` in another terminal, while the host setup runs and then fails.
        for (const file of [...files, statePath]) writePath(file, 'during\n');
        rollbackInstallHostTransaction(transaction);
      } finally { process.execPath = actual; }
      expect(readFileSync(statePath, 'utf8')).toBe('before\n');
      return files.map(file => existsSync(file) ? readFileSync(file, 'utf8') : null);
    };
    expect(run(join(ROOT, 'bin', 'bun'))).toEqual(['during\n', 'during\n', 'during\n']);
    // The CLI from `bun add -g` owns these files, because its update runs Bun.
    expect(run(process.execPath)).toEqual(['before\n', 'before\n', null]);
  }));

  test('a rollback keeps a host path whose backup is missing and reports it', () => withHome((env) => {
    const path = installProfileStatePath(env);
    writePath(path, 'after\n');
    const transaction = beginInstallHostTransaction([path], env);
    rmSync(transaction.snapshots[0]!.backup_path!);
    expect(() => rollbackInstallHostTransaction(transaction)).toThrow('is missing');
    expect(readFileSync(path, 'utf-8')).toBe('after\n');
  }));

  test('runtime snapshots restore rh files; the gate undoes host writes and keeps unrecorded edits', () => withHome(env => {
    writeManagedHostSurfaces(env);
    const adapter = join(env.HOME!, '.codex/hooks.json'), statePath = installStateFixturePath(env), lock = skillLock(env);
    writePath(statePath, '{"previous":"state"}\n'); writePath(lock, '{"previous":"lock"}\n');
    const source = join(env.HOME!, 'staging'); writePath(join(source, 'SKILL.md'), '# managed\n');
    const transaction = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    expect(transaction.snapshots.map(entry => entry.path)).not.toContain(adapter);
    expect(transaction.snapshots.map(entry => entry.path)).not.toContain(lock);
    writeFileSync(adapter, '{"user":"edit"}\n'); writeFileSync(statePath, '{"next":"state"}\n'); writeFileSync(lock, '{"next":"lock"}\n');
    const created = join(env.HOME!, '.codex/skills/repo-harness-product');
    openHostConfigGate({ env }).writePaths([{ path: created, owner: 'product', entry: { type: 'directory', source } }], { transaction: transaction.backup_root });
    rollbackInstallHostTransaction(transaction);
    expect(readFileSync(adapter, 'utf8')).toBe('{"user":"edit"}\n');
    expect(readFileSync(statePath, 'utf8')).toBe('{"previous":"state"}\n');
    expect(readFileSync(lock, 'utf8')).toBe('{"next":"lock"}\n');
    expect(existsSync(created)).toBe(false);
  }));

  test('a host transaction rollback restores config.toml, the file that its link names, and the ledger together', () => {
    for (const row of [{ linked: false, recorded: false }, { linked: true, recorded: false }, { linked: true, recorded: true }]) withHome((env) => {
      const name = JSON.stringify(row);
      const config = join(env.HOME!, '.codex', 'config.toml');
      const target = row.linked ? join(env.HOME!, 'dotfiles', 'config.toml') : config;
      const { ledger } = hostConfigPaths(env);
      writePath(target, 'model = "user"\n');
      if (row.linked) { mkdirSync(dirname(config), { recursive: true }); symlinkSync(target, config); }
      const configure = (label: string, kind: 'add' | 'refresh' = 'add') => openHostConfigGate({ env }).apply([{ path: config, fragments: [{
        owner: 'core', selector: 'default_mode_request_user_input', kind, strategy: tomlFragment, value: `default_mode_request_user_input = true # ${label}\n`,
      }] }]);
      if (row.recorded) configure('old');
      const observe = () => ({ text: readFileSync(target, 'utf-8'), ledger: existsSync(ledger) ? readFileSync(ledger, 'utf-8') : null, linked: lstatSync(config).isSymbolicLink() });
      const before = observe();
      const transaction = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
      expect(configure('new', row.recorded ? 'refresh' : 'add').written, name).toEqual([target]);
      rollbackInstallHostTransaction(transaction);
      expect(observe(), name).toEqual(before);
    });
  });

  test('failed install compensates earlier host writes and never commits state', () => withHome((env) => {
    const bin = join(env.HOME!, 'fake-bin');
    mkdirSync(bin, { recursive: true });
    writeShellExecutableFixture(env.HOME!, join(bin, 'bun'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.2.0; exit 0; fi\nexit 0\n');
    writeShellExecutableFixture(env.HOME!, join(bin, 'bunx'), '#!/bin/sh\nmkdir -p "$XDG_STATE_HOME/skills"\nprintf "{\\"partial\\":true}\\n" > "$XDG_STATE_HOME/skills/.skill-lock.json"\nexit 19\n');
    const adapter = join(env.HOME!, '.codex', 'hooks.json');
    mkdirSync(join(env.HOME!, '.codex'), { recursive: true });
    const before = '{"theme":"user-owned"}\n';
    writeFileSync(adapter, before);
    const failed = spawnSync(process.execPath, [CLI, 'install', '--target', 'codex', '--json'], {
      cwd: ROOT,
      env: {
        ...env,
        PATH: `${bin}:/bin:/usr/bin`,
        REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun'),
      },
      encoding: 'utf-8',
    });
    expect(failed.status).not.toBe(0);
    expect(readFileSync(adapter, 'utf-8')).toBe(before);
    expect(existsSync(join(env.HOME!, '.codex', 'skills', 'repo-harness'))).toBe(false);
    expect(existsSync(skillLock(env))).toBe(false);
    expect(readInstallState(env)).toBeNull();
  }), 30_000);

  test('failed install restores the provider lock under XDG_STATE_HOME', () => withHome((env) => {
    const bin = join(env.HOME!, 'fake-bin');
    mkdirSync(bin, { recursive: true });
    writeShellExecutableFixture(env.HOME!, join(bin, 'bun'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.4.0; exit 0; fi\nexit 0\n');
    writeShellExecutableFixture(env.HOME!, join(bin, 'bunx'), '#!/bin/sh\nprintf "{\\"skills\\":{\\"user-skill\\":{},\\"mermaid\\":{}}}\\n" > "$XDG_STATE_HOME/skills/.skill-lock.json"\nexit 19\n');
    const stateHome = join(env.HOME!, 'custom-state');
    const lock = join(stateHome, 'skills', '.skill-lock.json');
    const before = '{"skills":{"user-skill":{}}}\n';
    writePath(lock, before);
    const failed = spawnSync(process.execPath, [CLI, 'install', '--target', 'codex', '--json'], {
      cwd: ROOT,
      env: { ...env, PATH: `${bin}:/bin:/usr/bin`, XDG_STATE_HOME: stateHome, REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun') },
      encoding: 'utf-8',
    });
    expect(failed.status).not.toBe(0);
    expect(readFileSync(lock, 'utf-8')).toBe(before);
    expect(existsSync(join(env.HOME!, '.agents', '.skill-lock.json'))).toBe(false);
  }), 30_000);

  test('retireWazaHostSurfaces and previewWazaHostConfigRetirement enforce the I2 5-state matrix, target scoping, rollback, and symlink fail-closed safety', () => {
    // State 1 (absent rule files): never created, recorded missing entry is released, unrecorded absent is a no-op.
    withHome((env) => {
      const home = env.HOME!;
      const tx = join(home, 'tx-absent');
      mkdirSync(tx, { recursive: true });
      expect(previewWazaHostConfigRetirement(env, 'both')).toEqual({ items: [], unplanned: [] });
      expect(retireWazaHostSurfaces(env, tx, 'both')).toEqual([]);
      for (const root of ['.claude', '.codex', '.agents']) {
        expect(existsSync(join(home, root, 'rules'))).toBe(false);
      }

      const missingRule = join(home, '.claude', 'rules', 'anti-patterns.md');
      openHostConfigGate({ env }).writePaths([{ path: missingRule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# anti\n') } }]);
      rmSync(missingRule);
      expect(previewWazaHostConfigRetirement(env, 'claude').items).toEqual([
        { path: pathRecordKey(env, missingRule), selector: 'waza-rule', action: 'record' },
      ]);
      expect(retireWazaHostSurfaces(env, tx, 'claude')).toEqual([
        { path: pathRecordKey(env, missingRule), action: 'released' },
      ]);
      expect(existsSync(missingRule)).toBe(false);
      expect(readLedger(hostConfigPaths(env)).paths[pathRecordKey(env, missingRule)]).toBeUndefined();
      // Second call is a clean no-op.
      expect(retireWazaHostSurfaces(env, tx, 'both')).toEqual([]);
    });

    // State 2 (unchanged rh-recorded rule files): scoped to target (claude / codex / antigravity / both), ledger cleared, second call no-op.
    withHome((env) => {
      const home = env.HOME!;
      const claudeRule = join(home, '.claude', 'rules', 'anti-patterns.md');
      const codexRule = join(home, '.codex', 'rules', 'chinese.md');
      const stagedRule = join(home, '.agents', 'rules', 'english.md');
      openHostConfigGate({ env }).writePaths([
        { path: claudeRule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# anti\n') } },
        { path: codexRule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# zh\n') } },
        { path: stagedRule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# en\n') } },
      ]);
      const tx = join(home, 'tx-scoped');
      mkdirSync(tx, { recursive: true });

      // --target antigravity deletes no rule files.
      expect(previewWazaHostConfigRetirement(env, 'antigravity')).toEqual({ items: [], unplanned: [] });
      expect(retireWazaHostSurfaces(env, tx, 'antigravity')).toEqual([]);
      expect([existsSync(claudeRule), existsSync(codexRule), existsSync(stagedRule)]).toEqual([true, true, true]);

      // --target claude deletes only ~/.claude/rules/*; codex and staged stay untouched.
      expect(previewWazaHostConfigRetirement(env, 'claude').items).toEqual([
        { path: pathRecordKey(env, claudeRule), selector: 'waza-rule', action: 'remove' },
      ]);
      expect(retireWazaHostSurfaces(env, tx, 'claude')).toEqual([
        { path: pathRecordKey(env, claudeRule), action: 'removed' },
      ]);
      expect([existsSync(claudeRule), existsSync(codexRule), existsSync(stagedRule)]).toEqual([false, true, true]);

      // --target codex deletes only ~/.codex/rules/*; staged stays untouched.
      expect(retireWazaHostSurfaces(env, tx, 'codex')).toEqual([
        { path: pathRecordKey(env, codexRule), action: 'removed' },
      ]);
      expect([existsSync(codexRule), existsSync(stagedRule)]).toEqual([false, true]);

      // --target both cleans remaining ~/.agents/rules/*; second call is a no-op.
      expect(retireWazaHostSurfaces(env, tx, 'both')).toEqual([
        { path: pathRecordKey(env, stagedRule), action: 'removed' },
      ]);
      expect(existsSync(stagedRule)).toBe(false);
      expect(Object.keys(readLedger(hostConfigPaths(env)).paths)).toEqual([]);
      expect(retireWazaHostSurfaces(env, tx, 'both')).toEqual([]);
    });

    // State 3 (user-edited recorded rule files): bytes preserved untouched, dry-run previews host_config_user_value_kept, created claim released.
    withHome((env) => {
      const home = env.HOME!;
      const rule = join(home, '.claude', 'rules', 'durable-context.md');
      openHostConfigGate({ env }).writePaths([{ path: rule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# managed\n') } }]);
      const userEdited = '# user custom durable-context rule\n';
      writeFileSync(rule, userEdited);
      const key = pathRecordKey(env, rule);

      expect(previewWazaHostConfigRetirement(env, 'claude').items).toEqual([
        { path: key, selector: 'waza-rule', action: 'host_config_user_value_kept' },
      ]);
      const tx = join(home, 'tx-edited');
      mkdirSync(tx, { recursive: true });
      const entries = retireWazaHostSurfaces(env, tx, 'claude');
      expect(entries).toEqual([{ path: key, action: 'kept_edited' }]);
      expect(formatRetiredWazaHostSurfaceEntry(entries[0]!)).toContain(`kept_edited ${key}`);
      expect(readFileSync(rule, 'utf8')).toBe(userEdited);
      expect(readLedger(hostConfigPaths(env)).paths[key]).toBeUndefined();
    });

    // State 4 (unrecorded rule files with matching bytes AND recreated same-bytes copy with new inode): untouched on disk.
    withHome((env) => {
      const home = env.HOME!;
      const unrecorded = join(home, '.codex', 'rules', 'anti-patterns.md');
      const recreated = join(home, '.claude', 'rules', 'english.md');
      writePath(unrecorded, '# anti-patterns\n');
      openHostConfigGate({ env }).writePaths([{ path: recreated, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# english\n') } }]);
      // Recreate with identical bytes and a new inode.
      rmSync(recreated);
      writeFileSync(recreated, '# english\n');

      expect(previewWazaHostConfigRetirement(env, 'both').items).toEqual([
        { path: pathRecordKey(env, recreated), selector: 'waza-rule', action: 'host_config_user_value_kept' },
      ]);
      const tx = join(home, 'tx-unrecorded');
      mkdirSync(tx, { recursive: true });
      const entries = retireWazaHostSurfaces(env, tx, 'both');
      expect(entries).toEqual([{ path: pathRecordKey(env, recreated), action: 'kept_edited', code: 'host_config_entry_replaced' }]);
      expect(readFileSync(unrecorded, 'utf8')).toBe('# anti-patterns\n');
      expect(readFileSync(recreated, 'utf8')).toBe('# english\n');
    });

    // State 5 (rollback when rh created rules/ dirs + symlink safety + corrupt ledger fail-closed).
    withHome((env) => {
      const home = env.HOME!;
      const claudeRulesDir = join(home, '.claude', 'rules');
      const claudeRule = join(claudeRulesDir, 'anti-patterns.md');
      const codexRule = join(home, '.codex', 'rules', 'english.md');
      mkdirSync(join(home, '.claude'), { recursive: true });
      mkdirSync(join(home, '.codex'), { recursive: true });
      openHostConfigGate({ env }).writePaths([
        { path: claudeRule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# anti\n') } },
        { path: codexRule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# english\n') } },
      ]);
      expect(readLedger(hostConfigPaths(env)).directories).toContain(pathRecordKey(env, claudeRulesDir));

      // Rollback restores deleted rule files and recreated rh-owned rules/ directories.
      const beforeLedger = readFileSync(hostConfigPaths(env).ledger);
      const tx = beginInstallHostTransaction([hostConfigPaths(env).ledger], env);
      const retired = retireWazaHostSurfaces(env, tx.backup_root, 'both');
      expect(retired.map((e) => e.action)).toEqual(['removed', 'removed']);
      expect(existsSync(claudeRule)).toBe(false);
      expect(existsSync(claudeRulesDir)).toBe(false);
      rollbackInstallHostTransaction(tx);
      expect(readFileSync(claudeRule, 'utf8')).toBe('# anti\n');
      expect(readFileSync(codexRule, 'utf8')).toBe('# english\n');
      expect(readLedger(hostConfigPaths(env)).paths[pathRecordKey(env, claudeRule)]).toBeDefined();
      expect(beforeLedger.length).toBeGreaterThan(0);

      // Leaf symlink at recorded rule path fails closed before deleting any other rule.
      const victim = join(home, 'victim.md');
      writeFileSync(victim, 'victim-bytes\n');
      rmSync(claudeRule);
      symlinkSync(victim, claudeRule);
      const txLink = join(home, 'tx-link');
      mkdirSync(txLink, { recursive: true });
      expect(() => retireWazaHostSurfaces(env, txLink, 'both')).toThrow(HostConfigError);
      expect(readFileSync(victim, 'utf8')).toBe('victim-bytes\n');
      expect(readFileSync(codexRule, 'utf8')).toBe('# english\n');
      expect(previewWazaHostConfigRetirement(env, 'both').unplanned).toContainEqual(expect.objectContaining({ target: 'claude' }));

      // Symlinked rules/ parent directory for a recorded rule fails closed before deleting any rule.
      rmSync(claudeRulesDir, { recursive: true, force: true });
      const victimDir = join(home, 'victim-rules');
      writePath(join(victimDir, 'anti-patterns.md'), 'victim-dir-bytes\n');
      symlinkSync(victimDir, claudeRulesDir, 'dir');
      expect(() => retireWazaHostSurfaces(env, txLink, 'both')).toThrow(HostConfigError);
      expect(readFileSync(join(victimDir, 'anti-patterns.md'), 'utf8')).toBe('victim-dir-bytes\n');
      expect(readFileSync(codexRule, 'utf8')).toBe('# english\n');
      rmSync(claudeRulesDir);

      // Unrecorded symlink under ~/.agents/rules is untouched when no record exists for it.
      const unrecordedLink = join(home, '.agents', 'rules', 'chinese.md');
      mkdirSync(dirname(unrecordedLink), { recursive: true });
      symlinkSync(victim, unrecordedLink);
      const retiredCodexOnly = retireWazaHostSurfaces(env, txLink, 'codex');
      expect(retiredCodexOnly).toEqual([{ path: pathRecordKey(env, codexRule), action: 'removed' }]);
      expect(readlinkSync(unrecordedLink)).toBe(victim);
      expect(readFileSync(victim, 'utf8')).toBe('victim-bytes\n');

      // Corrupt ledger fails closed before any touch.
      writeFileSync(hostConfigPaths(env).ledger, '{corrupt-json');
      expect(() => retireWazaHostSurfaces(env, txLink, 'both')).toThrow(HostConfigError);
      expect(previewWazaHostConfigRetirement(env, 'both').unplanned.length).toBeGreaterThan(0);
    });
  });

  test('retireWazaHostSurfaces releases all 5 Waza skill roots and .skill-lock.json fragments without altering disk bytes, supports rollback, and recovers interrupted rule retirements', () => withHome((base) => {
    const env = withPi(base);
    const home = env.HOME!;
    writeManagedHostSurfaces(env, ALL_WITH_PI);
    installPiPackage(bunGlobalPackageRoot(env)!, true, env);
    applyInstallSelection('all', ALL_WITH_PI, env, new Date('2026-01-01T00:00:00Z'));

    // Seed staged Waza skill dirs + host symlinks across claude, codex, pi (owner: 'pi'), antigravity + .skill-lock.json with Waza & Mermaid.
    const stagedRoots: string[] = [];
    const hostLinks: { path: string; owner: 'core' | 'pi'; target: string }[] = [];
    for (const name of RETIRED_WAZA_SKILL_NAMES) {
      const staged = join(stagedSkillRoot(home), name);
      stagedRoots.push(staged);
      const fixtureSource = join(home, 'waza-fixture-src', name);
      writePath(join(fixtureSource, 'SKILL.md'), `# ${name} skill\n`);
      openHostConfigGate({ env }).writePaths([{ path: staged, owner: 'core', entry: { type: 'directory', source: fixtureSource } }]);
      for (const [dir, owner] of [
        [hostSkillRoot(home, 'claude', env), 'core' as const],
        [hostSkillRoot(home, 'codex', env), 'core' as const],
        [hostSkillRoot(home, 'pi', env), 'pi' as const],
        [antigravitySkillRoot(home), 'core' as const],
      ] as const) {
        const dest = join(dir, name);
        rmSync(dest, { recursive: true, force: true });
        hostLinks.push({ path: dest, owner, target: staged });
      }
    }
    openHostConfigGate({ env }).writePaths(hostLinks.map(({ path, owner, target }) => ({
      path, owner, entry: { type: 'symlink' as const, target },
    })));

    const lockPath = providerSkillLock(home, env).path;
    writePath(lockPath, `${JSON.stringify({ version: 3, skills: { 'user-custom': { source: 'user/repo' } } }, null, 2)}\n`);
    openHostConfigGate({ env }).delegate([
      { path: lockPath, owner: 'core', selectors: [...RETIRED_WAZA_SKILL_NAMES.map((n) => `skills.${n}`), 'skills.mermaid'] },
    ], () => {
      const data = JSON.parse(readFileSync(lockPath, 'utf8'));
      for (const name of RETIRED_WAZA_SKILL_NAMES) data.skills[name] = { source: 'tw93/Waza' };
      data.skills.mermaid = { source: 'BfdCampos/dotfiles' };
      writeFileSync(lockPath, `${JSON.stringify(data, null, 2)}\n`);
    });
    const lockBytesBefore = readFileSync(lockPath);
    const lockKey = pathRecordKey(env, lockPath);

    // Dry-run previews record-only release for all Waza skills and .skill-lock.json fragments without changing disk or ledger.
    const preview = previewWazaHostConfigRetirement(env, 'both');
    expect(preview.unplanned).toEqual([]);
    for (const staged of stagedRoots) {
      expect(preview.items).toContainEqual({ path: pathRecordKey(env, staged), selector: 'waza-skill', action: 'record' });
    }
    for (const { path } of hostLinks) {
      expect(preview.items).toContainEqual({ path: pathRecordKey(env, path), selector: 'waza-skill', action: 'record' });
    }
    for (const name of RETIRED_WAZA_SKILL_NAMES) {
      expect(preview.items).toContainEqual({ path: lockKey, selector: `skills.${name}`, action: 'record' });
    }
    expect(preview.items.some((item) => item.selector === 'skills.mermaid')).toBe(false);

    // Rollback restores all released Waza skill path claims and .skill-lock.json fragments without writing .skill-lock.json on disk.
    const beforeLedgerBytes = readFileSync(hostConfigPaths(env).ledger);
    const rollbackTx = beginInstallHostTransaction([hostConfigPaths(env).ledger], env);
    const rolledEntries = retireWazaHostSurfaces(env, rollbackTx.backup_root, 'both');
    expect(rolledEntries.length).toBeGreaterThan(0);
    expect(readFileSync(lockPath)).toEqual(lockBytesBefore);
    expect(readLedger(hostConfigPaths(env)).fragments.filter((f) => f.file === lockKey).map((f) => f.selector)).toEqual(['skills.mermaid']);
    rollbackInstallHostTransaction(rollbackTx);
    expect(readFileSync(lockPath)).toEqual(lockBytesBefore);
    expect(readFileSync(hostConfigPaths(env).ledger)).toEqual(beforeLedgerBytes);

    // Target-scoped release: --target claude releases only Claude Waza links; codex/pi/antigravity/staged/.skill-lock stay in ledger.
    const commitTx = beginInstallHostTransaction([hostConfigPaths(env).ledger], env);
    retireWazaHostSurfaces(env, commitTx.backup_root, 'claude');
    expect(readLedger(hostConfigPaths(env)).paths[pathRecordKey(env, join(hostSkillRoot(home, 'claude', env), 'think'))]).toBeUndefined();
    expect(readLedger(hostConfigPaths(env)).paths[pathRecordKey(env, join(hostSkillRoot(home, 'codex', env), 'think'))]).toBeDefined();
    expect(readLedger(hostConfigPaths(env)).paths[pathRecordKey(env, join(hostSkillRoot(home, 'pi', env), 'think'))]).toBeDefined();
    expect(readLedger(hostConfigPaths(env)).paths[pathRecordKey(env, join(stagedSkillRoot(home), 'think'))]).toBeDefined();

    // Full release (--target both): releases all remaining Waza skill roots and Waza .skill-lock.json fragments; preserves all disk files/symlinks/lock bytes.
    retireWazaHostSurfaces(env, commitTx.backup_root, 'both');
    commitInstallHostTransaction(commitTx);

    expect(readFileSync(lockPath)).toEqual(lockBytesBefore);
    for (const staged of stagedRoots) {
      expect(readFileSync(join(staged, 'SKILL.md'), 'utf8')).toBe(`# ${basename(staged)} skill\n`);
      expect(readLedger(hostConfigPaths(env)).paths[pathRecordKey(env, staged)]).toBeUndefined();
    }
    for (const { path, target } of hostLinks) {
      expect(readlinkSync(path)).toBe(target);
      expect(readLedger(hostConfigPaths(env)).paths[pathRecordKey(env, path)]).toBeUndefined();
    }
    expect(readLedger(hostConfigPaths(env)).fragments.filter((f) => f.file === lockKey).map((f) => f.selector)).toEqual(['skills.mermaid']);
    const status = installStateStatus(readInstallState(env)!, env);
    expect(status.ownership_unsupported).toEqual([]);
    expect(status.drift.surface_drift).toEqual([]);
    expect(status.drift.status).toBe('consistent');

    // Crash recovery helper cleans an interrupted Waza rule retirement journal cleanly.
    const rule = join(home, '.codex', 'rules', 'anti-patterns.md');
    openHostConfigGate({ env }).writePaths([{ path: rule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# recover\n') } }]);
    const recoverTx = join(home, 'tx-recover');
    mkdirSync(recoverTx, { recursive: true });
    retireWazaHostSurfaces(env, recoverTx, 'codex');
    recoverRetiredWazaRules(env);
    expect(existsSync(rule)).toBe(false);
    expect(readLedger(hostConfigPaths(env)).paths[pathRecordKey(env, rule)]).toBeUndefined();
  }));

  test('retireWazaHostSurfaces rolls back .skill-lock.json FileRecord drop cleanly when Waza were the only lock fragments', () => withHome((env) => {
    const home = env.HOME!;
    const lockPath = providerSkillLock(home, env).path;
    writePath(lockPath, `${JSON.stringify({ version: 3, skills: { 'user-custom': { source: 'user/repo' } } }, null, 2)}\n`);
    openHostConfigGate({ env }).delegate([
      { path: lockPath, owner: 'core', selectors: ['skills.think'] },
    ], () => {
      const data = JSON.parse(readFileSync(lockPath, 'utf8'));
      data.skills.think = { source: 'tw93/Waza' };
      writeFileSync(lockPath, `${JSON.stringify(data, null, 2)}\n`);
    });
    const lockKey = pathRecordKey(env, lockPath);
    const lockBytesBefore = readFileSync(lockPath);
    const ledgerBytesBefore = readFileSync(hostConfigPaths(env).ledger);

    const tx = beginInstallHostTransaction([hostConfigPaths(env).ledger], env);
    const entries = retireWazaHostSurfaces(env, tx.backup_root, 'both');
    expect(entries).toEqual([{ path: lockKey, action: 'released', selectors: ['skills.think'] }]);
    expect(readLedger(hostConfigPaths(env)).files[lockKey]).toBeUndefined();
    expect(readLedger(hostConfigPaths(env)).fragments).toEqual([]);
    expect(readFileSync(lockPath)).toEqual(lockBytesBefore);

    rollbackInstallHostTransaction(tx);
    expect(readFileSync(lockPath)).toEqual(lockBytesBefore);
    expect(readFileSync(hostConfigPaths(env).ledger)).toEqual(ledgerBytesBefore);
    expect(readLedger(hostConfigPaths(env)).files[lockKey]).toBeDefined();
    expect(readLedger(hostConfigPaths(env)).fragments.map((f) => f.selector)).toEqual(['skills.think']);
  }));

  test('the Waza retirement keeps a rule whose ledger record has no identity', () => withHome((env) => {
    const rules = ['.claude', '.codex'].map((host) => join(env.HOME!, host, 'rules', 'anti-patterns.md'));
    openHostConfigGate({ env }).writePaths(rules.map((path) => ({ path, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# anti\n') } })));
    const paths = hostConfigPaths(env);
    const ledger = readLedger(paths);
    // The bridge release leaves a moved record without an identity when the file on disk can be a user's copy.
    writeLedger(paths, { ...ledger, paths: Object.fromEntries(Object.entries(ledger.paths).map(([key, { identity: _identity, ...record }]) => [key, record])) });
    expect(previewWazaHostConfigRetirement(env, 'both').items).toEqual(
      rules.map((path) => ({ path: pathRecordKey(env, path), selector: 'waza-rule', action: 'host_config_user_value_kept' })),
    );
    const transaction = join(env.HOME!, 'tx-retire');
    mkdirSync(transaction, { recursive: true });
    expect(retireWazaHostSurfaces(env, transaction, 'both')).toEqual(
      rules.map((path) => ({ path: pathRecordKey(env, path), action: 'kept_edited', code: 'host_config_identity_missing' })),
    );
    for (const path of rules) expect(readFileSync(path, 'utf8')).toBe('# anti\n');
  }));

  test('retireWazaHostSurfaces rollback restores pre-update ledger claims for edited and missing created Waza skills across all 5 roots and edited/missing created Waza rules without touching disk', () => withHome((base) => {
    const env = withPi(base);
    const home = env.HOME!;
    const gate = openHostConfigGate({ env });
    const editedRule = join(home, '.claude', 'rules', 'anti-patterns.md');
    const missingRule = join(home, '.codex', 'rules', 'english.md');
    const stagedThink = join(stagedSkillRoot(home), 'think');
    const src = join(home, 'waza-src', 'think');
    writePath(join(src, 'SKILL.md'), '# original think\n');
    const claudeThink = join(hostSkillRoot(home, 'claude', env), 'think');
    const codexThink = join(hostSkillRoot(home, 'codex', env), 'think');
    const piThink = join(hostSkillRoot(home, 'pi', env), 'think');
    const agyThink = join(antigravitySkillRoot(home), 'think');
    gate.writePaths([
      { path: editedRule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# managed anti\n') } },
      { path: missingRule, owner: 'core', entry: { type: 'file', bytes: Buffer.from('# managed english\n') } },
      { path: stagedThink, owner: 'core', entry: { type: 'directory', source: src } },
      { path: claudeThink, owner: 'core', entry: { type: 'symlink', target: stagedThink } },
      { path: codexThink, owner: 'core', entry: { type: 'symlink', target: stagedThink } },
      { path: piThink, owner: 'pi', entry: { type: 'symlink', target: stagedThink } },
      { path: agyThink, owner: 'core', entry: { type: 'symlink', target: stagedThink } },
    ]);

    // Drift/remove every created entry before retirement: edited rule, missing rule, edited skills (staged/claude/pi), missing skills (codex/antigravity).
    writeFileSync(editedRule, '# user edited anti\n');
    rmSync(missingRule);
    writeFileSync(join(stagedThink, 'SKILL.md'), '# user edited think\n');
    const customTarget = join(home, 'custom-think');
    writePath(join(customTarget, 'SKILL.md'), '# custom target\n');
    rmSync(claudeThink);
    symlinkSync(customTarget, claudeThink);
    rmSync(piThink);
    symlinkSync(customTarget, piThink);
    rmSync(codexThink);
    rmSync(agyThink);

    const ledgerPath = hostConfigPaths(env).ledger;
    const beforeLedgerBytes = readFileSync(ledgerPath);
    const tx = beginInstallHostTransaction([ledgerPath], env);
    const retired = retireWazaHostSurfaces(env, tx.backup_root, 'both');
    expect(retired.length).toBe(7);
    expect(Object.keys(readLedger(hostConfigPaths(env)).paths)).toEqual([]);

    // Rollback restores all 7 snapshot claims byte-for-byte without altering edited files or recreating missing entries.
    rollbackInstallHostTransaction(tx);
    expect(readFileSync(ledgerPath)).toEqual(beforeLedgerBytes);
    expect(readFileSync(editedRule, 'utf8')).toBe('# user edited anti\n');
    expect(existsSync(missingRule)).toBe(false);
    expect(readFileSync(join(stagedThink, 'SKILL.md'), 'utf8')).toBe('# user edited think\n');
    expect(readlinkSync(claudeThink)).toBe(customTarget);
    expect(readlinkSync(piThink)).toBe(customTarget);
    expect(existsSync(codexThink)).toBe(false);
    expect(existsSync(agyThink)).toBe(false);
  }));

  test('a writer reaches the Pi skill root only when pi is selected', () => {
    const rows = [
      { name: 'pi absent: the old Herdr copy stays the only Pi entry', pi: false, entries: ['herdr'] },
      { name: 'pi selected: Mermaid, cross-review and Herdr project into the Pi root without Waza', pi: true,
        entries: ['herdr', 'mermaid', 'repo-harness-cross-review'] },
    ];
    for (const row of rows) withHome((base) => {
      const env = row.pi ? withPi(base) : base;
      writeManagedHostSurfaces(env, row.pi ? ALL_WITH_PI : ALL_PLUGINS);
      const piMarkerTx = join(env.HOME!, 'tx-pi-markers');
      mkdirSync(piMarkerTx, { recursive: true });
      withHostConfigFileTransaction(piMarkerTx, () => {
        const gate = openHostConfigGate({ env });
        gate.recordCodegraphRetired('codex', '0.40.2', { at: '2026-12-07T10:20:00.000Z' });
        gate.recordCodegraphRetired('claude', '0.40.2', { at: '2026-12-07T10:20:01.000Z' });
      });
      for (const skill of [...WAZA_SKILLS, 'repo-harness-cross-review']) rmSync(join(env.HOME!, '.codex', 'skills', skill), { recursive: true });
      rmSync(join(env.HOME!, '.claude', 'skills', 'repo-harness-herdr-portal'), { recursive: true });
      const bin = join(env.HOME!, 'fake-bin');
      const bunxLog = join(env.HOME!, 'bunx.log');
      mkdirSync(bin, { recursive: true });
      writeShellExecutableFixture(env.HOME!, join(bin, 'bun'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.4.0; fi\nexit 0\n');
      writeShellExecutableFixture(env.HOME!, join(bin, 'bunx'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${bunxLog}"\nmkdir -p "$HOME/.agents/skills/mermaid"\necho "# mermaid" > "$HOME/.agents/skills/mermaid/SKILL.md"\n`);
      // hc answers --version as the real binary does; the install step reads it before --skill.
      const hc = (manual: string) => writeFileSync(join(bin, 'hc'), `#!/bin/sh\n[ "$1" = --version ] && { echo "hc ${HC_MIN_VERSION}"; exit 0; }\nprintf "%s\\n" "# hc manual (herdr-core)" "${manual}" "\\\`\\$HC_TERMINAL_ID\\\` is your address."\n`, { mode: 0o755 });
      const runEnv = { ...env, PATH: `${bin}:${env.PATH}`, REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun') };
      // The 0.25.x Herdr step created the Pi root and its herdr copy; the install then refreshes a newer manual.
      hc('old manual');
      expect(configureRequiredHerdrSkill('both', runEnv).status).toBe('ok');
      hc('new manual');
      const piRoot = hostSkillRoot(env.HOME!, 'pi', env);
      const plugins = (row.pi ? ALL_WITH_PI : ALL_PLUGINS).filter(id => id !== 'operator');
      const run = spawnSync(process.execPath, [CLI, 'install', '--plugins', plugins.join(','), '--target', 'both', '--no-cli', '--no-sync-skill', '--json'], {
        cwd: ROOT, env: runEnv, encoding: 'utf-8',
      });
      expect(run.status, `${row.name}\n${run.stdout}\n${run.stderr}`).toBe(0);
      expect(readFileSync(bunxLog, 'utf8')).not.toContain('tw93/Waza');
      for (const root of ['.agents', '.codex', '.claude']) expect(existsSync(join(env.HOME!, root, 'rules'))).toBe(false);
      expect(readdirSync(piRoot).sort(), row.name).toEqual(row.entries);
      expect(readFileSync(join(piRoot, 'herdr', 'SKILL.md'), 'utf-8'), row.name).toContain(row.pi ? 'new manual' : 'old manual');
      // The strict reader accepts the state. The earlier Herdr copy keeps rh's marker, so a pi selection records it too.
      const recorded = records(env).filter(surface => surface.path.startsWith(`${pathRecordKey(env, piRoot)}/`));
      expect(recorded.map(surface => `${surface.owner}:${basename(surface.path)}`), row.name)
        .toEqual(row.pi ? row.entries.map(name => `pi:${name}`) : []);
    });
  }, 60_000);

  /** withHome plus a fake `hc` and an `rh` link. The Git excludes file stays in the scratch HOME. */
  function withCoreHome(run: (env: NodeJS.ProcessEnv, rh: (...args: string[]) => SpawnSyncReturns<string>) => void, includePi = false): void {
    withHome((scratch) => {
      const base = includePi ? withPi(scratch) : scratch;
      const bin = join(base.HOME!, 'tool-bin');
      writeFakeHc(bin);
      writePath(join(base.HOME!, '.bun', 'bin', 'rh'), '#!/bin/sh\n');
      const env: NodeJS.ProcessEnv = { ...base, XDG_CONFIG_HOME: join(base.HOME!, '.config'), REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun') };
      run(env, (...args) => spawnSync(process.execPath, [CLI, ...args, '--json'], { cwd: env.HOME, env, encoding: 'utf-8' }));
    });
  }
  const CORE_INSTALL = ['install', '--no-plugins', '--target', 'both', '--no-cli', '--no-external-skills'];

  test('install owns the marked Herdr skill copies under core, and uninstall removes them with the emptied skill roots', () => {
    // `earlier copy`: an rh run before this install (a release that recorded no Herdr surface) left marked copies,
    // in both host roots and in the staged root that the Herdr step refreshes when it exists.
    for (const earlierCopy of [false, true]) withCoreHome((env, rh) => {
      const home = env.HOME!;
      if (earlierCopy) {
        expect(configureRequiredHerdrSkill('both', env, undefined, false).status).toBe('ok');
        openHostConfigGate({ env }).writePaths([{ path: join(home, '.agents/skills/herdr'), owner: 'core', entry: { type: 'directory', source: join(home, '.codex/skills/herdr') } }]);
        const herdrMarkerTx = join(home, 'tx-herdr-markers');
        mkdirSync(herdrMarkerTx, { recursive: true });
        withHostConfigFileTransaction(herdrMarkerTx, () => {
          const gate = openHostConfigGate({ env });
          gate.recordCodegraphRetired('codex', '0.40.2', { at: '2026-12-07T10:20:00.000Z' });
          gate.recordCodegraphRetired('claude', '0.40.2', { at: '2026-12-07T10:20:01.000Z' });
        });
      }
      const install = rh(...CORE_INSTALL);
      expect(install.status, `${install.stdout}\n${install.stderr}`).toBe(0);
      const herdr = ['.agents', '.claude', '.codex'].filter(root => earlierCopy || root !== '.agents').map(root => join(home, root, 'skills', 'herdr'));
      expect(records(env).filter(surface => surface.path.endsWith('/herdr')).map(({ owner, path, committed }) => ({ owner, path, committed })), `earlier copy: ${earlierCopy}`)
        .toEqual(herdr.map(path => ({ owner: 'core', path: pathRecordKey(env, path), committed: { type: 'directory', sha256: hashManagedTree(path) } })));
      const uninstall = rh('uninstall');
      expect(uninstall.status, `${uninstall.stdout}\n${uninstall.stderr}`).toBe(0);
      expect(JSON.parse(uninstall.stdout).lines.at(-1)).toBe('[uninstall] complete');
      for (const root of ['.claude', '.codex']) expect(existsSync(join(home, root, 'skills')), `${root} earlier copy: ${earlierCopy}`).toBe(false);
      expect(existsSync(join(home, '.agents', 'skills', 'herdr'))).toBe(false);
    });
  }, 120_000);

  test('a user entry in a Herdr copy ends rh ownership, before or after the first receipt, and uninstall keeps it', () => {
    const rows = [
      { name: 'notes.md before the first install', afterReceipt: false, change: (dir: string) => writeFileSync(join(dir, 'notes.md'), '# my notes\n') },
      { name: 'notes.md after the first install', afterReceipt: true, change: (dir: string) => writeFileSync(join(dir, 'notes.md'), '# my notes\n') },
      { name: 'an empty directory after the first install', afterReceipt: true, change: (dir: string) => mkdirSync(join(dir, 'drafts')) },
      { name: 'a marker directory with user data', afterReceipt: true, change: (dir: string) => { rmSync(join(dir, '.repo-harness-owner.json')); writePath(join(dir, '.repo-harness-owner.json', 'keep.txt'), 'mine\n'); } },
    ];
    for (const row of rows) withCoreHome((env, rh) => {
      const user = join(env.HOME!, '.claude', 'skills', 'herdr');
      if (row.afterReceipt) expect(rh(...CORE_INSTALL).status, row.name).toBe(0);
      else {
        expect(configureRequiredHerdrSkill('both', env, undefined, false).status).toBe('ok');
        const herdrMarkerTx = join(env.HOME!, 'tx-herdr-user-markers');
        mkdirSync(herdrMarkerTx, { recursive: true });
        withHostConfigFileTransaction(herdrMarkerTx, () => {
          const gate = openHostConfigGate({ env });
          gate.recordCodegraphRetired('codex', '0.40.2', { at: '2026-12-07T10:20:00.000Z' });
          gate.recordCodegraphRetired('claude', '0.40.2', { at: '2026-12-07T10:20:01.000Z' });
        });
      }
      row.change(user);
      const before = readdirSync(user, { recursive: true }).map(String).sort();
      const install = rh(...CORE_INSTALL);
      expect(install.status, `${row.name}\n${install.stdout}\n${install.stderr}`).not.toBe(0);
      expect(ownedPath(env, user), row.name).not.toBeNull();
      expect(pathRecordIsCurrent(pathRecordKey(env, user), ownedPath(env, user)!), row.name).toBe(false);
      rh('uninstall');
      expect(readdirSync(user, { recursive: true }).map(String).sort(), row.name).toEqual(before);
    });
  }, 240_000);

  test('a later Herdr write keeps the receipt current, so uninstall removes the rewritten copies', () => withCoreHome((env, rh) => {
    expect(rh(...CORE_INSTALL).status).toBe(0);
    // An update path that skips the state write (rh update --no-cli with an unchanged selection) renders a new manual.
    writeFileSync(join(env.HOME!, 'tool-bin', 'hc'), `#!/bin/sh\n[ "$1" = --version ] && { echo "hc ${HC_MIN_VERSION}"; exit 0; }\nprintf "%s\\n" "# hc manual (herdr-core)" "new manual" "\\\`\\$HC_TERMINAL_ID\\\` is your address."\n`, { mode: 0o755 });
    expect(configureRequiredHerdrSkill('both', env, undefined, false).status).toBe('ok');
    expect(readFileSync(join(env.HOME!, '.codex', 'skills', 'herdr', 'SKILL.md'), 'utf-8')).toContain('new manual');
    const uninstall = rh('uninstall');
    expect(JSON.parse(uninstall.stdout).lines.at(-1), uninstall.stdout).toBe('[uninstall] complete');
    for (const root of ['.claude', '.codex']) expect(existsSync(join(env.HOME!, root, 'skills', 'herdr'))).toBe(false);
  }), 120_000);

  test('the Herdr ownership proof does not read a FIFO marker', () => withHome((env) => {
    const dir = join(env.HOME!, 'herdr');
    writePath(join(dir, 'SKILL.md'), '# herdr\n');
    expect(spawnSync('mkfifo', [join(dir, '.repo-harness-owner.json')]).status).toBe(0);
    expect(ownedSkillIsIntact(dir)).toBe(false);
  }));

  test('a relative XDG_STATE_HOME fails before the install takes its runtime lock', () => withHome((env) => {
    const failed = spawnSync(process.execPath, [CLI, 'install', '--no-plugins', '--json'], { cwd: env.HOME, env: { ...env, XDG_STATE_HOME: 'state' }, encoding: 'utf-8' });
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain('XDG_STATE_HOME must be an absolute path: state');
    expect(existsSync(join(env.HOME!, '.repo-harness'))).toBe(false);
  }));

  test('a relative XDG_STATE_HOME fails before the update takes its runtime lock', () => withHome((env) => {
    const failed = spawnSync(process.execPath, [CLI, 'update', '--json'], { cwd: ROOT, env: { ...env, XDG_STATE_HOME: 'state' }, encoding: 'utf-8' });
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain('XDG_STATE_HOME must be an absolute path: state');
    expect(existsSync(join(env.HOME!, '.repo-harness'))).toBe(false);
  }));

  test('committing a host transaction only discards its backups', () => withHome((env) => {
    const path = installProfileStatePath(env);
    writePath(path, 'before');
    const transaction = beginInstallHostTransaction([path], env);
    writeFileSync(path, 'after');
    commitInstallHostTransaction(transaction);
    expect(readFileSync(path, 'utf-8')).toBe('after');
    expect(existsSync(transaction.backup_root)).toBe(false);
  }));

  test('dropping plugins from all removes only their owned surfaces and sections, and records nothing of them', () => {
    // Each plugin alone, `install --plugins product` (five at once), and CodeGraph sections that a user wrote before the install.
    const rows: readonly { readonly keep: readonly PluginId[]; readonly userSections?: true }[] = [
      ...ALL_PLUGINS.map(dropped => ({ keep: ALL_PLUGINS.filter(id => id !== dropped) })),
      { keep: ['product'] },
      { keep: ALL_PLUGINS.filter(id => id !== 'architecture'), userSections: true },
    ];
    for (const { keep, userSections } of rows) withHome((env) => {
      const name = `keep ${keep.join(',')}${userSections ? ', user sections' : ''}`;
      const codexConfig = join(env.HOME!, '.codex', 'config.toml');
      const claudeJson = join(env.HOME!, '.claude.json');
      const claudeSettings = join(env.HOME!, '.claude', 'settings.json');
      const codexUser = 'default_mode_request_user_input = true\n\n[profiles.user]\nmodel = "user-model"\n';
      const codexTable = '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp"]\n';
      // User-owned CodeGraph sections beside user content stay untouched by selection switches.
      const codegraphServer = { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'], alwaysLoad: true };
      const claudeUser = { userSetting: true, mcpServers: { 'user-server': { type: 'stdio', command: 'user-mcp' } } };
      const writeConfigs = () => {
        const gate = openHostConfigGate({ env });
        writePath(codexConfig, `${codexUser}${codexTable}`);
        const allow = userSections ? ['Bash(ls)', 'mcp__codegraph__*'] : ['Bash(ls)'];
        writePath(claudeJson, `${JSON.stringify(userSections ? { ...claudeUser, mcpServers: { ...claudeUser.mcpServers, codegraph: codegraphServer } } : claudeUser, null, 2)}\n`);
        writePath(claudeSettings, `${JSON.stringify({ hooks: buildManagedHooks('claude', env), permissions: { allow }, allowedTools: ['Read'] }, null, 2)}\n`);
        if (userSections) return;
        gate.apply([{ path: claudeJson, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: codegraphServer }] }]);
        gate.apply([{ path: claudeSettings, fragments: [{ owner: 'architecture', selector: 'permissions.allow[mcp__codegraph__*]', kind: 'add', strategy: jsonFragment, value: 'mcp__codegraph__*' }] }]);
      };
      const hasCodegraph = (path: string): boolean => path === claudeJson
        ? JSON.parse(readFileSync(path, 'utf-8')).mcpServers?.codegraph !== undefined
        : (JSON.parse(readFileSync(path, 'utf-8')).permissions?.allow ?? []).includes('mcp__codegraph__*');
      if (userSections) writeConfigs();
      const first = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
      writeManagedHostSurfaces(env, ALL_PLUGINS);
      if (!userSections) writeConfigs();
      const lock = skillLock(env);
      stageSkill(env, join(env.HOME!, '.agents', 'skills', 'repo-harness-cross-review'), 'cross-review', '# owned staging skill\n', first.backup_root, { path: lock, content: `${JSON.stringify({ version: 3, skills: {
        'repo-harness-cross-review': { source: 'repo-harness' },
        'user-skill': { source: 'user/repo' },
      } }, null, 2)}\n` });
      applyInstallSelection('all', ALL_PLUGINS, env, new Date('2026-01-01T00:00:00Z'), first);
      commitInstallHostTransaction(first);
      const archctx = join(env.HOME!, '.bun', 'bin', 'archctx');
      expect(ownedPath(env, archctx), name).toBeNull();
      const allRecords = records(env);
      const owners = new Set(allRecords.map(({ owner }) => owner));
      for (const owner of ['core', ...HOST_FILE_PLUGINS]) expect(owners.has(owner as PluginId), owner).toBe(true);
      // The host configuration files are in the gate's file records, never whole-path records.
      const configFiles = [codexConfig, claudeJson, claudeSettings, join(env.HOME!, '.codex', 'hooks.json')];
      expect(configFiles.filter(path => ownedPath(env, path) !== null), name).toEqual([]);

      const second = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
      const removed = prepareInstallSelectionSwitch(keep, env, second.backup_root, 'local');
      applyInstallSelection(keep, keep, env, new Date('2026-01-02T00:00:00Z'), second);
      commitInstallHostTransaction(second);
      expect(existsSync(archctx), name).toBe(true);

      const state = readInstallState(env)!;
      expect(state.selection, name).toEqual(keep);
      expect(records(env).filter(({ owner }) => !ownerEnabled(owner as SurfaceOwner, keep)), name).toEqual([]);
      // A shared configuration file is never owned as a whole file.
      expect(configFiles.filter(path => ownedPath(env, path) !== null), name).toEqual([]);
      const droppedSurfaces = allRecords.filter(({ owner }) => !ownerEnabled(owner as SurfaceOwner, keep));
      expect([...new Set(removed)].sort(), name).toEqual([...new Set(droppedSurfaces.map(({ path }) => path))].sort());
      for (const surface of droppedSurfaces) expect(existsSync(surface.path), `${name}: ${surface.path}`).toBe(false);
      for (const { path } of allRecords.filter(({ owner }) => ownerEnabled(owner as SurfaceOwner, keep))) expect(existsSync(path), `${name}: ${path}`).toBe(true);
      // Selection switch no longer removes CodeGraph host fragments (one-shot retirement lives strictly in `rh update`).
      for (const path of [claudeJson, claudeSettings]) expect(hasCodegraph(path), `${name}: ${path}`).toBe(true);
      expect(readFileSync(codexConfig, 'utf-8'), name).toBe(`${codexUser}${codexTable}`);
      expect(JSON.parse(readFileSync(claudeJson, 'utf-8')), name).toMatchObject({ userSetting: true, mcpServers: { 'user-server': { command: 'user-mcp' } } });
      const settings = JSON.parse(readFileSync(claudeSettings, 'utf-8'));
      expect([settings.permissions.allow.includes('Bash(ls)'), settings.allowedTools, settings.hooks], name).toEqual([true, ['Read'], buildManagedHooks('claude', env)]);
      const lockState = JSON.parse(readFileSync(lock, 'utf-8'));
      expect(lockState.skills['user-skill'], name).toEqual({ source: 'user/repo' });
      expect(lockState.skills['repo-harness-cross-review'] !== undefined, name).toBe(keep.includes('cross-review'));
      expect(installStateStatus(state, env).drift.status, name).toBe('consistent');
    });
  }, 60_000);

  test('CodeGraph retirement gate passes marked hosts without intact records, preserves user-edited entries, and fails closed per host on missing markers, intact records, or uninspectable files', () => {
    const seedCodexCodegraph = (env: NodeJS.ProcessEnv, path: string, table: string, prefix = 'model = "user"\n') => {
      writePath(path, `${prefix}${table}`);
      openHostConfigGate({ env }).adopt(path, {
        backup: null,
        externalChange: false,
        fragments: [{ owner: 'architecture', selector: 'mcp_servers.codegraph', kind: 'add', inserted: table }],
      });
    };
    const seedAntigravityCodegraph = (env: NodeJS.ProcessEnv, path: string, userOriginal = '{"mcpServers":{"personal":{"command":"my-tool"}}}\n') => {
      const edit = jsonFragment.apply(userOriginal, 'mcpServers.codegraph', { command: 'codegraph', args: ['serve', '--mcp'] });
      const seeded = userOriginal.slice(0, edit.at) + edit.inserted + userOriginal.slice(edit.at + edit.removed.length);
      const range = jsonFragment.locate(seeded, 'mcpServers.codegraph')!;
      writePath(path, seeded);
      openHostConfigGate({ env }).adopt(path, {
        backup: null,
        externalChange: false,
        fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', inserted: seeded.slice(range.start, range.end) }],
      });
    };
    const markHosts = (env: NodeJS.ProcessEnv, hosts: readonly ('codex' | 'claude' | 'antigravity')[]) => {
      const tx = join(env.HOME!, 'tx-mark');
      mkdirSync(tx, { recursive: true });
      withHostConfigFileTransaction(tx, () => {
        const gate = openHostConfigGate({ env });
        for (const host of hosts) gate.recordCodegraphRetired(host, '0.40.2', { at: '2026-12-07T10:20:00.000Z' });
      });
    };

    // 1. Marked hosts with no CodeGraph records pass; unmarked recorded host fails closed with host name and working 0.40.2 recovery command, scoped per target.
    withHome((env) => {
      const home = env.HOME!;
      const codexSkill = join(home, '.codex', 'skills', 'repo-harness-product');
      const claudeSkill = join(home, '.claude', 'skills', 'repo-harness-product');
      const agySkill = join(home, '.gemini', 'config', 'skills', 'repo-harness-product');
      seedPathRecords(env, {
        [pathRecordKey(env, agySkill)]: { owner: 'product', host: 'antigravity', kind: 'created', baseline: { state: 'unknown' }, committed: { type: 'symlink', target: '/pkg/product' } },
      });
      // Antigravity-only without install-state.json names antigravity and uses `--target antigravity`.
      expect(() => assertCodegraphRetirementGate(env, 'antigravity')).toThrow(
        /CodeGraph host-config retirement is incomplete for host \(antigravity\).*bun add -g repo-harness@0\.40\.2 --no-cache && rh update --target antigravity/,
      );

      // Adapter-only codex without install-state.json uses `rh install --no-cli && rh update --version 0.40.2`.
      seedPathRecords(env, {
        [pathRecordKey(env, agySkill)]: { owner: 'product', host: 'antigravity', kind: 'created', baseline: { state: 'unknown' }, committed: { type: 'symlink', target: '/pkg/product' } },
        [pathRecordKey(env, codexSkill)]: { owner: 'product', host: 'codex', kind: 'created', baseline: { state: 'unknown' }, committed: { type: 'symlink', target: '/pkg/product' } },
        [pathRecordKey(env, claudeSkill)]: { owner: 'product', host: 'claude', kind: 'created', baseline: { state: 'unknown' }, committed: { type: 'symlink', target: '/pkg/product' } },
      });
      expect(() => assertCodegraphRetirementGate(env, 'codex')).toThrow(
        /for host \(codex\).*bun add -g repo-harness@0\.40\.2 --no-cache && rh install --no-cli && rh update --version 0\.40\.2/,
      );

      // With install-state.json present, recovery uses `rh update --version 0.40.2`.
      recordPluginSelection(env, ['product']);
      markHosts(env, ['codex']);
      const ledgerBefore = readFileSync(hostConfigPaths(env).ledger);
      expect(() => assertCodegraphRetirementGate(env, 'codex')).not.toThrow();
      expect(() => assertCodegraphRetirementGate(env, 'claude')).toThrow(
        /for host \(claude\).*bun add -g repo-harness@0\.40\.2 --no-cache && rh update --version 0\.40\.2/,
      );
      expect(() => assertCodegraphRetirementGate(env, 'both')).toThrow(
        /for hosts \(claude, antigravity\).*bun add -g repo-harness@0\.40\.2 --no-cache && rh update --version 0\.40\.2/,
      );
      expect(readFileSync(hostConfigPaths(env).ledger)).toEqual(ledgerBefore);

      markHosts(env, ['claude', 'antigravity']);
      expect(() => assertCodegraphRetirementGate(env, 'both')).not.toThrow();
      expect(() => assertCodegraphRetirementGate(env, 'antigravity')).not.toThrow();
    });

    // 2. Marked host with an intact recorded CodeGraph entry fails closed (regression when an older release re-adds it while marker stays); user-edited entry (including appended TOML key) passes.
    withHome((env) => {
      const home = env.HOME!;
      recordPluginSelection(env, ['architecture']);
      const codexConfig = join(home, '.codex', 'config.toml');
      const claudeJson = join(home, '.claude.json');
      const claudeSettings = join(home, '.claude', 'settings.json');
      const antigravityMcp = antigravityMcpConfigPath(env);
      const codexTable = '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp"]\n';
      seedCodexCodegraph(env, codexConfig, codexTable);
      writePath(claudeJson, '{"numStartups":1}\n');
      writePath(claudeSettings, '{"permissions":{"allow":["Bash(ls)"]}}\n');
      openHostConfigGate({ env }).apply([
        { path: claudeJson, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] },
        { path: claudeSettings, fragments: [{ owner: 'architecture', selector: 'permissions.allow[mcp__codegraph__*]', kind: 'add', strategy: jsonFragment, value: 'mcp__codegraph__*' }] },
      ]);
      seedAntigravityCodegraph(env, antigravityMcp);
      markHosts(env, ['codex', 'claude', 'antigravity']);

      const beforeCodex = readFileSync(codexConfig);
      const beforeClaudeJson = readFileSync(claudeJson);
      const beforeClaudeSettings = readFileSync(claudeSettings);
      const beforeAntigravity = readFileSync(antigravityMcp);

      expect(() => assertCodegraphRetirementGate(env, 'codex')).toThrow(/for host \(codex\).*intact rh-recorded CodeGraph entry.*0\.40\.2/);
      expect(() => assertCodegraphRetirementGate(env, 'claude')).toThrow(/for host \(claude\).*intact rh-recorded CodeGraph entry.*0\.40\.2/);
      expect(() => assertCodegraphRetirementGate(env, 'antigravity')).toThrow(/for host \(antigravity\).*intact rh-recorded CodeGraph entry.*0\.40\.2/);
      expect([readFileSync(codexConfig), readFileSync(claudeJson), readFileSync(claudeSettings), readFileSync(antigravityMcp)])
        .toEqual([beforeCodex, beforeClaudeJson, beforeClaudeSettings, beforeAntigravity]);

      // User-edited entries pass: appending a key inside [mcp_servers.codegraph] changes the table span and must NOT false-positive as intact.
      const editedCodex = `model = "user"\n${codexTable}env = { LOG_LEVEL = "debug" }\n`;
      const editedClaudeJson = '{"numStartups":1,"mcpServers":{"codegraph":{"command":"/custom/codegraph"}}}\n';
      const editedClaudeSettings = '{"permissions":{"allow":["Bash(ls)","mcp__codegraph__custom"]}}\n';
      const editedAntigravity = '{"mcpServers":{"personal":{"command":"my-tool"},"codegraph":{"command":"/custom/codegraph"}}}\n';
      writeFileSync(codexConfig, editedCodex);
      writeFileSync(claudeJson, editedClaudeJson);
      writeFileSync(claudeSettings, editedClaudeSettings);
      writeFileSync(antigravityMcp, editedAntigravity);

      expect(() => assertCodegraphRetirementGate(env, 'both')).not.toThrow();
      expect(inspectHostCodegraphRetirement(env, hostConfigPaths(env), readLedger(hostConfigPaths(env)), 'both').issues).toEqual([]);
      expect([readFileSync(codexConfig, 'utf8'), readFileSync(claudeJson, 'utf8'), readFileSync(claudeSettings, 'utf8'), readFileSync(antigravityMcp, 'utf8')])
        .toEqual([editedCodex, editedClaudeJson, editedClaudeSettings, editedAntigravity]);
    });

    // 3. Marked host with uninspectable CodeGraph files (malformed TOML/JSON with fake secret, ambiguous spelling, dangling symlink, Antigravity symlink) fails closed without quoting secrets.
    withHome((env) => {
      const home = env.HOME!;
      recordPluginSelection(env, ['architecture']);
      const codexConfig = join(home, '.codex', 'config.toml');
      const claudeJson = join(home, '.claude.json');
      const antigravityMcp = antigravityMcpConfigPath(env);
      seedCodexCodegraph(env, codexConfig, '[mcp_servers.codegraph]\ncommand = "codegraph"\n');
      const targetClaude = join(home, 'dotfiles', 'claude.json');
      writePath(targetClaude, '{"numStartups":1}\n');
      if (process.platform !== 'win32') symlinkSync(targetClaude, claudeJson);
      else writePath(claudeJson, '{"numStartups":1}\n');
      openHostConfigGate({ env }).apply([
        { path: claudeJson, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] },
      ]);
      seedAntigravityCodegraph(env, antigravityMcp);
      markHosts(env, ['codex', 'claude', 'antigravity']);

      writeFileSync(codexConfig, 'k = sk-FAKE-SECRET-12345\n');
      try {
        assertCodegraphRetirementGate(env, 'codex');
        expect.unreachable('expected malformed codex config to fail closed');
      } catch (error) {
        expect(String(error)).toContain('for host (codex)');
        expect(String(error)).toContain('0.40.2');
        expect(String(error)).not.toContain('sk-FAKE');
      }

      if (process.platform !== 'win32') {
        rmSync(targetClaude);
        expect(() => assertCodegraphRetirementGate(env, 'claude')).toThrow(/for host \(claude\).*dangling symlink.*0\.40\.2/);

        const outsideMcp = join(home, 'outside-mcp.json');
        writePath(outsideMcp, readFileSync(antigravityMcp, 'utf8'));
        rmSync(antigravityMcp);
        symlinkSync(outsideMcp, antigravityMcp);
        expect(() => assertCodegraphRetirementGate(env, 'antigravity')).toThrow(/for host \(antigravity\).*0\.40\.2/);
      }
    });

    // 4. Symlinked ~/.claude.json -> ~/dotfiles/mcp_config.json stays classified as claude (never antigravity); absent/dangling recorded ~/.claude.json surfaces restore guidance.
    withHome((env) => {
      const home = env.HOME!;
      recordPluginSelection(env, ['architecture']);
      expect(runtimeCodegraphGateHosts('codex')).toEqual(['codex', 'claude']);
      expect(runtimeCodegraphGateHosts('claude')).toEqual(['codex', 'claude']);
      expect(runtimeCodegraphGateHosts('antigravity')).toEqual(['antigravity']);
      expect(adapterCodegraphGateHosts('codex')).toEqual(['codex']);
      expect(adapterCodegraphGateHosts('both')).toEqual(['codex', 'claude']);
      const claudeJson = join(home, '.claude.json');
      const aliasTarget = join(home, 'dotfiles', 'mcp_config.json');
      writePath(aliasTarget, '{"numStartups":1}\n');
      if (process.platform !== 'win32') symlinkSync(aliasTarget, claudeJson);
      else writePath(claudeJson, '{"numStartups":1}\n');
      openHostConfigGate({ env }).apply([
        { path: claudeJson, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] },
      ]);
      // Antigravity has no records, so gating antigravity passes while claude fails naming claude.
      expect(() => assertCodegraphRetirementGate(env, 'antigravity')).not.toThrow();
      expect(() => assertCodegraphRetirementGate(env, 'claude')).toThrow(/for host \(claude\)/);

      // Unlinked ~/.claude.json alias directs rh config restore <recorded target> before rh update --version 0.40.2.
      rmSync(claudeJson);
      expect(() => assertCodegraphRetirementGate(env, 'claude')).toThrow(/rh config restore .*&& rh update --version 0\.40\.2/);

      if (process.platform !== 'win32') {
        // Dangling symlink pointing to deleted target directs repairing/removing the symlink and rh config restore before bridge update.
        rmSync(aliasTarget);
        symlinkSync(aliasTarget, claudeJson);
        expect(() => assertCodegraphRetirementGate(env, 'claude')).toThrow(/repair or remove the dangling symlink.*rh config restore .*&& rh update --version 0\.40\.2/);
      }
    });

    withHome((env) => {
      const home = env.HOME!;
      // The cloud profile waives the missing marker of a host without a CodeGraph record.
      openHostConfigGate({ env }).apply([{ path: join(home, '.claude', 'settings.json'),
        fragments: [{ owner: 'core', selector: 'statusLine', kind: 'add', strategy: jsonFragment, value: { type: 'command', command: 'echo hi' } }] }]);
      expect(() => assertCodegraphRetirementGate(env, 'claude')).toThrow(/for host \(claude\).*0\.40\.2/);
      expect(() => assertCodegraphRetirementGate(env, 'claude', { profile: 'cloud' })).not.toThrow();
      // Even on cloud profile, a recorded CodeGraph fragment disables the missing-marker waiver and fails closed.
      const claudeJson = join(home, '.claude.json');
      writePath(claudeJson, '{"numStartups":1}\n');
      openHostConfigGate({ env }).apply([
        { path: claudeJson, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] },
      ]);
      expect(() => assertCodegraphRetirementGate(env, 'claude', { profile: 'cloud' })).toThrow(/for host \(claude\).*missing retirement marker codegraph_retired\.claude.*0\.40\.2/);
    });

    // Cloud-profile install with a recorded Codex CodeGraph fragment and absent ~/.codex/config.toml fails closed before any write.
    withHome((env) => {
      const home = env.HOME!;
      const codexConfig = join(home, '.codex', 'config.toml');
      seedCodexCodegraph(env, codexConfig, '[mcp_servers.codegraph]\ncommand = "codegraph"\n');
      rmSync(codexConfig);
      const ledgerPath = hostConfigPaths(env).ledger;
      const ledgerBefore = readFileSync(ledgerPath);
      const result = spawnSync(process.execPath, [CLI, 'install', '--target', 'claude', '--profile', 'cloud', '--no-cli'], {
        cwd: ROOT,
        env,
        encoding: 'utf8',
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/for host \(codex\).*missing retirement marker codegraph_retired\.codex.*rh config restore .*0\.40\.2/);
      expect(readFileSync(ledgerPath)).toEqual(ledgerBefore);
      expect(existsSync(installProfileStatePath(env))).toBe(false);
      expect(existsSync(join(home, '.claude'))).toBe(false);
    });

    // 5. Partial adapter commit marks the committed fresh host and leaves an uncommitted host unmarked.
    withHome((env) => {
      const home = env.HOME!;
      const codexHooks = join(home, '.codex', 'hooks.json');
      writePath(codexHooks, '{}\n');
      const tx = join(home, 'tx-partial-adapter');
      mkdirSync(tx, { recursive: true });
      withHostConfigFileTransaction(tx, () => {
        openHostConfigGate({ env }).apply([{
          path: codexHooks,
          fragments: [{ owner: 'core', selector: 'hooks.Stop[default]', kind: 'add', strategy: jsonFragment, value: buildManagedHooks('codex', env).Stop![0] }],
        }]);
        recordFreshHostCodegraphMarkers(env, adapterCodegraphGateHosts('both'));
      });
      const ledger = readLedger(hostConfigPaths(env));
      expect(ledger.codegraph_retired?.codex).toBeDefined();
      expect(ledger.codegraph_retired?.claude).toBeUndefined();
      expect(() => assertCodegraphRetirementGate(env, adapterCodegraphGateHosts('both'))).not.toThrow();
    });
  });

  test('a CodeGraph binary of the user is never an install path of rh', () => withHome((env) => {
    const launcher = join(env.BUN_INSTALL!, 'bin', 'codegraph');
    const pkgDir = join(env.BUN_INSTALL!, 'install', 'global', 'node_modules', '@colbymchenry', 'codegraph');
    writePath(launcher, '#!/bin/sh\necho user-codegraph\n');
    writePath(join(pkgDir, 'package.json'), '{"name":"@colbymchenry/codegraph"}\n');
    expect(ownerForInstallPath(launcher, env)).toBeNull();
    expect(installProfileHostMutationPaths(env)).not.toContain(launcher);
    expect(installProfileTransactionPaths(env)).not.toContain(pkgDir);
  }));

  test('a switch that drops a staged skill names a skills lock that is not valid JSON, keeps it and never quotes it', () => withHome((env) => {
    const first = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    writeManagedHostSurfaces(env, ALL_PLUGINS);
    stageSkill(env, join(env.HOME!, '.agents', 'skills', 'repo-harness-cross-review'), 'cross-review', '# owned staging skill\n', first.backup_root,
      { path: skillLock(env), content: `${JSON.stringify({ skills: { 'repo-harness-cross-review': {} } }, null, 2)}\n` });
    applyInstallSelection('all', ALL_PLUGINS, env, new Date('2026-01-01T00:00:00Z'), first);
    commitInstallHostTransaction(first);
    // JSON.parse quotes an identifier-shaped token of the file (I1, #3164).
    writePath(skillLock(env), '{"skills": sk_FAKE_SECRET_12345}');
    const written: string[] = [];
    const stderr = spyOn(process.stderr, 'write').mockImplementation((line) => { written.push(String(line)); return true; });
    try { prepareInstallSelectionSwitch(ALL_PLUGINS.filter(id => id !== 'cross-review'), env, join(env.HOME!, 'transaction'), 'local'); }
    finally { stderr.mockRestore(); }
    // The record stays, so a later switch or uninstall can still take the entry out.
    expect([written.some((line) => line.includes('sk_FAKE')), readFileSync(skillLock(env), 'utf-8'), openHostConfigGate({ env }).recorded(skillLock(env)).map((record) => record.selector)])
      .toEqual([false, '{"skills": sk_FAKE_SECRET_12345}', ['skills.repo-harness-cross-review']]);
  }));

  test('a selection switch skips and reports a path record outside its host root or on no install surface, and keeps the user files', () => withHome((env) => {
    const content = 'must survive';
    const external = join(env.HOME!, 'user-owned.txt');
    const personal = join(env.HOME!, '.codex', 'rules', 'personal.md');
    const foreign = join(env.HOME!, '.claude', 'skills', 'foreign-skill');
    for (const path of [external, personal, join(foreign, 'SKILL.md')]) writePath(path, content);
    writePath(installStateFixturePath(env), `${JSON.stringify(seededState(ALL_PLUGINS, 'all'), null, 2)}\n`);
    const record = (host: 'claude' | 'codex', committed: PathRecord['committed']): PathRecord => ({ owner: 'product', host, kind: 'created', baseline: { state: 'unknown' }, committed });
    const file = { type: 'file', sha256: `sha256:${createHash('sha256').update(content).digest('hex')}` } as const;
    seedPathRecords(env, {
      [pathRecordKey(env, external)]: record('claude', file),
      [pathRecordKey(env, personal)]: record('codex', file),
      [pathRecordKey(env, foreign)]: record('claude', { type: 'directory', sha256: hashManagedTree(foreign) }),
    });

    const status = installStateStatus(readInstallState(env)!, env);
    expect({ outside: status.ownership_outside_root, unsupported: [...status.ownership_unsupported].sort() })
      .toEqual({ outside: [pathRecordKey(env, external)], unsupported: [pathRecordKey(env, foreign), pathRecordKey(env, personal)].sort() });
    expect(prepareInstallSelectionSwitch([], env, join(env.HOME!, 'transaction'), 'local')).toEqual([]);
    // The next record write drops the records and keeps the files.
    seedPathRecords(env, readPathRecords(env));
    expect(readPathRecordSet(env)).toEqual({ records: {}, outside: [], unsupported: [] });
    expect([external, personal, join(foreign, 'SKILL.md')].map((path) => readFileSync(path, 'utf-8'))).toEqual([content, content, content]);
    // The hook selection read uses the read model only; the installer commands own the surface check (#1680).
    expect(readRecordedSelection(env)).toEqual({ status: 'recorded', selection: 'all', plugins: ALL_PLUGINS, profile: 'local' });
  }));

  test('the plugin guards of a recorded all print update, because an explicit list would end all', () => withHome((env) => {
    recordPluginSelection(env, ['product'], 'all');
    const selection = readRecordedSelection(env);
    expect(selection).toEqual({ status: 'recorded', selection: 'all', plugins: ['product'], profile: 'local' });
    // scripts/lib/architecture-plugin.sh prints this report.
    expect(architectureSelectionReport(selection)).toEqual({ status: 'not-selected', message: 'the architecture plugin is not selected; run: rh update' });
    for (const [id, command] of [['operator', 'operator'], ['peer-runtime', 'herdr']] as const) {
      expect(() => assertPluginCommandSelected(selection, id, command, env))
        .toThrow(`install_plugin_unavailable: rh ${command} needs the ${id} plugin: the ${id} plugin is not selected; run: rh update`);
    }
  }));

  test('the cloud profile stops each local-only command before its action and runs the rest', () => withHome((env) => {
    const program = buildProgram();
    const resolveCommand = (path: string) => {
      let current = program;
      for (const segment of path.split(' ')) {
        const next = current.commands.find(child => child.name() === segment);
        if (!next) throw new Error(`missing registered command: ${path}`);
        current = next;
      }
      return current;
    };
    for (const path of ['seats council', 'board dispatch', 'board attention start', 'autopilot status', 'review collect', 'quota', 'herdr notify start', 'worktrees runtime', 'worktrees notify-merged', 'operator serve']) {
      const command = resolveCommand(path);
      expect(() => assertCommandRunsInEnvironment('cloud', command), path).toThrow(RemoteOnlyCommandError);
      expect(() => assertCommandRunsInEnvironment('local', command), path).not.toThrow();
      expect(() => assertCommandRunsInEnvironment(null, command), path).not.toThrow();
    }
    for (const path of ['board merge', 'board post', 'board read', 'review publish', 'worktrees start', 'install', 'doctor', 'security scan']) {
      expect(() => assertCommandRunsInEnvironment('cloud', resolveCommand(path)), path).not.toThrow();
    }
    writePath(installStateFixturePath(env), `${JSON.stringify({ ...seededState(['architecture', 'product'], ['architecture', 'product']), profile: 'cloud' })}\n`);
    const refused = spawnSync(process.execPath, [CLI, 'board', 'dispatch', '--parent', '1'], { cwd: ROOT, encoding: 'utf-8', env });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('remote_only: rh board dispatch needs Herdr seats or local accounts, which the cloud install profile does not install; run it on a local host with Herdr, for example through Remote Control');
    // The remote-only stop runs before the peer-runtime plugin guard, so it names the real cause.
    const herdr = spawnSync(process.execPath, [CLI, 'herdr', 'notify', 'start'], { cwd: ROOT, encoding: 'utf-8', env });
    expect(herdr.status).toBe(1);
    expect(herdr.stderr).toContain('remote_only: rh herdr notify start');
    expect(herdr.stderr).not.toContain('install_plugin_unavailable');
  }), 30_000);

  test('the selection read without HOME is unreadable and fails each guard closed; USERPROFILE stands in for an absent HOME', () => withHome((env) => {
    recordPluginSelection(env, ['product'], 'all');
    const { HOME: home, ...rest } = env;
    // The test preload sets USERPROFILE to the temp HOME, so "neither" clears it explicitly.
    const neither = { ...rest, USERPROFILE: undefined };
    const selection = readRecordedSelection(neither);
    expect(selection).toMatchObject({ status: 'unreadable', error: { code: 'install_state_home_missing', message: 'HOME is required and must be an absolute path' } });
    expect(() => assertPluginCommandSelected(selection, 'operator', 'operator', neither)).toThrow('HOME is required and must be an absolute path');
    expect(readRecordedSelection({ ...rest, USERPROFILE: home })).toEqual({ status: 'recorded', selection: 'all', plugins: ['product'], profile: 'local' });
  }));

  test('update resolves the recorded selection on this host', () => {
    interface Row {
      readonly name: string;
      readonly selection: PluginSelection;
      readonly recorded: readonly PluginId[];
      /** pi on PATH while the state is seeded, and during the update. */
      readonly pi: readonly [boolean, boolean];
      readonly options?: Partial<GlobalRuntimeOptions>;
      readonly ran: readonly PluginId[];
      readonly lines?: readonly string[];
      /** Null: the state bytes stay as they were. */
      readonly committed: readonly PluginId[] | null;
    }
    const keptCommand = `rh install --plugins ${ALL_PLUGINS.join(',')}`;
    const rows: readonly Row[] = [
      {
        name: 'all, pi appears: update installs and records pi', selection: 'all', recorded: ALL_PLUGINS, pi: [false, true], ran: ALL_WITH_PI,
        committed: ALL_WITH_PI,
      },
      { name: 'explicit list, pi appears: the list does not grow', selection: ALL_PLUGINS, recorded: ALL_PLUGINS, pi: [false, true], ran: ALL_PLUGINS, committed: null },
      {
        name: 'explicit list without command plugins: one repair keeps the list and adds them', selection: ['architecture', 'product'], recorded: ['architecture', 'product'], pi: [false, false], ran: ['architecture', 'product'],
        lines: ['[plugins] not selected operator, peer-runtime: an explicit list does not grow; to add them, run: rh install --plugins architecture,operator,peer-runtime,product'], committed: null,
      },
      {
        name: 'explicit list without peer-runtime: the repair adds it', selection: ['operator'], recorded: ['operator'], pi: [false, false], ran: ['operator'],
        lines: ['[plugins] not selected peer-runtime: an explicit list does not grow; to add them, run: rh install --plugins operator,peer-runtime'], committed: null,
      },
      {
        name: 'all, recorded pi disappears: kept with its line', selection: 'all', recorded: ALL_WITH_PI, pi: [true, false], ran: ALL_PLUGINS,
        lines: [`[plugins] kept pi: pi is not on PATH; update keeps the recorded plugin; to remove it, run: ${keptCommand}`], committed: null,
      },
      {
        name: 'all, pi appears in a partial refresh: not added', selection: 'all', recorded: ALL_PLUGINS, pi: [false, true], options: { syncSkill: false }, ran: ALL_PLUGINS,
        lines: ['[plugins] not added pi in a partial refresh; run: rh update'], committed: null,
      },
    ];
    for (const row of rows) withHome((base) => {
      const seedEnv = row.pi[0] ? withPi(base) : base;
      const env = row.pi[1] ? withPi(base) : base;
      writeManagedHostSurfaces(seedEnv, row.recorded);
      const updateMarkerTx = join(seedEnv.HOME!, 'tx-update-markers');
      mkdirSync(updateMarkerTx, { recursive: true });
      withHostConfigFileTransaction(updateMarkerTx, () => {
        const gate = openHostConfigGate({ env: seedEnv });
        gate.recordCodegraphRetired('codex', '0.40.2', { at: '2026-12-07T10:20:00.000Z' });
        gate.recordCodegraphRetired('claude', '0.40.2', { at: '2026-12-07T10:20:01.000Z' });
      });
      const source = bunGlobalPackageRoot(seedEnv)!;
      const seededPi = row.recorded.includes('pi') ? [installPiPackage(source, true, seedEnv)] : [];
      expect(seededPi.every(step => step.created), row.name).toBe(true);
      applyInstallSelection(row.selection, row.recorded, seedEnv, new Date('2026-11-01T00:00:00Z'));
      const statePath = installProfileStatePath(env);
      const before = readFileSync(statePath);
      const ran: PluginId[][] = [];
      const result = runTransactionalRuntimeRefresh({ env, cwd: env.HOME, target: 'both', ...row.options }, (options): GlobalRuntimeResult => {
        ran.push([...options.plugins!]);
        return { exitCode: 0, steps: [installPiPackage(source, options.plugins!.includes('pi'), options.env!)], lines: [], stdout: '', stderr: '' };
      });
      expect({ name: row.name, exitCode: result.exitCode, ran }).toEqual({ name: row.name, exitCode: 0, ran: [[...row.ran]] });
      for (const line of row.lines ?? []) expect(result.lines.some(entry => entry.startsWith(line)), `${row.name}: ${line}`).toBe(true);
      const notSelected = (lines: readonly string[]) => lines.filter(line => line.startsWith('[plugins] not selected'));
      expect(notSelected(result.lines), row.name).toEqual(notSelected(row.lines ?? []));
      if (row.committed === null) {
        expect(readFileSync(statePath), row.name).toEqual(before);
        return;
      }
      const state = readInstallState(env)!;
      expect([state.selection, enabledPlugins(state), enabledPlugins(state.previous!)], row.name)
        .toEqual([row.selection, [...row.committed], [...row.recorded]]);
      expect(ownedPiPackages(env), row.name).toEqual([source]);
    });
  }, 60_000);

  test('a failed candidate preparation puts back the ledger bytes of its parent, and a rollback needs an owned transaction', () => withHome((env) => {
    const settings = join(env.HOME!, '.claude', 'settings.json');
    writePath(settings, '{"statusLine":{"type":"command","command":"echo hi"}}\n');
    const adopt = () => openHostConfigGate({ env }).adopt(settings, { backup: null, externalChange: false,
      fragments: [{ owner: 'core', selector: 'statusLine', kind: 'add', inserted: '"statusLine":{"type":"command","command":"echo hi"}' }] });
    const { ledger } = hostConfigPaths(env);
    const fail = () => prepareInParentTransaction(env, () => { adopt(); throw new Error('preparation stopped'); });
    expect(fail).toThrow('preparation stopped');
    expect(existsSync(ledger)).toBe(false);
    openHostConfigGate({ env }).writePaths([{ path: join(env.HOME!, '.codex', 'agents', 'explorer.toml'), owner: 'core', entry: { type: 'file', bytes: Buffer.from('rh') } }]);
    const before = readFileSync(ledger);
    expect(fail).toThrow('preparation stopped');
    expect(readFileSync(ledger)).toEqual(before);
    expect(() => rollbackRuntimeHostConfig(mkdtempSync(join(env.HOME!, 'install-')), env)).toThrow('runtime transaction has no valid owner');
    expect(readFileSync(ledger)).toEqual(before);
  }));

  test('after a candidate handoff the parent leaves the install state to the candidate', () => withHome((env) => {
    writeManagedHostSurfaces(env, ALL_PLUGINS);
    const markerTx = join(env.HOME!, 'tx-handoff-markers');
    mkdirSync(markerTx, { recursive: true });
    withHostConfigFileTransaction(markerTx, () => {
      const gate = openHostConfigGate({ env });
      gate.recordCodegraphRetired('codex', '0.40.2', { at: '2026-12-07T10:20:00.000Z' });
      gate.recordCodegraphRetired('claude', '0.40.2', { at: '2026-12-07T10:20:01.000Z' });
    });
    applyInstallSelection('all', ALL_PLUGINS, env);
    const statePath = installStateFixturePath(env);
    // A newer candidate records a plugin that this version does not know.
    const candidateState = `${JSON.stringify({ ...seededState(ALL_PLUGINS, 'all'), plugins: [...versions(ALL_PLUGINS).plugins, { id: 'future-plugin', version: versions([]).core.version }] })}\n`;
    const result = runTransactionalRuntimeRefresh({ env, cwd: env.HOME, target: 'both' }, (): GlobalRuntimeResult => {
      writeFileSync(statePath, candidateState);
      return { exitCode: 0, steps: [{ step: CANDIDATE_RECONCILE_STEP, status: 'ok' }], lines: [], stdout: '', stderr: '' };
    });
    expect(result.exitCode).toBe(0);
    expect(readFileSync(statePath, 'utf-8')).toBe(candidateState);
  }));

  test('update with no install state fails with install_state_missing before setup', () => withHome((env) => {
    let setupRan = false;
    expect(installStateCode(() => runTransactionalRuntimeRefresh({ env, cwd: env.HOME, updateMode: true }, () => {
      setupRan = true;
      throw new Error('unreachable');
    }))).toBe('install_state_missing');
    expect(setupRan).toBe(false);
    expect(existsSync(installProfileStatePath(env))).toBe(false);
  }));

  test('a verified fleet run adopts pristine agents so a fleet projection change upgrades past a user-managed agent', () => withHome((env) => {
    const home = env.HOME!;
    writeManagedHostSurfaces(env, ALL_PLUGINS);
    rmSync(join(home, '.codex', 'agents'), { recursive: true, force: true });
    const packageRoot = join(home, 'fleet-package');
    const script = join(packageRoot, 'scripts', 'install-agent-fleet.sh');
    mkdirSync(join(packageRoot, 'scripts'), { recursive: true });
    cpSync(join(ROOT, 'scripts', 'install-agent-fleet.sh'), script);
    cpSync(join(ROOT, 'agents', 'fleet'), join(packageRoot, 'agents', 'fleet'), { recursive: true });
    symlinkSync(join(ROOT, 'src'), join(packageRoot, 'src'), 'dir');
    const runFleet = (...args: string[]) => spawnSync('bash', [script, ...args], { cwd: ROOT, encoding: 'utf-8', env });
    expect(runFleet().status).toBe(0);

    const custom = join(home, '.codex', 'agents', 'explorer.toml');
    const customContent = readFileSync(custom, 'utf-8').replace('model = "gpt-6.3-astra"', 'model = "gpt-6.1-sol"');
    writeFileSync(custom, customContent);
    expect(runFleet('--accept-user-managed').status).toBe(0);

    const pristine = join(home, '.codex', 'agents', 'deep-reasoner.toml');
    applyInstallSelection('all', ALL_PLUGINS, env);
    // The fleet records its own writes through the gate.
    expect(ownedPath(env, pristine)?.kind).toBe('created');
    expect(ownedPath(env, custom)?.kind).toBe('user_managed');

    // Update paths record into the existing records without re-applying the selection.
    expect(runFleet().status).toBe(0);
    const recorded = readInstallState(env)!;
    const created = () => records(env).filter(({ kind }) => kind === 'created').map(({ path }) => path).sort();
    const recordedPaths = created();
    expect(recordedPaths).toContain(pathRecordKey(env, pristine));
    expect(recordedPaths).toContain(pathRecordKey(env, join(home, '.claude', 'agents', 'explorer.md')));
    expect(recordedPaths).not.toContain(pathRecordKey(env, custom));
    expect(ownedPath(env, custom)?.kind).toBe('user_managed');
    expect(installStateStatus(recorded, env).drift.status).toBe('consistent');

    // A selection commit cannot grant ownership to fleet files that have no record.
    const beforeBootstrap = readPathRecords(env);
    rmSync(installStateFixturePath(env));
    seedPathRecords(env, Object.fromEntries(Object.entries(beforeBootstrap).filter(([key, record]) => !key.includes('/agents/') || record.kind === 'user_managed')));
    applyInstallSelection('all', ALL_PLUGINS, env);
    expect(ownedPath(env, pristine)).toBeNull();
    expect(runFleet().status).toBe(0);
    expect(ownedPath(env, pristine)).toBeNull();
    seedPathRecords(env, beforeBootstrap);
    expect(ownedPath(env, custom)?.kind).toBe('user_managed');

    for (const agent of MANAGED_AGENTS) {
      const source = join(packageRoot, 'agents', 'fleet', `${agent}.md`);
      writeFileSync(source, `${readFileSync(source, 'utf-8')}\nUpdated role instruction.\n`);
    }
    const upgraded = runFleet();
    expect(upgraded.status).toBe(0);
    expect(upgraded.stdout).toContain('[fleet] codex/deep-reasoner.toml: installed');
    expect(upgraded.stdout).toContain('[fleet] codex/explorer.toml: user-managed');
    expect(readFileSync(pristine, 'utf-8')).toContain('Updated role instruction.');
    expect(readFileSync(custom, 'utf-8')).toBe(customContent);
  }), 60_000);

  test('dropping a plugin preserves a user-owned staging skill registry when only host links are transaction-owned', () => withHome((env) => {
    writeManagedHostSurfaces(env, ALL_PLUGINS);
    const names = ['repo-harness-cross-review', 'reverse-skill-router'];
    for (const name of names) writePath(join(env.HOME!, '.agents', 'skills', name, 'SKILL.md'), `# ${name}\n`);
    const lock = skillLock(env);
    writePath(lock, `${JSON.stringify({ version: 3, skills: {
      'repo-harness-cross-review': { source: 'user/cross-review' },
      'reverse-skill-router': { source: 'user/reverse' },
    } }, null, 2)}\n`);

    const first = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    for (const name of names) {
      const destination = join(env.HOME!, '.codex', 'skills', name);
      if (name === 'reverse-skill-router') symlinkSync(join(env.HOME!, '.agents', 'skills', name), destination);
      else openHostConfigGate({ env }).writePaths([{ path: destination, owner: 'cross-review', entry: { type: 'symlink', target: join(env.HOME!, '.agents/skills', name) } }], { transaction: first.backup_root });
    }
    applyInstallSelection('all', ALL_PLUGINS, env, new Date('2026-01-01T00:00:00Z'), first);
    commitInstallHostTransaction(first);
    expect(ownedPath(env, join(env.HOME!, '.codex', 'skills', 'repo-harness-cross-review'))?.owner).toBe('cross-review');
    expect(records(env).some(({ path }) => path.includes('/reverse-skill-router'))).toBe(false);

    const second = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    prepareInstallSelectionSwitch([], env, second.backup_root, 'local');
    applyInstallSelection([], [], env, new Date('2026-01-02T00:00:00Z'), second);
    commitInstallHostTransaction(second);

    expect(existsSync(join(env.HOME!, '.codex', 'skills', 'repo-harness-cross-review'))).toBe(false);
    expect(existsSync(join(env.HOME!, '.agents', 'skills', 'repo-harness-cross-review', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(env.HOME!, '.codex', 'skills', 'reverse-skill-router', 'SKILL.md'))).toBe(true);
    expect(JSON.parse(readFileSync(lock, 'utf-8')).skills).toEqual({
      'repo-harness-cross-review': { source: 'user/cross-review' },
      'reverse-skill-router': { source: 'user/reverse' },
    });
  }));

  test.skipIf(process.platform !== 'darwin').each([false, true])('a device number that changed at a reboot does not keep an unchanged retired skill (linked skill root: %s), and a rollback puts it back', (linked) => withHome((env) => {
    const link = join(env.HOME!, '.claude', 'skills', 'obsidian-memory');
    if (linked) {
      const dotfiles = join(env.HOME!, 'dotfiles');
      mkdirSync(dotfiles);
      mkdirSync(dirname(dirname(link)), { recursive: true });
      symlinkSync(dotfiles, dirname(link), 'dir');
    }
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(env.HOME!, link, 'dir');
    const key = pathRecordKey(env, link);
    const [device, ...rest] = observeEntryIdentity(link)!.split(':');
    seedPathRecords(env, { [key]: {
      owner: 'strategy-memory', host: 'claude', kind: 'created', baseline: { state: 'unknown' },
      committed: { type: 'symlink', target: env.HOME! }, identity: [Number(device) + 1, ...rest].join(':'),
    } });
    const tx = beginInstallHostTransaction([hostConfigPaths(env).ledger], env);
    expect(retirePluginSkills(env, tx.backup_root).map((entry) => entry.action)).toEqual(['removed']);
    expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
    rollbackInstallHostTransaction(tx);
    expect(readlinkSync(link)).toBe(env.HOME!);
    expect(ownedPath(env, link)?.owner).toBe('strategy-memory');
  }));

  test('skill sync does not adopt a retired Pi link that the user recreated with the same target, so the cleanup keeps it', () => withHome((env) => {
    const link = join(hostSkillRoot(env.HOME!, 'pi', env), 'obsidian-memory');
    const target = join(env.HOME!, 'gone', 'obsidian-memory');
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(target, link, 'dir');
    seedPathRecords(env, { [pathRecordKey(env, link)]: {
      owner: 'pi', host: 'pi', kind: 'created', baseline: { state: 'unknown' }, committed: { type: 'symlink', target }, identity: observeEntryIdentity(link)!,
    } });
    renameSync(link, join(env.HOME!, 'previous-link'));
    symlinkSync(target, link, 'dir');
    expect(planSkillSync(['pi'], env).declared.map((entry) => entry.path)).not.toContain(link);
    const tx = beginInstallHostTransaction([hostConfigPaths(env).ledger], env);
    expect(retirePluginSkills(env, tx.backup_root).map((entry) => entry.action)).toEqual(['kept_edited']);
    expect(readlinkSync(link)).toBe(target);
    commitInstallHostTransaction(tx);
  }));

  test('retired plugin skills go when unchanged, stay when edited, and never stop a selection switch', () => withHome((env) => {
    writeManagedHostSurfaces(env, []);
    applyInstallSelection([], [], env, new Date('2026-01-01T00:00:00Z'));
    const obsidianDir = join(env.HOME!, '.codex', 'skills', 'obsidian-memory');
    const colabTarget = join(env.HOME!, 'old-colab-gpu-runner');
    const colabLink = join(env.HOME!, '.claude', 'skills', 'colab-gpu-runner');
    const stagedMd = join(env.HOME!, '.agents', 'skills', 'obsidian-markdown');
    writePath(join(obsidianDir, 'SKILL.md'), '# obsidian-memory\n');
    writePath(join(colabTarget, 'SKILL.md'), '# colab-gpu-runner\n');
    mkdirSync(dirname(colabLink), { recursive: true });
    symlinkSync(colabTarget, colabLink, 'dir');
    writePath(join(stagedMd, 'SKILL.md'), '# obsidian-markdown\n');
    const piLink = join(hostSkillRoot(env.HOME!, 'pi', env), 'obsidian-memory');
    mkdirSync(dirname(piLink), { recursive: true });
    // The package that held the target is already replaced, so the link is broken.
    symlinkSync(join(env.HOME!, 'gone', 'obsidian-memory'), piLink, 'dir');
    const edited = join(env.HOME!, '.claude', 'skills', 'obsidian-cli');
    writePath(join(edited, 'SKILL.md'), '# obsidian-cli\n');
    const editedHash = hashManagedTree(edited);
    writePath(join(edited, 'SKILL.md'), '# my edit\n');
    const unrelated = join(env.HOME!, '.codex', 'skills', 'unrelated-skill');
    seedPathRecords(env, {
      ...readPathRecords(env),
      [pathRecordKey(env, obsidianDir)]: {
        owner: 'strategy-memory', host: 'codex', kind: 'created', baseline: { state: 'unknown' },
        committed: { type: 'directory', sha256: hashManagedTree(obsidianDir) },
      },
      [pathRecordKey(env, colabLink)]: {
        owner: 'colab', host: 'claude', kind: 'created', baseline: { state: 'unknown' },
        committed: { type: 'symlink', target: colabTarget },
      },
      [pathRecordKey(env, stagedMd)]: {
        owner: 'strategy-memory', host: 'staged', kind: 'created', baseline: { state: 'unknown' },
        committed: { type: 'directory', sha256: hashManagedTree(stagedMd) },
      },
      [pathRecordKey(env, piLink)]: {
        owner: 'pi', host: 'pi', kind: 'created', baseline: { state: 'unknown' },
        committed: { type: 'symlink', target: join(env.HOME!, 'gone', 'obsidian-memory') },
      },
      [pathRecordKey(env, edited)]: {
        owner: 'strategy-memory', host: 'claude', kind: 'created', baseline: { state: 'unknown' },
        committed: { type: 'directory', sha256: editedHash },
      },
      [pathRecordKey(env, unrelated)]: {
        owner: 'strategy-memory', host: 'codex', kind: 'created', baseline: { state: 'unknown' },
        committed: { type: 'directory', sha256: 'sha256:' + '0'.repeat(64) },
      },
    });
    expect(readPathRecordSet(env).unsupported).toEqual([pathRecordKey(env, unrelated)]);

    const tx = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    prepareInstallSelectionSwitch([], env, tx.backup_root, 'local');
    expect(existsSync(obsidianDir)).toBe(true);
    const actions = new Map(retirePluginSkills(env, tx.backup_root).map((entry) => [entry.path, entry.action]));
    expect(actions.get(pathRecordKey(env, edited))).toBe('kept_edited');
    // A repeat that finds only the kept copy does not write the ledger again.
    const ledgerFile = observeEntryIdentity(hostConfigPaths(env).ledger);
    expect(retirePluginSkills(env, tx.backup_root).map((entry) => entry.action)).toEqual(['kept_edited']);
    expect(observeEntryIdentity(hostConfigPaths(env).ledger)).toBe(ledgerFile);
    expect([obsidianDir, colabLink, stagedMd, piLink].map((path) => actions.get(pathRecordKey(env, path)))).toEqual(['removed', 'removed', 'removed', 'removed']);
    applyInstallSelection([], [], env, new Date('2026-01-02T00:00:00Z'), tx);
    commitInstallHostTransaction(tx);

    expect(existsSync(obsidianDir)).toBe(false);
    expect(lstatSync(colabLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(stagedMd)).toBe(false);
    expect(lstatSync(piLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(join(edited, 'SKILL.md'), 'utf8')).toBe('# my edit\n');
    expect(ownedPath(env, edited)?.owner).toBe('strategy-memory');
    expect(ownedPath(env, obsidianDir)).toBeNull();
    expect(ownedPath(env, colabLink)).toBeNull();
    expect(ownedPath(env, stagedMd)).toBeNull();
  }));

  test('rolling back a transaction after retirePluginSkills restores staged skill lock entries and preserves edited ones', () => withHome((env) => {
    const stagedMd = join(stagedSkillRoot(env.HOME!), 'obsidian-markdown');
    writePath(join(stagedMd, 'SKILL.md'), '# obsidian-markdown\n');
    const lockPath = skillLock(env);
    writePath(lockPath, `${JSON.stringify({ version: 3, skills: { 'user-skill': { source: 'user/repo' } } }, null, 2)}\n`);
    const gate = openHostConfigGate({ env });
    gate.apply([{
      path: lockPath,
      fragments: [{ owner: 'strategy-memory', selector: 'skills.obsidian-markdown', kind: 'add', strategy: jsonFragment, value: { source: 'kepano/obsidian-skills' } }],
    }]);
    seedPathRecords(env, {
      ...readPathRecords(env),
      [pathRecordKey(env, stagedMd)]: {
        owner: 'strategy-memory', host: 'staged', kind: 'created', baseline: { state: 'unknown' },
        committed: { type: 'directory', sha256: hashManagedTree(stagedMd) },
      },
    });
    const lockBefore = readFileSync(lockPath, 'utf8');
    const fragmentsBefore = gate.recorded(lockPath);

    const tx = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    withHostConfigFileTransaction(tx.backup_root, () => {
      expect(retirePluginSkills(env, tx.backup_root).map((entry) => entry.action)).toEqual(['removed']);
    });
    expect(existsSync(stagedMd)).toBe(false);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).skills).toEqual({ 'user-skill': { source: 'user/repo' } });
    expect(gate.recorded(lockPath)).toEqual([]);

    rollbackInstallHostTransaction(tx);
    expect(readFileSync(join(stagedMd, 'SKILL.md'), 'utf8')).toBe('# obsidian-markdown\n');
    expect(ownedPath(env, stagedMd)?.owner).toBe('strategy-memory');
    expect(readFileSync(lockPath, 'utf8')).toBe(lockBefore);
    expect(gate.recorded(lockPath)).toEqual(fragmentsBefore);

    // An edited staged lock entry stays untouched across retirement and rollback.
    const editedLock = `${JSON.stringify({ version: 3, skills: { 'user-skill': { source: 'user/repo' }, 'obsidian-markdown': { source: 'user/fork' } } }, null, 2)}\n`;
    writeFileSync(lockPath, editedLock);
    const txEdited = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    withHostConfigFileTransaction(txEdited.backup_root, () => {
      expect(retirePluginSkills(env, txEdited.backup_root).map((entry) => entry.action)).toEqual(['removed']);
    });
    expect(readFileSync(lockPath, 'utf8')).toBe(editedLock);
    rollbackInstallHostTransaction(txEdited);
    expect(readFileSync(join(stagedMd, 'SKILL.md'), 'utf8')).toBe('# obsidian-markdown\n');
    expect(readFileSync(lockPath, 'utf8')).toBe(editedLock);
    expect(gate.recorded(lockPath)).toEqual(fragmentsBefore);
  }));

  // Every other multi-call selection test in this file drops plugins or
  // reapplies the same selection; this one goes from core only to all.
  test('a selection upgrade adds ownership for newly selected plugins without disturbing prior ones', () => withHome((env) => {
    writeManagedHostSurfaces(env);
    const core = applyInstallSelection([], [], env, new Date('2026-01-01T00:00:00Z'));
    expect(enabledPlugins(core.state)).toEqual([]);
    expect(installStateStatus(core.state, env).drift.status).toBe('consistent');
    const canonicalSkillBefore = readFileSync(join(env.HOME!, '.codex', 'skills', 'repo-harness', 'src/core/workflow/profile.ts'), 'utf-8');

    // Materialize the plugin skills on top of the still-present core ones,
    // then upgrade in place without a prior removal step.
    for (const id of ALL_PLUGINS) {
      for (const [host, skill] of PLUGIN_SKILLS[id] ?? []) writePath(join(env.HOME!, `.${host}`, 'skills', skill, 'SKILL.md'), '# managed\n');
    }

    const all = applyInstallSelection('all', ALL_PLUGINS, env, new Date('2026-01-02T00:00:00Z'));
    expect(enabledPlugins(all.state)).toEqual([...ALL_PLUGINS]);
    expect(all.plan.current_plugins).toEqual([]);
    expect(all.plan.install).toEqual([...ALL_PLUGINS]);
    expect(all.plan.remove).toEqual([]);
    expect(installStateStatus(all.state, env).drift.status).toBe('consistent');
    expect(existsSync(join(env.HOME!, '.codex', 'agents', 'explorer.toml'))).toBe(true);
    // The prior core projection is untouched by the upgrade.
    expect(readFileSync(join(env.HOME!, '.codex', 'skills', 'repo-harness', 'src/core/workflow/profile.ts'), 'utf-8')).toBe(canonicalSkillBefore);
    expect(rollbackInstallSelection(env).selection).toEqual([]);
  }));

  test('archcontext source follows the architecture plugin; legacy tooling.codegraph and repo size do not require it', () => withHome((env) => {
    const cwd = env.HOME!;
    expect(() => assertArchitecturePolicySelection(cwd, [], env)).not.toThrow();

    // Legacy tooling.codegraph.enabled alone no longer requires the architecture plugin.
    const legacy = mkdtempSync(join(tmpdir(), 'repo-harness-legacy-codegraph-policy-'));
    try {
      writePath(join(legacy, '.ai/harness/policy.json'), JSON.stringify({ tooling: { codegraph: { enabled: true } } }));
      expect(() => assertArchitecturePolicySelection(legacy, ['product'], env)).not.toThrow();
    } finally {
      rmSync(legacy, { recursive: true, force: true });
    }

    // context.capability_source: archcontext still requires the architecture plugin, with or without legacy tooling.codegraph.
    for (const policy of [
      { context: { capability_source: 'archcontext' } },
      { context: { capability_source: 'archcontext' }, tooling: { codegraph: { enabled: true } } },
    ] as const) {
      const optIn = mkdtempSync(join(tmpdir(), 'repo-harness-architecture-optin-'));
      try {
        writePath(join(optIn, '.ai/harness/policy.json'), JSON.stringify(policy));
        expect(installStateCode(() => assertArchitecturePolicySelection(optIn, ['product'], env))).toBe('install_plugin_unavailable');
        expect(() => assertArchitecturePolicySelection(optIn, ['product'], env)).toThrow('sets context.capability_source: archcontext, which needs the architecture plugin; run: rh install --plugins architecture,product');
        expect(() => assertArchitecturePolicySelection(optIn, ['architecture'], env)).not.toThrow();
      } finally {
        rmSync(optIn, { recursive: true, force: true });
      }
    }

    // A large tracked-file count is not an opt-in signal.
    const large = mkdtempSync(join(tmpdir(), 'repo-harness-arch-large-'));
    try {
      expect(spawnSync('git', ['init', '-q'], { cwd: large, encoding: 'utf-8' }).status).toBe(0);
      mkdirSync(join(large, 'src'), { recursive: true });
      for (let i = 0; i < 2_100; i += 1) writeFileSync(join(large, 'src', `f${i}.ts`), 'export const x = 1;\n');
      expect(spawnSync('git', ['add', '-A'], { cwd: large, encoding: 'utf-8' }).status).toBe(0);
      const tracked = spawnSync('git', ['ls-files'], { cwd: large, encoding: 'utf-8' });
      expect(tracked.stdout.split('\n').filter(Boolean).length).toBeGreaterThanOrEqual(2_000);
      expect(() => assertArchitecturePolicySelection(large, [], env)).not.toThrow();
    } finally {
      rmSync(large, { recursive: true, force: true });
    }
  }), 30_000);

  test('CLI dry-run and state query expose the machine-readable selection', () => withHome((env) => {
    // The checkout's own policy uses archcontext, so these runs start outside it.
    const dryRun = spawnSync(process.execPath, [CLI, 'install', '--plugins', 'product', '--dry-run', '--json'], {
      cwd: env.HOME, env, encoding: 'utf-8',
    });
    expect(dryRun.status, dryRun.stderr).toBe(0);
    expect(JSON.parse(dryRun.stdout)).toMatchObject({ selection: ['product'], requested_plugins: ['product'] });
    expect(readInstallState(env)).toBeNull();

    const unknown = spawnSync(process.execPath, [CLI, 'install', '--plugins', 'product,future-plugin', '--dry-run', '--json'], {
      cwd: env.HOME, env, encoding: 'utf-8',
    });
    expect(unknown.status).not.toBe(0);
    expect(unknown.stderr).toContain('unknown plugin "future-plugin"');

    writeManagedHostSurfaces(env);
    applyInstallSelection([], [], env);
    const state = spawnSync(process.execPath, [CLI, 'install', '--state', '--json'], {
      cwd: ROOT, env, encoding: 'utf-8',
    });
    expect(state.status).toBe(0);
    expect(JSON.parse(state.stdout)).toMatchObject({ selection: [], plugins: [] });
  }), 30_000);
});

describe('skill projection ownership', () => {
  function packageAt(home: string, source: string): string {
    const packageRoot = join(home, '.bun/install/global/node_modules/repo-harness');
    cpSync(source, packageRoot, { recursive: true });
    writePath(join(packageRoot, 'package.json'), JSON.stringify({ name: 'repo-harness', version: '0.20.0' }));
    mkdirSync(join(packageRoot, 'assets/skill-commands'), { recursive: true });
    cpSync(join(ROOT, 'assets/skill-commands/manifest.json'), join(packageRoot, 'assets/skill-commands/manifest.json'));
    for (const skill of ['repo-harness-cross-review', 'repo-harness-herdr-portal']) {
      cpSync(join(ROOT, 'assets/skills', skill), join(packageRoot, 'assets/skills', skill), { recursive: true });
    }
    return packageRoot;
  }

  for (const mode of ['global', 'global-alias', 'checkout', 'npx', 'explicit-copy'] as const) {
    test(`${mode} provider projection records the on-disk type`, () => withHome(env => {
      const { canonical, source } = writeManagedHostSurfaces(env, ALL_PLUGINS);
      const packageRoot = packageAt(env.HOME!, source);
      let selectedSource = packageRoot;
      if (mode === 'checkout' || mode === 'npx') {
        selectedSource = join(env.HOME!, mode === 'npx' ? '_npx/cache/node_modules/repo-harness' : 'checkout');
        cpSync(packageRoot, selectedSource, { recursive: true });
      }
      if (mode === 'global-alias') {
        selectedSource = join(env.HOME!, 'source-alias');
        symlinkSync(packageRoot, selectedSource);
      }
      const linked = mode === 'global' || mode === 'global-alias';
      const activeEnv = { ...env, REPO_HARNESS_LINK_INSTALLED_COPIES: mode === 'explicit-copy' ? '0' : '1' };
      openHostConfigGate({ env }).writePaths([{ path: canonical, owner: 'core', entry: { type: 'symlink', target: packageRoot } }]);
      const paths = ['.claude', '.codex'].map(host => join(env.HOME!, host, 'skills/repo-harness-cross-review'));
      for (const dest of [...paths, join(env.HOME!, '.claude/skills/repo-harness-herdr-portal')]) rmSync(dest, { recursive: true, force: true });
      const transaction = beginInstallHostTransaction(installProfileTransactionPaths(activeEnv), activeEnv);
      try {
        expect(syncCrossReviewSkills(selectedSource, 'both', activeEnv, undefined, transaction.backup_root).every(step => step.status === 'ok')).toBe(true);
        const state = applyInstallSelection('all', ALL_PLUGINS, activeEnv, new Date(), transaction).state;
        for (const dest of paths) {
          const record = ownedPath(activeEnv, dest);
          expect(record?.committed.type).toBe(linked ? 'symlink' : 'directory');
          expect(lstatSync(dest).isSymbolicLink()).toBe(linked);
          if (linked) expect(readlinkSync(dest)).toBe(join(packageRoot, 'assets/skills/repo-harness-cross-review'));
          expect(readFileSync(join(dest, 'SKILL.md'), 'utf8')).toBe(readFileSync(join(packageRoot, 'assets/skills/repo-harness-cross-review/SKILL.md'), 'utf8'));
        }
        expect(installStateStatus(state, activeEnv).drift.surface_drift).toEqual([]);
        expect(readInstallState(activeEnv)).toEqual(state);
      } finally { commitInstallHostTransaction(transaction); }
    }));
  }

  test('switching away from Pi removes the npm entry it records and leaves a user version', () => withHome(base => {
    const env = withPi(base);
    recordPluginSelection(env, ['pi']);
    const recorded = 'npm:pi-antigravity-acp-provider@0.1.23';
    const settings = join(env.HOME!, '.pi/agent/settings.json');
    const userSource = 'npm:pi-antigravity-acp-provider@0.0.1';
    writePath(settings, JSON.stringify({ packages: [recorded, userSource] }));
    recordPiEntry(recorded, env);
    const transaction = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    expect(prepareInstallSelectionSwitch([], env, transaction.backup_root, 'local')).toContain(recorded);
    commitInstallHostTransaction(transaction);
    expect(JSON.parse(readFileSync(settings, 'utf8')).packages).toEqual([userSource]);
    expect(ownedPiPackages(env)).toEqual([]);
  }));

  test('global projection is idempotent and keeps current link ownership', () => withHome(base => {
    // The Pi skill root belongs to the pi plugin, so this selection runs with a fake pi.
    const env = withPi(base);
    const { canonical, source } = writeManagedHostSurfaces(env, ALL_WITH_PI);
    const packageRoot = packageAt(env.HOME!, source);
    writePath(join(packageRoot, 'package.json'), JSON.stringify({ name: 'repo-harness', version: '0.20.0', pi: { extensions: ['./extension.ts'] } }));
    const pi = installPiPackage(packageRoot, true, env);
    expect(pi.created).toBe(true);
    openHostConfigGate({ env }).writePaths([{ path: canonical, owner: 'core', entry: { type: 'symlink', target: packageRoot } }]);
    const paths = [
      ...['.claude', '.codex'].map(host => join(env.HOME!, host, 'skills/repo-harness-cross-review')),
      join(env.HOME!, '.pi/agent/skills/repo-harness-cross-review'),
      join(env.HOME!, '.claude/skills/repo-harness-herdr-portal'),
    ];
    for (const dest of paths) rmSync(dest, { recursive: true, force: true });
    mkdirSync(join(env.HOME!, '.pi/agent/skills'), { recursive: true });
    expect(syncCrossReviewSkills(packageRoot, 'both', env).every(step => step.status === 'ok')).toBe(true);
    const first = applyInstallSelection('all', ALL_WITH_PI, env).state;
    const links = paths.map(dest => ({ inode: lstatSync(dest).ino, target: readlinkSync(dest) }));
    const steps = syncCrossReviewSkills(packageRoot, 'both', env);
    expect(steps).toHaveLength(paths.length);
    expect(steps.every(step => step.status === 'ok' && step.detail === 'already present')).toBe(true);
    const second = applyInstallSelection('all', ALL_WITH_PI, env).state;
    for (const [index, dest] of paths.entries()) {
      expect(lstatSync(dest).ino).toBe(links[index]!.inode);
      expect(readlinkSync(dest)).toBe(links[index]!.target);
      expect(ownedPath(env, dest)?.committed.type).toBe('symlink');
    }
    expect(second.transaction_id).toBe(first.transaction_id);
    expect(installStateStatus(second, env).drift.surface_drift).toEqual([]);
  }));

  test('matching checkout links stay unrecorded and the writer refuses them', () => withHome(env => {
    const { source } = writeManagedHostSurfaces(env, ALL_PLUGINS);
    mkdirSync(join(source, 'assets/skill-commands'), { recursive: true });
    cpSync(join(ROOT, 'assets/skill-commands/manifest.json'), join(source, 'assets/skill-commands/manifest.json'));
    const paths = ['.claude', '.codex'].map(host => join(env.HOME!, host, 'skills/repo-harness-cross-review'));
    cpSync(join(ROOT, 'assets/skills/repo-harness-cross-review'), join(source, 'assets/skills/repo-harness-cross-review'), { recursive: true });
    for (const path of paths) rmSync(path, { recursive: true, force: true });
    discardRemovedFixtureRecords(env);
    for (const path of paths) { mkdirSync(dirname(path), { recursive: true }); symlinkSync(join(source, 'assets/skills/repo-harness-cross-review'), path); }
    const before = readFileSync(hostConfigPaths(env).ledger);
    expect(syncCrossReviewSkills(source, 'both', env).some(step => step.status === 'failed')).toBe(true);
    expect(readFileSync(hostConfigPaths(env).ledger)).toEqual(before);
    for (const path of paths) {
      expect(ownedPath(env, path)).toBeNull();
      expect(readlinkSync(path)).toBe(join(source, 'assets/skills/repo-harness-cross-review'));
    }
  }));

  for (const acquisition of ['unrecorded', 'gate-created', 'another-owner'] as const) {
    test('install selection preserves Waza links: ' + acquisition, () => withHome(env => {
      writeManagedHostSurfaces(env, ALL_PLUGINS);
      const paths = ['.codex', '.claude'].map(host => join(env.HOME!, host, 'skills/think'));
      for (const path of paths) rmSync(path, { recursive: true, force: true });
      discardRemovedFixtureRecords(env);
      const source = join(env.HOME!, '.agents/skills/think'); writePath(join(source, 'SKILL.md'), '# staged\n');
      for (const path of paths) {
        if (acquisition === 'unrecorded') symlinkSync(source, path);
        else openHostConfigGate({ env }).writePaths([{ path, owner: acquisition === 'gate-created' ? 'core' : 'product', entry: { type: 'symlink', target: source } }]);
      }
      applyInstallSelection('all', ALL_PLUGINS, env);
      for (const path of paths) {
        // Only a historical core record remains supported after Waza leaves the catalog.
        if (acquisition === 'gate-created') expect(ownedPath(env, path)?.owner).toBe('core');
        else expect(ownedPath(env, path)).toBeNull();
        if (acquisition !== 'gate-created') expect(() => openHostConfigGate({ env }).writePaths([{ path, owner: 'core', entry: { type: 'symlink', target: source } }])).toThrow();
        expect(readlinkSync(path)).toBe(source);
      }
      if (acquisition === 'another-owner') return;
      const transaction = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
      const removed = prepareInstallSelectionSwitch([], env, transaction.backup_root, 'local');
      applyInstallSelection([], [], env, new Date(), transaction);
      commitInstallHostTransaction(transaction);
      for (const path of paths) { expect(removed).not.toContain(pathRecordKey(env, path)); expect(readlinkSync(path)).toBe(source); }
      expect(readFileSync(join(source, 'SKILL.md'), 'utf8')).toBe('# staged\n');
    }));
  }

  test('a hand-made package link never repairs a stale directory record', () => withHome(env => {
    const { source } = writeManagedHostSurfaces(env, ALL_PLUGINS);
    const packageRoot = packageAt(env.HOME!, source);
    const paths = ['.claude', '.codex'].map(host => join(env.HOME!, host, 'skills/repo-harness-cross-review'));
    for (const path of paths) rmSync(path, { recursive: true, force: true });
    discardRemovedFixtureRecords(env);
    openHostConfigGate({ env }).writePaths(paths.map(path => ({ path, owner: 'cross-review', entry: { type: 'directory' as const, source: join(packageRoot, 'assets/skills/repo-harness-cross-review') } })));
    const before = paths.map(path => ownedPath(env, path));
    for (const path of paths) { rmSync(path, { recursive: true }); symlinkSync(join(packageRoot, 'assets/skills/repo-harness-cross-review'), path); }
    expect(syncCrossReviewSkills(ROOT, 'both', env).some(step => step.status === 'failed')).toBe(true);
    for (const [index, path] of paths.entries()) {
      expect(ownedPath(env, path)).toEqual(before[index]);
      expect(readlinkSync(path)).toBe(join(packageRoot, 'assets/skills/repo-harness-cross-review'));
    }
  }));

  test('matching relative Waza links and unrelated links never gain ownership by discovery', () => withHome(env => {
    writeManagedHostSurfaces(env, ALL_PLUGINS);
    const names = ['think', 'hunt', 'check', 'health'];
    const paths = names.map(name => join(env.HOME!, '.codex/skills', name));
    for (const path of paths) rmSync(path, { recursive: true });
    discardRemovedFixtureRecords(env);
    for (const [index, path] of paths.entries()) {
      writePath(join(env.HOME!, '.agents/skills', names[index]!, 'SKILL.md'), '# staged\n');
      symlinkSync('../../.agents/skills/' + names[index], path);
    }
    applyInstallSelection('all', ALL_PLUGINS, env);
    for (const [index, path] of paths.entries()) { expect(ownedPath(env, path)).toBeNull(); expect(readlinkSync(path)).toBe('../../.agents/skills/' + names[index]); }
    rmSync(paths[0]!); symlinkSync(join(env.HOME!, '.codex/skills/mermaid'), paths[0]!);
    applyInstallSelection('all', ALL_PLUGINS, env);
    expect(ownedPath(env, paths[0]!)).toBeNull();
    expect(readlinkSync(paths[0]!)).toBe(join(env.HOME!, '.codex/skills/mermaid'));
  }));

  test('Windows install probes resolve PATHEXT launchers and backslash canonical evidence', () => {
    const candidates = executableCandidatePaths(
      'rh',
      'C:\\Users\\Ada',
      { BUN_INSTALL: 'C:\\Users\\Ada\\scoop\\persist\\bun', PATH: '"C:\\Tools\\Bin";C:\\Windows\\System32', PATHEXT: '.EXE;.CMD' },
      'win32',
    );
    expect(candidates).toEqual([
      'C:\\Users\\Ada\\scoop\\persist\\bun\\bin\\rh.EXE',
      'C:\\Users\\Ada\\scoop\\persist\\bun\\bin\\rh.CMD',
      'C:\\Tools\\Bin\\rh.EXE',
      'C:\\Tools\\Bin\\rh.CMD',
      'C:\\Windows\\System32\\rh.EXE',
      'C:\\Windows\\System32\\rh.CMD',
    ]);
    expect(canonicalEvidenceMatchesAll([
      'C:\\Users\\Ada\\.codex\\skills\\repo-harness\\src\\cli\\hook\\mutation-guard.ts',
      'C:\\Users\\Ada\\.codex\\skills\\repo-harness\\scripts\\contract-worktree.sh',
    ], ['src/cli/hook/mutation-guard.ts', 'scripts/contract-worktree.sh'])).toBe(true);
    expect(canonicalEvidenceMatchesAll([
      'C:\\Users\\Ada\\.codex\\skills\\repo-harness\\src\\cli\\hook\\mutation-guard.ts',
    ], ['src/cli/hook/mutation-guard.ts', 'scripts/contract-worktree.sh'])).toBe(false);
  });
});
