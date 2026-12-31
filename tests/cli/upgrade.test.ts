import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join, relative } from 'path';
import { formatUpgradeResult, installOwnershipReader, runUpgrade, runUpgradeDecide, UPGRADE_AUDIT_MAX_RECORDS } from '../../src/cli/commands/upgrade';
import { runAdoptionApply } from '../../src/cli/commands/adoption-plan';
import { planAdoption } from '../../src/effects/adoption/plan';
import { LEGACY_WORKTREE_PROVIDER_DEFERRED, runLegacyWorktreeCleanup } from '../../src/effects/upgrade/legacy-worktree-cleanup';
import { localMergeMode, planManagedWorktreeSweep, sweepManagedWorktrees, type WorktreeSweepPlan } from '../../src/effects/state/coordination-worktree-topology';
import { taskWorkspaceKey } from '../../src/effects/git/repository-identity';
import { legacyPathSnapshot, planLegacyLeftovers } from '../../src/effects/upgrade/legacy-inventory';
import { readInstallState, withHostConfigTransaction } from '../../src/cli/installer/install-profile';
import { stageInstalledSkillCopy } from '../../src/cli/installer/skill-sync';
import { openHostConfigGate } from '../../src/effects/host-config/gate';
import { observeEntryIdentity } from '../../src/effects/host-config/whole-path';
import { hardDependencyPluginIds } from '../../src/core/skill-surface/plugin-manifest';
import { hashManagedTree } from '../../src/effects/managed-tree';
import { readLedger, readVault, vaultPath } from '../../src/effects/host-config/store';
import { repositoryConfigPaths, resolveHostConfigRepository } from '../../src/effects/host-config/repository';
import { applyGlobalContextRefresh, globalContextPath, preflightGlobalContextRefresh, renderGlobalRulesBlock, renderHarnessWorkflowBlock } from '../../src/cli/installer/global-context';
import expectedReleaseInventory from './upgrade.expected.json';
import workflowContract from '../../assets/workflow-contract.v1.json';
import { RELEASED_PROJECT, writeOlderSkill, writeTree } from '../helpers/upgrade-fixtures';
import { formatRegisteredUpgradeResult, runRegisteredUpgrade, type RegisteredRepoResult } from '../../src/cli/commands/upgrade-registered';
import { adoptedRepo, commitAll, git, registeredReposFixture, worktreeSnapshot, writeRegistry, type RegisteredReposFixture } from '../helpers/registered-repos';
// The sweep's process inventory is a fixture input: Linux CI cannot prove that /proc lists every process.
import { setControlledWorktreeProcesses } from '../helpers/controlled-worktree-processes';
import type { WorktreeProcess } from '../../src/effects/git/worktree-processes';
import { FLOOR_COMMANDS, installStateFixturePath, PRE_FLOOR_HOSTS, RETIRED_CLI_LINES, seedPathRecords } from '../helpers/install-ownership';
import type { PathRecord } from '../../src/core/host-config/types';
import { ownedPath, pathRecordHost, pathRecordKey, readPathRecords } from '../../src/effects/host-config/path-records';

const ROOT = join(import.meta.dir, '../..');
const CLI = join(ROOT, 'src/cli/index.ts');
/** Include all file bytes and links. Never follow a link into another tree. */
function tree(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  function walk(dir: string): void {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const rel = relative(root, path);
      if (stat.isSymbolicLink()) result[rel] = `link:${readlinkSync(path)}`;
      else if (stat.isDirectory()) { result[rel] = 'directory'; walk(path); }
      else result[rel] = readFileSync(path).toString('base64');
    }
  }
  walk(root);
  return result;
}
function sandbox(run: (opts: { cwd: string; home: string; packageRoot: string }) => void, fixtures = true): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'upgrade-real-release-')));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(cwd); mkdirSync(home);
  expect(spawnSync('git', ['init', '-q', cwd]).status).toBe(0);
  if (fixtures) seedRelease(cwd, home);
  try { run({ cwd, home, packageRoot: ROOT }); }
  finally { rmSync(root, { recursive: true, force: true }); }
}
function put(path: string, content: string): void { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); }
/** A retired file that 0.38.0 wrote in a repository, and a facade that 0.38.0 installed on a host and 0.44.0 retired. */
const RETIRED_DOC = 'docs/reference-configs/heartbeat-triage.md';
const RETIRED_SKILL = '.claude/skills/repo-harness-advisor';
const OLDER_SKILL = '.codex/skills/repo-harness-cross-review';
const releasedRoot = RELEASED_PROJECT['CLAUDE.md']!;
const rules = renderGlobalRulesBlock(ROOT, { preset: 'en', instruction: 'Use English to report to user.' });
const blocks = rules + '\n' + renderHarnessWorkflowBlock(ROOT);
function seedHosts(home: string): void {
  put(installStateFixturePath({ HOME: home }), JSON.stringify(priorState('0.38.0')));
  for (const host of ['claude', 'codex'] as const) put(globalContextPath(home, host), blocks);
}
const ownership = (opts: { home: string }) => installOwnershipReader({ ...process.env, HOME: opts.home });
/** The state of an older package: every plugin record carries that older version. */
function priorState(version: string) {
  const plugins = hardDependencyPluginIds().filter((id) => id !== 'pi');
  return { protocol: 5, core: { version }, plugins: plugins.map((id) => ({ id, version })), selection: 'all',
    transaction_id: 'prior-install', applied_at: '2026-09-30T00:00:00Z', previous: null };
}

/** One `created` path record under `home`, as an install leaves it. */
function seedRecord(home: string, path: string, record: Pick<PathRecord, 'owner' | 'committed'>): PathRecord {
  const env = { HOME: home };
  const full: PathRecord = { ...record, host: pathRecordHost(env, path)!, kind: 'created', baseline: { state: 'unknown' } };
  seedPathRecords(env, { ...readPathRecords(env), [pathRecordKey(env, path)]: full });
  return full;
}

/** A committed repository of 0.38.0, and a host with one retired and one older skill that the ledger records. */
function seedRelease(cwd: string, home: string): void {
  writeTree(cwd, RELEASED_PROJECT);
  const identity = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false'];
  for (const args of [['add', '-Af'], [...identity, 'commit', '-qm', 'adopt']]) expect(spawnSync('git', args, { cwd }).status).toBe(0);
  seedHosts(home);
  for (const [name, owner] of [[RETIRED_SKILL, 'peer-runtime'], [OLDER_SKILL, 'cross-review']] as const) {
    const path = join(home, name);
    writeOlderSkill(path);
    seedRecord(home, path, { owner, committed: { type: 'directory', sha256: hashManagedTree(path) } });
  }
}

describe('upgrade with real release bytes', () => {
  test('CLI check returns structured ownership and writes no bytes or directories', () => sandbox((opts) => {
    const beforeHome = tree(opts.home); const beforeRepo = tree(opts.cwd);
    const result = spawnSync(process.execPath, [CLI, 'upgrade', '--json'], {
      cwd: opts.cwd, env: { ...process.env, HOME: opts.home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }, encoding: 'utf8', timeout: 60000,
    });
    expect(result.status).toBe(1);
    const { items } = JSON.parse(result.stdout);
    expect(items.map((item: Record<string, string>) => [item.location, item.surface,
      relative(item.location === 'global' ? opts.home : opts.cwd, item.path!), item.retiredBy, item.ownership, item.proof, item.action,
    ])).toEqual(expectedReleaseInventory);
    expect(tree(opts.home)).toEqual(beforeHome); expect(tree(opts.cwd)).toEqual(beforeRepo);
  }));

  test('apply preserves modified surfaces, user files and docs, and leftovers of releases before the floor', () => sandbox((opts) => {
    const skill = join(opts.home, OLDER_SKILL, 'SKILL.md');
    const modified = [join(opts.cwd, RETIRED_DOC), join(opts.cwd, 'AGENTS.md'), join(opts.cwd, 'tasks/lessons.md'), skill];
    for (const path of modified) appendFileSync(path, '\nuser edit\n');
    appendFileSync(join(opts.cwd, 'AGENTS.md'), `Read ${RETIRED_DOC}.\n`);
    // The upgrade no longer names what a release before 0.38.0 wrote: it neither edits nor lists these files.
    const older = { '.ai/hooks/prompt-guard.sh': '#!/bin/bash\n', 'scripts/capture-plan.sh': '#!/bin/bash\n', 'scripts/custom-owner-hook.sh': 'user script\n',
      '.claude/settings.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'bash .ai/hooks/run-hook.sh stop-orchestrator.sh' }] }] } }) };
    writeTree(opts.cwd, older); writeTree(opts.home, older);
    const before = [...modified, ...[opts.cwd, opts.home].flatMap((root) => Object.keys(older).map((path) => join(root, path)))].map((path) => [path, readFileSync(path, 'utf8')]);
    const result = runUpgrade({ ...opts, apply: true });
    expect(result.exitCode, result.error).toBe(0); expect(result.removedPaths.length).toBeGreaterThan(0);
    expect(before.map(([path]) => [path, readFileSync(path!, 'utf8')])).toEqual(before);
    expect(result.items.filter((item) => Object.keys(older).some((path) => item.path.endsWith(path)))).toEqual([]);
    for (const path of [join(opts.cwd, RETIRED_DOC), join(opts.cwd, 'AGENTS.md'), dirname(skill)]) {
      expect(result.items.find((item) => item.path === path)?.action, path).toBe('report');
    }
  }));


  test('retired empty brain manifest requires exact historical bytes in HEAD and index', () => sandbox((opts) => {
    const relativePath = '.ai/harness/brain-manifest.json';
    const path = join(opts.cwd, relativePath);
    // pre-2937 init, 692b61f4:standard-plan.ts:602-612, variable project name.
    const generated = `${JSON.stringify({
      version: 1, project: basename(opts.cwd), mode: 'repo-contract-external-knowledge',
      default_brain_path: 'brain/<project>/*', rules: [
        'repo-local contracts, hooks, scripts, checks, and evidence remain authoritative',
        'default brain stores long-lived explanations, runbooks, decisions, references, and patterns',
      ], entries: [],
    }, null, 2)}\n`;
    const edited = generated.replace('"entries": []', '"entries": [{"id":"owner"}]');
    const kept = {
      '.ai/harness/policy.json': RELEASED_PROJECT['.ai/harness/policy.json']!,
      '.ai/context/capabilities.json': RELEASED_PROJECT['.ai/context/capabilities.json']!,
      '.ai/harness/workflow-contract.json': RELEASED_PROJECT['.ai/harness/workflow-contract.json']!,
      '.ai/harness/standing-orders.md': '# Owner notes\n',
      '.ai/harness/runs/acceptance.report.json': '{"receipt":"untouched fixture bytes"}\n',
    };
    writeTree(opts.cwd, kept);
    const gitAt = (...args: string[]): string => {
      const result = spawnSync('git', args, { cwd: opts.cwd, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    const preview = () => runUpgrade({ ...opts, scope: 'project' }).items.find(item => item.path === path);
    const apply = () => runUpgrade({ ...opts, scope: 'project', apply: true });
    const init = () => planAdoption({ repoRoot: opts.cwd, mode: 'standard', env: { HOME: opts.home } });
    put(path, generated);
    expect(preview()).toMatchObject({ action: 'report', ownership: 'owned-modified', proof: 'generated-shape' });
    expect(apply().removedPaths).not.toContain(path);
    expect(readFileSync(path, 'utf8')).toBe(generated);
    gitAt('add', '-f', '--', relativePath);
    gitAt('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'historical manifest');
    put(path, edited);
    expect(preview()).toMatchObject({ action: 'report', ownership: 'unowned' });
    expect(apply().removedPaths).not.toContain(path);
    expect(readFileSync(path, 'utf8')).toBe(edited);
    // Index holds owner bytes, working copy matches the old generated HEAD.
    gitAt('add', '--', relativePath);
    put(path, generated);
    expect(preview()).toMatchObject({ action: 'report', ownership: 'owned-modified', proof: 'generated-shape' });
    expect(init().operations.some(op => op.kind === 'remove' && op.path === relativePath)).toBe(false);
    expect(apply().removedPaths).not.toContain(path);
    expect(gitAt('show', `:${relativePath}`)).toBe(edited);
    expect(readFileSync(path, 'utf8')).toBe(generated);
    gitAt('reset', 'HEAD', '--', relativePath);
    expect(gitAt('ls-files','--stage','--',relativePath).startsWith('100644 ')).toBe(true);
    gitAt('update-index','--chmod=+x','--',relativePath);
    expect(preview()).toMatchObject({action:'report',ownership:'owned-modified',proof:'generated-shape'});
    expect(apply().removedPaths).not.toContain(path);
    expect(gitAt('ls-files','--stage','--',relativePath).startsWith('100755 ')).toBe(true);
    expect(readFileSync(path,'utf8')).toBe(generated);
    gitAt('reset','HEAD','--',relativePath);
    let injected = false;
    const raced = runUpgrade({...opts,scope:'project',apply:true},{beforeRemove(item){
      if(item.path!==path||injected)return;
      injected=true;
      put(path,edited); gitAt('add','--',relativePath); put(path,generated);
    }});
    expect(injected).toBe(true);
    expect(raced.removedPaths).not.toContain(path);
    expect(raced.keptPaths).toContain(path);
    expect(readFileSync(path,'utf8')).toBe(generated);
    expect(gitAt('show',`:${relativePath}`)).toBe(edited);
    gitAt('reset','HEAD','--',relativePath);
    expect(preview()).toMatchObject({ action: 'remove', ownership: 'owned-clean', proof: 'generated-shape' });
    expect(init().operations.some(op => op.kind === 'remove' && op.path === relativePath)).toBe(true);
    expect(init().operations.some(op => op.kind === 'gitUntrack' && op.path === relativePath)).toBe(true);
    const removed = apply();
    expect(removed.exitCode, removed.error).toBe(0);
    expect(removed.removedPaths).toEqual([path]);
    expect(existsSync(path)).toBe(false);
    expect(apply().removedPaths).toEqual([]);
    expect(init().operations.some(op => op.path === relativePath)).toBe(false);
    for (const [name, bytes] of Object.entries(kept)) expect(readFileSync(join(opts.cwd, name), 'utf8')).toBe(bytes);
  }, false));

  test('generated context maps with staged-only edits stay intact during upgrade', () => sandbox((opts) => {
    const relativePath = '.ai/context/context-map.json';
    const path = join(opts.cwd, relativePath);
    const generated = RELEASED_PROJECT[relativePath]!;
    const edited = `${generated.trimEnd()}\nowner note\n`;
    put(path, generated);
    expect(spawnSync('git', ['add', '-f', '--', relativePath], { cwd: opts.cwd }).status).toBe(0);
    expect(spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'context map'], { cwd: opts.cwd }).status).toBe(0);
    put(path, edited);
    expect(spawnSync('git', ['add', '--', relativePath], { cwd: opts.cwd }).status).toBe(0);
    put(path, generated);
    const preview = runUpgrade({ ...opts, scope: 'project' });
    expect(preview.items.find(item => item.path === path)).toMatchObject({ action: 'report', ownership: 'owned-modified', proof: 'generated-shape' });
    expect(runUpgrade({ ...opts, scope: 'project', apply: true }).removedPaths).not.toContain(path);
    expect(readFileSync(path, 'utf8')).toBe(generated);
    expect(spawnSync('git', ['show', `:${relativePath}`], { cwd: opts.cwd, encoding: 'utf8' }).stdout).toBe(edited);
  }, false));

  test('committed legacy context maps with customized known values survive a real upgrade', () => sandbox((opts) => {
    const paths = ['.ai/context/context-map.json', '.ai/context/capability-source-map.json'] as const;
    const bytes = [
      `${JSON.stringify({ ...JSON.parse(RELEASED_PROJECT[paths[0]]!), budgets: { root_total_chars: 99999, per_discoverable_file_chars: 1200 } }, null, 2)}\n`,
      `${JSON.stringify({ ...JSON.parse(RELEASED_PROJECT[paths[1]]!), version: 2 }, null, 2)}\n`,
    ];
    paths.forEach((name, i) => put(join(opts.cwd, name), bytes[i]!));
    const identity = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false'];
    expect(spawnSync('git', ['add', '-f', '--', ...paths], { cwd: opts.cwd }).status).toBe(0);
    expect(spawnSync('git', [...identity, 'commit', '-qm', 'owner customized legacy context'], { cwd: opts.cwd }).status).toBe(0);
    const result = runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(result.exitCode, result.error).toBe(0);
    for (const [i, name] of paths.entries()) {
      expect(result.removedPaths).not.toContain(join(opts.cwd, name));
      expect(readFileSync(join(opts.cwd, name), 'utf8')).toBe(bytes[i]!);
    }
  }));

  test('the cleanup audit log keeps only the newest records', () => sandbox((opts) => {
    const auditPath = join(opts.home, '.repo-harness/upgrade-cleanup.log.jsonl');
    const prior = Array.from({ length: UPGRADE_AUDIT_MAX_RECORDS }, (_, index) => JSON.stringify({ transaction_id: `prior-${index}` }));
    writeFileSync(auditPath, `${prior.join('\n')}\n`, { mode: 0o600 });

    const result = runUpgrade({ ...opts, scope: 'global', apply: true });

    expect(result.exitCode).toBe(0);
    const records = readFileSync(auditPath, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(records).toHaveLength(UPGRADE_AUDIT_MAX_RECORDS);
    expect(records[0].transaction_id).toBe('prior-1');
    expect(records.at(-2).transaction_id).toBe(`prior-${UPGRADE_AUDIT_MAX_RECORDS - 1}`);
    expect(records.at(-1).removed_paths).toEqual(result.removedPaths);
  }));

  test('apply removes or refreshes each leftover of a 0.38.0 repository, and a second apply changes no bytes', () => sandbox((opts) => {
    const planned = planLegacyLeftovers({ ...opts, scope: 'project', installOwnership: ownership(opts) }).items;
    const result = runUpgrade({ ...opts, apply: true });
    expect(result.exitCode, result.error).toBe(0);
    for (const item of planned) expect(existsSync(item.path), item.path).toBe(false);
    // init keeps the first four current, and 0.38.0 wrote another spec text than the seed that the upgrade removes.
    const kept = Object.keys(RELEASED_PROJECT).filter((path) => existsSync(join(opts.cwd, path)));
    expect(kept).toEqual(['.ai/context/capabilities.json', '.ai/harness/policy.json', '.ai/harness/workflow-contract.json', '.gitignore', 'docs/spec.md']);
    const beforeHome = tree(opts.home); const beforeRepo = tree(opts.cwd);
    const second = runUpgrade({ ...opts, apply: true });
    expect(second.exitCode).toBe(0); expect([...second.removedPaths, ...second.refreshedPaths]).toEqual([]);
    expect(tree(opts.home)).toEqual(beforeHome); expect(tree(opts.cwd)).toEqual(beforeRepo);
  }));

  test('global backups restore exact pre-apply target bytes, and a completed run deletes its project copies', () => sandbox((opts) => {
    // Only the repository vault can retain root context copies after a completed run.
    const originals = new Map(planLegacyLeftovers({ ...opts, scope: 'all', installOwnership: ownership(opts) }).items
      .filter((item) => item.action === 'remove' && item.location === 'global')
      .map((item) => [item.path, lstatSync(item.path).isDirectory() ? tree(item.path) : readFileSync(item.path).toString('base64')]));
    const result = runUpgrade({ ...opts, apply: true });
    expect(result.exitCode).toBe(0); expect(result.backupPath).toBeDefined();
    const copies = join(opts.cwd, '.ai/harness/backups/fs-transaction');
    expect(existsSync(copies) ? readdirSync(copies).filter((name) => name.startsWith('upgrade-')) : []).toEqual([]);
    // The project backup root ignores itself, with no exclude block and no user-level Git ignore (#3228).
    const isolatedGit = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    expect(spawnSync('git', ['add', '-A'], { cwd: opts.cwd, env: isolatedGit }).status).toBe(0);
    expect(spawnSync('git', ['status', '--porcelain'], { cwd: opts.cwd, env: isolatedGit, encoding: 'utf8' }).stdout).not.toContain('.ai/harness/backups');
    const manifestPath = join(result.backupPath!, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    for (const snapshot of manifest.snapshots) {
      if (!snapshot.existed || !snapshot.backup_path) continue;
      rmSync(snapshot.path, { recursive: true, force: true });
      cpSync(snapshot.backup_path, snapshot.path, { recursive: true, verbatimSymlinks: true });
    }
    expect(originals.size).toBe(1);
    for (const [path, bytes] of originals) expect(typeof bytes === 'string' ? readFileSync(path).toString('base64') : tree(path)).toEqual(bytes);
  }));

  test('TOCTOU edit after backup stays and appears as a report', () => sandbox((opts) => {
    const target = join(opts.cwd, RETIRED_DOC);
    const result = runUpgrade({ ...opts, scope: 'project', apply: true }, { beforeRemove(item) { if (item.path === target) writeFileSync(target, 'concurrent user edit\n'); } });
    expect(result.exitCode).toBe(0); expect(readFileSync(target, 'utf8')).toBe('concurrent user edit\n');
    expect(result.items.find((item) => item.path === target)?.action).toBe('report');
    expect(result.removedPaths).not.toContain(target);
  }));

  test('a mid-apply write failure rolls back earlier targets and exits 1', () => sandbox((opts) => {
    const before = tree(opts.cwd); let count = 0; let lockedDir: string | undefined;
    try {
      const result = runUpgrade({ ...opts, scope: 'project', apply: true }, { beforeRemove(item) {
        if (++count === 2) {
          lockedDir = dirname(item.path);
          chmodSync(lockedDir, 0o555);
          // Cause a real permission failure. Restore the parent so compensation
          // can run without changing user permissions during rollback.
          try { rmSync(item.path); } finally { chmodSync(lockedDir, 0o755); }
        }
      } });
      expect(count).toBeGreaterThanOrEqual(2); expect(result.exitCode).toBe(1);
      expect(result.error).toBeDefined();
    } finally { if (lockedDir) chmodSync(lockedDir, 0o755); }
    for (const [path, content] of Object.entries(before)) expect(tree(opts.cwd)[path]).toBe(content);
  }));

  test('upgrade removes committed copies, keeps uncommitted text and refreshes the ignore block', () => sandbox((opts) => {
    const clean = join(opts.cwd, 'CLAUDE.md');
    const edited = join(opts.cwd, 'AGENTS.md');
    appendFileSync(edited, 'user edit\n');
    const check = runUpgrade({ ...opts, scope: 'project' });
    expect(check.items.find(item => item.path === clean)).toMatchObject({ action: 'remove', ownership: 'owned-clean', proof: 'released-root' });
    expect(runUpgradeDecide({ ...opts, decision: 'remove', paths: ['AGENTS.md'] }).exitCode).toBe(1);
    const result = runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(result.exitCode, result.error).toBe(0);
    expect(result.refreshedPaths).toEqual([join(opts.cwd, '.gitignore')]);
    expect(result.ignoreNotice).toBeUndefined();
    expect(result.removedPaths).toContain(clean);
    expect(existsSync(clean)).toBe(false);
    expect(readFileSync(edited, 'utf8')).toBe(`${releasedRoot}user edit\n`);
  }));

  test('only released spans leave a committed mixed file and the vault holds the original bytes', () => sandbox(opts => {
    seedHosts(opts.home);
    const path = join(opts.cwd, 'CLAUDE.md');
    const own = '## Project\r\n\r\n- keep trailing spaces   \r\n\n~~~markdown\n' + releasedRoot + '~~~\r\nno final newline';
    const original = releasedRoot + '\n' + own;
    const custom = releasedRoot.split('\n\n')[2]! + '\r\n### Team\r\n- user rule\n';
    const manifest = '{"private":false,"scripts":{"check:context-files":"rh run check-context-files","test":"mine"}}\r\n';
    writeTree(opts.cwd, { 'CLAUDE.md': original, 'AGENTS.md': custom, 'GEMINI.md': releasedRoot, 'package.json': manifest });
    for (const args of [['add', '-A'], ['commit', '-qm', 'mixed context']]) expect(spawnSync('git', args, { cwd: opts.cwd }).status).toBe(0);
    const result = runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(result.exitCode, result.error).toBe(0);
    expect(result.refreshedPaths).toEqual([path]);
    expect(result.removedPaths).toEqual([join(opts.cwd, 'GEMINI.md')]);
    expect(readFileSync(path, 'utf8')).toBe(own);
    expect(readFileSync(join(opts.cwd, 'AGENTS.md'), 'utf8')).toBe(custom);
    expect(readFileSync(join(opts.cwd, 'package.json'), 'utf8')).toBe(manifest);
    const paths = repositoryConfigPaths({ HOME: opts.home }, resolveHostConfigRepository(opts.cwd));
    const copies = readLedger(paths).recovery;
    expect(copies.map(copy => readVault(paths, copy.sha256).toString())).toEqual([original, releasedRoot]);
    expect(runUpgrade({ ...opts, scope: 'project', apply: true }).refreshedPaths).toEqual([]);
    expect(readLedger(paths).recovery).toEqual(copies);
  }, false));

  test('HEAD alone cannot authorize an untracked, staged or linked root file', () => sandbox(opts => {
    const staged = join(opts.cwd, 'AGENTS.md');
    put(staged, 'staged edit\n');
    expect(spawnSync('git', ['add', 'AGENTS.md'], { cwd: opts.cwd }).status).toBe(0);
    put(staged, releasedRoot);
    put(join(opts.cwd, 'GEMINI.md'), releasedRoot);
    const target = join(opts.home, 'outside');
    put(target, releasedRoot);
    const linked = join(opts.cwd, 'CLAUDE.md');
    const result = runUpgrade({ ...opts, scope: 'project', apply: true }, { beforeRemove(item) {
      if (item.path === linked) { rmSync(linked); symlinkSync(target, linked); }
    } });
    expect(result.exitCode, result.error).toBe(0);
    expect(readlinkSync(linked)).toBe(target);
    for (const file of [target, staged, join(opts.cwd, 'GEMINI.md')]) expect(readFileSync(file, 'utf8')).toBe(releasedRoot);
    expect(spawnSync('git', ['show', ':AGENTS.md'], { cwd: opts.cwd, encoding: 'utf8' }).stdout).toBe('staged edit\n');
  }));

  test('a new file with the same bytes after backup stays, and a corrupted vault copy stops removal', () => sandbox(opts => {
    const paths = repositoryConfigPaths({ HOME: opts.home }, resolveHostConfigRepository(opts.cwd));
    const target = join(opts.cwd, 'AGENTS.md');
    const other = join(opts.cwd, 'CLAUDE.md');
    const result = runUpgrade({ ...opts, scope: 'project', apply: true }, { beforeRemove(item) {
      if (item.path === target) {
        rmSync(target);
        put(target, releasedRoot);
      } else if (item.path === other) {
        const copy = readLedger(paths).recovery.find(entry => entry.file === other)!;
        put(vaultPath(paths, copy.sha256), 'changed');
      }
    } });
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain('vault entry');
    expect(result.keptPaths).toContain(target);
    for (const file of [target, other]) expect(readFileSync(file, 'utf8')).toBe(releasedRoot);
  }));

  test('rollback restores a removed copy and refuses to overwrite a concurrent replacement', () => sandbox(opts => {
    const first = join(opts.cwd, 'AGENTS.md');
    const last = join(opts.cwd, 'CLAUDE.md');
    for (const replace of [false, true]) {
      const result = runUpgrade({ ...opts, scope: 'project', apply: true }, { beforeRemove(item) {
        if (item.path !== last) return;
        expect(existsSync(first)).toBe(false);
        if (replace) put(first, 'user replacement');
        throw new Error('interrupted');
      } });
      expect(result.exitCode).toBe(1);
      expect(result.error).toContain('interrupted');
      expect(readFileSync(first, 'utf8')).toBe(replace ? 'user replacement' : releasedRoot);
      expect(readFileSync(last, 'utf8')).toBe(releasedRoot);
    }
  }));

  test('a Codex override shadows balanced host blocks and stops cleanup before any write', () => sandbox(opts => {
    const override = join(opts.home, '.codex/AGENTS.override.md');
    put(override, 'Use project instructions.\n');
    const before = [tree(opts.cwd), tree(opts.home)];
    const result = runUpgrade({ ...opts, apply: true });
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain('global_rules_missing: codex');
    expect(result.error).toContain('AGENTS.override.md');
    expect([tree(opts.cwd), tree(opts.home)]).toEqual(before);
  }));

  test('a linked Codex override cannot authorize cleanup through its empty target', () => sandbox(opts => {
    const outside = join(opts.home, 'outside');
    put(outside, '');
    symlinkSync(outside, join(opts.home, '.codex/AGENTS.override.md'));
    const before = [tree(opts.cwd), tree(opts.home)];
    expect(runUpgrade({ ...opts, scope: 'project', apply: true }).error).toContain('global_rules_missing');
    expect([tree(opts.cwd), tree(opts.home)]).toEqual(before);
  }));

  test.each(['claude', 'codex'] as const)('a linked %s rules file holds the blocks that rh wrote through the link', host => sandbox(opts => {
    const path = globalContextPath(opts.home, host);
    const target = join(opts.home, 'dotfiles', basename(path));
    put(target, readFileSync(path, 'utf8'));
    rmSync(path);
    symlinkSync(target, path);
    const result = runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(result.exitCode, result.error).toBe(0);
    expect(existsSync(join(opts.cwd, 'CLAUDE.md'))).toBe(false);
    expect(readlinkSync(path)).toBe(target);
    expect(readFileSync(target, 'utf8')).toBe(blocks);
  }));

  test.each(['claude', 'codex', 'pi', 'antigravity'] as const)('missing or unbalanced blocks on %s stop before any writes', host => sandbox(opts => {
    if (host === 'pi') {
      const state = priorState('0.45.0');
      put(installStateFixturePath({ HOME: opts.home }), JSON.stringify({ ...state, plugins: [{ id: 'pi', version: state.core.version }] }));
    }
    if (host === 'antigravity') {
      expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(ROOT, opts.home, [host], 'en'), opts.home).status).toBe('ok');
    }
    put(globalContextPath(opts.home, host), host === 'codex' ? rules : blocks.replace('<!-- END: repo-harness harness-workflow -->', ''));
    const before = [tree(opts.cwd), tree(opts.home)];
    const result = runUpgrade({ ...opts, apply: true });
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain(`global_rules_missing: ${host}`);
    expect(result.error).toContain('rh update --report-language <follow|zh-CN|en>');
    expect([tree(opts.cwd), tree(opts.home)]).toEqual(before);
  }));

  test('retired heartbeat-triage stub and empty triage placeholder remove cleanly while user edits and populated triage stay', () => sandbox((opts) => {
    const stub = RELEASED_PROJECT[RETIRED_DOC]!;
    const docPath = join(opts.cwd, RETIRED_DOC);
    const keepPath = join(opts.cwd, '.ai/harness/triage/.gitkeep');
    const inboxPath = join(opts.cwd, '.ai/harness/triage/inbox.md');
    put(docPath, stub);
    put(keepPath, '');
    put(inboxPath, '# Local triage notes\n');

    const populatedCheck = runUpgrade({ ...opts, scope: 'project' });
    expect(populatedCheck.items.find((item) => item.path === docPath)).toEqual(expect.objectContaining({
      action: 'remove', ownership: 'owned-clean', proof: 'historical-fingerprint',
    }));
    expect(populatedCheck.items.find((item) => item.path === keepPath)).toEqual(expect.objectContaining({
      action: 'report', ownership: 'owned-clean', proof: 'historical-fingerprint',
    }));

    const firstApply = runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(firstApply.exitCode, firstApply.error).toBe(0);
    expect(existsSync(docPath)).toBe(false);
    expect(existsSync(keepPath)).toBe(true);
    expect(readFileSync(inboxPath, 'utf8')).toBe('# Local triage notes\n');

    // Removing the user inbox leaves .gitkeep as the sole entry so upgrade removes it.
    rmSync(inboxPath);
    put(docPath, `${stub}user edit\n`);
    const secondApply = runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(secondApply.exitCode, secondApply.error).toBe(0);
    expect(existsSync(keepPath)).toBe(false);
    expect(readFileSync(docPath, 'utf8')).toContain('user edit');
  }, false));

  test('an injected migration failure restores every original byte and leaves a usable rollback manifest', () => sandbox((opts) => {
    const before = tree(opts.cwd);
    let calls = 0;
    const result = runUpgrade({ ...opts, scope: 'project', apply: true }, { beforeRemove() {
      calls += 1;
      if (calls === 3) throw new Error('injected migration failure');
    } });
    expect(calls).toBe(3);
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain('injected migration failure');
    expect(tree(opts.cwd)).toMatchObject(before);
  }));

  test('minimal project mode cleans real retired bytes and the source checkout stays a no-op', () => sandbox((opts) => {
    put(join(opts.cwd, '.ai/harness/policy.json'), '{"mode":"minimal"}\n');
    const result = runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(result.exitCode).toBe(0); expect(existsSync(join(opts.cwd, RETIRED_DOC))).toBe(false);
    expect(runUpgrade({ ...opts, cwd: ROOT, scope: 'project', apply: true }).items).toEqual([]);
  }));

  test('the retired advisor skill goes with its recorded copy, and an edited copy or a user skill stays', () => sandbox((opts) => {
    const skill = (host: string) => join(opts.home, host, 'skills/repo-harness-advisor');
    const [clean, edited, foreign] = [skill('.claude'), skill('.codex'), skill('.agents')];
    put(installStateFixturePath({ HOME: opts.home }), JSON.stringify(priorState('0.43.0')));
    for (const path of [clean, edited, foreign]) put(join(path, 'SKILL.md'), '# advisor seat\n');
    for (const path of [clean, edited]) seedRecord(opts.home, path, { owner: 'peer-runtime', committed: { type: 'directory', sha256: hashManagedTree(path) } });
    writeFileSync(join(edited, 'SKILL.md'), '# advisor seat\nuser edit\n');
    const result = runUpgrade({ ...opts, scope: 'global', apply: true });
    expect(result.exitCode, result.error).toBe(0);
    expect(existsSync(clean)).toBe(false);
    expect([edited, foreign].map(path => readFileSync(join(path, 'SKILL.md'), 'utf8'))).toEqual(['# advisor seat\nuser edit\n', '# advisor seat\n']);
    expect([edited, foreign].map(path => result.items.find(item => item.path === path)?.action)).toEqual(['report', 'report']);
  }, false));

  test('old package dangling links need an exact manifest target', () => sandbox((opts) => {
    const root = join(opts.home, '.codex/skills'); mkdirSync(root, { recursive: true });
    const owned = join(root, 'repo-harness-old-owned'); const unowned = join(root, 'old-user');
    const target = join(opts.home, 'old-package/missing-skill'); symlinkSync(target, owned); symlinkSync(target, unowned);
    put(installStateFixturePath({ HOME: opts.home }), JSON.stringify(priorState('0.38.0')));
    seedRecord(opts.home, owned, { owner: 'core', committed: { type: 'symlink', target } });
    const preview = runUpgrade({ ...opts, scope: 'global' });
    expect(preview.items.find(item => item.path === owned)?.action).toBe('remove');
    expect(lstatSync(owned).isSymbolicLink()).toBe(true);
    const result = runUpgrade({ ...opts, scope: 'global', apply: true });
    expect(result.exitCode).toBe(0); expect(() => lstatSync(owned)).toThrow(); expect(lstatSync(unowned).isSymbolicLink()).toBe(true);
    expect(result.items.find((item) => item.path === unowned)?.ownership).toBe('unowned');
  }, false));

  test.each(['a directory outside the repository', 'a target that cannot resolve'])('a symlinked parent grants no ownership: %s', (kind) => sandbox((opts) => {
    const external = join(opts.home, 'user-docs');
    writeTree(external, { [basename(RETIRED_DOC)]: RELEASED_PROJECT[RETIRED_DOC]! });
    mkdirSync(join(opts.cwd, 'docs')); symlinkSync(kind.startsWith('a directory') ? external : '0'.repeat(256), join(opts.cwd, dirname(RETIRED_DOC)));
    const before = tree(external);
    const result = runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(result.exitCode, result.error).toBe(0);
    expect(result.removedPaths).toEqual([]);
    expect(result.items).toEqual([expect.objectContaining({ path: join(opts.cwd, RETIRED_DOC), ownership: 'unowned', proof: null, action: 'report' })]);
    expect(tree(external)).toEqual(before);
  }, false));

  test('unrecorded historical copies are reported and both clean and edited bytes stay', () => sandbox((opts) => {
    const clean = join(opts.home, '.claude/skills/repo-harness-cross-review');
    const edited = join(opts.home, '.codex/skills/repo-harness-cross-review');
    for (const path of [clean, edited]) writeOlderSkill(path);
    const retired = join(edited, 'references/generic-review.md');
    writeFileSync(retired, '# Retired reference\n');
    appendFileSync(join(edited, 'SKILL.md'), 'user edit\n');
    const cleanBefore = tree(clean);
    const editedBefore = tree(edited);
    const check = runUpgrade({ ...opts, scope: 'global' });
    expect(check.items.find((item) => item.path === clean)?.action).toBe('report');
    expect(check.items.find((item) => item.path === clean)?.reason).toContain('No ledger record');
    expect(check.items.find((item) => item.path === edited)?.action).toBe('report');
    expect(check.items.find((item) => item.path === retired)?.action).toBe('report');
    expect(formatUpgradeResult(check)).toContain(clean);
    const result = runUpgrade({ ...opts, scope: 'global', apply: true });
    expect(result.exitCode).toBe(0); expect(result.refreshedPaths).not.toContain(clean);
    expect(result.status).toBe('partial');
    expect(result.next).toContain('rh update');
    expect(tree(clean)).toEqual(cleanBefore);
    expect(tree(edited)).toEqual(editedBefore);
    expect(runUpgrade({ ...opts, scope: 'global' }).items.some((item) => item.path === clean)).toBe(true);
    const before = tree(opts.home);
    expect(runUpgrade({ ...opts, scope: 'global', apply: true }).refreshedPaths).toEqual([]);
    expect(tree(opts.home)).toEqual(before);
  }, false));

  test.each(Object.keys(PRE_FLOOR_HOSTS))('%s: rh upgrade changes nothing and names both upgrade commands (#4505)', (name) => sandbox(opts => {
    const env = { ...process.env, HOME: opts.home, BUN_INSTALL: join(opts.home, '.bun') };
    PRE_FLOOR_HOSTS[name]!(env);
    const path = join(opts.home, '.codex/skills/repo-harness-cross-review');
    writeOlderSkill(path);
    const before = tree(opts.home);
    const refused = runUpgrade({ ...opts, env, scope: 'global', apply: true });
    expect(refused.exitCode).toBe(1);
    for (const command of FLOOR_COMMANDS) expect(refused.error).toContain(command);
    expect(tree(opts.home)).toEqual(before);
  }, false));

  test('a gate refusal during legacy staging keeps a new marker directory', () => sandbox(opts => {
    const path = join(opts.home, '.codex/skills/repo-harness-cross-review');
    writeOlderSkill(path);
    seedRecord(opts.home, path, { owner: 'cross-review', committed: { type: 'directory', sha256: hashManagedTree(path) } });
    let edited: ReturnType<typeof tree> | undefined;
    const result = runUpgrade({ ...opts, scope: 'global', apply: true }, { afterStage(item) {
      if (item.path !== path) return;
      const marker = join(path, '.repo-harness-owner.json');
      rmSync(marker, { force: true }); mkdirSync(marker);
      put(join(marker, 'keep.txt'), 'new user marker bytes\n');
      edited = tree(path);
    } });
    expect(edited).toBeDefined();
    expect(tree(path)).toEqual(edited!);
    expect(result.refreshedPaths).not.toContain(path);
    expect(result.items.find(item => item.path === path)?.action).toBe('report');
  }, false));

  test('legacy refresh rollback keeps a skill edited before a later cleanup fails', () => sandbox(opts => {
    const path = join(opts.home, '.codex/skills/repo-harness-cross-review');
    writeOlderSkill(path);
    seedRecord(opts.home, path, { owner: 'cross-review', committed: { type: 'directory', sha256: hashManagedTree(path) } });
    const hook = join(opts.cwd, RETIRED_DOC);
    put(hook, RELEASED_PROJECT[RETIRED_DOC]!);
    let edited: ReturnType<typeof tree> | undefined;
    const result = runUpgrade({ ...opts, apply: true }, { beforeRemove(item) {
      if (item.path !== hook) return;
      expect(readFileSync(join(path, 'SKILL.md'))).toEqual(readFileSync(join(ROOT, 'assets/skills/repo-harness-cross-review/SKILL.md')));
      put(join(path, 'user-note.txt'), 'user edit after the refresh\n');
      edited = tree(path);
      throw new Error('later cleanup failed');
    } });
    expect(edited).toBeDefined();
    expect(result.exitCode).toBe(1);
    expect(tree(path)).toEqual(edited!);
    expect(result.error).toContain(path);
    expect(ownedPath({ HOME: opts.home }, path)?.committed).toEqual({ type: 'directory', sha256: hashManagedTree(join(ROOT, 'assets/skills/repo-harness-cross-review')) });
  }, false));

  test.each(['drafts', '.repo-harness-owner.json'])('a changed skill entry is reported before a legacy backup: %s', entry => sandbox(opts => {
    const path = join(opts.home, '.codex/skills/repo-harness-cross-review');
    writeOlderSkill(path);
    seedRecord(opts.home, path, { owner: 'cross-review', committed: { type: 'directory', sha256: hashManagedTree(path) } });
    rmSync(join(path, entry), { force: true }); mkdirSync(join(path, entry));
    if (entry !== 'drafts') put(join(path, entry, 'keep.txt'), 'user marker bytes\n');
    const before = tree(path);
    for (const apply of [false, true]) {
      const result = runUpgrade({ ...opts, scope: 'global', apply });
      expect(result.items.find(item => item.path === path)).toMatchObject({ action: 'report', reason: expect.stringContaining('changed since rh recorded it') });
      expect(result.backupPath).toBeUndefined();
      expect(result.refreshedPaths).toEqual([]);
      expect(tree(path)).toEqual(before);
    }
  }, false));

  test('manifest-owned refresh updates its receipt and leaves only legacy cleanup backups', () => sandbox((opts) => {
    const path = join(opts.home, OLDER_SKILL);
    const statePath = installStateFixturePath({ HOME: opts.home });
    const result = runUpgrade({ ...opts, scope: 'global', apply: true });
    expect(result.exitCode, result.error).toBe(0); expect(result.refreshedPaths).toContain(path);
    const current = readInstallState({ ...process.env, HOME: opts.home });
    expect(ownedPath({ HOME: opts.home }, path)?.committed).toEqual({ type: 'directory', sha256: hashManagedTree(path) });
    expect(current?.core.version).toBe(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version);
    const snapshots = JSON.parse(readFileSync(join(result.backupPath!, 'manifest.json'), 'utf8')).snapshots as Array<{ path: string }>;
    expect(snapshots.some(snapshot => [path, statePath, join(opts.home, '.repo-harness/config/ledger.json')].includes(snapshot.path))).toBe(false);
    expect(readdirSync(join(opts.home, '.repo-harness/transactions')).sort()).toEqual(['.gitignore', basename(result.backupPath!)]);
    expect(runUpgrade({ ...opts, scope: 'global' }).items.some((item) => item.path === path)).toBe(false);
  }));

  test('manifest-owned old-package link refresh retargets the link and keeps a symlink receipt', () => sandbox((opts) => {
    const path = join(opts.home, '.codex/skills/repo-harness-cross-review');
    const oldSource = join(opts.home, 'old-package/assets/skills/repo-harness-cross-review');
    const currentSource = join(ROOT, 'assets/skills/repo-harness-cross-review');
    const statePath = installStateFixturePath({ HOME: opts.home });
    put(join(oldSource, 'SKILL.md'), '# old package\n');
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(oldSource, path);
    const state = priorState('0.38.0');
    put(statePath, JSON.stringify(state));
    const receipt = seedRecord(opts.home, path, { owner: 'cross-review', committed: { type: 'symlink', target: oldSource } });
    expect(runUpgrade({ ...opts, scope: 'global' }).items.find((item) => item.path === path)?.action).toBe('refresh');

    const failed = runUpgrade({ ...opts, scope: 'global', apply: true }, { afterStage(item) {
      if (item.path === path) put(statePath, JSON.stringify({ ...state, transaction_id: 'concurrent-writer' }));
    } });
    expect(failed.exitCode).toBe(1);
    expect(readlinkSync(path)).toBe(oldSource);
    // The rollback put the old link back as a new entry: the path counts as rolled back, not refreshed.
    expect(failed.refreshedPaths).not.toContain(path);
    expect(JSON.parse(readFileSync(statePath, 'utf8')).transaction_id).toBe('concurrent-writer');
    put(statePath, JSON.stringify(state));

    const result = runUpgrade({ ...opts, scope: 'global', apply: true });
    expect(result.exitCode, result.error).toBe(0); expect(result.refreshedPaths).toContain(path);
    expect(readlinkSync(path)).toBe(currentSource);
    expect(ownedPath({ HOME: opts.home }, path)).toEqual({ ...receipt, committed: { type: 'symlink', target: currentSource }, identity: observeEntryIdentity(path)! });
    const before = tree(opts.home);
    expect(runUpgrade({ ...opts, scope: 'global', apply: true }).refreshedPaths).toEqual([]);
    expect(tree(opts.home)).toEqual(before);
  }, false));

  test('a global rules refresh adds no upgrade leftover', () => sandbox((opts) => {
    put(join(opts.home, '.codex/AGENTS.md'), '# Notes\n');
    const refresh = applyGlobalContextRefresh(preflightGlobalContextRefresh(ROOT, opts.home, ['codex'], 'en'), opts.home);
    expect(refresh.status).toBe('ok');
    const check = runUpgrade({ ...opts, scope: 'global' });
    expect(check.items).toEqual([]);
    expect(check.exitCode).toBe(0);
  }, false));

  test('third-party Codex plugin and user rule lines always remain report-only', () => sandbox((opts) => {
    const plugin = join(opts.home, '.claude/plugins/cache/openai-codex/codex/1.0.0');
    put(join(plugin, 'plugin.json'), '{"name":"codex"}\n');
    put(join(opts.home, '.claude/plugins/installed_plugins.json'), JSON.stringify({ plugins: { 'codex@openai-codex': [{ installPath: plugin }] } }));
    put(join(opts.home, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'codex@openai-codex': true } }));
    const docs = [join(opts.home, '.claude/CLAUDE.md'), join(opts.home, '.codex/AGENTS.md')];
    for (const path of docs) put(path, 'Use codex@openai-codex and scripts/capture-plan.sh.\n');
    const before = tree(opts.home);
    const result = runUpgrade({ ...opts, scope: 'global', apply: true });
    expect(result.exitCode).toBe(0); expect(result.removedPaths).toEqual([]); expect(result.refreshedPaths).toEqual([]);
    for (const path of [plugin, ...docs]) expect(result.items.find((item) => item.path === path)?.action).toBe('report');
    expect(tree(opts.home)).toEqual(before);
  }, false));
});

test('upgrade has no worktree template migration option', () => {
  const result = spawnSync(process.execPath, [CLI, 'upgrade', '--migrate-worktree-template'], { cwd: ROOT, encoding: 'utf8' });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("unknown option '--migrate-worktree-template'");
});

describe('package script and project text reports', () => {
  test('package scripts that call a helper outside the public registry are report-only', () => sandbox((opts) => {
    const path = join(opts.cwd, 'package.json');
    const bytes = `${JSON.stringify({ name: 'fixture', scripts: {
      'workflow:check': 'rh run check-task-workflow --strict',
      'check:task-sync': 'rh run check-task-sync',
      'plan:new': 'bunx repo-harness run new-plan',
      'check:context-files': 'rh run check-context-files',
      'spec:new': 'rh run new-spec.sh',
      'worktree:old': 'rh run contract-worktree start --issue 42',
      'worktree:file': 'rh run contract-worktree.sh start --issue 42',
      'worktree:current': 'rh worktrees start --issue 42',
      'brain:old': 'repo-harness brain check',
      'board:env': 'env FOO=1 repo-harness board seats',
      'board:inline': 'FOO=1 repo-harness board seats',
      'cli:version': 'time -p repo-harness --version',
      'check:deploy-sql': 'sudo repo-harness run check-deploy-sql-order --verbose',
      test: 'bun test',
      ...Object.fromEntries(RETIRED_CLI_LINES.calls.map((line, index) => [`call:${index}`, line])),
      ...Object.fromEntries(RETIRED_CLI_LINES.excluded.map((line, index) => [`excluded:${index}`, line])),
    } }, null, '\t')}\n`;
    put(path, bytes);
    const check = runUpgrade({ ...opts, scope: 'project' });
    expect(check.items).toEqual([expect.objectContaining({ path, surface: 'file', retiredBy: 'retired-script-reference', action: 'report', ownership: 'unowned' })]);
    expect(check.items[0]?.reason).toContain('workflow:check: rh run check-task-workflow --strict; check:task-sync: rh run check-task-sync; plan:new: bunx repo-harness run new-plan');
    expect(check.items[0]?.reason).toContain('brain:old: repo-harness brain check (the repo-harness command is now rh)');
    expect(check.items[0]?.reason).toContain('board:env: env FOO=1 repo-harness board seats (the repo-harness command is now rh)');
    expect(check.items[0]?.reason).toContain('board:inline: FOO=1 repo-harness board seats (the repo-harness command is now rh)');
    expect(check.items[0]?.reason).toContain('cli:version: time -p repo-harness --version (the repo-harness command is now rh)');
    // A script line is a command, so the finding stays pending.
    expect(check.exitCode).toBe(1);
    RETIRED_CLI_LINES.calls.forEach((line, index) => expect(check.items[0]?.reason).toContain(`call:${index}: ${line} (the repo-harness command is now rh)`));
    RETIRED_CLI_LINES.excluded.forEach((_, index) => expect(check.items[0]?.reason).not.toContain(`excluded:${index}:`));
    expect(check.items[0]?.reason).toContain('check:deploy-sql: sudo repo-harness run check-deploy-sql-order --verbose (the repo-harness command is now rh)');
    for (const key of ['worktree:old', 'worktree:file']) {
      expect(check.items[0]?.reason).toContain(`${key}: rh run contract-worktree`);
    }
    expect(check.items[0]?.reason).toContain('rh worktrees start');
    expect(check.items[0]?.reason).not.toContain('worktree:current:');
    expect(check.items[0]?.reason).toContain('spec:new: rh run new-spec.sh');
    for (const live of ['check:context-files', 'test:']) expect(check.items[0]?.reason).not.toContain(live);
    expect(runUpgradeDecide({ ...opts, decision: 'remove', paths: ['package.json'] }).rejected.map((rejection) => rejection.path)).toEqual(['package.json']);
    expect(runUpgrade({ ...opts, scope: 'project', apply: true }).keptPaths).toContain(path);
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  }, false));

  test('user-owned project text that names the retired command is advisory; unchanged released script keys are not reported', () => sandbox((opts) => {
    const policy = join(opts.cwd, '.ai/harness/policy.json');
    const root = join(opts.cwd, 'CLAUDE.md');
    put(policy, `${JSON.stringify({ information_lifecycle: { external_knowledge: { sync_script: 'repo-harness brain sync' } } }, null, 2)}\n`);
    put(root, `${[...RETIRED_CLI_LINES.calls, RETIRED_CLI_LINES.prose, ...RETIRED_CLI_LINES.excluded].join('\n')}\n`);
    put(join(opts.cwd, 'package.json'), `${JSON.stringify({ name: 'fixture', scripts: { 'check:deploy-sql': 'rh run check-deploy-sql-order' } })}\n`);
    const before = tree(opts.cwd);
    const check = runUpgrade({ ...opts, scope: 'project' });
    const named = Array.from({ length: RETIRED_CLI_LINES.calls.length + 1 }, (_, index) => index + 1).join(', ');
    expect(check.items.filter((item) => item.retiredBy === 'retired-cli-command').map((item) => [item.path, item.action, item.advisory === true, item.reason])).toEqual([
      [policy, 'report', true, 'Line 4 names repo-harness; change each line that calls it to rh. Upgrade does not edit this file.'],
      [root, 'report', true, `Line ${named} names repo-harness; change each line that calls it to rh. Upgrade does not edit this file.`],
    ].sort((left, right) => String(left[0]).localeCompare(String(right[0]))));
    expect(check.items.some((item) => item.path === join(opts.cwd, 'package.json'))).toBe(false);
    // Advisory items stay out of the preview exit code, so they do not make the repo pending.
    expect(check.items.every((item) => item.advisory === true)).toBe(true);
    expect(check.exitCode).toBe(0);
    runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(tree(opts.cwd)).toEqual(before);
  }, false));

  test('a managed package script with a value that no release wrote gets an advisory notice and stays', () => sandbox((opts) => {
    const path = join(opts.cwd, 'package.json');
    const bytes = `${JSON.stringify({ name: 'fixture', scripts: {
      'check:deploy-sql': 'echo local-check',
      'check:context-files': 42,
    } }, null, 2)}\n`;
    put(path, bytes);
    const check = runUpgrade({ ...opts, scope: 'project' });
    expect(check.items).toEqual([expect.objectContaining({ path, retiredBy: 'customized-managed-value', action: 'report', advisory: true,
      reason: 'These package scripts differ from every released value. Review them in package.json: '
        + 'check:deploy-sql: "echo local-check"; check:context-files: 42' })]);
    expect(check.exitCode).toBe(0);
    expect(runUpgradeDecide({ ...opts, decision: 'remove', paths: ['package.json'] }).rejected.map((rejection) => rejection.path)).toEqual(['package.json']);
    runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  }, false));

  test('package scripts that run a missing script key are report-only', () => sandbox((opts) => {
    const path = join(opts.cwd, 'package.json');
    put(join(opts.cwd, 'build.ts'), 'console.log("build");\n');
    put(join(opts.cwd, 'node_modules/.bin/vite'), '#!/bin/sh\n');
    const bytes = `${JSON.stringify({ name: 'fixture', workspaces: ['packages/*'], scripts: {
      check: 'bun run check:task-workflow && bun run typecheck',
      verify: 'npm run -s lint',
      typecheck: 'tsc',
      build: 'bun run build.ts && bun run vite',
      'build:all': 'bun run --filter "*" build',
      'lint:app': 'bun run --filter app lint',
      'dev:a': 'npm run dev -w packages/a',
      'test:ws': 'npm run -w packages/a test',
    } }, null, 2)}\n`;
    put(path, bytes);
    const check = runUpgrade({ ...opts, scope: 'project' });
    expect(check.items).toEqual([expect.objectContaining({ path, surface: 'file', retiredBy: 'retired-script-reference', action: 'report' })]);
    expect(check.items[0]?.reason).toContain('check: bun run check:task-workflow && bun run typecheck (missing script "check:task-workflow"); verify: npm run -s lint (missing script "lint")');
    for (const live of ['typecheck: tsc', 'build:', 'lint:app', 'dev:a', 'test:ws']) expect(check.items[0]?.reason).not.toContain(live);
    expect(runUpgradeDecide({ ...opts, decision: 'remove', paths: ['package.json'] }).rejected.map((rejection) => rejection.path)).toEqual(['package.json']);
    expect(runUpgrade({ ...opts, scope: 'project', apply: true }).keptPaths).toContain(path);
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  }, false));

  test('a leaf link at a retired path is report-only', () => sandbox((opts) => {
    const target = join(opts.home, 'operator-doc.md'); put(target, RELEASED_PROJECT[RETIRED_DOC]!);
    const path = join(opts.cwd, RETIRED_DOC); mkdirSync(dirname(path), { recursive: true }); symlinkSync(target, path);
    expect(runUpgrade({ ...opts, scope: 'project' }).items).toContainEqual(expect.objectContaining({ path, surface: 'symlink', action: 'report' }));
    expect(runUpgrade({ ...opts, scope: 'project', apply: true }).keptPaths).toContain(path);
    expect(readlinkSync(path)).toBe(target); expect(readFileSync(target, 'utf8')).toBe(RELEASED_PROJECT[RETIRED_DOC]!);
  }, false));
});

describe('upgrade operator decisions', () => {
  const decisionsFile = '.ai/harness/upgrade-decisions.json';
  /** A retired placeholder with the operator's own bytes: a report item that has no ownership proof. */
  const placeholder = '.ai/harness/triage/.gitkeep';
  const placeholderBytes = 'Operator triage note.\n';
  const sha = (path: string) => `sha256:${new Bun.CryptoHasher('sha256').update(readFileSync(path)).digest('hex')}`;
  const writeDecisions = (cwd: string, decisions: unknown) => put(join(cwd, decisionsFile), JSON.stringify({ version: 1, decisions }));
  const readDecisions = (cwd: string) => JSON.parse(readFileSync(join(cwd, decisionsFile), 'utf8'));

  test('keep removes the item from the pending list and exit code until the bytes change', () => sandbox((opts) => {
    const path = join(opts.cwd, placeholder);
    put(path, placeholderBytes);
    writeDecisions(opts.cwd, [{ path: placeholder, decision: 'keep', contentHash: sha(path) }]);
    const check = runUpgrade({ ...opts, scope: 'project' });
    expect(check.exitCode, check.error).toBe(0);
    expect(check.items).toEqual([]);
    expect(check.operatorKept).toEqual([expect.objectContaining({ path, action: 'report', operatorDecision: { decision: 'keep', status: 'applied' } })]);
    const before = tree(opts.cwd);
    const apply = runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(apply.exitCode, apply.error).toBe(0);
    expect(apply.removedPaths).toEqual([]);
    expect(apply.operatorKept.map((item) => item.path)).toEqual([path]);
    expect(tree(opts.cwd)).toEqual(before);

    writeFileSync(path, `${placeholderBytes}\n# edited after the decision\n`);
    const stale = runUpgrade({ ...opts, scope: 'project' });
    expect(stale.exitCode).toBe(1);
    expect(stale.operatorKept).toEqual([]);
    expect(stale.items).toEqual([expect.objectContaining({ path, action: 'report', operatorDecision: { decision: 'keep', status: 'stale' } })]);
    expect(stale.items[0]?.reason).toContain('decision is stale');
  }, false));

  test('remove deletes a regular file that the operator decided to remove', () => sandbox((opts) => {
    const path = join(opts.cwd, placeholder);
    put(path, placeholderBytes);
    const decided = runUpgradeDecide({ ...opts, decision: 'remove', paths: [placeholder] });
    expect(decided.exitCode, decided.error).toBe(0);
    expect(readDecisions(opts.cwd)).toEqual({ version: 1, decisions: [{ path: placeholder, decision: 'remove', contentHash: sha(path) }] });
    const check = runUpgrade({ ...opts, scope: 'project' });
    expect(check.exitCode).toBe(1);
    expect(check.items).toEqual([expect.objectContaining({ path, action: 'remove', ownership: 'unowned', operatorDecision: { decision: 'remove', status: 'applied' } })]);
    expect(existsSync(path)).toBe(true);

    const result = runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(result.exitCode, result.error).toBe(0);
    expect(result.removedPaths).toEqual([path]);
    expect(existsSync(path)).toBe(false);
  }, false));

  test('remove is rejected for a directory and for a document that refers to a retired path', () => sandbox((opts) => {
    const directory = join(opts.cwd, placeholder);
    put(join(directory, 'nested.md'), '# operator directory\n');
    const doc = join(opts.cwd, 'CLAUDE.md');
    put(doc, `Read ${RETIRED_DOC} first.\n`);
    const items = runUpgrade({ ...opts, scope: 'project' }).items;
    expect(items.find((item) => item.path === directory)).toEqual(expect.objectContaining({ surface: 'directory', action: 'report' }));
    expect(items.find((item) => item.path === doc)).toEqual(expect.objectContaining({ retiredBy: 'retired-script-reference', action: 'report' }));

    const decided = runUpgradeDecide({ ...opts, decision: 'remove', paths: [placeholder, 'CLAUDE.md'] });
    expect(decided.exitCode).toBe(1);
    expect(decided.rejected.map((rejection) => rejection.path)).toEqual([placeholder, 'CLAUDE.md']);
    expect(decided.rejected[0]?.reason).toContain('regular file');
    expect(decided.rejected[1]?.reason).toContain('retired path');
    expect(existsSync(join(opts.cwd, decisionsFile))).toBe(false);

    writeDecisions(opts.cwd, [
      { path: placeholder, decision: 'remove', contentHash: hashManagedTree(directory) },
      { path: 'CLAUDE.md', decision: 'remove', contentHash: sha(doc) },
    ]);
    const before = tree(opts.cwd);
    const apply = runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(apply.exitCode, apply.error).toBe(0);
    expect(apply.removedPaths).toEqual([]);
    for (const path of [directory, doc]) {
      expect(apply.items.find((item) => item.path === path)).toEqual(expect.objectContaining({
        action: 'report', operatorDecision: { decision: 'remove', status: 'rejected' },
      }));
    }
    expect(tree(opts.cwd)).toEqual(before);
    expect(runUpgrade({ ...opts, scope: 'project' }).exitCode).toBe(1);

    expect(runUpgradeDecide({ ...opts, decision: 'keep', paths: [placeholder, 'CLAUDE.md'] }).exitCode).toBe(0);
    const kept = runUpgrade({ ...opts, scope: 'project' });
    expect(kept.exitCode, kept.error).toBe(0);
    expect(kept.operatorKept.map((item) => item.path).sort()).toEqual([directory, doc].sort());
  }, false));

  test('a retired handoff packet accepts remove, and an edit after the decision keeps it', () => sandbox((opts) => {
    const packet = '.ai/harness/handoff/resume.md';
    const path = join(opts.cwd, packet);
    const bytes = `# Codex Resume Packet\n\nContinue the task.\n`;
    put(path, bytes);
    put(join(opts.cwd, 'CLAUDE.md'), `Read ${RETIRED_DOC} first.\n`);
    // Without a decision, the upgrade never removes runtime state.
    expect(runUpgrade({ ...opts, scope: 'project' }).items.find((item) => item.path === path)).toEqual(expect.objectContaining({
      retiredBy: 'retired-runtime-ignore-rule', ownership: 'unowned', proof: null, action: 'report',
    }));

    const decided = runUpgradeDecide({ ...opts, decision: 'remove', paths: [packet, 'CLAUDE.md'] });
    expect(decided.exitCode).toBe(1);
    expect(decided.recorded).toEqual([{ path: packet, decision: 'remove', contentHash: sha(path) }]);
    expect(decided.rejected).toEqual([{ path: 'CLAUDE.md', reason: expect.stringContaining('retired path') }]);

    writeFileSync(path, `${bytes}\nOperator note: keep this.\n`);
    const stale = runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(stale.removedPaths).toEqual([]);
    expect(stale.items.find((item) => item.path === path)?.operatorDecision).toEqual({ decision: 'remove', status: 'stale' });
    expect(readFileSync(path, 'utf8')).toContain('Operator note');

    expect(runUpgradeDecide({ ...opts, decision: 'remove', paths: [packet] }).exitCode).toBe(0);
    const removed = runUpgrade({ ...opts, scope: 'project', apply: true });
    expect(removed.exitCode, removed.error).toBe(0);
    expect(removed.removedPaths).toEqual([path]);
  }, false));

  test('retired runtime state below a symlinked .claude is outside the repository and is not listed', () => sandbox((opts) => {
    const outside = join(dirname(opts.cwd), 'outside-claude');
    put(join(outside, '.session-id'), 'session\n');
    symlinkSync(outside, join(opts.cwd, '.claude'));
    expect(runUpgrade({ ...opts, scope: 'project' }).items.map((item) => item.path)).not.toContain(join(opts.cwd, '.claude/.session-id'));
  }, false));

  const invalidFiles: readonly [string, (cwd: string, hash: string) => void][] = [
    ['not JSON', (cwd) => put(join(cwd, decisionsFile), '{"version":1,')],
    ['an unknown version', (cwd, contentHash) => put(join(cwd, decisionsFile), JSON.stringify({ version: 2, decisions: [{ path: placeholder, decision: 'keep', contentHash }] }))],
    ['an extra top-level key', (cwd) => put(join(cwd, decisionsFile), JSON.stringify({ version: 1, decisions: [], note: 'x' }))],
    ['an unknown decision', (cwd, contentHash) => writeDecisions(cwd, [{ path: placeholder, decision: 'ignore', contentHash }])],
    ['a malformed hash', (cwd) => writeDecisions(cwd, [{ path: placeholder, decision: 'keep', contentHash: 'sha256:abc' }])],
    ['a path outside the repository', (cwd, contentHash) => writeDecisions(cwd, [{ path: '../outside', decision: 'keep', contentHash }])],
    ['a duplicate path', (cwd, contentHash) => writeDecisions(cwd, [{ path: placeholder, decision: 'keep', contentHash }, { path: placeholder, decision: 'remove', contentHash }])],
    ['a directory at the decision path', (cwd) => mkdirSync(join(cwd, decisionsFile), { recursive: true })],
  ];
  for (const [name, write] of invalidFiles) {
    test(`a decision file with ${name} fails closed`, () => sandbox((opts) => {
      const path = join(opts.cwd, placeholder);
      put(path, placeholderBytes);
      write(opts.cwd, sha(path));
      const before = tree(opts.cwd);
      for (const apply of [false, true]) {
        const result = runUpgrade({ ...opts, scope: 'project', apply });
        expect(result.exitCode).toBe(1);
        expect(result.error).toContain('invalid upgrade decision file');
        expect(result.items).toEqual([]);
      }
      const decided = runUpgradeDecide({ ...opts, decision: 'keep', paths: [placeholder] });
      expect(decided.exitCode).toBe(1);
      expect(decided.error).toContain('invalid upgrade decision file');
      expect(tree(opts.cwd)).toEqual(before);
    }, false));
  }

  test('decide rejects paths that are not report items and rewrites an existing entry in path order', () => sandbox((opts) => {
    const path = join(opts.cwd, placeholder);
    put(path, placeholderBytes);
    put(join(opts.cwd, 'CLAUDE.md'), `Read ${RETIRED_DOC} first.\n`);
    put(join(opts.cwd, 'README.md'), '# User readme\n');

    const rejected = runUpgradeDecide({ ...opts, decision: 'keep', paths: ['README.md', placeholder, '../outside.md'] });
    expect(rejected.exitCode).toBe(1);
    expect(rejected.rejected).toEqual([
      { path: 'README.md', reason: 'Path is not a current project upgrade report item.' },
      { path: '../outside.md', reason: 'Path is outside the repository.' },
    ]);
    // Each path is judged alone, so the valid path in the batch is written.
    expect(rejected.recorded).toEqual([{ path: placeholder, decision: 'keep', contentHash: sha(path) }]);
    expect(readDecisions(opts.cwd).decisions).toEqual(rejected.recorded);

    expect(runUpgradeDecide({ ...opts, decision: 'keep', paths: ['CLAUDE.md'] }).exitCode).toBe(0);
    expect(runUpgradeDecide({ ...opts, decision: 'keep', paths: [placeholder] }).exitCode).toBe(0);
    const firstHash = sha(path);
    expect(readDecisions(opts.cwd).decisions).toEqual([
      { path: placeholder, decision: 'keep', contentHash: firstHash },
      { path: 'CLAUDE.md', decision: 'keep', contentHash: sha(join(opts.cwd, 'CLAUDE.md')) },
    ]);

    writeFileSync(path, `${placeholderBytes}\n# edited\n`);
    expect(runUpgrade({ ...opts, scope: 'project' }).items[0]?.operatorDecision?.status).toBe('stale');
    const rewritten = runUpgradeDecide({ ...opts, decision: 'remove', paths: [placeholder] });
    expect(rewritten.exitCode, rewritten.error).toBe(0);
    const decisions = readDecisions(opts.cwd).decisions;
    expect(decisions.map((entry: { path: string }) => entry.path)).toEqual([placeholder, 'CLAUDE.md']);
    expect(decisions[0]).toEqual({ path: placeholder, decision: 'remove', contentHash: sha(path) });
    expect(decisions[0].contentHash).not.toBe(firstHash);
    expect(existsSync(path)).toBe(true);
  }, false));

  test('CLI decide from a nested cwd records keep and the project check exits 0', () => sandbox((opts) => {
    const path = join(opts.cwd, placeholder);
    put(path, placeholderBytes);
    const invoke = (args: string[]) => spawnSync(process.execPath, [CLI, 'upgrade', ...args], {
      cwd: dirname(path), env: { ...process.env, HOME: opts.home }, encoding: 'utf8', timeout: 60000,
    });
    const decided = invoke(['decide', '--keep', '.gitkeep', '--json']);
    expect(decided.status, decided.stderr).toBe(0);
    expect(JSON.parse(decided.stdout).recorded).toEqual([{ path: placeholder, decision: 'keep', contentHash: sha(path) }]);
    expect(invoke(['decide', '.gitkeep']).status).toBe(2);
    const check = invoke(['--scope', 'project', '--json']);
    expect(check.status, check.stderr).toBe(0);
    const checked = JSON.parse(check.stdout);
    expect(checked.items).toEqual([]);
    expect(checked.operatorKept.map((item: { path: string }) => item.path)).toEqual([expect.stringMatching(/\.ai\/harness\/triage\/\.gitkeep$/)]);
    const text = invoke(['--scope', 'project']);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain(`Operator kept (${decisionsFile}):`);
    expect(text.stdout).toContain(path);
  }, false));
});

interface LegacyWorktreeFixture {
  readonly main: string;
  readonly projects: string;
  readonly managed: string;
  readonly home: string;
  readonly ghBin: string;
  readonly env: NodeJS.ProcessEnv;
  readonly git: (cwd: string, ...args: string[]) => string;
  /** Add a real linked worktree with one own commit, optionally merged into the target. */
  readonly worktree: (path: string, branch: string, merge: boolean) => string;
}

// Real `git worktree add` checkouts beside a primary checkout, with an
// isolated HOME and managed root. The provider stub knows no merged PR.
function createLegacyWorktreeFixture(): { readonly fixture: LegacyWorktreeFixture; readonly cleanup: () => void } {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'upgrade-legacy-worktrees-')));
  const projects = join(parent, 'projects');
  const main = join(projects, 'repo');
  const managed = join(parent, 'managed');
  const home = join(parent, 'home');
  for (const directory of [main, managed, home]) mkdirSync(directory, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, REPO_HARNESS_WORKTREE_ROOT: managed };
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.name', 'Test');
  git(main, 'config', 'user.email', 'test@example.test');
  writeFileSync(join(main, '.gitignore'), '.ai/\n.claude/\n');
  writeFileSync(join(main, 'README.md'), '# repo\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'base');
  git(main, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const ghBin = join(parent, 'gh');
  writeFileSync(ghBin, '#!/bin/sh\necho "[]"\n');
  chmodSync(ghBin, 0o755);
  const worktree = (path: string, branch: string, merge: boolean) => {
    mkdirSync(dirname(path), { recursive: true });
    git(main, 'worktree', 'add', '-q', '-b', branch, path);
    writeFileSync(join(path, `${branch.replaceAll('/', '-')}.txt`), `${branch}\n`);
    git(path, 'add', '.');
    git(path, 'commit', '-qm', branch);
    if (merge) {
      git(main, 'merge', '-q', '--no-ff', '-m', `merge ${branch}`, branch);
      git(main, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    }
    return path;
  };
  return {
    fixture: { main, projects, managed, home, ghBin, env, git, worktree },
    cleanup: () => rmSync(parent, { recursive: true, force: true }),
  };
}

function legacyWorktreeSandbox(run: (f: LegacyWorktreeFixture) => void): void {
  const { fixture, cleanup } = createLegacyWorktreeFixture();
  try { run(fixture); }
  finally { cleanup(); }
}

async function legacyWorktreeSandboxAsync(run: (f: LegacyWorktreeFixture) => Promise<void>): Promise<void> {
  const { fixture, cleanup } = createLegacyWorktreeFixture();
  try { await run(fixture); }
  finally { cleanup(); }
}

function observeRealChildProcess(pid: number): WorktreeProcess[] {
  if (process.platform === 'linux') {
    try { return [{ pid, cwd: readlinkSync(`/proc/${pid}/cwd`) }]; }
    catch { return []; }
  }
  if (process.platform === 'darwin') {
    const result = spawnSync('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fpn0'], {
      cwd: '/', encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error || result.status !== 0) return [];
    const rows: WorktreeProcess[] = [];
    let currentPid: number | null = null;
    for (const field of result.stdout.split('\0').map((part) => part.replace(/^\n/u, ''))) {
      if (/^p\d+$/u.test(field)) currentPid = Number(field.slice(1));
      else if (field.startsWith('n') && currentPid !== null) rows.push({ pid: currentPid, cwd: field.slice(1) });
    }
    return rows;
  }
  return [];
}

async function withRealChildInDir(
  cwd: string,
  env: NodeJS.ProcessEnv,
  run: (child: { readonly pid: number; readonly stop: () => Promise<void> }) => Promise<void>,
): Promise<void> {
  const child = Bun.spawn([process.execPath, '-e', 'console.log("ready"); setInterval(() => {}, 1000)'], {
    cwd, env, stdout: 'pipe', stderr: 'ignore',
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    child.kill();
    await child.exited;
  };
  try {
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    try { expect(new TextDecoder().decode((await reader.read()).value)).toBe('ready\n'); }
    finally { reader.releaseLock(); }
    await run({ pid: child.pid, stop });
  } finally {
    await stop();
  }
}

describe('legacy sibling worktree cleanup', () => {
  test('apply removes only the merged, clean, unlocked and unowned sibling and its branch', () => legacyWorktreeSandbox((f) => {
    const merged = f.worktree(join(f.projects, 'merged'), 'feat/merged', true);
    const dirty = f.worktree(join(f.projects, 'dirty'), 'feat/dirty', true);
    writeFileSync(join(dirty, 'scratch.txt'), 'uncommitted\n');
    const unmerged = f.worktree(join(f.projects, 'unmerged'), 'feat/unmerged', false);
    const locked = f.worktree(join(f.projects, 'locked'), 'feat/locked', true);
    f.git(f.main, 'worktree', 'lock', locked);
    const owned = f.worktree(join(f.projects, 'owned'), 'feat/owned', true);
    put(join(f.main, '.ai/harness/active-worktree'), `${owned}\n`);
    const detached = join(f.projects, 'detached');
    f.git(f.main, 'worktree', 'add', '-q', '--detach', detached, 'HEAD');
    const nested = f.worktree(join(f.main, '.claude/worktrees/nested'), 'feat/nested', true);
    const managed = f.worktree(join(f.managed, 'repo-wt-managed'), 'feat/managed', true);
    const mergedHead = f.git(f.main, 'rev-parse', 'refs/heads/feat/merged');

    const preview = runLegacyWorktreeCleanup(f.main, f.main, f.env, false, { ghBin: f.ghBin });
    expect(preview.error).toBeUndefined();
    const byPath = new Map(preview.candidates.map((item) => [item.path, item]));
    expect([...byPath.keys()].sort()).toEqual([detached, dirty, locked, merged, owned, unmerged].sort());
    expect(byPath.has(nested)).toBe(false);
    expect(byPath.has(managed)).toBe(false);
    expect(byPath.get(merged)).toEqual({
      path: merged, branch: 'feat/merged', head: mergedHead, verdict: 'remove',
      reason: 'merged into refs/remotes/origin/main', rebuild: `git worktree add -b feat/merged ${merged} ${mergedHead}`,
    });
    expect(byPath.get(dirty)).toEqual(expect.objectContaining({ verdict: 'keep', reason: 'dirty worktree', rebuild: null }));
    expect(byPath.get(unmerged)).toEqual(expect.objectContaining({ verdict: 'deferred', reason: LEGACY_WORKTREE_PROVIDER_DEFERRED }));
    expect(byPath.get(locked)).toEqual(expect.objectContaining({ verdict: 'keep', reason: 'locked' }));
    expect(byPath.get(owned)).toEqual(expect.objectContaining({ verdict: 'keep', reason: 'cleanup has an active-worktree marker reference' }));
    expect(byPath.get(detached)).toEqual(expect.objectContaining({ branch: null, verdict: 'keep', reason: 'no local branch' }));
    for (const path of [merged, dirty, unmerged, locked, owned, detached, nested, managed]) expect(existsSync(path)).toBe(true);

    const announced: string[] = [];
    const applied = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, { ghBin: f.ghBin, beforeRemove: (item) => announced.push(item.path) });
    expect(applied.error).toBeUndefined();
    expect(announced).toEqual([merged]);
    expect(applied.candidates.find((item) => item.path === merged)).toEqual(expect.objectContaining({ verdict: 'removed', head: mergedHead }));
    expect(applied.candidates.filter((item) => item.verdict === 'removed')).toHaveLength(1);
    expect(existsSync(merged)).toBe(false);
    expect(f.git(f.main, 'branch', '--list', 'feat/merged')).toBe('');
    for (const path of [dirty, unmerged, locked, owned, detached, nested, managed]) expect(existsSync(path)).toBe(true);
    for (const branch of ['feat/dirty', 'feat/unmerged', 'feat/locked', 'feat/owned', 'feat/nested', 'feat/managed']) {
      expect(f.git(f.main, 'branch', '--list', branch)).not.toBe('');
    }
    expect(readFileSync(join(dirty, 'scratch.txt'), 'utf8')).toBe('uncommitted\n');
  }));

  test('the local merge proof throws when Git cannot resolve the head commit', () => legacyWorktreeSandbox((f) => {
    const merged = f.worktree(join(f.projects, 'merged'), 'feat/merged', true);
    const target = f.git(f.main, 'rev-parse', 'refs/remotes/origin/main');
    expect(localMergeMode(f.main, f.git(merged, 'rev-parse', 'HEAD'), target, {})).toBe('ancestor');
    expect(() => localMergeMode(f.main, '', target, {})).toThrow('cleanup merge is unproven');
    expect(() => localMergeMode(f.main, 'refs/heads/missing', target, {})).toThrow('cleanup merge is unproven');
  }));

  test('a sibling inside the managed root is left to the sweep', () => legacyWorktreeSandbox((f) => {
    f.worktree(join(f.projects, 'merged'), 'feat/merged', true);
    const outcome = runLegacyWorktreeCleanup(f.main, f.main, { ...f.env, REPO_HARNESS_WORKTREE_ROOT: f.projects }, false, { ghBin: f.ghBin });
    expect(outcome).toEqual({ candidates: [] });
  }));

  test('a sibling that changes after preview is kept by the locked recheck', () => legacyWorktreeSandbox((f) => {
    const merged = f.worktree(join(f.projects, 'merged'), 'feat/merged', true);
    const applied = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, {
      ghBin: f.ghBin, beforeRemove: () => writeFileSync(join(merged, 'late.txt'), 'late edit\n'),
    });
    expect(applied.error).toBeUndefined();
    expect(applied.candidates).toEqual([expect.objectContaining({ path: merged, verdict: 'keep', reason: 'changed before removal: cleanup_blocked_dirty_worktree' })]);
    expect(readFileSync(join(merged, 'late.txt'), 'utf8')).toBe('late edit\n');
    expect(f.git(f.main, 'branch', '--list', 'feat/merged')).not.toBe('');
  }));

  test('a sibling on the cloned integration branch is kept while the primary checkout is on another branch', () => legacyWorktreeSandbox((f) => {
    const clone = join(f.projects, 'clone');
    f.git(f.projects, 'clone', '-q', f.main, clone);
    f.git(clone, 'checkout', '-q', '-b', 'develop');
    const sibling = join(f.projects, 'clone-main');
    f.git(clone, 'worktree', 'add', '-q', sibling, 'main');
    const head = f.git(clone, 'rev-parse', 'refs/heads/main');
    for (const apply of [false, true]) {
      const outcome = runLegacyWorktreeCleanup(clone, clone, f.env, apply, { ghBin: f.ghBin });
      expect(outcome.error).toBeUndefined();
      expect(outcome.candidates).toEqual([{ path: sibling, branch: 'main', head, verdict: 'keep', reason: 'branch has no commits of its own', rebuild: null }]);
    }
    expect(existsSync(sibling)).toBe(true);
    expect(f.git(clone, 'rev-parse', 'refs/heads/main')).toBe(head);
  }));

  test('a sibling on the local integration branch is kept even with a direct commit in its reflog', () => legacyWorktreeSandbox((f) => {
    f.git(f.main, 'checkout', '-q', '-b', 'develop');
    const sibling = join(f.projects, 'main-checkout');
    f.git(f.main, 'worktree', 'add', '-q', sibling, 'main');
    writeFileSync(join(sibling, 'direct.txt'), 'direct\n');
    f.git(sibling, 'add', '.');
    f.git(sibling, 'commit', '-qm', 'direct commit on main');
    f.git(f.main, 'update-ref', 'refs/remotes/origin/main', 'refs/heads/main');
    const head = f.git(f.main, 'rev-parse', 'refs/heads/main');
    for (const apply of [false, true]) {
      const outcome = runLegacyWorktreeCleanup(f.main, f.main, f.env, apply, { ghBin: f.ghBin });
      expect(outcome.error).toBeUndefined();
      expect(outcome.candidates).toEqual([{ path: sibling, branch: 'main', head, verdict: 'keep', reason: 'integration branch', rebuild: null }]);
    }
    expect(existsSync(sibling)).toBe(true);
    expect(f.git(f.main, 'rev-parse', 'refs/heads/main')).toBe(head);
  }));

  test('a sibling on a branch named by a slash-named remote target is kept', () => legacyWorktreeSandbox((f) => {
    put(join(f.main, '.ai/harness/policy.json'), JSON.stringify({ worktree_strategy: { merge_back: { target: 'my/fork/main' } } }));
    f.git(f.main, 'update-ref', 'refs/remotes/my/fork/main', 'HEAD');
    f.git(f.main, 'checkout', '-q', '-b', 'develop');
    const sibling = join(f.projects, 'main-checkout');
    f.git(f.main, 'worktree', 'add', '-q', sibling, 'main');
    writeFileSync(join(sibling, 'direct.txt'), 'direct\n');
    f.git(sibling, 'add', '.');
    f.git(sibling, 'commit', '-qm', 'direct commit on main');
    const head = f.git(f.main, 'rev-parse', 'refs/heads/main');
    for (const apply of [false, true]) {
      const outcome = runLegacyWorktreeCleanup(f.main, f.main, f.env, apply, { ghBin: f.ghBin });
      expect(outcome.error).toBeUndefined();
      expect(outcome.candidates).toEqual([{ path: sibling, branch: 'main', head, verdict: 'keep', reason: 'integration branch', rebuild: null }]);
    }
    expect(existsSync(sibling)).toBe(true);
    expect(f.git(f.main, 'rev-parse', 'refs/heads/main')).toBe(head);
  }));

  test('a target that is not a branch keeps every sibling', () => legacyWorktreeSandbox((f) => {
    f.git(f.main, 'tag', 'v1');
    put(join(f.main, '.ai/harness/policy.json'), JSON.stringify({ worktree_strategy: { merge_back: { target: 'refs/tags/v1' } } }));
    const merged = f.worktree(join(f.projects, 'merged'), 'feat/merged', true);
    const head = f.git(f.main, 'rev-parse', 'refs/heads/feat/merged');
    for (const apply of [false, true]) {
      const outcome = runLegacyWorktreeCleanup(f.main, f.main, f.env, apply, { ghBin: f.ghBin });
      expect(outcome.error).toBeUndefined();
      expect(outcome.candidates).toEqual([{ path: merged, branch: 'feat/merged', head, verdict: 'keep', reason: 'integration target is not a branch', rebuild: null }]);
    }
    expect(existsSync(merged)).toBe(true);
    expect(f.git(f.main, 'branch', '--list', 'feat/merged')).not.toBe('');
  }));

  test('a never-committed branch at the target tip is kept', () => legacyWorktreeSandbox((f) => {
    const fresh = join(f.projects, 'fresh');
    f.git(f.main, 'worktree', 'add', '-q', '-b', 'fresh', fresh, 'refs/remotes/origin/main');
    for (const apply of [false, true]) {
      const outcome = runLegacyWorktreeCleanup(f.main, f.main, f.env, apply, { ghBin: f.ghBin });
      expect(outcome.error).toBeUndefined();
      expect(outcome.candidates).toEqual([expect.objectContaining({ path: fresh, branch: 'fresh', verdict: 'keep', reason: 'branch has no commits of its own' })]);
    }
    expect(existsSync(fresh)).toBe(true);
    expect(f.git(f.main, 'branch', '--list', 'fresh')).not.toBe('');
  }));

  test('a sibling with an open task runtime is kept', () => legacyWorktreeSandbox((f) => {
    const merged = f.worktree(join(f.projects, 'merged'), 'feat/merged', true);
    mkdirSync(join(f.main, '.ai/harness/runs/task-workspaces', taskWorkspaceKey(join(f.main, '.git'), merged)), { recursive: true });
    for (const apply of [false, true]) {
      const outcome = runLegacyWorktreeCleanup(f.main, f.main, f.env, apply, { ghBin: f.ghBin });
      expect(outcome.error).toBeUndefined();
      expect(outcome.candidates).toEqual([expect.objectContaining({ path: merged, verdict: 'keep', reason: 'runtime is open' })]);
    }
    expect(existsSync(merged)).toBe(true);
    expect(f.git(f.main, 'branch', '--list', 'feat/merged')).not.toBe('');
  }));

  test('a sibling with submodules is kept before removal', () => legacyWorktreeSandbox((f) => {
    const sibling = f.worktree(join(f.projects, 'submodules'), 'feat/submodules', false);
    writeFileSync(join(sibling, '.gitmodules'), '');
    f.git(sibling, 'add', '.gitmodules');
    f.git(sibling, 'commit', '-qm', 'gitmodules');
    f.git(f.main, 'merge', '-q', '--no-ff', '-m', 'merge feat/submodules', 'feat/submodules');
    f.git(f.main, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    for (const apply of [false, true]) {
      const outcome = runLegacyWorktreeCleanup(f.main, f.main, f.env, apply, { ghBin: f.ghBin });
      expect(outcome.error).toBeUndefined();
      expect(outcome.candidates).toEqual([expect.objectContaining({ path: sibling, verdict: 'keep', reason: 'submodules present' })]);
    }
    expect(existsSync(sibling)).toBe(true);
  }));

  test('project upgrade keeps the sibling that holds the caller cwd while cwd selects the repository', () => legacyWorktreeSandbox((f) => {
    const merged = f.worktree(join(f.projects, 'merged'), 'feat/merged', true);
    const callerCwd = join(merged, 'sub');
    mkdirSync(callerCwd);
    const opts = { cwd: f.main, callerCwd, home: f.home, packageRoot: ROOT, scope: 'project' as const, env: { REPO_HARNESS_WORKTREE_ROOT: f.managed } };
    for (const apply of [false, true]) {
      const result = runUpgrade({ ...opts, apply });
      expect(result.exitCode, result.error).toBe(0);
      expect(result.legacyWorktrees?.candidates).toEqual([expect.objectContaining({ path: merged, verdict: 'keep', reason: 'current checkout' })]);
    }
    expect(existsSync(merged)).toBe(true);
    expect(f.git(f.main, 'branch', '--list', 'feat/merged')).not.toBe('');
  }));

  test('project upgrade previews path, branch and HEAD with a pending exit, then apply removes the sibling', () => legacyWorktreeSandbox((f) => {
    const merged = f.worktree(join(f.projects, 'merged'), 'feat/merged', true);
    const head = f.git(f.main, 'rev-parse', 'refs/heads/feat/merged');
    const opts = { cwd: f.main, home: f.home, packageRoot: ROOT, scope: 'project' as const, env: { REPO_HARNESS_WORKTREE_ROOT: f.managed } };
    const preview = runUpgrade(opts);
    expect(preview.items).toEqual([]);
    expect(preview.exitCode, preview.error).toBe(1);
    const text = formatUpgradeResult(preview);
    expect(text).toContain('project legacy-worktree:');
    expect(text).toContain(`  ${merged}: branch=feat/merged; head=${head}; remove; merged into refs/remotes/origin/main`);
    expect(text).toContain(`    rebuild: git worktree add -b feat/merged ${merged} ${head}`);
    expect(text).toContain('  note: a checkout with ignored data that cannot be regenerated is kept; removal deletes regenerable ignored files.');
    const json = JSON.parse(formatUpgradeResult(preview, true));
    expect(json.legacyWorktrees.candidates).toEqual([expect.objectContaining({ path: merged, branch: 'feat/merged', head, verdict: 'remove' })]);
    expect(existsSync(merged)).toBe(true);

    const announced: string[] = [];
    const applied = runUpgrade({ ...opts, apply: true }, { beforeLegacyWorktreeRemove: (item) => announced.push(item.rebuild!) });
    expect(applied.exitCode, applied.error).toBe(0);
    expect(announced).toEqual([`git worktree add -b feat/merged ${merged} ${head}`]);
    expect(applied.legacyWorktrees?.candidates).toEqual([expect.objectContaining({ path: merged, verdict: 'removed' })]);
    expect(existsSync(merged)).toBe(false);
    expect(f.git(f.main, 'branch', '--list', 'feat/merged')).toBe('');
    const after = runUpgrade(opts);
    expect(after.legacyWorktrees).toBeUndefined();
    expect(after.exitCode, after.error).toBe(0);
  }));

  test('preview defers a squash-merged sibling as pending without querying the provider; apply proves it there and removes it', () => legacyWorktreeSandbox((f) => {
    const squashed = f.worktree(join(f.projects, 'squashed'), 'feat/squashed', false);
    const head = f.git(f.main, 'rev-parse', 'refs/heads/feat/squashed');
    f.git(f.main, 'merge', '-q', '--squash', 'feat/squashed');
    f.git(f.main, 'commit', '-qm', 'squash feat/squashed');
    const squash = f.git(f.main, 'rev-parse', 'HEAD');
    // A later edit of the same file defeats the local merge-tree proof, so only the provider can prove the merge.
    writeFileSync(join(f.main, 'feat-squashed.txt'), 'later\n');
    f.git(f.main, 'commit', '-qam', 'later conflicting edit');
    f.git(f.main, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const log = join(dirname(f.ghBin), 'gh-merged.log');
    const gh = join(dirname(f.ghBin), 'gh-merged');
    const pulls = [{ number: 7, state: 'closed', merged_at: '2026-10-01T00:00:00Z', base: { ref: 'main' }, head: { sha: head }, merge_commit_sha: squash }];
    writeFileSync(gh, `#!/bin/sh\necho "$*" >> '${log}'\necho '${JSON.stringify(pulls)}'\n`);
    chmodSync(gh, 0o755);

    const preview = runLegacyWorktreeCleanup(f.main, f.main, f.env, false, { ghBin: gh });
    const rebuild = `git worktree add -b feat/squashed ${squashed} ${head}`;
    expect(preview).toEqual({ candidates: [{ path: squashed, branch: 'feat/squashed', head, verdict: 'deferred', reason: LEGACY_WORKTREE_PROVIDER_DEFERRED, rebuild }] });
    expect(existsSync(log)).toBe(false);
    const upgradePreview = runUpgrade({ cwd: f.main, home: f.home, packageRoot: ROOT, scope: 'project', env: { REPO_HARNESS_WORKTREE_ROOT: f.managed } });
    expect(upgradePreview.exitCode, upgradePreview.error).toBe(1);
    expect(upgradePreview.legacyWorktrees?.candidates).toEqual([expect.objectContaining({ path: squashed, verdict: 'deferred', reason: LEGACY_WORKTREE_PROVIDER_DEFERRED })]);
    const text = formatUpgradeResult(upgradePreview);
    expect(text).toContain(`  ${squashed}: branch=feat/squashed; head=${head}; deferred; ${LEGACY_WORKTREE_PROVIDER_DEFERRED}`);
    expect(text).toContain(`    rebuild: ${rebuild}`);
    expect(text).toContain('  note: a checkout with ignored data that cannot be regenerated is kept; removal deletes regenerable ignored files.');
    expect(existsSync(log)).toBe(false);
    expect(existsSync(squashed)).toBe(true);

    const applied = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, { ghBin: gh });
    expect(applied.error).toBeUndefined();
    expect(applied.candidates).toEqual([expect.objectContaining({ path: squashed, verdict: 'removed', reason: 'provider-proven merge into refs/remotes/origin/main' })]);
    expect(readFileSync(log, 'utf8')).toContain(`commits/${head}/pulls`);
    expect(existsSync(squashed)).toBe(false);
    expect(f.git(f.main, 'branch', '--list', 'feat/squashed')).toBe('');
  }));

  test.each(['root', 'nested'] as const)('a real child process in a merged sibling (%s) keeps it in preview and apply, then apply removes it after exit', (where) => legacyWorktreeSandboxAsync(async (f) => {
    const merged = f.worktree(join(f.projects, 'merged'), 'feat/merged', false);
    const sub = join(merged, 'sub');
    if (where === 'nested') {
      put(join(sub, 'nested.txt'), 'nested\n');
      f.git(merged, 'add', '.');
      f.git(merged, 'commit', '-qm', 'nested');
    }
    f.git(f.main, 'merge', '-q', '--no-ff', '-m', 'merge feat/merged', 'feat/merged');
    f.git(f.main, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const targetDir = where === 'nested' ? sub : merged;
    await withRealChildInDir(targetDir, f.env, async (child) => {
      const processes = () => observeRealChildProcess(child.pid);
      const preview = runLegacyWorktreeCleanup(f.main, f.main, f.env, false, { ghBin: f.ghBin, processes });
      expect(preview.error).toBeUndefined();
      expect(preview.candidates).toEqual([expect.objectContaining({ path: merged, verdict: 'keep', reason: 'process_in_use', rebuild: null })]);
      expect(existsSync(merged)).toBe(true);

      const announced: string[] = [];
      const applied = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, {
        ghBin: f.ghBin, processes, beforeRemove: (item) => announced.push(item.path),
      });
      expect(applied.error).toBeUndefined();
      expect(announced).toEqual([]);
      expect(applied.candidates).toEqual([expect.objectContaining({ path: merged, verdict: 'keep', reason: 'process_in_use', rebuild: null })]);
      expect(existsSync(merged)).toBe(true);
      expect(f.git(f.main, 'branch', '--list', 'feat/merged')).not.toBe('');
      expect(readFileSync(join(merged, 'feat-merged.txt'), 'utf8')).toBe('feat/merged\n');

      await child.stop();
      const afterExit = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, { ghBin: f.ghBin, processes });
      expect(afterExit.error).toBeUndefined();
      expect(afterExit.candidates).toEqual([expect.objectContaining({ path: merged, verdict: 'removed' })]);
      expect(existsSync(merged)).toBe(false);
      expect(f.git(f.main, 'branch', '--list', 'feat/merged')).toBe('');
    });
  }));

  test('a null process reader keeps siblings with process_unknown and plan scans at most once per repository', () => legacyWorktreeSandbox((f) => {
    const dirty = f.worktree(join(f.projects, 'dirty'), 'feat/dirty', true);
    writeFileSync(join(dirty, 'dirty.txt'), 'dirty\n');
    let scans = 0;
    const countNull = () => { scans += 1; return null; };
    expect(runLegacyWorktreeCleanup(f.main, f.main, f.env, false, { ghBin: f.ghBin, processes: countNull }).candidates)
      .toEqual([expect.objectContaining({ path: dirty, verdict: 'keep', reason: 'dirty worktree' })]);
    expect(runLegacyWorktreeCleanup(f.main, f.main, f.env, true, { ghBin: f.ghBin, processes: countNull }).candidates)
      .toEqual([expect.objectContaining({ path: dirty, verdict: 'keep', reason: 'dirty worktree' })]);
    expect(scans).toBe(0);

    const first = f.worktree(join(f.projects, 'first'), 'feat/first', true);
    const second = f.worktree(join(f.projects, 'second'), 'feat/second', true);
    const preview = runLegacyWorktreeCleanup(f.main, f.main, f.env, false, { ghBin: f.ghBin, processes: countNull });
    expect(scans).toBe(1);
    expect(preview.error).toBeUndefined();
    for (const path of [first, second]) {
      expect(preview.candidates.find((item) => item.path === path)).toEqual(expect.objectContaining({ verdict: 'keep', reason: 'process_unknown', rebuild: null }));
    }

    scans = 0;
    const announced: string[] = [];
    const applied = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, {
      ghBin: f.ghBin, processes: countNull, beforeRemove: (item) => announced.push(item.path),
    });
    expect(scans).toBe(1);
    expect(announced).toEqual([]);
    expect(applied.error).toBeUndefined();
    for (const path of [first, second]) {
      expect(applied.candidates.find((item) => item.path === path)).toEqual(expect.objectContaining({ verdict: 'keep', reason: 'process_unknown', rebuild: null }));
      expect(existsSync(path)).toBe(true);
    }

    // Without options.processes, the default worktreeProcesses reader applies.
    try {
      setControlledWorktreeProcesses(() => null);
      for (const apply of [false, true]) {
        const outcome = runLegacyWorktreeCleanup(f.main, f.main, f.env, apply, { ghBin: f.ghBin });
        for (const path of [first, second]) {
          expect(outcome.candidates.find((item) => item.path === path)).toEqual(expect.objectContaining({ verdict: 'keep', reason: 'process_unknown' }));
        }
      }
    } finally {
      setControlledWorktreeProcesses([]);
    }

    // Apply scans once in plan and makes a fresh barrier scan for each removal.
    scans = 0;
    const removed = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, {
      ghBin: f.ghBin, processes: () => { scans += 1; return []; },
    });
    expect(removed.error).toBeUndefined();
    expect(scans).toBe(3);
    for (const path of [first, second]) expect(existsSync(path)).toBe(false);
    expect(existsSync(dirty)).toBe(true);
  }));

  test('a process entering after plan keeps the sibling via the locked barrier', () => legacyWorktreeSandboxAsync(async (f) => {
    const merged = f.worktree(join(f.projects, 'merged'), 'feat/merged', true);
    await withRealChildInDir(merged, f.env, async (child) => {
      let entered = false;
      let scans = 0;
      const processes = () => {
        scans += 1;
        return entered ? observeRealChildProcess(child.pid) : [];
      };
      const applied = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, {
        ghBin: f.ghBin,
        processes,
        beforeRemove: () => { entered = true; },
      });
      expect(applied.error).toBeUndefined();
      expect(scans).toBe(2);
      expect(applied.candidates).toEqual([expect.objectContaining({ path: merged, verdict: 'keep', reason: 'changed before removal: process_in_use' })]);
      expect(existsSync(merged)).toBe(true);
      expect(f.git(f.main, 'branch', '--list', 'feat/merged')).not.toBe('');
      expect(readFileSync(join(merged, 'feat-merged.txt'), 'utf8')).toBe('feat/merged\n');
    });
  }));

  test('ignored unregenerable data (.env) keeps the sibling in preview, apply and after plan without changing bytes', () => legacyWorktreeSandbox((f) => {
    appendFileSync(join(f.main, '.git/info/exclude'), '.env\n');
    const merged = f.worktree(join(f.projects, 'merged'), 'feat/merged', true);
    const unmerged = f.worktree(join(f.projects, 'unmerged'), 'feat/unmerged', false);
    const envBytes = 'SECRET=keep-me\n';
    writeFileSync(join(merged, '.env'), envBytes);
    writeFileSync(join(unmerged, '.env'), envBytes);

    const preview = runLegacyWorktreeCleanup(f.main, f.main, f.env, false, { ghBin: f.ghBin });
    expect(preview.error).toBeUndefined();
    for (const path of [merged, unmerged]) {
      expect(preview.candidates.find((item) => item.path === path)).toEqual(expect.objectContaining({
        verdict: 'keep', reason: expect.stringContaining('cleanup blocked by ignored worktree data: ".env"'), rebuild: null,
      }));
      expect(readFileSync(join(path, '.env'), 'utf8')).toBe(envBytes);
    }

    const announced: string[] = [];
    const applied = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, {
      ghBin: f.ghBin, beforeRemove: (item) => announced.push(item.path),
    });
    expect(applied.error).toBeUndefined();
    expect(announced).toEqual([]);
    expect(applied.candidates.find((item) => item.path === merged)).toEqual(expect.objectContaining({
      verdict: 'keep', reason: expect.stringContaining('cleanup blocked by ignored worktree data: ".env"'), rebuild: null,
    }));
    expect(readFileSync(join(merged, '.env'), 'utf8')).toBe(envBytes);
    expect(f.git(f.main, 'branch', '--list', 'feat/merged')).not.toBe('');

    const late = f.worktree(join(f.projects, 'late'), 'feat/late', true);
    const lateBytes = 'SECRET=after-plan\n';
    const lateApplied = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, {
      ghBin: f.ghBin,
      beforeRemove: (item) => { if (item.path === late) writeFileSync(join(late, '.env'), lateBytes); },
    });
    expect(lateApplied.error).toBeUndefined();
    expect(lateApplied.candidates.find((item) => item.path === late)).toEqual(expect.objectContaining({
      verdict: 'keep', reason: expect.stringMatching(/^changed before removal: cleanup blocked by ignored worktree data: "\.env"/),
    }));
    expect(readFileSync(join(late, '.env'), 'utf8')).toBe(lateBytes);
    expect(f.git(f.main, 'branch', '--list', 'feat/late')).not.toBe('');
  }));

  test('regenerable ignored output accepted by closeout does not block removal', () => legacyWorktreeSandbox((f) => {
    appendFileSync(join(f.main, '.git/info/exclude'), 'node_modules/\n');
    const merged = f.worktree(join(f.projects, 'merged'), 'feat/merged', true);
    put(join(merged, 'node_modules/pkg/index.js'), 'export {};\n');
    put(join(merged, '.ai/harness/runs/hook-events.jsonl'), '{}\n');

    const preview = runLegacyWorktreeCleanup(f.main, f.main, f.env, false, { ghBin: f.ghBin });
    expect(preview.error).toBeUndefined();
    expect(preview.candidates).toEqual([expect.objectContaining({ path: merged, verdict: 'remove' })]);

    const applied = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, { ghBin: f.ghBin });
    expect(applied.error).toBeUndefined();
    expect(applied.candidates).toEqual([expect.objectContaining({ path: merged, verdict: 'removed' })]);
    expect(existsSync(merged)).toBe(false);
    expect(f.git(f.main, 'branch', '--list', 'feat/merged')).toBe('');
  }));

  test('a worktree own active-worktree marker appearing after plan keeps the sibling', () => legacyWorktreeSandbox((f) => {
    const merged = f.worktree(join(f.projects, 'merged'), 'feat/merged', true);
    const applied = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, {
      ghBin: f.ghBin,
      beforeRemove: () => put(join(merged, '.ai/harness/active-worktree'), `${merged}\n`),
    });
    expect(applied.error).toBeUndefined();
    expect(applied.candidates).toEqual([expect.objectContaining({
      path: merged, verdict: 'keep', reason: 'changed before removal: cleanup has an active-worktree marker reference',
    })]);
    expect(existsSync(merged)).toBe(true);
    expect(readFileSync(join(merged, '.ai/harness/active-worktree'), 'utf8')).toBe(`${merged}\n`);
    expect(f.git(f.main, 'branch', '--list', 'feat/merged')).not.toBe('');
  }));

  test('one occupied sibling and one free sibling in the same run removes only the free sibling', () => legacyWorktreeSandboxAsync(async (f) => {
    const occupied = f.worktree(join(f.projects, 'occupied'), 'feat/occupied', true);
    const free = f.worktree(join(f.projects, 'free'), 'feat/free', true);
    await withRealChildInDir(occupied, f.env, async (child) => {
      const processes = () => observeRealChildProcess(child.pid);
      const preview = runLegacyWorktreeCleanup(f.main, f.main, f.env, false, { ghBin: f.ghBin, processes });
      expect(preview.error).toBeUndefined();
      expect(preview.candidates.find((item) => item.path === occupied)).toEqual(expect.objectContaining({ verdict: 'keep', reason: 'process_in_use', rebuild: null }));
      expect(preview.candidates.find((item) => item.path === free)).toEqual(expect.objectContaining({ verdict: 'remove' }));

      const applied = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, { ghBin: f.ghBin, processes });
      expect(applied.error).toBeUndefined();
      expect(applied.candidates.find((item) => item.path === occupied)).toEqual(expect.objectContaining({ verdict: 'keep', reason: 'process_in_use', rebuild: null }));
      expect(applied.candidates.find((item) => item.path === free)).toEqual(expect.objectContaining({ verdict: 'removed' }));
      expect(existsSync(occupied)).toBe(true);
      expect(f.git(f.main, 'branch', '--list', 'feat/occupied')).not.toBe('');
      expect(readFileSync(join(occupied, 'feat-occupied.txt'), 'utf8')).toBe('feat/occupied\n');
      expect(existsSync(free)).toBe(false);
      expect(f.git(f.main, 'branch', '--list', 'feat/free')).toBe('');
    });
  }));

  test.each(['wrong-head', 'missing-head'] as const)('squash-merged sibling with %s in provider answer is kept and beforeRemove does not run', (kind) => legacyWorktreeSandbox((f) => {
    const squashed = f.worktree(join(f.projects, 'squashed'), 'feat/squashed', false);
    f.git(f.main, 'merge', '-q', '--squash', 'feat/squashed');
    f.git(f.main, 'commit', '-qm', 'squash feat/squashed');
    const squash = f.git(f.main, 'rev-parse', 'HEAD');
    writeFileSync(join(f.main, 'feat-squashed.txt'), 'later\n');
    f.git(f.main, 'commit', '-qam', 'later conflicting edit');
    f.git(f.main, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const gh = join(dirname(f.ghBin), `gh-${kind}`);
    const pull = kind === 'wrong-head'
      ? { number: 7, state: 'closed', merged_at: '2026-10-01T00:00:00Z', base: { ref: 'main' }, head: { sha: '0'.repeat(40) }, merge_commit_sha: squash }
      : { number: 7, state: 'closed', merged_at: '2026-10-01T00:00:00Z', base: { ref: 'main' }, merge_commit_sha: squash };
    writeFileSync(gh, `#!/bin/sh\necho '${JSON.stringify([pull])}'\n`);
    chmodSync(gh, 0o755);

    const announced: string[] = [];
    const applied = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, {
      ghBin: gh, beforeRemove: (item) => announced.push(item.path),
    });
    expect(applied.error).toBeUndefined();
    expect(announced).toEqual([]);
    expect(applied.candidates).toEqual([expect.objectContaining({
      path: squashed, verdict: 'keep', reason: 'cleanup merge is unproven', rebuild: null,
    })]);
    expect(existsSync(squashed)).toBe(true);
    expect(f.git(f.main, 'branch', '--list', 'feat/squashed')).not.toBe('');
  }));

  test('an absorbed branch with an unpushed commit defers in preview without querying the provider and is kept in apply without exact-head proof', () => legacyWorktreeSandbox((f) => {
    const absorbed = f.worktree(join(f.projects, 'absorbed'), 'feat/absorbed', false);
    const head = f.git(f.main, 'rev-parse', 'refs/heads/feat/absorbed');
    f.git(f.main, 'merge', '-q', '--squash', 'feat/absorbed');
    f.git(f.main, 'commit', '-qm', 'squash feat/absorbed');
    f.git(f.main, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const log = join(dirname(f.ghBin), 'gh-absorbed.log');
    const gh = join(dirname(f.ghBin), 'gh-absorbed');
    writeFileSync(gh, `#!/bin/sh\necho "$*" >> '${log}'\necho '[]'\n`);
    chmodSync(gh, 0o755);

    const preview = runLegacyWorktreeCleanup(f.main, f.main, f.env, false, { ghBin: gh });
    expect(preview.error).toBeUndefined();
    expect(preview.candidates).toEqual([expect.objectContaining({
      path: absorbed, branch: 'feat/absorbed', head, verdict: 'deferred', reason: LEGACY_WORKTREE_PROVIDER_DEFERRED,
    })]);
    expect(existsSync(log)).toBe(false);

    const announced: string[] = [];
    const applied = runLegacyWorktreeCleanup(f.main, f.main, f.env, true, {
      ghBin: gh, beforeRemove: (item) => announced.push(item.path),
    });
    expect(applied.error).toBeUndefined();
    expect(announced).toEqual([]);
    expect(applied.candidates).toEqual([expect.objectContaining({
      path: absorbed, verdict: 'keep', reason: 'cleanup merge is unproven', rebuild: null,
    })]);
    expect(existsSync(absorbed)).toBe(true);
    expect(f.git(f.main, 'branch', '--list', 'feat/absorbed')).not.toBe('');
  }));
});

function projectionSandbox(run: (opts: { cwd: string; home: string; packageRoot: string }, router: string) => void): void {
  sandbox((opts) => {
    const router = join(opts.home, '.codex/skills/repo-harness');
    writeOlderSkill(router);
    seedRecord(opts.home, router, { owner: 'core', committed: { type: 'directory', sha256: hashManagedTree(router) } });
    const packageRoot = join(opts.home, 'active-source');
    mkdirSync(packageRoot);
    for (const path of ['src', 'scripts', 'assets', 'references', 'SKILL.md', 'package.json']) {
      cpSync(join(ROOT, path), join(packageRoot, path), { recursive: true, verbatimSymlinks: true });
    }
    put(join(packageRoot, '.ai/harness/state/effective.json'), '{"revision":1}\n');
    put(join(packageRoot, 'dist/hook-entry.js'), 'shipped runtime bundle\n');
    put(join(packageRoot, 'dist/unshipped-build.js'), 'build residue\n');
    put(join(packageRoot, 'plans/untracked.md'), 'untracked plan\n');
    run({ ...opts, packageRoot }, join(opts.home, '.codex/skills/repo-harness'));
  }, false);
}

describe('upgrade copy projection fences', () => {
  test('runtime writes and new untracked plans during staging do not abort a real router refresh', () => projectionSandbox((opts, router) => {
    let staged = false;
    const result = runUpgrade({ ...opts, scope: 'global', apply: true }, {
      afterStage(item) {
        if (item.path !== router) return;
        staged = true;
        put(join(opts.packageRoot, '.ai/harness/state/effective.json'), '{"revision":2}\n');
        put(join(opts.packageRoot, 'plans/new-untracked.md'), 'new concurrent plan\n');
        put(join(opts.packageRoot, 'dist/unshipped-build.js'), 'new build residue\n');
      },
    });
    expect(staged).toBe(true);
    expect(result.exitCode, result.error).toBe(0);
    expect(result.refreshedPaths, JSON.stringify(result.items)).toContain(router);
    expect(readFileSync(join(router, 'SKILL.md'))).toEqual(readFileSync(join(opts.packageRoot, 'SKILL.md')));
    for (const path of ['.ai/harness/state/effective.json', 'plans/untracked.md', 'plans/new-untracked.md', 'dist/unshipped-build.js']) {
      expect(existsSync(join(router, path))).toBe(false);
    }
    expect(runUpgrade({ ...opts, scope: 'global' }).items.some(item => item.path === router)).toBe(false);
  }));

  for (const projected of ['SKILL.md', 'dist/hook-entry.js']) test(`a projected ${projected} edit during staging aborts and preserves the installed bytes`, () => projectionSandbox((opts, router) => {
    const before = tree(router);
    let staged = false;
    const result = runUpgrade({ ...opts, scope: 'global', apply: true }, {
      afterStage(item) {
        if (item.path !== router) return;
        staged = true;
        put(join(opts.packageRoot, projected), 'concurrent projected file edit\n');
      },
    });
    expect(staged).toBe(true);
    expect(result.exitCode, result.error).toBe(0);
    expect(result.refreshedPaths).not.toContain(router);
    expect(result.items.find(item => item.path === router)).toEqual(expect.objectContaining({
      action: 'report', reason: 'Source or target changed during staging.',
    }));
    expect(tree(router)).toEqual(before);
  }));
});

test('a non-root provider uses its declared surface for hashing and real staging', async () => {
  const { hashUpgradeSource } = await import('../../src/effects/upgrade/legacy-inventory');
  projectionSandbox((opts) => {
    const provider = join(opts.home, '.codex/skills/repo-harness-cross-review');
    writeOlderSkill(provider);
    seedRecord(opts.home, provider, { owner: 'cross-review', committed: { type: 'directory', sha256: hashManagedTree(provider) } });
    const source = join(opts.packageRoot, 'assets/skills/repo-harness-cross-review');
    put(join(source, 'examples/outside-projection.md'), 'source example outside canonical includes\n');
    const planned = runUpgrade({ ...opts, scope: 'global' }).items.find(item => item.path === provider);
    expect(planned?.action).toBe('refresh');
    expect(planned?.sourcePath).toBe(source);
    expect(planned?.sourceSurface).toBe('command-facade');
    expect(hashUpgradeSource(source, opts.packageRoot, 'canonical-skill'))
      .not.toBe(hashUpgradeSource(source, opts.packageRoot, 'command-facade'));
    let staged = false;
    const result = runUpgrade({ ...opts, scope: 'global', apply: true }, {
      afterStage(item, staging) {
        if (item.path !== provider) return;
        staged = true;
        expect(item.sourceSurface).toBe(planned?.sourceSurface);
        expect(hashUpgradeSource(source, opts.packageRoot, item.sourceSurface)).toBe(hashManagedTree(staging));
        expect(planned?.expectedSourceHash).toBe(hashManagedTree(staging));
        put(join(source, '.DS_Store'), 'concurrent excluded metadata edit\n');
      },
    });
    expect(staged).toBe(true);
    expect(result.exitCode, result.error).toBe(0);
    expect(result.refreshedPaths, JSON.stringify(result.items)).toContain(provider);
    expect(existsSync(join(provider, 'examples/outside-projection.md'))).toBe(true);
    expect(readFileSync(join(provider, 'SKILL.md'))).toEqual(readFileSync(join(source, 'SKILL.md')));
    expect(runUpgrade({ ...opts, scope: 'global' }).items.some(item => item.path === provider)).toBe(false);
  });
});

test('directory source hashing rejects missing and invalid surfaces while file hashing needs no surface', async () => {
  const { hashUpgradeSource, legacyPathSnapshot } = await import('../../src/effects/upgrade/legacy-inventory');
  expect(() => hashUpgradeSource(ROOT, ROOT, undefined)).toThrow('source surface is missing or invalid');
  expect(() => Reflect.apply(hashUpgradeSource, undefined, [ROOT, ROOT, 'unknown-surface']))
    .toThrow('source surface is missing or invalid');
  const file = join(ROOT, 'SKILL.md');
  expect(hashUpgradeSource(file, ROOT, undefined)).toBe(legacyPathSnapshot(file)?.contentHash ?? null);
});

function nonRouterSkillSandbox(
  name: 'repo-harness-cross-review',
  run: (opts: { cwd: string; home: string; packageRoot: string }, source: string, installed: string) => void,
): void {
  projectionSandbox((opts) => {
    const source = join(opts.packageRoot, 'assets/skills', name);
    const installed = join(opts.home, '.codex/skills', name);
    const env = { HOME: opts.home, BUN_INSTALL: join(opts.home, '.bun') };
    withHostConfigTransaction(env, undefined, transaction => {
      const copy = stageInstalledSkillCopy(source, 'command-facade', transaction, workflowContract);
      openHostConfigGate({ env }).writePaths([{ path: installed, owner: 'cross-review', entry: { type: 'directory', source: copy } }], { transaction });
    });
    put(join(source, 'examples/new-resource.md'), 'new non-router resource\n');
    put(join(source, '.DS_Store'), 'excluded metadata\n');
    run(opts, source, installed);
  });
}

for (const name of ['repo-harness-cross-review'] as const) {
  test(`${name} refresh keeps top-level examples and matches a whole-folder copy with plain excludes`, async () => {
    const { installedCopyTreeOptions, managedTreeEntries } = await import('../../src/effects/managed-tree');
    nonRouterSkillSandbox(name, (opts, source, installed) => {
      const planned = runUpgrade({ ...opts, scope: 'global' }).items.find(item => item.path === installed);
      expect(planned?.action).toBe('refresh');
      expect(planned?.sourceSurface).toBe('command-facade');
      // Use the installer's real filesystem primitive as the independent copy.
      const wholeFolder = join(opts.home, `whole-folder-${name}`);
      cpSync(source, wholeFolder, { recursive: true });
      const contract = JSON.parse(readFileSync(join(opts.packageRoot, 'assets/workflow-contract.v1.json'), 'utf8'));
      const expectedFiles = managedTreeEntries(wholeFolder, installedCopyTreeOptions('command-facade', contract));
      let staged = false;
      const result = runUpgrade({ ...opts, scope: 'global', apply: true }, {
        afterStage(item, staging) {
          if (item.path !== installed) return;
          staged = true;
          expect(item.sourceSurface).toBe(planned?.sourceSurface);
          expect(managedTreeEntries(staging)).toEqual(expectedFiles);
          expect(planned?.expectedSourceHash).toBe(hashManagedTree(staging));
        },
      });
      expect(staged).toBe(true);
      expect(result.exitCode, result.error).toBe(0);
      expect(result.refreshedPaths, JSON.stringify(result.items)).toContain(installed);
      expect(managedTreeEntries(installed)).toEqual(expectedFiles);
      for (const entry of expectedFiles) {
        if (entry.type === 'symlink') expect(readlinkSync(join(installed, entry.path))).toBe(readlinkSync(join(wholeFolder, entry.path)));
        else expect(readFileSync(join(installed, entry.path))).toEqual(readFileSync(join(wholeFolder, entry.path)));
      }
      expect(readFileSync(join(installed, 'examples/new-resource.md'), 'utf8')).toBe('new non-router resource\n');
      expect(existsSync(join(installed, '.DS_Store'))).toBe(false);
    });
  });

  test(`${name} projected example edit during staging aborts and keeps installed bytes`, () => {
    nonRouterSkillSandbox(name, (opts, source, installed) => {
      const before = tree(installed);
      let staged = false;
      const result = runUpgrade({ ...opts, scope: 'global', apply: true }, {
        afterStage(item) {
          if (item.path !== installed) return;
          staged = true;
          put(join(source, 'examples/new-resource.md'), 'concurrent projected resource edit\n');
        },
      });
      expect(staged).toBe(true);
      expect(result.exitCode, result.error).toBe(0);
      expect(result.refreshedPaths).not.toContain(installed);
      expect(result.items.find(item => item.path === installed)).toEqual(expect.objectContaining({
        action: 'report', reason: 'Source or target changed during staging.',
      }));
      expect(tree(installed)).toEqual(before);
    });
  });
}

test('router keeps canonical includes while non-projected top-level examples change', () => projectionSandbox((opts, router) => {
  put(join(opts.packageRoot, 'examples/router-residue.md'), 'router worktree residue\n');
  const planned = runUpgrade({ ...opts, scope: 'global' }).items.find(item => item.path === router);
  expect(planned?.sourceSurface).toBe('canonical-skill');
  let staged = false;
  const result = runUpgrade({ ...opts, scope: 'global', apply: true }, {
    afterStage(item) {
      if (item.path !== router) return;
      staged = true;
      expect(item.sourceSurface).toBe('canonical-skill');
      put(join(opts.packageRoot, 'examples/router-residue.md'), 'concurrent router residue edit\n');
    },
  });
  expect(staged).toBe(true);
  expect(result.exitCode, result.error).toBe(0);
  expect(result.refreshedPaths).toContain(router);
  for (const path of ['examples/router-residue.md', 'plans/untracked.md', '.ai/harness/state/effective.json', 'dist/unshipped-build.js']) {
    expect(existsSync(join(router, path))).toBe(false);
  }
}));

describe('upgrade --registered', () => {
  const policyPath = (repo: string) => join(repo, '.ai/harness/policy.json');
  function registeredSandbox(run: (f: RegisteredReposFixture) => void): void {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'upgrade-registered-')));
    try { run(registeredReposFixture(root)); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
  function editPolicy(f: RegisteredReposFixture, repo: string, edit: (policy: { worktree_strategy: Record<string, unknown> }) => void): void {
    const policy = JSON.parse(readFileSync(policyPath(repo), 'utf8'));
    edit(policy);
    writeFileSync(policyPath(repo), `${JSON.stringify(policy, null, 2)}\n`);
    commitAll(f, repo, 'edit policy');
  }
  /** Adopted and committed, then one managed file is deleted and the deletion committed. */
  function staleRepo(f: RegisteredReposFixture, name: string): string {
    const repo = adoptedRepo(f, name);
    rmSync(join(repo, '.ai/context/capabilities.json'));
    commitAll(f, repo, 'drop managed file');
    return repo;
  }
  const byPath = (repos: readonly RegisteredRepoResult[], path: string) => {
    const repo = repos.find((entry) => entry.path === path);
    if (!repo) throw new Error(`no result for ${path}`);
    return repo;
  };
  const cli = (f: RegisteredReposFixture, ...args: string[]) => spawnSync(process.execPath, [CLI, 'upgrade', ...args], {
    cwd: f.root, env: { ...f.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }, encoding: 'utf8', timeout: 120000,
  });

  test('preview classifies every row from one registry snapshot and writes nothing', () => registeredSandbox((f) => {
    const fresh = adoptedRepo(f, 'fresh');
    const stale = staleRepo(f, 'stale');
    const missing = join(f.root, 'missing');
    const linked = join(f.root, 'linked');
    git(f, fresh, 'worktree', 'add', '-q', '-b', 'feature', linked);
    const plain = join(f.root, 'plain');
    mkdirSync(plain);
    git(f, plain, 'init', '-q', '-b', 'main');
    const noBase = adoptedRepo(f, 'no-base');
    editPolicy(f, noBase, (policy) => { delete policy.worktree_strategy.base_branch; });
    const topic = adoptedRepo(f, 'topic');
    git(f, topic, 'checkout', '-q', '-b', 'topic');
    const dirty = adoptedRepo(f, 'dirty');
    writeFileSync(join(dirty, 'untracked.txt'), 'operator work\n');
    const broken = join(f.root, 'broken');
    mkdirSync(join(broken, '.ai/harness'), { recursive: true });
    writeFileSync(join(broken, '.ai/harness/policy.json'), '{}\n');
    writeFileSync(join(broken, '.git'), `gitdir: ${join(f.root, 'no-such-git-dir')}\n`);
    // An unregistered adopted repo is never a target: nothing scans directories.
    const unregistered = staleRepo(f, 'unregistered');
    const targets = [fresh, stale, missing, linked, plain, noBase, topic, dirty, broken];
    writeRegistry(f, targets);
    const registryBefore = readFileSync(f.registry, 'utf8');
    const before = Object.fromEntries([...targets.filter(existsSync), unregistered].map((path) => [path, worktreeSnapshot(path)]));

    const result = runRegisteredUpgrade({ env: f.env, callerCwd: f.root });
    expect(result.error).toBeUndefined();
    expect(result.apply).toBe(false);
    expect(result.revision).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.repos.map((repo) => repo.path).sort()).toEqual([...targets].sort());
    expect(byPath(result.repos, fresh)).toMatchObject({ status: 'ready', pending: false, init: { planned: 0, operations: [] }, sweep: { ran: false } });
    const staleResult = byPath(result.repos, stale);
    expect(staleResult).toMatchObject({ status: 'ready', pending: true });
    expect((staleResult.init as { planned: number }).planned).toBeGreaterThan(0);
    expect((staleResult.init as { operations: readonly unknown[] }).operations).toContainEqual(expect.objectContaining({ path: '.ai/context/capabilities.json' }));
    expect(staleResult.upgrade).toMatchObject({ apply: false, operatorKept: [] });
    const reasons = Object.fromEntries(result.repos.filter((repo) => repo.status === 'skipped').map((repo) => [repo.path, repo.reason]));
    expect(reasons).toEqual({
      [missing]: 'path_missing',
      [linked]: 'not_primary_checkout',
      [plain]: 'not_adopted',
      [noBase]: 'default_branch_unknown',
      [topic]: 'not_default_branch',
      [dirty]: 'dirty_worktree',
      [broken]: 'git_probe_failed',
    });
    for (const repo of result.repos.filter((entry) => entry.status === 'skipped')) {
      expect(repo.detail?.length).toBeGreaterThan(0);
      expect(repo.init ?? repo.upgrade ?? repo.sweep).toBeUndefined();
    }
    expect(result.exitCode).toBe(1);
    const text = formatRegisteredUpgradeResult(result);
    expect(text).toContain(`Plan revision: ${result.revision}`);
    expect(text).toContain(`${dirty}: skipped (dirty_worktree)`);
    expect(text).toContain('  sweep: no managed worktrees');
    expect(text).toContain(`--apply --expected-revision ${result.revision}`);

    const json = cli(f, '--registered', '--json');
    expect(json.status, json.stderr).toBe(1);
    const payload = JSON.parse(json.stdout);
    expect(Object.keys(payload).sort()).toEqual(['apply', 'exitCode', 'repos', 'revision']);
    expect(payload.revision).toBe(result.revision);
    expect(payload.repos.map((repo: RegisteredRepoResult) => [repo.path, repo.status, repo.reason ?? null]).sort())
      .toEqual(result.repos.map((repo) => [repo.path, repo.status, repo.reason ?? null]).sort());

    expect(readFileSync(f.registry, 'utf8')).toBe(registryBefore);
    for (const [path, snapshot] of Object.entries(before)) expect(worktreeSnapshot(path)).toEqual(snapshot);
    expect(git(f, dirty, 'status', '--porcelain')).toBe('?? untracked.txt');
  }), 120_000);

  test('apply refuses a missing or changed registry revision before any repo write', () => registeredSandbox((f) => {
    const stale = staleRepo(f, 'stale');
    writeRegistry(f, [stale]);
    const before = worktreeSnapshot(stale);
    const preview = runRegisteredUpgrade({ env: f.env, callerCwd: f.root });
    expect(byPath(preview.repos, stale).pending).toBe(true);

    const unfenced = runRegisteredUpgrade({ apply: true, env: f.env, callerCwd: f.root });
    expect(unfenced).toMatchObject({ exitCode: 2, repos: [], error: '--apply requires --expected-revision from the preview' });

    writeRegistry(f, [stale], 2);
    const changed = runRegisteredUpgrade({ apply: true, expectedRevision: preview.revision!, env: f.env, callerCwd: f.root });
    expect(changed).toMatchObject({ exitCode: 2, repos: [], error: 'registry or worktree sweep plan changed; preview again before applying' });
    expect(changed.revision).not.toBe(preview.revision);
    expect(worktreeSnapshot(stale)).toEqual(before);

    const mismatch = cli(f, '--registered', '--apply', '--expected-revision', preview.revision!, '--json');
    expect(mismatch.status).toBe(2);
    expect(JSON.parse(mismatch.stdout)).toMatchObject({ apply: true, repos: [], error: 'registry or worktree sweep plan changed; preview again before applying' });
    expect(cli(f, '--expected-revision', preview.revision!).status).toBe(2);
    expect(cli(f, '--registered', '--scope', 'global').status).toBe(2);
    expect(worktreeSnapshot(stale)).toEqual(before);
  }), 120_000);

  test.each(Object.keys(PRE_FLOOR_HOSTS))('%s: preview, apply and --pr change no repo and name both upgrade commands (#4505)', (name) => registeredSandbox((f) => {
    const repo = staleRepo(f, 'stale');
    writeRegistry(f, [repo]);
    const revision = runRegisteredUpgrade({ env: f.env, callerCwd: f.root }).revision!;
    PRE_FLOOR_HOSTS[name]!(f.env);
    const before = worktreeSnapshot(repo);
    for (const options of [{}, { apply: true, expectedRevision: revision }, { apply: true, pr: true, expectedRevision: revision }]) {
      const result = runRegisteredUpgrade({ ...options, env: f.env, callerCwd: f.root });
      expect(result).toMatchObject({ revision: null, exitCode: 2, repos: [] });
      for (const command of FLOOR_COMMANDS) expect(result.error).toContain(command);
      expect(worktreeSnapshot(repo)).toEqual(before);
    }
  }));

  test('registered apply checks the hosts before init and migrates only after repair', () => registeredSandbox(f => {
    const repo = staleRepo(f, 'root-rules');
    put(join(repo, 'CLAUDE.md'), releasedRoot);
    commitAll(f, repo, 'old rules');
    writeRegistry(f, [repo]);
    const before = worktreeSnapshot(repo);
    const preview = runRegisteredUpgrade({ env: f.env, callerCwd: f.root });
    expect(byPath(preview.repos, repo)).toMatchObject({ pending: true, upgrade: { removedPaths: [] } });
    const apply = () => runRegisteredUpgrade({ apply: true, expectedRevision: preview.revision!, env: f.env, callerCwd: f.root });
    const blocked = apply();
    expect(blocked.exitCode).toBe(1);
    expect(byPath(blocked.repos, repo).error).toContain('global_rules_missing');
    expect(worktreeSnapshot(repo)).toEqual(before);
    seedHosts(f.env.HOME!);
    const override = join(f.env.HOME!, '.codex/AGENTS.override.md');
    put(override, 'Personal rules\n');
    const hostBefore = tree(f.env.HOME!);
    const shadowed = apply();
    expect(shadowed.exitCode).toBe(1);
    expect(byPath(shadowed.repos, repo).error).toContain('global_rules_missing: codex');
    expect(worktreeSnapshot(repo)).toEqual(before);
    expect(tree(f.env.HOME!)).toEqual(hostBefore);
    put(override, '  \n\t');
    const applied = apply();
    expect(applied.exitCode, JSON.stringify(applied.repos)).toBe(0);
    expect(existsSync(join(repo, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(repo, '.ai/context/capabilities.json'))).toBe(true);
  }), 60_000);

  test('apply re-checks each repo, isolates a failing repo and never commits', () => registeredSandbox((f) => {
    const stale = staleRepo(f, 'stale');
    const template = adoptedRepo(f, 'template');
    editPolicy(f, template, (policy) => { policy.worktree_strategy.worktree_dir_template = '../{{repo}}-wt-{{slug}}'; });
    const failing = adoptedRepo(f, 'failing');
    // A symlinked ownership target makes the init plan fail closed before it writes.
    mkdirSync(join(failing, '.ai/context'), { recursive: true });
    writeFileSync(join(f.root, 'outside-capabilities.json'), '{}\n');
    rmSync(join(failing, '.ai/context/capabilities.json'), { force: true });
    symlinkSync(join(f.root, 'outside-capabilities.json'), join(failing, '.ai/context/capabilities.json'));
    commitAll(f, failing, 'symlinked capability authority');
    const dirtyLater = staleRepo(f, 'dirty-later');
    const branchLater = staleRepo(f, 'branch-later');
    writeRegistry(f, [stale, template, failing, dirtyLater, branchLater]);
    const heads = Object.fromEntries([stale, template].map((repo) => [repo, git(f, repo, 'rev-parse', 'HEAD')]));

    const preview = runRegisteredUpgrade({ env: f.env, callerCwd: f.root });
    expect(byPath(preview.repos, dirtyLater).status).toBe('ready');
    expect(byPath(preview.repos, branchLater).status).toBe('ready');
    const removedKey = 'Removed policy keys that no reader uses: worktree_strategy.worktree_dir_template';
    expect(byPath(preview.repos, template)).toMatchObject({ status: 'ready', pending: true, init: { warnings: [removedKey] } });
    expect(byPath(preview.repos, failing)).toMatchObject({ status: 'failed' });
    expect(byPath(preview.repos, failing).error).toContain('symlink is not allowed in adoption path');

    // Both repos were ready at preview time; apply must see the change.
    writeFileSync(join(dirtyLater, 'late-edit.txt'), 'operator work\n');
    git(f, branchLater, 'checkout', '-q', '-b', 'topic');
    const dirtyBefore = worktreeSnapshot(dirtyLater);
    const branchBefore = worktreeSnapshot(branchLater);

    const result = runRegisteredUpgrade({ apply: true, expectedRevision: preview.revision!, env: f.env, callerCwd: f.root });
    expect(result.error).toBeUndefined();
    expect(result.exitCode).toBe(1);
    expect(byPath(result.repos, dirtyLater)).toMatchObject({ status: 'skipped', reason: 'dirty_worktree' });
    expect(byPath(result.repos, branchLater)).toMatchObject({ status: 'skipped', reason: 'not_default_branch' });
    expect(worktreeSnapshot(dirtyLater)).toEqual(dirtyBefore);
    expect(worktreeSnapshot(branchLater)).toEqual(branchBefore);
    const failed = byPath(result.repos, failing);
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('symlink is not allowed in adoption path');
    expect(failed.upgrade).toBeUndefined();

    const staleResult = byPath(result.repos, stale);
    expect(staleResult).toMatchObject({ status: 'applied', init: { ok: true, failed: 0 }, upgrade: { apply: true }, sweep: { ran: true } });
    expect((staleResult.init as { applied: number }).applied).toBeGreaterThan(0);
    expect(existsSync(join(stale, '.ai/context/capabilities.json'))).toBe(true);
    const templateResult = byPath(result.repos, template);
    expect(templateResult).toMatchObject({ status: 'applied', init: { ok: true }, sweep: { ran: true } });
    expect(JSON.parse(readFileSync(policyPath(template), 'utf8')).worktree_strategy ?? {}).not.toHaveProperty('worktree_dir_template');
    for (const run of [preview, result]) expect(formatRegisteredUpgradeResult(run)).toContain(`    warning: ${removedKey}`);
    expect(formatRegisteredUpgradeResult(result)).toContain('Nothing was committed.');
    for (const [repo, head] of Object.entries(heads)) expect(git(f, repo, 'rev-parse', 'HEAD')).toBe(head);

    // The operator commits; a new preview then plans nothing for the refreshed repos.
    commitAll(f, stale, 'refresh');
    commitAll(f, template, 'refresh');
    const again = runRegisteredUpgrade({ env: f.env, callerCwd: f.root });
    expect(again.error).toBeUndefined();
    for (const repo of [stale, template]) {
      expect(byPath(again.repos, repo)).toMatchObject({ status: 'ready', init: { planned: 0, operations: [] } });
    }
  }), 120_000);

  test('an untracked file counts as dirty even when git config hides untracked files', () => registeredSandbox((f) => {
    const repo = staleRepo(f, 'hidden-untracked');
    git(f, repo, 'config', 'status.showUntrackedFiles', 'no');
    writeRegistry(f, [repo]);
    const preview = runRegisteredUpgrade({ env: f.env, callerCwd: f.root });
    expect(byPath(preview.repos, repo).status).toBe('ready');

    // The init refresh would write this path; the file is the operator's.
    const target = join(repo, '.ai/context/capabilities.json');
    writeFileSync(target, 'operator notes\n');
    expect(git(f, repo, 'status', '--porcelain')).toBe('');
    const dirty = runRegisteredUpgrade({ env: f.env, callerCwd: f.root });
    expect(byPath(dirty.repos, repo)).toMatchObject({ status: 'skipped', reason: 'dirty_worktree' });

    const result = runRegisteredUpgrade({ apply: true, expectedRevision: preview.revision!, env: f.env, callerCwd: f.root });
    expect(byPath(result.repos, repo)).toMatchObject({ status: 'skipped', reason: 'dirty_worktree' });
    expect(readFileSync(target, 'utf8')).toBe('operator notes\n');
  }), 120_000);

  /**
   * `--pr` inputs: an operator identity, a caller GH_REPO and GH_HOST that must not reach gh, and a recording gh stub.
   * origin is `git@github.com:fixture/<repo>.git`; a fake ssh command serves it from the local bare repository `<repo>.git`.
   */
  function prFixture(f: RegisteredReposFixture) {
    const ssh = join(f.root, 'ssh');
    writeFileSync(ssh, ['#!/bin/sh', 'for cmd; do :; done', 'eval "set -- $cmd"', 'exec git "${1#git-}" "$FIXTURE_REMOTES/${2#fixture/}"', ''].join('\n'));
    chmodSync(ssh, 0o755);
    Object.assign(f.env, { GIT_SSH_COMMAND: ssh, FIXTURE_REMOTES: f.root });
    const env = { ...f.env, GIT_AUTHOR_NAME: 'operator', GIT_AUTHOR_EMAIL: 'operator@example.invalid',
      GIT_COMMITTER_NAME: 'operator', GIT_COMMITTER_EMAIL: 'operator@example.invalid',
      REPO_HARNESS_GH_BIN: join(f.root, 'gh'), GH_LOG: join(f.root, 'gh.log'), GH_PR: join(f.root, 'gh.pr'),
      GH_REPO: 'fixture/elsewhere', GH_HOST: 'github.invalid' };
    // Logs each call with its last argument, the --repo value, and each edit in full. `pr list` prints the PRs
    // stored for that repository; `pr create` stores one. A caller GH_REPO or GH_HOST, or any other command, fails.
    writeFileSync(env.REPO_HARNESS_GH_BIN, ['#!/bin/sh',
      'for repo; do :; done',
      'echo "$1 $2 $repo" >> "$GH_LOG"',
      '[ "$2" != edit ] || echo "$*" >> "$GH_LOG.edit"',
      '[ -z "$GH_REPO$GH_HOST" ] || exit 3',
      'state="$GH_PR-${repo##*/}"',
      'case "$1 $2" in',
      '  "pr list") if [ -f "$state" ]; then cat "$state"; else echo "[]"; fi ;;',
      '  "pr create") printf \'[{"url":"https://%s/pull/1","headRepositoryOwner":{"login":"fixture"},"headRepository":{"name":"%s"}}]\' "$repo" "${repo##*/}" > "$state"; echo "https://$repo/pull/1" ;;',
      '  "pr edit") ;;',
      '  *) exit 1 ;;',
      'esac', ''].join('\n'));
    chmodSync(env.REPO_HARNESS_GH_BIN, 0o755);
    const withOrigin = (repo: string): string => {
      const bare = `${repo}.git`;
      git(f, f.root, 'init', '-q', '--bare', '-b', 'main', bare);
      git(f, repo, 'remote', 'add', 'origin', `git@github.com:fixture/${basename(repo)}.git`);
      git(f, repo, 'push', '-q', 'origin', 'main');
      return bare;
    };
    const openPrs = (repo: string, prs: readonly { readonly owner: string; readonly number: number }[]) => writeFileSync(`${env.GH_PR}-${basename(repo)}`,
      JSON.stringify(prs.map(({ owner, number }) => ({ url: `https://github.com/${owner}/${basename(repo)}/pull/${number}`,
        headRepositoryOwner: { login: owner }, headRepository: { name: basename(repo) } }))));
    return { env, withOrigin, openPrs };
  }

  test('--pr refreshes in a temporary worktree, pushes one commit, opens one PR and leaves the checkout alone', () => registeredSandbox((f) => {
    const { env, withOrigin } = prFixture(f);
    const dirty = staleRepo(f, 'dirty');
    const dirtyRemote = withOrigin(dirty);
    git(f, dirty, 'checkout', '-q', '-b', 'topic');
    writeFileSync(join(dirty, 'untracked.txt'), 'operator work\n');
    writeFileSync(join(dirty, 'AGENTS.md'), 'operator edit\n');
    const fresh = adoptedRepo(f, 'fresh');
    const freshRemote = withOrigin(fresh);
    const noOrigin = staleRepo(f, 'no-origin');
    const foreign = staleRepo(f, 'foreign');
    const foreignRemote = withOrigin(foreign);
    git(f, foreign, 'checkout', '-q', '-b', 'repo-harness/refresh');
    commitAll(f, foreign, 'chore(harness): refresh repo-harness files for 0.0.0');
    git(f, foreign, 'push', '-q', 'origin', 'repo-harness/refresh');
    git(f, foreign, 'checkout', '-q', 'main');
    git(f, foreign, 'branch', '-q', '-D', 'repo-harness/refresh');
    const foreignTip = git(f, foreignRemote, 'rev-parse', 'repo-harness/refresh');
    writeRegistry(f, [dirty, fresh, noOrigin, foreign]);
    const status = (repo: string) => spawnSync('git', ['status', '--porcelain'], { cwd: repo, env, encoding: 'utf8' }).stdout;
    const before = { status: status(dirty), files: worktreeSnapshot(dirty), head: git(f, dirty, 'rev-parse', 'HEAD'), branches: git(f, dirty, 'branch', '--list') };

    const preview = runRegisteredUpgrade({ env, callerCwd: f.root });
    expect(byPath(preview.repos, dirty)).toMatchObject({ status: 'skipped', reason: 'not_default_branch', prRefresh: { ready: true } });
    expect(byPath(preview.repos, noOrigin)).toMatchObject({ status: 'ready', prRefresh: { ready: false, reason: 'no_origin_remote' } });
    expect(formatRegisteredUpgradeResult(preview)).toContain(`--apply --pr --expected-revision ${preview.revision}`);
    expect(cli(f, '--registered', '--pr').status).toBe(2);

    const result = runRegisteredUpgrade({ apply: true, pr: true, expectedRevision: preview.revision!, env, callerCwd: f.root });
    expect(result.error).toBeUndefined();
    const refreshed = byPath(result.repos, dirty);
    expect(refreshed.status, refreshed.error).toBe('applied');
    expect(refreshed.refresh).toMatchObject({ outcome: 'pushed', branch: 'repo-harness/refresh', pr: 'https://github.com/fixture/dirty/pull/1', prAction: 'created' });
    expect(git(f, dirtyRemote, 'log', '--format=%s', 'main..repo-harness/refresh')).toMatch(/^chore\(harness\): refresh repo-harness files for \S+$/);
    const committed = git(f, dirtyRemote, 'diff', '--name-only', 'main', 'repo-harness/refresh').split('\n');
    expect(committed).toContain('.ai/context/capabilities.json');
    expect(committed.filter((path) => path.startsWith('.ai/harness/backups/'))).toEqual([]);
    expect(existsSync(join(f.env.HOME!, '.repo-harness/config/repos'))).toBe(false);
    expect({ status: status(dirty), files: worktreeSnapshot(dirty), head: git(f, dirty, 'rev-parse', 'HEAD'), branches: git(f, dirty, 'branch', '--list') }).toEqual(before);
    const worktree = join(f.env.REPO_HARNESS_WORKTREE_ROOT!, 'harness-refresh.dirty');
    expect(existsSync(worktree)).toBe(false);
    expect(byPath(result.repos, fresh)).toMatchObject({ status: 'applied', refresh: { outcome: 'up_to_date' } });
    expect(git(f, freshRemote, 'branch', '--list', 'repo-harness/refresh')).toBe('');
    expect(byPath(result.repos, noOrigin)).toMatchObject({ status: 'skipped', reason: 'no_origin_remote' });
    expect(byPath(result.repos, foreign)).toMatchObject({ status: 'skipped', reason: 'refresh_branch_foreign' });
    expect(git(f, foreignRemote, 'rev-parse', 'repo-harness/refresh')).toBe(foreignTip);
    expect(formatRegisteredUpgradeResult(result)).not.toContain('Nothing was committed.');

    // The same package version again: the remote branch already holds the refresh, so nothing is pushed.
    const tip = git(f, dirtyRemote, 'rev-parse', 'repo-harness/refresh');
    const again = runRegisteredUpgrade({ env, callerCwd: f.root });
    const second = runRegisteredUpgrade({ apply: true, pr: true, expectedRevision: again.revision!, env, callerCwd: f.root });
    expect(byPath(second.repos, dirty).refresh).toMatchObject({ outcome: 'unchanged', commit: tip, prAction: 'open' });
    expect(git(f, dirtyRemote, 'rev-parse', 'repo-harness/refresh')).toBe(tip);

    // main gains the same refresh without the PR: the run reports the open PR and leaves it alone.
    git(f, dirtyRemote, 'update-ref', 'refs/heads/main', tip);
    const third = runRegisteredUpgrade({ apply: true, pr: true, expectedRevision: runRegisteredUpgrade({ env, callerCwd: f.root }).revision!, env, callerCwd: f.root });
    expect(byPath(third.repos, dirty).refresh).toEqual({ outcome: 'up_to_date', stalePr: 'https://github.com/fixture/dirty/pull/1' });
    expect(readFileSync(env.GH_LOG, 'utf8').trim().split('\n')).toEqual(['pr list', 'pr create', 'pr list', 'pr list']
      .map((call) => `${call} github.com/fixture/dirty`));

    // An occupied worktree path fails the repo and leaves no local refresh branch behind.
    git(f, dirtyRemote, 'update-ref', '-d', 'refs/heads/repo-harness/refresh');
    git(f, dirtyRemote, 'update-ref', 'refs/heads/main', git(f, dirtyRemote, 'rev-parse', 'main~1'));
    mkdirSync(join(worktree, 'leftover'), { recursive: true });
    const blocked = runRegisteredUpgrade({ apply: true, pr: true, expectedRevision: runRegisteredUpgrade({ env, callerCwd: f.root }).revision!, env, callerCwd: f.root });
    expect(byPath(blocked.repos, dirty)).toMatchObject({ status: 'failed', error: expect.stringContaining(`git worktree add ${worktree} exited with status`) });
    expect(existsSync(join(worktree, 'leftover'))).toBe(true);
    expect(git(f, dirty, 'branch', '--list', 'repo-harness/refresh')).toBe('');
    expect(git(f, dirtyRemote, 'branch', '--list', 'repo-harness/refresh')).toBe('');
  }), 240_000);

  test('--pr checks the base worktree and raises only older policy minima when it removes rules', () => registeredSandbox(f => {
    const { env, withOrigin } = prFixture(f);
    const repos = ['0.44.0', '9.0.0'].map(minimum => {
      const repo = adoptedRepo(f, `minimum-${minimum}`);
      put(join(repo, 'GEMINI.md'), releasedRoot);
      editPolicy(f, repo, policy => Object.assign(policy, { minimum_harness_version: minimum }));
      const remote = withOrigin(repo);
      put(join(repo, 'GEMINI.md'), 'local edit\n');
      return { repo, remote, minimum };
    });
    writeRegistry(f, repos.map(entry => entry.repo));
    const refresh = () => runRegisteredUpgrade({ env, callerCwd: f.root, pr: true, apply: true,
      expectedRevision: runRegisteredUpgrade({ env, callerCwd: f.root }).revision! });
    const blocked = refresh();
    expect(blocked.exitCode).toBe(1);
    for (const { repo, remote } of repos) {
      expect(byPath(blocked.repos, repo).error).toContain('global_rules_missing');
      expect(git(f, remote, 'branch', '--list', 'repo-harness/refresh')).toBe('');
    }
    seedHosts(f.env.HOME!);
    const override = join(f.env.HOME!, '.codex/AGENTS.override.md');
    put(override, 'Personal rules\n');
    const before = repos.map(({ repo }) => worktreeSnapshot(repo));
    const codexBefore = tree(join(f.env.HOME!, '.codex'));
    const shadowed = refresh();
    expect(shadowed.exitCode).toBe(1);
    for (const { repo, remote } of repos) {
      expect(byPath(shadowed.repos, repo).error).toContain('global_rules_missing: codex');
      expect(git(f, remote, 'branch', '--list', 'repo-harness/refresh')).toBe('');
    }
    expect(repos.map(({ repo }) => worktreeSnapshot(repo))).toEqual(before);
    expect(tree(join(f.env.HOME!, '.codex'))).toEqual(codexBefore);
    put(override, '');
    const result = refresh();
    expect(result.exitCode, JSON.stringify(result.repos)).toBe(0);
    for (const { repo, remote, minimum } of repos) {
      expect(byPath(result.repos, repo).refresh?.outcome).toBe('pushed');
      expect(git(f, remote, 'ls-tree', 'repo-harness/refresh', '--', 'GEMINI.md')).toBe('');
      const policy = JSON.parse(git(f, remote, 'show', 'repo-harness/refresh:.ai/harness/policy.json'));
      expect(policy.minimum_harness_version).toBe(minimum === '9.0.0' ? minimum : '0.45.0');
      expect(readFileSync(join(repo, 'GEMINI.md'), 'utf8')).toBe('local edit\n');
    }
  }), 120_000);

  test('--pr commits the refresh without the transaction backups when the backup root is gitignored', () => registeredSandbox((f) => {
    const { env, withOrigin } = prFixture(f);
    const repo = staleRepo(f, 'ignored-backups');
    writeFileSync(join(repo, '.gitignore'), `${readFileSync(join(repo, '.gitignore'), 'utf8')}.ai/harness/backups/\n`);
    commitAll(f, repo, 'ignore backups');
    const remote = withOrigin(repo);
    writeRegistry(f, [repo]);

    const preview = runRegisteredUpgrade({ env, callerCwd: f.root });
    const result = runRegisteredUpgrade({ apply: true, pr: true, expectedRevision: preview.revision!, env, callerCwd: f.root });
    const refreshed = byPath(result.repos, repo);
    expect(refreshed.status, refreshed.error).toBe('applied');
    expect(refreshed.refresh).toMatchObject({ outcome: 'pushed', prAction: 'created' });
    const committed = git(f, remote, 'diff', '--name-only', 'main', 'repo-harness/refresh').split('\n');
    expect(committed).toContain('.ai/context/capabilities.json');
    expect(committed.filter((path) => path.startsWith('.ai/harness/backups/'))).toEqual([]);
  }), 120_000);

  test('after a merged --pr refresh, the checkout with retired local files stays clean and plans no init operation', () => registeredSandbox((f) => {
    const { env, withOrigin } = prFixture(f);
    const repo = adoptedRepo(f, 'retired-files');
    const end = '\n# END: repo-harness generated-runtime';
    const rules = ['# Retired runtime state that still exists; rh upgrade lists these files', '.claude/.codegraph-state/'];
    writeFileSync(join(repo, '.gitignore'), RELEASED_PROJECT['.gitignore']!.replace(end, `\n\n${rules.join('\n')}${end}`));
    commitAll(f, repo, 'older ignore block');
    const remote = withOrigin(repo);
    put(join(repo, '.claude/.codegraph-state/x.used'), 'state\n');
    writeRegistry(f, [repo]);

    const preview = runRegisteredUpgrade({ env, callerCwd: f.root });
    const result = runRegisteredUpgrade({ apply: true, pr: true, expectedRevision: preview.revision!, env, callerCwd: f.root });
    expect(byPath(result.repos, repo).refresh, byPath(result.repos, repo).error).toMatchObject({ outcome: 'pushed' });
    git(f, remote, 'update-ref', 'refs/heads/main', 'refs/heads/repo-harness/refresh');
    git(f, repo, 'pull', '-q', '--ff-only', 'origin', 'main');
    expect(git(f, repo, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    expect(byPath(runRegisteredUpgrade({ env, callerCwd: f.root }).repos, repo)).toMatchObject({ status: 'ready', init: { planned: 0, operations: [] } });
  }), 120_000);

  test('--pr publishes only to the one repository that git fetches from and pushes to, and deletes only its own branch', () => registeredSandbox((f) => {
    const { env, withOrigin, openPrs } = prFixture(f);
    const hooks = join(f.root, 'concurrent-hooks');
    mkdirSync(hooks);
    // Fails `worktree add` after another writer has moved the new branch to a commit of its own.
    writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\ngit -c user.name=other -c user.email=other@example.invalid commit -q --allow-empty -m concurrent\nexit 1\n');
    chmodSync(join(hooks, 'post-checkout'), 0o755);
    const cases: readonly { readonly name: string; readonly setup: (repo: string) => void; readonly expected: Partial<RegisteredRepoResult> }[] = [
      { name: 'fetch-rewrite', setup: (repo) => {
        git(f, repo, 'config', 'url.git@github.com:fixture/mirror.git.insteadOf', 'git@github.com:fixture/fetch-rewrite.git');
        git(f, repo, 'config', 'url.git@github.com:fixture/fetch-rewrite.git.pushInsteadOf', 'git@github.com:fixture/fetch-rewrite.git');
      }, expected: { status: 'skipped', reason: 'remote_target_mismatch' } },
      { name: 'pushurl', setup: (repo) => git(f, repo, 'config', 'remote.origin.pushurl', 'git@github.com:someone/pushurl.git'),
        expected: { status: 'skipped', reason: 'remote_target_mismatch' } },
      { name: 'two-push-urls', setup: (repo) => {
        git(f, repo, 'remote', 'set-url', '--add', '--push', 'origin', 'git@github.com:fixture/two-push-urls.git');
        git(f, repo, 'remote', 'set-url', '--add', '--push', 'origin', 'git@github.com:someone/two-push-urls.git');
      }, expected: { status: 'skipped', reason: 'remote_target_mismatch' } },
      // Resolved URLs with a token: the detail names only owner/name.
      { name: 'credentials', setup: (repo) => {
        git(f, repo, 'remote', 'set-url', '--add', '--push', 'origin', 'https://x-access-token:ghs_SECRET@github.com/someone/credentials.git');
        git(f, repo, 'remote', 'set-url', '--add', '--push', 'origin', 'https://x-access-token:ghs_SECRET@gitlab.example/x.git');
      }, expected: { status: 'skipped', reason: 'remote_target_mismatch',
        detail: 'origin fetches from fixture/credentials and pushes to someone/credentials, a non-github.com URL; every URL must name the same github.com repository' } },
      { name: 'fork-pr', setup: (repo) => openPrs(repo, [{ owner: 'someone', number: 7 }, { owner: 'fixture', number: 1 }]),
        expected: { status: 'applied', refresh: expect.objectContaining({ outcome: 'pushed', pr: 'https://github.com/fixture/fork-pr/pull/1', prAction: 'updated' }) } },
      { name: 'two-prs', setup: (repo) => openPrs(repo, [{ owner: 'fixture', number: 1 }, { owner: 'Fixture', number: 2 }]),
        expected: { status: 'skipped', reason: 'refresh_pr_ambiguous' } },
      { name: 'concurrent-branch', setup: (repo) => git(f, repo, 'config', 'core.hooksPath', hooks),
        expected: { status: 'failed', error: expect.stringContaining('the branch is left') } },
      // Another run created the branch at the same base commit: this run must neither take it over nor delete it.
      { name: 'concurrent-create', setup: (repo) => git(f, repo, 'branch', 'repo-harness/refresh', 'main'),
        expected: { status: 'skipped', reason: 'refresh_branch_exists' } },
      // The refresh worktree has no installed dependencies, so a repo hook that calls local tooling fails there: the
      // refresh commit must not run it (#3543).
      { name: 'failing-hooks', setup: (repo) => {
        const dir = `${repo}.hooks`;
        mkdirSync(dir);
        for (const hook of ['commit-msg', 'pre-commit']) {
          writeFileSync(join(dir, hook), '#!/bin/sh\nexit 1\n');
          chmodSync(join(dir, hook), 0o755);
        }
        git(f, repo, 'config', 'core.hooksPath', dir);
      }, expected: { status: 'applied', refresh: expect.objectContaining({ outcome: 'pushed', prAction: 'created' }) } },
    ];
    const repos = cases.map(({ name, setup }) => {
      const repo = staleRepo(f, name);
      const remote = withOrigin(repo);
      setup(repo);
      return { repo, remote };
    });
    writeRegistry(f, repos.map(({ repo }) => repo));

    const preview = runRegisteredUpgrade({ env, callerCwd: f.root });
    expect(byPath(preview.repos, repos[2]!.repo).prRefresh).toMatchObject({ ready: false, reason: 'remote_target_mismatch' });
    const result = runRegisteredUpgrade({ apply: true, pr: true, expectedRevision: preview.revision!, env, callerCwd: f.root });
    cases.forEach(({ name, expected }, index) => expect([name, byPath(result.repos, repos[index]!.repo)]).toEqual([name, expect.objectContaining(expected)]));
    const row = (name: string) => repos[cases.findIndex((entry) => entry.name === name)]!;
    for (const name of ['fetch-rewrite', 'pushurl', 'two-push-urls', 'credentials', 'concurrent-create']) {
      expect([name, git(f, row(name).remote, 'branch', '--list', 'repo-harness/refresh')]).toEqual([name, '']);
    }
    expect(readFileSync(env.GH_LOG, 'utf8')).not.toMatch(/fetch-rewrite|mirror|pushurl|push-urls|credentials|concurrent-create/);
    // The update sets only the title of the origin PR; the fork PR and the operator's body stay.
    expect(readFileSync(`${env.GH_LOG}.edit`, 'utf8').trim().split('\n'))
      .toEqual([expect.stringMatching(/^pr edit https:\/\/github\.com\/fixture\/fork-pr\/pull\/1 --title chore\(harness\): refresh repo-harness files for \S+ --repo github\.com\/fixture\/fork-pr$/)]);
    expect(git(f, row('concurrent-branch').repo, 'log', '-1', '--format=%s', 'repo-harness/refresh')).toBe('concurrent');
    expect(git(f, row('failing-hooks').remote, 'log', '-1', '--format=%s', 'repo-harness/refresh')).toMatch(/^chore\(harness\): refresh repo-harness files for \S+$/);
    expect(git(f, row('concurrent-branch').repo, 'worktree', 'list', '--porcelain')).not.toContain('harness-refresh.');
    expect(JSON.stringify(result) + formatRegisteredUpgradeResult(result)).not.toContain('ghs_SECRET');
    expect(git(f, row('concurrent-create').repo, 'rev-parse', 'repo-harness/refresh')).toBe(git(f, row('concurrent-create').repo, 'rev-parse', 'main'));
  }), 240_000);

  test('preview counts a removable legacy sibling worktree as pending and shows it', () => registeredSandbox((f) => {
    const repo = adoptedRepo(f, 'legacy');
    const sibling = join(f.root, 'legacy-old');
    git(f, repo, 'worktree', 'add', '-q', '-b', 'feat/old', sibling);
    writeFileSync(join(sibling, 'old.txt'), 'old work\n');
    commitAll(f, sibling, 'old work');
    git(f, repo, 'merge', '-q', '--no-ff', '-m', 'merge feat/old', 'feat/old');
    git(f, repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const head = git(f, repo, 'rev-parse', 'refs/heads/feat/old');
    writeRegistry(f, [repo]);

    const result = runRegisteredUpgrade({ env: f.env, callerCwd: f.root });
    const row = byPath(result.repos, repo);
    expect(row).toMatchObject({ status: 'ready', pending: true, init: { planned: 0 }, upgrade: { items: [] } });
    expect(row.upgrade?.legacyWorktrees?.candidates).toEqual([expect.objectContaining({ path: sibling, branch: 'feat/old', head, verdict: 'remove' })]);
    expect(result.exitCode).toBe(1);
    const text = formatRegisteredUpgradeResult(result);
    expect(text).toContain(`${repo}: ready; pending`);
    expect(text).toContain('    project legacy-worktree:');
    expect(text).toContain(`      ${sibling}: branch=feat/old; head=${head}; remove; merged into `);
    expect(existsSync(sibling)).toBe(true);
  }), 120_000);

  test('apply passes the caller cwd to the sweep, which keeps a managed worktree that holds it', () => registeredSandbox((f) => {
    const repo = adoptedRepo(f, 'swept');
    writeRegistry(f, [repo]);
    const managed = join(f.env.REPO_HARNESS_WORKTREE_ROOT!, 'swept-wt-held');
    git(f, repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(f, repo, 'worktree', 'add', '-q', '-b', 'held', managed);
    const preview = runRegisteredUpgrade({ env: f.env, callerCwd: managed });
    const result = runRegisteredUpgrade({ apply: true, expectedRevision: preview.revision!, env: f.env, callerCwd: managed });
    const swept = byPath(result.repos, repo);
    expect(swept.status, swept.error).toBe('applied');
    expect(swept.sweep).toMatchObject({ ran: true });
    expect((swept.sweep as { report: string | null }).report).toContain(`${managed}: kept; session cwd`);
    expect(existsSync(managed)).toBe(true);
  }), 120_000);

  /** A branch with a commit of its own, merged into main and pushed; its scratch checkout is gone. */
  function mergedBranch(f: RegisteredReposFixture, repo: string, branch: string): void {
    const scratch = join(f.root, `scratch-${branch}`);
    git(f, repo, 'worktree', 'add', '-q', '-b', branch, scratch);
    commitAll(f, scratch, branch);
    git(f, repo, 'worktree', 'remove', scratch);
    git(f, repo, 'merge', '-q', '--no-ff', '-m', `merge ${branch}`, branch);
    git(f, repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  }
  const managedCheckout = (f: RegisteredReposFixture, repo: string, branch: string, slug = branch) => {
    const path = join(f.env.REPO_HARNESS_WORKTREE_ROOT!, `${basename(repo)}-wt-${slug}`);
    git(f, repo, 'worktree', 'add', '-q', path, branch);
    return path;
  };

  test('preview lists the sweep steps and apply refuses a plan that changed after the preview', () => registeredSandbox((f) => {
    const repo = adoptedRepo(f, 'swept');
    writeRegistry(f, [repo]);
    for (const branch of ['done', 'late']) mergedBranch(f, repo, branch);
    const done = managedCheckout(f, repo, 'done');
    const preview = runRegisteredUpgrade({ env: f.env, callerCwd: f.root });
    const row = byPath(preview.repos, repo);
    expect(row).toMatchObject({ status: 'ready', pending: true, sweep: { ran: false } });
    expect((row.sweep as { plan: WorktreeSweepPlan }).plan.items.map((item) => [item.action, item.path, item.branch])).toEqual([['remove', done, 'done']]);
    expect(formatRegisteredUpgradeResult(preview)).toContain(`    remove ${done} (done)`);
    expect(existsSync(done)).toBe(true);

    const late = managedCheckout(f, repo, 'late');
    const refused = runRegisteredUpgrade({ apply: true, expectedRevision: preview.revision!, env: f.env, callerCwd: f.root });
    expect(refused).toMatchObject({ exitCode: 2, repos: [], error: 'registry or worktree sweep plan changed; preview again before applying' });
    expect([existsSync(done), existsSync(late)]).toEqual([true, true]);

    const again = runRegisteredUpgrade({ env: f.env, callerCwd: f.root });
    const result = runRegisteredUpgrade({ apply: true, expectedRevision: again.revision!, env: f.env, callerCwd: f.root });
    expect((byPath(result.repos, repo).sweep as { report: string }).report).toContain('removed=2');
    expect([existsSync(done), existsSync(late)]).toEqual([false, false]);
  }), 120_000);

  test('an approved sweep acts only on the identities and prune scope of its plan', () => registeredSandbox((f) => {
    const repo = adoptedRepo(f, 'bound');
    for (const branch of ['kept', 'rebuilt', 'other', 'fresh']) mergedBranch(f, repo, branch);
    const kept = managedCheckout(f, repo, 'kept');
    const rebuilt = managedCheckout(f, repo, 'rebuilt');
    // A stat-stale index: a plain `git status` would refresh and rewrite it.
    const index = join(git(f, kept, 'rev-parse', '--absolute-git-dir'), 'index');
    utimesSync(policyPath(kept), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    utimesSync(index, new Date(Date.now() - 7_200_000), new Date(Date.now() - 7_200_000));
    const indexMtime = statSync(index).mtimeMs;
    const plan = planManagedWorktreeSweep(repo, f.root, f.env, { deadlineMs: 30_000 })!;
    expect(plan.items.map((item) => [item.action, item.path])).toEqual([['remove', kept], ['remove', rebuilt]]);
    expect(statSync(index).mtimeMs).toBe(indexMtime);

    // The same path now holds another clean, merged branch, and a new candidate appears.
    git(f, repo, 'worktree', 'remove', rebuilt);
    managedCheckout(f, repo, 'other', 'rebuilt');
    const fresh = managedCheckout(f, repo, 'fresh');
    const report = sweepManagedWorktrees(repo, f.root, f.env, { deadlineMs: 30_000, approved: plan })!;
    expect(report).toContain(`${kept}: removed`);
    expect(report).toContain(`${rebuilt}: kept; not in the preview`);
    expect(report).toContain(`${fresh}: kept; not in the preview`);
    expect([existsSync(kept), existsSync(rebuilt), existsSync(fresh)]).toEqual([false, true, true]);

    // A checkout lost after the plan: Git's whole prune would drop its registration, so nothing runs.
    const next = planManagedWorktreeSweep(repo, f.root, f.env, { deadlineMs: 30_000 })!;
    rmSync(fresh, { recursive: true });
    const blocked = sweepManagedWorktrees(repo, f.root, f.env, { deadlineMs: 30_000, approved: next })!;
    expect(blocked).toContain(`prune: kept; not in the preview`);
    expect(blocked).toContain(`${rebuilt}: kept; not in the preview`);
    expect(existsSync(rebuilt)).toBe(true);
    expect(git(f, repo, 'worktree', 'list', '--porcelain')).toContain(`worktree ${fresh}`);
  }), 120_000);

  test('preview matches apply prune scope across missing checkouts, present checkouts, and pending intents', () => registeredSandbox((f) => {
    // 1. Only missing managed branch checkouts: preview plans prune, approved apply prunes and cleans up.
    const onlyBranches = adoptedRepo(f, 'prune-only');
    mergedBranch(f, onlyBranches, 'gone-branch');
    const goneBranch = managedCheckout(f, onlyBranches, 'gone-branch');
    rmSync(goneBranch, { recursive: true });
    const prunePlan = planManagedWorktreeSweep(onlyBranches, f.root, f.env, { deadlineMs: 30_000 })!;
    expect(prunePlan.items).toEqual([expect.objectContaining({ action: 'prune', path: goneBranch, branch: 'gone-branch' })]);
    const pruneReport = sweepManagedWorktrees(onlyBranches, f.root, f.env, { deadlineMs: 30_000, approved: prunePlan })!;
    expect(pruneReport).toContain('pruned=1');
    expect(git(f, onlyBranches, 'worktree', 'list', '--porcelain')).not.toContain(`worktree ${goneBranch}`);
    expect(git(f, onlyBranches, 'branch', '--list', 'gone-branch')).toBe('');

    // 2. Missing managed branch + missing detached: no prune item, branch item names detached blocker, apply keeps both.
    const blockedPrune = adoptedRepo(f, 'prune-blocked');
    mergedBranch(f, blockedPrune, 'missing-branch');
    const missingBranch = managedCheckout(f, blockedPrune, 'missing-branch');
    const missingDetached = join(f.env.REPO_HARNESS_WORKTREE_ROOT!, `${basename(blockedPrune)}-wt-missing-detached`);
    git(f, blockedPrune, 'worktree', 'add', '-q', '--detach', missingDetached, 'HEAD');
    rmSync(missingBranch, { recursive: true });
    rmSync(missingDetached, { recursive: true });
    const blockedPlan = planManagedWorktreeSweep(blockedPrune, f.root, f.env, { deadlineMs: 30_000 })!;
    expect(blockedPlan.items.some((item) => item.action === 'prune')).toBe(false);
    expect(blockedPlan.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'keep', path: missingBranch, branch: 'missing-branch', reason: expect.stringContaining(missingDetached) }),
      expect.objectContaining({ action: 'keep', path: missingDetached, reason: 'no local branch' }),
    ]));
    sweepManagedWorktrees(blockedPrune, f.root, f.env, { deadlineMs: 30_000, approved: blockedPlan });
    const blockedList = git(f, blockedPrune, 'worktree', 'list', '--porcelain');
    expect(blockedList).toContain(`worktree ${missingBranch}`);
    expect(blockedList).toContain(`worktree ${missingDetached}`);

    // 3. Mixed: missing detached + green branch + green detached + pending/cleared cleanup_pruned intents.
    const mixed = adoptedRepo(f, 'prune-mixed');
    for (const branch of ['green-branch', 'cleared-intent', 'live-admin-intent']) mergedBranch(f, mixed, branch);
    const clearedIntent = managedCheckout(f, mixed, 'cleared-intent');
    rmSync(clearedIntent, { recursive: true });
    sweepManagedWorktrees(mixed, f.root, f.env, {
      deadlineMs: 30_000,
      afterRemovalStep(step) { if (step === 'pruned-registrations') throw new Error('stop after prune'); },
    });
    const liveAdminIntent = managedCheckout(f, mixed, 'live-admin-intent');
    rmSync(liveAdminIntent, { recursive: true });
    sweepManagedWorktrees(mixed, f.root, f.env, {
      deadlineMs: 30_000,
      afterRemovalStep(step) { if (step === 'prune-intent') throw new Error('stop before prune'); },
    });
    const greenBranch = managedCheckout(f, mixed, 'green-branch');
    const greenDetached = join(f.env.REPO_HARNESS_WORKTREE_ROOT!, `${basename(mixed)}-wt-green-detached`);
    git(f, mixed, 'worktree', 'add', '-q', '--detach', greenDetached, 'HEAD');
    const blockerDetached = join(f.env.REPO_HARNESS_WORKTREE_ROOT!, `${basename(mixed)}-wt-blocker-detached`);
    git(f, mixed, 'worktree', 'add', '-q', '--detach', blockerDetached, 'HEAD');
    rmSync(blockerDetached, { recursive: true });

    const mixedPlan = planManagedWorktreeSweep(mixed, f.root, f.env, { deadlineMs: 30_000 })!;
    expect(mixedPlan.items.some((item) => item.action === 'prune')).toBe(false);
    expect(mixedPlan.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'keep', path: greenBranch, branch: 'green-branch', reason: expect.stringContaining(blockerDetached) }),
      expect.objectContaining({ action: 'remove', path: greenDetached }),
      expect.objectContaining({ action: 'cleanup_pruned', path: clearedIntent, branch: 'cleared-intent' }),
      expect.objectContaining({ action: 'keep', path: liveAdminIntent, branch: 'live-admin-intent', reason: expect.stringContaining(blockerDetached) }),
    ]));
    expect(mixedPlan.items.filter((item) => item.path === liveAdminIntent).every((item) => item.action === 'keep')).toBe(true);

    const mixedReport = sweepManagedWorktrees(mixed, f.root, f.env, { deadlineMs: 30_000, approved: mixedPlan })!;
    expect(mixedReport).toContain(`${greenDetached}: removed`);
    expect(mixedReport).toContain(`${clearedIntent}: removed`);
    expect(existsSync(greenDetached)).toBe(false);
    expect(existsSync(greenBranch)).toBe(true);
    expect(git(f, mixed, 'branch', '--list', 'cleared-intent')).toBe('');
    expect(git(f, mixed, 'branch', '--list', 'live-admin-intent')).toContain('live-admin-intent');
    expect(git(f, mixed, 'worktree', 'list', '--porcelain')).toContain(`worktree ${blockerDetached}`);
    expect(git(f, mixed, 'worktree', 'list', '--porcelain')).toContain(`worktree ${liveAdminIntent}`);
  }), 120_000);
});
