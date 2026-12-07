import { stageInstalledSkillCopy } from '../src/cli/installer/skill-sync';
import { syncCrossReviewSkills } from '../src/cli/commands/init';
import { architectureSelectionReport, assertPluginCommandSelected, readRecordedSelection } from '../src/cli/installer/architecture-selection';
import { configureRequiredHerdrSkill } from '../src/cli/commands/herdr-skill';
import { ownedSkillIsIntact } from '../src/effects/host-config/herdr-skill-marker';
import { loadSkillSurfaceCatalog } from '../src/core/skill-surface/bundled-catalog';
import { describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'fs';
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
  formatRetiredCodegraphHostConfigEntry,
  formatRetiredWazaHostSurfaceEntry,
  ownerForInstallPath,
  installProfileHostMutationPaths,
  installProfileTransactionPaths,
  installStateStatus,
  migrateInParentTransaction,
  migrateRuntimeHostConfig,
  planInstallSelection,
  prepareInstallSelectionSwitch,
  previewCodegraphHostConfigRetirement,
  previewWazaHostConfigRetirement,
  readInstallState,
  recoverRetiredWazaRules,
  resolveRecordedSelection,
  retireCodegraphHostConfig,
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
  type InstallProfile,
} from '../src/effects/host-config/install-state';
import { isCommandPlugin, ownerEnabled, PLUGIN_IDS, PLUGIN_TIERS, type PluginId, type PluginSelection, type SurfaceOwner } from '../src/core/skill-surface/plugin-manifest';
import { installSelection, runTransactionalRuntimeRefresh } from '../src/cli/runtime-transaction';
import { buildProgram } from '../src/cli/index';
import { assertCommandRunsInEnvironment, RemoteOnlyCommandError } from '../src/cli/installer/command-environment';
import { CANDIDATE_RECONCILE_STEP, type GlobalRuntimeOptions, type GlobalRuntimeResult } from '../src/cli/commands/global-runtime';
import { CandidateRequestProtocolRetiredError, parseCandidateRequest } from '../src/cli/commands/candidate-reconciliation';
import { PI_ANTIGRAVITY_SOURCE, PI_ANTIGRAVITY_VERSION, installPiAntigravityPackage, installPiPackage, ownedPiPackages } from '../src/cli/installer/pi-package';
import { migrateInstallState } from '../src/cli/installer/install-state-migration';
import { bunGlobalPackageRoot } from '../src/cli/installer/skill-projection';
import { antigravitySkillRoot, hostSkillRoot, providerSkillLock, stagedSkillRoot } from '../src/effects/host-skill-roots';
import { MANAGED_AGENTS } from '../src/effects/terminal/task-role-profiles';
import { installStateFixturePath, recordInstallOwnership, recordPluginSelection, seedGlobalPackageFixture, seedPathRecords } from './helpers/install-ownership';
import { hashManagedTree } from '../src/effects/managed-tree';
import { HostConfigError, type PathRecord } from '../src/core/host-config/types';
import { buildManagedHooks } from '../src/cli/installer/managed-entries';
import { runUserUninstall } from '../src/cli/installer/uninstall';
import { copyUpgradeFixture } from './helpers/upgrade-fixtures';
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
const ALL_PLUGINS = ['architecture', 'cross-review', 'mcp', 'operator', 'peer-runtime', 'platform', 'product', 'strategy-memory'] as const satisfies readonly PluginId[];
const ALL_WITH_PI = ['architecture', 'cross-review', 'mcp', 'operator', 'peer-runtime', 'pi', 'platform', 'product', 'strategy-memory'] as const satisfies readonly PluginId[];
/** The plugins with owner probe rows; command plugins have none. */
const PROBE_PLUGINS = ALL_PLUGINS.filter(id => !isCommandPlugin(id));
/** The plugins that own host files, including peer-runtime's Claude portal skill. */
const HOST_FILE_PLUGINS = ALL_PLUGINS.filter(id => id !== 'mcp' && id !== 'operator');
const CORE_FACADES = ['repo-harness-autopilot', 'repo-harness-check', 'repo-harness-issue-flow', 'repo-harness-reframe', 'repo-harness-sharpen', 'repo-harness-ship', 'repo-harness-test'];
const WAZA_SKILLS = ['think', 'hunt', 'check', 'health', 'mermaid'];
/** The host roots and skills each plugin owns (the herdr portal ships for Claude only). */
const PLUGIN_SKILLS: Readonly<Partial<Record<PluginId, readonly (readonly ['codex' | 'claude', string])[]>>> = {
  architecture: [['codex', 'repo-harness-architecture'], ['codex', 'repo-harness-archimap']],
  'cross-review': [['codex', 'repo-harness-cross-review']],
  'peer-runtime': [['claude', 'repo-harness-herdr-portal'], ['claude', 'repo-harness-orchestrator'], ['claude', 'repo-harness-advisor'], ['claude', 'repo-harness-seat-handoff']],
  platform: [['codex', 'windows-python-first']],
  product: [['codex', 'repo-harness-product']],
  'strategy-memory': [['codex', 'obsidian-memory']],
};
const PROVIDER_SKILLS = ['repo-harness-cross-review', 'repo-harness-herdr-portal'];
const FACADE_SOURCES = new Map(loadSkillSurfaceCatalog().packages.flatMap(pkg => (pkg.kind === 'facade' && pkg.source ? [[pkg.name, pkg.source] as const] : [])));
const P2_MINIMAL = ['cli', 'effective-state', 'scope-worktree-check-guards', 'handoff', 'host-adapters', 'adaptive-workflow', 'codegraph-conditional'];
const P2_FULL = [...P2_MINIMAL, 'planning-integrations', 'agent-fleet', 'verifier', 'cross-model-acceptance', 'release-deployment-gates'];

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
      `const providerSource = ${JSON.stringify(PI_ANTIGRAVITY_SOURCE)};`,
      "const provider = join(dir, 'npm/node_modules/pi-antigravity-acp-provider');",
      "if (command === 'list') { if (packages.length) { console.log('User packages:'); for (const entry of packages) { console.log('  ' + entry); if (entry === providerSource && existsSync(provider)) console.log('    ' + provider); } } else console.log('No packages installed.'); }",
      `else if (command === 'install') {
        if (source === providerSource) {
          mkdirSync(provider, { recursive: true });
          writeFileSync(join(provider, 'package.json'), ${JSON.stringify(JSON.stringify({ name: 'pi-antigravity-acp-provider', version: PI_ANTIGRAVITY_VERSION }))});
        }
        save([...packages, source.startsWith('npm:') ? source : relative(dir, resolve(source))]);
      }`,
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
    'src/cli/commands/state.ts',
    'src/cli/hook/mutation-guard.ts',
    'scripts/contract-worktree.sh',
    'references/handoff.md',
    'scripts/verify-sprint.sh',
    'scripts/ship-worktrees.sh',
  ]) writePath(join(source, relative), '# managed\n');
  writePath(join(source, 'src/core/workflow/profile.ts'), '// managed\n');
  writePath(join(source, 'src/effects/review-runner/task-oar-host.ts'), '// managed\n');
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
    copyUpgradeFixture('upgrade-v0.19.5-home', '.codex/skills/repo-harness-cross-review', source);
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
    copyUpgradeFixture('upgrade-v0.19.5-home', '.codex/skills/repo-harness-cross-review', path);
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
    expect(PLUGIN_IDS).toEqual(['architecture', 'colab', 'cross-review', 'mcp', 'operator', 'peer-runtime', 'pi', 'platform', 'product', 'strategy-memory']);
    expect(Object.values(buildManagedHooks('codex', env)).flat()).toHaveLength(5);
    expect(Object.values(buildManagedHooks('claude', env)).flat()).toHaveLength(7);
    expect(planInstallSelection('all', { run: ALL_PLUGINS, record: ALL_PLUGINS }, null, env).protocol).toBe(5);
  }));

  test('protocol 1 and 2 refuse a state and a candidate request before any write, and name the bridges', () => {
    const protocol2Bridge = 'bun add -g repo-harness@0.25.4 --no-cache && repo-harness update --version 0.25.4';
    const rows = [
      // The protocol 1 bridge continues through the protocol 2 bridge.
      { protocol: 1, profile: 'standard', components: P2_MINIMAL, bridge: ['bun add -g repo-harness@0.25.3 --no-cache', `then the protocol 2 bridge: ${protocol2Bridge}`] },
      { protocol: 2, profile: 'full', components: P2_FULL, bridge: [protocol2Bridge] },
    ] as const;
    for (const row of rows) withHome((env) => {
      const statePath = installStateFixturePath(env);
      writePath(statePath, `${JSON.stringify({
        protocol: row.protocol,
        profile: row.profile,
        components: row.components,
        transaction_id: `retired-protocol-${row.protocol}`,
        applied_at: '2026-07-14T00:00:00.000Z',
        ownership_manifest: [],
        previous: null,
      })}\n`);
      const before = readFileSync(statePath);
      expect(installStateCode(() => readInstallState(env)), `protocol ${row.protocol}`).toBe('install_state_protocol_retired');
      for (const step of row.bridge) expect(() => readInstallState(env)).toThrow(step);
      expect(() => readInstallState(env)).toThrow(`then: bun add -g repo-harness@${versions([]).core.version} --no-cache && rh update`);
      const update = spawnSync(process.execPath, [CLI, 'update', '--no-cli', '--json'], { cwd: ROOT, encoding: 'utf-8', env });
      expect(update.status).not.toBe(0);
      expect(update.stderr).toContain(`is protocol ${row.protocol}, which this package no longer reads`);
      expect(readFileSync(statePath)).toEqual(before);
    });

    const request = Buffer.from(JSON.stringify({ protocol: 1, profile: 'full' }), 'utf-8').toString('base64url');
    // The candidate names its own release, whose command is rh.
    const current = versions([]).core.version;
    expect(() => parseCandidateRequest(request, current)).toThrow(CandidateRequestProtocolRetiredError);
    expect(() => parseCandidateRequest(request, current)).toThrow(`bun add -g repo-harness@${current} --no-cache && rh update`);
  }, 60_000);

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
    expect(plan.skill_projections.filter(({ name }: { name: string }) => name.startsWith('colab-'))).toEqual([]);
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
      const productSource = join(source, FACADE_SOURCES.get('repo-harness-product')!);
      writePath(join(productSource, 'SKILL.md'), '# managed\n');
      openHostConfigGate({ env }).writePaths([{ path: join(env.HOME!, '.codex/skills/repo-harness-product'), owner: 'product', entry: { type: 'directory', source: productSource } }], { transaction: forward.backup_root });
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
    cpSync(join(ROOT, 'assets', 'skills', 'obsidian-memory'), join(source, 'assets', 'skills', 'obsidian-memory'), { recursive: true });
    const sync = runSkillSync(env, { REPO_HARNESS_SOURCE_ROOT: source, REPO_HARNESS_LINK_INSTALLED_COPIES: '0', REPO_HARNESS_INSTALL_PLUGINS: 'strategy-memory' });
    expect(sync.status, sync.stderr).toBe(0);
    const copies = ['.codex', '.claude'].map((host) => join(env.HOME!, host, 'skills', 'obsidian-memory'));
    for (const copy of copies) expect(existsSync(join(copy, '.repo-harness-owner.json'))).toBe(true);

    const applied = applyInstallSelection(['strategy-memory'], ['strategy-memory'], env, new Date('2026-01-01T00:00:00Z'));
    for (const copy of copies) {
      // The record's proof is the marker's content hash: the tree hash without the marker.
      const marker = JSON.parse(readFileSync(join(copy, '.repo-harness-owner.json'), 'utf-8'));
      expect(ownedPath(env, copy)).toMatchObject({ owner: 'strategy-memory', kind: 'created', committed: { type: 'directory', sha256: marker.content_hash } });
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
    expect(status.probes.core?.missing).toContain('effective-state');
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
    delete config.hooks.PreToolUse;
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

  test('mcp commits with no probe row and no owned surface', () => withHome((env) => {
    writeManagedHostSurfaces(env);
    const { state } = applyInstallSelection(['mcp'], ['mcp'], env);
    const status = installStateStatus(state, env);
    expect(enabledPlugins(state)).toEqual(['mcp']);
    expect(records(env).every(({ owner }) => owner === 'core')).toBe(true);
    expect(status.probes.mcp).toBeUndefined();
    expect(status.drift.status).toBe('consistent');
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
      writePath(join(row.root(env), 'repo-harness-product', 'SKILL.md'), '# outside the host roots\n');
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
        writePath(join(env.HOME!, `.${target}`, 'skills', PLUGIN_SKILLS[id]![0]![1], 'SKILL.md'), '# managed\n');
        expect(installStateStatus({ ...core, ...versions([id]), selection: [id] }, env).probes[id]?.status, label).toBe('present');
      }
    }
  }));

  test('mutation-path rollback coverage includes the plugin-owned and explicit facades on both hosts', () => withHome((env) => {
    const paths = installProfileHostMutationPaths(env);
    for (const host of ['.codex', '.claude']) {
      for (const facade of ['repo-harness-check', 'repo-harness-product', 'repo-harness-ship']) {
        expect(paths).toContain(join(env.HOME!, host, 'skills', facade));
      }
      expect(paths).toContain(join(env.HOME!, host, 'skills', 'obsidian-markdown'));
      expect(paths).toContain(join(env.HOME!, host, 'skills', 'obsidian-cli'));
    }
    expect(paths).toContain(join(env.HOME!, '.agents', 'skills', 'obsidian-markdown'));
    expect(paths).toContain(join(env.HOME!, '.agents', 'skills', 'obsidian-cli'));
  }));

  test('explicit Obsidian companion projections become transaction-owned receipts and roll back atomically', () => withHome((env) => {
    writeManagedHostSurfaces(env, ['strategy-memory']);
    const transaction = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    const receiptPaths: string[] = [];
    for (const skill of ['obsidian-markdown', 'obsidian-cli']) {
      const staging = join(env.HOME!, '.agents', 'skills', skill);
      stageSkill(env, staging, 'strategy-memory', `# ${skill}\n`, transaction.backup_root);
      receiptPaths.push(staging);
      for (const host of ['.codex', '.claude']) {
        const projected = join(env.HOME!, host, 'skills', skill);
        mkdirSync(join(projected, '..'), { recursive: true });
        openHostConfigGate({ env }).writePaths([{ path: projected, owner: 'strategy-memory', entry: { type: 'symlink', target: staging } }], { transaction: transaction.backup_root });
        receiptPaths.push(projected);
      }
    }

    const installed = applyInstallSelection(
      ['strategy-memory'],
      ['strategy-memory'],
      env,
      new Date('2026-08-21T00:00:00.000Z'),
      transaction,
    ).state;
    for (const path of receiptPaths) expect(ownedPath(env, path)?.owner).toBe('strategy-memory');
    expect(installStateStatus(installed, env).drift.status).toBe('consistent');

    writeFileSync(join(env.HOME!, '.agents', 'skills', 'obsidian-cli', 'SKILL.md'), '# drift\n');
    expect(installStateStatus(installed, env).drift.surface_drift)
      .toContain(pathRecordKey(env, join(env.HOME!, '.agents', 'skills', 'obsidian-cli')));

    expect(() => rollbackInstallHostTransaction(transaction)).toThrow('obsidian-cli');
    for (const path of receiptPaths) expect(existsSync(path)).toBe(path === join(env.HOME!, '.agents/skills/obsidian-cli'));
    expect(readFileSync(join(env.HOME!, '.agents/skills/obsidian-cli/SKILL.md'), 'utf8')).toBe('# drift\n');
    expect(readInstallState(env)).toBeNull();
  }));

  test('managed Obsidian refresh recaptures the changed tree hash in the existing path record', () => withHome((env) => {
    writeManagedHostSurfaces(env, ['strategy-memory']);
    const staging = join(env.HOME!, '.agents', 'skills', 'obsidian-cli');
    const projected = join(env.HOME!, '.codex', 'skills', 'obsidian-cli');

    const first = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    stageSkill(env, staging, 'strategy-memory', '# old\n', first.backup_root);
    mkdirSync(join(projected, '..'), { recursive: true });
    symlinkSync(staging, projected, 'dir');
    applyInstallSelection(['strategy-memory'], ['strategy-memory'], env, new Date('2026-08-21T00:00:00.000Z'), first);
    commitInstallHostTransaction(first);
    const before = ownedPath(env, staging)?.committed;
    expect(before).toBeDefined();

    const second = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    stageSkill(env, staging, 'strategy-memory', '# refreshed\n', second.backup_root);
    const refreshed = applyInstallSelection(['strategy-memory'], ['strategy-memory'], env, new Date('2026-08-21T00:01:00.000Z'), second).state;
    commitInstallHostTransaction(second);
    const after = ownedPath(env, staging)?.committed;
    expect(after).toEqual({ type: 'directory', sha256: hashManagedTree(staging) });
    expect(after).not.toEqual(before);
    expect(installStateStatus(refreshed, env).drift.status).toBe('consistent');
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
      const configure = (command: string) => openHostConfigGate({ env }).apply([{ path: config, fragments: [{
        owner: 'architecture', selector: 'mcp_servers.codegraph', kind: 'add', strategy: tomlFragment, value: `[mcp_servers.codegraph]\ncommand = "${command}"\n`,
      }] }]);
      if (row.recorded) configure('old');
      const observe = () => ({ text: readFileSync(target, 'utf-8'), ledger: existsSync(ledger) ? readFileSync(ledger, 'utf-8') : null, linked: lstatSync(config).isSymbolicLink() });
      const before = observe();
      const transaction = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
      expect(configure('new').written, name).toEqual([target]);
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

  test('protocol 3 to 5 migration accepts historical Waza rules and skills and rejects spoofed owners or types', () => withHome((base) => {
    const env = withPi(base);
    const home = env.HOME!;
    const rule = join(home, '.codex', 'rules', 'anti-patterns.md');
    const staged = join(stagedSkillRoot(home), 'think');
    const codexLink = join(home, '.codex', 'skills', 'think');
    const piLink = join(hostSkillRoot(home, 'pi', env), 'think');
    writePath(rule, '# anti-patterns\n');
    writePath(join(staged, 'SKILL.md'), '# think\n');
    mkdirSync(dirname(codexLink), { recursive: true });
    symlinkSync(staged, codexLink);
    mkdirSync(dirname(piLink), { recursive: true });
    symlinkSync(staged, piLink);

    const surface = (overrides: Record<string, unknown>) => ({
      authority: 'repo-harness-install-transaction',
      removal: 'managed-surfaces-only',
      content_hash: null,
      managed_marker: null,
      symlink_target: null,
      ...overrides,
    });
    const validManifest = [
      surface({ owner: 'core', path: rule, type: 'managed-file', managed_marker: 'transaction-created-file', content_hash: `sha256:${createHash('sha256').update(readFileSync(rule)).digest('hex')}` }),
      surface({ owner: 'core', path: staged, type: 'directory-copy', managed_marker: 'transaction-created-directory', content_hash: hashManagedTree(staged) }),
      surface({ owner: 'core', path: codexLink, type: 'symlink', symlink_target: staged }),
      surface({ owner: 'pi', path: piLink, type: 'symlink', symlink_target: staged }),
    ];

    writePath(installStateFixturePath(env), JSON.stringify({
      protocol: 3,
      ...versions(['pi']),
      selection: ['pi'],
      transaction_id: 'legacy-waza-p3',
      applied_at: '2026-09-01T00:00:00.000Z',
      ownership_manifest: validManifest,
      previous: null,
    }));
    migrateInstallState(env);
    expect(readInstallState(env)?.protocol).toBe(5);
    const recordSet = readPathRecordSet(env);
    expect(recordSet.unsupported).toEqual([]);
    expect(recordSet.records[pathRecordKey(env, rule)]?.owner).toBe('core');
    expect(recordSet.records[pathRecordKey(env, rule)]?.identity).toBeUndefined();
    expect(recordSet.records[pathRecordKey(env, staged)]?.owner).toBe('core');
    expect(recordSet.records[pathRecordKey(env, codexLink)]?.owner).toBe('core');
    expect(recordSet.records[pathRecordKey(env, piLink)]?.owner).toBe('pi');

    // Spoofed owners/types fail closed with install_state_invalid_ownership.
    for (const spoofed of [
      surface({ owner: 'architecture', path: rule, type: 'managed-file', managed_marker: 'transaction-created-file', content_hash: `sha256:${createHash('sha256').update(readFileSync(rule)).digest('hex')}` }),
      surface({ owner: 'core', path: piLink, type: 'symlink', symlink_target: staged }),
      surface({ owner: 'core', path: codexLink, type: 'managed-file', managed_marker: 'transaction-created-file', content_hash: `sha256:${createHash('sha256').update('x').digest('hex')}` }),
    ]) {
      writePath(installStateFixturePath(env), JSON.stringify({
        protocol: 3,
        ...versions(['architecture', 'pi']),
        selection: ['architecture', 'pi'],
        transaction_id: 'legacy-waza-spoofed',
        applied_at: '2026-09-01T00:00:00.000Z',
        ownership_manifest: [spoofed],
        previous: null,
      }));
      expect(() => migrateInstallState(env)).toThrow(InstallStateError);
    }
  }));

  test('legacy protocol 3 manifest and protocol 4 ledger migrations never adopt live inode identity onto retired Waza rules', () => {
    // Protocol 3 manifest (v0.34.0-shaped): user replaces english.md with same bytes and new inode before upgrade.
    withHome((env) => {
      const home = env.HOME!;
      const rules = [
        join(home, '.claude', 'rules', 'english.md'),
        join(home, '.codex', 'rules', 'english.md'),
        join(home, '.agents', 'rules', 'english.md'),
      ];
      for (const path of rules) writePath(path, '# english\n');
      // Copy-and-replace ~/.codex/rules/english.md so bytes match while inode is new.
      const copy = join(home, '.codex', 'rules', 'english.md.copy');
      writeFileSync(copy, readFileSync(rules[1]!));
      rmSync(rules[1]!);
      cpSync(copy, rules[1]!);
      rmSync(copy);
      const hash = `sha256:${createHash('sha256').update('# english\n').digest('hex')}`;
      writePath(installStateFixturePath(env), JSON.stringify({
        protocol: 3,
        ...versions([]),
        selection: [],
        transaction_id: 'legacy-waza-p3-identity',
        applied_at: '2026-08-01T00:00:00.000Z',
        ownership_manifest: rules.map((path) => ({
          owner: 'core',
          path,
          authority: 'repo-harness-install-transaction',
          removal: 'managed-surfaces-only',
          type: 'managed-file',
          managed_marker: 'transaction-created-file',
          content_hash: hash,
          symlink_target: null,
        })),
        previous: null,
      }));

      migrateInstallState(env);
      const ledger = readLedger(hostConfigPaths(env));
      for (const path of rules) {
        const key = pathRecordKey(env, path);
        expect(ledger.paths[key]?.identity).toBeUndefined();
      }
      expect(previewWazaHostConfigRetirement(env, 'both').items).toEqual(
        rules.map((path) => ({ path: pathRecordKey(env, path), selector: 'waza-rule', action: 'host_config_user_value_kept' })),
      );
      const tx = join(home, 'tx-p3-retire');
      mkdirSync(tx, { recursive: true });
      const retired = retireWazaHostSurfaces(env, tx, 'both');
      expect(retired).toEqual(
        rules.map((path) => ({ path: pathRecordKey(env, path), action: 'kept_edited', code: 'host_config_identity_missing' })),
      );
      for (const path of rules) {
        expect(readFileSync(path, 'utf8')).toBe('# english\n');
      }
    });

    // Protocol 4 ledger (v0.35.2-shaped): same-byte user-replaced rule must stay unproved and preserved.
    withHome((env) => {
      const home = env.HOME!;
      const claudeRule = join(home, '.claude', 'rules', 'anti-patterns.md');
      const codexRule = join(home, '.codex', 'rules', 'anti-patterns.md');
      writePath(claudeRule, '# anti\n');
      writePath(codexRule, '# anti\n');
      const hash = `sha256:${createHash('sha256').update('# anti\n').digest('hex')}`;
      const paths = hostConfigPaths(env);
      writePath(paths.ledger, JSON.stringify({
        protocol: 4,
        files: {},
        fragments: [],
        directories: [],
        paths: {
          [pathRecordKey(env, claudeRule)]: { owner: 'core', host: 'claude', kind: 'created', baseline: { state: 'unknown' }, committed: { type: 'file', sha256: hash } },
          [pathRecordKey(env, codexRule)]: { owner: 'core', host: 'codex', kind: 'created', baseline: { state: 'unknown' }, committed: { type: 'file', sha256: hash } },
        },
        retired: [],
        recovery: [],
        tools: {},
      }));
      // Dry-run preview against protocol 4 ledger also keeps them unproved.
      expect(previewWazaHostConfigRetirement(env, 'both').items).toEqual([
        { path: pathRecordKey(env, claudeRule), selector: 'waza-rule', action: 'host_config_user_value_kept' },
        { path: pathRecordKey(env, codexRule), selector: 'waza-rule', action: 'host_config_user_value_kept' },
      ]);

      migrateInstallState(env);
      expect(readLedger(paths).paths[pathRecordKey(env, claudeRule)]?.identity).toBeUndefined();
      expect(readLedger(paths).paths[pathRecordKey(env, codexRule)]?.identity).toBeUndefined();
      const tx = join(home, 'tx-p4-retire');
      mkdirSync(tx, { recursive: true });
      const retired = retireWazaHostSurfaces(env, tx, 'both');
      expect(retired).toEqual([
        { path: pathRecordKey(env, claudeRule), action: 'kept_edited', code: 'host_config_identity_missing' },
        { path: pathRecordKey(env, codexRule), action: 'kept_edited', code: 'host_config_identity_missing' },
      ]);
      expect(readFileSync(claudeRule, 'utf8')).toBe('# anti\n');
      expect(readFileSync(codexRule, 'utf8')).toBe('# anti\n');
    });
  });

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

  const COLAB_INSTALL = ['install', '--plugins', 'colab', '--no-cli', '--no-external-skills'];

  test('install projects the two Colab skills into the selected host roots', () => withCoreHome((env, rh) => {
    const install = rh(...COLAB_INSTALL);
    expect(install.status, install.stdout + install.stderr).toBe(0);
    const pi = rh('install', '--plugins', 'colab,pi', '--no-cli', '--no-external-skills');
    expect(pi.status, pi.stdout + pi.stderr).toBe(0);
    const antigravity = rh('install', '--target', 'antigravity', '--no-external-skills');
    expect(antigravity.status, antigravity.stdout + antigravity.stderr).toBe(0);
    const home = env.HOME!;
    const roots = (['claude', 'codex', 'pi'] as const).map(host => hostSkillRoot(home, host, env));
    for (const root of [...roots, antigravitySkillRoot(home)]) {
      for (const skill of ['colab-gpu-runner', 'colab-video-gen']) {
        const source = join(ROOT, 'assets', 'skills', skill);
        expect(treeSnapshot(join(root, skill, 'scripts'))).toEqual(treeSnapshot(join(source, 'scripts')));
        expect(readFileSync(join(root, skill, 'SKILL.md'))).toEqual(readFileSync(join(source, 'SKILL.md')));
      }
    }
  }, true), 60_000);

  test('install reports an unmanaged Colab runner and leaves the user tree untouched', () => withCoreHome((env, rh) => {
    const runner = join(hostSkillRoot(env.HOME!, 'claude', env), 'colab-gpu-runner');
    writePath(join(runner, 'SKILL.md'), '# Hand-made Colab runner\n');
    writePath(join(runner, 'scripts', 'my-job.sh'), '# User job\n');
    const before = treeSnapshot(runner);
    const install = rh(...COLAB_INSTALL);
    expect(install.status, install.stdout + install.stderr).toBe(1);
    expect(install.stdout + install.stderr).toContain('Refusing to replace or remove ' + runner);
    expect(treeSnapshot(runner)).toEqual(before);
    expect(ownedPath(env, runner)).toBeNull();
  }), 60_000);

  test('install owns the marked Herdr skill copies under core, and uninstall removes them with the emptied skill roots', () => {
    // `earlier copy`: an rh run before this install (a release that recorded no Herdr surface) left marked copies,
    // in both host roots and in the staged root that the Herdr step refreshes when it exists.
    for (const earlierCopy of [false, true]) withCoreHome((env, rh) => {
      const home = env.HOME!;
      if (earlierCopy) {
        expect(configureRequiredHerdrSkill('both', env, undefined, false).status).toBe('ok');
        openHostConfigGate({ env }).writePaths([{ path: join(home, '.agents/skills/herdr'), owner: 'core', entry: { type: 'directory', source: join(home, '.codex/skills/herdr') } }]);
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
      else expect(configureRequiredHerdrSkill('both', env, undefined, false).status).toBe('ok');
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
    // Each plugin alone, `install --plugins product` (five at once), CodeGraph sections that a user wrote before the install,
    // and a Codex table that an earlier rh version recorded in the manifest.
    const rows: readonly { readonly keep: readonly PluginId[]; readonly userSections?: true; readonly legacyManifest?: true }[] = [
      ...ALL_PLUGINS.map(dropped => ({ keep: ALL_PLUGINS.filter(id => id !== dropped) })),
      { keep: ['product'] },
      { keep: ALL_PLUGINS.filter(id => id !== 'architecture'), userSections: true },
      { keep: ALL_PLUGINS.filter(id => id !== 'architecture'), legacyManifest: true },
    ];
    for (const { keep, userSections, legacyManifest } of rows) withHome((env) => {
      const name = `keep ${keep.join(',')}${userSections ? ', user sections' : ''}${legacyManifest ? ', legacy manifest' : ''}`;
      const codexConfig = join(env.HOME!, '.codex', 'config.toml');
      const claudeJson = join(env.HOME!, '.claude.json');
      const claudeSettings = join(env.HOME!, '.claude', 'settings.json');
      const codexUser = 'default_mode_request_user_input = true\n\n[profiles.user]\nmodel = "user-model"\n';
      const codexTable = '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp"]\n';
      // The CodeGraph sections beside user content. rh writes them through the host-config gate; a user's
      // sections, or an earlier rh version's Codex table, are raw text.
      const codegraphServer = { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'], alwaysLoad: true };
      const claudeUser = { userSetting: true, mcpServers: { 'user-server': { type: 'stdio', command: 'user-mcp' } } };
      const writeConfigs = () => {
        const gate = openHostConfigGate({ env });
        if (userSections || legacyManifest) writePath(codexConfig, `${codexUser}${codexTable}`);
        else {
          writePath(codexConfig, codexUser);
          gate.apply([{ path: codexConfig, fragments: [{ owner: 'architecture', selector: 'mcp_servers.codegraph', kind: 'add', strategy: tomlFragment, value: codexTable }] }]);
        }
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
      if (legacyManifest) {
        // An earlier version recorded its Codex table as a section record of a protocol 3 manifest; the entry migration moves it to the gate.
        writePath(installStateFixturePath(env), JSON.stringify({ protocol: 3, ...versions(ALL_PLUGINS), selection: 'all', transaction_id: 'legacy', applied_at: '2026-01-01T00:00:00Z', previous: null, ownership_manifest: [{
          owner: 'architecture', authority: 'repo-harness-install-transaction', removal: 'managed-surfaces-only', path: codexConfig, type: 'managed-file',
          content_hash: `sha256:${createHash('sha256').update(codexTable.trim()).digest('hex')}`, managed_marker: 'codegraph-config-projection', symlink_target: null,
        }, ...records(env).map(record => ({ owner: record.owner, path: record.path, authority: 'repo-harness-install-transaction', removal: 'managed-surfaces-only',
          type: record.committed.type === 'symlink' ? 'symlink' : record.committed.type === 'file' ? 'managed-file' : 'directory-copy',
          managed_marker: record.committed.type === 'symlink' ? null : record.committed.type === 'file' ? 'transaction-created-file' : 'transaction-created-directory',
          content_hash: 'sha256' in record.committed ? record.committed.sha256 : null, symlink_target: record.committed.type === 'symlink' ? record.committed.target : null }))] }));
        migrateInstallState(env);
      }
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

  test('retireCodegraphHostConfig keeps a fragment in an unparseable file, never quotes it, and removes the other recorded files', () => {
    const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    // The fake token is the text that Bun's parser quotes in its message (I1, #3164).
    for (const [broken, text] of [['toml', 'model = [\n'], ['toml', 'k = sk-FAKE-SECRET-12345\n'], ['json', '{"k": sk-FAKE-SECRET-12345\n']] as const) withHome((env) => {
      const config = join(env.HOME!, '.codex', 'config.toml');
      const [claudeJson, settings] = [join(env.HOME!, '.claude.json'), join(env.HOME!, '.claude', 'settings.json')];
      writePath(config, 'model = "user"\n');
      for (const path of [claudeJson, settings]) writePath(path, '{\n  "user": true\n}\n');
      const gate = openHostConfigGate({ env });
      gate.apply([{ path: config, fragments: [{ owner: 'architecture', selector: 'mcp_servers.codegraph', kind: 'add', strategy: tomlFragment, value: '[mcp_servers.codegraph]\ncommand = "cg"\n' }] }]);
      for (const path of [claudeJson, settings]) gate.apply([{ path, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'cg' } }] }]);
      const kept = broken === 'toml' ? config : claudeJson;
      writePath(kept, text);
      const tx = join(env.HOME!, 'transaction');
      mkdirSync(tx, { recursive: true });
      const entries = retireCodegraphHostConfig(env, tx);
      const keptEntries = entries.filter((entry) => entry.action === 'kept_edited');
      expect(keptEntries).toHaveLength(1);
      expect(keptEntries[0]!.path).toBe(kept);
      const markers = readLedger(hostConfigPaths(env)).codegraph_retired;
      if (broken === 'toml') {
        expect(keptEntries[0]!.detail).toMatch(new RegExp(`^${escape(config)}: the file is not valid TOML\\. Fix the TOML in that file, then run the command again$`));
        // Unparseable TOML leaves codex unmarked while claude and antigravity still record their markers.
        expect(markers?.codex).toBeUndefined();
        expect(markers?.claude?.host).toBe('claude');
        expect(markers?.antigravity?.host).toBe('antigravity');
      } else {
        expect(keptEntries[0]!.kept).toEqual(['mcpServers.codegraph']);
        // Unparseable JSON leaves claude unmarked while codex and antigravity still record their markers.
        expect(markers?.claude).toBeUndefined();
        expect(markers?.codex?.host).toBe('codex');
        expect(markers?.antigravity?.host).toBe('antigravity');
      }
      expect(JSON.stringify(entries)).not.toContain('sk-FAKE');
      expect(readFileSync(kept, 'utf-8')).toBe(text);
      for (const path of [config, claudeJson, settings].filter((path) => path !== kept)) {
        expect(readFileSync(path, 'utf-8'), path).toBe(path === config ? 'model = "user"\n' : '{\n  "user": true\n}\n');
      }
    });
  });

  test('retireCodegraphHostConfig removes unchanged entries across all 4 host files, preserves user binaries, and satisfies the I2 5-state matrix', () => {
    withHome((env) => {
      const home = env.HOME!;
      const bunRoot = env.BUN_INSTALL!;
      const userCodegraphBin = join(bunRoot, 'bin', 'codegraph');
      const userCodegraphPkg = join(bunRoot, 'install', 'global', 'node_modules', '@colbymchenry', 'codegraph', 'package.json');
      writePath(userCodegraphBin, '#!/bin/sh\necho user-codegraph\n');
      writePath(userCodegraphPkg, '{"name":"@colbymchenry/codegraph"}\n');
      expect(ownerForInstallPath(userCodegraphBin, env)).toBeNull();
      expect(installProfileHostMutationPaths(env)).not.toContain(userCodegraphBin);
      expect(installProfileHostMutationPaths(env)).not.toContain(dirname(userCodegraphPkg));
      expect(installProfileTransactionPaths(env)).not.toContain(userCodegraphBin);
      expect(installProfileTransactionPaths(env)).not.toContain(dirname(userCodegraphPkg));

      const codexConfig = join(home, '.codex', 'config.toml');
      const claudeJson = join(home, '.claude.json');
      const claudeSettings = join(home, '.claude', 'settings.json');
      const antigravityMcp = antigravityMcpConfigPath(env);
      const codexUser = 'default_mode_request_user_input = true\n\n[profiles.user]\nmodel = "user-model"\n';
      const claudeJsonUser = '{\n  "numStartups": 1,\n  "mcpServers": {\n    "user": {\n      "command": "user-mcp"\n    }\n  }\n}\n';
      const claudeSettingsUser = '{\n  "permissions": {\n    "allow": [\n      "Bash(ls)"\n    ]\n  }\n}\n';
      const antigravityUser = '{\n  "mcpServers": {\n    "personal": {\n      "command": "my-tool"\n    }\n  }\n}\n';
      writePath(codexConfig, codexUser);
      writePath(claudeJson, claudeJsonUser);
      writePath(claudeSettings, claudeSettingsUser);
      writePath(antigravityMcp, antigravityUser);

      const gate = openHostConfigGate({ env });
      gate.apply([
        { path: codexConfig, fragments: [{ owner: 'architecture', selector: 'mcp_servers.codegraph', kind: 'add', strategy: tomlFragment, value: '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp"]\n' }] },
        { path: claudeJson, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'] } }] },
        { path: claudeSettings, fragments: [{ owner: 'architecture', selector: 'permissions.allow[mcp__codegraph__*]', kind: 'add', strategy: jsonFragment, value: 'mcp__codegraph__*' }] },
        { path: antigravityMcp, fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph', args: ['serve', '--mcp'] } }] },
      ]);

      const tx = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
      const first = retireCodegraphHostConfig(env, tx.backup_root);
      expect(first.map((entry) => [entry.path, entry.action])).toEqual([
        [codexConfig, 'text_removed'],
        [claudeJson, 'text_removed'],
        [claudeSettings, 'text_removed'],
        [antigravityMcp, 'text_removed'],
      ]);
      expect(readFileSync(codexConfig, 'utf8')).toBe(codexUser);
      expect(readFileSync(claudeJson, 'utf8')).toBe(claudeJsonUser);
      expect(readFileSync(claudeSettings, 'utf8')).toBe(claudeSettingsUser);
      expect(readFileSync(antigravityMcp, 'utf8')).toBe(antigravityUser);
      expect(Object.keys(readLedger(hostConfigPaths(env)).codegraph_retired ?? {}).sort()).toEqual(['antigravity', 'claude', 'codex']);
      // Rollback restores all 4 files (including Antigravity mcp_config.json) and the ledger (leaving no retirement markers).
      rollbackInstallHostTransaction(tx);
      expect(readFileSync(codexConfig, 'utf8')).toContain('[mcp_servers.codegraph]');
      expect(JSON.parse(readFileSync(claudeJson, 'utf8')).mcpServers.codegraph).toBeDefined();
      expect(JSON.parse(readFileSync(claudeSettings, 'utf8')).permissions.allow).toContain('mcp__codegraph__*');
      expect(JSON.parse(readFileSync(antigravityMcp, 'utf8')).mcpServers.codegraph).toBeDefined();
      expect(readLedger(hostConfigPaths(env)).files[antigravityMcp]).toBeDefined();
      expect(readLedger(hostConfigPaths(env)).codegraph_retired).toBeUndefined();

      // Committed retirement removes all 4 entries, writes markers for all 3 hosts, and leaves user codegraph binaries untouched; second call is a no-op.
      const tx2 = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
      expect(retireCodegraphHostConfig(env, tx2.backup_root).every((entry) => entry.action === 'text_removed')).toBe(true);
      commitInstallHostTransaction(tx2);
      const committedMarkers = readLedger(hostConfigPaths(env)).codegraph_retired;
      expect(Object.keys(committedMarkers ?? {}).sort()).toEqual(['antigravity', 'claude', 'codex']);
      expect(readFileSync(userCodegraphBin, 'utf8')).toBe('#!/bin/sh\necho user-codegraph\n');
      expect(readFileSync(userCodegraphPkg, 'utf8')).toBe('{"name":"@colbymchenry/codegraph"}\n');
      const tx3 = join(home, 'tx-idempotent');
      mkdirSync(tx3, { recursive: true });
      expect(retireCodegraphHostConfig(env, tx3)).toEqual([]);
      expect(readLedger(hostConfigPaths(env)).codegraph_retired).toEqual(committedMarkers);
    });

    // I2 5-state matrix: absent, edited, recreated-same-bytes (unrecorded), restored-from-backup, replaced-by-link.
    withHome((env) => {
      const home = env.HOME!;
      const codexConfig = join(home, '.codex', 'config.toml');
      const claudeJson = join(home, '.claude.json');
      const claudeSettings = join(home, '.claude', 'settings.json');
      const antigravityMcp = antigravityMcpConfigPath(env);
      const tx = join(home, 'tx-i2');
      mkdirSync(tx, { recursive: true });

      // State 1 (absent): recorded files deleted before update stay absent (never recreated).
      writePath(claudeJson, '{"numStartups":1}\n');
      writePath(antigravityMcp, '{"mcpServers":{}}\n');
      openHostConfigGate({ env }).apply([
        { path: claudeJson, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] },
        { path: antigravityMcp, fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] },
      ]);
      rmSync(claudeJson);
      rmSync(antigravityMcp);
      const absentEntries = retireCodegraphHostConfig(env, tx);
      expect(absentEntries).toEqual([
        { path: claudeJson, action: 'kept_edited', kept: ['mcpServers.codegraph'], uninspected: ['mcpServers.codegraph'] },
        { path: antigravityMcp, action: 'already_absent' },
      ]);
      expect(readLedger(hostConfigPaths(env)).codegraph_retired?.claude).toBeUndefined();
      expect(readLedger(hostConfigPaths(env)).codegraph_retired?.antigravity?.host).toBe('antigravity');
      expect(existsSync(claudeJson)).toBe(false);
      expect(existsSync(antigravityMcp)).toBe(false);
    });

    withHome((env) => {
      const home = env.HOME!;
      const codexConfig = join(home, '.codex', 'config.toml');
      const claudeJson = join(home, '.claude.json');
      const claudeSettings = join(home, '.claude', 'settings.json');
      const antigravityMcp = antigravityMcpConfigPath(env);
      const tx = join(home, 'tx-i2-edited');
      mkdirSync(tx, { recursive: true });

      // State 2 (edited) & State 4 (restored from backup with different bytes): exact bytes stay untouched and kept_edited is reported.
      writePath(codexConfig, 'model = "user"\n');
      writePath(claudeJson, '{"numStartups":1}\n');
      writePath(claudeSettings, '{"permissions":{"allow":["Bash(ls)"]}}\n');
      writePath(antigravityMcp, '{"mcpServers":{}}\n');
      openHostConfigGate({ env }).apply([
        { path: codexConfig, fragments: [{ owner: 'architecture', selector: 'mcp_servers.codegraph', kind: 'add', strategy: tomlFragment, value: '[mcp_servers.codegraph]\ncommand = "codegraph"\n' }] },
        { path: claudeJson, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] },
        { path: claudeSettings, fragments: [{ owner: 'architecture', selector: 'permissions.allow[mcp__codegraph__*]', kind: 'add', strategy: jsonFragment, value: 'mcp__codegraph__*' }] },
        { path: antigravityMcp, fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] },
      ]);
      const editedCodex = 'model = "user"\n[mcp_servers.codegraph]\ncommand = "/custom/codegraph"\n';
      const editedClaudeJson = '{"numStartups":1,"mcpServers":{"codegraph":{"command":"/custom/codegraph"}}}\n';
      const backupSettings = '{"permissions":{"allow":["Bash(ls)","mcp__codegraph__custom"]}}\n';
      const editedAntigravity = '{"mcpServers":{"codegraph":{"command":"/custom/codegraph"}}}\n';
      writeFileSync(codexConfig, editedCodex);
      writeFileSync(claudeJson, editedClaudeJson);
      writeFileSync(claudeSettings, backupSettings);
      writeFileSync(antigravityMcp, editedAntigravity);
      const entries = retireCodegraphHostConfig(env, tx);
      expect(entries.map((entry) => [entry.path, entry.action])).toEqual([
        [codexConfig, 'kept_edited'],
        [claudeJson, 'kept_edited'],
        [claudeSettings, 'released'],
        [antigravityMcp, 'kept_edited'],
      ]);
      expect(readFileSync(codexConfig, 'utf8')).toBe(editedCodex);
      expect(readFileSync(claudeJson, 'utf8')).toBe(editedClaudeJson);
      expect(readFileSync(claudeSettings, 'utf8')).toBe(backupSettings);
      expect(readFileSync(antigravityMcp, 'utf8')).toBe(editedAntigravity);
    });

    withHome((env) => {
      const home = env.HOME!;
      const codexConfig = join(home, '.codex', 'config.toml');
      const claudeJson = join(home, '.claude.json');
      const claudeSettings = join(home, '.claude', 'settings.json');
      const antigravityMcp = antigravityMcpConfigPath(env);
      const tx = join(home, 'tx-i2-unrecorded');
      mkdirSync(tx, { recursive: true });

      // State 3 (recreated with identical bytes, unrecorded in ledger): untouched across all 4 files.
      const unrecordedCodex = '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp"]\n';
      const unrecordedClaudeJson = '{"mcpServers":{"codegraph":{"command":"codegraph","args":["serve","--mcp"]}}}\n';
      const unrecordedSettings = '{"permissions":{"allow":["mcp__codegraph__*"]}}\n';
      const unrecordedAntigravity = '{"mcpServers":{"codegraph":{"command":"codegraph","args":["serve","--mcp"]}}}\n';
      writePath(codexConfig, unrecordedCodex);
      writePath(claudeJson, unrecordedClaudeJson);
      writePath(claudeSettings, unrecordedSettings);
      writePath(antigravityMcp, unrecordedAntigravity);
      expect(retireCodegraphHostConfig(env, tx)).toEqual([]);
      expect(Object.keys(readLedger(hostConfigPaths(env)).codegraph_retired ?? {}).sort()).toEqual(['antigravity', 'claude', 'codex']);
      expect(readFileSync(codexConfig, 'utf8')).toBe(unrecordedCodex);
      expect(readFileSync(claudeJson, 'utf8')).toBe(unrecordedClaudeJson);
      expect(readFileSync(claudeSettings, 'utf8')).toBe(unrecordedSettings);
      expect(readFileSync(antigravityMcp, 'utf8')).toBe(unrecordedAntigravity);

      // Corrupt ledger fails closed with HostConfigError and writes nothing.
      writePath(hostConfigPaths(env).ledger, '{not-json');
      expect(() => retireCodegraphHostConfig(env, tx)).toThrow(HostConfigError);
      expect(readFileSync(codexConfig, 'utf8')).toBe(unrecordedCodex);
    });

    if (process.platform !== 'win32') {
      withHome((env) => {
        const home = env.HOME!;
        const antigravityMcp = antigravityMcpConfigPath(env);
        const claudeJson = join(home, '.claude.json');
        const tx = join(home, 'tx-i2-links');
        mkdirSync(tx, { recursive: true });

        // State 5 (replaced by a link):
        // (a) Unrecorded ~/.gemini symlink is untouched.
        const externalDir = join(home, 'external-gemini');
        writePath(join(externalDir, 'config', 'mcp_config.json'), '{"mcpServers":{"codegraph":{"command":"codegraph"}}}\n');
        symlinkSync(externalDir, join(home, '.gemini'), 'dir');
        expect(retireCodegraphHostConfig(env, tx)).toEqual([]);
        expect(readFileSync(join(externalDir, 'config', 'mcp_config.json'), 'utf8')).toContain('codegraph');
        rmSync(join(home, '.gemini'));

        // (b) Recorded Antigravity mcp_config.json replaced by a symlink fails closed with AntigravityHooksPathError.
        writePath(antigravityMcp, '{"mcpServers":{}}\n');
        openHostConfigGate({ env }).apply([{ path: antigravityMcp, fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] }]);
        const outsideTarget = join(home, 'outside-mcp.json');
        writePath(outsideTarget, readFileSync(antigravityMcp, 'utf8'));
        rmSync(antigravityMcp);
        symlinkSync(outsideTarget, antigravityMcp);
        expect(() => retireCodegraphHostConfig(env, tx)).toThrow(AntigravityHooksPathError);
        expect(readFileSync(outsideTarget, 'utf8')).toContain('codegraph');
        rmSync(antigravityMcp);
        writePath(antigravityMcp, readFileSync(outsideTarget, 'utf8'));

        // (c) Recorded ~/.claude.json replaced by a symlink pointing to an unrecorded target leaves target untouched; pointing inside ~/.repo-harness fails closed.
        writePath(claudeJson, '{"numStartups":1}\n');
        openHostConfigGate({ env }).apply([{ path: claudeJson, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] }]);
        const unrecordedLinkTarget = join(home, 'other-claude.json');
        const unrecordedLinkBytes = '{"numStartups":1,"mcpServers":{"codegraph":{"command":"codegraph"}}}\n';
        writePath(unrecordedLinkTarget, unrecordedLinkBytes);
        rmSync(claudeJson);
        symlinkSync(unrecordedLinkTarget, claudeJson);
        retireCodegraphHostConfig(env, tx);
        expect(readFileSync(unrecordedLinkTarget, 'utf8')).toBe(unrecordedLinkBytes);
        rmSync(claudeJson);
        const insideHarness = join(home, '.repo-harness', 'victim.json');
        writePath(insideHarness, unrecordedLinkBytes);
        symlinkSync(insideHarness, claudeJson);
        expect(() => retireCodegraphHostConfig(env, tx)).toThrow(HostConfigError);
        expect(readFileSync(insideHarness, 'utf8')).toBe(unrecordedLinkBytes);
      });
    }
  });

  test('retireCodegraphHostConfig narrows TOML syntax handling strictly to config.toml and fails closed on corrupt transaction snapshots', () => withHome((env) => {
    const home = env.HOME!;
    const codexConfig = join(home, '.codex', 'config.toml');
    writePath(codexConfig, 'model = "user"\n');
    openHostConfigGate({ env }).apply([
      { path: codexConfig, fragments: [{ owner: 'architecture', selector: 'mcp_servers.codegraph', kind: 'add', strategy: tomlFragment, value: '[mcp_servers.codegraph]\ncommand = "codegraph"\n' }] },
    ]);
    const tx = join(home, 'tx-corrupt-snapshots');
    mkdirSync(tx, { recursive: true });
    writeFileSync(join(tx, 'host-config-files.json'), '{corrupt-snapshot-json');
    expect(() => retireCodegraphHostConfig(env, tx, 'codex')).toThrow(SyntaxError);
    expect(readFileSync(codexConfig, 'utf8')).toContain('[mcp_servers.codegraph]');
    expect(readLedger(hostConfigPaths(env)).codegraph_retired).toBeUndefined();
  }));

  test('retireCodegraphHostConfig scopes markers by target, marks hosts with no CodeGraph record, and clears markers on transaction rollback', () => withHome((env) => {
    const home = env.HOME!;
    const paths = hostConfigPaths(env);
    const tx1 = join(home, 'tx-codex');
    mkdirSync(tx1, { recursive: true });
    expect(retireCodegraphHostConfig(env, tx1, 'codex')).toEqual([]);
    const afterCodex = readLedger(paths).codegraph_retired;
    expect(Object.keys(afterCodex ?? {})).toEqual(['codex']);
    expect(afterCodex?.codex?.host).toBe('codex');

    // Rollback of a subsequent full retirement restores the codex-only ledger snapshot without claude/antigravity markers.
    const snapshotBeforeFull = readFileSync(paths.ledger);
    const txRollback = join(home, 'tx-full-rollback');
    mkdirSync(txRollback, { recursive: true });
    expect(retireCodegraphHostConfig(env, txRollback, 'both')).toEqual([]);
    expect(Object.keys(readLedger(paths).codegraph_retired ?? {}).sort()).toEqual(['antigravity', 'claude', 'codex']);
    expect(rollbackHostConfigTransaction(paths, snapshotBeforeFull, txRollback).unresolved).toEqual([]);
    expect(readLedger(paths).codegraph_retired).toEqual(afterCodex);

    // Committed full retirement fills claude and antigravity while preserving the existing codex marker.
    const txFull = join(home, 'tx-full-commit');
    mkdirSync(txFull, { recursive: true });
    expect(retireCodegraphHostConfig(env, txFull, 'both')).toEqual([]);
    const afterFull = readLedger(paths).codegraph_retired;
    expect(afterFull?.codex).toEqual(afterCodex?.codex);
    expect(Object.keys(afterFull ?? {}).sort()).toEqual(['antigravity', 'claude', 'codex']);
  }));

  test('refused selector lookups suppress codegraph_retired in both preview and apply while real user edits still record the marker', () => {
    const markerSelectors = (env: NodeJS.ProcessEnv, target: 'codex' | 'claude' | 'antigravity' | 'both' = 'both') =>
      previewCodegraphHostConfigRetirement(env, target).items
        .filter((item) => item.selector.startsWith('codegraph_retired.'))
        .map((item) => item.selector);

    // Malformed ~/.claude.json, malformed Antigravity mcp_config.json, and valid Codex TOML with unisolatable CodeGraph table.
    withHome((env) => {
      const home = env.HOME!;
      const codexConfig = join(home, '.codex', 'config.toml');
      const claudeJson = join(home, '.claude.json');
      const antigravityMcp = antigravityMcpConfigPath(env);
      writePath(codexConfig, 'model = "user"\n');
      writePath(claudeJson, '{"numStartups":1}\n');
      writePath(antigravityMcp, '{"mcpServers":{}}\n');
      openHostConfigGate({ env }).apply([
        { path: codexConfig, fragments: [{ owner: 'architecture', selector: 'mcp_servers.codegraph', kind: 'add', strategy: tomlFragment, value: '[mcp_servers.codegraph]\ncommand = "codegraph"\n' }] },
        { path: claudeJson, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] },
        { path: antigravityMcp, fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] },
      ]);
      writeFileSync(codexConfig, 'model = "user"\nmcp_servers = { codegraph = { command = "codegraph" } }\n');
      writeFileSync(claudeJson, '{malformed-claude-json');
      writeFileSync(antigravityMcp, '{malformed-antigravity-json');

      expect(markerSelectors(env, 'both')).toEqual([]);
      const tx = join(home, 'tx-refused');
      mkdirSync(tx, { recursive: true });
      const entries = retireCodegraphHostConfig(env, tx, 'both');
      expect(entries.map((entry) => [entry.path, entry.action])).toEqual([
        [codexConfig, 'kept_edited'],
        [claudeJson, 'kept_edited'],
        [antigravityMcp, 'kept_edited'],
      ]);
      expect(readLedger(hostConfigPaths(env)).codegraph_retired).toBeUndefined();
    });

    // Malformed ~/.claude/settings.json and ambiguous repeated permissions.allow / allowedTools entries suppress claude marker.
    for (const [label, brokenSettings] of [
      ['malformed', '{malformed-settings-json'],
      ['ambiguous', '{"permissions":{"allow":["Bash(ls)","mcp__codegraph__*","mcp__codegraph__*"]}}\n'],
    ] as const) {
      withHome((env) => {
        const home = env.HOME!;
        const claudeSettings = join(home, '.claude', 'settings.json');
        writePath(claudeSettings, '{"permissions":{"allow":["Bash(ls)"]}}\n');
        openHostConfigGate({ env }).apply([
          { path: claudeSettings, fragments: [{ owner: 'architecture', selector: 'permissions.allow[mcp__codegraph__*]', kind: 'add', strategy: jsonFragment, value: 'mcp__codegraph__*' }] },
        ]);
        writeFileSync(claudeSettings, brokenSettings);

        expect(markerSelectors(env, 'claude'), label).toEqual([]);
        const tx = join(home, `tx-claude-${label}`);
        mkdirSync(tx, { recursive: true });
        const claudeEntries = retireCodegraphHostConfig(env, tx, 'claude');
        expect(claudeEntries).toEqual([
          { path: claudeSettings, action: 'kept_edited', kept: ['permissions.allow[mcp__codegraph__*]'], uninspected: ['permissions.allow[mcp__codegraph__*]'] },
        ]);
        expect(formatRetiredCodegraphHostConfigEntry(claudeEntries[0]!)).toBe(
          `kept_edited ${claudeSettings}: rh could not inspect permissions.allow[mcp__codegraph__*]; fix the file and run rh update`,
        );
        expect(readLedger(hostConfigPaths(env)).codegraph_retired?.claude).toBeUndefined();
      });
    }

    // Dangling ~/.claude.json symlink (target moved aside) gives no claude marker in preview or apply.
    withHome((env) => {
      const home = env.HOME!;
      const claudeJson = join(home, '.claude.json');
      const targetFile = join(home, 'dotfiles', 'claude.json');
      writePath(targetFile, '{"numStartups":1}\n');
      symlinkSync(targetFile, claudeJson);
      openHostConfigGate({ env }).apply([
        { path: claudeJson, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] },
      ]);
      rmSync(targetFile);

      expect(markerSelectors(env, 'claude')).toEqual([]);
      const tx = join(home, 'tx-claude-dangling');
      mkdirSync(tx, { recursive: true });
      const danglingEntries = retireCodegraphHostConfig(env, tx, 'claude');
      expect(danglingEntries).toEqual([
        { path: targetFile, action: 'kept_edited', kept: ['mcpServers.codegraph'], uninspected: ['mcpServers.codegraph'] },
      ]);
      expect(formatRetiredCodegraphHostConfigEntry(danglingEntries[0]!)).toBe(
        `kept_edited ${targetFile}: rh could not inspect mcpServers.codegraph; fix the file and run rh update`,
      );
      expect(formatRetiredCodegraphHostConfigEntry({ path: targetFile, action: 'failed' })).toContain('marker was not recorded');
      expect(readLedger(hostConfigPaths(env)).codegraph_retired?.claude).toBeUndefined();
    });

    // Filtered missing files (~/.codex/config.toml and ~/.claude/settings.json) give no marker in preview or apply.
    withHome((env) => {
      const home = env.HOME!;
      const codexConfig = join(home, '.codex', 'config.toml');
      const claudeSettings = join(home, '.claude', 'settings.json');
      writePath(codexConfig, 'model = "user"\n');
      writePath(claudeSettings, '{"permissions":{"allow":["Bash(ls)"]}}\n');
      openHostConfigGate({ env }).apply([
        { path: codexConfig, fragments: [{ owner: 'architecture', selector: 'mcp_servers.codegraph', kind: 'add', strategy: tomlFragment, value: '[mcp_servers.codegraph]\ncommand = "codegraph"\n' }] },
        { path: claudeSettings, fragments: [{ owner: 'architecture', selector: 'permissions.allow[mcp__codegraph__*]', kind: 'add', strategy: jsonFragment, value: 'mcp__codegraph__*' }] },
      ]);
      rmSync(codexConfig);
      rmSync(claudeSettings);

      expect(markerSelectors(env, 'both')).toEqual(['codegraph_retired.antigravity']);
      const tx = join(home, 'tx-filtered-missing');
      mkdirSync(tx, { recursive: true });
      const missingEntries = retireCodegraphHostConfig(env, tx, 'both');
      expect(missingEntries).toEqual([
        { path: codexConfig, action: 'kept_edited', kept: ['mcp_servers.codegraph'], uninspected: ['mcp_servers.codegraph'] },
        { path: claudeSettings, action: 'kept_edited', kept: ['permissions.allow[mcp__codegraph__*]'], uninspected: ['permissions.allow[mcp__codegraph__*]'] },
      ]);
      expect(Object.keys(readLedger(hostConfigPaths(env)).codegraph_retired ?? {})).toEqual(['antigravity']);
    });

    // Real kept_edited (valid file whose recorded value the user edited) still previews and writes the marker.
    withHome((env) => {
      const home = env.HOME!;
      const claudeJson = join(home, '.claude.json');
      writePath(claudeJson, '{"numStartups":1}\n');
      openHostConfigGate({ env }).apply([
        { path: claudeJson, backup: 'overrides-only', fragments: [{ owner: 'architecture', selector: 'mcpServers.codegraph', kind: 'add', strategy: jsonFragment, value: { command: 'codegraph' } }] },
      ]);
      writeFileSync(claudeJson, '{"numStartups":1,"mcpServers":{"codegraph":{"command":"/custom/codegraph"}}}\n');

      expect(markerSelectors(env, 'claude')).toEqual(['codegraph_retired.claude']);
      const tx = join(home, 'tx-real-edited');
      mkdirSync(tx, { recursive: true });
      expect(retireCodegraphHostConfig(env, tx, 'claude')).toEqual([
        { path: claudeJson, action: 'kept_edited', kept: ['mcpServers.codegraph'] },
      ]);
      expect(readLedger(hostConfigPaths(env)).codegraph_retired?.claude?.host).toBe('claude');
    });
  });

  test('migrating a 0.34.0-shaped protocol 3 manifest discards retired ~/.bun/bin/codegraph and @colbymchenry/codegraph records without touching user files', () => withHome((env) => {
    const home = env.HOME!;
    const bunRoot = env.BUN_INSTALL!;
    const launcher = join(bunRoot, 'bin', 'codegraph');
    const pkgDir = join(bunRoot, 'install', 'global', 'node_modules', '@colbymchenry', 'codegraph');
    const pkgFile = join(pkgDir, 'package.json');
    const skill = join(home, '.codex', 'skills', 'repo-harness-architecture');
    writePath(launcher, '#!/bin/sh\necho user-codegraph\n');
    writePath(pkgFile, '{"name":"@colbymchenry/codegraph"}\n');
    writePath(join(skill, 'SKILL.md'), '# architecture\n');
    const launcherHash = `sha256:${createHash('sha256').update(readFileSync(launcher)).digest('hex')}`;
    const pkgHash = hashManagedTree(pkgDir);
    const skillSurface = {
      owner: 'architecture',
      path: skill,
      authority: 'repo-harness-install-transaction',
      removal: 'managed-surfaces-only',
      type: 'directory-copy',
      managed_marker: 'transaction-created-directory',
      content_hash: hashManagedTree(skill),
      symlink_target: null,
    };
    const fileLauncherSurface = {
      owner: 'architecture',
      path: launcher,
      authority: 'repo-harness-install-transaction',
      removal: 'managed-surfaces-only',
      type: 'managed-file',
      managed_marker: 'transaction-created-file',
      content_hash: launcherHash,
      symlink_target: null,
    };
    const pkgDirSurface = {
      owner: 'architecture',
      path: pkgDir,
      authority: 'repo-harness-install-transaction',
      removal: 'managed-surfaces-only',
      type: 'directory-copy',
      managed_marker: 'transaction-created-directory',
      content_hash: pkgHash,
      symlink_target: null,
    };
    const symlinkLauncherSurface = {
      owner: 'architecture',
      path: launcher,
      authority: 'repo-harness-install-transaction',
      removal: 'managed-surfaces-only',
      type: 'symlink',
      managed_marker: null,
      content_hash: null,
      symlink_target: '../install/global/node_modules/@colbymchenry/codegraph/bin/codegraph',
    };

    // File launcher + package dir in current, symlink launcher in previous (0.34.0 upgrade shapes).
    writePath(installStateFixturePath(env), JSON.stringify({
      protocol: 3,
      ...versions(['architecture']),
      selection: ['architecture'],
      transaction_id: 'legacy-0-34-0',
      applied_at: '2026-08-01T00:00:00.000Z',
      ownership_manifest: [skillSurface, fileLauncherSurface, pkgDirSurface],
      previous: {
        protocol: 3,
        ...versions(['architecture']),
        selection: ['architecture'],
        transaction_id: 'legacy-0-34-0-prev',
        applied_at: '2026-07-01T00:00:00.000Z',
        ownership_manifest: [skillSurface, symlinkLauncherSurface],
      },
    }));

    migrateInstallState(env);
    const migrated = JSON.parse(readFileSync(installStateFixturePath(env), 'utf8'));
    expect(migrated.protocol).toBe(5);
    const migratedPaths = readPathRecords(env);
    expect(migratedPaths[pathRecordKey(env, skill)]?.owner).toBe('architecture');
    expect(migratedPaths[pathRecordKey(env, launcher)]).toBeUndefined();
    expect(migratedPaths[pathRecordKey(env, pkgDir)]).toBeUndefined();
    expect(readFileSync(launcher, 'utf8')).toBe('#!/bin/sh\necho user-codegraph\n');
    expect(readFileSync(pkgFile, 'utf8')).toBe('{"name":"@colbymchenry/codegraph"}\n');

    // A malformed owner (e.g. `core` claiming ~/.bun/bin/codegraph) still fails closed.
    writePath(installStateFixturePath(env), JSON.stringify({
      protocol: 3,
      ...versions(['architecture']),
      selection: ['architecture'],
      transaction_id: 'spoofed-owner',
      applied_at: '2026-08-02T00:00:00.000Z',
      ownership_manifest: [{ ...fileLauncherSurface, owner: 'core' }],
      previous: null,
    }));
    expect(installStateCode(() => migrateInstallState(env))).toBe('install_state_invalid_ownership');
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
    for (const [id, command] of [['mcp', 'mcp serve'], ['strategy-memory', 'strategy']] as const) {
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
    for (const path of ['seats council', 'board dispatch', 'board advisor-timer start', 'autopilot status', 'review round', 'review collect', 'quota', 'herdr notify start', 'worktrees runtime', 'worktrees notify-merged', 'operator serve']) {
      const command = resolveCommand(path);
      expect(() => assertCommandRunsInEnvironment('cloud', command), path).toThrow(RemoteOnlyCommandError);
      expect(() => assertCommandRunsInEnvironment('local', command), path).not.toThrow();
      expect(() => assertCommandRunsInEnvironment(null, command), path).not.toThrow();
    }
    for (const path of ['board merge', 'board post', 'board read', 'review publish', 'state resolve', 'worktrees start', 'install', 'doctor', 'security scan']) {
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
    expect(() => assertPluginCommandSelected(selection, 'mcp', 'mcp serve', neither)).toThrow('HOME is required and must be an absolute path');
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
        lines: ['[plugins] not selected mcp, operator, peer-runtime: an explicit list does not grow; to add them, run: rh install --plugins architecture,mcp,operator,peer-runtime,product'], committed: null,
      },
      {
        name: 'explicit list without operator and peer-runtime: the repair adds both', selection: ['mcp'], recorded: ['mcp'], pi: [false, false], ran: ['mcp'],
        lines: ['[plugins] not selected operator, peer-runtime: an explicit list does not grow; to add them, run: rh install --plugins mcp,operator,peer-runtime'], committed: null,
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

  /**
   * A release before #2896 on disk: a protocol 3 state whose manifest owns a skill copy, a fleet file and the Pi
   * package, a fleet receipt for a file that the user keeps, and a protocol 1 ledger with a file, a fragment and
   * a directory record. The update parent migrates it; the stub hands off to a candidate, so nothing else writes.
   */
  function withProtocol3Release(run: (fixture: { env: NodeJS.ProcessEnv; skill: string; fleet: string; kept: string; manifest: (paths: readonly string[]) => object[]; update: () => void }) => void): void {
    withHome((base) => {
      const env = withPi(base);
      const home = env.HOME!;
      const skill = join(home, '.codex', 'skills', 'repo-harness-cross-review');
      const fleet = join(home, '.codex', 'agents', 'explorer.toml');
      const kept = join(home, '.claude', 'agents', 'explorer.md');
      writePath(join(skill, 'SKILL.md'), '# skill\n');
      writePath(fleet, '# fleet\n');
      writePath(kept, '# kept by the user\n');
      const surface = (path: string) => ({ owner: path === skill ? 'cross-review' : 'core', path, authority: 'repo-harness-install-transaction', removal: 'managed-surfaces-only',
        type: path === skill ? 'directory-copy' : 'managed-file', managed_marker: path === skill ? 'transaction-created-directory' : 'transaction-created-file',
        content_hash: path === skill ? hashManagedTree(path) : `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`, symlink_target: null });
      const piPackage = { owner: 'pi', path: bunGlobalPackageRoot(env)!, authority: 'repo-harness-install-transaction', removal: 'managed-surfaces-only',
        type: 'pi-package', managed_marker: 'pi-package-source', content_hash: null, symlink_target: null };
      const manifest = (paths: readonly string[]) => [...paths.map(surface), piPackage];
      writePath(installStateFixturePath(env), JSON.stringify({ protocol: 3, ...versions(ALL_WITH_PI), selection: 'all', transaction_id: 'released', applied_at: '2026-11-01T00:00:00.000Z',
        previous: null, ownership_manifest: manifest([skill, fleet]) }));
      writePath(join(home, '.repo-harness', 'agent-fleet-user-managed.json'), JSON.stringify({ protocol: 1, authority: 'user-managed-agent-fleet', accepted_at: '2026-11-01T00:00:00.000Z',
        files: [{ path: kept, sha256: `sha256:${createHash('sha256').update(readFileSync(kept)).digest('hex')}` }] }));
      const tool = join(home, '.tool', 'tool.toml');
      openHostConfigGate({ env }).apply([{ path: tool, fragments: [{ owner: 'architecture', selector: 'mcp_servers.codegraph', kind: 'add', strategy: tomlFragment, value: '[mcp_servers.codegraph]\ncommand = "cg"\n' }] }]);
      const { paths: _paths, retired: _retired, recovery: _recovery, tools: _tools, ...textRecords } = JSON.parse(readFileSync(hostConfigPaths(env).ledger, 'utf-8'));
      writePath(hostConfigPaths(env).ledger, JSON.stringify({ ...textRecords, protocol: 1 }));
      const update = () => expect(runTransactionalRuntimeRefresh({ env, cwd: home, target: 'both' },
        (): GlobalRuntimeResult => ({ exitCode: 0, steps: [{ step: CANDIDATE_RECONCILE_STEP, status: 'ok' }], lines: [], stdout: '', stderr: '' })).exitCode).toBe(0);
      run({ env, skill, fleet, kept, manifest, update });
    });
  }

  test('the update entry moves a protocol 3 manifest, a fleet receipt and a protocol 1 ledger into path records once', () => withProtocol3Release(({ env, skill, fleet, kept, update }) => {
    const ledgerPath = hostConfigPaths(env).ledger;
    const textRecords = JSON.parse(readFileSync(ledgerPath, 'utf-8'));
    expect(() => readPathRecords(env)).toThrow('run: rh update');
    update();
    const created = (path: string, owner: string, committed: object) => ({ owner, host: path === kept ? 'claude' : 'codex', kind: 'created', baseline: { state: 'unknown' }, committed });
    const sha = (path: string) => `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
    expect(readPathRecords(env) as object).toEqual({
      // The one-shot move adopts each converted entry that still holds what the manifest recorded (JD 7001045792).
      [pathRecordKey(env, fleet)]: { ...created(fleet, 'core', { type: 'file', sha256: sha(fleet) }), identity: observeEntryIdentity(fleet) },
      [pathRecordKey(env, kept)]: { ...created(kept, 'core', { type: 'file', sha256: sha(kept) }), kind: 'user_managed' },
      [pathRecordKey(env, skill)]: { ...created(skill, 'cross-review', { type: 'directory', sha256: hashManagedTree(skill) }), identity: observeEntryIdentity(skill) },
    });
    const { paths: _paths, ...migrated } = JSON.parse(readFileSync(ledgerPath, 'utf-8'));
    expect(migrated).toEqual({ ...textRecords, protocol: 5, retired: [], recovery: [], tools: {} });
    const state = JSON.parse(readFileSync(installStateFixturePath(env), 'utf-8'));
    // The manifest claims the Pi package, but its entry is not in the Pi settings: no record.
    expect([state.protocol, 'pi_packages' in state, 'ownership_manifest' in state, ownedPiPackages(env)]).toEqual([5, false, false, []]);
    expect(existsSync(join(env.HOME!, '.repo-harness', 'agent-fleet-user-managed.json'))).toBe(false);

    const bytes = [ledgerPath, installStateFixturePath(env)].map(path => readFileSync(path));
    update();
    expect([ledgerPath, installStateFixturePath(env)].map(path => readFileSync(path))).toEqual(bytes);
  }), 60_000);

  test('under an rh 0.34.0 parent a failed candidate keeps the entries that its migration converted and puts back the files that the parent does not restore', () => withProtocol3Release(({ env, skill, fleet }) => {
    const unrestored = [hostConfigPaths(env).ledger, join(env.HOME!, '.repo-harness', 'agent-fleet-user-managed.json')];
    const parentBytes = unrestored.map(path => readFileSync(path));
    const state = readFileSync(installStateFixturePath(env));
    const migrate = () => { migrateInstallState(env); migrateRuntimeHostConfig(env); };
    // A 0.34.0 parent's transaction directory holds no owner record, and it snapshots neither file.
    const stopped = mkdtempSync(join(env.HOME!, 'install-'));
    expect(() => migrateInParentTransaction(stopped, env, () => { migrate(); throw new Error('migration stopped'); })).toThrow('migration stopped');
    expect(unrestored.map(path => readFileSync(path))).toEqual(parentBytes);
    // The parent's rollback restores the state, which it snapshots; the next candidate migrates again.
    writeFileSync(installStateFixturePath(env), state);

    const failed = mkdtempSync(join(env.HOME!, 'install-'));
    migrateInParentTransaction(failed, env, migrate);
    expect([readPathRecords(env)[pathRecordKey(env, skill)]?.kind, existsSync(unrestored[1]!)]).toEqual(['created', false]);
    const added = join(env.HOME!, '.codex', 'skills', 'repo-harness-candidate');
    openHostConfigGate({ env }).writePaths([{ path: added, owner: 'core', entry: { type: 'symlink', target: skill } }], { transaction: failed });
    rollbackRuntimeHostConfig(failed, env);
    expect([existsSync(skill), existsSync(fleet), lstatSync(added, { throwIfNoEntry: false }), ...unrestored.map(path => readFileSync(path))])
      .toEqual([true, true, undefined, ...parentBytes]);
  }), 60_000);

  test('under an rh 0.34.0 parent a migration that stops at a malformed fleet receipt puts the ledger back and leaves the receipt link as it is', () => withProtocol3Release(({ env }) => {
    const ledger = hostConfigPaths(env).ledger;
    const parentLedger = readFileSync(ledger);
    const receipt = join(env.HOME!, '.repo-harness', 'agent-fleet-user-managed.json');
    const target = join(env.HOME!, 'fleet-receipt.json');
    writeFileSync(target, '{');
    rmSync(receipt);
    symlinkSync(target, receipt);
    const backupRoot = mkdtempSync(join(env.HOME!, 'install-'));
    expect(() => migrateInParentTransaction(backupRoot, env, () => { migrateInstallState(env); migrateRuntimeHostConfig(env); })).toThrow('the agent fleet receipt is malformed');
    expect([readFileSync(ledger), lstatSync(receipt).isSymbolicLink(), readlinkSync(receipt), readFileSync(target, 'utf-8')]).toEqual([parentLedger, true, target, '{']);
  }), 60_000);

  test('a protocol 3 state restored over the ledger migrates again: its manifest replaces the created records, and user-managed records stay', () => withProtocol3Release(({ env, skill, fleet, kept, manifest, update }) => {
    update();
    const migrated = readPathRecords(env);
    // A released parent's rollback restores its protocol 3 state, whose manifest no longer holds the fleet file, and not the ledger.
    writePath(installStateFixturePath(env), JSON.stringify({ protocol: 3, ...versions(ALL_WITH_PI), selection: 'all', transaction_id: 'restored', applied_at: '2026-11-02T00:00:00.000Z',
      previous: null, ownership_manifest: manifest([skill]) }));
    update();
    expect(readPathRecords(env)).toEqual({ [pathRecordKey(env, kept)]: migrated[pathRecordKey(env, kept)], [pathRecordKey(env, skill)]: migrated[pathRecordKey(env, skill)] });
    expect(ownedPath(env, fleet)).toBeNull();
  }), 60_000);

  test('after a candidate handoff the parent leaves the install state to the candidate', () => withHome((env) => {
    writeManagedHostSurfaces(env, ALL_PLUGINS);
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
    const customContent = readFileSync(custom, 'utf-8').replace('model = "gpt-6-luna"', 'model = "gpt-6.1-sol"');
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
    const names = ['obsidian-markdown', 'obsidian-cli', 'reverse-skill-router'];
    for (const name of names) writePath(join(env.HOME!, '.agents', 'skills', name, 'SKILL.md'), `# ${name}\n`);
    const lock = skillLock(env);
    writePath(lock, `${JSON.stringify({ version: 3, skills: {
      'obsidian-markdown': { source: 'user/obsidian' },
      'reverse-skill-router': { source: 'user/reverse' },
    } }, null, 2)}\n`);

    const first = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    for (const name of names) {
      const destination = join(env.HOME!, '.codex', 'skills', name);
      if (name === 'reverse-skill-router') symlinkSync(join(env.HOME!, '.agents', 'skills', name), destination);
      else openHostConfigGate({ env }).writePaths([{ path: destination, owner: 'strategy-memory', entry: { type: 'symlink', target: join(env.HOME!, '.agents/skills', name) } }], { transaction: first.backup_root });
    }
    applyInstallSelection('all', ALL_PLUGINS, env, new Date('2026-01-01T00:00:00Z'), first);
    commitInstallHostTransaction(first);
    expect(ownedPath(env, join(env.HOME!, '.codex', 'skills', 'obsidian-markdown'))?.owner).toBe('strategy-memory');
    expect(records(env).some(({ path }) => path.includes('/reverse-skill-router'))).toBe(false);

    const second = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    prepareInstallSelectionSwitch([], env, second.backup_root, 'local');
    applyInstallSelection([], [], env, new Date('2026-01-02T00:00:00Z'), second);
    commitInstallHostTransaction(second);

    expect(existsSync(join(env.HOME!, '.codex', 'skills', 'obsidian-markdown'))).toBe(false);
    expect(existsSync(join(env.HOME!, '.agents', 'skills', 'obsidian-markdown', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(env.HOME!, '.codex', 'skills', 'reverse-skill-router', 'SKILL.md'))).toBe(true);
    expect(JSON.parse(readFileSync(lock, 'utf-8')).skills).toEqual({
      'obsidian-markdown': { source: 'user/obsidian' },
      'reverse-skill-router': { source: 'user/reverse' },
    });
  }));

  // Every other multi-call selection test in this file drops plugins or
  // reapplies the same selection; this one goes from core only to all.
  test('a selection upgrade adds ownership for newly selected plugins without disturbing prior ones', () => withHome((env) => {
    writeManagedHostSurfaces(env);
    const core = applyInstallSelection([], [], env, new Date('2026-01-01T00:00:00Z'));
    expect(enabledPlugins(core.state)).toEqual([]);
    expect(installStateStatus(core.state, env).drift.status).toBe('consistent');
    const canonicalSkillBefore = readFileSync(join(env.HOME!, '.codex', 'skills', 'repo-harness', 'src/cli/commands/state.ts'), 'utf-8');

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
    expect(readFileSync(join(env.HOME!, '.codex', 'skills', 'repo-harness', 'src/cli/commands/state.ts'), 'utf-8')).toBe(canonicalSkillBefore);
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

  test('switching away from Pi removes the provider entry it installed and leaves a user version', () => withHome(base => {
    const env = withPi(base);
    recordPluginSelection(env, ['pi']);
    expect(installPiAntigravityPackage(true, env).created).toBe(true);
    const settings = join(env.HOME!, '.pi/agent/settings.json');
    const userSource = 'npm:pi-antigravity-acp-provider@0.0.1';
    writePath(settings, JSON.stringify({ packages: [PI_ANTIGRAVITY_SOURCE, userSource] }));
    const transaction = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    expect(prepareInstallSelectionSwitch([], env, transaction.backup_root, 'local')).toContain(PI_ANTIGRAVITY_SOURCE);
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
