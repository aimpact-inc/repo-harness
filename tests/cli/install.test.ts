import { describe, expect, test } from 'bun:test';
import { writeFakeHc } from '../helpers/fake-hc';
import { writeShellExecutableFixture } from '../helpers/repo-fixture';
import { FLOOR_COMMANDS, installStateFixturePath, PRE_FLOOR_HOSTS, recordPiEntry, recordPluginSelection, seedGlobalPackageFixture, withTempHome } from '../helpers/install-ownership';
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync, type SpawnSyncReturns } from 'child_process';
import { previewHostConfig, resolveOverrides, runInstall, runUninstall } from '../../src/cli/commands/install';
import { NO_OVERRIDES } from '../../src/core/host-config/override';
import { jsonFragment } from '../../src/core/host-config/json-fragment';
import { routesForHost } from '../../src/cli/hook/route-registry';
import { CLAUDE_STATUS_LINE_PIPE, claudeTarget } from '../../src/cli/installer/targets/claude';
import type { Location } from '../../src/cli/installer/types';
import { requestUserInputFragment } from '../../src/cli/installer/targets/codex';
import { openHostConfigGate } from '../../src/effects/host-config/gate';
import { withHostConfigFileTransaction } from '../../src/effects/host-config/transaction-files';
import { hostConfigPaths, readLedger } from '../../src/effects/host-config/store';
import { planSkillSync, supportedPathRecord } from '../../src/cli/installer/install-profile';
import { hostSkillRoot } from '../../src/effects/host-skill-roots';
import { pathRecordKey } from '../../src/effects/host-config/path-records';
import { runTransactionalRuntimeRefresh } from '../../src/cli/runtime-transaction';
import { observeEntryIdentity } from '../../src/effects/host-config/whole-path';
import { antigravityHookCommands, checkAntigravitySkills, hasRecordedAntigravityState } from '../../src/cli/installer/targets/antigravity';
import { isRepoHarnessManagedHookCommand, MANAGED_TAG } from '../../src/core/adoption/managed-hook-config';
import { shellQuote } from '../../src/core/shell-quote';
import { planReleasedHookAdoption } from '../../src/cli/installer/released-hook-adoption';
import { buildAntigravityHooks, buildHookCommand, buildManagedHooks, compareManagedHookProjection, hookSelector, managedStatusLine } from '../../src/cli/installer/managed-entries';
import { runUserUninstall } from '../../src/cli/installer/uninstall';

const ROOT = path.join(import.meta.dir, '..', '..');
const CLI = path.join(ROOT, 'src/cli/index.ts');

function antigravityCli(home: string, args: readonly string[], bunInstall = path.join(home, '.bun')) {
  const bin = path.join(home, 'probe-bin');
  fs.mkdirSync(bin, { recursive: true });
  if (!fs.existsSync(path.join(bin, 'hc'))) writeFakeHc(bin);
  return spawnSync(process.execPath, ['--no-env-file', '--config=/dev/null', CLI, ...args], {
    cwd: home, env: { HOME: home, PATH: bin, BUN_INSTALL: bunInstall, TMPDIR: home }, encoding: 'utf8',
  });
}

test.skipIf(process.platform === 'win32')('Antigravity refuses a link or wrong entry type at each hook path component', () => {
  withTempHome('rh-antigravity-path', (home) => {
    const hooks = path.join(home, '.gemini/config/hooks.json');
    const target = ['--target', 'antigravity'];
    const install = antigravityCli(home, ['install', ...target]);
    expect(install.status, install.stderr).toBe(0);
    const codex = path.join(home, '.codex/hooks.json');
    expect(antigravityCli(home, ['install', '--target', 'codex', '--location', 'global']).status).toBe(0);
    const original = fs.readFileSync(hooks);
    const originalCodex = fs.readFileSync(codex);
    const commands = [
      ['install', ...target], ['install', ...target, '--dry-run'],
      ['update', ...target], ['update', ...target, '--dry-run'],
      ['uninstall', ...target], ['uninstall', ...target, '--dry-run'],
      ['config', 'status'], ['config', 'diff', hooks],
      ['config', 'restore', hooks], ['config', 'restore', hooks, '--dry-run'],
    ];
    for (const entry of [path.join(home, '.gemini'), path.dirname(hooks), hooks]) {
      const parked = path.join(home, 'parked');
      fs.renameSync(entry, parked);
      const referent = path.join(parked, path.relative(entry, hooks));
      const targetEntry = entry === hooks ? codex : parked;
      fs.symlinkSync(targetEntry, entry, entry === hooks ? 'file' : 'dir');
      for (const command of commands) {
        const result = antigravityCli(home, command);
        expect(result.status, command.join(' ')).not.toBe(0);
        expect(result.stdout + result.stderr).toContain('antigravity_hooks_path_linked');
      }
      expect(fs.readlinkSync(entry)).toBe(targetEntry);
      expect(fs.readFileSync(referent)).toEqual(original);
      expect(fs.readFileSync(codex)).toEqual(originalCodex);
      fs.unlinkSync(entry);
      if (entry === hooks) fs.mkdirSync(entry); else fs.writeFileSync(entry, 'fake');
      const preview = antigravityCli(home, ['install', ...target, '--dry-run']);
      expect(preview.stdout + preview.stderr).toContain('antigravity_hooks_path_linked');
      if (entry === hooks) fs.rmdirSync(entry); else fs.unlinkSync(entry);
      fs.renameSync(parked, entry);
    }
  });
}, 30_000);

test.skipIf(process.platform === 'win32')('adapter-only default install and local previews exclude Antigravity, and explicit update refreshes a recorded member', () => {
  withTempHome('rh-antigravity-opt-in', (home) => {
    const hooks = path.join(home, '.gemini/config/hooks.json');
    const target = ['--target', 'antigravity'];
    expect(antigravityCli(home, ['update', ...target, '--no-cli']).status).toBe(0);
    expect(fs.existsSync(path.dirname(path.dirname(hooks)))).toBe(false);
    expect(antigravityCli(home, ['install', ...target]).status).toBe(0);
    const installed = fs.readFileSync(hooks, 'utf8');
    const bunInstall = path.join(home, 'moved-bun');
    seedGlobalPackageFixture({ HOME: home, BUN_INSTALL: bunInstall }, { mutable: true });
    const defaultInstall = antigravityCli(home, ['install', '--location', 'global'], bunInstall);
    expect(defaultInstall.status, defaultInstall.stderr).toBe(0);
    expect(defaultInstall.stdout).toContain('[claude]');
    expect(defaultInstall.stdout).toContain('[codex]');
    for (const command of ['install', 'update']) {
      const preview = antigravityCli(home, [command, '--dry-run', '--json'], bunInstall);
      expect(preview.status, preview.stderr).toBe(0);
      const { host_config } = JSON.parse(preview.stdout);
      expect(host_config.items.every(({ path: file }: { path: string }) => file !== hooks)).toBe(true);
      expect(host_config.unplanned.some(({ target }: { target: string }) => target === 'antigravity')).toBe(false);
    }
    expect(fs.readFileSync(hooks, 'utf8')).toBe(installed);
    const update = antigravityCli(home, ['update', ...target, '--no-cli'], bunInstall);
    expect(update.status, update.stderr).toBe(0);
    expect(fs.readFileSync(hooks, 'utf8')).toContain(path.join(bunInstall, 'install/global/node_modules/repo-harness/dist/hook-entry.js'));
  });
}, 30_000);

test.skipIf(process.platform === 'win32')('Antigravity install --report-language zh-CN writes hooks, AGENTS.md, and skill symlinks; dry-run previews AGENTS.md; update archives edits inside the markers', () => {
  withTempHome('rh-antigravity-rules-skills', (home) => {
    const configDir = path.join(home, '.gemini', 'config');
    const hooks = path.join(configDir, 'hooks.json');
    const rules = path.join(configDir, 'AGENTS.md');
    const skillsDir = path.join(configDir, 'skills');
    const target = ['--target', 'antigravity'];

    // Pre-existing user text in AGENTS.md is preserved outside markers.
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(rules, '# My Antigravity Notes\n\nKeep personal rules.\n');

    // Dry-run lists hooks.json, AGENTS.md, and projected skill symlinks and writes nothing.
    const dryRun = antigravityCli(home, ['install', ...target, '--report-language', 'zh-CN', '--dry-run', '--json']);
    expect(dryRun.status, dryRun.stderr).toBe(0);
    const preview = JSON.parse(dryRun.stdout).host_config;
    expect(preview.items).toEqual(expect.arrayContaining([
      { path: hooks, selector: 'repo-harness', action: 'add' },
      { path: rules, selector: 'global-working-rules', action: 'add' },
      { path: rules, selector: 'harness-workflow', action: 'add' },
      { path: path.join(skillsDir, 'repo-harness'), selector: 'symlink', action: 'create' },
      { path: path.join(skillsDir, 'repo-harness-check'), selector: 'symlink', action: 'create' },
      { path: path.join(skillsDir, 'repo-harness-issue-flow'), selector: 'symlink', action: 'create' },
    ]));
    expect(preview.unplanned).toEqual([]);
    expect(preview.notListed).toEqual([]);
    expect(fs.existsSync(hooks)).toBe(false);
    expect(fs.existsSync(skillsDir)).toBe(false);
    expect(fs.readFileSync(rules, 'utf8')).toBe('# My Antigravity Notes\n\nKeep personal rules.\n');

    // Install with --report-language zh-CN writes hooks, zh-CN global rules, and projected skill symlinks.
    const install = antigravityCli(home, ['install', ...target, '--report-language', 'zh-CN']);
    expect(install.status, install.stdout + install.stderr).toBe(0);
    const hookMember = JSON.parse(fs.readFileSync(hooks, 'utf8'))['repo-harness'];
    expect(hookMember?.enabled).not.toBe(false);
    expect(hookMember.PreToolUse).toBeUndefined();
    const rulesContent = fs.readFileSync(rules, 'utf8');
    expect(rulesContent).toContain('# My Antigravity Notes\n\nKeep personal rules.');
    expect(rulesContent).toContain('<!-- BEGIN: repo-harness global-working-rules -->');
    expect(rulesContent).toContain('<!-- BEGIN: repo-harness harness-workflow -->');
    expect(rulesContent).toContain('Use Chinese to report to user.');
    expect(rulesContent).toContain('下一刀');
    expect(fs.lstatSync(path.join(skillsDir, 'repo-harness')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(skillsDir, 'repo-harness-check')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(skillsDir, 'repo-harness-issue-flow')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'repo-harness-setup'))).toBe(false);
    expect(fs.existsSync(path.join(skillsDir, 'repo-harness-herdr-portal'))).toBe(false);
    expect(fs.lstatSync(path.join(skillsDir, 'repo-harness-seat-handoff')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(skillsDir, 'herdr', 'SKILL.md'), 'utf8')).toContain('hc manual (herdr-core)');
    for (const skill of ['think', 'hunt', 'check', 'health']) {
      expect(fs.lstatSync(path.join(skillsDir, skill), { throwIfNoEntry: false })).toBeUndefined();
    }

    // Unrelated flags and invalid --report-language are rejected.
    expect(antigravityCli(home, ['install', ...target, '--plugins', 'core']).status).not.toBe(0);
    expect(antigravityCli(home, ['install', ...target, '--report-language', 'klingon']).status).not.toBe(0);
    expect(antigravityCli(home, ['update', ...target, '--version', '1.0.0']).status).not.toBe(0);

    // Re-running install/update dry-run reports no pending changes when already current.
    const idempotentDryRun = antigravityCli(home, ['install', ...target, '--dry-run', '--json']);
    expect(idempotentDryRun.status, idempotentDryRun.stderr).toBe(0);
    expect(JSON.parse(idempotentDryRun.stdout).host_config).toEqual({ items: [], unplanned: [], notListed: [] });

    // Re-running install/update keeps the recorded zh-CN language when the language line is damaged.
    const idempotent = antigravityCli(home, ['install', ...target]);
    expect(idempotent.status, idempotent.stderr).toBe(0);
    expect(fs.readFileSync(rules, 'utf8')).toBe(rulesContent);

    const edited = rulesContent.replace('Use Chinese to report to user.', 'Use Chinese to report to user. User edit.').replace('# repo-harness Workflow', '# My edit');
    fs.writeFileSync(rules, edited);
    const editedPreview = previewHostConfig('antigravity', NO_OVERRIDES, { ...process.env, HOME: home }, { updateMode: true });
    expect(editedPreview.items).toContainEqual({ path: rules, selector: 'global-working-rules', action: 'replace-edited' });
    expect(editedPreview.items).toContainEqual({ path: rules, selector: 'harness-workflow', action: 'replace-edited' });
    expect(fs.readFileSync(rules, 'utf8')).toBe(edited);
    const update = antigravityCli(home, ['update', ...target, '--no-cli']);
    expect(update.status, update.stdout + update.stderr).toBe(0);
    expect(fs.readFileSync(rules, 'utf8')).toBe(rulesContent);
    expect(update.stdout.split('replaced-edited:')).toHaveLength(2);
    expect(fs.readFileSync(update.stdout.match(/copy: ([^;]+);/)![1]!, 'utf8')).toBe(edited);
  });
}, 30_000);

test.skipIf(process.platform === 'win32')('Antigravity fresh install leaves user-owned Waza skills untouched and rh update --target antigravity releases recorded Waza skill ownership without deleting links', () => {
  withTempHome('rh-antigravity-waza-release', (home) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, BUN_INSTALL: path.join(home, '.bun') };
    const config = path.join(home, '.gemini', 'config');
    const skills = path.join(config, 'skills');
    const userThink = path.join(skills, 'think');
    fs.mkdirSync(userThink, { recursive: true });
    fs.writeFileSync(path.join(userThink, 'SKILL.md'), '# User think skill\n');

    // Fresh install succeeds without colliding with or modifying user-managed Waza skills.
    const install = antigravityCli(home, ['install', '--target', 'antigravity']);
    expect(install.status, install.stdout + install.stderr).toBe(0);
    expect(fs.readFileSync(path.join(userThink, 'SKILL.md'), 'utf8')).toBe('# User think skill\n');
    expect(fs.existsSync(path.join(config, 'hooks.json'))).toBe(true);
    expect(fs.existsSync(path.join(config, 'AGENTS.md'))).toBe(true);
    expect(fs.readFileSync(path.join(skills, 'herdr', 'SKILL.md'), 'utf8')).toContain('hc manual (herdr-core)');
    for (const skill of ['hunt', 'check', 'health']) {
      expect(fs.lstatSync(path.join(skills, skill), { throwIfNoEntry: false })).toBeUndefined();
    }

    // Seed rh-recorded Antigravity Waza skill symlinks, preview with --dry-run, then release via rh update --target antigravity.
    const stagedHunt = path.join(home, '.agents', 'skills', 'hunt');
    fs.mkdirSync(stagedHunt, { recursive: true });
    fs.writeFileSync(path.join(stagedHunt, 'SKILL.md'), '# Staged hunt\n');
    const agyHunt = path.join(skills, 'hunt');
    openHostConfigGate({ env }).writePaths([{ path: agyHunt, owner: 'core', entry: { type: 'symlink', target: stagedHunt } }]);
    expect(readLedger(hostConfigPaths(env)).paths[agyHunt]).toBeDefined();

    const dryRun = antigravityCli(home, ['update', '--target', 'antigravity', '--dry-run', '--json']);
    expect(dryRun.status, dryRun.stdout + dryRun.stderr).toBe(0);
    const preview = JSON.parse(dryRun.stdout).host_config;
    expect(preview.items.filter((item: { path: string }) => item.path === agyHunt)).toEqual([{ path: agyHunt, selector: 'waza-skill', action: 'record' }]);
    expect(readLedger(hostConfigPaths(env)).paths[agyHunt]).toBeDefined();

    const update = antigravityCli(home, ['update', '--target', 'antigravity']);
    expect(update.status, update.stdout + update.stderr).toBe(0);
    expect(update.stdout).toContain(`[antigravity] released ${agyHunt}`);
    expect(readLedger(hostConfigPaths(env)).paths[agyHunt]).toBeUndefined();
    expect(fs.readlinkSync(agyHunt)).toBe(stagedHunt);
    expect(fs.readFileSync(path.join(stagedHunt, 'SKILL.md'), 'utf8')).toBe('# Staged hunt\n');

    // Second update is a no-op for Waza and keeps the user's symlink intact.
    const second = antigravityCli(home, ['update', '--target', 'antigravity']);
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(second.stdout).not.toContain(`released ${agyHunt}`);
    expect(fs.readlinkSync(agyHunt)).toBe(stagedHunt);
  });
}, 30_000);

test.skipIf(process.platform === 'win32')('Antigravity retires the old owned portal link and uninstalls new skill projections', () => {
  withTempHome('rh-antigravity-retire-skill', (home) => {
    const target = ['--target', 'antigravity'];
    const skills = path.join(home, '.gemini', 'config', 'skills');
    const portal = path.join(skills, 'repo-harness-herdr-portal');
    const portalSource = path.join(ROOT, 'assets', 'skills', 'repo-harness-herdr-portal');
    recordPluginSelection(process.env, ['peer-runtime']);
    expect(antigravityCli(home, ['install', ...target]).status).toBe(0);
    openHostConfigGate().writePaths([{ path: portal, owner: 'peer-runtime', entry: { type: 'symlink', target: portalSource } }]);

    const update = antigravityCli(home, ['update', ...target]);
    expect(update.status, update.stdout + update.stderr).toBe(0);
    expect(fs.existsSync(portal)).toBe(false);
    expect(fs.existsSync(path.join(portalSource, 'SKILL.md'))).toBe(true);

    // The user recreated the link with the same target. Its identity is new.
    openHostConfigGate().writePaths([{ path: portal, owner: 'peer-runtime', entry: { type: 'symlink', target: portalSource } }]);
    fs.renameSync(portal, path.join(home, 'previous-portal'));
    fs.symlinkSync(portalSource, portal, 'dir');
    expect(antigravityCli(home, ['update', ...target]).status).toBe(0);
    expect(fs.readlinkSync(portal)).toBe(portalSource);

    const uninstall = antigravityCli(home, ['uninstall', ...target]);
    expect(uninstall.status, uninstall.stdout + uninstall.stderr).toBe(1);
    expect(uninstall.stdout).toContain(`[unresolved] ${portal}`);
    expect(fs.lstatSync(path.join(skills, 'herdr'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readlinkSync(portal)).toBe(portalSource);
  });
});

test.skipIf(process.platform === 'win32')('Default and targeted Antigravity updates retire owned seat agents without adapter opt-in', () => {
  const targeted = ['update', '--target', 'antigravity', '--no-cli'];
  const defaultUpdate = ['update', '--no-cli', '--no-hooks'];
  const seatAgent = (home: string) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, BUN_INSTALL: path.join(home, '.bun') };
    const agentsDir = path.join(home, '.gemini', 'config', 'agents');
    const agentName = 'rh-advisor-0123456789ab';
    const agentDir = path.join(agentsDir, agentName);
    const agentFile = path.join(agentDir, 'agent.md');
    const agentContent = `---\nname: ${agentName}\n---\n`;

    // Record a core-owned agy seat agent file before any Antigravity skills/hooks install.
    openHostConfigGate({ env }).writePaths([{ path: agentFile, owner: 'core', entry: { type: 'file', bytes: Buffer.from(agentContent, 'utf8'), mode: 0o600 } }]);
    const recordedAgent = readLedger(hostConfigPaths(env)).paths[agentFile]!;
    expect(recordedAgent).toMatchObject({ host: 'antigravity', owner: 'core', kind: 'created', committed: { type: 'file' } });

    return { env, agentsDir, agentDir, agentFile, agentContent, recordedAgent };
  };

  withTempHome('rh-antigravity-unmarked-seat-agents', (home) => {
    const { env, agentsDir, agentDir, agentFile, agentContent, recordedAgent } = seatAgent(home);
    // supportedPathRecord accepts only core-owned file records at agents/<rh-<role>-<digest12>>/agent.md.
    const isSupported = supportedPathRecord(env);
    expect(isSupported(agentFile, recordedAgent)).toBe(true);
    expect(isSupported(path.join(agentsDir, 'my-user-agent', 'agent.md'), recordedAgent)).toBe(false);
    expect(isSupported(path.join(agentDir, 'notes.md'), recordedAgent)).toBe(false);
    expect(isSupported(agentDir, { ...recordedAgent, committed: { type: 'directory', sha256: `sha256:${'0'.repeat(64)}` } })).toBe(false);
    expect(isSupported(agentFile, { ...recordedAgent, owner: 'peer-runtime' })).toBe(false);
    expect(isSupported(agentFile, { ...recordedAgent, committed: { type: 'symlink', target: agentDir } })).toBe(false);

    // Agent records alone must not trigger Antigravity opt-in or false antigravity-skills doctor failures.
    expect(hasRecordedAntigravityState(env)).toBe(false);
    expect(checkAntigravitySkills(env)).toMatchObject({ id: 'antigravity-skills', status: 'na' });
    // Unmarked recorded Antigravity host fails closed on both --dry-run and apply before writing anything.
    for (const args of [[...targeted, '--dry-run', '--json'], targeted] as const) {
      const gated = antigravityCli(home, args);
      expect(gated.status, gated.stdout + gated.stderr).not.toBe(0);
      expect(gated.stdout + gated.stderr).toContain('fresh install in a clean host environment is required');
      expect(gated.stdout + gated.stderr).not.toContain('repo-harness@0.40.2');
      expect(fs.readFileSync(agentFile, 'utf8')).toBe(agentContent);
      expect(readLedger(hostConfigPaths(env)).paths[agentFile]).toEqual(recordedAgent);
    }

  });

  withTempHome('rh-antigravity-supported-seat-agents', (home) => {
    // Get a current retirement marker from the real fresh install path.
    // Uninstall adapters first so the legacy seat record alone is in scope.
    const installed = antigravityCli(home, ['install', '--target', 'antigravity']);
    expect(installed.status, installed.stdout + installed.stderr).toBe(0);
    const marker = readLedger(hostConfigPaths({ HOME: home })).codegraph_retired?.antigravity;
    expect(marker?.release).toBe(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
    const uninstalled = antigravityCli(home, ['uninstall', '--target', 'antigravity']);
    expect(uninstalled.status, uninstalled.stdout + uninstalled.stderr).toBe(0);
    expect(readLedger(hostConfigPaths({ HOME: home })).codegraph_retired?.antigravity).toEqual(marker);

    const configRoot = path.join(home, '.gemini', 'config');
    // Uninstall may retain a now-unmanaged host config file. It must not be
    // removed as part of seat-agent cleanup.
    const configNamesBefore = fs.existsSync(configRoot) ? fs.readdirSync(configRoot).sort() : [];
    const configFilesBefore = configNamesBefore.filter(name => fs.lstatSync(path.join(configRoot, name)).isFile())
      .map(name => [name, fs.readFileSync(path.join(configRoot, name))] as const);
    const { env, agentsDir, agentDir, agentFile, agentContent, recordedAgent } = seatAgent(home);
    expect(hasRecordedAntigravityState(env)).toBe(false);
    expect(checkAntigravitySkills(env)).toMatchObject({ id: 'antigravity-skills', status: 'na' });
    const removals = [
      { path: agentFile, selector: 'seat-agent', action: 'remove' },
      { path: agentDir, selector: 'seat-agent-directory', action: 'remove' },
      { path: agentsDir, selector: 'seat-agent-directory', action: 'remove' },
    ];
    for (const [args, expected] of [
      [targeted, removals],
      [defaultUpdate, removals],
    ] as const) {
      const preview = antigravityCli(home, [...args, '--dry-run', '--json']);
      expect(preview.status, preview.stdout + preview.stderr).toBe(0);
      expect(JSON.parse(preview.stdout).host_config.items).toEqual(expected);
      expect(fs.readFileSync(agentFile, 'utf8')).toBe(agentContent);
      expect(readLedger(hostConfigPaths(env)).paths[agentFile]).toEqual(recordedAgent);
    }

    const applied = antigravityCli(home, targeted);
    expect(applied.status, applied.stdout + applied.stderr).toBe(0);
    expect(fs.existsSync(agentsDir)).toBe(false);
    expect(readLedger(hostConfigPaths(env)).paths[agentFile]).toBeUndefined();
    expect(fs.readdirSync(path.dirname(agentsDir)).sort()).toEqual(configNamesBefore);
    for (const [name, bytes] of configFilesBefore) expect(fs.readFileSync(path.join(configRoot, name))).toEqual(bytes);

    // The default update has an outer runtime transaction. Keep the parent until that transaction commits.
    openHostConfigGate({ env }).writePaths([{ path: agentFile, owner: 'core', entry: { type: 'file', bytes: Buffer.from(agentContent), mode: 0o600 } }]);
    const identity = observeEntryIdentity(agentDir);
    const result = runTransactionalRuntimeRefresh({ updateMode: true, hostAdapters: false, plugins: [], env, cwd: home }, () => {
      expect(fs.existsSync(agentFile)).toBe(false);
      expect(observeEntryIdentity(agentDir)).toBe(identity);
      return { exitCode: 0, steps: [], lines: [], stdout: '', stderr: '' };
    });
    expect(result.exitCode).toBe(0);
    expect(fs.existsSync(agentsDir)).toBe(false);
    expect(readLedger(hostConfigPaths(env)).paths[agentFile]).toBeUndefined();
  });
}, 30_000);

test.skipIf(process.platform === 'win32')('Antigravity --dry-run reports unowned skill collisions and exits non-zero, matching apply', () => {
  withTempHome('rh-antigravity-dry-run-collision', (home) => {
    const configDir = path.join(home, '.gemini', 'config');
    const hooks = path.join(configDir, 'hooks.json');
    const rules = path.join(configDir, 'AGENTS.md');
    const skillsDir = path.join(configDir, 'skills');
    const target = ['--target', 'antigravity'];
    const userSkill = path.join(skillsDir, 'repo-harness');

    fs.mkdirSync(userSkill, { recursive: true });
    fs.writeFileSync(path.join(userSkill, 'SKILL.md'), '# User owned skill\n');

    const dryRunJson = antigravityCli(home, ['install', ...target, '--dry-run', '--json']);
    expect(dryRunJson.status).toBe(1);
    const preview = JSON.parse(dryRunJson.stdout).host_config;
    expect(preview.unplanned).toContainEqual({
      target: 'antigravity',
      reason: expect.stringContaining('rh has no record of it'),
    });
    expect(preview.unplanned[0].reason).toContain(userSkill);
    expect(fs.existsSync(hooks)).toBe(false);
    expect(fs.existsSync(rules)).toBe(false);
    expect(fs.readFileSync(path.join(userSkill, 'SKILL.md'), 'utf8')).toBe('# User owned skill\n');

    const dryRunText = antigravityCli(home, ['install', ...target, '--dry-run']);
    expect(dryRunText.status).toBe(1);
    expect(dryRunText.stdout + dryRunText.stderr).toContain('rh has no record of it');

    const apply = antigravityCli(home, ['install', ...target]);
    expect(apply.status).toBe(1);
    expect(apply.stdout + apply.stderr).toContain('rh has no record of it');

    // After clean install, replacing a managed skill with an unowned directory fails both update --dry-run and update.
    fs.rmSync(userSkill, { recursive: true, force: true });
    expect(antigravityCli(home, ['install', ...target]).status).toBe(0);
    const checkSkill = path.join(skillsDir, 'repo-harness-check');
    fs.unlinkSync(checkSkill);
    fs.mkdirSync(checkSkill, { recursive: true });
    fs.writeFileSync(path.join(checkSkill, 'SKILL.md'), '# User replacement\n');
    const env = { ...process.env, HOME: home, BUN_INSTALL: path.join(home, '.bun') };
    const agentDir = path.join(configDir, 'agents', 'rh-advisor-0123456789ab');
    const agent = path.join(agentDir, 'agent.md');
    const bytes = Buffer.from('# Legacy seat agent\n');
    openHostConfigGate({ env }).writePaths([{ path: agent, owner: 'core', entry: { type: 'file', bytes, mode: 0o600 } }]);
    const identity = observeEntryIdentity(agentDir)!;

    const updateDryRun = antigravityCli(home, ['update', ...target, '--dry-run', '--json']);
    expect(updateDryRun.status).toBe(1);
    const updatePreview = JSON.parse(updateDryRun.stdout).host_config;
    expect(updatePreview.unplanned).toContainEqual({
      target: 'antigravity',
      reason: expect.stringContaining(checkSkill),
    });
    const updateApply = antigravityCli(home, ['update', ...target]);
    expect(updateApply.status).toBe(1);
    expect(updateApply.stdout + updateApply.stderr).toContain(checkSkill);
    expect(fs.readFileSync(path.join(checkSkill, 'SKILL.md'), 'utf8')).toBe('# User replacement\n');
    expect(updatePreview.items).toContainEqual({ path: agentDir, selector: 'seat-agent-directory', action: 'remove' });
    expect(fs.readFileSync(agent)).toEqual(bytes);
    expect(observeEntryIdentity(agentDir)).toBe(identity);
    expect(readLedger(hostConfigPaths(env)).directory_identities?.[agentDir]).toBe(identity);

    fs.rmSync(checkSkill, { recursive: true });
    const edited = path.join(configDir, 'agents', 'rh-worker-0123456789ab', 'agent.md');
    const unrecorded = path.join(configDir, 'agents', 'rh-council-0123456789ab', 'agent.md');
    openHostConfigGate({ env }).writePaths([{ path: edited, owner: 'core', entry: { type: 'file', bytes, mode: 0o600 } }]);
    fs.writeFileSync(edited, '# User edits');
    fs.mkdirSync(path.dirname(unrecorded));
    fs.writeFileSync(unrecorded, '# User agent');
    const retry = antigravityCli(home, ['update', ...target]);
    expect(retry.status, retry.stdout + retry.stderr).toBe(0);
    expect(fs.existsSync(agentDir)).toBe(false);
    expect(fs.readFileSync(edited, 'utf8')).toBe('# User edits');
    expect(fs.readFileSync(unrecorded, 'utf8')).toBe('# User agent');
  });
}, 30_000);

test.skipIf(process.platform === 'win32')('Antigravity install and preview both skip catalog paths with --no-sync-skill', () => {
  withTempHome('rh-antigravity-no-sync', (home) => {
    const skills = path.join(home, '.gemini', 'config', 'skills');
    const collision = path.join(skills, 'repo-harness-check');
    fs.mkdirSync(collision, { recursive: true });
    fs.writeFileSync(path.join(collision, 'SKILL.md'), '# User skill\n');
    const args = ['install', '--target', 'antigravity', '--no-sync-skill', '--no-external-skills', '--json'];
    const preview = antigravityCli(home, [...args, '--dry-run']);
    expect(preview.status, preview.stdout + preview.stderr).toBe(0);
    const config = JSON.parse(preview.stdout).host_config;
    expect(config.unplanned).toEqual([]);
    expect(config.items.map(({ selector }: { selector: string }) => selector)).toEqual(['repo-harness', 'global-working-rules', 'harness-workflow']);
    const applied = antigravityCli(home, args);
    expect(applied.status, applied.stdout + applied.stderr).toBe(0);
    expect(fs.readdirSync(skills).sort()).toEqual(['herdr', 'repo-harness-check']);
    expect(fs.readFileSync(path.join(collision, 'SKILL.md'), 'utf8')).toBe('# User skill\n');
  });
});

test.skipIf(process.platform === 'win32')('Antigravity refuses symlinked AGENTS.md or skills and preserves pre-existing user skill directories', () => {
  withTempHome('rh-antigravity-i2', (home) => {
    const configDir = path.join(home, '.gemini', 'config');
    const hooks = path.join(configDir, 'hooks.json');
    const rules = path.join(configDir, 'AGENTS.md');
    const skillsDir = path.join(configDir, 'skills');
    const target = ['--target', 'antigravity'];

    // Pre-existing user skill directory at ~/.gemini/config/skills/repo-harness is refused before any write.
    const userSkill = path.join(skillsDir, 'repo-harness');
    fs.mkdirSync(userSkill, { recursive: true });
    fs.writeFileSync(path.join(userSkill, 'SKILL.md'), '# User owned skill\n');
    const collision = antigravityCli(home, ['install', ...target]);
    expect(collision.status).not.toBe(0);
    expect(collision.stdout + collision.stderr).toContain('rh has no record of it');
    expect(fs.readFileSync(path.join(userSkill, 'SKILL.md'), 'utf8')).toBe('# User owned skill\n');
    expect(fs.existsSync(hooks)).toBe(false);
    expect(fs.existsSync(rules)).toBe(false);
    fs.rmSync(userSkill, { recursive: true, force: true });

    // Clean install succeeds, then symlinked AGENTS.md and skills directory fail closed across CLI commands.
    expect(antigravityCli(home, ['install', ...target]).status).toBe(0);
    const originalRules = fs.readFileSync(rules);
    for (const [entry, isDir] of [[rules, false], [skillsDir, true]] as const) {
      const parked = path.join(home, 'parked-entry');
      fs.renameSync(entry, parked);
      fs.symlinkSync(parked, entry, isDir ? 'dir' : 'file');
      for (const command of [
        ['install', ...target], ['install', ...target, '--dry-run'],
        ['update', ...target], ['update', ...target, '--dry-run'],
        ['uninstall', ...target], ['uninstall', ...target, '--dry-run'],
        ['config', 'status'],
      ]) {
        const res = antigravityCli(home, command);
        expect(res.status, `${entry}: ${command.join(' ')}`).not.toBe(0);
        expect(res.stdout + res.stderr).toContain('antigravity_hooks_path_linked');
      }
      expect(fs.readlinkSync(entry)).toBe(parked);
      fs.unlinkSync(entry);
      fs.renameSync(parked, entry);
    }
    expect(fs.readFileSync(rules)).toEqual(originalRules);
  });
}, 30_000);

test.skipIf(process.platform === 'win32')('Antigravity keeps a restored source router link through a failed install and an uninstall', () => {
  withTempHome('rh-antigravity-restored-router', (home) => {
    // The global package has the hook bundle and no skill catalog, so the source checkout is the router target.
    const bunInstall = path.join(home, 'partial-bun');
    const globalDist = path.join(bunInstall, 'install/global/node_modules/repo-harness/dist');
    fs.mkdirSync(globalDist, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'dist/hook-entry.js'), path.join(globalDist, 'hook-entry.js'));
    const cli = (command: string) => antigravityCli(home, [command, '--target', 'antigravity'], bunInstall);
    const router = path.join(home, '.gemini', 'config', 'skills', 'repo-harness');
    const { ledger } = hostConfigPaths({ HOME: home });
    expect(cli('install').status).toBe(0);
    // Installed releases record the source root with its trailing separator.
    expect(fs.readlinkSync(router)).toBe(ROOT + path.sep);

    fs.renameSync(router, path.join(home, 'previous-router'));
    fs.symlinkSync(ROOT + path.sep, router, 'dir');
    const restored = observeEntryIdentity(router);
    const before = fs.readFileSync(ledger);
    const bin = path.join(home, 'probe-bin');
    writeShellExecutableFixture(bin, path.join(bin, 'hc'), '#!/bin/sh\nexit 1\n');
    const failed = cli('install');
    expect(failed.status).toBe(1);
    expect(failed.stdout + failed.stderr).toContain('hc --skill failed');
    expect(observeEntryIdentity(router)).toBe(restored);
    expect(fs.readFileSync(ledger)).toEqual(before);

    expect(cli('uninstall').stdout).toContain(`[unresolved] ${router}`);
    expect(observeEntryIdentity(router)).toBe(restored);
  });
}, 30_000);

test.skipIf(process.platform === 'win32').each([
  ['repo-harness', '', 'unrecorded package'],
  ['repo-harness', '', 'restored package'],
  ['repo-harness', '', 'foreign'],
  ['repo-harness-check', 'assets/skill-commands/repo-harness-check', 'unrecorded package'],
  ['repo-harness-check', 'assets/skill-commands/repo-harness-check', 'restored package'],
])(
  'Antigravity update checks ownership of a %s link at source %s (%s)',
  (name, source, kind) => withTempHome('rh-antigravity-package-link', (home) => {
    const bunInstall = path.join(home, '.bun');
    const packageRoot = path.join(bunInstall, 'install/global/node_modules/repo-harness');
    const skillLink = path.join(home, '.gemini/config/skills', name);
    const target = path.join(packageRoot, source);
    const env = { HOME: home, BUN_INSTALL: bunInstall };
    const record = () => readLedger(hostConfigPaths(env)).paths[skillLink];
    recordPluginSelection(env, []);
    const adapter = { target: 'antigravity', location: 'global' } as const;
    const setup = runInstall({ ...adapter, syncSkill: false });
    expect(setup.exitCode, setup.lines.join('\n')).toBe(0);
    const priorTarget = kind === 'foreign' ? path.join(home, 'foreign-skill') : target;
    if (kind === 'foreign') fs.mkdirSync(priorTarget);
    fs.mkdirSync(path.dirname(skillLink), { recursive: true });
    if (kind === 'restored package') {
      openHostConfigGate({ env }).writePaths([{ path: skillLink, owner: 'core', entry: { type: 'symlink', target } }]);
      fs.renameSync(skillLink, skillLink + '.parked');
    }
    fs.symlinkSync(priorTarget, skillLink, 'dir');
    if (kind === 'restored package') {
      expect(record()?.identity).not.toBe(observeEntryIdentity(skillLink));
    } else {
      expect(record()).toBeUndefined();
    }

    const before = record();
    const preview = previewHostConfig('antigravity', NO_OVERRIDES, env, { updateMode: true });
    expect(record()).toEqual(before);
    expect(fs.readlinkSync(skillLink)).toBe(priorTarget);
    const apply = runInstall({ ...adapter, updateMode: true, transaction: fs.mkdtempSync(path.join(home, 'skill-transaction-')) });
    if (kind !== 'foreign') {
      expect(apply.exitCode, apply.lines.join('\n')).toBe(0);
      expect(preview.unplanned).toEqual([]);
      expect(preview.items).toContainEqual({ path: skillLink, selector: 'symlink', action: 'update' });
      expect(record()).toMatchObject({ owner: 'core', committed: { type: 'symlink', target }, identity: observeEntryIdentity(skillLink)! });
    } else {
      expect(preview.unplanned).toHaveLength(1);
      expect(apply.exitCode).toBe(1);
      expect(apply.lines.join('\n')).toContain('rh has no record of it');
      expect(record()).toBeUndefined();
    }
    expect(fs.readlinkSync(skillLink)).toBe(priorTarget);
  }),
);

describe('issue 698 host configuration ownership', () => {
  test('issue 698 installs and restores only the top-level TOML key', () => {
    withTempHome('repo-harness-install', (home) => {
      const filePath = path.join(home, '.codex/config.toml');
      const original = 'model = "user"\n[profiles.work]\ndefault_mode_request_user_input = false\n';
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, original);

      const install = runInstall({ target: 'codex', location: 'global' });
      expect(install.exitCode).toBe(0);
      const installed = fs.readFileSync(filePath, 'utf8');
      expect(installed).toBe(`default_mode_request_user_input = true\n${original}`);
      expect(fs.existsSync(path.join(home, '.repo-harness/configuration-restore.json'))).toBe(false);
      const ledger = () => JSON.parse(fs.readFileSync(path.join(home, '.repo-harness/config/ledger.json'), 'utf8'));
      expect(ledger().fragments.filter((entry: { file: string }) => entry.file === fs.realpathSync(filePath))).toEqual([{ file: fs.realpathSync(filePath), owner: 'core', selector: 'default_mode_request_user_input', kind: 'add', inserted: 'default_mode_request_user_input = true\n' }]);
      const recorded = ledger();
      expect(runInstall({ target: 'codex', location: 'global' }).exitCode).toBe(0);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(installed);
      expect(ledger()).toEqual(recorded);

      expect(runUninstall({ target: 'codex', location: 'global' }).exitCode).toBe(0);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(original);
    });
  });

  test('A10: install keeps an explicit user value and prints it; only the override selection replaces it, and a revert restores it', () => {
    withTempHome('repo-harness-install', (home) => {
      const filePath = path.join(home, '.codex/config.toml');
      const original = 'default_mode_request_user_input = false   # I prefer no prompts\n[profiles.work]\nmodel = "x"\n';
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, original);
      const install = runInstall({ target: 'codex', location: 'global' });
      expect(install.exitCode).toBe(0);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(original);
      expect(install.lines).toContain('[codex] kept: default_mode_request_user_input = false (your value). repo-harness skills ask plain-text numbered questions instead of request_user_input.');

      const gate = openHostConfigGate({ env: process.env });
      gate.apply([{ path: filePath, fragments: [requestUserInputFragment(original, true)!] }]);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(original.replace('false   # I prefer no prompts', 'true'));
      expect(gate.revert([filePath]).map((entry) => entry.action)).toEqual(['text_removed']);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(original);
    });
  });

  test('only an override selection replaces a user value; the dry run lists the items that the apply then writes, and writes nothing', () => {
    withTempHome('repo-harness-install', (home) => {
      const settings = path.join(home, '.claude/settings.json');
      const original = '{"statusLine":{"type":"command","command":"user-line"}}\n';
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(settings, original);
      const file = fs.realpathSync(settings);
      const ledgerPath = hostConfigPaths(process.env).ledger;
      const recorded = () => fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, 'utf8')).fragments.map((entry: { selector: string }) => entry.selector) as string[] : [];
      const preview = (overrides: typeof NO_OVERRIDES) => {
        const ledgerBefore = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath) : null;
        const settingsBefore = fs.readFileSync(settings);
        const items = previewHostConfig('claude', overrides, process.env).items;
        expect(fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath) : null).toEqual(ledgerBefore);
        expect(fs.readFileSync(settings)).toEqual(settingsBefore);
        return items;
      };

      const unselected = preview(NO_OVERRIDES);
      expect(unselected.filter((item) => item.action.startsWith('host_config_'))).toEqual([{ path: file, selector: 'statusLine', action: 'host_config_override_skipped' }]);
      expect(runInstall({ target: 'claude', location: 'global' }).exitCode).toBe(0);
      expect(JSON.parse(fs.readFileSync(settings, 'utf8')).statusLine.command).toBe('user-line');
      expect(recorded().sort()).toEqual(unselected.filter((item) => item.action === 'add').map((item) => item.selector).sort());

      const overrides = resolveOverrides([`${settings}#statusLine`], process.env);
      expect(preview(overrides)).toEqual([{ path: file, selector: 'statusLine', action: 'override' }]);
      const before = recorded();
      expect(runInstall({ target: 'claude', location: 'global', overrides }).exitCode).toBe(0);
      expect(JSON.parse(fs.readFileSync(settings, 'utf8')).statusLine).toEqual(managedStatusLine());
      expect(recorded().filter((selector) => !before.includes(selector))).toEqual(['statusLine']);
    });
  });

  test('issue 698 leaves a true top-level TOML key and false profile key unchanged', () => {
    withTempHome('repo-harness-install', (home) => {
      const filePath = path.join(home, '.codex/config.toml');
      const original = 'default_mode_request_user_input = true # user setting\n[profiles.work]\ndefault_mode_request_user_input = false\n';
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, original);
      expect(runInstall({ target: 'codex', location: 'global' }).exitCode).toBe(0);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(original);
      const ledger = JSON.parse(fs.readFileSync(path.join(home, '.repo-harness/config/ledger.json'), 'utf8'));
      expect(ledger.files[fs.realpathSync(filePath)]).toBeUndefined();
    });
  });

  for (const raw of [
    'default_mode_request_user_input = false\ndefault_mode_request_user_input = true\n',
    '"default_mode_request_user_input" = false\n',
    '[profiles.work\ndefault_mode_request_user_input = false\n',
    'text = """\ndefault_mode_request_user_input = false\n"""\ndefault_mode_request_user_input = false\n',
  ]) {
    test(`issue 698 refuses unsupported TOML before any config write: ${JSON.stringify(raw)}`, () => {
      withTempHome('repo-harness-install', (home) => {
        const filePath = path.join(home, '.codex/config.toml');
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, raw);
        expect(runInstall({ target: 'codex', location: 'global' }).exitCode).toBe(1);
        expect(fs.readFileSync(filePath, 'utf8')).toBe(raw);
        expect(fs.existsSync(path.join(home, '.codex/hooks.json'))).toBe(false);
        expect(fs.existsSync(path.join(home, '.repo-harness/configuration-restore.json'))).toBe(false);
      });
    });
  }

  test('issue 3079 names an invalid config.toml with the remedy and never quotes its text', () => {
    withTempHome('repo-harness-install', (home) => {
      const filePath = path.join(home, '.codex/config.toml');
      const raw = 'k = sk-FAKE-SECRET-12345\n';
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, raw);
      const result = runInstall({ target: 'codex', location: 'global' });
      expect(result.exitCode).toBe(1);
      expect(result.lines).toContain(`[codex] error: ${filePath}: the file is not valid TOML. Fix the TOML in that file, then run the command again`);
      expect(result.lines.join('\n')).not.toContain('sk-FAKE');
      expect(fs.readFileSync(filePath, 'utf8')).toBe(raw);
      expect(fs.existsSync(path.join(home, '.codex/hooks.json'))).toBe(false);
    });
  });

  for (const host of ['codex', 'claude'] as const) {
    for (const shape of ['file', 'directory', 'dangling'] as const) {
      test(`${host} install follows a user's ${shape} symlink, and uninstall restores the linked file`, () => {
        withTempHome('repo-harness-install', (home) => {
          const name = host === 'codex' ? 'hooks.json' : 'settings.json';
          const root = path.join(home, `.${host}`);
          const filePath = path.join(root, name);
          const outside = path.join(home, 'dotfiles');
          const linked = path.join(outside, name);
          const original = '{"theme":"user"}\n';
          fs.mkdirSync(outside);
          if (shape !== 'dangling') fs.writeFileSync(linked, original);
          if (shape === 'directory') fs.symlinkSync(outside, root);
          else {
            fs.mkdirSync(root);
            fs.symlinkSync(linked, filePath);
          }
          const linkPath = shape === 'directory' ? root : filePath;
          const link = fs.readlinkSync(linkPath);
          expect(runInstall({ target: host, location: 'global' }).exitCode).toBe(0);
          expect(fs.readlinkSync(linkPath)).toBe(link);
          expect(Object.keys(JSON.parse(fs.readFileSync(linked, 'utf8')).hooks).length).toBeGreaterThan(0);
          expect(runUninstall({ target: host, location: 'global' }).exitCode).toBe(0);
          expect(fs.readlinkSync(linkPath)).toBe(link);
          if (shape !== 'dangling') expect(fs.readFileSync(linked, 'utf8')).toBe(original);
          else expect(fs.existsSync(linked)).toBe(false);
        });
      });
    }
  }

  test('issue 698 rejects local commands and Claude target calls without touching settings', () => {
    withTempHome('repo-harness-install', (home) => {
      const repo = path.join(home, 'project');
      fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
      const victim = path.join(home, 'dotfile.json');
      const original = '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"repo-harness hook SessionStart --route default"}]}]}}\n';
      fs.writeFileSync(victim, original);
      const filePath = path.join(repo, '.claude/settings.json');
      fs.symlinkSync(victim, filePath);
      const previous = process.cwd();
      process.chdir(repo);
      try {
        const local = 'local' as Location; // Deliberately invalid runtime input.
        for (const target of ['codex', 'claude', 'both'] as const) {
          expect(runInstall({ target, location: local }).exitCode).toBe(2);
          expect(runUninstall({ target, location: local, dryRun: true }).exitCode).toBe(2);
          expect(runUninstall({ target, location: local }).exitCode).toBe(2);
        }
        expect(() => claudeTarget.install(local, {})).toThrow('--location global');
        expect(() => claudeTarget.detect(local)).toThrow('--location global');
        expect(fs.lstatSync(filePath).isSymbolicLink()).toBe(true);
        expect(fs.readFileSync(victim, 'utf8')).toBe(original);
        expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
        expect(fs.existsSync(path.join(home, '.codex'))).toBe(false);
        expect(fs.existsSync(path.join(home, '.repo-harness'))).toBe(false);
      } finally { process.chdir(previous); }
    });
  });

  test('issue 698 refuses a user hook entry that holds an rh command, and lookalike user commands are not rh\'s', () => {
    withTempHome('repo-harness-install', (home) => {
      const filePath = path.join(home, '.claude/settings.json');
      const commands = [
        'echo user-guard # see .ai/hooks/run-hook.sh docs',
        'echo .claude/hooks/run-hook.sh',
        `echo ${home}/.repo-harness/hook-shim.sh`,
        'repo-harness hook Stop --route user',
        'repo-harness hook SessionStart --route default; echo user',
        'repo=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0; export HOOK_REPO_ROOT="$repo"; echo repo-harness-hook exec repo-harness hook user',
      ];
      const managed = olderRelease(home).hook('SessionStart', 'default').command;
      expect(isRepoHarnessManagedHookCommand(managed)).toBe(true);
      expect(commands.filter((command) => isRepoHarnessManagedHookCommand(command))).toEqual([]);
      const original = JSON.stringify({ theme: 'user', hooks: { SessionStart: [{ hooks: [...commands, managed].map(command => ({ type: 'command', command })) }] } });
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, original);
      const install = runInstall({ target: 'claude', location: 'global' });
      expect(install.exitCode).toBe(1);
      expect(install.lines).toContain('[claude] error: a hook entry in SessionStart holds a repo-harness command together with other commands. Move that command into its own entry, or delete it, then run rh again');
      expect(fs.readFileSync(filePath, 'utf8')).toBe(original);
      expect(fs.existsSync(path.join(home, '.repo-harness/configuration-restore.json'))).toBe(false);
    });
  });
});

/** The Claude entries that a release from 0.38.0 onward wrote, with the paths of a package that stands apart from this one. */
function olderRelease(home: string) {
  const bundle = path.join(home, 'older-release', 'dist', 'hook-entry.js');
  fs.mkdirSync(path.dirname(bundle), { recursive: true });
  fs.writeFileSync(bundle, '');
  const exec = `exec ${shellQuote(fs.realpathSync(process.execPath))} ${shellQuote(bundle)}`;
  return {
    hook: (event: string, route: string) => ({ type: 'command', command: `: ${MANAGED_TAG}; repo=$(git rev-parse --show-toplevel 2>/dev/null) && [ -f "$repo/.ai/harness/workflow-contract.json" ] || exit 0; export HOOK_REPO_ROOT="$repo"; HOOK_HOST=claude ${exec} ${event} --route ${route}` }),
    statusLine: { type: 'command', command: `: ${MANAGED_TAG}; ${exec} statusline` },
  };
}

function writeReadyOfficialCodexPluginCli(home: string): string {
  const pluginRoot = path.join(home, '.claude', 'plugins', 'cache', 'openai-codex', 'codex', '1.0.6');
  fs.mkdirSync(path.join(pluginRoot, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(pluginRoot, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(pluginRoot, 'schemas'), { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, 'scripts', 'codex-companion.mjs'), '// fixture\n');
  fs.writeFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'codex',
    version: '1.0.6',
    author: { name: 'OpenAI' },
  }));
  fs.writeFileSync(path.join(pluginRoot, 'schemas', 'review-output.schema.json'), JSON.stringify({
    required: ['verdict', 'summary', 'findings', 'next_steps'],
    properties: {
      verdict: { enum: ['approve', 'needs-attention'] },
      findings: { items: { properties: { severity: { enum: ['critical', 'high', 'medium', 'low'] } } } },
    },
  }));
  const claude = path.join(home, 'bin', 'claude');
  fs.mkdirSync(path.dirname(claude), { recursive: true });
  fs.writeFileSync(claude, [
    '#!/bin/bash',
    'if [[ "$*" == "plugin list --json" ]]; then',
    `  printf '%s\\n' '${JSON.stringify([{ id: 'codex@openai-codex', version: '1.0.6', enabled: true, installPath: pluginRoot }])}'`,
    '  exit 0',
    'fi',
    'exit 9',
    '',
  ].join('\n'));
  fs.chmodSync(claude, 0o755);
  return claude;
}

describe('install command (Phase 1B)', () => {
  test('dry-run reports owned dangling links without changing host files', () => {
    withTempHome('repo-harness-install', (home) => {
      const ownedTarget = path.join(ROOT, 'assets/skill-commands/retired-symlink-test');
      expect(fs.existsSync(ownedTarget)).toBe(false);
      const foreignTarget = path.join(home, 'Waza', 'think');
      fs.symlinkSync(path.join(home, 'missing-volume'), path.dirname(foreignTarget));
      const roots = ['.codex', '.claude'].map((host) => path.join(home, host, 'skills'));
      for (const root of roots) {
        fs.mkdirSync(root, { recursive: true });
        fs.symlinkSync(foreignTarget, path.join(root, 'think'));
      }
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
      delete env.CODEX_SKILLS_ROOT; delete env.CLAUDE_SKILLS_ROOT;
      openHostConfigGate({ env }).writePaths(roots.map(root => ({ path: path.join(root, 'repo-harness-plan.bak'), owner: 'core', entry: { type: 'symlink', target: ownedTarget } })));
      const markerTx = path.join(home, 'tx-dangling-markers');
      fs.mkdirSync(markerTx, { recursive: true });
      withHostConfigFileTransaction(markerTx, () => {
        const gate = openHostConfigGate({ env });
        gate.recordCodegraphRetired('codex', '0.40.2', { at: '2026-12-07T10:20:00.000Z' });
        gate.recordCodegraphRetired('claude', '0.40.2', { at: '2026-12-07T10:20:01.000Z' });
      });
      fs.rmSync(markerTx, { recursive: true, force: true });
      const harness = path.join(home, '.repo-harness');
      const entriesBefore = fs.readdirSync(harness, { recursive: true }).map(String).sort();
      const ledgerBefore = fs.readFileSync(hostConfigPaths(env).ledger);
      for (const json of [false, true]) {
        const result = spawnSync(process.execPath, [CLI, 'install', '--dry-run', ...(json ? ['--json'] : [])], {
          cwd: ROOT, encoding: 'utf-8',
          env,
        });
        expect(result.status, result.stderr).toBe(0);
        for (const root of roots) {
          const link = path.join(root, 'repo-harness-plan.bak');
          if (json) expect(JSON.parse(result.stdout).removedDanglingSkillLinks).toContain(link);
          else expect(result.stdout).toContain(`would remove dangling skill symlink: ${link}`);
          const foreignLink = path.join(root, 'think');
          if (json) expect(JSON.parse(result.stdout).removedDanglingSkillLinks).not.toContain(foreignLink);
          else expect(result.stdout).not.toContain(foreignLink);
          expect(fs.readdirSync(root).sort()).toEqual(['repo-harness-plan.bak', 'think']);
          expect(fs.readlinkSync(link)).toBe(ownedTarget);
          expect(fs.readlinkSync(path.join(root, 'think'))).toBe(foreignTarget);
        }
        expect(fs.readdirSync(harness, { recursive: true }).map(String).sort()).toEqual(entriesBefore);
        expect(fs.readFileSync(hostConfigPaths(env).ledger)).toEqual(ledgerBefore);
        expect(fs.readdirSync(path.join(home, '.codex'))).toEqual(['skills']);
        expect(fs.readdirSync(path.join(home, '.claude'))).toEqual(['skills']);
      }
    });
  }, 30_000);

  test('dry-run includes proven dangling retired Pi links while keeping them excluded from skill sync adoption', () => {
    withTempHome('repo-harness-install-pi-dry-run', (home) => {
      const bin = path.join(home, 'pi-bin');
      fs.mkdirSync(bin, { recursive: true });
      writeShellExecutableFixture(home, path.join(bin, 'pi'), '#!/bin/sh\nexit 0\n');
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
      delete env.CODEX_SKILLS_ROOT; delete env.CLAUDE_SKILLS_ROOT; delete env.PI_CODING_AGENT_DIR;
      const piSkills = hostSkillRoot(home, 'pi', env);
      fs.mkdirSync(piSkills, { recursive: true });
      const shipTarget = path.join(home, 'gone', 'repo-harness-ship');
      const obsidianTarget = path.join(home, 'gone', 'obsidian-memory');
      const recreatedTarget = path.join(home, 'gone', 'colab-gpu-runner');
      const shipLink = path.join(piSkills, 'repo-harness-ship');
      const obsidianLink = path.join(piSkills, 'obsidian-memory');
      const recreatedLink = path.join(piSkills, 'colab-gpu-runner');
      const gate = openHostConfigGate({ env });
      gate.writePaths([
        { path: shipLink, owner: 'pi', entry: { type: 'symlink', target: shipTarget } },
        { path: obsidianLink, owner: 'pi', entry: { type: 'symlink', target: obsidianTarget } },
        { path: recreatedLink, owner: 'pi', entry: { type: 'symlink', target: recreatedTarget } },
      ]);
      // Recreate colab-gpu-runner with the same target (new inode): it must stay excluded from both sync and dry-run removal.
      fs.renameSync(recreatedLink, path.join(home, 'parked-recreated-link'));
      fs.symlinkSync(recreatedTarget, recreatedLink, 'dir');

      const syncPlan = planSkillSync(['pi'], env);
      for (const link of [shipLink, obsidianLink, recreatedLink]) {
        expect(syncPlan.declared.map((entry) => entry.path)).not.toContain(link);
      }
      const ledgerBefore = fs.readFileSync(hostConfigPaths(env).ledger);
      for (const json of [false, true]) {
        const result = spawnSync(process.execPath, [CLI, 'install', '--plugins', 'pi', '--dry-run', ...(json ? ['--json'] : [])], {
          cwd: home, encoding: 'utf-8', env,
        });
        expect(result.status, result.stderr).toBe(0);
        for (const expectedLink of [pathRecordKey(env, shipLink), pathRecordKey(env, obsidianLink)]) {
          if (json) expect(JSON.parse(result.stdout).removedDanglingSkillLinks).toContain(expectedLink);
          else expect(result.stdout).toContain(`would remove dangling skill symlink: ${expectedLink}`);
        }
        const recreatedKey = pathRecordKey(env, recreatedLink);
        if (json) expect(JSON.parse(result.stdout).removedDanglingSkillLinks).not.toContain(recreatedKey);
        else expect(result.stdout).not.toContain(recreatedKey);
        expect(fs.readFileSync(hostConfigPaths(env).ledger)).toEqual(ledgerBefore);
      }
    });
  }, 30_000);

  test('install and update dry runs list each retired plugin skill that the run removes', () => {
    withTempHome('repo-harness-retired-dry-run', (home) => {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
      delete env.PI_CODING_AGENT_DIR;
      const piSkills = hostSkillRoot(home, 'pi', env);
      fs.mkdirSync(piSkills, { recursive: true });
      const names = ['obsidian-memory', 'colab-gpu-runner', 'repo-harness-ship'] as const;
      const [live, edited, absent] = names.map((name) => {
        const target = path.join(home, 'packages', name);
        fs.mkdirSync(target, { recursive: true });
        const link = path.join(piSkills, name);
        openHostConfigGate({ env }).writePaths([{ path: link, owner: 'pi', entry: { type: 'symlink', target } }]);
        return link;
      }) as [string, string, string];
      fs.rmSync(edited);
      fs.mkdirSync(edited);
      fs.writeFileSync(path.join(edited, 'SKILL.md'), 'user text\n');
      fs.rmSync(absent);
      const liveKey = pathRecordKey(env, live);
      const provider = 'npm:pi-antigravity-acp-provider@0.1.23';
      const settings = path.join(home, '.pi/agent/settings.json');
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(settings, JSON.stringify({ packages: [provider] }));
      recordPiEntry(provider, env);
      const ledgerBefore = fs.readFileSync(hostConfigPaths(env).ledger);
      for (const args of [['install', '--plugins', 'architecture'], ['update', '--no-cli']]) {
        const run = (...extra: string[]) => spawnSync(process.execPath, [CLI, ...args, '--dry-run', ...extra], { cwd: home, encoding: 'utf-8', env });
        const json = run('--json');
        expect(json.status, json.stderr).toBe(0);
        expect(JSON.parse(json.stdout)).toMatchObject({ removed_plugin_skills: [liveKey], released_pi_packages: [{ source: provider, command: `pi remove ${provider}` }] });
        const text = run();
        expect(text.status, text.stderr).toBe(0);
        expect(text.stdout).toContain(`would remove the skill of a removed plugin: ${liveKey}`);
        expect(text.stdout).toContain(`run: pi remove ${provider}`);
        for (const link of [edited, absent]) expect(text.stdout).not.toContain(path.basename(link));
        expect(fs.readlinkSync(live)).toBe(path.join(home, 'packages', names[0]));
        expect(fs.readFileSync(hostConfigPaths(env).ledger)).toEqual(ledgerBefore);
      }
      // On an installed host the switch away from Pi comes first and takes out the entry, or refuses an edited one.
      recordPluginSelection(env, ['architecture', 'pi']);
      const preview = (...extra: string[]) => spawnSync(process.execPath, [CLI, 'install', '--plugins', 'architecture', '--dry-run', ...extra], { cwd: home, encoding: 'utf-8', env });
      for (const [action, line] of [['remove', 'would remove the package entry'], ['edited', 'would refuse the plugin switch']] as const) {
        if (action === 'edited') fs.writeFileSync(settings, JSON.stringify({ packages: [provider] }).replace('npm:', 'npm\\u003a'));
        const json = preview('--json');
        expect(json.status, json.stderr).toBe(0);
        expect(JSON.parse(json.stdout)).toMatchObject({ released_pi_packages: [], switched_pi_packages: [{ source: provider, action }] });
        const text = preview();
        expect(text.stdout).toContain(line);
        expect(text.stdout).not.toContain('pi remove');
      }
    });
  }, 30_000);

  test('install refuses an override that no request of the run carries before any write', () => {
    withTempHome('repo-harness-install', (home) => {
      const settings = path.join(home, '.claude/settings.json');
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(settings, '{"statusLine":{"type":"command","command":"user-line"}}\n');
      const before = fs.readdirSync(home, { recursive: true }).map(String).sort();
      const codexHook = `${path.join(home, '.codex/hooks.json')}#${hookSelector(routesForHost('codex')[0]!)}`;
      for (const args of [
        ['--override', `${settings}#nope`],
        // The Codex writers take no selection yet.
        ['--override', codexHook],
        ['--no-hooks', '--override', `${settings}#statusLine`],
        ['--override', settings],
        ['--state', '--override', `${settings}#statusLine`],
      ]) {
        const result = spawnSync(process.execPath, [CLI, 'install', ...args], { cwd: ROOT, env: { ...process.env, HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }, encoding: 'utf-8' });
        expect(result.status, args.join(' ')).not.toBe(0);
        expect(result.stderr, args.join(' ')).toContain('--override');
        expect(fs.readdirSync(home, { recursive: true }).map(String).sort()).toEqual(before);
      }
    });
  }, 60_000);

  test('install --dry-run lists the host-config items of every override and writes nothing', () => {
    withTempHome('repo-harness-install', (home) => {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
      recordPluginSelection(env, ['architecture']);
      const settings = path.join(home, '.claude/settings.json');
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(settings, '{"statusLine":{"type":"command","command":"user-line"}}\n');
      const hook = hookSelector(routesForHost('claude')[0]!);
      const before = fs.readdirSync(home, { recursive: true }).map(String).sort();
      const state = fs.readFileSync(installStateFixturePath(env));
      const result = spawnSync(process.execPath, [CLI, 'install', '--dry-run', '--json', '--target', 'claude',
        '--override', `${settings}#statusLine`, '--override', `${settings}#${hook}`], { cwd: ROOT, env, encoding: 'utf-8' });
      expect(result.status, result.stderr).toBe(0);
      const items = JSON.parse(result.stdout).host_config.items;
      expect(items).toContainEqual({ path: fs.realpathSync(settings), selector: 'statusLine', action: 'override' });
      expect(items).toContainEqual({ path: fs.realpathSync(settings), selector: hook, action: 'add' });
      expect(fs.readdirSync(home, { recursive: true }).map(String).sort()).toEqual(before);
      expect(fs.readFileSync(installStateFixturePath(env))).toEqual(state);
    });
  }, 30_000);

  test.each(Object.keys(PRE_FLOOR_HOSTS))('%s: an adapter-only install and a full install change nothing and name both upgrade commands (#4505)', (name) => {
    withTempHome('repo-harness-install', (home) => {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, BUN_INSTALL: path.join(home, '.bun'), BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
      PRE_FLOOR_HOSTS[name]!(env);
      const hooksPath = path.join(home, '.codex', 'hooks.json');
      fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
      fs.writeFileSync(hooksPath, '{"theme":"user-owned","hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"user hook"}]}]}}\n');
      const files = () => Object.fromEntries(['.repo-harness', '.codex', '.claude'].flatMap((root) => {
        const absolute = path.join(home, root);
        return fs.existsSync(absolute) ? fs.readdirSync(absolute, { recursive: true }).map(String)
          .map((file) => [path.join(root, file), fs.statSync(path.join(absolute, file)).isFile() ? fs.readFileSync(path.join(absolute, file), 'utf8') : null]) : [];
      }));
      const before = files();
      for (const args of [['install', '--target', 'codex', '--location', 'global'], ['install', '--no-cli'], ['update', '--target', 'antigravity']]) {
        const result = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, env, encoding: 'utf-8' });
        expect(result.status, args.join(' ')).not.toBe(0);
        for (const command of FLOOR_COMMANDS) expect(`${result.stdout}\n${result.stderr}`, args.join(' ')).toContain(command);
        expect(files(), args.join(' ')).toEqual(before);
      }
    });
  }, 60_000);

  for (const command of ['install', 'uninstall']) {
    for (const target of ['codex', 'claude', 'both']) {
      test(`CLI ${command} --target ${target} rejects local before any configuration read or write`, () => {
        withTempHome('repo-harness-install', (home) => {
          const repo = path.join(home, 'project');
          fs.mkdirSync(repo);
          const files = {
            '.claude/settings.json': '{"theme":"user"}\n',
            '.codex/hooks.json': '{"hooks":{}}\n',
            [path.relative(home, installStateFixturePath({ HOME: home }))]: 'invalid profile state\n',
            'project/.claude/settings.json': '{"permissions":{"allow":["user"]}}\n',
          };
          for (const [relativePath, content] of Object.entries(files)) {
            const filePath = path.join(home, relativePath);
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            fs.writeFileSync(filePath, content);
          }
          const before = fs.readdirSync(home, { recursive: true }).sort();
          const result = spawnSync(process.execPath, [CLI, command, '--target', target, '--location', 'local'], {
            cwd: repo,
            env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
            encoding: 'utf-8',
          });
          expect(result.status, result.stderr).toBe(2);
          expect(result.stderr).toContain('invalid --location "local" (expected: global)');
          expect(fs.readdirSync(home, { recursive: true }).sort()).toEqual(before);
          for (const [relativePath, content] of Object.entries(files)) {
            expect(fs.readFileSync(path.join(home, relativePath), 'utf8')).toBe(content);
          }
        });
      }, 30_000);
    }
  }

  for (const target of ['codex', 'claude', 'both']) {
    test(`CLI install --target ${target} --location global --dry-run refuses before any host write`, () => {
      withTempHome('repo-harness-install', (home) => {
        const before = fs.readdirSync(home, { recursive: true }).sort();
        const result = spawnSync(process.execPath, [CLI, 'install', '--target', target, '--location', 'global', '--dry-run'], {
          cwd: ROOT,
          env: { ...process.env, HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
          encoding: 'utf-8',
        });
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain('--dry-run cannot be combined with --location');
        expect(fs.readdirSync(home, { recursive: true }).sort()).toEqual(before);
      });
    }, 30_000);
  }

  test('codex --location global creates ~/.codex/hooks.json with 5 matcher-grouped entries', () => {
    withTempHome('repo-harness-install', (home) => {
      const result = runInstall({ target: 'codex', location: 'global' });
      expect(result.exitCode).toBe(0);
      const filePath = path.join(home, '.codex/hooks.json');
      expect(fs.existsSync(filePath)).toBe(true);
      const tomlPath = path.join(home, '.codex/config.toml');
      expect(fs.readFileSync(tomlPath, 'utf-8')).toContain('default_mode_request_user_input = true');

      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const entries = data.hooks;
      const total = Object.values(entries as Record<string, unknown[]>).flat().length;
      expect(total).toBe(4);

      expect(entries.PostToolUse).toBeUndefined();
      expect(entries.PreToolUse).toBeUndefined();
      // UserPromptSubmit has only the inbox.
      expect(entries.SessionStart.length).toBe(1);
      expect(entries.Stop.length).toBe(1);
      expect(entries.UserPromptSubmit.length).toBe(1);
      expect(entries.SubagentStart.length).toBe(1);
      expect(entries.SubagentStop).toBeUndefined();
    });
  });

  test.each(['codex', 'claude'] as const)('%s: every adapter command binds Bun and the installed bundle behind the opt-in check', (host) => {
    withTempHome('repo-harness-install', (home) => {
      expect(runInstall({ target: host, location: 'global' }).exitCode).toBe(0);
      const data = JSON.parse(
        fs.readFileSync(path.join(home, host === 'codex' ? '.codex/hooks.json' : '.claude/settings.json'), 'utf-8'),
      );
      expect(compareManagedHookProjection(data.hooks, host).status).toBe('consistent');
      for (const [event, entries] of Object.entries(data.hooks) as [string, { hooks: { command: string; timeout?: number }[] }[]][]) {
        for (const entry of entries) {
          const hook = entry.hooks[0];
          const cmd = hook.command;
          expect(cmd).toContain('git rev-parse --show-toplevel');
          expect(cmd).toContain('repo-harness-managed-hook-v1');
          const bunPath = fs.realpathSync(process.execPath);
          const entryPath = fs.realpathSync(path.join(ROOT, 'dist/hook-entry.js'));
          if (process.platform === 'win32' && host === 'codex') {
            const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;
            expect(cmd).toContain('$env:HOOK_REPO_ROOT = $repo');
            expect(cmd).toContain("Test-Path -LiteralPath (Join-Path $repo '.ai/harness/policy.json') -PathType Leaf");
            expect(cmd).toContain(`& ${psQuote(bunPath)} ${psQuote(entryPath)} ${event} --route `);
            expect(cmd).toContain(`$env:HOOK_HOST = '${host}'`);
          } else {
            expect(cmd).toContain('export HOOK_REPO_ROOT="$repo"');
            expect(cmd).toContain('[ -f "$repo/.ai/harness/policy.json" ]');
            const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
            expect(cmd).toContain(`exec ${quote(bunPath)} ${quote(entryPath)} ${event} --route `);
            expect(cmd).not.toContain('&& exit 0');
            expect(cmd).toContain(`HOOK_HOST=${host}`);
          }
          expect(cmd).not.toContain('exec repo-harness hook ');
          expect(cmd).not.toContain('command -v');
          expect(hook.timeout).toBe(30);
        }
      }
      data.hooks.SessionStart[0].hooks[0].command += ' changed';
      expect(compareManagedHookProjection(data.hooks, host).mismatches).toEqual([
        expect.objectContaining({ kind: 'field-mismatch', field: 'command', routeId: 'default' }),
      ]);
    });
  });

  test('install refuses an unresolved Bun runtime before writing host configuration', () => {
    withTempHome('repo-harness-install', (home) => {
      const before = fs.readdirSync(home, { recursive: true }).sort();
      const runtime = process.execPath;
      try {
        process.execPath = path.join(home, 'missing-bun');
        const result = runInstall({ target: 'both', location: 'global' });
        expect(result.exitCode).toBe(1);
        expect(result.lines.join('\n')).toContain('Cannot resolve managed hook Bun runtime');
        expect(fs.readdirSync(home, { recursive: true }).sort()).toEqual(before);
      } finally { process.execPath = runtime; }
    });
  });

  test('Desktop names the Bun of a separate global package, and its own Bun for its own package', () => {
    withTempHome('repo-harness-install', (home) => {
      const runtime = process.execPath;
      const name = process.platform === 'win32' ? 'bun.exe' : 'bun';
      const desktopBun = path.join(ROOT, 'bin', name);
      const userBun = path.join(home, 'user-bin', name);
      fs.mkdirSync(path.dirname(userBun));
      fs.writeFileSync(userBun, '', { mode: 0o755 });
      const separate = { HOME: home, BUN_INSTALL: path.join(home, 'global') };
      seedGlobalPackageFixture(separate, { mutable: true });
      const PATH = [path.dirname(desktopBun), path.dirname(userBun)].join(path.delimiter);
      try {
        process.execPath = userBun;
        const installed = buildManagedHooks('claude', { ...separate, PATH });
        process.execPath = desktopBun;
        expect(buildManagedHooks('claude', { ...separate, PATH })).toEqual(installed);
        expect(() => buildManagedHooks('claude', { ...separate, PATH: path.dirname(desktopBun) })).toThrow('Cannot resolve managed hook Bun runtime');
        expect(() => buildManagedHooks('claude', { HOME: home, BUN_INSTALL: path.join(home, '.bun'), PATH })).toThrow(`Bun runtime at ${desktopBun}`);
      } finally { process.execPath = runtime; }
    });
  });

  test('install refuses a missing global bundle before writing host configuration and names the repair', () => {
    withTempHome('repo-harness-install', (home) => {
      process.env.BUN_INSTALL = path.join(home, 'missing-bun');
      const globalRoot = path.join(process.env.BUN_INSTALL, 'install/global/node_modules/repo-harness');
      fs.mkdirSync(globalRoot, { recursive: true });
      const before = fs.readdirSync(home, { recursive: true }).sort();
      const result = runInstall({ target: 'both', location: 'global' });
      expect(result.exitCode).toBe(1);
      expect(result.lines.join('\n')).toContain(globalRoot);
      expect(result.lines.join('\n')).toContain('bun add -g repo-harness');
      expect(fs.readdirSync(home, { recursive: true }).sort()).toEqual(before);
    });
  });

  test('codex install is idempotent — second run returns unchanged', () => {
    withTempHome('repo-harness-install', () => {
      const first = runInstall({ target: 'codex', location: 'global' });
      expect(first.lines.some((l) => l.includes('created'))).toBe(true);

      const second = runInstall({ target: 'codex', location: 'global' });
      expect(second.exitCode).toBe(0);
      expect(second.lines.some((l) => l.includes('unchanged'))).toBe(true);
    });
  });

  test('claude --location global creates ~/.claude/settings.json with 5 hooks including PostToolBatch mail hint', () => {
    withTempHome('repo-harness-install', (home) => {
      const result = runInstall({ target: 'claude', location: 'global' });
      expect(result.exitCode).toBe(0);
      const data = JSON.parse(
        fs.readFileSync(path.join(home, '.claude/settings.json'), 'utf-8'),
      );
      const total = Object.values(data.hooks as Record<string, unknown[]>).flat().length;
      expect(total).toBe(5);
      expect(data.hooks.PreToolUse.map((entry: { matcher: string }) => entry.matcher)).toEqual(['Agent']);
      expect(data.hooks.UserPromptSubmit.length).toBe(1);
      expect(data.hooks.PostToolBatch.length).toBe(1);
      expect(data.hooks.PostToolBatch[0].matcher).toBeUndefined();
      expect(data.hooks.PostToolBatch[0].hooks[0].command).toContain('REPO_HARNESS_SEAT_MAILBOX_KEY');
      expect(data.hooks.SubagentStart).toBeUndefined();
      expect(data.hooks.SubagentStop).toBeUndefined();
      for (const [, entries] of Object.entries(data.hooks) as [string, { hooks: { command: string; timeout?: number }[] }[]][]) {
        for (const entry of entries) {
          expect(entry.hooks[0].command).toContain('HOOK_HOST=claude');
          expect(entry.hooks[0].timeout).toBe(30);
        }
      }
    });
  });

  test.each([
    // [case, statusLine before install, statusLine the user sets after install, statusLine after uninstall]
    ['none exists', undefined, undefined, undefined],
    ['the entry of an older release exists', 'older', undefined, undefined],
    ['a user status line exists', { type: 'command', command: 'my-line' }, undefined, { type: 'command', command: 'my-line' }],
    ['the user edits the installed one', undefined, { type: 'command', command: 'my-line' }, { type: 'command', command: 'my-line' }],
  ] as const)('claude statusLine when %s: install writes the tagged entry only into an empty or tagged slot, uninstall removes only a tagged one', (_name, before, edit, remaining) => {
    withTempHome('repo-harness-install', (home) => {
      const existing = before === 'older' ? olderRelease(home).statusLine : before;
      const filePath = path.join(home, '.claude/settings.json');
      const userLine = existing !== undefined && before !== 'older';
      if (existing) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, `${JSON.stringify({ statusLine: existing }, null, 2)}\n`);
      }
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      const owned = { type: 'command', command: `: repo-harness-managed-hook-v1; exec ${quote(fs.realpathSync(process.execPath))} ${quote(fs.realpathSync(path.join(ROOT, 'dist/hook-entry.js')))} statusline` };
      const pipeNote = `[claude] note: statusLine exists and is not changed. To capture Claude quota, set its command to: ${CLAUDE_STATUS_LINE_PIPE}`;
      const first = runInstall({ target: 'claude', location: 'global' });
      expect(first.exitCode).toBe(0);
      const installed = JSON.parse(fs.readFileSync(filePath, 'utf-8')).statusLine;
      if (!userLine) {
        const result = spawnSync('/bin/sh', ['-c', installed.command], {
          cwd: home, env: { ...process.env, HOME: home, PATH: '/usr/bin:/bin' }, input: '{}', encoding: 'utf8',
        });
        expect(result.status, result.stderr).toBe(0);
      }
      expect(installed).toEqual(userLine ? existing : owned);
      expect(first.lines.includes(pipeNote)).toBe(userLine);
      expect(runInstall({ target: 'claude', location: 'global' }).lines).toEqual([`[claude] unchanged: ${filePath}`, ...(userLine ? [pipeNote] : [])]);
      if (edit) {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        fs.writeFileSync(filePath, `${JSON.stringify({ ...data, statusLine: edit }, null, 2)}\n`);
        // The edited entry is the user's: a later install keeps it, and a receipt mutation of the file does not fail.
        expect(runInstall({ target: 'claude', location: 'global' }).lines).toContain(pipeNote);
      }
      // An rh status line that the user edited stays, and uninstall reports it (A9).
      const uninstall = runUninstall({ target: 'claude', location: 'global' });
      expect(uninstall.exitCode, uninstall.lines.join('\n')).toBe(edit ? 1 : 0);
      if (edit) expect(uninstall.lines).toContain(`[unresolved] ${filePath}: changed since rh wrote it; preserved: statusLine`);
      const after = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf-8')) : {};
      expect(after.statusLine).toEqual(remaining);
      expect(after.hooks).toBeUndefined();
    });
  });

  test('claude install replaces the hooks of an older release, and a route that Claude no longer has goes', () => {
    withTempHome('repo-harness-install', (home) => {
      const filePath = path.join(home, '.claude/settings.json');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(
        filePath,
        `${JSON.stringify({
          hooks: {
            UserPromptSubmit: [{ hooks: [olderRelease(home).hook('UserPromptSubmit', 'inbox')] }],
            SubagentStart: [{ hooks: [olderRelease(home).hook('SubagentStart', 'context')] }],
          },
        }, null, 2)}\n`,
      );

      const result = runInstall({ target: 'claude', location: 'global' });
      expect(result.exitCode).toBe(0);
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const total = Object.values(data.hooks as Record<string, unknown[]>).flat().length;
      expect(total).toBe(5);
      expect(data.hooks.UserPromptSubmit.length).toBe(1);
      // The adoption does not prove that rh created the event array, so it stays, empty.
      expect(data.hooks.SubagentStart).toEqual([]);
    });
  });

  test('install preserves sibling non-managed hooks (Phase 0 rtk hook claude case)', () => {
    withTempHome('repo-harness-install', (home) => {
      const filePath = path.join(home, '.claude/settings.json');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(
        filePath,
        `${JSON.stringify({
          hooks: {
            PreToolUse: [
              { hooks: [{ type: 'command', command: 'rtk hook claude' }] },
              { hooks: [{ type: 'command', command: 'echo repo-harness hook is documented' }] },
            ],
          },
        }, null, 2)}\n`,
      );
      runInstall({ target: 'claude', location: 'global' });
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const pre = data.hooks.PreToolUse as { hooks: { command: string }[] }[];
      // 2 siblings + 1 managed.
      expect(pre.length).toBe(3);
      expect(pre.slice(0, 1)).toEqual(buildManagedHooks('claude').PreToolUse);
      expect(pre[1].hooks[0].command).toBe('rtk hook claude');
      expect(pre[2].hooks[0].command).toBe('echo repo-harness hook is documented');
    });
  });

  test('uninstall removes only managed Claude entries and leaves sibling entries intact', () => {
    withTempHome('repo-harness-install', (home) => {
      const filePath = path.join(home, '.claude/settings.json');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(
        filePath,
        `${JSON.stringify({
          theme: 'dark',
          hooks: {
            UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'rtk hook claude' }] }],
          },
        }, null, 2)}\n`,
      );
      runInstall({ target: 'claude', location: 'global' });
      const beforeUninstall = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      expect(beforeUninstall.theme).toBe('dark');
      expect(beforeUninstall.hooks.UserPromptSubmit.length).toBe(2);

      const uninstall = runUninstall({ target: 'claude', location: 'global' });
      expect(uninstall.exitCode).toBe(0);
      expect(uninstall.lines).toContain(`[restored] ${filePath}: host-config ledger: rh text removed`);
      const afterUninstall = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      expect(afterUninstall.theme).toBe('dark');
      expect(afterUninstall.hooks.UserPromptSubmit).toEqual([
        { hooks: [{ type: 'command', command: 'rtk hook claude' }] },
      ]);
    });
  });

  test('install and uninstall keep private host config modes under a 0022 umask', () => {
    withTempHome('repo-harness-install', (home) => {
      const claudePath = path.join(home, '.claude/settings.json');
      const codexPath = path.join(home, '.codex/hooks.json');
      const sibling = { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'rtk hook claude' }] }] } };
      for (const filePath of [claudePath, codexPath]) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, `${JSON.stringify(sibling, null, 2)}\n`, { mode: 0o600 });
        fs.chmodSync(filePath, 0o600);
      }
      const previousUmask = process.umask(0o022);
      try {
        expect(runInstall({ target: 'both', location: 'global' }).exitCode).toBe(0);
        for (const filePath of [claudePath, codexPath]) {
          expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).hooks.PreToolUse.length).toBe(filePath === claudePath ? 2 : 1);
          expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
        }
        expect(runUninstall({ target: 'both', location: 'global' }).exitCode).toBe(0);
        for (const filePath of [claudePath, codexPath]) {
          expect(JSON.parse(fs.readFileSync(filePath, 'utf-8')).hooks).toEqual(sibling.hooks);
          expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
        }
      } finally {
        process.umask(previousUmask);
      }
    });
  });

  test('uninstall removes managed Codex entries and reverses installer TOML', () => {
    withTempHome('repo-harness-install', (home) => {
      const result = runInstall({ target: 'codex', location: 'global' });
      expect(result.exitCode).toBe(0);
      const hooksPath = path.join(home, '.codex/hooks.json');
      const tomlPath = path.join(home, '.codex/config.toml');
      expect(fs.existsSync(hooksPath)).toBe(true);
      expect(fs.existsSync(tomlPath)).toBe(true);

      const uninstall = runUninstall({ target: 'codex', location: 'global' });
      expect(uninstall.exitCode).toBe(0);
      expect(uninstall.lines).toContain(`[restored] ${hooksPath}: host-config ledger: rh created this file`);


      expect(fs.existsSync(hooksPath)).toBe(false);
      expect(fs.existsSync(tomlPath)).toBe(false);
    });
  });

  test('uninstall is idempotent when no managed entries exist', () => {
    withTempHome('repo-harness-install', () => {
      runInstall({ target: 'both', location: 'global' });
      const first = runUninstall({ target: 'both', location: 'global' });
      expect(first.exitCode).toBe(0);
      expect(first.lines.some((l) => l.includes('[restored]'))).toBe(true);

      const second = runUninstall({ target: 'both', location: 'global' });
      expect(second.exitCode).toBe(0);
      expect(second.lines.some((l) => l.includes('[restored]') || l.includes('[reverted]'))).toBe(false);
    });
  });

  test('both --location global installs to both targets', () => {
    withTempHome('repo-harness-install', (home) => {
      const result = runInstall({ target: 'both', location: 'global' });
      expect(result.exitCode).toBe(0);
      expect(fs.existsSync(path.join(home, '.codex/hooks.json'))).toBe(true);
      expect(fs.existsSync(path.join(home, '.claude/settings.json'))).toBe(true);
      // Both targets each emit at least one created/updated line
      expect(result.lines.filter((l) => l.startsWith('[codex]')).length).toBeGreaterThan(0);
      expect(result.lines.filter((l) => l.startsWith('[claude]')).length).toBeGreaterThan(0);
    });
  });

  test('CLI global install and uninstall work for both hosts', () => {
    withTempHome('repo-harness-install', (home) => {
      const install = spawnSync('bun', [CLI, 'install', '--target', 'both', '--location', 'global'], {
        cwd: ROOT,
        env: { ...process.env, HOME: home },
        encoding: 'utf-8',
      });
      expect(install.status).toBe(0);
      const claudePath = path.join(home, '.claude/settings.json');
      const codexPath = path.join(home, '.codex/hooks.json');
      expect(fs.existsSync(claudePath)).toBe(true);
      expect(fs.existsSync(codexPath)).toBe(true);

      const uninstall = spawnSync('bun', [CLI, 'uninstall', '--location', 'global'], {
        cwd: ROOT,
        env: { ...process.env, HOME: home },
        encoding: 'utf-8',
      });
      expect(uninstall.status).toBe(0);
      expect(uninstall.stdout).toContain(`[restored] ${codexPath}: host-config ledger: rh created this file`);
      expect(uninstall.stdout).toContain(`[restored] ${claudePath}: host-config ledger: rh created this file`);
      expect(fs.existsSync(claudePath)).toBe(false);
      expect(fs.existsSync(codexPath)).toBe(false);
    });
  }, 30_000);

  test('CLI install without required core surfaces fails closed and compensates adapters', () => {
    withTempHome('repo-harness-install', (home) => {
      const claude = writeReadyOfficialCodexPluginCli(home);
      const install = spawnSync(
        'bun',
        [
          CLI,
          'install',
          '--plugins',
          'architecture,cross-review,peer-runtime,platform,product',
          '--target',
          'codex',
          '--no-cli',
          '--no-sync-skill',
          '--no-external-skills',
        ],
        {
          cwd: ROOT,
          env: { ...process.env, HOME: home, REPO_HARNESS_CLAUDE_EXECUTABLE: claude },
          encoding: 'utf-8',
        },
      );
      expect(install.status).not.toBe(0);
      expect(`${install.stdout}\n${install.stderr}`).toContain('install projection is incomplete');
      expect(fs.existsSync(path.join(home, '.codex/hooks.json'))).toBe(false);
      expect(fs.existsSync(path.join(home, '.repo-harness/install-state.json'))).toBe(false);
    });
  }, 30_000);
});

describe('install native Codex delegation authority', () => {
  test('adapter-only install exposes no delegation-mode compatibility option or config write', () => {
    withTempHome('repo-harness-install', (home) => {
      const help = spawnSync('bun', [CLI, 'install', '--help'], {
        cwd: ROOT,
        env: { ...process.env, HOME: home },
        encoding: 'utf-8',
      });
      expect(help.status).toBe(0);
      expect(help.stdout).not.toContain('--configure-codegraph');
      expect(help.stdout).not.toContain('--no-codegraph');
      expect(help.status).toBe(0);
      expect(help.stdout).not.toContain('--delegation-mode');

      const install = spawnSync('bun', [CLI, 'install', '--target', 'codex', '--location', 'global'], {
        cwd: ROOT,
        env: { ...process.env, HOME: home },
        encoding: 'utf-8',
      });
      expect(install.status).toBe(0);
      expect(fs.existsSync(path.join(home, '.codex/hooks.json'))).toBe(true);
      expect(fs.existsSync(path.join(home, '.repo-harness', 'config.json'))).toBe(false);
    });
  }, 30_000);
});

describe('cloud hook adapters', () => {
  function withProfileHome(run: (env: NodeJS.ProcessEnv, rh: (...args: string[]) => SpawnSyncReturns<string>) => void) {
    withTempHome('rh-cloud-hook-adapters', home => {
      const bin = path.join(home, '.bun', 'bin');
      fs.mkdirSync(bin, { recursive: true });
      writeFakeHc(bin);
      fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'rh.cmd' : 'rh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const env: NodeJS.ProcessEnv = {
        ...process.env, HOME: home, REPO_HARNESS_HOME: path.join(home, '.repo-harness'),
        XDG_CONFIG_HOME: path.join(home, '.config'), XDG_STATE_HOME: path.join(home, '.local', 'state'),
        REPO_HARNESS_BUN_EXECUTABLE: process.execPath, REPO_HARNESS_LINK_INSTALLED_COPIES: '1',
        PATH: [bin, path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter),
      };
      for (const key of ['CLAUDE_SKILLS_ROOT', 'CODEX_SKILLS_ROOT', 'PI_CODING_AGENT_DIR']) delete env[key];
      run(env, (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: home, env, encoding: 'utf8' }));
    });
  }

  const installArgs = ['install', '--target', 'claude', '--no-cli', '--no-external-skills', '--profile'];

  test('cloud install records its profile and update adds no hook adapters', () => withProfileHome((env, rh) => {
    const install = rh(...installArgs, 'cloud');
    expect(install.status, install.stdout + install.stderr).toBe(0);
    const settings = path.join(env.HOME!, '.claude', 'settings.json');
    expect(fs.existsSync(settings)).toBe(false);
    expect(JSON.parse(fs.readFileSync(installStateFixturePath(env), 'utf8')).profile).toBe('cloud');

    const update = runTransactionalRuntimeRefresh({
      target: 'claude', env, cwd: env.HOME, updateMode: true, installCli: false, externalSkills: false,
    });
    expect(update.exitCode, update.stdout + update.stderr).toBe(0);
    expect(fs.existsSync(settings)).toBe(false);
  }));

  test('cloud install preserves an unrecorded Stop hook with a released command', () => withProfileHome((env, rh) => {
    const settings = path.join(env.HOME!, '.claude', 'settings.json');
    const hook = olderRelease(env.HOME!).hook('Stop', 'default');
    const original = `${JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] } }, null, 2)}\n`;
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(settings, original);

    const preview = rh(...installArgs, 'cloud', '--dry-run', '--json');
    expect(preview.status, preview.stdout + preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout).host_config.items).toEqual([]);

    const cloud = rh(...installArgs, 'cloud');
    expect(cloud.status, cloud.stdout + cloud.stderr).toBe(0);
    expect(fs.readFileSync(settings, 'utf8')).toBe(original);
    const update = runTransactionalRuntimeRefresh({
      target: 'claude', env, cwd: env.HOME, updateMode: true, installCli: false, externalSkills: false,
    });
    expect(update.exitCode, update.stdout + update.stderr).toBe(0);
    expect(fs.readFileSync(settings, 'utf8')).toBe(original);
    expect(openHostConfigGate({ env }).recorded(settings)).toEqual([]);
  }));

  test('cloud switch preserves released Claude entries adopted during a Codex-only install', () => withProfileHome((env, rh) => {
    const settings = path.join(env.HOME!, '.claude', 'settings.json');
    const { hook: released, statusLine } = olderRelease(env.HOME!);
    const hook = released('Stop', 'default');
    const original = `${JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] }, statusLine }, null, 2)}\n`;
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(settings, original);

    const local = rh('install', '--target', 'codex', '--profile', 'local', '--no-cli', '--no-plugins', '--no-external-skills');
    expect(local.status, local.stdout + local.stderr).toBe(0);
    expect(openHostConfigGate({ env }).recorded(settings).map(({ selector, inserted, preimage }) => [selector, inserted === preimage]))
      .toEqual([['hooks.Stop[default]', true], ['statusLine', true]]);

    const cloud = rh(...installArgs, 'cloud');
    expect(cloud.status, cloud.stdout + cloud.stderr).toBe(0);
    expect(fs.readFileSync(settings, 'utf8')).toBe(original);
  }));

  test('cloud previews and apply report intact hook removal alongside a kept edited status line', () => withProfileHome((env, rh) => {
    const settings = path.join(env.HOME!, '.claude', 'settings.json');
    const stop = 'hooks.Stop[default]';
    const gate = openHostConfigGate({ env });
    gate.apply([{ path: settings, fragments: [
      { owner: 'core', selector: stop, kind: 'add', strategy: jsonFragment, value: buildManagedHooks('claude', env).Stop![0] },
      { owner: 'core', selector: 'statusLine', kind: 'add', strategy: jsonFragment, value: managedStatusLine(env) },
    ] }]);
    const installed = fs.readFileSync(settings, 'utf8');
    const edit = jsonFragment.apply(installed, 'statusLine', { type: 'command', command: 'echo custom status' });
    const before = installed.slice(0, edit.at) + edit.inserted + installed.slice(edit.at + edit.removed.length);
    fs.writeFileSync(settings, before);

    recordPluginSelection(env, [], [], 'cloud');
    for (const args of [[...installArgs, 'cloud'], ['update', '--target', 'claude']]) {
      const preview = rh(...args, '--dry-run', '--json');
      expect(preview.status, preview.stdout + preview.stderr).toBe(0);
      expect(JSON.parse(preview.stdout).host_config.items).toEqual(expect.arrayContaining([
        { path: settings, selector: 'statusLine', action: 'host_config_user_value_kept' },
        { path: settings, selector: stop, action: 'remove' },
      ]));
    }
    expect(fs.readFileSync(settings, 'utf8')).toBe(before);
    const update = runTransactionalRuntimeRefresh({
      target: 'claude', env, cwd: env.HOME, updateMode: true, installCli: false, syncSkill: false, externalSkills: false,
    });
    expect(update.exitCode, update.stdout + update.stderr).toBe(0);
    const retirement = update.steps.find(step => step.step === 'retire Claude hook adapters');
    expect(retirement?.detail).toContain(`reverted entries: ${stop}`);
    expect(retirement?.detail).toContain('kept user entries: statusLine');
    expect(JSON.parse(fs.readFileSync(settings, 'utf8'))).toEqual({ statusLine: { type: 'command', command: 'echo custom status' } });
  }));

  test('Antigravity install dry-run refuses the cloud profile', () => withProfileHome((env, rh) => {
    recordPluginSelection(env, [], [], 'cloud');
    const preview = rh('install', '--target', 'antigravity', '--dry-run', '--json');
    expect(preview.status).not.toBe(0);
    expect(preview.stderr).toContain('The cloud profile has no hook adapters.');
    expect(fs.existsSync(path.join(env.HOME!, '.gemini', 'config', 'hooks.json'))).toBe(false);
  }));

  test.skipIf(process.platform === 'win32')('cloud updates refresh recorded Antigravity rules and skills with hooks off', () => withProfileHome((env, rh) => {
    const local = rh('install', '--target', 'antigravity');
    expect(local.status, local.stdout + local.stderr).toBe(0);
    const config = path.join(env.HOME!, '.gemini', 'config');
    const hooks = path.join(config, 'hooks.json');
    const rules = path.join(config, 'AGENTS.md');
    const skill = path.join(config, 'skills', 'repo-harness-check');
    fs.unlinkSync(hooks);
    recordPluginSelection(env, [], [], 'cloud');

    for (const refresh of [
      () => runTransactionalRuntimeRefresh({ env, cwd: env.HOME, updateMode: true, installCli: false, reportLanguage: 'en', externalSkills: false }),
      () => {
        const result = rh('update', '--target', 'antigravity', '--no-hooks', '--report-language', 'en');
        return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
      },
    ]) {
      fs.unlinkSync(rules);
      fs.unlinkSync(skill);
      const result = refresh();
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      expect(fs.existsSync(hooks)).toBe(false);
      expect(fs.readFileSync(rules, 'utf8')).toContain('<!-- BEGIN: repo-harness global-working-rules -->');
      expect(fs.lstatSync(skill).isSymbolicLink()).toBe(true);
    }
  }), 60_000);

  test('switching to cloud removes ledger-owned Claude adapters and preserves system and unowned hooks', () => withProfileHome((env, rh) => {
    const home = env.HOME!;
    const settings = path.join(home, '.claude', 'settings.json');
    const launcher = path.join(home, '.claude', 'launcher-settings.json');
    const system = {
      Stop: [{ hooks: [{ type: 'command', command: '/system/stop-hook-git-check.sh' }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: '/system/reply-reminder.sh' }] }],
    };
    const systemSettings = JSON.stringify({ hooks: system });
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(launcher, systemSettings);
    fs.writeFileSync(settings, JSON.stringify({ theme: 'dark', hooks: system }, null, 2));
    const local = rh(...installArgs, 'local', '--no-plugins');
    expect(local.status, local.stdout + local.stderr).toBe(0);
    const installed = fs.readFileSync(settings, 'utf8');
    expect(compareManagedHookProjection(JSON.parse(installed).hooks, 'claude', env).status).toBe('consistent');
    const unowned = { hooks: [{ type: 'command', command: `: ${MANAGED_TAG}; repo-harness-hook Stop --route user-owned` }] };
    const stop = jsonFragment.locate(installed, hookSelector({ event: 'Stop', routeId: 'default' }))!;
    fs.writeFileSync(settings, `${installed.slice(0, stop.end)},${JSON.stringify(unowned)}${installed.slice(stop.end)}`);

    const cloud = rh(...installArgs, 'cloud');
    expect(cloud.status, cloud.stdout + cloud.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(settings, 'utf8'))).toEqual({
      theme: 'dark', hooks: { ...system, Stop: [unowned, ...system.Stop] },
    });
    expect(fs.readFileSync(launcher, 'utf8')).toBe(systemSettings);
    expect(openHostConfigGate({ env }).recorded(settings)).toEqual([]);
  }));

  for (const malformed of ['settings', 'ledger'] as const) {
    test(`cloud switch leaves the local install untouched when ${malformed} is malformed`, () => withProfileHome((env, rh) => {
      recordPluginSelection(env, []);
      const home = env.HOME!;
      const settings = path.join(home, '.claude', 'settings.json');
      const ledger = hostConfigPaths(env).ledger;
      openHostConfigGate({ env }).apply([{ path: settings, fragments: [{
        owner: 'core', selector: 'hooks.Stop[default]', kind: 'add', strategy: jsonFragment,
        value: buildManagedHooks('claude', env).Stop![0],
      }] }]);
      const invalidPath = malformed === 'ledger' ? ledger : settings;
      fs.writeFileSync(invalidPath, '{ malformed');
      const files = [settings, ledger, installStateFixturePath(env)];
      const before = files.map(file => fs.readFileSync(file));

      const cloud = rh(...installArgs, 'cloud');
      expect(cloud.status).not.toBe(0);
      expect(cloud.stderr).toContain(invalidPath);
      expect(files.map(file => fs.readFileSync(file))).toEqual(before);
    }));
  }

  test('switching back to local installs the Claude projection', () => withProfileHome((env, rh) => {
    recordPluginSelection(env, ['architecture', 'product'], ['architecture', 'product'], 'cloud');
    const local = rh(...installArgs, 'local', '--no-plugins');
    expect(local.status, local.stdout + local.stderr).toBe(0);
    const settings = JSON.parse(fs.readFileSync(path.join(env.HOME!, '.claude', 'settings.json'), 'utf8'));
    expect(compareManagedHookProjection(settings.hooks, 'claude', env).status).toBe('consistent');
    expect(JSON.parse(fs.readFileSync(installStateFixturePath(env), 'utf8'))).toMatchObject({
      profile: 'local', previous: { profile: 'cloud' },
    });
  }));
});

describe('managed-first hook order', () => {
  for (const host of ['codex', 'claude'] as const) {
    const relative = host === 'codex' ? '.codex/hooks.json' : '.claude/settings.json';
    test(`${host}: keep managed blocks where they are, preserve duplicate and empty user blocks, then rerun without writes or notice`, () => {
      withTempHome('repo-harness-install', home => {
        const file = path.join(home, relative);
        const managed = buildManagedHooks(host);
        const user = { matcher: 'custom', metadata: { keep: true }, hooks: [
          { type: 'command', command: 'echo same', timeout: 9, statusMessage: 'User guard' },
          { type: 'command', command: 'echo same', timeout: 9, statusMessage: 'User guard' },
        ] };
        const empty = { matcher: 'empty', hooks: [], label: 'Keep user empty block' };
        // A text edit never moves an entry: managed entries of an earlier install keep their place.
        const hooks = { ...managed, SessionStart: [user, user, ...managed.SessionStart],
          PreToolUse: [empty, ...(managed.PreToolUse ?? [])], UserEvent: [empty, user], EmptyUserEvent: [] };
        const original = JSON.stringify({ theme: 'user', hooks });
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, original);
        const result = runInstall({ target: host, location: 'global' });
        expect(result.exitCode).toBe(0);
        const installed = fs.readFileSync(file, 'utf8');
        const after = JSON.parse(installed);
        expect(after.theme).toBe('user');
        expect(after.hooks.SessionStart).toEqual([user, user, ...managed.SessionStart]);
        expect(after.hooks.PreToolUse).toEqual([empty, ...(managed.PreToolUse ?? [])]);
        expect(after.hooks.UserEvent).toEqual([empty, user]);
        expect(after.hooks.EmptyUserEvent).toEqual([]);
        // The source objects must also keep their commands and metadata.
        expect(JSON.stringify({ theme: 'user', hooks })).toBe(original);
        // The managed entries were already in place, so the hook file is not written and Codex asks for no review.
        expect(result.lines.join('\n').includes('enter /hooks')).toBe(false);
        const rerun = runInstall({ target: host, location: 'global' });
        expect(rerun.exitCode).toBe(0);
        expect(rerun.lines.every(line => line.includes('unchanged:'))).toBe(true);
        expect(fs.readFileSync(file, 'utf8')).toBe(installed);
      });
    });

    for (const withUsers of [false, true]) {
      test(`${host}: fresh install ${withUsers ? 'with existing user hooks' : 'without user hooks'} puts managed blocks first`, () => {
        withTempHome('repo-harness-install', home => {
          const file = path.join(home, relative);
          const user = { matcher: 'custom', hooks: [{ type: 'command', command: 'echo fresh user', timeout: 3 }] };
          if (withUsers) {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify({ hooks: { SessionStart: [user], UserEvent: [{ hooks: [] }] } }));
          }
          const result = runInstall({ target: host, location: 'global' });
          expect(result.exitCode).toBe(0);
          const after = JSON.parse(fs.readFileSync(file, 'utf8'));
          // Every Codex created or updated write prints the /hooks review step; Claude prints none.
          expect(result.lines.some(line => line.includes('enter /hooks'))).toBe(host === 'codex');
          if (withUsers) {
            expect(after.hooks.SessionStart).toEqual([...buildManagedHooks(host).SessionStart, user]);
            expect(after.hooks.UserEvent).toEqual([{ hooks: [] }]);
          } else {
            expect(after.hooks.SessionStart).toEqual(buildManagedHooks(host).SessionStart);
          }
        });
      });
    }
  }
});

describe('Windows native hook rendering (#3939)', () => {
  test('Antigravity installs the win32 hook projection and recognizes it for uninstall', () => {
    withTempHome('rh-win32-antigravity', (home) => {
      const hooksPath = path.join(home, '.gemini', 'config', 'hooks.json');
      const userHooks = { personal: { SessionStart: [{ command: 'echo personal' }] } };
      fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
      fs.writeFileSync(hooksPath, JSON.stringify(userHooks));

      const options = { target: 'antigravity', location: 'global' } as const;
      const install = runInstall({ ...options, platform: 'win32', syncSkill: false });
      expect(install.exitCode, install.lines.join('\n')).toBe(0);
      const installed = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      expect(installed.personal).toEqual(userHooks.personal);
      const group = installed['repo-harness'];
      const commands = antigravityHookCommands(group).map(({ command }) => command);
      expect(commands[0]).toStartWith('>NUL echo repo-harness-managed-hook-v1 & set "HOOK_HOST=antigravity" && ');
      expect(group).toEqual(buildAntigravityHooks(process.env, 'win32'));
      expect(commands.sort()).toEqual(routesForHost('antigravity').map(route =>
        buildHookCommand(route, 'antigravity', process.env, 'win32')).sort());

      const uninstall = runUserUninstall({ target: options.target, dryRun: true });
      expect(uninstall.exitCode, uninstall.lines.join('\n')).toBe(0);
      expect(uninstall.items).toContainEqual(expect.objectContaining({ path: hooksPath, action: 'reverted' }));
    });
  });

  test('Codex renders PowerShell on win32, Claude keeps Git Bash POSIX sh, and POSIX output stays unchanged', () => {
    withTempHome('rh-win32-claude-codex', (home) => {
      const codexInstall = runInstall({ target: 'codex', location: 'global', platform: 'win32' });
      expect(codexInstall.exitCode, codexInstall.lines.join('\n')).toBe(0);
      const codexPath = path.join(home, '.codex', 'hooks.json');
      const codexHooks = JSON.parse(fs.readFileSync(codexPath, 'utf8')).hooks;
      expect(compareManagedHookProjection(codexHooks, 'codex', process.env, 'win32').status).toBe('consistent');
      const codexCmds = Object.values(codexHooks as Record<string, { hooks: { command: string }[] }[]>).flat().map((e) => e.hooks[0]!.command);
      expect(codexCmds).toHaveLength(4);
      for (const cmd of codexCmds) {
        const prefix = cmd.endsWith(' UserPromptSubmit --route inbox; exit $LASTEXITCODE')
          ? '<# repo-harness-managed-hook-v1 #> if (-not $env:REPO_HARNESS_SEAT -and -not $env:REPO_HARNESS_SEAT_MAILBOX_KEY) { exit 0 }; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $repo = (git '
          : '<# repo-harness-managed-hook-v1 #> [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $repo = (git ';
        expect(cmd.startsWith(prefix)).toBe(true);
        // PowerShell -Command reports Bun's exit 2 as 1 unless the command returns it.
        expect(cmd).toMatch(/ --route [a-z-]+; exit \$LASTEXITCODE$/);
        expect(cmd).toContain("$env:HOOK_HOST = 'codex'");
        expect(cmd).not.toContain('export HOOK_REPO_ROOT');
        expect(cmd).not.toContain('/dev/null');
        expect(isRepoHarnessManagedHookCommand(cmd)).toBe(true);
      }
      expect(runInstall({ target: 'codex', location: 'global', platform: 'win32' }).lines).toContain(`[codex] unchanged: ${codexPath}`);
      // A typographic apostrophe is a PowerShell quote too, so it is doubled in the bundle path.
      const quoteEnv = { HOME: home, BUN_INSTALL: path.join(home, 'Dev\u2019s Tools', '.bun') };
      seedGlobalPackageFixture(quoteEnv, { mutable: true });
      expect(buildHookCommand(routesForHost('codex')[0]!, 'codex', quoteEnv, 'win32')).toContain(`'${path.join(home, 'Dev\u2019\u2019s Tools', '.bun')}`);
      expect(runUninstall({ target: 'codex', location: 'global' }).exitCode).toBe(0);
      expect(fs.existsSync(codexPath)).toBe(false);

      // Unproved PowerShell-tagged entries that no record covers fail closed in the hook adoption (I1).
      fs.mkdirSync(path.dirname(codexPath), { recursive: true });
      fs.writeFileSync(codexPath, JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: '<# repo-harness-managed-hook-v1 #> evil PreToolUse --route edit', timeout: 30 }] }] },
      }));
      const [planned] = planReleasedHookAdoption(process.env, [codexPath]);
      expect(planned?.adoption.externalChange).toBe(true);
      expect(planned?.adoption.fragments[0]).toMatchObject({ selector: 'hooks.PreToolUse[edit]', inserted: '' });

      // Claude on Windows keeps POSIX sh (Git Bash); POSIX rendering for both hosts is unchanged.
      const claudeInstall = runInstall({ target: 'claude', location: 'global', platform: 'win32' });
      expect(claudeInstall.exitCode, claudeInstall.lines.join('\n')).toBe(0);
      const claudeHooks = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).hooks;
      expect(compareManagedHookProjection(claudeHooks, 'claude', process.env, 'win32').status).toBe('consistent');
      const route = routesForHost('codex')[0]!;
      expect(buildHookCommand(route, 'codex', process.env, 'darwin')).toMatch(/^: repo-harness-managed-hook-v1; repo=\$\(git rev-parse --show-toplevel 2>\/dev\/null\) && \{ \[ -f "\$repo\/\.ai\/harness\/policy\.json" \] \|\| \[ -f "\$repo\/\.ai\/harness\/workflow-contract\.json" \]; \} \|\| exit 0; export HOOK_REPO_ROOT="\$repo"; HOOK_HOST=codex exec '/);
      expect(buildHookCommand(routesForHost('claude')[0]!, 'claude', process.env, 'win32')).toBe(
        buildHookCommand(routesForHost('claude')[0]!, 'claude', process.env, 'darwin'),
      );
    });
  });

  test('a Windows host without a ledger fails closed on PowerShell Codex hooks and adopts Git Bash Claude hooks', () => {
    withTempHome('rh-win32-no-ledger-codex', (home) => {
      const codexPath = path.join(home, '.codex', 'hooks.json');
      fs.mkdirSync(path.dirname(codexPath), { recursive: true });
      const codexOriginal = `${JSON.stringify({ hooks: buildManagedHooks('codex', process.env, 'win32') }, null, 2)}\n`;
      fs.writeFileSync(codexPath, codexOriginal);
      expect(fs.existsSync(hostConfigPaths(process.env).ledger)).toBe(false);

      const [plannedCodex] = planReleasedHookAdoption(process.env, [codexPath]);
      expect(plannedCodex?.adoption.externalChange).toBe(true);
      const codexInbox = plannedCodex?.adoption.fragments.find((fragment) => fragment.selector === 'hooks.UserPromptSubmit[inbox]');
      expect(codexInbox).toMatchObject({ inserted: '' });
      expect(codexInbox?.preimage).toBeUndefined();
      expect(plannedCodex?.adoption.fragments.every((fragment) => fragment.inserted === '' && fragment.preimage === undefined)).toBe(true);

      const codexInstall = runInstall({ target: 'codex', location: 'global', platform: 'win32' });
      expect(codexInstall.exitCode).not.toBe(0);
      expect(fs.readFileSync(codexPath, 'utf8')).toBe(codexOriginal);
      const codexLedger = readLedger(hostConfigPaths(process.env));
      const codexKey = Object.keys(codexLedger.files).find((file) => file.endsWith(path.join('.codex', 'hooks.json')));
      expect(codexKey).toBeDefined();
      expect(codexLedger.files[codexKey!]?.external_change).toBe(true);
      expect(codexLedger.fragments.filter((fragment) => fragment.file === codexKey).every((fragment) => fragment.inserted === '')).toBe(true);
    });

    withTempHome('rh-win32-no-ledger-claude', (home) => {
      const claudePath = path.join(home, '.claude', 'settings.json');
      fs.mkdirSync(path.dirname(claudePath), { recursive: true });
      const claudeOriginal = `${JSON.stringify({ hooks: buildManagedHooks('claude', process.env, 'win32') }, null, 2)}\n`;
      fs.writeFileSync(claudePath, claudeOriginal);
      expect(fs.existsSync(hostConfigPaths(process.env).ledger)).toBe(false);

      const [plannedClaude] = planReleasedHookAdoption(process.env, [claudePath]);
      expect(plannedClaude?.adoption.externalChange).toBe(false);
      for (const selector of ['hooks.PreToolUse[subagent]', 'hooks.UserPromptSubmit[inbox]']) {
        const fragment = plannedClaude?.adoption.fragments.find((entry) => entry.selector === selector);
        expect(fragment?.inserted.length).toBeGreaterThan(0);
        expect(fragment?.preimage).toBeDefined();
      }

      const claudeInstall = runInstall({ target: 'claude', location: 'global', platform: 'win32' });
      expect(claudeInstall.exitCode, claudeInstall.lines.join('\n')).toBe(0);
      const afterClaude = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
      expect(compareManagedHookProjection(afterClaude.hooks, 'claude', process.env, 'win32').status).toBe('consistent');
      const claudeLedger = readLedger(hostConfigPaths(process.env));
      const claudeKey = Object.keys(claudeLedger.files).find((file) => file.endsWith(path.join('.claude', 'settings.json')));
      expect(claudeKey).toBeDefined();
      expect(claudeLedger.files[claudeKey!]?.external_change).not.toBe(true);
      for (const selector of ['hooks.PreToolUse[subagent]', 'hooks.UserPromptSubmit[inbox]']) {
        const recorded = claudeLedger.fragments.find((fragment) => fragment.file === claudeKey && fragment.selector === selector);
        expect(recorded?.inserted.length).toBeGreaterThan(0);
      }

      const secondClaude = runInstall({ target: 'claude', location: 'global', platform: 'win32' });
      expect(secondClaude.exitCode, secondClaude.lines.join('\n')).toBe(0);
      expect(secondClaude.lines).toContain(`[claude] unchanged: ${claudePath}`);
    });
  });
});
