import { describe, expect, test } from 'bun:test';
import { tmpWorkspace } from '../helpers/repo-fixture';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { ROUTES } from '../../src/cli/hook/route-registry';
import { projectSetupSnapshot, type SetupRawSkillRoot } from '../../src/core/setup/projection';
import { decodeSetupSnapshot } from '../../src/core/setup/decode';
import { groupOtherSkills, type SetupHost, type SetupSnapshotV3 } from '../../src/core/setup/types';
import type { AgentRuntimeProbeV1 } from '../../src/core/board/seats-dispatch/agents-settings';
import {
  AGENT_RUNTIME_PROBE_ARGV,
  SETUP_CHILD_ARGV,
  SETUP_TIMEOUT_MS,
  collectSetupSnapshot,
  runSetupProcess,
  startSetupCollector,
  type SetupProcessResult,
  type SetupProcessRunner,
} from '../../src/effects/setup/collector';
import { SETUP_FLEET_SOURCE_DIR, readFleetRoles, readHostSkillRoots } from '../../src/cli/commands/setup-snapshot';
import { HOOK_EVENT_TELEMETRY_PATH, HOOK_EVENT_TELEMETRY_PROTOCOL } from '../../src/cli/hook/event-telemetry';
import { appendSegmentedLog } from '../../src/effects/segmented-log';
import { readHookUsage, readTailLines } from '../../src/effects/setup/hook-usage';
import { FAILURE_LOG_FILE } from '../../src/effects/state/state-policy';
import { parseSkillSurfaceCatalog } from '../../src/core/skill-surface/catalog';
import { probeAgentRuntimes, registryRuntimes } from '../../src/effects/setup/agent-runtime-probe';
import { agyProbeEnvOverlay } from '../../src/effects/board/seats-catalog';
import { agyCatalogScript } from '../helpers/agy-cli-fixture';
import { recordPluginSelection } from '../helpers/install-ownership';

function snapshot(collectedAt: string, roots: readonly SetupRawSkillRoot[] = []): SetupSnapshotV3 {
  return projectSetupSnapshot({
    collected_at: collectedAt, setup_status: 'ok', summary: { ok: 1, warn: 0, fail: 0, na: 0, needs_agent: 0 },
    checks: [{ id: 'doctor.cli-version', title: 'repo-harness CLI version', status: 'ok', detail: '0.21.1' }],
    check_commands: new Map(), adapters: [], cli_versions: {}, skill_rows: [], skill_catalog: roots.length ? new Map() : null, skill_roots: roots, native_tools: { codex_plugin_declarations:null, antigravity_plugins:null, claude_plugins: null, claude_mcp: null, codex_mcp: null, pi_mcp: null, antigravity_mcp: null }, install_selection: null,
    routes: ROUTES, fleet_roles: [], fleet_hosts: null, hook_usage: null,
  });
}

test('skill-root observation preserves independently unknown native overrides', () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-skill-roots-'));
  try {
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
    mkdirSync(join(home, '.codex', 'skills'), { recursive: true });
    expect(readHostSkillRoots({ HOME: home, CLAUDE_CONFIG_DIR: join(home, 'custom-claude'), CODEX_HOME: join(home, 'custom-codex'), PI_CODING_AGENT_DIR: 'relative' }, false))
      .toEqual([{ host: 'claude', entries: null }, { host: 'codex', entries: null }, { host: 'pi', entries: null }, { host: 'antigravity', entries: null }]);
    expect(readHostSkillRoots({ HOME: home, PI_CODING_AGENT_DIR: 'relative' }, false))
      .toEqual([{ host: 'claude', entries: [] }, { host: 'codex', entries: [] }, { host: 'pi', entries: null }, { host: 'antigravity', entries: null }]);
    const custom = join(home, 'custom-pi');
    mkdirSync(join(home, '.pi', 'agent', 'skills', 'standard-skill'), { recursive: true });
    mkdirSync(join(custom, 'skills', 'private-profile-skill'), { recursive: true });
    const standard = readHostSkillRoots({ HOME: home }, false);
    expect(standard.find(row => row.host === 'pi')?.entries).toEqual([{ name: 'standard-skill', source: 'host_directory' }]);
    const overridden = readHostSkillRoots({ HOME: home, PI_CODING_AGENT_DIR: custom }, false);
    expect(overridden).toEqual([{ host: 'claude', entries: [] }, { host: 'codex', entries: [] }, { host: 'pi', entries: null }, { host: 'antigravity', entries: null }]);
    expect(JSON.stringify(overridden)).not.toContain('private-profile-skill');
  } finally { rmSync(home, { recursive: true, force: true }); }
});


test('staged links identify only the fixed same-name target; host directories remain distinct and unknown stays unknown', () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-staged-skill-'));
  try {
    const staged = join(home, '.agents', 'skills');
    const claude = join(home, '.claude', 'skills');
    const codex = join(home, '.codex', 'skills');
    const pi = join(home, '.pi', 'agent', 'skills');
    const outside = join(home, 'private-outside');
    for (const path of [join(staged, 'shared'), join(staged, 'different'), claude, codex, join(pi, 'shared'), outside]) mkdirSync(path, { recursive: true });
    const link = (target: string, path: string) => symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
    link(join(staged, 'shared'), join(claude, 'shared'));
    link(process.platform === 'win32' ? join(staged, 'shared') : relative(codex, join(staged, 'shared')), join(codex, 'shared'));
    link(join(staged, 'different'), join(claude, 'wrong-name'));
    link(outside, join(claude, 'outside'));
    mkdirSync(join(staged, 'missing'));
    link(join(staged, 'missing'), join(claude, 'missing'));
    rmSync(join(staged, 'missing'), { recursive: true });
    const inspected: string[] = [];
    const roots = readHostSkillRoots({ HOME: home }, false, path => {
      inspected.push(path);
      return lstatSync(path, { bigint: true });
    });
    const observed = snapshot('2026-12-21T00:00:00.000Z', roots);
    expect(decodeSetupSnapshot(observed)).toEqual(observed);
    expect(observed.skill_roots[0].other_skills).toEqual([
      { name: 'missing', source: 'unknown' }, { name: 'outside', source: 'unknown' },
      { name: 'shared', source: 'shared_staged' }, { name: 'wrong-name', source: 'unknown' },
    ]);
    expect(observed.skill_roots[1].other_skills).toEqual([{ name: 'shared', source: 'shared_staged' }]);
    expect(observed.skill_roots[2].other_skills).toEqual([{ name: 'shared', source: 'host_directory' }]);
    const groups = groupOtherSkills(observed.skill_roots);
    expect(groups.staged).toEqual([{ name: 'shared', hosts: ['claude', 'codex'] }]);
    expect(groups.hosts.find(row => row.host === 'pi')?.other_skills).toEqual([{ name: 'shared', source: 'host_directory' }]);
    expect(inspected).not.toContain(outside);
    expect(inspected).not.toContain(join(staged, 'different'));
    expect(JSON.stringify(observed)).not.toContain(home);
    // A linked host root is not an inspectable standard root.
    rmSync(pi, { recursive: true, force: true });
    link(outside, pi);
    expect(readHostSkillRoots({ HOME: home }, false)[2].entries).toBeNull();
    renameSync(staged, staged + '-old');
    link(outside, staged);
    inspected.length = 0;
    const unknownStage = readHostSkillRoots({ HOME: home }, false, path => {
      inspected.push(path);
      return lstatSync(path, { bigint: true });
    });
    expect(unknownStage[0].entries?.find(entry => entry.name === 'shared')?.source).toBe('unknown');
    expect(inspected).not.toContain(join(staged, 'shared'));

  } finally { rmSync(home, { recursive: true, force: true }); }
});

for (const drift of ['target', 'root'] as const) test(`a staging ${drift} changed between host observations invalidates every same-name link`, () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-staged-drift-'));
  try {
    const staged = join(home, '.agents', 'skills', 'shared');
    const claude = join(home, '.claude', 'skills');
    const codex = join(home, '.codex', 'skills');
    for (const path of [staged, claude, codex]) mkdirSync(path, { recursive: true });
    for (const root of [claude, codex]) symlinkSync(staged, join(root, 'shared'), process.platform === 'win32' ? 'junction' : 'dir');
    let firstSeen = false, changed = false;
    const roots = readHostSkillRoots({ HOME: home }, false, path => {
      if (path === staged) {
        if (firstSeen && !changed) {
          const moved = drift === 'root' ? join(home, '.agents', 'skills') : staged;
          renameSync(moved, moved + '-previous');
          mkdirSync(staged, { recursive: true });
          changed = true;
        }
        firstSeen = true;
      }
      return lstatSync(path, { bigint: true });
    });
    expect(changed).toBe(true);
    expect(roots[0].entries).toEqual([{ name: 'shared', source: 'unknown' }]);
    expect(roots[1].entries).toEqual([{ name: 'shared', source: 'unknown' }]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

const ok = (value: unknown): SetupProcessResult => ({ ok: true, stdout: `${JSON.stringify(value)}\n` });

async function until(condition: () => boolean, limit_ms = 2_500): Promise<void> {
  for (let attempt = 0; attempt < limit_ms / 5 && !condition(); attempt++) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe('setup collector', () => {
  test('runs the constant child argv with a 90 second deadline and no update checks', async () => {
    const seen: { argv: readonly string[]; timeout: number; env: NodeJS.ProcessEnv }[] = [];
    const run: SetupProcessRunner = async (argv, options) => { seen.push({ argv, timeout: options.timeout_ms, env: options.env }); return ok(snapshot('2026-10-10T00:00:00.000Z')); };
    const outcome = await collectSetupSnapshot({ run_process: run, env: { HOME: '/nowhere', REPO_HARNESS_CHECK_UPDATES: '1' }, signal: new AbortController().signal });
    expect(outcome.ok).toBe(true);
    expect(SETUP_TIMEOUT_MS).toBe(90_000);
    expect(seen[0]!.argv).toBe(SETUP_CHILD_ARGV);
    expect(SETUP_CHILD_ARGV).toEqual([join(import.meta.dir, '../../src/cli/commands/setup-check-child.ts')]);
    expect(seen[0]!.timeout).toBe(90_000);
    expect(seen[0]!.env.REPO_HARNESS_CHECK_UPDATES).toBeUndefined();
  });

  test('a deadline sends SIGTERM first, then kills the child and every process it spawned', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'repo-harness-setup-timeout-'));
    try {
      const pidFile = join(dir, 'grandchild.pid');
      const termFile = join(dir, 'term-received');
      const script = join(dir, 'hang.ts');
      writeFileSync(script, `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => writeFileSync(${JSON.stringify(termFile)}, 'received'));
const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid));
setInterval(() => {}, 1000);
`);
      const deadline_ms = 8_000;
      const started = Date.now();
      const pending = runSetupProcess([script], { cwd: dir, env: process.env, timeout_ms: deadline_ms, signal: new AbortController().signal });
      // The child writes its grandchild pid after startup; wait for it while the call is still pending.
      await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '', 5_000);
      const grandchild = Number(readFileSync(pidFile, 'utf8'));
      expect(alive(grandchild)).toBe(true);
      const result = await pending;
      expect(result).toEqual({ ok: false, code: 'timeout' });
      expect(Date.now() - started).toBeLessThan(deadline_ms + 5_000);
      // The result settles after the group is gone, so no polling is needed.
      expect(alive(grandchild)).toBe(false);
      expect(readFileSync(termFile, 'utf8')).toBe('received');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('cycles never overlap and reads never start work', async () => {
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    const run: SetupProcessRunner = async () => {
      runs++; active++; maxActive = Math.max(maxActive, active);
      await Bun.sleep(15);
      active--;
      return ok(snapshot(new Date().toISOString()));
    };
    const collector = startSetupCollector({ run_process: run, interval_ms: 1 });
    try {
      for (let index = 0; index < 50; index++) collector.read();
      expect(runs).toBe(1);
      await until(() => runs >= 4);
      expect(maxActive).toBe(1);
    } finally { await collector.close(); }
    const after = runs;
    await Bun.sleep(30);
    expect(runs).toBe(after);
  });

  test('on-demand mode runs no child until first read', async () => {
    let runs = 0;
    const run: SetupProcessRunner = async () => {
      runs++;
      return ok(snapshot(new Date().toISOString()));
    };
    const collector = startSetupCollector({ run_process: run, interval_ms: 60_000, on_demand: true });
    try {
      await Bun.sleep(30);
      expect(runs).toBe(0);
      expect(collector.read().status).toBe('unavailable');
      await until(() => collector.read().status === 'ready');
      expect(runs).toBe(1);
    } finally { await collector.close(); }
  });

  test('probes agent runtimes after setup check in the same cycle and keeps the last good probe', async () => {
    const probe: AgentRuntimeProbeV1 = { protocol: 1, kind: 'agent_runtime_probe', collected_at: '2026-10-27T00:00:00.000Z',
      entries: [{ id: 'codex', group: 'default', installation: { kind: 'available', via: 'executable', version: 'codex-cli 0.164.0' } }] };
    const order: string[] = [];
    const probeResults: SetupProcessResult[] = [ok(probe), { ok: false, code: 'timeout' }, { ok: true, stdout: '{"protocol":1}' }];
    const setupRun: SetupProcessRunner = async (argv) => { order.push(argv === SETUP_CHILD_ARGV ? 'setup' : 'other'); return ok(snapshot('2026-10-10T00:00:00.000Z')); };
    const probeRun: SetupProcessRunner = async (argv, options) => {
      order.push(argv === AGENT_RUNTIME_PROBE_ARGV ? 'probe' : 'other');
      expect([options.timeout_ms, options.service]).toEqual([60_000, 'agent-runtime-probe']);
      return probeResults.shift() ?? { ok: false, code: 'aborted' };
    };
    const collector = startSetupCollector({ run_process: setupRun, interval_ms: 1, agent_runtimes: { run_process: probeRun } });
    try {
      expect(collector.read_agent_runtimes()).toEqual({ status: 'unavailable', reason: 'collection_pending' });
      await until(() => order.length >= 6);
      expect(order.slice(0, 6)).toEqual(['setup', 'probe', 'setup', 'probe', 'setup', 'probe']);
      await collector.settled();
      expect(collector.read_agent_runtimes()).toEqual({ status: 'stale', reason: 'probe_invalid', probe });
    } finally { await collector.close(); }

    // Without the option, a cycle never starts the probe child.
    const runs: (readonly string[])[] = [];
    const plain = startSetupCollector({ run_process: async (argv) => { runs.push(argv); return ok(snapshot('2026-10-10T00:00:00.000Z')); }, interval_ms: 60_000 });
    try {
      await plain.settled();
      expect(runs).toEqual([SETUP_CHILD_ARGV]);
      expect(plain.read_agent_runtimes()).toEqual({ status: 'unavailable', reason: 'collection_pending' });
    } finally { await plain.close(); }
  });

  test('serves the setup snapshot while the agent runtime probe is still running', async () => {
    // Main published the setup result, then ran the probe, so a probe of up to 60 s never held the snapshot.
    const good = snapshot('2026-10-10T00:00:00.000Z');
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    let probeStarted!: () => void;
    const probeStart = new Promise<void>((resolve) => { probeStarted = resolve; });
    const collector = startSetupCollector({
      run_process: async (argv) => (argv === SETUP_CHILD_ARGV ? ok(good) : { ok: false, code: 'failed' }),
      interval_ms: 60_000,
      agent_runtimes: { run_process: async (argv) => {
        if (argv === AGENT_RUNTIME_PROBE_ARGV) { probeStarted(); await probeGate; }
        return { ok: false, code: 'failed' };
      } },
    });
    try {
      // The setup child has settled and the probe is running: take the read the server would serve now.
      await probeStart;
      const duringProbe = collector.read();
      const runtimesDuringProbe = collector.read_agent_runtimes();
      releaseProbe();
      await collector.settled();
      expect(duringProbe).toEqual(good);
      expect(runtimesDuringProbe).toEqual({ status: 'unavailable', reason: 'collection_pending' });
      expect(collector.read()).toEqual(good);
      expect(collector.read_agent_runtimes()).toEqual({ status: 'unavailable', reason: 'probe_failed' });
    } finally {
      releaseProbe();
      await collector.close();
    }
  });

  test('keeps the last good snapshot with its age and a fixed reason code', async () => {
    const good = snapshot('2026-10-10T00:00:00.000Z');
    const queue: SetupProcessResult[] = [
      { ok: false, code: 'failed' },
      ok(good),
      { ok: false, code: 'timeout' },
      { ok: true, stdout: 'not json' },
      ok({ ...good, checks: [{ id: 'x', status: 'warn', title: 't', detail: 'at /Users/alice/secret', command: null }] }),
      ok(good),
    ];
    let gate: (() => void) | null = null;
    const run: SetupProcessRunner = async (_argv, options) => {
      await new Promise<void>((resolve) => {
        gate = resolve;
        options.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return queue.shift() ?? { ok: false, code: 'aborted' };
    };
    const collector = startSetupCollector({ run_process: run, interval_ms: 1 });
    const step = async () => {
      await until(() => gate !== null);
      const release = gate!;
      gate = null;
      release();
      await collector.settled();
    };
    try {
      expect(collector.read()).toMatchObject({ status: 'unavailable', reason: 'collection_pending', collected_at: null });
      await step();
      expect(collector.read()).toMatchObject({ status: 'unavailable', reason: 'setup_check_failed', collected_at: null });
      await step();
      expect(collector.read()).toEqual(good);
      await step();
      expect(collector.read()).toEqual({ ...good, status: 'stale', reason: 'setup_check_timeout' });
      await step();
      expect(collector.read()).toEqual({ ...good, status: 'stale', reason: 'setup_check_invalid' });
      await step();
      expect(collector.read()).toEqual({ ...good, status: 'stale', reason: 'setup_check_invalid' });
      expect(JSON.stringify(collector.read())).not.toContain('/Users/');
      await step();
      expect(collector.read()).toEqual(good);
      for (const value of [collector.read()]) expect(decodeSetupSnapshot(value)).toBe(value);
    } finally { await collector.close(); }
  });

  test('pins the agy probe to a disabled auto-updater and no API key, whatever the setup environment holds', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-agy-probe-'));
    const observed = join(root, 'agy-env.json');
    const apiKeys = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_LLM_GATEWAY_URL', 'AGY_LLM_GATEWAY_API_KEY', 'AGY_LLM_GATEWAY_CUSTOM'] as const;
    const saved = new Map<string, string | undefined>();
    for (const name of ['OAR_ANTIGRAVITY_BIN', 'AGY_PROBE_OBSERVED', 'AGY_CLI_DISABLE_AUTO_UPDATE', ...apiKeys]) saved.set(name, process.env[name]);
    try {
      const agy = join(root, 'agy');
      // The stub records env presence only, never a value, and answers the identity probe as the real CLI does.
      writeFileSync(agy, `#!${process.execPath}
require('node:fs').writeFileSync(process.env.AGY_PROBE_OBSERVED, JSON.stringify({
  update: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
  keys: [...new Set([...${JSON.stringify(apiKeys)}, ...Object.keys(process.env).filter(name => name.startsWith('AGY_LLM_GATEWAY_'))])].filter(name => process.env[name] !== undefined),
}));
${agyCatalogScript([], '1.5.12')}`, { mode: 0o755 });
      process.env.OAR_ANTIGRAVITY_BIN = agy;
      process.env.AGY_PROBE_OBSERVED = observed;
      process.env.AGY_CLI_DISABLE_AUTO_UPDATE = 'false';
      for (const name of apiKeys) process.env[name] = `synthetic-${name}`;
      const agyRuntime = registryRuntimes().find(runtime => runtime.id === 'antigravity');
      expect(agyRuntime?.installation).toBeDefined();
      const probe = await probeAgentRuntimes({
        runtimes: [agyRuntime!],
      });
      expect(probe.entries).toEqual([{ id: 'antigravity', group: 'default', installation: { kind: 'available', via: 'executable', version: '1.5.12' } }]);
      expect(JSON.parse(readFileSync(observed, 'utf8'))).toEqual({ update: 'true', keys: [] });

      // Caller-supplied option overrides also pass through the shared seats-catalog overlay.
      const callerOverlay = agyProbeEnvOverlay({ AGY_LLM_GATEWAY_EXTRA: 'override' });
      expect(callerOverlay).toMatchObject({
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        GEMINI_API_KEY: null,
        GOOGLE_API_KEY: null,
        AGY_LLM_GATEWAY_URL: null,
        AGY_LLM_GATEWAY_API_KEY: null,
        AGY_LLM_GATEWAY_CUSTOM: null,
        AGY_LLM_GATEWAY_EXTRA: null,
      });
      const direct = await agyRuntime!.installation!({
        env: {
          AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
          GEMINI_API_KEY: 'caller-gemini',
          GOOGLE_API_KEY: 'caller-google',
          AGY_LLM_GATEWAY_EXTRA: 'caller-gateway',
        },
      });
      expect(direct).toMatchObject({ kind: 'available', via: 'executable', version: '1.5.12' });
      expect(JSON.parse(readFileSync(observed, 'utf8'))).toEqual({ update: 'true', keys: [] });

      process.env.OAR_ANTIGRAVITY_BIN = join(root, 'missing-agy');
      const missing = await probeAgentRuntimes({ runtimes: [agyRuntime!] });
      expect(missing.entries).toEqual([{ id: 'antigravity', group: 'default', installation: { kind: 'not_found' } }]);
    } finally {
      for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('reads every packaged fleet role through the shared frontmatter parser', () => {
    const roles = readFleetRoles(SETUP_FLEET_SOURCE_DIR);
    expect(roles.map(role => role.name)).toEqual(['deep-reasoner', 'explorer', 'harness-evaluator']);
    expect(roles.every(role => role.model !== undefined && role.effort !== undefined && role.description !== undefined)).toBe(true);
  });

  test('every real catalog summary and fleet frontmatter value survives projection and decode verbatim', () => {
    const manifest = readFileSync(join(import.meta.dir, '../../assets/skill-commands/manifest.json'), 'utf8');
    const catalog = parseSkillSurfaceCatalog(manifest, { declared: true });
    if (catalog.status !== 'valid') throw new Error('packaged catalog invalid');
    const packages = catalog.catalog.packages;
    const roles = readFleetRoles(SETUP_FLEET_SOURCE_DIR);
    const projected = decodeSetupSnapshot(projectSetupSnapshot({
      collected_at: '2026-10-10T00:00:00.000Z', setup_status: 'ok', summary: { ok: 0, warn: 0, fail: 0, na: 0, needs_agent: 0 },
      checks: [], check_commands: new Map(), adapters: [], cli_versions: {},
      skill_rows: packages.map(pkg => ({ host: 'claude' as const, name: pkg.name, state: 'ok link' as const, ok: true })),
      skill_catalog: new Map(packages.map(pkg => [pkg.name, { summary: pkg.summary, hosts: pkg.hosts }])),
      skill_roots: [], native_tools: { codex_plugin_declarations:null, antigravity_plugins:null, claude_plugins: null, claude_mcp: null, codex_mcp: null, pi_mcp: null, antigravity_mcp: null }, install_selection: null,
      routes: ROUTES, fleet_roles: roles, fleet_hosts: null, hook_usage: null,
    }));
    expect(packages.length).toBeGreaterThan(0);
    const claudeOnly = new Set(["repo-harness-cloud-bridge", "repo-harness-herdr-portal", "repo-harness-orchestrator", "repo-harness-seat-handoff"]);
    const expectedSkills = packages.map(pkg => {
      const hosts: SetupHost[] = pkg.name === "merge-gate" ? [] : ["claude"];
      if (hosts.length && !claudeOnly.has(pkg.name)) hosts.push("codex", "pi");
      if (pkg.hosts.includes('antigravity')) hosts.push('antigravity');
      return [pkg.name, pkg.summary, hosts];
    });
    expect(projected.skills.map(skill => [skill.name, skill.summary, skill.catalog_hosts])).toEqual(expectedSkills);
    const expectedRoles: (string | null)[][] = roles.map(role => [role.name ?? null, role.description ?? null, role.model ?? null, role.effort ?? null]);
    expect(projected.fleet.map(role => [role.name, role.description, role.model, role.effort])).toEqual(expectedRoles);
    expect(JSON.stringify(projected)).not.toContain('[configured]');
  });

  test('the real setup child initializes only the recorded architecture selection', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-setup-architecture-child-')));
    const home = join(root, 'home'), cwd = join(root, 'work');
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, BUN_INSTALL: join(home, '.bun') };
    try {
      mkdirSync(home, { recursive: true }); mkdirSync(cwd, { recursive: true });
      const git = (...args: string[]) => {
        const result = Bun.spawnSync(['git', ...args], { cwd, env });
        expect(result.exitCode).toBe(0);
      };
      git('init', '-q');
      mkdirSync(join(cwd, '.ai/harness'), { recursive: true });
      writeFileSync(join(cwd, '.ai/harness/policy.json'), JSON.stringify({ context: { capability_source: 'archcontext' } }));
      mkdirSync(join(cwd, '.archcontext/model/nodes'), { recursive: true });
      writeFileSync(join(cwd, '.archcontext/manifest.yaml'), readFileSync(join(import.meta.dir, '../../.archcontext/manifest.yaml')));
      const node = join(cwd, '.archcontext/model/nodes/capability.apps-web.web.yaml');
      mkdirSync(join(cwd, 'apps/web'), { recursive: true });
      writeFileSync(join(cwd, 'apps/web/app.ts'), 'export {};\n');
      writeFileSync(join(cwd, 'apps/web/AGENTS.md'), '# Fixture\n');
      writeFileSync(join(cwd, 'apps/web/CLAUDE.md'), '# Fixture\n');
      writeFileSync(node, [
        'schemaVersion: archcontext.node/v2', 'id: capability.apps-web.web', 'kind: capability', 'name: web', 'status: active',
        'summary: Web application shell', 'responsibilities:', '  - Own the web shell', 'source:', '  include:', '    - apps/web/**',
        'extensions:', '  contractFiles:', '    agents: apps/web/AGENTS.md', '    claude: apps/web/CLAUDE.md',
        '  lspProfile: typescript-lsp', '  verification:', '    - bun test apps/web', '',
      ].join('\n'));
      git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'model');
      const check = async () => {
        const result = await collectSetupSnapshot({ cwd, env, signal: new AbortController().signal });
        if (!result.ok) throw new Error(`setup child failed: ${result.reason}`);
        return result.snapshot.checks.find(entry => entry.id === 'doctor.capability-registry');
      };
      const notSelected = await check();
      expect(notSelected).toMatchObject({ status: 'fail' });
      // The public snapshot lists failures/upcoming work, not successful checks;
      // detail is intentionally redacted, so distinguish actual status, not wording.
      recordPluginSelection(env, ['architecture'], ['architecture'], 'local');
      expect(await check()).toBeUndefined(); // valid opted-in local authority loads
      writeFileSync(node, 'schemaVersion: archcontext.node/v2\nid: capability.apps-web.web\nkind: capability\n');
      expect(await check()).toMatchObject({ status: 'fail' }); // real invalid model still fails
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 120_000);

  test('the real child returns a public snapshot from an isolated HOME with fake credentials', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-setup-child-')));
    const home = join(root, 'home');
    const cwd = join(root, 'work');
    const secrets = ['sk-proj-FAKEFAKEFAKEFAKEFAKEFAKE0003', 'ghp_FAKEFAKEFAKEFAKEFAKEFAKE0004', 'pi-fake-oauth-refresh-0005'];
    try {
      for (const dir of [cwd, join(home, '.pi/agent'), join(home, '.codex'), join(home, '.claude'), join(home,'.gemini/config')]) mkdirSync(dir, { recursive: true });
      // A user skill, a catalog package, a dot entry and a plain file in the scratch Claude skill root.
      for (const dir of ['my-skill', 'repo-harness-test', '.hidden']) mkdirSync(join(home, '.claude/skills', dir), { recursive: true });
      writeFileSync(join(home, '.claude/skills/notes.txt'), 'not a skill');
      writeFileSync(join(home, '.pi/agent/auth.json'), JSON.stringify({ anthropic: { type: 'oauth', refresh: secrets[2], access: secrets[0] } }));
      mkdirSync(join(home, '.claude/plugins'), {recursive:true});
      writeFileSync(join(home, '.claude/plugins/installed_plugins.json'), JSON.stringify({version:2,plugins:{'fixture@market':[{scope:'user',version:'1.2.3',installPath:home+'/private',secret:secrets[0]}]}}));
      writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({enabledPlugins:{'fixture@market':false},env:{TOKEN:secrets[0]}}));
      writeFileSync(join(home, '.claude.json'), JSON.stringify({mcpServers:{'claude-docs':{type:'http',url:`https://claude.example.com/private/path?token=${secrets[0]}`,headers:{Authorization:secrets[0]}}},projects:{[home+'/private']:{mcpServers:{'not-user':{command:'never'}}}},oauthAccount:{accountUuid:secrets[0]}}));
      writeFileSync(join(home, '.codex/config.toml'), `[mcp_servers.x]\nurl = "https://docs.example.com/private/path?token=${secrets[1]}"\nbearer_token = "${secrets[1]}"\n`);
      writeFileSync(join(home,'.pi/agent/mcp.json'), JSON.stringify({mcpServers:{'pi-docs':{url:`https://pi.example.com/private/path?token=${secrets[2]}`,headers:{Authorization:secrets[2]}}}}));
      writeFileSync(join(home,'.gemini/config/mcp_config.json'),JSON.stringify({mcpServers:{'agy-docs':{serverUrl:`https://agy.example.com/private/path?token=${secrets[2]}`,headers:{Authorization:secrets[2]},oauth:{clientId:'fixture',clientSecret:secrets[0]}}}}));
      writeFileSync(join(home, '.claude/CLAUDE.md'), `# Notes\nOPENAI_API_KEY=${secrets[0]}\n`);
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, BUN_INSTALL: join(home, '.bun') };
      const outcome = await collectSetupSnapshot({ cwd, env, signal: new AbortController().signal });
      if (!outcome.ok) throw new Error(`setup child failed: ${outcome.reason}`);
      const text = JSON.stringify(outcome.snapshot);
      expect(outcome.snapshot.status).toBe('ready');
      expect(outcome.snapshot.hosts.map(host => [host.host, host.reported])).toEqual([['claude', true], ['codex', true], ['pi', true], ['antigravity', true]]);
      expect(outcome.snapshot.hosts.find(host => host.host === 'antigravity')).toMatchObject({ adapter_check: 'na', detected: false, cli_version: null });
      expect(outcome.snapshot.fleet.map(role => role.name)).toEqual(['deep-reasoner', 'explorer', 'harness-evaluator']);
      expect(outcome.snapshot.hooks.flatMap(event => event.routes)).toHaveLength(ROUTES.length);
      expect(outcome.snapshot.skills.length).toBeGreaterThan(0);
      expect(outcome.snapshot.skill_roots).toEqual([
        { host: 'claude', other_skills: [{ name: 'my-skill', source: 'host_directory' }] },
        { host: 'codex', other_skills: null },
        { host: 'pi', other_skills: null },
        { host: 'antigravity', other_skills: null },
      ]);
      expect(outcome.snapshot.native_tools).toEqual({codex_plugin_declarations:[],antigravity_plugins:null,claude_plugins:[{id:'fixture@market',version:'1.2.3',configured_enabled:false}],claude_mcp:[{id:'claude-docs',hostname:'claude.example.com'}],codex_mcp:[{id:'x',hostname:'docs.example.com'}],pi_mcp:[{id:'pi-docs',hostname:'pi.example.com'}],antigravity_mcp:[{id:'agy-docs',hostname:'agy.example.com'}]});
      expect(text).not.toContain('/private/path');
      expect(text).not.toContain('not-user');
      expect(outcome.snapshot.install_selection).toBeNull();
      for (const forbidden of [root, home, '/Users/', '/private/', ...secrets]) expect(text).not.toContain(forbidden);
      expect(existsSync(join(home, '.claude/agents'))).toBe(false);
      expect(existsSync(join(home, '.codex/agents'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 120_000);
});

describe('setup hook usage reader', () => {
  test('counts Pi telemetry only on routes that declare Pi', () => {
    const root = tmpWorkspace('setup-pi-usage');
    try {
      const record = { protocol: HOOK_EVENT_TELEMETRY_PROTOCOL, started_at: '2026-10-10T11:00:00.000Z', host: 'pi', event: 'PreToolUse', route_id: 'subagent', blocked: true };
      appendSegmentedLog(join(root, HOOK_EVENT_TELEMETRY_PATH), `${JSON.stringify(record)}\n`, root);
      const usage = readHookUsage(root, { path: HOOK_EVENT_TELEMETRY_PATH, protocol: HOOK_EVENT_TELEMETRY_PROTOCOL },
        [{ event: 'PreToolUse', routeId: 'subagent', hosts: ['claude', 'pi', 'antigravity'] }], Date.parse('2026-10-10T12:00:00.000Z'));
      expect(usage.routes).toEqual([{ host: 'pi', event: 'PreToolUse', route_id: 'subagent', calls: 1, blocked: 1, last_blocked_at: '2026-10-10T11:00:00.000Z' }]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test('reads the telemetry log and the failure log tail of one repository', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'setup-hook-usage-')));
    try {
      expect(readHookUsage(root, { path: HOOK_EVENT_TELEMETRY_PATH, protocol: HOOK_EVENT_TELEMETRY_PROTOCOL }, ROUTES, Date.parse('2026-10-10T12:00:00.000Z'))).toEqual({ window_hours: 24, routes: [], recent_denials: [] });
      const record = { protocol: HOOK_EVENT_TELEMETRY_PROTOCOL, started_at: '2026-10-10T11:00:00.000Z', host: 'claude', event: 'PreToolUse', route_id: 'subagent', blocked: true };
      appendSegmentedLog(join(root, HOOK_EVENT_TELEMETRY_PATH), `${JSON.stringify(record)}\n`, root);
      mkdirSync(join(root, '.ai/harness/failures'), { recursive: true });
      writeFileSync(join(root, FAILURE_LOG_FILE), `${JSON.stringify({ ts: '2026-10-10T11:00:00Z', guard: 'EditScopeGuard', action: 'block', reason: `${root}/src/a.ts is outside scope` })}\n`);
      const usage = readHookUsage(root, { path: HOOK_EVENT_TELEMETRY_PATH, protocol: HOOK_EVENT_TELEMETRY_PROTOCOL }, ROUTES, Date.parse('2026-10-10T12:00:00.000Z'));
      expect(usage.routes).toEqual([{ host: 'claude', event: 'PreToolUse', route_id: 'subagent', calls: 1, blocked: 1, last_blocked_at: '2026-10-10T11:00:00.000Z' }]);
      expect(usage.recent_denials).toEqual([{ at: '2026-10-10T11:00:00.000Z', guard: 'EditScopeGuard', reason: '[private path] is outside scope' }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a tail read drops the partial first line', () => {
    const root = mkdtempSync(join(tmpdir(), 'setup-tail-'));
    try {
      const file = join(root, 'log.jsonl');
      writeFileSync(file, 'first line\nsecond\nthird\n');
      expect(readTailLines(file, 1024)).toEqual(['first line', 'second', 'third']);
      expect(readTailLines(file, 15)).toEqual(['second', 'third']);
      expect(readTailLines(join(root, 'missing.jsonl'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
