import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, lstatSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { legacySections } from '../../scripts/check-released-managed-values';
import { releasedRulesBlock } from '../helpers/upgrade-fixtures';
import { tmpdir } from 'os';
import { delimiter, dirname, join, relative } from 'path';
import { spawnSync } from 'child_process';
import { PassThrough, Writable } from 'stream';
import { createHash } from 'crypto';
import { checkMcpLocalConfigFile } from '../../src/cli/mcp/local-config-check';
import { HERDR_CORE_STEP, reconcileManagedArchctx, runGlobalRuntimeSetup, verifyInstalledManagedRuntime } from '../../src/cli/commands/global-runtime';
import { HERDR_SKILL_STEP } from '../../src/cli/commands/herdr-skill';
import { migrateSeatsConfiguration } from '../../src/effects/board/seats-dispatch/seats-migration';
import { DEFAULT_SEAT_CANDIDATES, DEFAULT_SEATS_CONFIG, decodeSeatsConfig, newWorkerSeat, type SeatsConfigV1 } from '../../src/core/board/seats-settings';
import { SeatsConfigMigrationRequiredError } from '../../src/core/board/seats-dispatch/seats-settings-migration';
import { piUltraSeatRestriction } from '../../src/core/board/seats-dispatch/seat-pool';
import { buildSeatLaunch } from '../../src/core/board/seats-dispatch/seat-launch';
import { writePiFleetRoles } from '../../src/effects/board/seats-dispatch/pi-fleet-roles';
import { applySeatsSettings, readSeatsConfiguration } from '../../src/effects/board/seats-dispatch/seats-configuration';
import { runCli } from '../../src/cli/index';
import { registerArchitecturePlugin, resolveOptionalRuntimeDeps, runTransactionalRuntimeRefresh } from '../../src/cli/runtime-transaction';
import { bunStubPath, copyPackageRuntimeFixture, writeBunWrapper, writeShellExecutableFixture } from '../helpers/repo-fixture';
import { ARCHCONTEXT_NODE_RANGE, ARCHITECTURE_DOCS_RENDERER_VERSION, productVersionManifest } from 'archctx-contracts';
import { dependencies } from '../../package.json';
import { installStateFixturePath, recordInstallOwnership, recordPluginSelection, RETIRED_CLI_LINES, seedGlobalPackageFixture, seedPathRecords, withTempHome } from '../helpers/install-ownership';
import { writeFakeHc } from '../helpers/fake-hc';
import { routeList, workerSeats } from '../helpers/seat-config-fixture';
import { workerSeatId } from '../../src/core/board/worker-seat-id';
import { HC_MIN_VERSION } from '../../src/core/terminal/herdr-pin';
import { beginInstallHostTransaction, installProfileHostMutationPaths, installProfileTransactionPaths, installStateStatus, readInstallState, RETIRED_WAZA_RULE_FILES, rollbackInstallHostTransaction, versions } from '../../src/cli/installer/install-profile';
import { applyGlobalContextRefresh, GLOBAL_RULES_END, inspectGlobalContext, preflightGlobalContextRefresh, renderGlobalRulesBlock, renderHarnessWorkflowBlock, setReportingLanguage } from '../../src/cli/installer/global-context';
import { CandidateRequestProtocolRetiredError, STAGED_SKILLS_HANDOFF_ENV, assertReceiptSelection, encodeCandidateRequest, parseCandidateReceipt, parseCandidateRequest, type CandidateReconciliationRequest } from '../../src/cli/commands/candidate-reconciliation';
import type { PluginId } from '../../src/core/skill-surface/plugin-manifest';
import { loadSkillSurfaceCatalog } from '../../src/core/skill-surface/bundled-catalog';
import { facadesForSelection } from '../../src/core/skill-surface/catalog';
import { openHostConfigGate } from '../../src/effects/host-config/gate';
import { withHostConfigFileTransaction } from '../../src/effects/host-config/transaction-files';
import { hostConfigPaths } from '../../src/effects/host-config/store';
import { ownedPath, pathRecordIsCurrent, pathRecordKey, readPathRecords } from '../../src/effects/host-config/path-records';
import { observeEntryIdentity } from '../../src/effects/host-config/whole-path';

const ROOT = join(import.meta.dir, '..', '..');
const runtimeHome = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-runtime-home-')));
const previousHome = process.env.HOME;
const previousBunInstall = process.env.BUN_INSTALL;
beforeAll(() => {
  process.env.HOME = runtimeHome;
  process.env.BUN_INSTALL = join(runtimeHome, '.bun');
  seedGlobalPackageFixture();
});
afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousBunInstall === undefined) delete process.env.BUN_INSTALL;
  else process.env.BUN_INSTALL = previousBunInstall;
  rmSync(runtimeHome, { recursive: true, force: true });
});
// The fake managed install follows the repository pins, so an upgrade needs no fixture edit.
const ARCHCTX_PIN = dependencies.archctx;
const ARCHCTX_CONTRACTS_PIN = dependencies['archctx-contracts'];
const { packageName: CODE_FACTS_GRAMMAR_PKG, version: CODE_FACTS_GRAMMAR_PIN } = productVersionManifest().runtime.codeFacts.grammars;
const CLI = join(ROOT, 'src/cli/index.ts');
const OBSIDIAN_PROVIDER = 'kepano/obsidian-skills#a1dc48e68138490d522c04cbf5822214c6eb1202';
const FULL_PLUGINS = ['architecture', 'cross-review', 'mcp', 'operator', 'peer-runtime', 'platform', 'product', 'strategy-memory'] as const;

test('bun fixture writes reject paths and symlinks outside their own temporary root', () => {
  const temporary = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'repo-harness-bun-guard-'));
  const root = mkdtempSync(join(temporary, 'fixture-'));
  const outside = `${root}-sibling`;
  try {
    mkdirSync(outside);
    const inheritedHome = process.env.HOME;
    const inheritedBunInstall = process.env.BUN_INSTALL;
    try {
      process.env.HOME = outside;
      process.env.BUN_INSTALL = outside;
      expect(sanitizedChildEnv(root)).toMatchObject({ HOME: root, BUN_INSTALL: join(root, '.bun') });
    } finally {
      if (inheritedHome === undefined) delete process.env.HOME;
      else process.env.HOME = inheritedHome;
      if (inheritedBunInstall === undefined) delete process.env.BUN_INSTALL;
      else process.env.BUN_INSTALL = inheritedBunInstall;
    }
    const sentinel = join(outside, 'bun');
    writeFileSync(sentinel, 'keep outside bun\n');
    symlinkSync(outside, join(root, 'linked-bin'), 'dir');
    symlinkSync(sentinel, join(root, 'bun'));
    const insideTarget = join(root, 'inside-bun');
    writeFileSync(insideTarget, 'keep inside bun\n');
    const outsideLink = join(outside, 'linked-bun');
    symlinkSync(insideTarget, outsideLink);
    for (const target of [root, sentinel, outsideLink, join(outside, 'missing', 'bun'), join(root, 'linked-bin', 'bun'), join(root, 'bun')]) {
      expect(() => writeBunWrapper(root, target)).toThrow('Bun stub must stay under its test temporary root');
      expect(() => writeShellExecutableFixture(root, target, '#!/bin/sh\nexit 0\n')).toThrow('Bun stub must stay under its test temporary root');
      expect(readFileSync(sentinel, 'utf8')).toBe('keep outside bun\n');
      expect(existsSync(join(outside, 'missing'))).toBe(false);
      expect(lstatSync(outsideLink).isSymbolicLink()).toBe(true);
      expect(readFileSync(insideTarget, 'utf8')).toBe('keep inside bun\n');
    }
    const bodyEscape = join(root, 'body-escape');
    symlinkSync(sentinel, `${bodyEscape}.fixture-body`);
    expect(() => writeShellExecutableFixture(root, bodyEscape, '#!/bin/sh\nexit 0\n')).toThrow('Bun stub must stay under its test temporary root');
    expect(existsSync(bodyEscape)).toBe(false);
    expect(lstatSync(`${bodyEscape}.fixture-body`).isSymbolicLink()).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('keep outside bun\n');

    const alias = join(temporary, 'fixture-alias');
    symlinkSync(root, alias, 'dir');
    for (const rootSpelling of [root, realpathSync(root), alias]) {
      for (const targetSpelling of [root, realpathSync(root), alias]) {
        const safe = join(targetSpelling, 'safe-bun');
        writeBunWrapper(rootSpelling, safe);
        expect(readFileSync(safe, 'utf8')).toContain('exec ');
        expect(lstatSync(safe).isSymbolicLink()).toBe(false);
        const shell = join(targetSpelling, 'safe-shell');
        writeShellExecutableFixture(rootSpelling, shell, '#!/bin/sh\nexit 0\n');
        expect(readFileSync(`${shell}.fixture-body`, 'utf8')).toBe('#!/bin/sh\nexit 0\n');
        expect(lstatSync(shell).isFile()).toBe(true);
        expect(bunStubPath(rootSpelling, join(targetSpelling, 'missing', 'bun'))).toBe(join(targetSpelling, 'missing', 'bun'));
      }
      expect(() => writeBunWrapper(rootSpelling, sentinel)).toThrow('Bun stub must stay under its test temporary root');
      expect(() => writeShellExecutableFixture(rootSpelling, join(alias, 'linked-bin', 'bun'), '#!/bin/sh\nexit 0\n')).toThrow('Bun stub must stay under its test temporary root');
      expect(readFileSync(sentinel, 'utf8')).toBe('keep outside bun\n');
    }
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

const { workers: _noWorkers, routing: _noRouting, ...ROLE_SEATS } = DEFAULT_SEATS_CONFIG;
const { deep: _noDeep, normal: _noNormal, fast: _noFast, frontend: _noFrontend, ...ROUTING_LIMITS } = DEFAULT_SEATS_CONFIG.routing;
const NO_TERMINALS = (): readonly string[] => [];

const ASTRA_MEDIUM = { runtime: 'codex', model: 'gpt-6.3-astra', effort: 'medium' } as const;
const ASTRA_XHIGH = { ...ASTRA_MEDIUM, effort: 'xhigh' } as const;
const OPUS_HIGH = { runtime: 'claude', model: 'opus', effort: 'high' } as const;
const OPUS_XHIGH = { ...OPUS_HIGH, effort: 'xhigh' } as const;
const OPUS_MEDIUM = { ...OPUS_HIGH, effort: 'medium' } as const;
const SONNET_MEDIUM = { runtime: 'claude', model: 'sonnet', effort: 'medium' } as const;
const NEON_HIGH = { runtime: 'agy', model: 'gemini-4-neon-high', effort: null } as const;
const NEON_XHIGH = { runtime: 'agy', model: 'gemini-4-neon-xhigh', effort: null } as const;
const HELIUM_XHIGH = { runtime: 'agy', model: 'gemini-helium-xhigh', effort: null } as const;
const PI_NEON_HIGH = { runtime: 'pi', model: 'google-ai-ultra/gemini-4-neon', effort: 'high' } as const;
const PI_NEON_XHIGH = { ...PI_NEON_HIGH, effort: 'xhigh' } as const;
const PI_GLM_FLASH = { runtime: 'pi', model: 'zai/glm-5.3-flash', effort: 'high' } as const;

// The shape before the worker tiers: six built-in worker seats and `custom` under their own keys, and five route classes.
const RETIRED_BUILT_IN_WORKERS = {
  worker: newWorkerSeat(ASTRA_MEDIUM),
  'worker-deep': newWorkerSeat(ASTRA_XHIGH),
  'worker-opus': newWorkerSeat(OPUS_XHIGH),
  'worker-neon': newWorkerSeat(NEON_HIGH),
  'worker-neon-deep': newWorkerSeat(NEON_XHIGH),
  'worker-light': newWorkerSeat(HELIUM_XHIGH),
};
const RETIRED_CUSTOM_WORKERS = { 'worker-normal': newWorkerSeat(OPUS_MEDIUM), 'worker-sonnet': newWorkerSeat(SONNET_MEDIUM) };
const RETIRED_ROUTE_LISTS = {
  important_deep: ['worker-opus', 'worker-deep', 'worker-neon-deep'],
  important_fast: ['worker-normal', 'worker', 'worker-neon'],
  simple_deep: ['worker-normal', 'worker-neon-deep', 'worker-opus', 'worker-deep'],
  simple_fast: ['worker-sonnet', 'worker-light', 'worker'],
  frontend: ['worker-normal', 'worker-neon', 'worker-opus'],
};
const retiredSeats = (routingLimits: Record<string, unknown> = ROUTING_LIMITS): Record<string, unknown> =>
  ({ ...ROLE_SEATS, ...RETIRED_BUILT_IN_WORKERS, custom: RETIRED_CUSTOM_WORKERS, routing: { ...routingLimits, ...RETIRED_ROUTE_LISTS } });
const MIGRATED_WORKERS = workerSeats(OPUS_XHIGH, ASTRA_XHIGH, NEON_XHIGH, OPUS_MEDIUM, ASTRA_MEDIUM, NEON_HIGH, SONNET_MEDIUM, HELIUM_XHIGH);
const MIGRATED_LISTS = {
  deep: routeList('worker-opus-xhigh', 'worker-astra-xhigh', 'worker-neon-xhigh', 'worker-opus-medium'),
  normal: routeList('worker-opus-medium', 'worker-astra-medium', 'worker-neon-high'),
  fast: routeList('worker-sonnet-medium', 'worker-helium-xhigh', 'worker-astra-medium'),
  frontend: routeList('worker-opus-medium', 'worker-neon-high', 'worker-opus-xhigh'),
};
const MIGRATED_SEATS = { ...DEFAULT_SEATS_CONFIG, workers: MIGRATED_WORKERS, routing: { ...DEFAULT_SEATS_CONFIG.routing, ...MIGRATED_LISTS } };

const PI_ACP_SEATS: SeatsConfigV1 = {
  ...DEFAULT_SEATS_CONFIG,
  workers: workerSeats(PI_NEON_HIGH, PI_NEON_XHIGH, PI_GLM_FLASH),
  routing: { ...DEFAULT_SEATS_CONFIG.routing, deep: routeList('worker-pi-neon-xhigh'), normal: routeList('worker-pi-neon-high'),
    fast: routeList('worker-glm-flash-high'), frontend: routeList('worker-pi-neon-high') },
};
const PI_ACP_RETIRED_SEATS = {
  ...ROLE_SEATS,
  'worker-neon': newWorkerSeat(PI_NEON_HIGH),
  'worker-neon-deep': newWorkerSeat(PI_NEON_XHIGH),
  'worker-light': newWorkerSeat(PI_GLM_FLASH),
  routing: { ...ROUTING_LIMITS, important_deep: ['worker-neon-deep'], important_fast: ['worker-neon'], simple_deep: [], simple_fast: ['worker-light'], frontend: ['worker-neon'] },
};

/** An `hc` that lists no terminal: the seats migration asks for live terminals before it renames a worker seat. */
function writeIdleHc(directory: string): void {
  writeExecutable(directory, join(directory, 'hc'), `#!/bin/sh\ncase "$1" in\n  ls) printf '{"terminals":[]}\\n' ;;\n  --skill) printf "%s\\n" "# hc manual (herdr-core)" "" "\\\`\\$HC_TERMINAL_ID\\\` is your address." ;;\n  *) printf 'hc ${HC_MIN_VERSION}\\n' ;;\nesac\n`);
}

function withSeatsHome(config: unknown, run: (path: string, env: NodeJS.ProcessEnv) => void): void {
  const home = mkdtempSync(join(tmpdir(), 'seats-migration-'));
  try {
    mkdirSync(join(home, '.repo-harness'));
    const path = join(home, '.repo-harness', 'config.json');
    writeFileSync(path, JSON.stringify(config));
    run(path, { HOME: home });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

test('update migrates the built-in and custom workers to derived seat ids and four lists once, and keeps the owner limits', () => {
  const limits = { ...ROUTING_LIMITS, claude_saving_below_remaining: 30, claude_hyper_at_or_above_remaining: 60, exhausted_at_or_above_used: 90, codex_credit_mode: 'review' };
  const stored = retiredSeats(limits);
  expect(() => decodeSeatsConfig(stored)).toThrow(expect.objectContaining({ code: 'seats_config_migration_required' }));
  withSeatsHome({ seats: stored, security: { mode: 'strict' } }, (path, env) => {
    expect(migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS)).toBe(true);
    const migrated = readFileSync(path, 'utf8');
    expect(JSON.parse(migrated)).toEqual({ seats: { ...MIGRATED_SEATS, routing: { ...limits, ...MIGRATED_LISTS } }, security: { mode: 'strict' } });
    expect(decodeSeatsConfig(JSON.parse(migrated).seats).workers).toEqual(MIGRATED_WORKERS);
    expect(migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS)).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(migrated);
  });
});

test('update refuses two retired worker seats that derive one id with different settings, and writes nothing', () => {
  const twin = { ...RETIRED_BUILT_IN_WORKERS.worker, tools: ['edit', 'read', 'shell'] };
  withSeatsHome({ seats: { ...retiredSeats(), custom: { ...RETIRED_CUSTOM_WORKERS, 'worker-twin': twin } } }, (path, env) => {
    const original = readFileSync(path, 'utf8');
    expect(() => migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS)).toThrow(expect.objectContaining({
      code: 'seats_config_migration_blocked', message: expect.stringContaining('worker-astra-medium') }));
    expect(readFileSync(path, 'utf8')).toBe(original);
  });
});

test('update refuses to rename a worker seat that has a live terminal, and writes nothing', () => {
  withSeatsHome({ seats: retiredSeats() }, (path, env) => {
    const original = readFileSync(path, 'utf8');
    expect(() => migrateSeatsConfiguration(env, undefined, undefined, id => id === 'worker-opus' ? ['task/1'] : [])).toThrow(expect.objectContaining({
      code: 'seats_config_migration_blocked', message: expect.stringContaining('worker-opus (task/1)') }));
    expect(readFileSync(path, 'utf8')).toBe(original);
  });
});

test('update turns an active owner override of a retired worker into the route of its new worker seat', () => {
  const override = { runtime: 'claude', model: 'sonnet', effort: 'high', authorized_at: '2026-12-01T00:00:00.000Z' };
  withSeatsHome({ seats: retiredSeats(), seat_overrides: { 'worker-opus': override, 'gatekeeper-light': { ...override, runtime: 'pi', model: 'google-ai-ultra/gemini-4-carbon' } } }, (path, env) => {
    expect(migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS)).toBe(true);
    const migrated = JSON.parse(readFileSync(path, 'utf8'));
    expect(Object.keys(migrated.seats.workers)).not.toContain('worker-opus-xhigh');
    expect(migrated.seats.workers['worker-sonnet-high']).toEqual(newWorkerSeat({ runtime: 'claude', model: 'sonnet', effort: 'high' }));
    expect(migrated.seats.routing.deep).toContainEqual({ seat: 'worker-sonnet-high', priority: 1 });
    expect(Object.keys(migrated.seat_overrides)).toEqual(['gatekeeper-light']);
  });
  const retiredProvider = { ...override, runtime: 'pi', model: 'magpie/agy-cli/gemini-4-neon' };
  withSeatsHome({ seats: retiredSeats(), seat_overrides: { 'worker-opus': retiredProvider } }, (path, env) => {
    expect(migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8')).seats.workers['worker-pi-neon-high']).toMatchObject({ model: 'google-ai-ultra/gemini-4-neon' });
  });
  // Only an owner route could use a Claude model through Pi, so the update stops and names the seat.
  const ownerOnly = { ...override, runtime: 'pi', model: 'magpie/auto/claude-opus-5-5' };
  withSeatsHome({ seats: retiredSeats(), seat_overrides: { 'worker-opus': ownerOnly } }, (path, env) => {
    const before = readFileSync(path, 'utf8');
    expect(() => migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS)).toThrow(expect.objectContaining({
      code: 'seats_config_migration_blocked', message: expect.stringContaining('worker seat worker-opus uses a model that a worker seat cannot have'),
    }));
    expect(readFileSync(path, 'utf8')).toBe(before);
  });
});

test('update removes stored routing mode and hyper values once and fills a null gatekeeper-fallback and the credit mode keys', () => {
  const home = mkdtempSync(join(tmpdir(), 'quota-mode-migration-'));
  try {
    mkdirSync(join(home, '.repo-harness'));
    const path = join(home, '.repo-harness', 'config.json');
    const { claude_saving_below_remaining: _claude, claude_hyper_at_or_above_remaining: _claudeHyper, exhausted_at_or_above_used: _exhausted, codex_credit_mode: _mode, codex_credit_floor: _floor, unavailable_pi_providers: _unavailable, ...routes } = DEFAULT_SEATS_CONFIG.routing;
    const { deep: _deep, normal: _normal, fast: _fast, frontend: _frontend, ...retiredRoutes } = routes;
    const hyperRouting = { ...retiredRoutes, mode: 'hyper', hyper: { claude: { model: 'opus', effort: 'high' }, advisor: { model: 'opus', effort: 'max' }, codex: { model: 'gpt-6-astra', effort: 'high' } } };
    const seats = retiredSeats(hyperRouting);
    expect(() => decodeSeatsConfig(seats)).toThrow(expect.objectContaining({ code: 'seats_config_migration_required' }));
    const original = JSON.stringify({ seats, security: { mode: 'strict' } });
    writeFileSync(path, original);
    expect(migrateSeatsConfiguration({ HOME: home }, undefined, undefined, NO_TERMINALS)).toBe(true);
    const migrated = readFileSync(path, 'utf8');
    expect(JSON.parse(migrated)).toEqual({ seats: MIGRATED_SEATS, security: { mode: 'strict' } });
    expect(decodeSeatsConfig(JSON.parse(migrated).seats).routing).toEqual(MIGRATED_SEATS.routing);
    expect(migrateSeatsConfiguration({ HOME: home }, undefined, undefined, NO_TERMINALS)).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(migrated);
    const retiredRouting = (seats.routing as Record<string, unknown>);
    for (const routing of [{ ...retiredRouting, mode: 'other' }, { ...retiredRouting, hyper: {} }, { ...retiredRouting, extra: true }]) {
      const invalid = JSON.stringify({ seats: { ...seats, routing } });
      writeFileSync(path, invalid);
      expect(() => migrateSeatsConfiguration({ HOME: home }, undefined, undefined, NO_TERMINALS)).toThrow('seats_config_invalid');
      expect(readFileSync(path, 'utf8')).toBe(invalid);
    }
    const { 'gatekeeper-fallback': _fallback, ...withoutFallback } = DEFAULT_SEATS_CONFIG;
    expect(() => decodeSeatsConfig(withoutFallback)).toThrow(expect.objectContaining({ code: 'seats_config_migration_required' }));
    writeFileSync(path, JSON.stringify({ seats: withoutFallback }));
    expect(migrateSeatsConfiguration({ HOME: home }, undefined, undefined, NO_TERMINALS)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ seats: DEFAULT_SEATS_CONFIG });
    const stored = { ...DEFAULT_SEATS_CONFIG, routing: { ...routes, claude_saving_below_remaining: 30, codex_hyper_at_or_above_remaining: 70 } };
    expect(() => decodeSeatsConfig(stored)).toThrow(expect.objectContaining({ code: 'seats_config_migration_required' }));
    writeFileSync(path, JSON.stringify({ seats: stored }));
    expect(migrateSeatsConfiguration({ HOME: home }, undefined, undefined, NO_TERMINALS)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8')).seats.routing)
      .toEqual({ ...DEFAULT_SEATS_CONFIG.routing, claude_saving_below_remaining: 30 });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('update renames retired seats, remaps routing, strips disallowed fleet roles, and preserves stored runtimes', () => {
  const home = mkdtempSync(join(tmpdir(), 'council-migration-'));
  try {
    const directory = join(home, '.repo-harness');
    mkdirSync(directory);
    const path = join(directory, 'config.json');
    const env = { HOME: home };
    const { council: _council, ...roles } = ROLE_SEATS;
    const legacySeats = {
      ...roles,
      worker: newWorkerSeat(ASTRA_MEDIUM),
      'worker-deep': newWorkerSeat(ASTRA_XHIGH),
      planner: { runtime: 'claude', model: 'opus', advisor_model: null, effort: 'high', tools: ['net', 'read', 'shell'], fleet: ['deep-reasoner', 'explorer'] },
      'worker-important': { ...newWorkerSeat(OPUS_HIGH), fleet: ['deep-reasoner', 'explorer'] },
      'worker-important-fast': { ...newWorkerSeat(PI_NEON_HIGH), fleet: ['deep-reasoner', 'explorer'] },
      'gatekeeper-deep': { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex', model: 'gpt-6.1-terra' },
      'worker-light': { ...newWorkerSeat(PI_GLM_FLASH), fleet: ['explorer'] },
      routing: {
        ...ROUTING_LIMITS,
        important_deep: ['worker-important', 'worker-important-fast', 'worker-light', 'worker-deep'],
        important_fast: ['worker-important', 'worker-important-fast', 'worker', 'worker-light'],
        simple_deep: ['worker', 'worker-deep'],
        simple_fast: ['worker-light', 'worker'],
        frontend: ['worker-important', 'worker-important-fast'],
      },
      pi_sub_agent_models: { explorer: 'custom/model' },
    };
    const agents = { enabled: ['claude'], uses: { review: [] } };
    expect(decodeSeatsConfig(undefined).council).toBeNull();
    expect(() => decodeSeatsConfig(legacySeats)).toThrow(SeatsConfigMigrationRequiredError);
    writeFileSync(path, JSON.stringify({ seats: legacySeats, agents }));
    expect(migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS)).toBe(true);
    const migrated = readFileSync(path, 'utf8');
    const parsed = JSON.parse(migrated);
    expect(parsed.agents).toEqual(agents);
    for (const retired of ['planner', 'worker-important', 'worker-important-fast', 'gatekeeper-deep', 'worker', 'worker-light']) expect(retired in parsed.seats).toBe(false);
    expect(parsed.seats.council).toEqual({ runtime: 'claude', model: 'fable', advisor_model: null, effort: 'high', tools: ['net', 'read', 'shell'], fleet: ['explorer'] });
    // A stored seat keeps its allowed sub-agent, also the Google AI Ultra seat, which gets none when it is new.
    expect(parsed.seats.workers).toEqual({ ...workerSeats(ASTRA_MEDIUM, ASTRA_XHIGH, OPUS_HIGH, PI_GLM_FLASH),
      'worker-pi-neon-high': { ...newWorkerSeat(PI_NEON_HIGH), fleet: ['explorer'] } });
    expect(parsed.seats.routing).toEqual({ ...DEFAULT_SEATS_CONFIG.routing,
      deep: routeList('worker-opus-high', 'worker-pi-neon-high', 'worker-astra-xhigh', 'worker-astra-medium', 'worker-glm-flash-high'),
      normal: routeList('worker-opus-high', 'worker-pi-neon-high', 'worker-astra-medium', 'worker-glm-flash-high'),
      fast: routeList('worker-astra-medium', 'worker-glm-flash-high'),
      frontend: routeList('worker-opus-high', 'worker-pi-neon-high') });
    expect(parsed.seats.pi_sub_agent_models).toEqual({ explorer: 'custom/model' });
    expect(migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS)).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(migrated);

    // A section without `routing` takes each list from the seats that it holds.
    const minimalLegacy = {
      orchestrator: DEFAULT_SEATS_CONFIG.orchestrator,
      worker: newWorkerSeat(ASTRA_MEDIUM),
    };
    writeFileSync(path, JSON.stringify({ seats: minimalLegacy, agents }));
    expect(migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS)).toBe(true);
    const backfilled = JSON.parse(readFileSync(path, 'utf8')).seats;
    expect(backfilled.workers).toEqual(workerSeats(ASTRA_MEDIUM));
    expect(backfilled.routing).toEqual({
      ...DEFAULT_SEATS_CONFIG.routing,
      normal: routeList('worker-astra-medium'),
      fast: routeList('worker-astra-medium'),
    });
    expect(backfilled.custom).toBeUndefined();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('update replaces each retired seat model with the current one at the same effort, and leaves custom models', () => {
  const custom = { runtime: 'codex', model: 'private-model', effort: 'high' } as const;
  const sol = { runtime: 'codex', model: 'gpt-6.2-sol', effort: 'high' } as const;
  const solPi = { runtime: 'pi', model: 'magpie/codex/gpt-6.2-sol', effort: 'medium' } as const;
  const solTwin = { runtime: 'codex', model: 'gpt-6.2-sol', effort: 'medium' } as const;
  const customId = workerSeatId(custom), solId = workerSeatId(sol), solPiId = workerSeatId(solPi), solTwinId = workerSeatId(solTwin);
  const tools = ['edit', 'read', 'shell'];
  const override = { runtime: 'codex', model: 'gpt-6.1-terra', effort: 'high', authorized_at: '2026-12-01T00:00:00.000Z' };
  const seats = { ...DEFAULT_SEATS_CONFIG,
    orchestrator: { ...DEFAULT_SEATS_CONFIG.orchestrator, runtime: 'pi', model: 'magpie/codex/gpt-6.2-sol', effort: 'medium', tools: ['read', 'shell'] },
    gatekeeper: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'pi', model: 'magpie/codex/gpt-6.2-sol' },
    // The name of a retired Pi provider is a custom model id on Codex.
    reviewer: { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: 'codex', model: 'antigravity-acp' },
    workers: { ...workerSeats(custom, solPi, solTwin), [solId]: { ...newWorkerSeat(sol), tools, harness: 'lean' }, 'worker-astra-medium': { ...newWorkerSeat(ASTRA_MEDIUM), tools } },
    pi_sub_agent_models: { explorer: 'magpie/codex/gpt-6.2-sol' },
    routing: { ...DEFAULT_SEATS_CONFIG.routing, low_quota_explorer: { model: 'gpt-6.2-sol', effort: 'low' }, deep: routeList(solId, customId), normal: routeList(solTwinId, 'worker-astra-medium', solPiId), fast: routeList(solTwinId),
      frontend: [{ seat: solTwinId, priority: 3 }, { seat: customId, priority: 2 }, { seat: 'worker-astra-medium', priority: 1 }] } };
  withSeatsHome({ seats, seat_overrides: { 'gatekeeper-light': override, orchestrator: override } }, (path, env) => {
    const original = readFileSync(path, 'utf8');
    expect(() => migrateSeatsConfiguration(env, undefined, undefined, id => id === solId ? ['task/1'] : [])).toThrow(`${solId} (task/1)`);
    expect(readFileSync(path, 'utf8')).toBe(original);
    const changes: string[] = [];
    expect(migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS, change => changes.push(change))).toBe(true);
    const migrated = JSON.parse(readFileSync(path, 'utf8'));
    expect(migrated.seats).toEqual({ ...seats,
      // The orchestrator seat refuses Astra, so it gets the default route and keeps its tools.
      orchestrator: { ...DEFAULT_SEATS_CONFIG.orchestrator, tools: ['read', 'shell'] },
      gatekeeper: { ...seats.gatekeeper, model: 'magpie/codex/gpt-6.3-astra' },
      // The Astra worker that the user already had keeps its own tools, and takes the routes of its Sol twin.
      workers: { ...workerSeats(custom), 'worker-astra-high': { ...newWorkerSeat(sol), model: 'gpt-6.3-astra', tools, harness: 'lean' }, 'worker-astra-medium': { ...newWorkerSeat(ASTRA_MEDIUM), tools },
        'worker-pi-astra-medium': { ...newWorkerSeat(solPi), model: 'magpie/codex/gpt-6.3-astra' } },
      pi_sub_agent_models: { explorer: 'magpie/codex/gpt-6.3-astra' },
      routing: { ...seats.routing, low_quota_explorer: { model: 'haiku', effort: 'low' }, deep: routeList('worker-astra-high', customId),
        normal: [{ seat: 'worker-astra-medium', priority: 1 }, { seat: 'worker-pi-astra-medium', priority: 3 }], fast: routeList('worker-astra-medium'),
        frontend: [{ seat: customId, priority: 2 }, { seat: 'worker-astra-medium', priority: 1 }] } });
    expect(migrated.seat_overrides).toEqual({ 'gatekeeper-light': { ...override, model: 'gpt-6.3-astra' }, orchestrator: { ...override, model: 'gpt-6.3-astra' } });
    expect(changes).toContain('seats.gatekeeper.model: magpie/codex/gpt-6.2-sol is now magpie/codex/gpt-6.3-astra.');
    expect(changes).toEqual(expect.arrayContaining(['seats.orchestrator.model: magpie/codex/gpt-6.2-sol is now opus.',
      'seats.orchestrator.runtime: pi is now claude.', 'seats.orchestrator.effort: medium is now high.',
      `Worker seat ${solTwinId} had other settings than worker-astra-medium. worker-astra-medium keeps its own tools and sub-agents.`]));
    expect(changes).toContain('seat_overrides.gatekeeper-light.model: gpt-6.1-terra is now gpt-6.3-astra.');
    expect(changes).toContain(`Worker seat ${solTwinId} is now worker-astra-medium, also in its routes.`);
    expect(changes.join()).not.toContain('private-model');
    expect(readSeatsConfiguration(env).seats.gatekeeper.model).toBe('magpie/codex/gpt-6.3-astra');
    expect(migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS)).toBe(false);
  });
});

test('update names each retired worker whose settings the merged worker does not keep', () => {
  const sol = { runtime: 'codex', model: 'gpt-6.2-sol', effort: 'high' } as const, terra = { ...sol, model: 'gpt-6.1-terra' } as const;
  const [first, second] = [workerSeatId(sol), workerSeatId(terra)].sort() as [string, string];
  const seats = { ...DEFAULT_SEATS_CONFIG, workers: { [first]: { ...newWorkerSeat(first === workerSeatId(sol) ? sol : terra), tools: ['read', 'shell'] },
    [second]: newWorkerSeat(first === workerSeatId(sol) ? terra : sol) } };
  withSeatsHome({ seats }, (path, env) => {
    const changes: string[] = [];
    expect(migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS, change => changes.push(change))).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8')).seats.workers).toEqual({ 'worker-astra-high': { ...newWorkerSeat({ ...sol, model: 'gpt-6.3-astra' }), tools: ['read', 'shell'] } });
    expect(changes).toContain(`Worker seat ${second} had other settings than worker-astra-high. worker-astra-high keeps its own tools and sub-agents.`);
  });
});

test.each([
  { name: 'Claude is on', enabled: ['claude', 'codex', 'pi'], fleet: ['explorer'], override: 'codex', seat: 'claude', left: ['explorer'], kept: true },
  { name: 'only Pi can lead', enabled: ['codex', 'pi'], fleet: ['explorer'], zai: 'test-key', override: null, seat: 'pi', left: ['explorer'], kept: true },
  { name: 'Pi cannot start the explorer without a key', enabled: ['codex', 'pi'], fleet: ['explorer'], override: null, seat: 'pi', left: [], kept: true, note: 'seats.orchestrator.fleet: explorer is removed.' },
  { name: 'Pi cannot start the explorer on another model', enabled: ['codex', 'pi'], fleet: ['explorer'], zai: 'test-key', explorer: 'magpie/other/model', override: null, seat: 'pi', left: [], kept: true, note: 'seats.orchestrator.fleet: explorer is removed.' },
  { name: 'the owner route fits only the Pi seat', enabled: ['claude', 'codex', 'pi'], fleet: [], override: 'codex', seat: 'pi', left: [], kept: true },
  { name: 'the active owner route can start the explorer', enabled: ['codex', 'pi'], fleet: ['explorer'], override: 'codex', seat: 'pi', left: ['explorer'], kept: true },
  { name: 'only a retired sub-agent is stored', enabled: ['claude', 'codex', 'pi'], fleet: ['gatekeeper'], override: 'codex', seat: 'pi', left: [], kept: true },
  { name: 'the owner route fits no seat', enabled: ['claude', 'codex'], fleet: ['gatekeeper'], override: 'codex', seat: 'claude', left: [], kept: false, note: 'seat_overrides.orchestrator is removed' },
  { name: 'no host that is on can lead, and the owner route fits only the Pi seat', enabled: ['codex'], fleet: [], override: 'codex', seat: 'pi', left: [], kept: true, note: 'Its saved route now uses pi, which is off.' },
  { name: 'Pi cannot start on Windows', enabled: ['codex', 'pi'], fleet: ['explorer'], platform: 'win32', override: null, seat: 'pi', left: ['explorer'], kept: true, note: 'The orchestrator seat cannot start: Google AI Ultra Pi seats require a macOS or Linux OS seat sandbox.' },
  { name: 'the Pi provider is marked unavailable', enabled: ['codex', 'pi'], fleet: ['explorer'], unavailable: ['google-ai-ultra'], override: null, seat: 'pi', left: ['explorer'], kept: true, note: 'The orchestrator seat cannot start: pi provider google-ai-ultra unavailable.' },
  { name: 'the Pi provider is marked unavailable by its retired name', enabled: ['codex', 'pi'], fleet: ['explorer'], unavailable: ['antigravity-acp'], override: null, seat: 'pi', left: ['explorer'], kept: true, note: 'The orchestrator seat cannot start: pi provider google-ai-ultra unavailable.' },
  { name: 'no host that is on can lead', enabled: ['codex'], fleet: ['explorer'], override: null, seat: 'claude', left: ['explorer'], kept: true, note: 'No host that is on has a default route for the orchestrator seat. Its saved route now uses claude, which is off.' },
])('update moves a retired orchestrator seat to a route that can start: $name', ({ enabled, fleet, zai, platform = 'linux', unavailable = [], explorer, override, seat, left, kept, note }) => {
  const target = DEFAULT_SEAT_CANDIDATES.orchestrator.find(({ runtime }) => runtime === seat)!;
  const orchestrator = { ...DEFAULT_SEATS_CONFIG.orchestrator, runtime: 'codex', model: 'gpt-6.2-sol', fleet };
  const seats = { ...DEFAULT_SEATS_CONFIG, orchestrator, routing: { ...DEFAULT_SEATS_CONFIG.routing, unavailable_pi_providers: unavailable }, ...(explorer === undefined ? {} : { pi_sub_agent_models: { explorer } }) };
  const seat_overrides = override === null ? {} : { orchestrator: { runtime: override, model: 'private-model', effort: 'high', authorized_at: '2026-12-01T00:00:00.000Z' } };
  withSeatsHome({ agents: { enabled, uses: { review: [] } }, seats, seat_overrides }, (path, home) => {
    const env = { ...home, ...(zai === undefined ? {} : { ZAI_API_KEY: zai }) };
    const changes: string[] = [];
    expect(migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS, change => changes.push(change), platform)).toBe(true);
    const migrated = JSON.parse(readFileSync(path, 'utf8'));
    expect(migrated.seats.orchestrator).toEqual({ ...target, fleet: left });
    expect(migrated.seat_overrides).toEqual(kept ? seat_overrides : {});
    const special = changes.filter(change => /^(seat_overrides\.orchestrator is|seats\.orchestrator\.fleet|No host|The orchestrator seat)/u.test(change));
    expect(special).toEqual(note === undefined ? [] : [expect.stringContaining(note)]);
    const { seats: read } = readSeatsConfiguration(env);
    if (!note?.startsWith('The orchestrator seat cannot start')) expect(piUltraSeatRestriction(read.orchestrator, { zaiEnvAuth: zai !== undefined, piSubAgentModels: read.pi_sub_agent_models })).toBeNull();
    expect(migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS)).toBe(false);
  });
});

test('update removes retired Codex hyper and agy saving thresholds once, preserves other settings, and refuses malformed sections without writing', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-hyper-migration-'));
  try {
    mkdirSync(join(home, '.repo-harness'));
    const path = join(home, '.repo-harness', 'config.json');
    const seats = { ...DEFAULT_SEATS_CONFIG,
      orchestrator: { ...DEFAULT_SEATS_CONFIG.orchestrator, runtime: 'pi', model: 'magpie/codex/gpt-6-astra', effort: null },
      routing: { ...DEFAULT_SEATS_CONFIG.routing, claude_saving_below_remaining: 30 } };
    for (const threshold of [0, 50, 100]) {
      for (const legacy of [
        { codex_hyper_at_or_above_remaining: threshold },
        { agy_saving_below_remaining: threshold },
        { codex_hyper_at_or_above_remaining: threshold, agy_saving_below_remaining: 25 },
      ]) {
        const stored = { ...seats, routing: { ...seats.routing, ...legacy } };
        expect(() => decodeSeatsConfig(stored)).toThrow(expect.objectContaining({ code: 'seats_config_migration_required' }));
        writeFileSync(path, JSON.stringify({ seats: stored, security: { mode: 'strict' } }));
        expect(migrateSeatsConfiguration({ HOME: home })).toBe(true);
        const migrated = readFileSync(path, 'utf8');
        expect(JSON.parse(migrated)).toEqual({ seats, security: { mode: 'strict' } });
        expect(migrateSeatsConfiguration({ HOME: home })).toBe(false);
        expect(readFileSync(path, 'utf8')).toBe(migrated);
      }
    }
    for (const routing of [
      ...[-1, 101, null, '50'].map(value => ({ ...seats.routing, codex_hyper_at_or_above_remaining: value })),
      ...[-1, 101, null, '25'].map(value => ({ ...seats.routing, agy_saving_below_remaining: value })),
      { ...seats.routing, codex_hyper_at_or_above_remaining: 50, agy_saving_below_remaining: '25' },
      { ...seats.routing, agy_saving_below_remaining: 25, extra: true },
      { ...seats.routing, codex_hyper_at_or_above_remaining: 50, claude_saving_below_remaining: -1 },
    ]) {
      const original = JSON.stringify({ seats: { ...seats, routing } });
      expect(() => decodeSeatsConfig({ ...seats, routing })).toThrow('seats_config_invalid');
      writeFileSync(path, original);
      expect(() => migrateSeatsConfiguration({ HOME: home })).toThrow('seats_config_invalid');
      expect(readFileSync(path, 'utf8')).toBe(original);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('update strips retired fleet roles once and leaves the saved seats ready for all three launchers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'seat-fleet-migration-'));
  try {
    const directory = join(home, '.repo-harness');
    mkdirSync(directory);
    const path = join(directory, 'config.json');
    const bun = join(home, 'bun');
    writeExecutable(home, bun, '#!/bin/bash\nif [[ "$1" == "--version" ]]; then echo 1.4.0; fi\nexit 0\n');
    writeIdleHc(home);
    const env = { ...sanitizedChildEnv(home), PATH: [home, process.env.PATH].filter(Boolean).join(delimiter), REPO_HARNESS_HOME: directory, REPO_HARNESS_BUN_EXECUTABLE: bun };
    const legacyFleet = ['deep-reasoner', 'deep-worker', 'explorer', 'fast-worker', 'gatekeeper', 'harness-evaluator', 'root-cause-prover'];
    const codex = { runtime: 'codex', model: 'custom-codex-model', effort: 'low' } as const;
    const claude = { runtime: 'claude', model: 'custom-claude-model', effort: 'high' } as const;
    const solPi = { runtime: 'pi', model: 'magpie/codex/gpt-6.2-sol', effort: null } as const;
    const seats = { ...ROLE_SEATS,
      orchestrator: { ...ROLE_SEATS.orchestrator, fleet: ['gatekeeper'] },
      'worker-neon': { ...newWorkerSeat(PI_NEON_HIGH), fleet: legacyFleet },
      worker: { ...newWorkerSeat(codex), fleet: legacyFleet },
      'worker-opus': { ...newWorkerSeat(claude), fleet: legacyFleet },
      'worker-light': { ...newWorkerSeat(solPi), fleet: legacyFleet },
      routing: { ...ROUTING_LIMITS, claude_saving_below_remaining: 35, important_deep: ['worker-opus'], important_fast: ['worker', 'worker-neon'],
        simple_deep: [], simple_fast: ['worker-light', 'worker'], frontend: ['worker-neon', 'worker-opus'] },
    };
    const agents = { enabled: ['claude', 'codex', 'pi'], uses: { review: [] } };
    const original = JSON.stringify({ agents, seats, custom: 'keep me' });
    writeFileSync(path, original);
    expect(() => decodeSeatsConfig(JSON.parse(readFileSync(path, 'utf8')).seats)).toThrow(SeatsConfigMigrationRequiredError);
    const update = runGlobalRuntimeSetup({
      sourceRoot: ROOT, cwd: home, plugins: [], updateMode: true, installCli: false,
      syncSkill: false, hostAdapters: false, externalSkills: false, env,
    });
    expect(update.exitCode, update.stdout).toBe(0);
    expect(update.steps).toContainEqual(expect.objectContaining({ step: 'migrate seats configuration', status: 'ok',
      detail: expect.stringContaining('Wrote the migrated seat configuration. seats.worker-light.model: magpie/codex/gpt-6.2-sol is now magpie/codex/gpt-6.3-astra.') }));
    const backup = readdirSync(directory).find(name => name.startsWith('config.json.bak-'))!;
    expect(readFileSync(join(directory, backup), 'utf8')).toBe(original);
    const migrated = readSeatsConfiguration(env);
    const codexId = workerSeatId(codex);
    const claudeId = workerSeatId(claude);
    const movedPi = { ...solPi, model: 'magpie/codex/gpt-6.3-astra' } as const;
    const solId = workerSeatId(movedPi);
    const piId = workerSeatId(PI_NEON_HIGH);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ agents, custom: 'keep me', seats: { ...ROLE_SEATS,
      orchestrator: { ...ROLE_SEATS.orchestrator, fleet: [] },
      workers: { ...workerSeats(codex, claude, movedPi), [piId]: { ...newWorkerSeat(PI_NEON_HIGH), fleet: ['explorer'] } },
      routing: { ...ROUTING_LIMITS, claude_saving_below_remaining: 35, deep: routeList(claudeId), normal: routeList(codexId, piId),
        fast: routeList(solId, codexId), frontend: routeList(piId, claudeId) },
    } });
    expect(migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS)).toBe(false);

    const saved = { ...migrated.seats, workers: { ...migrated.seats.workers, [codexId]: { ...migrated.seats.workers[codexId]!, tools: ['edit', 'read', 'shell'] as const } } };
    expect((await applySeatsSettings({ expected_revision: migrated.revision, seats: saved }, env)).changed_keys).toEqual([`seats.workers.${codexId}.tools`]);
    const current = readSeatsConfiguration(env).seats;
    expect(current).toEqual(saved);
    const codexLaunch = buildSeatLaunch(codexId, current.workers[codexId]!, 'seats', []);
    expect(codexLaunch.argv).toEqual(expect.arrayContaining(['codex', 'custom-codex-model']));
    expect(codexLaunch.brief).toContain('`explorer`');
    const claudeLaunch = buildSeatLaunch(claudeId, current.workers[claudeId]!, 'seats', legacyFleet);
    expect(claudeLaunch.argv).toEqual(expect.arrayContaining(['claude', 'custom-claude-model', '--disallowedTools', 'Agent(deep-reasoner)']));
    expect(claudeLaunch.brief).toContain('`explorer`');
    const piSeat = current.workers[piId]!;
    const roles = writePiFleetRoles(piSeat.fleet, env);
    const pi = buildSeatLaunch(piId, piSeat, 'seats', [], { piRoleDirectory: roles });
    expect(pi.argv).toEqual(expect.arrayContaining(['pi', `PI_SUBAGENT_EXTRA_AGENT_DIRS=${roles}`]));
    expect(readdirSync(roles).sort()).toEqual(['rh-explorer.md']);

    const malformed = JSON.stringify({ seats: { ...seats, worker: { ...seats.worker, fleet: ['fast-worker', 'unknown-role'] } } });
    writeFileSync(path, malformed);
    expect(() => migrateSeatsConfiguration(env, undefined, undefined, NO_TERMINALS)).toThrow(`seats_config_invalid: seats.workers.${codexId}.fleet`);
    expect(readFileSync(path, 'utf8')).toBe(malformed);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('update keeps one exact configuration backup for update migrations, skips unchanged files and stops on backup failure', () => {
  const timestamp = '2026-11-17T00:00:00.000Z';
  const clock = spyOn(Date.prototype, 'toISOString').mockReturnValue(timestamp);
  try {
    for (const kind of ['both', 'threshold-only', 'brain-only', 'unchanged', 'backup-failure', 'malformed-agy-threshold', 'malformed-docs'] as const) {
      const home = mkdtempSync(join(tmpdir(), 'update-config-backup-'));
      try {
        const directory = join(home, '.repo-harness');
        mkdirSync(directory);
        const path = join(directory, 'config.json');
        const backup = `${path}.bak-${timestamp.replace(/[:.]/g, '-')}-update`;
        const base = kind === 'both' ? PI_ACP_RETIRED_SEATS : PI_ACP_SEATS;
        const routing = kind === 'brain-only' || kind === 'unchanged' || kind === 'malformed-docs' ? base.routing
          : kind === 'malformed-agy-threshold' ? { ...base.routing, agy_saving_below_remaining: '25' }
          : { ...base.routing, codex_hyper_at_or_above_remaining: 70, agy_saving_below_remaining: 25 };
        const seats = kind === 'both' || kind === 'backup-failure'
          ? { ...base, routing, 'gatekeeper-fallback': undefined } : { ...base, routing };
        const stored = kind === 'both' ? { ...seats, 'worker-neon': { ...PI_ACP_RETIRED_SEATS['worker-neon'], model: 'magpie/agy-cli/gemini-4-neon' } } : seats;
        const override = { runtime: 'pi', effort: 'medium', authorized_at: '2026-11-17T00:00:00.000Z' };
        const currentAgents = { enabled: ['claude', 'codex'], uses: { review: ['codex'] } };
        const original = Buffer.from(`${JSON.stringify({ seats: stored,
          ...(kind === 'threshold-only' || kind === 'malformed-docs' ? { agents: {
            enabled: currentAgents.enabled, uses: { docs: ['claude'], ...currentAgents.uses },
            default_docs: kind === 'threshold-only' ? 'claude' : 'codex',
          } } : {}),
          ...(kind === 'both' ? { seat_overrides: { 'gatekeeper-light': { ...override, model: 'magpie/agy-cli/gemini-4-carbon' } } } : {}),
          ...(kind === 'unchanged' || kind === 'threshold-only' || kind === 'malformed-agy-threshold' ? {} : { brainRoot: '/old-vault' }), custom: '雪',
        }, null, 4)}\r\n`);
        writeFileSync(path, original);
        if (kind === 'malformed-agy-threshold') {
          expect(() => decodeSeatsConfig(JSON.parse(original.toString('utf8')).seats)).toThrow('seats_config_invalid');
        }
        if (kind === 'backup-failure') mkdirSync(backup);
        const bun = join(home, 'bun');
        writeExecutable(home, bun, '#!/bin/bash\nif [[ "$1" == "--version" ]]; then echo 1.4.0; fi\nexit 0\n');
        writeIdleHc(home);
        const runUpdate = () => runGlobalRuntimeSetup({
          sourceRoot: ROOT, cwd: home, plugins: [], updateMode: true, installCli: false,
          syncSkill: false, hostAdapters: false, externalSkills: false,
          env: { ...sanitizedChildEnv(home), HOME: home, PATH: [home, process.env.PATH].filter(Boolean).join(delimiter), REPO_HARNESS_HOME: directory, BUN_INSTALL: join(home, '.bun'), REPO_HARNESS_BUN_EXECUTABLE: bun },
        });
        const result = runUpdate();
        const backups = readdirSync(directory).filter(name => name.startsWith('config.json.bak-'));
        if (kind === 'backup-failure') {
          expect(result.exitCode).toBe(1);
          expect(result.steps.at(-1)).toMatchObject({ step: 'migrate seats configuration', status: 'failed' });
          expect(result.steps.at(-1)?.detail).toContain(backup);
          expect(result.steps.at(-1)?.detail).toContain('retry');
          expect(readFileSync(path)).toEqual(original);
          expect(lstatSync(backup).isDirectory()).toBe(true);
          continue;
        }
        if (kind === 'malformed-docs') {
          expect(result.exitCode).toBe(1);
          expect(result.steps.at(-1)).toMatchObject({ step: 'remove retired docs host settings', status: 'failed' });
          expect(readFileSync(path)).toEqual(original);
          expect(backups).toEqual([]);
          continue;
        }
        if (kind === 'malformed-agy-threshold') {
          expect(result.exitCode).toBe(1);
          expect(result.steps.at(-1)).toMatchObject({ step: 'migrate seats configuration', status: 'failed', detail: 'seats_config_invalid: seats.routing.agy_saving_below_remaining' });
          expect(readFileSync(path)).toEqual(original);
          expect(backups).toEqual([]);
          continue;
        }
        expect(result.steps.find(step => step.step === 'migrate seats configuration')?.status, result.stdout).toBe(kind === 'both' || kind === 'threshold-only' ? 'ok' : 'skipped');
        expect(result.steps.find(step => step.step === 'remove the retired brainRoot configuration key')?.status).toBe(kind === 'unchanged' || kind === 'threshold-only' ? 'skipped' : 'ok');
        expect(backups).toEqual(kind === 'unchanged' ? [] : [backup.slice(directory.length + 1)]);
        if (kind === 'unchanged') expect(readFileSync(path)).toEqual(original);
        else {
          expect(readFileSync(backup)).toEqual(original);
          expect(result.stdout).toContain(backup);
          expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ seats: PI_ACP_SEATS, custom: '雪',
            ...(kind === 'threshold-only' ? { agents: currentAgents } : {}),
            ...(kind === 'both' ? { seat_overrides: { 'gatekeeper-light': { ...override, model: 'google-ai-ultra/gemini-4-carbon' } } } : {}),
          });
          if (kind === 'threshold-only') {
            expect(result.steps.find(step => step.step === 'remove retired docs host settings')?.status).toBe('ok');
            const migratedBytes = readFileSync(path);
            const rerun = runUpdate();
            expect(rerun.exitCode, rerun.stdout).toBe(0);
            expect(rerun.steps.find(step => step.step === 'migrate seats configuration')?.status).toBe('skipped');
            expect(rerun.steps.find(step => step.step === 'remove retired docs host settings')?.status).toBe('skipped');
            expect(readFileSync(path)).toEqual(migratedBytes);
            expect(readdirSync(directory).filter(name => name.startsWith('config.json.bak-'))).toEqual(backups);
          }
        }
      } finally { rmSync(home, { recursive: true, force: true }); }
    }
  } finally { clock.mockRestore(); }
});

test('update preflight stops on a refused mcp.local.json before the seats write and quotes no file content', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-mcp-preflight-'));
  const home = join(tmp, 'home');
  const fakeBin = join(tmp, 'bin');
  try {
    mkdirSync(join(home, '.repo-harness'), { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    const bunLog = join(tmp, 'bun.log');
    writeExecutable(tmp, join(fakeBin, 'bun'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${bunLog}"\nif [[ "\${1:-}" == "--version" ]]; then echo 1.3.14; fi\nexit 0\n`);
    const config = join(home, '.repo-harness', 'config.json');
    writeFileSync(config, JSON.stringify({ seats: { ...DEFAULT_SEATS_CONFIG, 'gatekeeper-fallback': undefined } }));
    const before = readFileSync(config, 'utf8');
    const run = () => runGlobalRuntimeSetup({
      sourceRoot: ROOT, cwd: tmp, plugins: ['mcp'], mcpLocalConfigCheck: checkMcpLocalConfigFile, installCli: false, updateMode: true, syncSkill: false, hostAdapters: false, externalSkills: false,
      env: { ...sanitizedChildEnv(home), HOME: home, REPO_HARNESS_HOME: join(home, '.repo-harness'), BUN_INSTALL: join(home, '.bun'), PATH: `${fakeBin}:${process.env.PATH ?? ''}`, REPO_HARNESS_BUN_EXECUTABLE: join(fakeBin, 'bun') },
    });
    const mcp = join(home, '.repo-harness', 'mcp.local.json');
    writeFileSync(mcp, '{"version":2,"permissions":{"allowedRoots":["/private/secret-root"]}}');
    const refused = run();
    expect(refused.exitCode).toBe(1);
    expect(refused.steps.at(-1)).toMatchObject({ step: 'check MCP local config', status: 'failed', detail: expect.stringContaining('unsupported version; set "version": 3.') });
    expect(refused.steps.some(step => step.step === 'migrate seats configuration')).toBe(false);
    expect(readFileSync(config, 'utf8')).toBe(before);
    expect(existsSync(bunLog)).toBe(false);
    writeFileSync(mcp, '{"version":3,"permissions":{"allowedRoots":"/private/secret-root"}}');
    expect(run().stdout).toContain('permissions.allowedRoots must be an array');
    writeFileSync(mcp, '{"version":["/private/secret-root"]}');
    expect(run().stdout).not.toContain('secret-root');
    writeFileSync(mcp, '{"allowedRoots": ["/private/secret-root"] oops');
    const malformed = run();
    expect(malformed.exitCode).toBe(1);
    expect(malformed.stdout).toContain('the file is not valid JSON.');
    expect(malformed.stdout).not.toContain('secret-root');
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

// An explicit list never grows, so a host `pi` on the developer PATH cannot change the recorded selection.
function recordExplicitFullSelection(home: string, plugins: readonly PluginId[] = FULL_PLUGINS): void {
  recordInstallOwnership([], { HOME: home });
  const path = installStateFixturePath({ HOME: home });
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf-8')), ...versions(plugins), selection: plugins }));
}

function singleFileSkillIntegrity(content: string): string {
  const hash = createHash('sha256');
  hash.update(`F\0SKILL.md\0${Buffer.byteLength(content)}\0`);
  hash.update(content);
  hash.update('\0');
  return `sha256:${hash.digest('hex')}`;
}

function singleFileManagedTreeHash(content: string): string {
  const hash = createHash('sha256');
  hash.update('F\0SKILL.md\0');
  hash.update(content);
  hash.update('\0');
  return `sha256:${hash.digest('hex')}`;
}

function writeExecutable(temporaryRoot: string, filePath: string, content: string): void {
  bunStubPath(temporaryRoot, filePath);
  const interpreter = content.split('\n', 1)[0];
  if (interpreter === '#!/bin/sh' || interpreter === '#!/bin/bash') {
    writeShellExecutableFixture(temporaryRoot, filePath, content);
    return;
  }
  writeFileSync(filePath, content);
  chmodSync(filePath, 0o755);
}

function setupCheckoutFixture(home: string, source: string): void {
  const manifest = readFileSync(join(source, 'package.json'), 'utf8');
  if (!existsSync(join(source, 'tsconfig.json'))) {
    writeFileSync(join(source, 'tsconfig.json'), '{}\n');
  }
  const cli = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness');
  if (!existsSync(join(cli, 'package.json'))) {
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, 'package.json'), manifest);
  }
}

// scripts/check-agent-tooling.sh (invoked by the CodeGraph configure step)
// resolves `skills` from PATH; the probe itself only runs under
// --probe-skills-cli. This stub keeps both paths off the real installation.
function writeFakeSkillsCli(temporaryRoot: string, fakeBin: string): void {
  writeExecutable(temporaryRoot,
    join(fakeBin, 'skills'),
    `#!/bin/bash\nif [[ "$*" == "ls -g --json" ]]; then echo '[]'; exit 0; fi\nexit 1\n`,
  );
}

function writeOfficialCodexPluginFixture(pluginRoot: string): void {
  mkdirSync(join(pluginRoot, 'scripts'), { recursive: true });
  mkdirSync(join(pluginRoot, '.claude-plugin'), { recursive: true });
  mkdirSync(join(pluginRoot, 'schemas'), { recursive: true });
  writeFileSync(join(pluginRoot, 'scripts', 'codex-companion.mjs'), '// fixture\n');
  writeFileSync(join(pluginRoot, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'codex',
    version: '1.0.6',
    author: { name: 'OpenAI' },
  }));
  writeFileSync(join(pluginRoot, 'schemas', 'review-output.schema.json'), JSON.stringify({
    required: ['verdict', 'summary', 'findings', 'next_steps'],
    properties: {
      verdict: { enum: ['approve', 'needs-attention'] },
      findings: { items: { properties: { severity: { enum: ['critical', 'high', 'medium', 'low'] } } } },
    },
  }));
}

function writeReadyOfficialCodexPluginCli(temporaryRoot: string, fakeBin: string, home: string): void {
  const pluginRoot = join(home, '.claude', 'plugins', 'cache', 'openai-codex', 'codex', '1.0.6');
  writeOfficialCodexPluginFixture(pluginRoot);
  writeExecutable(temporaryRoot, join(fakeBin, 'claude'), [
    '#!/bin/bash',
    'if [[ "$*" == "plugin list --json" ]]; then',
    `  printf '%s\\n' '${JSON.stringify([{ id: 'codex@openai-codex', version: '1.0.6', enabled: true, installPath: pluginRoot }])}'`,
    '  exit 0',
    'fi',
    'exit 9',
    '',
  ].join('\n'));
}

/**
 * List every entry under `root`, but stop at a symbolic link instead of walking its target.
 * The global package fixture at `.bun/install/global/node_modules/repo-harness` links into the
 * checkout, so walking it would list files that parallel test processes write there, such as
 * junit XML under `.ai/harness/runs/junit/`. The link itself stays in the listing.
 */
function listTreeWithoutSymlinkDescent(root: string, prefix = ''): string[] {
  return readdirSync(prefix ? join(root, prefix) : root, { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix ? join(prefix, entry.name) : entry.name;
    if (entry.isSymbolicLink() || !entry.isDirectory()) return [relative];
    return [relative, ...listTreeWithoutSymlinkDescent(root, relative)];
  });
}

function sanitizedChildEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun') };
  // Machine shells (zshenv) can export an explicit node runtime authority that
  // outranks PATH resolution; these tests fake node via fakeBin-first PATH and
  // must resolve exactly like CI, where no such export exists.
  delete env.REPO_HARNESS_NODE_BIN;
  return env;
}

const workflow = renderHarnessWorkflowBlock(ROOT);
function setupFakeSource(root: string): void {
  mkdirSync(join(root, 'assets', 'reference-configs'), { recursive: true });
  copyFileSync(join(ROOT, 'assets/reference-configs/harness-workflow.md'), join(root, 'assets/reference-configs/harness-workflow.md'));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'assets', 'skills', 'repo-harness-cross-review'), { recursive: true });
  // installMermaidSkill()/syncCrossReviewSkills() now read
  // sourceRoot's skill-surface manifest (see loadSkillSurfaceCatalog in
  // global-runtime.ts); a real copy keeps this synthetic package tree
  // loadable exactly like the real repo.
  mkdirSync(join(root, 'assets', 'skill-commands'), { recursive: true });
  copyFileSync(
    join(ROOT, 'assets', 'skill-commands', 'manifest.json'),
    join(root, 'assets', 'skill-commands', 'manifest.json'),
  );
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'repo-harness', version: '9.9.9' }, null, 2));
  writeFileSync(join(root, 'assets', 'skills', 'repo-harness-cross-review', 'SKILL.md'), 'repo-harness-cross-review\n');
  writeExecutable(root,
    join(root, 'scripts', 'sync-codex-installed-copies.sh'),
    '#!/bin/bash\nset -euo pipefail\necho "sync runtime link=${REPO_HARNESS_LINK_INSTALLED_COPIES:-unset} profile=${REPO_HARNESS_HOST_PROFILE:-unset}"\n',
  );
  writeExecutable(root,
    join(root, 'scripts', 'install-agent-fleet.sh'),
    '#!/bin/bash\nset -euo pipefail\necho "fleet installed"\n',
  );
}

function seedAntigravityStagedMermaid(home: string): void {
  const skill = join(home, '.agents', 'skills', 'mermaid');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '# mermaid\n');
}

test.skipIf(process.platform === 'win32')('opted-out runtime update refreshes the recorded Antigravity adapter and skips staged Mermaid links', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-antigravity-update-')));
  try {
    const home = join(tmp, 'home');
    const bin = join(tmp, 'bin');
    const source = join(tmp, 'source');
    const env = { ...sanitizedChildEnv(home), PATH: `${bin}:${process.env.PATH ?? ''}`, REPO_HARNESS_BUN_EXECUTABLE: process.execPath };
    mkdirSync(home);
    mkdirSync(bin);
    writeFakeHc(bin);
    setupFakeSource(source);
    seedGlobalPackageFixture(env);
    recordPluginSelection(env, [], []);
    seedAntigravityStagedMermaid(home);

    const options = { sourceRoot: source, cwd: tmp, target: 'both' as const, plugins: [], installCli: false, env };
    const gemini = join(home, '.gemini');
    const linked = join(tmp, 'user-gemini');
    mkdirSync(linked);
    symlinkSync(linked, gemini);
    for (const updateMode of [false, true]) {
      const result = runGlobalRuntimeSetup({ ...options, updateMode });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      expect(result.steps.find(step => step.step === 'refresh Antigravity runtime')).toBeUndefined();
      expect(readlinkSync(gemini)).toBe(linked);
      expect(readdirSync(linked)).toEqual([]);
    }
    rmSync(gemini);

    const installed = spawnSync(process.execPath, ['--no-env-file', join(ROOT, 'src/cli/index.ts'), 'install', '--target', 'antigravity'], {
      cwd: tmp, env, encoding: 'utf8',
    });
    expect(installed.status, installed.stdout + installed.stderr).toBe(0);
    const hooks = join(gemini, 'config', 'hooks.json');
    const skill = join(gemini, 'config', 'skills', 'mermaid');
    expect(lstatSync(skill, { throwIfNoEntry: false })).toBeUndefined();
    const movedEnv = { ...env, BUN_INSTALL: join(home, 'moved-bun') };
    const packageRoot = seedGlobalPackageFixture(movedEnv, { mutable: true });
    const updated = runGlobalRuntimeSetup({ ...options, updateMode: true, env: movedEnv, externalSkills: false });
    expect(updated.exitCode, updated.stdout + updated.stderr).toBe(0);
    expect(updated.steps.find(step => step.step === 'refresh Antigravity runtime')).toMatchObject({ status: 'ok' });
    expect(readFileSync(hooks, 'utf8')).toContain(join(packageRoot, 'dist/hook-entry.js'));
    expect(lstatSync(skill, { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(join(home, '.agents', 'skills', 'mermaid', 'SKILL.md'), 'utf8')).toBe('# mermaid\n');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')('runtime update adopts legacy package links across Codex, Claude and Antigravity', () => {
  withTempHome('rh-update-package-links', home => {
    const bin = join(home, 'probe-bin');
    mkdirSync(bin);
    writeFakeHc(bin);
    const env = {
      ...sanitizedChildEnv(home), PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
      REPO_HARNESS_BUN_EXECUTABLE: process.execPath,
      REPO_HARNESS_HOME: join(home, '.repo-harness'),
    };
    const packageRoot = seedGlobalPackageFixture(env);
    const plugins: readonly PluginId[] = [];
    recordPluginSelection(env, plugins);
    const catalog = loadSkillSurfaceCatalog();
    const selected = new Set(facadesForSelection(catalog, plugins));
    const roots = {
      codex: join(home, '.codex/skills'),
      claude: join(home, '.claude/skills'),
      antigravity: join(home, '.gemini/config/skills'),
    };
    const restored = join(roots.antigravity, 'repo-harness-check');
    // The legacy set includes links outside the current core-only selection.
    const legacy = (['codex', 'antigravity'] as const).flatMap(host => catalog.packages.flatMap(pkg => {
      if ((pkg.kind !== 'facade' && pkg.kind !== 'provider-skill') || pkg.source === null || !pkg.hosts.includes(host)) return [];
      const path = join(roots[host], pkg.name);
      return path === restored ? [] : [{ path, target: join(packageRoot, pkg.source), adopt: selected.has(pkg.name) }];
    }));
    expect(legacy).toHaveLength(33);
    const routerLinks = Object.values(roots).map(root => ({ path: join(root, catalog.router), target: packageRoot, adopt: true }));
    const unrecorded = [...legacy, ...routerLinks];
    for (const { path, target } of unrecorded) {
      mkdirSync(dirname(path), { recursive: true });
      expect(existsSync(join(target, 'SKILL.md'))).toBe(true);
      symlinkSync(relative(dirname(path), target), path);
    }

    const restoredSource = join(packageRoot, catalog.packages.find(pkg => pkg.name === 'repo-harness-check')!.source!);
    const stagedLinks = ['mermaid'].map(name => {
      const target = join(home, '.agents/skills', name);
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, 'SKILL.md'), `# ${name}\n`);
      return { path: join(roots.antigravity, name), target };
    });
    const staleLinks = [{ path: restored, target: restoredSource }, ...stagedLinks];
    openHostConfigGate({ env }).writePaths(staleLinks.map(({ path, target }) => ({
      path, owner: 'core', entry: { type: 'symlink', target },
    })));
    const markerTx = join(home, 'tx-antigravity-marker');
    mkdirSync(markerTx, { recursive: true });
    withHostConfigFileTransaction(markerTx, () => {
      openHostConfigGate({ env }).recordCodegraphRetired('antigravity', '0.40.2', { at: '2026-12-07T10:20:00.000Z' });
    });
    rmSync(markerTx, { recursive: true, force: true });
    const restoredIdentities = staleLinks.map(({ path, target }, index) => {
      renameSync(path, join(home, `parked-link-${index}`));
      symlinkSync(target, path);
      return observeEntryIdentity(path)!;
    });
    const before = readPathRecords(env);
    expect(unrecorded.every(({ path }) => before[path] === undefined)).toBe(true);
    for (const [index, { path }] of staleLinks.entries()) {
      expect(before[path]?.identity).toBeDefined();
      expect(before[path]?.identity).not.toBe(restoredIdentities[index]);
    }

    const updated = runTransactionalRuntimeRefresh({
      sourceRoot: packageRoot, cwd: home, plugins, env, updateMode: true, installCli: false,
    });
    expect(updated.exitCode, updated.stdout + updated.stderr).toBe(0);
    for (const step of ['sync repo-harness skill runtime', 'refresh Antigravity runtime', 'project staged Antigravity skills']) {
      expect(updated.steps.find(entry => entry.step === step)).toMatchObject({ status: 'ok' });
    }
    expect(updated.steps.some(step => 'refused_path' in step)).toBe(false);
    const after = readPathRecords(env);
    for (const { path, target, adopt } of unrecorded) {
      expect(readlinkSync(path)).toBe(adopt ? target : relative(dirname(path), target));
      expect(after[path]?.identity).toBe(adopt ? observeEntryIdentity(path)! : undefined);
    }
    for (const [index, { path, target }] of staleLinks.entries()) {
      expect(after[path]?.identity).toBe(restoredIdentities[index]);
      expect(observeEntryIdentity(path)).toBe(restoredIdentities[index]);
      expect(readlinkSync(path)).toBe(target);
    }
  });
}, 60_000);

function setObsidianSkillIntegrity(root: string, name: string, integrity: string | null): void {
  const manifestPath = join(root, 'assets', 'skill-commands', 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  const pkg = manifest.packages.find((entry: { name: string }) => entry.name === name);
  if (!pkg) throw new Error(`${name} missing from fixture manifest`);
  pkg.integrity = integrity;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function setObsidianSkillIntegrities(root: string): void {
  const manifestPath = join(root, 'assets', 'skill-commands', 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  for (const name of ['obsidian-markdown', 'obsidian-cli']) {
    const pkg = manifest.packages.find((entry: { name: string }) => entry.name === name);
    if (!pkg) throw new Error(`${name} missing from fixture manifest`);
    pkg.integrity = singleFileSkillIntegrity(`# ${name}\n`);
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function writeFakeCodegraph(temporaryRoot: string, fakeBin: string, logFile: string): void {
  writeExecutable(temporaryRoot,
    join(fakeBin, 'codegraph'),
    [
      '#!/bin/bash',
      'set -euo pipefail',
      `echo "codegraph $*" >> "${logFile}"`,
      'case "${1:-}" in',
      '  "--version") echo "0.9.6" ;;',
      '  "status") echo "CodeGraph Status"; echo "Index is up to date" ;;',
      '  "install")',
      // codegraph 1.6.2 prints this snippet for `install --print-config codex` and writes nothing.
      '    if [[ "$*" == "install --print-config codex" ]]; then',
      '      printf \'%s\\n\' "# Add to $HOME/.codex/config.toml" "" \'[mcp_servers.codegraph]\' \'command = "codegraph"\' \'args = ["serve", "--mcp"]\'',
      '      exit 0',
      '    fi',
      '    if [[ "$*" == "install --print-config claude" ]]; then',
      '      printf \'%s\\n\' \'{"mcpServers": {"codegraph": {"command": "codegraph", "args": ["serve", "--mcp"]}}}\'',
      '      exit 0',
      '    fi',
      '    echo "installed" ;;',
      '  *) exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
  );
}

function setupManagedRuntimeReadback(temporaryRoot: string, home: string, fakeBin: string, harnessVersion = '9.9.9'): void {
  writeReadyOfficialCodexPluginCli(temporaryRoot, fakeBin, home);
  const globalModules = join(home, '.bun', 'install', 'global', 'node_modules');
  const harness = join(globalModules, 'repo-harness');
  const archctx = join(globalModules, 'archctx');
  mkdirSync(harness, { recursive: true });
  writeFileSync(join(home, '.bun', 'install', 'global', 'package.json'), JSON.stringify({ dependencies: {} }));
  seedGlobalPackageFixture({ HOME: home, BUN_INSTALL: join(home, '.bun') }, { mutable: true });
  mkdirSync(join(archctx, 'bin'), { recursive: true });
  mkdirSync(join(globalModules, 'archctx-contracts'), { recursive: true });
  mkdirSync(join(globalModules, CODE_FACTS_GRAMMAR_PKG), { recursive: true });
  writeFileSync(join(harness, 'package.json'), JSON.stringify({
    name: 'repo-harness',
    version: harnessVersion,
    dependencies: { archctx: ARCHCTX_PIN, 'archctx-contracts': ARCHCTX_CONTRACTS_PIN },
  }));
  writeFileSync(join(archctx, 'package.json'), JSON.stringify({
    name: 'archctx',
    version: ARCHCTX_PIN,
    engines: { node: ARCHCONTEXT_NODE_RANGE },
    bin: { archctx: './bin/archctx.mjs' },
    dependencies: { [CODE_FACTS_GRAMMAR_PKG]: CODE_FACTS_GRAMMAR_PIN },
  }));
  writeExecutable(temporaryRoot, join(archctx, 'bin', 'archctx.mjs'), '#!/usr/bin/env node\n');
  writeFileSync(join(globalModules, 'archctx-contracts', 'package.json'), JSON.stringify({ name: 'archctx-contracts', version: ARCHCTX_CONTRACTS_PIN }));
  writeFileSync(join(globalModules, CODE_FACTS_GRAMMAR_PKG, 'package.json'), JSON.stringify({ name: CODE_FACTS_GRAMMAR_PKG, version: CODE_FACTS_GRAMMAR_PIN }));
  const systemNode = spawnSync('node', ['-p', 'process.execPath'], { encoding: 'utf-8' }).stdout.trim();
  writeExecutable(temporaryRoot, join(fakeBin, 'node'), [
    '#!/bin/bash',
    'if [[ "${1:-}" == "--version" ]]; then echo v24.11.0; exit 0; fi',
    `if [[ "\${1:-}" == *"/archctx/bin/archctx.mjs" ]]; then printf '%s\\n' '${JSON.stringify({
      schemaVersion: 'archcontext.capabilities/v1',
      package: { name: 'archctx', version: ARCHCTX_PIN },
      protocols: {
        projectionRequest: 'archcontext.projection-request/v1',
        projectionResult: 'archcontext.projection-result/v4',
        architectureRefreshSignal: 'archcontext.architecture-refresh-signal/v2',
      },
      renderers: { architectureDocs: ARCHITECTURE_DOCS_RENDERER_VERSION, agentContext: 'archcontext.agent-context-renderer/v2' },
      features: ['architecture-docs-renderer-v2', 'architecture-refresh-signal-v1', 'projection-apply-receipt-v1', 'projection-prior-committed-applies-v1', 'projection-protocol-v2'],
    })}'; exit 0; fi`,
    `exec "${systemNode}" "$@"`,
    '',
  ].join('\n'));
}

function installCandidateRuntimeFixture(home: string, version: string, sourceRoot = ROOT): string {
  const candidate = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness');
  rmSync(candidate, { recursive: true, force: true });
  copyPackageRuntimeFixture(sourceRoot, candidate);
  const manifestPath = join(candidate, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { version?: string };
  manifest.version = version;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  symlinkSync(join(ROOT, 'node_modules'), join(candidate, 'node_modules'), 'dir');
  return candidate;
}

describe('registry-bound CLI update (#701)', () => {
  function runUpdateFixture(options: {
    previous?: string;
    installed?: string;
    registryOutput?: string;
    registryExit?: number;
    cliVersion?: string;
    cliExit?: number;
    channel?: 'latest' | 'next';
    version?: string;
    installExit?: number;
  } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-registry-update-'));
    const home = join(root, 'home');
    const source = join(root, 'source');
    const bin = join(root, 'bin');
    const logPath = join(root, 'bun.log');
    const installed = options.installed ?? '0.22.1';
    const harness = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness');
    try {
      mkdirSync(bin, { recursive: true });
      writeFakeHc(bin);
      mkdirSync(source, { recursive: true });
      setupFakeSource(source);
      setupManagedRuntimeReadback(root, home, bin, options.previous ?? '0.21.2');
      writeFileSync(join(root, 'registry.json'), options.registryOutput ?? '"0.22.1"');
      writeFileSync(join(root, 'installed.json'), JSON.stringify({
        name: 'repo-harness', version: installed,
        dependencies: { archctx: ARCHCTX_PIN, 'archctx-contracts': ARCHCTX_CONTRACTS_PIN },
      }));
      // Model the package manager's side effect. Registry and installed versions
      // are independent inputs, so a zero exit can still leave an old CLI.
      writeExecutable(root, join(bin, 'bun'), [
        '#!/bin/bash',
        `printf '%s\\n' "$*" >> "${logPath}"`,
        'if [[ "${1:-}" == "--version" ]]; then echo 1.4.3; exit 0; fi',
        // Bun 1.4.3 rejects `pm view` in a directory without package.json; the caller cwd (root) has none.
        `if [[ "\${1:-}" == "pm" && "\${2:-}" == "view" && ! -f "$PWD/package.json" ]]; then echo "error: No package.json was found for directory \\"$PWD\\"" >&2; exit 1; fi`,
        `if [[ "\${1:-}" == "pm" && "\${2:-}" == "view" ]]; then cat "${join(root, 'registry.json')}"; exit ${options.registryExit ?? 0}; fi`,
        `if [[ "\${1:-}" == "add" && "\${2:-}" == "-g" ]]; then cp "${join(root, 'installed.json')}" "${join(harness, 'package.json')}"; exit ${options.installExit ?? 0}; fi`,
        `if [[ "\${1:-}" == "${join(harness, 'src', 'cli', 'index.ts')}" && "\${2:-}" == "--version" ]]; then echo '${options.cliVersion ?? installed}'; exit ${options.cliExit ?? 0}; fi`,
        'exit 97',
        '',
      ].join('\n'));
      const env: NodeJS.ProcessEnv = {
        ...sanitizedChildEnv(home), HOME: home, BUN_INSTALL: join(home, '.bun'),
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun'),
      };
      const result = runGlobalRuntimeSetup({
        sourceRoot: source, cwd: root, plugins: [], target: 'codex',
        installSpec: `repo-harness@${options.version ?? options.channel ?? 'latest'}`, updateMode: true,
        syncSkill: false, hostAdapters: false, externalSkills: false,
        env,
      });
      return { result, commands: readFileSync(logPath, 'utf-8').trim().split('\n') };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test('explicit versions bypass the Bun manifest cache without resolving a channel', () => {
    const { result, commands } = runUpdateFixture({ version: '0.22.1' });
    expect(result.exitCode).toBe(0);
    expect(commands).toContain('add -g repo-harness@0.22.1 --no-cache');
    expect(commands.some(command => command.startsWith('pm view '))).toBe(false);
  });

  test('rejects a successful Bun install that leaves an older CLI than registry latest', () => {
    const { result, commands } = runUpdateFixture({ installed: '0.21.2' });
    expect(result.exitCode).toBe(1);
    expect(result.lines).toContain('[runtime] failed: install repo-harness CLI - spec=repo-harness@0.22.1; installed CLI version mismatch: expected=0.22.1; actual=0.21.2; package=0.21.2');
    expect(commands).toContain('pm view repo-harness@latest version --json --no-cache');
    expect(commands).toContain('add -g repo-harness@0.22.1 --no-cache');
    expect(commands.some(command => command.startsWith('add -g repo-harness@latest'))).toBe(false);
    expect(result.steps.at(-1)?.step).toBe('install repo-harness CLI');
  });

  test('reports the prior and installed versions after an exact update', () => {
    const { result, commands } = runUpdateFixture();
    expect(result.exitCode).toBe(0);
    expect(result.lines).toContain('[runtime] ok: install repo-harness CLI - spec=repo-harness@0.22.1; 0.21.2 -> 0.22.1');
    expect(commands.indexOf('pm view repo-harness@latest version --json --no-cache')).toBeLessThan(commands.indexOf('add -g repo-harness@0.22.1 --no-cache'));
  });

  test('reports already current only after version readback', () => {
    const { result, commands } = runUpdateFixture({ previous: '0.22.1' });
    expect(result.exitCode).toBe(0);
    expect(result.lines).toContain('[runtime] ok: install repo-harness CLI - spec=repo-harness@0.22.1; already at 0.22.1');
    expect(commands.some(command => command.endsWith('/src/cli/index.ts --version'))).toBe(true);
  });

  test('resolves next to an exact prerelease without the manifest cache', () => {
    const { result, commands } = runUpdateFixture({ channel: 'next', registryOutput: '"0.23.0-rc.1"', installed: '0.23.0-rc.1' });
    expect(result.exitCode).toBe(0);
    expect(commands).toContain('pm view repo-harness@next version --json --no-cache');
    expect(commands).toContain('add -g repo-harness@0.23.0-rc.1 --no-cache');
    expect(result.lines).toContain('[runtime] ok: install repo-harness CLI - spec=repo-harness@0.23.0-rc.1; 0.21.2 -> 0.23.0-rc.1');
  });

  test('stops before installing when the registry lookup fails', () => {
    const { result, commands } = runUpdateFixture({ registryExit: 1 });
    expect(result.exitCode).toBe(1);
    expect(result.steps.at(-1)).toMatchObject({ status: 'failed', detail: 'unable to resolve repo-harness@latest from registry' });
    expect(commands.some(command => command.startsWith('add '))).toBe(false);
  });

  test('rejects malformed registry data without a cached install fallback', () => {
    for (const registryOutput of ['0.22.1', '{}', '["0.22.1"]', '"latest"', '"^0.22.1"', '""', '"/tmp/package"', '"0.22.1-01"', '"0.22.1-.."', '"01.22.1"']) {
      const { result, commands } = runUpdateFixture({ registryOutput });
      expect(result.exitCode, registryOutput).toBe(1);
      expect(result.steps.at(-1)).toMatchObject({ status: 'failed', detail: expect.stringContaining('invalid registry version') });
      expect(commands.some(command => command.startsWith('add '))).toBe(false);
    }
  });

  test('rejects a CLI mismatch even when the package manifest has the expected version', () => {
    const { result } = runUpdateFixture({ cliVersion: '0.21.2' });
    expect(result.exitCode).toBe(1);
    expect(result.steps.at(-1)?.detail).toContain('expected=0.22.1; actual=0.21.2; package=0.22.1');
  });

  test('rejects failed CLI readback even when its output names the expected version', () => {
    const { result } = runUpdateFixture({ cliExit: 1 });
    expect(result.exitCode).toBe(1);
    expect(result.steps.at(-1)?.detail).toContain('installed CLI version mismatch');
  });

  test('stops at a failed install without reading back or refreshing host surfaces', () => {
    const { result, commands } = runUpdateFixture({ installExit: 1 });
    expect(result.exitCode).toBe(1);
    expect(result.steps.at(-1)).toMatchObject({ status: 'failed', detail: 'spec=repo-harness@0.22.1' });
    expect(commands.some(command => command.endsWith('/src/cli/index.ts --version'))).toBe(false);
  });
});

describe('install command global runtime bootstrap', () => {
  test('the CLI rejects Bun 1.3.14 before command dispatch', async () => {
    const originalVersion = process.versions.bun;
    Object.defineProperty(process.versions, 'bun', { value: '1.3.14', configurable: true, writable: true });
    try {
      await expect(runCli(['bun', CLI, '--version'])).rejects.toThrow(
        'repo-harness requires Bun >= 1.4.0; found 1.3.14. Upgrade Bun and retry.',
      );
    } finally {
      Object.defineProperty(process.versions, 'bun', { value: originalVersion, configurable: true, writable: true });
    }
  });

  test('upgrades an old Bun runtime before any global install or update steps', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-init-bun-floor-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(home, '.bun', 'bin');
    const source = join(tmp, 'source');
    const bunLog = join(tmp, 'bun.log');
    const upgradedMarker = join(tmp, 'upgraded');
    try {
      mkdirSync(home, { recursive: true });
      // Core always runs the agent fleet helper; the stub keeps the fake Bun log to the runtime floor calls.
      setupFakeSource(source);
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      writeExecutable(
        tmp, join(fakeBin, 'bun'),
        [
          '#!/bin/bash',
          `printf '%s\n' "$*" >> "${bunLog}"`,
          `if [[ "\${1:-}" == "upgrade" ]]; then touch "${upgradedMarker}"; exit 0; fi`,
          `if [[ "\${1:-}" == "--version" ]]; then [[ -f "${upgradedMarker}" ]] && echo "1.4.0" || echo "1.3.14"; exit 0; fi`,
          'exit 99',
          '',
        ].join('\n'),
      );

      const result = runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        plugins: ['architecture'],
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.steps[0]).toMatchObject({
        step: 'ensure Bun runtime',
        status: 'ok',
        detail: 'upgraded=1.4.0; minimum=1.4.0',
      });
      expect(readFileSync(bunLog, 'utf-8')).toBe('--version\nupgrade\n--version\n');
      expect(JSON.parse(readFileSync(join(home, '.repo-harness/config.json'), 'utf8')).architecture).toEqual({
        projection_provider: 'archctx', projection_apply: 'manual', projection_timeout_ms: 120000,
      });
      expect(result.steps.find((step) => step.step === 'global architecture projection')?.status).toBe('ok');
      expect(JSON.parse(readFileSync(join(home, '.repo-harness/config.json'), 'utf8')).refactor_recommendations).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('an old package-manager-owned Bun fails closed with its manager upgrade command', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-init-managed-bun-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'Cellar', 'bun', '1.3.14', 'bin');
    const bunLog = join(tmp, 'bun.log');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeExecutable(
        tmp, join(fakeBin, 'bun'),
        [
          '#!/bin/bash',
          `printf '%s\n' "$*" >> "${bunLog}"`,
          'if [[ "${1:-}" == "--version" ]]; then echo "1.3.14"; exit 0; fi',
          'exit 99',
          '',
        ].join('\n'),
      );

      const result = runGlobalRuntimeSetup({
        plugins: FULL_PLUGINS,
        cwd: repo,
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        },
      });

      expect(result.exitCode).toBe(1);
      expect(result.steps[0]?.status).toBe('failed');
      expect(result.steps[0]?.stderr).toContain('run `brew upgrade bun`, then retry');
      expect(readFileSync(bunLog, 'utf-8')).toBe('--version\n');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('CLI subprocesses stay bound to the validated launcher Bun when PATH contains an older Bun', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-init-path-mismatch-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      writeExecutable(
        tmp, join(fakeBin, 'bun'),
        `#!/bin/bash\nprintf '%s\\n' "$*" >> "${bunLog}"\nif [[ "\${1:-}" == "--version" ]]; then echo 1.0.0; exit 0; fi\nexit 99\n`,
      );
      const childEnv: NodeJS.ProcessEnv = {
        ...sanitizedChildEnv(home),
        HOME: home,
        BUN_INSTALL: join(home, '.bun'),
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        REPO_HARNESS_CLAUDE_EXECUTABLE: join(fakeBin, 'claude'),
      };
      const harnessVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version as string;
      setupManagedRuntimeReadback(tmp, home, fakeBin, harnessVersion);
      // Keep launcher validation local: a missing managed link would run a real Bun package install.
      mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
      symlinkSync(join(home, '.bun', 'install', 'global', 'node_modules', 'archctx', 'bin', 'archctx.mjs'), join(home, '.bun', 'bin', 'archctx'));
      writeFileSync(join(home, '.bun', 'install', 'global', 'package.json'), JSON.stringify({ dependencies: { archctx: ARCHCTX_PIN } }));
      recordExplicitFullSelection(home, FULL_PLUGINS.filter(id => id !== 'operator'));
      delete childEnv.REPO_HARNESS_BUN_EXECUTABLE;

      const res = spawnSync(
        process.execPath,
        [
          CLI,
          'update',
          '--no-cli',
          '--no-sync-skill',
          '--no-hooks',
          '--no-external-skills',
          '--json',
        ],
        { cwd: repo, encoding: 'utf-8', env: childEnv },
      );

      expect(res.status, `${res.stderr}\n${res.stdout}`).toBe(0);
      const steps = JSON.parse(res.stdout).steps as Array<{ step: string; status: string; command?: string[] }>;
      const runtimeStep = steps.find((step) => step.step === 'ensure Bun runtime')!;
      expect(runtimeStep.status).toBe('skipped');
      expect(runtimeStep.command?.[0]).toBe(process.execPath);
      expect(steps.find((step) => step.step === 'install repo-harness CLI')?.status).toBe('skipped');
      expect(steps.find((step) => step.step === 'official Codex plugin')).toBeUndefined();
      expect(existsSync(bunLog)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test('the agent fleet helper runs on the validated Bun when that executable is not named bun', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-init-fleet-bun-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    // npm-distributed Bun ships its executable as node_modules/bun/bin/bun.exe.
    const validatedBun = join(tmp, 'npm', 'node_modules', 'bun', 'bin', 'bun.exe');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(join(validatedBun, '..'), { recursive: true });
      writeBunWrapper(tmp, validatedBun);
      writeExecutable(tmp, join(fakeBin, 'bun'), '#!/bin/bash\nif [[ "${1:-}" == "--version" ]]; then echo 1.0.0; exit 0; fi\nexit 99\n');
      writeFakeHc(fakeBin);
      writeReadyOfficialCodexPluginCli(tmp, fakeBin, home);
      const source = join(tmp, 'source');
      copyPackageRuntimeFixture(ROOT, source);
      setupCheckoutFixture(home, source);

      const result = runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        target: 'codex',
        plugins: FULL_PLUGINS,
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${fakeBin}:/usr/bin:/bin`,
          REPO_HARNESS_BUN_EXECUTABLE: validatedBun,
        },
      });

      expect(result.steps.find((step) => step.step === 'ensure Bun runtime')).toMatchObject({
        status: 'skipped',
        command: [validatedBun, '--version'],
      });
      const fleet = result.steps.find((step) => step.step === 'install agent fleet');
      expect(fleet?.status, `${fleet?.stderr ?? ''}${fleet?.stdout ?? ''}`).toBe('ok');
      for (const [host, ext] of [['claude', 'md'], ['codex', 'toml']]) {
        expect(readdirSync(join(home, `.${host}`, 'agents')).sort()).toEqual(
          ['deep-reasoner', 'explorer', 'harness-evaluator'].map(role => `${role}.${ext}`),
        );
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test('installs CLI, hooks, and Mermaid without Waza or setup-plugins.sh', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-init-'));
    const source = join(tmp, 'node_modules', 'repo-harness');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    const bunxLog = join(tmp, 'bunx.log');
    const codegraphLog = join(tmp, 'codegraph.log');
    try {
      mkdirSync(source, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      setupFakeSource(source);
      setupCheckoutFixture(home, source);
      const globalDist = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness', 'dist');
      mkdirSync(globalDist, { recursive: true });
      copyFileSync(join(ROOT, 'dist', 'hook-entry.js'), join(globalDist, 'hook-entry.js'));
      writeReadyOfficialCodexPluginCli(tmp, fakeBin, home);
      writeFakeCodegraph(tmp, fakeBin, codegraphLog);
      writeFakeSkillsCli(tmp, fakeBin);
      // The fake Skills CLI writes the staged mermaid skill, its lock entry, and an extra unattributed key.
      writeExecutable(tmp, join(fakeBin, 'bun'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${bunLog}"\nif [[ "\${1:-}" == "--version" ]]; then echo 1.4.0; fi\nexit 0\n`);
      writeExecutable(tmp, join(fakeBin, 'bunx'), [`#!${process.execPath}`,
        "const fs = require('fs'); const path = require('path'); const args = process.argv.slice(2);",
        `fs.appendFileSync(${JSON.stringify(bunxLog)}, args.join(' ') + '\\n');`,
        "if (args[0] === 'skills@1.9.0' && args[1] === 'add') {",
        "  const lock = path.join(process.env.HOME, '.agents', '.skill-lock.json');",
        "  fs.mkdirSync(path.dirname(lock), { recursive: true });",
        "  const data = fs.existsSync(lock) ? JSON.parse(fs.readFileSync(lock, 'utf8')) : { skills: {} };",
        "  data.version = 3;",
        "  for (const name of args.slice(args.indexOf('-s') + 1, args.indexOf('-y'))) {",
        "    fs.mkdirSync(path.join(process.env.HOME, '.agents', 'skills', name), { recursive: true });",
        "    fs.writeFileSync(path.join(process.env.HOME, '.agents', 'skills', name, 'SKILL.md'), '# ' + name + '\\n');",
        "    data.skills[name] = { source: args[2] };",
        "  }",
        "  fs.writeFileSync(lock, JSON.stringify(data, null, 2) + '\\n');",
        "}", ''].join('\n'));

      const result = runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        target: 'codex',
        plugins: FULL_PLUGINS,
        externalSkills: true,
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          REPO_HARNESS_CODEGRAPH_ALLOW_REPO_LOCAL: '0',
        },
      });

      expect(result.exitCode, result.stdout).toBe(0);
      expect(readFileSync(bunLog, 'utf-8').trim().split('\n')).toContain(`add -g --omit=dev ${source}`);
      expect(result.steps.find((step) => step.step === 'sync repo-harness skill runtime')?.stdout).toContain(
        'sync runtime',
      );
      expect(existsSync(join(home, '.codex', 'hooks.json'))).toBe(true);
      expect(readFileSync(bunxLog, 'utf-8')).not.toContain('tw93/Waza');
      expect(existsSync(join(home, '.codex', 'rules'))).toBe(false);
      expect(existsSync(join(home, '.agents', 'rules'))).toBe(false);
      expect(result.steps.find((step) => step.step === 'configure Waza skills')).toBeUndefined();
      expect(result.steps.find((step) => step.step === 'sync Waza shared rules')).toBeUndefined();
      expect(readFileSync(bunxLog, 'utf-8')).toContain(
        'skills@1.9.0 add BfdCampos/dotfiles -g -a codex -s mermaid -y',
      );
      expect(readFileSync(bunxLog, 'utf-8')).not.toContain(OBSIDIAN_PROVIDER);
      expect(existsSync(join(home, '.codex', 'skills', 'repo-harness-cross-review', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(home, '.claude', 'skills', 'repo-harness-cross-review', 'SKILL.md'))).toBe(false);
      expect(readFileSync(bunxLog, 'utf-8')).not.toContain('feature-dev');
      // rh stores no vault configuration: the seats migration writes the file, and it carries no brainRoot.
      expect(JSON.parse(readFileSync(join(home, '.repo-harness', 'config.json'), 'utf-8'))).not.toHaveProperty('brainRoot');
      expect(existsSync(codegraphLog)).toBe(false);
      // The Skills CLI owns only the staged mermaid skill and its lock entry; the lock key outside them is reported.
      const lock = join(home, '.agents', '.skill-lock.json');
      const ledger = JSON.parse(readFileSync(join(home, '.repo-harness', 'config', 'ledger.json'), 'utf-8'));
      expect(ledger.paths[pathRecordKey({ HOME: home }, join(home, '.agents', 'skills', 'mermaid'))]?.host).toBe('staged');
      for (const wazaSkill of ['think', 'hunt', 'check', 'health']) {
        expect(existsSync(join(home, '.agents', 'skills', wazaSkill))).toBe(false);
        expect(ledger.paths[pathRecordKey({ HOME: home }, join(home, '.agents', 'skills', wazaSkill))]).toBeUndefined();
      }
      expect(ledger.fragments.filter((fragment: { file: string }) => fragment.file === realpathSync(lock)).map((fragment: { selector: string }) => fragment.selector))
        .toEqual(['skills.mermaid']);
      expect(result.steps.find((step) => step.step === 'configure Mermaid skill')?.detail).toContain(`host_config_unattributed_diff: ${realpathSync(lock)} sha256:`);
      expect(readFileSync(join(home, '.codex', 'config.toml'), 'utf-8')).not.toContain('[mcp_servers.codegraph]');
      expect(readFileSync(bunxLog, 'utf-8')).not.toContain('skills ls -g --json');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15000);

  test('the cloud profile default path readies the CodeGraph CLI and Claude MCP, builds no index, and installs no Herdr', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-cloud-codegraph-'));
    const source = join(tmp, 'node_modules', 'repo-harness');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const codegraphLog = join(tmp, 'codegraph.log');
    const hcLog = join(tmp, 'hc.log');
    try {
      for (const dir of [source, home, repo, fakeBin]) mkdirSync(dir, { recursive: true });
      // A cloud session starts in a cloned repository.
      spawnSync('git', ['init', '-q'], { cwd: repo });
      setupFakeSource(source);
      setupCheckoutFixture(home, source);
      const globalDist = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness', 'dist');
      mkdirSync(globalDist, { recursive: true });
      copyFileSync(join(ROOT, 'dist', 'hook-entry.js'), join(globalDist, 'hook-entry.js'));
      writeFakeCodegraph(tmp, fakeBin, codegraphLog);
      // An hc on PATH that logs each call: the cloud profile must not run or download it.
      writeExecutable(tmp, join(fakeBin, 'hc'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${hcLog}"\nexit 1\n`);
      writeExecutable(tmp, join(fakeBin, 'bun'), `#!/bin/bash\nif [[ "\${1:-}" == "--version" ]]; then echo 1.4.0; fi\nexit 0\n`);
      const env = {
        ...sanitizedChildEnv(home),
        HOME: home,
        BUN_INSTALL: join(home, '.bun'),
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        REPO_HARNESS_CODEGRAPH_ALLOW_REPO_LOCAL: '0',
      };

      const result = runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        target: 'claude',
        plugins: ['architecture', 'product'],
        profile: 'cloud',
        externalSkills: false,
        env,
      });

      expect(result.exitCode, result.stdout).toBe(0);
      const step = (name: string) => result.steps.find((entry) => entry.step === name);
      expect(step('sync repo-harness skill runtime')?.stdout).toContain('profile=cloud');
      expect(step('ensure CodeGraph CLI')).toBeUndefined();
      expect(step('configure CodeGraph MCP')).toBeUndefined();
      expect(existsSync(join(home, '.claude.json'))).toBe(false);
      expect(existsSync(codegraphLog)).toBe(false);
      expect(existsSync(join(repo, '.codegraph'))).toBe(false);
      for (const name of [HERDR_CORE_STEP, HERDR_SKILL_STEP]) {
        expect(step(name)).toMatchObject({ status: 'skipped', detail: expect.stringContaining('remote-only') });
      }
      expect(existsSync(join(home, '.claude', 'skills', 'herdr'))).toBe(false);

      // Doctor reads the recorded cloud profile and emits no CodeGraph check rows.
      const statePath = installStateFixturePath(env);
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(statePath, JSON.stringify({ protocol: 5, ...versions(['architecture', 'product']), selection: ['architecture', 'product'], profile: 'cloud',
        transaction_id: 'cloud-codegraph', applied_at: '2026-12-04T00:00:00.000Z', previous: null }));
      const doctor = spawnSync('bun', [join(ROOT, 'src/cli/index.ts'), 'doctor', '--json'], { cwd: repo, encoding: 'utf-8', env: { ...env, PATH: `${dirname(process.execPath)}:${env.PATH}` } });
      const checks: { id: string; status: string; detail: string }[] = JSON.parse(doctor.stdout).checks;
      expect(checks.filter((entry) => entry.id.startsWith('codegraph'))).toEqual([]);
      const hcCalls = existsSync(hcLog) ? readFileSync(hcLog, 'utf-8').trim().split('\n') : [];
      expect(hcCalls.filter((call) => call !== '--version')).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30000);

  test('explicit Obsidian bundle installs, verifies, and reprojects both pinned Skills without an executable dependency', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-obsidian-skills-'));
    const source = join(tmp, 'source');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunxLog = join(tmp, 'bunx.log');
    try {
      mkdirSync(source, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      setupFakeSource(source);
      writeReadyOfficialCodexPluginCli(tmp, fakeBin, home);
      setObsidianSkillIntegrities(source);
      writeExecutable(tmp, join(fakeBin, 'bun'), '#!/bin/bash\nif [[ "${1:-}" == "--version" ]]; then echo 1.4.0; fi\nexit 0\n');
      writeFakeSkillsCli(tmp, fakeBin);
      writeExecutable(tmp, join(fakeBin, 'bunx'), `#!/bin/bash
printf '%s\n' "$*" >> "${bunxLog}"
if [[ " $* " == *" ${OBSIDIAN_PROVIDER} "* ]]; then
  for skill in obsidian-markdown obsidian-cli; do
    mkdir -p "$HOME/.agents/skills/$skill"
    printf '# %s\n' "$skill" > "$HOME/.agents/skills/$skill/SKILL.md"
  done
fi
exit 0
`);
      const env = {
        ...sanitizedChildEnv(home),
        HOME: home,
        BUN_INSTALL: join(home, '.bun'),
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        REPO_HARNESS_BUN_EXECUTABLE: join(fakeBin, 'bun'),
      };

      const installed = runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        target: 'both',
        plugins: ['strategy-memory'],
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        obsidianSkills: true,
        env,
      });
      expect(installed.exitCode).toBe(0);
      expect(readFileSync(bunxLog, 'utf-8')).toContain(
        `skills@1.9.0 add ${OBSIDIAN_PROVIDER} -g -a codex -s obsidian-markdown obsidian-cli -y`,
      );
      for (const skill of ['obsidian-markdown', 'obsidian-cli']) {
        expect(existsSync(join(home, '.agents', 'skills', skill, 'SKILL.md'))).toBe(true);
        expect(existsSync(join(home, '.claude', 'skills', skill, 'SKILL.md'))).toBe(true);
        expect(existsSync(join(home, '.codex', 'skills', skill, 'SKILL.md'))).toBe(true);
      }
      expect(existsSync(join(fakeBin, 'obsidian'))).toBe(false);

      for (const skill of ['obsidian-markdown', 'obsidian-cli']) {
        writeFileSync(join(home, '.agents', 'skills', skill, 'SKILL.md'), `# old ${skill}\n`);
      }
      mkdirSync(join(home, '.repo-harness'), { recursive: true });
      writeFileSync(installStateFixturePath({ HOME: home }), `${JSON.stringify({
        protocol: 5,
        selection: ['strategy-memory'],
        ...versions(['strategy-memory']),
        transaction_id: 'obsidian-fixture',
        applied_at: '2026-08-21T00:00:00.000Z',
        previous: null,
      }, null, 2)}\n`);
      seedPathRecords({ HOME: home }, { ...readPathRecords({ HOME: home }), ...Object.fromEntries(['obsidian-markdown', 'obsidian-cli'].map((skill) => [
        pathRecordKey({ HOME: home }, join(home, '.agents', 'skills', skill)),
        { owner: 'strategy-memory', host: 'staged', kind: 'created', baseline: { state: 'unknown' }, committed: { type: 'directory', sha256: singleFileManagedTreeHash(`# old ${skill}\n`) } },
      ] as const)) });

      rmSync(join(home, '.codex', 'skills', 'obsidian-cli'));
      const verifiedUpdate = runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        target: 'both',
        plugins: ['strategy-memory'],
        updateMode: true,
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        obsidianSkills: true,
        env,
      });
      expect(verifiedUpdate.exitCode).toBe(0);
      expect(verifiedUpdate.steps.find((step) => step.step === 'configure Obsidian companion Skills'))
        .toMatchObject({ status: 'ok' });
      expect(existsSync(join(home, '.codex', 'skills', 'obsidian-cli', 'SKILL.md'))).toBe(true);
      expect(readFileSync(join(home, '.agents', 'skills', 'obsidian-cli', 'SKILL.md'), 'utf-8'))
        .toBe('# obsidian-cli\n');
      expect(readFileSync(bunxLog, 'utf-8').trim().split('\n')).toHaveLength(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  test('update mode reconciles mandatory dependencies, retires target-scoped Waza rules, and refreshes explicitly selected Mermaid', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-managed-update-'));
    const source = join(tmp, 'source');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    const bunxLog = join(tmp, 'bunx.log');
    const codegraphLog = join(tmp, 'codegraph.log');
    try {
      mkdirSync(source, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      setupFakeSource(source);
      setupManagedRuntimeReadback(tmp, home, fakeBin);
      for (const skill of ['think', 'hunt', 'check', 'health', 'mermaid']) {
        mkdirSync(join(home, '.agents', 'skills', skill), { recursive: true });
        writeFileSync(join(home, '.agents', 'skills', skill, 'SKILL.md'), `# stale ${skill}\n`);
      }
      mkdirSync(join(home, '.agents', 'rules'), { recursive: true });
      mkdirSync(join(home, '.codex', 'rules'), { recursive: true });
      for (const rule of RETIRED_WAZA_RULE_FILES) {
        writeFileSync(join(home, '.agents', 'rules', rule), '# stale rule\n');
        writeFileSync(join(home, '.codex', 'rules', rule), '# stale rule\n');
      }
      const stagingRules = RETIRED_WAZA_RULE_FILES.map((rule) => join(home, '.agents', 'rules', rule));
      recordInstallOwnership([], { HOME: home });
      recordInstallOwnership([...stagingRules, ...RETIRED_WAZA_RULE_FILES.map(rule => join(home, '.codex/rules', rule))], { HOME: home });
      // The staged skills are rh's: an update refreshes Mermaid through the Skills CLI and preserves staged Waza skills.
      seedPathRecords({ HOME: home }, { ...readPathRecords({ HOME: home }), ...Object.fromEntries(['think', 'hunt', 'check', 'health', 'mermaid'].map((skill) => [
        pathRecordKey({ HOME: home }, join(home, '.agents', 'skills', skill)),
        { owner: 'core', host: 'staged', kind: 'created', baseline: { state: 'unknown' }, committed: { type: 'directory', sha256: singleFileManagedTreeHash(`# stale ${skill}\n`) } },
      ] as const)) });
      const markerTx = join(tmp, 'tx-codex-marker');
      mkdirSync(markerTx, { recursive: true });
      withHostConfigFileTransaction(markerTx, () => {
        openHostConfigGate({ env: { HOME: home } }).recordCodegraphRetired('codex', '0.40.2', { at: '2026-12-07T10:20:00.000Z' });
      });
      writeFakeCodegraph(tmp, fakeBin, codegraphLog);
      writeExecutable(tmp, join(fakeBin, 'bun'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${bunLog}"\nif [[ "\${1:-}" == "--version" ]]; then echo 1.4.0; fi\nif [[ "\${3:-}" == archctx@* ]]; then mkdir -p "$HOME/.bun/bin"; ln -sf "$HOME/.bun/install/global/node_modules/archctx/bin/archctx.mjs" "$HOME/.bun/bin/archctx"; fi\nexit 0\n`);
      writeFakeSkillsCli(tmp, fakeBin);
      writeExecutable(tmp, join(fakeBin, 'bunx'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${bunxLog}"\nexit 0\n`);
      writeExecutable(tmp, join(fakeBin, 'curl'), `#!/bin/bash
set -euo pipefail
output=''
while [[ $# -gt 0 ]]; do
  if [[ "$1" == '--output' ]]; then output="$2"; shift; fi
  shift
done
if [[ -n "$output" ]]; then printf '# refreshed rule\\n' > "$output"; else printf '# refreshed rule\\n'; fi
`);

      const update = (options: { plugins: readonly PluginId[] }) => runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        target: 'codex',
        installSpec: 'repo-harness@9.9.9',
        updateMode: true,
        externalSkills: true,
        syncSkill: false,
        hostAdapters: false,
        ...options,
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          REPO_HARNESS_BUN_EXECUTABLE: join(fakeBin, 'bun'),
          REPO_HARNESS_CODEGRAPH_ALLOW_REPO_LOCAL: '0',
        },
      });
      // The 0.32 bin link that Bun keeps after the rename, and a user file that still calls the old command.
      const retiredLink = join(home, '.bun', 'bin', 'repo-harness');
      const cliEntry = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness', 'src', 'cli', 'index.ts');
      mkdirSync(dirname(cliEntry), { recursive: true });
      if (!existsSync(cliEntry)) writeFileSync(cliEntry, '#!/usr/bin/env bun\n');
      mkdirSync(dirname(retiredLink), { recursive: true });
      symlinkSync(cliEntry, retiredLink);
      mkdirSync(join(home, '.codex'), { recursive: true });
      // Host-file notice path: each call and the prose line give a notice; the exclusions and the managed rules block that update writes do not.
      const agents = join(home, '.codex', 'AGENTS.md');
      // The refresh renders the rules block from the source template.
      const template = join(source, 'assets', 'reference-configs', 'global-working-rules.md');
      mkdirSync(dirname(template), { recursive: true });
      copyFileSync(join(ROOT, 'assets', 'reference-configs', 'global-working-rules.md'), template);
      const userText = [...RETIRED_CLI_LINES.calls, RETIRED_CLI_LINES.prose, ...RETIRED_CLI_LINES.excluded].join('\n');
      const managedBlock = renderGlobalRulesBlock(ROOT, { preset: 'en', instruction: 'Use English to report to user.' });
      writeFileSync(agents, `${userText}\n${managedBlock}`);
      const result = update({ plugins: FULL_PLUGINS });

      expect(result.exitCode).toBe(0);
      expect(lstatSync(retiredLink, { throwIfNoEntry: false })).toBeUndefined();
      expect(result.steps.find((step) => step.step === 'retire the repo-harness command link')?.detail).toBe(`Removed ${retiredLink}. The command is rh.`);
      const named = RETIRED_CLI_LINES.calls.length + 1;
      expect(result.steps.find((step) => step.step === 'find repo-harness command calls in user files')?.detail).toBe(
        `${named} line(s) in files that you own name repo-harness; update does not change them. Change each line that calls it to rh: ${Array.from({ length: named }, (_, index) => `${agents}:${index + 1}`).join(', ')}.`);
      expect(readFileSync(agents, 'utf8')).toStartWith(userText);
      // A retired call in the managed range disappears before the scan.
      const call = RETIRED_CLI_LINES.calls[0]!;
      const editedBlock = managedBlock.replace(GLOBAL_RULES_END, `${call}\n${GLOBAL_RULES_END}`);
      writeFileSync(agents, editedBlock);
      expect(update({ plugins: FULL_PLUGINS }).steps.find((step) => step.step === 'find repo-harness command calls in user files')?.detail)
        .toBe('No user file names repo-harness.');
      expect(readFileSync(agents, 'utf8')).toBe(`${managedBlock}\n${workflow}`);
      // A file at the link path without the exact proof stays, with its removal command.
      writeFileSync(retiredLink, 'owner file');
      const retireDetail = () => update({ plugins: FULL_PLUGINS }).steps.find((step) => step.step === 'retire the repo-harness command link')?.detail;
      expect(retireDetail()).toBe(`${retiredLink} is not proved to be this package's launcher; it stays. Remove it by hand when you do not need it: rm '${retiredLink}'. The command is rh.`);
      expect(readFileSync(retiredLink, 'utf8')).toBe('owner file');
      rmSync(retiredLink);
      // Windows launchers are never removed: they get a notice with the PowerShell removal command.
      const exe = `${retiredLink}.exe`;
      const record = `${retiredLink}.bunx`;
      writeFileSync(exe, 'launcher');
      writeFileSync(record, Buffer.from('..\\install\\global\\node_modules\\repo-harness\\src\\cli\\index.ts', 'utf16le'));
      expect(retireDetail()).toBe(`${exe}, ${record} stays: update does not remove Windows launchers. Remove them in PowerShell: Remove-Item -LiteralPath '${exe}', '${record}'. The command is rh.`);
      expect([existsSync(exe), existsSync(record)]).toEqual([true, true]);
      rmSync(exe);
      rmSync(record);
      expect(result.steps.find((step) => step.step === 'verify managed runtime dependencies')).toMatchObject({ status: 'ok' });
      expect(result.steps.find((step) => step.step === 'verify managed runtime dependencies')?.detail).toContain(`archctx@${ARCHCTX_PIN}`);
      const archctxLink = join(home, '.bun', 'bin', 'archctx');
      expect(realpathSync(archctxLink)).toBe(realpathSync(join(home, '.bun', 'install', 'global', 'node_modules', 'archctx', 'bin', 'archctx.mjs')));
      expect(update({ plugins: FULL_PLUGINS }).exitCode).toBe(0);
      rmSync(archctxLink);
      writeFileSync(archctxLink, 'owner file');
      const conflict = update({ plugins: FULL_PLUGINS });
      expect(conflict.exitCode).toBe(1);
      expect(conflict.steps.find(step => step.step === 'verify managed runtime dependencies')?.detail).toContain('RH_ARCHCTX_BIN_CONFLICT');
      expect(readFileSync(archctxLink, 'utf8')).toBe('owner file');
      rmSync(archctxLink);
      symlinkSync(join(home, 'missing-archctx'), archctxLink);
      expect(update({ plugins: FULL_PLUGINS }).steps.find(step => step.step === 'verify managed runtime dependencies')?.detail).toContain('Move or remove it');
      rmSync(archctxLink);
      const bunScript = readFileSync(join(fakeBin, 'bun.fixture-body'), 'utf8');
      writeExecutable(tmp, join(fakeBin, 'bun'), '#!/bin/bash\nif [[ "${1:-}" == "--version" ]]; then echo 1.4.0; fi\nexit 0\n');
      expect(update({ plugins: FULL_PLUGINS }).steps.find(step => step.step === 'verify managed runtime dependencies')?.detail).toContain('RH_ARCHCTX_BIN_READBACK');
      writeShellExecutableFixture(tmp, join(fakeBin, 'bun'), bunScript);
      expect(readFileSync(bunxLog, 'utf-8')).not.toContain('tw93/Waza');
      expect(readFileSync(bunxLog, 'utf-8')).toContain('skills@1.9.0 add BfdCampos/dotfiles -g -a codex -s mermaid -y');
      expect(readFileSync(bunLog, 'utf-8')).not.toContain('@colbymchenry/codegraph');
      expect(result.steps.find((step) => step.step === 'ensure CodeGraph CLI')).toBeUndefined();
      // Target is codex: Codex Waza rules are retired while staged ~/.agents/rules stay outside codex scope.
      expect(existsSync(join(home, '.codex', 'rules', 'chinese.md'))).toBe(false);
      expect(readFileSync(join(home, '.agents', 'rules', 'chinese.md'), 'utf-8')).toBe('# stale rule\n');
      expect(readFileSync(join(home, '.agents', 'skills', 'think', 'SKILL.md'), 'utf-8')).toBe('# stale think\n');

      rmSync(bunLog);
      const withoutArchitecture = update({ plugins: FULL_PLUGINS.filter(id => id !== 'architecture') });
      expect(withoutArchitecture.exitCode, JSON.stringify(withoutArchitecture.steps.filter(step => step.status === 'failed'))).toBe(0);
      expect(withoutArchitecture.steps.filter(step => step.step.includes('CodeGraph'))).toEqual([]);
      expect(readFileSync(bunLog, 'utf-8')).not.toContain('@colbymchenry/codegraph');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  test('update verifies the Windows archctx launcher pair before and after installation', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-archctx-windows-'));
    const home = join(tmp, 'home');
    const fakeBin = join(tmp, 'bin');
    const bunRoot = join(home, '.bun');
    const globalRoot = join(bunRoot, 'install', 'global');
    const harness = join(globalRoot, 'node_modules', 'repo-harness');
    const link = join(bunRoot, 'bin', 'archctx');
    const exe = `${link}.exe`;
    const record = `${link}.bunx`;
    const launcher = 'launcher fixture';
    // Bun 1.4.4 record from M2: UTF-16LE target, shebang, lengths, and flags.
    const sidecar = Buffer.from(
      '69006e007300740061006c006c005c0067006c006f00620061006c005c006e006f00640065005f006d006f00640075006c00650073005c00' +
      '61007200630068006300740078005c00620069006e005c0061007200630068006300740078002e006d006a00730022000000' +
      '6e006f00640065002000660000000a00000037ab', 'hex');
    const fixture = join(tmp, 'archctx.bunx');
    const bunLog = join(tmp, 'bun.log');
    const bun = join(fakeBin, 'bun');
    try {
      mkdirSync(fakeBin, { recursive: true });
      setupManagedRuntimeReadback(tmp, home, fakeBin);
      mkdirSync(dirname(link), { recursive: true });
      writeFileSync(fixture, sidecar);
      writeFileSync(exe, launcher);
      writeFileSync(record, sidecar);
      writeShellExecutableFixture(tmp, bun, [
        '#!/bin/bash',
        `printf '%s\\n' "$*" >> "${bunLog}"`,
        `printf '%s' '${launcher}' > "${exe}"`,
        `cp "${fixture}" "${record}"`,
      ].join('\n'));
      const env = { ...sanitizedChildEnv(home), BUN_INSTALL: bunRoot };
      const reconcile = () => reconcileManagedArchctx(harness, tmp, bun, env, 'ready', 'win32');
      const install = reconcile();
      expect(install).toMatchObject({ status: 'ok', detail: `ready; archctx@${ARCHCTX_PIN}` });
      expect(existsSync(link)).toBe(false);
      expect(readFileSync(bunLog, 'utf8')).toBe(`add -g archctx@${ARCHCTX_PIN}\n`);

      writeFileSync(join(globalRoot, 'package.json'), JSON.stringify({ dependencies: { archctx: ARCHCTX_PIN } }));
      expect(reconcile()).toMatchObject({ status: 'ok', detail: 'ready' });

      rmSync(record);
      expect(reconcile().detail).toContain('RH_ARCHCTX_BIN_CONFLICT');
      expect(existsSync(record)).toBe(false);

      const truncated = sidecar.subarray(0, -2);
      writeFileSync(record, truncated);
      expect(reconcile().detail).toContain('RH_ARCHCTX_BIN_CONFLICT');
      expect(readFileSync(record)).toEqual(truncated);

      const other = join(globalRoot, 'node_modules', 'userbin', 'bin');
      mkdirSync(other, { recursive: true });
      writeFileSync(join(other, 'archctx.mjs'), 'user bin');
      const foreign = Buffer.from(sidecar);
      foreign.write('userbin', Buffer.byteLength('install\\global\\node_modules\\', 'utf16le'), 'utf16le');
      writeFileSync(record, foreign);
      expect(reconcile().detail).toContain('RH_ARCHCTX_BIN_CONFLICT');
      expect(readFileSync(record)).toEqual(foreign);
      expect(readFileSync(exe, 'utf8')).toBe(launcher);
      expect(readFileSync(bunLog, 'utf8')).toBe(`add -g archctx@${ARCHCTX_PIN}\n`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('update mode preserves the working CLI and fails closed when Bun leaves a stale mandatory dependency tree', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-managed-update-repair-'));
    const source = join(tmp, 'source');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    try {
      mkdirSync(source, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      setupFakeSource(source);
      setupManagedRuntimeReadback(tmp, home, fakeBin);
      const archctxManifest = join(home, '.bun', 'install', 'global', 'node_modules', 'archctx', 'package.json');
      const stale = JSON.parse(readFileSync(archctxManifest, 'utf-8'));
      stale.version = '0.3.0';
      writeFileSync(archctxManifest, JSON.stringify(stale));
      writeExecutable(tmp, join(fakeBin, 'bun'), [
        '#!/bin/bash',
        `printf '%s\\n' "$*" >> "${bunLog}"`,
        'if [[ "${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi',
        'exit 0',
        '',
      ].join('\n'));

      const result = runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        plugins: ['architecture'],
        installSpec: 'repo-harness@9.9.9',
        updateMode: true,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          REPO_HARNESS_BUN_EXECUTABLE: join(fakeBin, 'bun'),
        },
      });

      expect(result.exitCode).toBe(1);
      expect(result.steps.find((step) => step.step === 'verify managed runtime dependencies')).toMatchObject({
        status: 'failed',
        detail: expect.stringContaining('managed runtime mismatch'),
      });
      const log = readFileSync(bunLog, 'utf-8');
      expect(log.match(/add -g repo-harness@9\.9\.9/g)).toHaveLength(1);
      expect(log).not.toContain('remove -g repo-harness');
      expect(existsSync(join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness', 'package.json'))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  test('update mode moves the managed archctx link of the previous pin to the candidate pin that Bun nested under the candidate', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-managed-update-nested-'));
    const source = join(tmp, 'source');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    try {
      for (const dir of [source, home, repo, fakeBin]) mkdirSync(dir, { recursive: true });
      setupFakeSource(source);
      setupManagedRuntimeReadback(tmp, home, fakeBin);
      const globalRoot = join(home, '.bun', 'install', 'global');
      const topArchctx = join(globalRoot, 'node_modules', 'archctx');
      const nestedArchctx = join(globalRoot, 'node_modules', 'repo-harness', 'node_modules', 'archctx');
      const candidateManifest = readFileSync(join(topArchctx, 'package.json'), 'utf8');
      const candidateManifestCopy = join(tmp, 'archctx-candidate.json');
      writeFileSync(candidateManifestCopy, candidateManifest);
      // Parent state: the global manifest and the top-level package hold the previous pin, and the managed link points to it.
      writeFileSync(join(globalRoot, 'package.json'), JSON.stringify({ dependencies: { archctx: '0.12.0' } }));
      writeFileSync(join(topArchctx, 'package.json'), JSON.stringify({ ...JSON.parse(candidateManifest), version: '0.12.0' }));
      mkdirSync(join(nestedArchctx, 'bin'), { recursive: true });
      writeFileSync(join(nestedArchctx, 'package.json'), candidateManifest);
      writeExecutable(tmp, join(nestedArchctx, 'bin', 'archctx.mjs'), '#!/usr/bin/env node\n');
      const link = join(home, '.bun', 'bin', 'archctx');
      mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
      symlinkSync(join(topArchctx, 'bin', 'archctx.mjs'), link);
      // `bun add -g archctx@<pin>` puts the pin at the top level and keeps the nested copy, as Bun 1.4.3 does (#2669).
      writeExecutable(tmp, join(fakeBin, 'bun'), [
        '#!/bin/bash',
        `printf '%s\\n' "$*" >> "${bunLog}"`,
        'if [[ "${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi',
        `if [[ "\${3:-}" == archctx@* ]]; then cp "${candidateManifestCopy}" "${join(topArchctx, 'package.json')}"; printf '{"dependencies":{"archctx":"%s"}}' "\${3#archctx@}" > "${join(globalRoot, 'package.json')}"; fi`,
        'exit 0',
        '',
      ].join('\n'));

      const update = () => runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        plugins: ['architecture'],
        installSpec: 'repo-harness@9.9.9',
        updateMode: true,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          REPO_HARNESS_BUN_EXECUTABLE: join(fakeBin, 'bun'),
        },
      });
      const result = update();

      expect(result.exitCode, JSON.stringify(result.steps.filter(step => step.status === 'failed'))).toBe(0);
      expect(result.steps.find((step) => step.step === 'verify managed runtime dependencies'), JSON.stringify(result.steps.filter(step => step.status === 'failed'))).toMatchObject({ status: 'ok' });
      expect(JSON.parse(readFileSync(join(globalRoot, 'package.json'), 'utf8')).dependencies.archctx).toBe(ARCHCTX_PIN);
      expect(JSON.parse(readFileSync(join(topArchctx, 'package.json'), 'utf8')).version).toBe(ARCHCTX_PIN);
      expect(realpathSync(link)).toBe(realpathSync(join(topArchctx, 'bin', 'archctx.mjs')));
      expect(existsSync(join(nestedArchctx, 'package.json'))).toBe(true);
      // The next update finds the link at the pin and installs archctx no second time.
      const again = update();
      expect(again.steps.find((step) => step.step === 'verify managed runtime dependencies'), JSON.stringify(again.steps.filter(step => step.status === 'failed'))).toMatchObject({ status: 'ok' });
      expect(readFileSync(bunLog, 'utf8').match(/add -g archctx@/g)).toHaveLength(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  test('fails closed before host projection when the pinned Obsidian Skill tree digest drifts', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-obsidian-skill-integrity-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const isolatedHomeLog = join(tmp, 'isolated-home.log');
    const isolatedRuntimeLog = join(tmp, 'isolated-runtime.log');
    const hostileBunInstall = join(tmp, 'hostile-bun-install');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(hostileBunInstall, { recursive: true });
      writeExecutable(
        tmp, join(fakeBin, 'bun'),
        '#!/bin/bash\nif [[ "${1:-}" == "--version" ]]; then echo 1.4.0; fi\nexit 0\n',
      );
      writeFakeSkillsCli(tmp, fakeBin);
      writeExecutable(tmp, join(fakeBin, 'bunx'), `#!/bin/bash
printf '%s\n' "$HOME" > "${isolatedHomeLog}"
printf '%s\n%s\n%s\n%s\n' "$BUN_INSTALL" "$BUN_INSTALL_CACHE_DIR" "$XDG_CACHE_HOME" "$XDG_STATE_HOME" > "${isolatedRuntimeLog}"
mkdir -p "$BUN_INSTALL"
printf 'isolated\n' > "$BUN_INSTALL/probe"
mkdir -p "$HOME/.agents/skills/obsidian-markdown" "$HOME/.codex/skills/obsidian-markdown"
printf '# drifted obsidian-markdown\n' > "$HOME/.agents/skills/obsidian-markdown/SKILL.md"
printf '# premature host projection\n' > "$HOME/.codex/skills/obsidian-markdown/SKILL.md"
exit 0
`);

      const result = runGlobalRuntimeSetup({
        sourceRoot: ROOT,
        cwd: repo,
        target: 'codex',
        plugins: ['strategy-memory'],
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        obsidianSkills: true,
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: hostileBunInstall,
          XDG_STATE_HOME: join(home, '.local', 'state'),
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        },
      });

      expect(result.exitCode).toBe(1);
      expect(result.steps.find((step) => step.step === 'configure Obsidian companion Skills')).toMatchObject({
        status: 'failed',
      });
      expect(result.steps.find((step) => step.step === 'configure Obsidian companion Skills')?.detail).toContain(
        'isolated staging integrity mismatch',
      );
      expect(readFileSync(isolatedHomeLog, 'utf-8').trim()).not.toBe(home);
      const [isolatedBunInstall, isolatedBunCache, isolatedXdgCache, isolatedXdgState] = readFileSync(isolatedRuntimeLog, 'utf-8').trim().split('\n');
      expect(isolatedBunInstall).toBe(join(readFileSync(isolatedHomeLog, 'utf-8').trim(), '.bun'));
      expect(isolatedBunCache).toBe(join(isolatedBunInstall, 'install', 'cache'));
      expect(isolatedXdgCache).toBe(join(readFileSync(isolatedHomeLog, 'utf-8').trim(), '.cache'));
      expect(isolatedXdgState).toBe(join(readFileSync(isolatedHomeLog, 'utf-8').trim(), '.local', 'state'));
      expect(existsSync(join(hostileBunInstall, 'probe'))).toBe(false);
      expect(existsSync(join(home, '.agents', 'skills', 'obsidian-markdown'))).toBe(false);
      expect(existsSync(join(home, '.codex', 'skills', 'obsidian-markdown'))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('rejects a pre-existing Obsidian Skill staging symlink even when its target matches the pinned digest', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-obsidian-skill-staging-symlink-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const outside = join(tmp, 'outside');
    try {
      mkdirSync(join(home, '.agents', 'skills'), { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'SKILL.md'), '# obsidian-markdown\n');
      symlinkSync(outside, join(home, '.agents', 'skills', 'obsidian-markdown'), 'dir');

      const result = runGlobalRuntimeSetup({
        sourceRoot: ROOT,
        cwd: repo,
        target: 'codex',
        plugins: ['strategy-memory'],
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        obsidianSkills: true,
        env: { ...sanitizedChildEnv(home), HOME: home },
      });

      expect(result.exitCode).toBe(1);
      expect(result.steps.find((step) => step.step === 'configure Obsidian companion Skills')).toMatchObject({
        status: 'failed',
        detail: expect.stringContaining('refusing non-canonical integrity staging root'),
      });
      expect(existsSync(join(home, '.codex', 'skills', 'obsidian-markdown'))).toBe(false);
      expect(readFileSync(join(outside, 'SKILL.md'), 'utf-8')).toBe('# obsidian-markdown\n');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test.each(['outside directory', 'dangling link'] as const)('rejects a shared skills root that is a link to an %s instead of blessing its realpath', (shape) => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-obsidian-skill-root-symlink-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const outside = join(tmp, 'outside');
    try {
      mkdirSync(join(home, '.agents'), { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(join(outside, 'obsidian-markdown'), { recursive: true });
      writeFileSync(join(outside, 'obsidian-markdown', 'SKILL.md'), '# obsidian-markdown\n');
      symlinkSync(shape === 'dangling link' ? join(tmp, 'missing') : outside, join(home, '.agents', 'skills'), 'dir');

      const result = runGlobalRuntimeSetup({
        sourceRoot: ROOT,
        cwd: repo,
        target: 'codex',
        plugins: ['strategy-memory'],
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        obsidianSkills: true,
        env: { ...sanitizedChildEnv(home), HOME: home },
      });

      expect(result.exitCode).toBe(1);
      expect(result.steps.find((step) => step.step === 'configure Obsidian companion Skills')).toMatchObject({
        status: 'failed',
        detail: expect.stringContaining('staging parent escapes canonical authority'),
      });
      expect(existsSync(join(home, '.codex', 'skills', 'obsidian-markdown'))).toBe(false);
      expect(readFileSync(join(outside, 'obsidian-markdown', 'SKILL.md'), 'utf-8'))
        .toBe('# obsidian-markdown\n');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('preflights unowned Obsidian Skill host paths before committing shared staging', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-obsidian-skill-host-preflight-'));
    const source = join(tmp, 'source');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunxLog = join(tmp, 'bunx.log');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      setupFakeSource(source);
      setObsidianSkillIntegrities(source);
      mkdirSync(join(home, '.codex', 'skills', 'obsidian-markdown'), { recursive: true });
      writeFileSync(join(home, '.codex', 'skills', 'obsidian-markdown', 'SKILL.md'), '# user-owned\n');
      writeFakeSkillsCli(tmp, fakeBin);
      writeExecutable(tmp, join(fakeBin, 'bunx'), `#!/bin/bash\nprintf '%s\\n' "$*" > "${bunxLog}"\nexit 0\n`);

      const result = runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        target: 'codex',
        plugins: ['strategy-memory'],
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        obsidianSkills: true,
        env: { ...sanitizedChildEnv(home), HOME: home, BUN_INSTALL: join(home, '.bun'), PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      });

      expect(result.exitCode).toBe(1);
      expect(result.steps.find((step) => step.step === 'configure Obsidian companion Skills')).toMatchObject({
        status: 'failed',
        detail: expect.stringContaining('refusing to refresh unowned host skill'),
      });
      expect(existsSync(bunxLog)).toBe(false);
      expect(existsSync(join(home, '.agents', 'skills', 'obsidian-markdown'))).toBe(false);
      expect(readFileSync(join(home, '.codex', 'skills', 'obsidian-markdown', 'SKILL.md'), 'utf-8'))
        .toBe('# user-owned\n');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('linked host skill roots follow the gate and keep unrelated user entries', () => {
    const temporary = mkdtempSync(join(tmpdir(), 'rh-linked-host-'));
    const source = join(temporary, 'source'), home = join(temporary, 'home'), outside = join(temporary, 'outside'), bin = join(temporary, 'bin');
    try {
      mkdirSync(join(home, '.codex'), { recursive: true }); mkdirSync(outside); mkdirSync(bin);
      setupFakeSource(source); setObsidianSkillIntegrities(source); writeFakeHc(bin); writeFakeSkillsCli(temporary, bin);
      writeExecutable(temporary, join(bin, 'bun'), '#!/bin/bash\nif [[ "$1" == --version ]]; then echo 1.4.0; exit 0; fi\nexit 0\n');
      writeExecutable(temporary, join(bin, 'bunx'), '#!/bin/bash\nfor skill in obsidian-markdown obsidian-cli; do mkdir -p "$HOME/.agents/skills/$skill"; printf "# %s\\n" "$skill" > "$HOME/.agents/skills/$skill/SKILL.md"; done\n');
      writeFileSync(join(outside, 'keep.txt'), 'user\n'); symlinkSync(outside, join(home, '.codex/skills'), 'dir');
      const env = { ...sanitizedChildEnv(home), HOME: home, BUN_INSTALL: join(home, '.bun'), PATH: bin + ':' + process.env.PATH, REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun') };
      const result = runGlobalRuntimeSetup({ sourceRoot: source, cwd: temporary, target: 'codex', plugins: ['strategy-memory'], installCli: false,
        syncSkill: false, hostAdapters: false, externalSkills: false, obsidianSkills: true, env });
      expect(result.exitCode, result.stderr).toBe(0);
      for (const name of ['obsidian-markdown', 'obsidian-cli']) {
        expect(readFileSync(join(outside, name, 'SKILL.md'), 'utf8')).toBe('# ' + name + '\n');
        expect(ownedPath(env, join(home, '.codex/skills', name))?.owner).toBe('strategy-memory');
      }
      expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('user\n');
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  });

  test('dangling host skill roots return a failed step and compensate committed staging', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-obsidian-skill-host-root-dangling-'));
    const source = join(tmp, 'source');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    try {
      mkdirSync(join(home, '.codex'), { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      setupFakeSource(source);
      setObsidianSkillIntegrities(source);
      symlinkSync(join(tmp, 'missing-host-root'), join(home, '.codex', 'skills'), 'dir');
      writeFakeSkillsCli(tmp, fakeBin);
      writeExecutable(tmp, join(fakeBin, 'bunx'), `#!/bin/bash
mkdir -p "$HOME/.agents/skills/obsidian-markdown"
printf '# obsidian-markdown\\n' > "$HOME/.agents/skills/obsidian-markdown/SKILL.md"
exit 0
`);

      const result = runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        target: 'codex',
        plugins: ['strategy-memory'],
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        obsidianSkills: true,
        env: { ...sanitizedChildEnv(home), HOME: home, BUN_INSTALL: join(home, '.bun'), PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      });

      expect(result.exitCode).toBe(1);
      expect(result.steps.find((step) => step.step === 'configure Obsidian companion Skills')).toMatchObject({ status: 'failed' });
      expect(existsSync(join(home, '.agents', 'skills', 'obsidian-markdown'))).toBe(false);
      expect(existsSync(join(tmp, 'missing-host-root'))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('fails closed before any write when an explicit Obsidian dependency is absent from the catalog', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-obsidian-skill-missing-catalog-'));
    const source = join(tmp, 'source');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    try {
      mkdirSync(source, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      setupFakeSource(source);
      const manifestPath = join(source, 'assets', 'skill-commands', 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      manifest.packages = manifest.packages.filter(
        ({ name }: { name: string }) => name !== 'obsidian-markdown',
      );
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

      expect(() => runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        target: 'codex',
        plugins: ['strategy-memory'],
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        obsidianSkills: true,
        env: { ...sanitizedChildEnv(home), HOME: home },
      })).toThrow('required package "obsidian-markdown" is not in this catalog');
      expect(existsSync(join(home, '.agents', 'skills', 'obsidian-cli'))).toBe(false);
      expect(existsSync(join(home, '.codex', 'skills', 'obsidian-cli'))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('fails closed before provider execution when explicit Obsidian Skill integrity is absent', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-obsidian-skill-missing-integrity-'));
    const source = join(tmp, 'source');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    try {
      mkdirSync(source, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      setupFakeSource(source);
      setObsidianSkillIntegrity(source, 'obsidian-markdown', null);

      const result = runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        target: 'codex',
        plugins: ['strategy-memory'],
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        obsidianSkills: true,
        env: { ...sanitizedChildEnv(home), HOME: home },
      });

      expect(result.exitCode).toBe(1);
      expect(result.steps.find((step) => step.step === 'configure Obsidian companion Skills')).toEqual({
        step: 'configure Obsidian companion Skills',
        status: 'failed',
        detail: 'catalog package obsidian-markdown requires a pinned tree integrity digest',
      });
      expect(existsSync(join(home, '.agents', 'skills', 'obsidian-markdown'))).toBe(false);
      expect(existsSync(join(home, '.codex', 'skills', 'obsidian-markdown'))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('repairs Bun dependency loop by reinstalling CLI from a packed tarball and drops superseded release tarballs', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-cli-loop-'));
    const source = join(tmp, 'source');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    const npmLog = join(tmp, 'npm.log');
    try {
      mkdirSync(source, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      setupFakeSource(source);
      const packDir = join(home, '.repo-harness', 'packages');
      setupCheckoutFixture(home, source);
      mkdirSync(packDir, { recursive: true });
      for (const name of ['repo-harness-9.9.8.tgz', 'repo-harness-0.10.0-local.tgz', 'other-1.0.0.tgz']) writeFileSync(join(packDir, name), '');
      writeReadyOfficialCodexPluginCli(tmp, fakeBin, home);
      writeExecutable(
        tmp, join(fakeBin, 'bun'),
        [
          '#!/bin/bash',
          'set -euo pipefail',
          `printf '%s\\n' "$*" >> "${bunLog}"`,
          'if [[ "${1:-}" == "--version" ]]; then echo "1.4.0"; exit 0; fi',
          `if [[ "$*" == "add -g --omit=dev ${source}" ]]; then`,
          '  echo "error: DependencyLoop" >&2',
          '  echo "Resolution: repo-harness@../../../Projects/repo-harness" >&2',
          '  echo "Dependency: repo-harness@^9.9.9" >&2',
          '  exit 1',
          'fi',
          'exit 0',
          '',
        ].join('\n'),
      );
      writeExecutable(tmp,
        join(fakeBin, 'npm'),
        [
          '#!/bin/bash',
          'set -euo pipefail',
          `printf '%s\\n' "$*" >> "${npmLog}"`,
          'if [[ "${1:-}" == "pack" ]]; then',
          '  destination=""',
          '  for ((i=1; i<=$#; i++)); do',
          '    if [[ "${!i}" == "--pack-destination" ]]; then',
          '      next=$((i + 1))',
          '      destination="${!next}"',
          '    fi',
          '  done',
          '  mkdir -p "$destination"',
          '  touch "$destination/repo-harness-9.9.9.tgz"',
          '  printf \'[{"filename":"repo-harness-9.9.9.tgz"}]\\n\'',
          '  exit 0',
          'fi',
          'exit 1',
          '',
        ].join('\n'),
      );

      const result = runGlobalRuntimeSetup({
        plugins: FULL_PLUGINS,
        sourceRoot: source,
        cwd: repo,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        env: { ...sanitizedChildEnv(home), HOME: home, BUN_INSTALL: join(home, '.bun'), PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      });

      expect(result.exitCode, result.stdout).toBe(0);
      const install = result.steps.find((step) => step.step === 'install repo-harness CLI');
      expect(install?.status).toBe('ok');
      expect(install?.detail).toBe('version=9.9.9; repaired=packed-tarball');
      const bunCommands = readFileSync(bunLog, 'utf-8').trim().split('\n');
      expect(bunCommands[0]).toBe('--version');
      expect(bunCommands[1]).toBe(`add -g --omit=dev ${source}`);
      expect(bunCommands[2]).toBe('remove -g repo-harness');
      expect(bunCommands[3]).toBe(`add -g ${join(home, '.repo-harness', 'packages', 'repo-harness-9.9.9.tgz')}`);
      expect(existsSync(join(home, '.repo-harness', 'packages', 'repo-harness-9.9.9.tgz'))).toBe(true);
      expect(readdirSync(packDir).sort()).toEqual(['other-1.0.0.tgz', 'repo-harness-0.10.0-local.tgz', 'repo-harness-9.9.9.tgz']);
      expect(readFileSync(npmLog, 'utf-8')).toContain('pack --json --pack-destination');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('builds missing dist/hook-entry.js before installing a local checkout CLI', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-cli-bundle-'));
    const source = join(tmp, 'source');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    try {
      mkdirSync(join(source, 'src', 'cli'), { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      setupFakeSource(source);
      setupCheckoutFixture(home, source);
      writeFileSync(join(source, 'src', 'cli', 'hook-entry.ts'), 'export {};\n');
      writeExecutable(
        tmp,
        join(fakeBin, 'bun'),
        [
          '#!/bin/bash',
          'set -euo pipefail',
          `printf '%s\\n' "$*" >> "${bunLog}"`,
          'if [[ "${1:-}" == "--version" ]]; then echo "1.4.0"; exit 0; fi',
          'if [[ "${1:-}" == "run" && "${2:-}" == "build:hook-bundle" ]]; then mkdir -p dist; printf "#!/usr/bin/env bun\\n" > dist/hook-entry.js; exit 0; fi',
          'exit 0',
          '',
        ].join('\n'),
      );

      const result = runGlobalRuntimeSetup({
        plugins: [],
        sourceRoot: source,
        cwd: repo,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        env: { ...sanitizedChildEnv(home), HOME: home, BUN_INSTALL: join(home, '.bun'), PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      });

      expect(result.exitCode, result.stdout).toBe(0);
      const bunCommands = readFileSync(bunLog, 'utf-8').trim().split('\n');
      expect(bunCommands).toEqual(['--version', 'run build:hook-bundle', `add -g --omit=dev ${source}`]);
      expect(existsSync(join(source, 'dist', 'hook-entry.js'))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('full setup keeps an unowned bundled skill and commits the other skills', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-full-cross-review-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      const source = join(tmp, 'source');
      copyPackageRuntimeFixture(ROOT, source);
      setupCheckoutFixture(home, source);
      writeExecutable(tmp, join(fakeBin, 'bun'), '#!/bin/bash\nif [[ "${1:-}" == "--version" ]]; then echo 1.4.0; fi\nexit 0\n');

      const portal = join(home, '.claude/skills/repo-harness-herdr-portal');
      mkdirSync(portal, { recursive: true });
      writeFileSync(join(portal, 'SKILL.md'), 'user portal\n');
      const result = runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        target: 'claude',
        plugins: FULL_PLUGINS,
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        env: { ...sanitizedChildEnv(home), HOME: home, BUN_INSTALL: join(home, '.bun'), PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      });

      expect(result.exitCode).toBe(0);
      expect(result.steps.find((step) => step.step === 'configure Waza skills')).toBeUndefined();
      expect(result.steps.find((step) => step.step === 'configure Mermaid skill')?.status).toBe('skipped');
      expect(result.steps.find(step => step.step === 'cross-review skill repo-harness-herdr-portal')).toMatchObject({
        status: 'skipped', detail: expect.stringContaining(`rh has no record of it, so rh does not replace it: ${portal}`),
      });
      expect(readFileSync(join(portal, 'SKILL.md'), 'utf8')).toBe('user portal\n');
      expect(result.steps.find((step) => step.step === 'cross-review skill repo-harness-cross-review')?.status).toBe('ok');
      expect(existsSync(join(home, '.claude', 'skills', 'repo-harness-cross-review', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(home, '.claude', 'skills', 'merge-gate', 'SKILL.md'))).toBe(false);
      expect(existsSync(join(home, '.agents', 'skills', 'think'))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('a core-only selection can install explicitly requested marketplace skills without adding the cross-review plugin', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-minimal-no-cross-review-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunxLog = join(tmp, 'bunx.log');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      writeExecutable(tmp, join(fakeBin, 'bun'), '#!/bin/bash\nif [[ "${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi\nexit 0\n');
      writeFakeSkillsCli(tmp, fakeBin);
      // Provider rule (skills CLI): one distinct agent skillsDir selects copy
      // mode, which writes only that agent's root; claude-code alone skips staging.
      writeExecutable(tmp, join(fakeBin, 'bunx'), `#!/bin/bash
printf '%s\\n' "$*" >> "${bunxLog}"
if [[ "\${1:-}" == "skills@1.9.0" && "\${2:-}" == "add" ]]; then
  if [[ " $* " == *" tw93/Waza "* ]]; then
    names='think hunt check health'
    mkdir -p "$HOME/.agents/rules"
    for rule in anti-patterns.md chinese.md durable-context.md english.md; do printf '# rule\\n' > "$HOME/.agents/rules/$rule"; done
  else
    names='mermaid'
  fi
  if [[ " $* " == *" -a claude-code -s "* ]]; then root="$HOME/.claude/skills"; else root="$HOME/.agents/skills"; fi
  for skill in $names; do
    mkdir -p "$root/$skill"
    printf '# %s\\n' "$skill" > "$root/$skill/SKILL.md"
  done
fi
exit 0
`);

      const runInstall = () => runGlobalRuntimeSetup({
        sourceRoot: ROOT,
        cwd: repo,
        target: 'both',
        plugins: [],
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: true,
        env: { ...sanitizedChildEnv(home), HOME: home, BUN_INSTALL: join(home, '.bun'), PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      });
      const first = runInstall();
      expect(first.exitCode).toBe(0);
      // The second run preflights the host paths that the first run linked.
      const result = runInstall();

      expect(result.exitCode).toBe(0);
      expect(result.steps.find((step) => step.step === 'cross-review skills')).toMatchObject({
        status: 'skipped',
        detail: 'cross-review and peer-runtime plugins not selected',
      });
      expect(readFileSync(bunxLog, 'utf-8')).not.toContain('tw93/Waza');
      expect(readFileSync(bunxLog, 'utf-8')).toContain('skills@1.9.0 add BfdCampos/dotfiles -g -a codex -s mermaid -y');
      expect(existsSync(join(home, '.claude', 'skills', 'think'))).toBe(false);
      expect(existsSync(join(home, '.claude', 'skills', 'mermaid', 'SKILL.md'))).toBe(true);
      expect(realpathSync(join(home, '.codex', 'skills', 'mermaid'))).toBe(realpathSync(join(home, '.agents', 'skills', 'mermaid')));
      expect(lstatSync(join(home, '.codex', 'skills', 'mermaid')).isSymbolicLink()).toBe(true);
      expect(existsSync(join(home, '.claude', 'skills', 'repo-harness-cross-review'))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('full refuses a partial unowned host skill projection', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-partial-skill-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      const source = join(tmp, 'source');
      copyPackageRuntimeFixture(ROOT, source);
      setupCheckoutFixture(home, source);
      mkdirSync(join(home, '.agents', 'skills', 'mermaid'), { recursive: true });
      writeFileSync(join(home, '.agents', 'skills', 'mermaid', 'SKILL.md'), '# mermaid\n');
      mkdirSync(join(home, '.codex', 'skills', 'mermaid'), { recursive: true });
      writeFileSync(join(home, '.codex', 'skills', 'mermaid', 'SKILL.md'), '# mermaid\n');
      writeExecutable(tmp, join(fakeBin, 'bun'), '#!/bin/bash\nif [[ "${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi\nexit 0\n');

      const result = runGlobalRuntimeSetup({
        sourceRoot: source,
        cwd: repo,
        target: 'both',
        plugins: FULL_PLUGINS,
        installCli: false,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: true,
        env: { ...sanitizedChildEnv(home), HOME: home, BUN_INSTALL: join(home, '.bun'), PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      });

      expect(result.exitCode).toBe(1);
      expect(result.steps.find(({ step }) => step === 'configure Mermaid skill')).toMatchObject({
        status: 'failed',
        detail: expect.stringContaining('refusing to refresh unowned host skill'),
      });
      expect(existsSync(join(home, '.claude', 'skills', 'mermaid'))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('update mode checks the mandatory closure even when CLI installation is disabled', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-managed-update-no-cli-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      setupManagedRuntimeReadback(tmp, home, fakeBin, '9.9.8');
      writeExecutable(tmp, join(fakeBin, 'bun'), '#!/bin/bash\nif [[ "${1:-}" == "--version" ]]; then echo 1.4.0; fi\nexit 0\n');

      const result = runGlobalRuntimeSetup({
        sourceRoot: ROOT,
        cwd: repo,
        plugins: [],
        installCli: false,
        installSpec: 'repo-harness@9.9.9',
        updateMode: true,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          REPO_HARNESS_BUN_EXECUTABLE: join(fakeBin, 'bun'),
        },
      });

      expect(result.exitCode).toBe(1);
      expect(result.steps.find((step) => step.step === 'verify managed runtime dependencies')).toMatchObject({ status: 'failed' });
      expect(result.steps.some((step) => step.step === 'install host adapters')).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('the installed candidate handoff checks its closure before projecting host files', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-handoff-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const codexSkills = join(tmp, 'codex-skills');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      setupManagedRuntimeReadback(tmp, home, fakeBin, JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version as string);
      const globalHarness = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness');
      rmSync(globalHarness, { recursive: true, force: true });
      seedGlobalPackageFixture({ HOME: home, BUN_INSTALL: join(home, '.bun') });
      writeExecutable(tmp, join(fakeBin, 'node'), '#!/bin/bash\nif [[ "${1:-}" == "--version" ]]; then echo v22.21.0; exit 0; fi\nexit 1\n');
      recordPluginSelection({ HOME: home });

      const result = spawnSync('bash', [join(ROOT, 'scripts', 'sync-codex-installed-copies.sh')], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${fakeBin}:${dirname(process.execPath)}:/usr/bin:/bin`,
          // Sabotaging PATH alone is not enough: resolveCompatibleNodeRuntime falls through to a
          // tier-3 scan of trusted machine paths (/usr/local/bin, hostedtoolcache, nvm) that finds a
          // real Node 24 on CI. Pin the tier-1 explicit authority at the incompatible fake so the
          // closure check fails closed before PATH and candidate scanning are reached.
          REPO_HARNESS_NODE_BIN: join(fakeBin, 'node'),
          REPO_HARNESS_SOURCE_ROOT: ROOT,
          CODEX_SKILLS_ROOT: codexSkills,
        },
      });

      expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(1);
      expect(result.stderr).toContain(`must satisfy Node ${ARCHCONTEXT_NODE_RANGE}`);
      expect(existsSync(codexSkills)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  test('npx cache sources force copy-based installed skill sync', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-init-npx-'));
    const source = join(tmp, '_npx', 'abc123', 'node_modules', 'repo-harness');
    const home = join(tmp, 'home');
    const fakeBin = join(tmp, 'bin');
    try {
      mkdirSync(source, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      setupFakeSource(source);
      setupCheckoutFixture(home, source);
      writeReadyOfficialCodexPluginCli(tmp, fakeBin, home);
      writeExecutable(tmp, join(fakeBin, 'bun'), '#!/bin/bash\nif [[ "${1:-}" == "--version" ]]; then echo 1.4.0; fi\nexit 0\n');
      writeExecutable(tmp, join(fakeBin, 'npx'), '#!/bin/bash\nexit 0\n');

      const result = runGlobalRuntimeSetup({
        plugins: FULL_PLUGINS,
        sourceRoot: source,
        installCli: false,
        hostAdapters: false,
        externalSkills: false,
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.steps.find((step) => step.step === 'sync repo-harness skill runtime')?.stdout).toContain(
        'link=0',
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('skips CLI self-install when running from the Bun global package source', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-init-self-install-'));
    const home = join(tmp, 'home');
    const source = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    const npmLog = join(tmp, 'npm.log');
    try {
      mkdirSync(source, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      setupFakeSource(source);
      setupCheckoutFixture(home, source);
      writeReadyOfficialCodexPluginCli(tmp, fakeBin, home);
      writeExecutable(tmp, join(fakeBin, 'bun'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${bunLog}"\nif [[ "\${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi\nexit 42\n`);
      writeExecutable(tmp, join(fakeBin, 'npm'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${npmLog}"\nexit 42\n`);

      const result = runGlobalRuntimeSetup({
        plugins: FULL_PLUGINS,
        sourceRoot: source,
        cwd: repo,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        },
      });

      const installStep = result.steps.find((step) => step.step === 'install repo-harness CLI');
      expect(result.exitCode).toBe(0);
      expect(installStep?.status).toBe('skipped');
      expect(installStep?.detail).toContain('already installed from Bun global package source');
      expect(readFileSync(bunLog, 'utf-8')).toBe('--version\n');
      expect(existsSync(npmLog)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('skips CLI self-install when Bun global package links to the workspace source', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-init-linked-source-'));
    const home = join(tmp, 'home');
    const source = join(tmp, 'workspace', 'repo-harness');
    const globalPackage = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    try {
      mkdirSync(source, { recursive: true });
      mkdirSync(join(globalPackage, '..'), { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      setupFakeSource(source);
      writeReadyOfficialCodexPluginCli(tmp, fakeBin, home);
      symlinkSync(source, globalPackage, 'dir');
      setupCheckoutFixture(home, source);
      writeExecutable(tmp, join(fakeBin, 'bun'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${bunLog}"\nif [[ "\${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi\nexit 42\n`);

      const result = runGlobalRuntimeSetup({
        plugins: FULL_PLUGINS,
        sourceRoot: source,
        cwd: repo,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        },
      });

      const installStep = result.steps.find((step) => step.step === 'install repo-harness CLI');
      expect(result.exitCode).toBe(0);
      expect(installStep?.status).toBe('skipped');
      expect(installStep?.detail).toContain('already installed from Bun global package source');
      expect(readFileSync(bunLog, 'utf-8')).toBe('--version\n');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('skip detail appends an update hint when a newer version is available', () => {
    registerArchitecturePlugin();
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-init-update-hint-'));
    const home = join(tmp, 'home');
    const source = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    try {
      mkdirSync(source, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      setupFakeSource(source);
      setupCheckoutFixture(home, source);
      writeReadyOfficialCodexPluginCli(tmp, fakeBin, home);
      writeExecutable(tmp, join(fakeBin, 'bun'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${bunLog}"\nif [[ "\${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi\nexit 42\n`);

      const result = runGlobalRuntimeSetup({
        plugins: FULL_PLUGINS,
        sourceRoot: source,
        cwd: repo,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
        env: {
          ...sanitizedChildEnv(home),
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          REPO_HARNESS_CHECK_UPDATES: '1',
          // readLatestPackageVersion() now receives this injected env directly
          // (see doctor.ts), so the override is set here instead of mutating
          // live process.env.
          REPO_HARNESS_LATEST_VERSION: '99.0.0',
        },
      });

      const installStep = result.steps.find((step) => step.step === 'install repo-harness CLI');
      expect(result.exitCode).toBe(0);
      expect(installStep?.status).toBe('skipped');
      expect(installStep?.detail).toBe(
        'already installed from Bun global package source; version=9.9.9; latest=99.0.0 available — run: rh update',
      );
      expect(readFileSync(bunLog, 'utf-8')).toBe('--version\n');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('skip detail is unchanged when update checks are disabled or the override is current', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-init-update-hint-current-'));
    const home = join(tmp, 'home');
    const source = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    try {
      mkdirSync(source, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      setupFakeSource(source);
      setupCheckoutFixture(home, source);
      writeExecutable(tmp, join(fakeBin, 'bun'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${bunLog}"\nif [[ "\${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi\nexit 42\n`);

      const baseEnv: NodeJS.ProcessEnv = {
        ...sanitizedChildEnv(home),
        HOME: home,
        BUN_INSTALL: join(home, '.bun'),
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      };
      delete baseEnv.REPO_HARNESS_LATEST_VERSION;
      delete baseEnv.REPO_HARNESS_CHECK_UPDATES;
      const runOpts = {
        plugins: FULL_PLUGINS,
        sourceRoot: source,
        cwd: repo,
        syncSkill: false,
        hostAdapters: false,
        externalSkills: false,
      };
      const expectedDetail = 'already installed from Bun global package source; version=9.9.9';

      const unsetStep = runGlobalRuntimeSetup({ ...runOpts, env: baseEnv }).steps.find(
        (step) => step.step === 'install repo-harness CLI',
      );
      expect(unsetStep?.status).toBe('skipped');
      expect(unsetStep?.detail).toBe(expectedDetail);

      // Explicit update checks can still use a caller-provided registry result
      // without spawning the registry client.
      const equalStep = runGlobalRuntimeSetup({
        ...runOpts,
        env: {
          ...baseEnv,
          REPO_HARNESS_CHECK_UPDATES: '1',
          REPO_HARNESS_LATEST_VERSION: '9.9.9',
        },
      }).steps.find((step) => step.step === 'install repo-harness CLI');
      expect(equalStep?.status).toBe('skipped');
      expect(equalStep?.detail).toBe(expectedDetail);

      expect(readFileSync(bunLog, 'utf-8')).toBe('--version\n--version\n');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test('CLI exposes install help for npx users without legacy plugin options', () => {
    const res = spawnSync(process.execPath, [CLI, 'install', '--help'], {
      cwd: ROOT,
      encoding: 'utf-8',
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Usage: rh install');
    expect(res.stdout).toContain('--target <target>');
    expect(res.stdout).toContain('--no-cli');
    expect(res.stdout).not.toContain('--with-reverse-skill');
    expect(res.stdout).toContain('--with-obsidian-skills');
    expect(res.stdout).not.toContain('--brain-root');
    expect(res.stdout).not.toContain('--with-optional');
    expect(res.stdout).not.toContain('--project-type');
    expect(res.stdout).not.toContain('setup-plugins');
  }, 30_000);

  test('CLI install rejects the removed --with-reverse-skill flag before any host write', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-cli-install-reverse-flag-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      const res = spawnSync(process.execPath, [
        CLI, 'install', '--no-plugins', '--target', 'codex', '--no-cli', '--no-sync-skill', '--no-hooks',
        '--no-external-skills', '--with-reverse-skill', '--json',
      ], { cwd: repo, encoding: 'utf-8', env: { ...sanitizedChildEnv(home), HOME: home, BUN_INSTALL: join(home, '.bun') } });

      expect(res.status, `${res.stderr}\n${res.stdout}`).not.toBe(0);
      expect(res.stderr).toContain("unknown option '--with-reverse-skill'");
      for (const surface of ['.repo-harness', '.codex', '.agents']) expect(existsSync(join(home, surface))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test('CLI update refreshes user-level runtime without touching the current repo', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-cli-update-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      mkdirSync(join(home, '.repo-harness'), { recursive: true });
      setupManagedRuntimeReadback(tmp, home, fakeBin);
      installCandidateRuntimeFixture(home, JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version as string);
      writeFileSync(installStateFixturePath({ HOME: home }), `${JSON.stringify({
        protocol: 5,
        selection: FULL_PLUGINS,
        ...versions(FULL_PLUGINS),
        transaction_id: 'existing-full-install',
        applied_at: '2026-07-14T00:00:00.000Z',
        previous: null,
      })}\n`);
      const candidateVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version;
      const migrationInput = join(tmp, 'candidate-config.json');
      const originalConfig = JSON.stringify({ seats: DEFAULT_SEATS_CONFIG, brainRoot: '/retired' });
      writeFileSync(migrationInput, originalConfig);
      writeExecutable(tmp, join(fakeBin, 'bun'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${bunLog}"\nif [[ "\${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi\nif [[ "\${1:-}" == "pm" && "\${2:-}" == "view" ]]; then printf '%s\\n' '${JSON.stringify(candidateVersion)}'; exit 0; fi\nif [[ "\${1:-}" == "add" && "\${2:-}" == "-g" && "\${3:-}" == repo-harness@* ]]; then cp "${migrationInput}" "$HOME/.repo-harness/config.json"; fi\nif [[ "\${1:-}" == */src/cli/index.ts ]]; then exec "${process.execPath}" "$@"; fi\nif [[ "\${3:-}" == archctx@* ]]; then mkdir -p "$HOME/.bun/bin"; ln -sf "$HOME/.bun/install/global/node_modules/archctx/bin/archctx.mjs" "$HOME/.bun/bin/archctx"; fi\nexit 0\n`);

      const runUpdate = () => spawnSync(
        process.execPath,
        [
          CLI,
          'update',
          '--no-sync-skill',
          '--no-hooks',
          '--no-external-skills',
          '--json',
        ],
        {
          cwd: repo,
          encoding: 'utf-8',
          env: {
            ...sanitizedChildEnv(home),
            HOME: home,
            REPO_HARNESS_HOME: join(home, '.repo-harness'),
            BUN_INSTALL: join(home, '.bun'),
            PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
            REPO_HARNESS_BUN_EXECUTABLE: join(fakeBin, 'bun'),
            REPO_HARNESS_CLAUDE_EXECUTABLE: join(fakeBin, 'claude'),
          },
        },
      );
      const res = runUpdate();

      expect(res.status, `${res.stderr}\n${res.stdout}`).toBe(0);
      const result = JSON.parse(res.stdout);
      expect(readFileSync(bunLog, 'utf-8')).toContain('pm view repo-harness@latest version --json --no-cache');
      expect(readFileSync(bunLog, 'utf-8')).toContain(`add -g repo-harness@${candidateVersion}`);
      const backupName = readdirSync(join(home, '.repo-harness')).find(name => name.startsWith('config.json.bak-'));
      expect(backupName).toBeDefined();
      const backup = join(home, '.repo-harness', backupName!);
      expect(readFileSync(backup, 'utf8')).toBe(originalConfig);
      expect(result.steps.find((step: { step: string }) => step.step === 'reconcile installed candidate runtime').detail).toContain(backup);
      expect(result.steps.find((step: { step: string }) => step.step === 'reconcile installed candidate runtime')).toMatchObject({
        status: 'ok',
        detail: expect.stringContaining('scope=partial'),
      });
      expect(result.steps.find((step: { step: string }) => step.step === 'check MCP local config')).toMatchObject({ status: 'skipped' });
      writeFileSync(join(home, '.repo-harness', 'mcp.local.json'), '{"version":2,"permissions":{"allowedRoots":["/private/secret-root"]}}');
      const refused = runUpdate();
      expect(refused.status).toBe(1);
      const refusedSteps: { step: string; status: string; detail?: string }[] = JSON.parse(refused.stdout).steps;
      expect(refusedSteps.at(-1)).toMatchObject({ step: 'check MCP local config', status: 'failed', detail: expect.stringContaining('unsupported version; set "version": 3.') });
      expect(refused.stdout).not.toContain('secret-root');
      expect(refusedSteps.some(step => step.step === 'migrate seats configuration')).toBe(false);
      expect(existsSync(join(home, '.repo-harness', 'config.json'))).toBe(true);
      expect(existsSync(join(repo, '.ai'))).toBe(false);
      expect(existsSync(join(repo, 'tasks'))).toBe(false);
      expect(existsSync(join(repo, 'plans'))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test('candidate reconciliation failure text includes refused fleet path detail and rolls back adopted fleet writes', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-cli-update-fleet-drift-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      mkdirSync(join(home, '.repo-harness'), { recursive: true });
      setupManagedRuntimeReadback(tmp, home, fakeBin);
      const candidateVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version as string;
      installCandidateRuntimeFixture(home, candidateVersion);
      writeFileSync(installStateFixturePath({ HOME: home }), `${JSON.stringify({
        protocol: 5, selection: [], ...versions([]), transaction_id: 'before-fleet-drift',
        applied_at: '2026-07-14T00:00:00.000Z', previous: null,
      })}\n`);
      writeExecutable(tmp, join(fakeBin, 'bun'), `#!/bin/bash\nif [[ "\${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi\nif [[ "\${1:-}" == "pm" && "\${2:-}" == "view" ]]; then printf '%s\\n' '${JSON.stringify(candidateVersion)}'; exit 0; fi\nif [[ "\${1:-}" == *.ts || "\${1:-}" == - ]]; then exec "${process.execPath}" "$@"; fi\nexit 0\n`);

      const claudeDir = join(home, '.claude', 'agents');
      const codexDir = join(home, '.codex', 'agents');
      mkdirSync(claudeDir, { recursive: true });
      mkdirSync(codexDir, { recursive: true });
      const upToDateClaude = join(claudeDir, 'deep-reasoner.md');
      writeFileSync(upToDateClaude, readFileSync(join(ROOT, 'agents', 'fleet', 'deep-reasoner.md')));
      const editedExplorer = join(claudeDir, 'explorer.md');
      const editedBytes = '# locally edited explorer\n';
      writeFileSync(editedExplorer, editedBytes);
      const releasedCodexExplorer = spawnSync('git', ['cat-file', 'blob', 'v0.39.2:.codex/agents/explorer.toml'], { cwd: ROOT }).stdout;
      const codexExplorer = join(codexDir, 'explorer.toml');
      writeFileSync(codexExplorer, releasedCodexExplorer);

      const env = {
        ...sanitizedChildEnv(home),
        HOME: home,
        REPO_HARNESS_HOME: join(home, '.repo-harness'),
        BUN_INSTALL: join(home, '.bun'),
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        REPO_HARNESS_BUN_EXECUTABLE: join(fakeBin, 'bun'),
        REPO_HARNESS_CLAUDE_EXECUTABLE: join(fakeBin, 'claude'),
      };
      const res = spawnSync(process.execPath, [
        CLI, 'update', '--no-sync-skill', '--no-hooks', '--no-external-skills', '--json',
      ], { cwd: repo, encoding: 'utf-8', env });

      expect(res.status).toBe(1);
      const parsed = JSON.parse(res.stdout) as { lines: string[]; steps: Array<{ step: string; status: string; detail?: string; stderr?: string }> };
      const reconcile = parsed.steps.find(step => step.step === 'reconcile installed candidate runtime');
      expect(reconcile).toMatchObject({ status: 'failed' });
      const operatorOutput = `${reconcile?.stderr ?? ''}\n${parsed.lines.join('\n')}`;
      expect(operatorOutput).toContain(`[runtime] failed: install agent fleet - ${editedExplorer}: drift`);
      expect(operatorOutput).toContain(`${codexExplorer}: installed`);
      expect(operatorOutput).not.toContain(upToDateClaude);
      expect(operatorOutput).toContain('rh run install-agent-fleet --force');
      expect(operatorOutput).toContain('rh run install-agent-fleet --accept-user-managed');
      expect(readFileSync(editedExplorer, 'utf-8')).toBe(editedBytes);
      expect(readFileSync(codexExplorer)).toEqual(releasedCodexExplorer);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test.each(['moved SKILL.md', 'dangling link'])('a complete update commits sibling skills when the gate keeps the edited sole cross-review skill (%s)', edit => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-cli-update-refused-skill-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const plugins = ['cross-review', 'peer-runtime'] as const;
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      mkdirSync(join(home, '.repo-harness'), { recursive: true });
      setupManagedRuntimeReadback(tmp, home, fakeBin);
      const candidateVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version as string;
      installCandidateRuntimeFixture(home, candidateVersion);
      // The complete projection requires the launcher that `bun add -g` links.
      mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
      writeExecutable(tmp, join(home, '.bun', 'bin', 'rh'), '#!/bin/sh\n');
      writeFileSync(installStateFixturePath({ HOME: home }), `${JSON.stringify({
        protocol: 5, selection: plugins, ...versions(plugins), transaction_id: 'before-refusal',
        applied_at: '2026-07-14T00:00:00.000Z', previous: null,
      })}\n`);
      writeExecutable(tmp, join(fakeBin, 'bun'), `#!/bin/bash\nif [[ "\${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi\nif [[ "\${1:-}" == "pm" && "\${2:-}" == "view" ]]; then printf '%s\\n' '${JSON.stringify(candidateVersion)}'; exit 0; fi\nif [[ "\${1:-}" == *.ts || "\${1:-}" == - ]]; then exec "${process.execPath}" "$@"; fi\nexit 0\n`);
      const env = {
        ...sanitizedChildEnv(home),
        HOME: home,
        REPO_HARNESS_HOME: join(home, '.repo-harness'),
        BUN_INSTALL: join(home, '.bun'),
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        REPO_HARNESS_BUN_EXECUTABLE: join(fakeBin, 'bun'),
        REPO_HARNESS_CLAUDE_EXECUTABLE: join(fakeBin, 'claude'),
      };
      // rh wrote the only cross-review copy; the user then moved its SKILL.md out or replaced it with a dangling link.
      const crossReview = join(home, '.claude', 'skills', 'repo-harness-cross-review');
      mkdirSync(dirname(crossReview), { recursive: true });
      openHostConfigGate({ env }).writePaths([{ path: crossReview, owner: 'cross-review', entry: { type: 'directory', source: join(ROOT, 'assets', 'skills', 'repo-harness-cross-review') } }]);
      const markerTx = join(tmp, 'tx-claude-marker');
      mkdirSync(markerTx, { recursive: true });
      withHostConfigFileTransaction(markerTx, () => {
        openHostConfigGate({ env }).recordCodegraphRetired('claude', '0.40.2', { at: '2026-12-07T10:20:00.000Z' });
      });
      const danglingTarget = join(tmp, 'missing-cross-review');
      let kept: string[] = [];
      if (edit === 'dangling link') {
        rmSync(crossReview, { recursive: true });
        symlinkSync(danglingTarget, crossReview);
      } else {
        renameSync(join(crossReview, 'SKILL.md'), join(tmp, 'SKILL.md'));
        kept = readdirSync(crossReview).sort();
      }

      const res = spawnSync(process.execPath, [CLI, 'update', '--target', 'claude', '--no-external-skills', '--json'], { cwd: repo, encoding: 'utf-8', env });

      expect(res.status, `${res.stderr}\n${res.stdout}`).toBe(0);
      expect((JSON.parse(res.stdout).steps as { step: string }[]).find(step => step.step === 'reconcile installed candidate runtime')).toMatchObject({
        status: 'ok', detail: expect.stringContaining('scope=complete'),
        stderr: expect.stringContaining(`it changed since rh wrote it, so rh does not replace it: ${crossReview}`),
      });
      if (edit === 'dangling link') expect(readlinkSync(crossReview)).toBe(danglingTarget);
      else expect(readdirSync(crossReview).sort()).toEqual(kept);
      expect(existsSync(join(home, '.claude', 'skills', 'repo-harness-herdr-portal', 'SKILL.md'))).toBe(true);
      const installed = readInstallState(env);
      expect(installed?.transaction_id).not.toBe('before-refusal');
      // Status still reports the refused copy until the user moves it out.
      expect(installStateStatus(installed!, env).drift).toMatchObject({ missing_owners: ['cross-review'], surface_drift: [] });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('update host transaction compensates Obsidian Skill projections when a later step fails', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-cli-update-obsidian-rollback-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const staging = join(home, '.agents', 'skills', 'obsidian-markdown');
    const projected = join(home, '.codex', 'skills', 'obsidian-markdown');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });

      const result = runTransactionalRuntimeRefresh({
        cwd: repo,
        target: 'codex',
        plugins: FULL_PLUGINS,
        obsidianSkills: true,
        env: { ...sanitizedChildEnv(home), HOME: home, BUN_INSTALL: join(home, '.bun') },
      }, options => {
        // The Skills CLI writes the staging copy as a delegated writer, as the runtime step runs it.
        openHostConfigGate({ env: { ...sanitizedChildEnv(home), HOME: home } }).delegate([{ path: staging, owner: 'strategy-memory' }], () => {
          mkdirSync(staging, { recursive: true });
          writeFileSync(join(staging, 'SKILL.md'), '# obsidian-markdown\n');
        }, { transaction: options.transaction });
        mkdirSync(join(home, '.codex', 'skills'), { recursive: true });
        openHostConfigGate({ env: { ...sanitizedChildEnv(home), HOME: home } }).writePaths([{ path: projected, owner: 'strategy-memory', entry: { type: 'symlink', target: staging } }], { transaction: options.transaction });
        return {
          exitCode: 1,
          steps: [
            { step: 'configure Obsidian companion Skills', status: 'ok', detail: 'projected 1 host skills' },
            { step: 'cross-review skills', status: 'failed', detail: 'refusing to overwrite unowned host skill' },
          ],
          lines: [],
          stdout: '',
          stderr: '',
        };
      });

      expect(result.exitCode).toBe(1);
      expect(existsSync(staging)).toBe(false);
      expect(existsSync(projected)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('an injected environment without HOME refuses instead of using process HOME', () => {
    const temporary = mkdtempSync(join(tmpdir(), 'rh-injected-home-'));
    try {
      let ran = false;
      expect(() => runTransactionalRuntimeRefresh({ plugins: [], env: { BUN_INSTALL: join(temporary, '.bun') } }, () => {
        ran = true;
        return { exitCode: 0, steps: [], lines: [], stdout: '', stderr: '' };
      })).toThrow('HOME is required and must be an absolute path');
      expect(ran).toBe(false);
      expect(readdirSync(temporary)).toEqual([]);
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  });

  test('candidate runtime fixture copies published inputs and excludes local state', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'candidate-package-boundary-'));
    const source = join(tmp, 'source');
    const destination = join(tmp, 'candidate');
    try {
      mkdirSync(join(source, 'src'), { recursive: true });
      mkdirSync(join(source, '.ai/harness/runs'), { recursive: true });
      mkdirSync(join(source, 'tests'), { recursive: true });
      writeFileSync(join(source, 'package.json'), JSON.stringify({ files: ['src/', 'README.md'] }));
      writeFileSync(join(source, 'src/entry.ts'), 'export const runtime = true;\n');
      writeFileSync(join(source, 'README.md'), 'Published readme\n');
      writeFileSync(join(source, '.ai/harness/runs/local.json'), '{"local":true}\n');
      writeFileSync(join(source, 'tests/local.test.ts'), 'Local test\n');
      copyPackageRuntimeFixture(source, destination);
      expect(readFileSync(join(destination, 'src/entry.ts'), 'utf8')).toBe('export const runtime = true;\n');
      expect(readFileSync(join(destination, 'README.md'), 'utf8')).toBe('Published readme\n');
      expect(readFileSync(join(destination, 'package.json'), 'utf8')).toBe(readFileSync(join(source, 'package.json'), 'utf8'));
      expect(existsSync(join(destination, '.ai'))).toBe(false);
      expect(existsSync(join(destination, 'tests'))).toBe(false);
      expect(existsSync(join(source, '.ai/harness/runs/local.json'))).toBe(true);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform === 'win32').each([
    { name: 'released parent to current candidate', releasedParent: true },
    { name: 'current parent to released candidate', releasedCandidate: true },
    { name: 'default update restores the staged Mermaid link', restores: true },
    { name: 'mismatched transaction ID skips staged Mermaid links', mismatch: true },
    { name: 'explicit opt-out skips staged Mermaid links', optOut: true },
    { name: 'no skill sync skips staged Mermaid links', noSyncSkill: true },
  ])('$name', ({ releasedParent, releasedCandidate, restores, mismatch, optOut, noSyncSkill }) => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-staged-mermaid-update-')));
    try {
      const home = join(tmp, 'home');
      const bin = join(tmp, 'bin');
      const bun = join(bin, 'bun');
      const env = { ...sanitizedChildEnv(home), PATH: `${bin}:${process.env.PATH ?? ''}`, REPO_HARNESS_BUN_EXECUTABLE: bun };
      mkdirSync(home);
      mkdirSync(bin);
      writeFakeHc(bin);
      setupManagedRuntimeReadback(tmp, home, bin);
      const version = releasedCandidate ? '0.36.1' : '9.9.9';
      const released = join(tmp, 'released');
      if (releasedParent || releasedCandidate) {
        const archive = join(tmp, 'released.tar');
        const archived = spawnSync('git', ['archive', `--output=${archive}`, 'v0.36.1'], { cwd: ROOT, encoding: 'utf8' });
        expect(archived.status, archived.stderr).toBe(0);
        mkdirSync(released);
        const extracted = spawnSync('tar', ['-xf', archive, '-C', released], { encoding: 'utf8' });
        expect(extracted.status, extracted.stderr).toBe(0);
        symlinkSync(join(ROOT, 'node_modules'), join(released, 'node_modules'), 'dir');
        if (releasedCandidate) {
          const build = spawnSync(process.execPath, ['run', 'build:hook-bundle'], { cwd: released, env, encoding: 'utf8' });
          expect(build.status, build.stdout + build.stderr).toBe(0);
        }
      }
      installCandidateRuntimeFixture(home, version, releasedCandidate ? released : ROOT);
      recordPluginSelection(env, [], []);
      seedAntigravityStagedMermaid(home);
      mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
      writeExecutable(tmp, join(home, '.bun', 'bin', 'rh'), '#!/bin/sh\n');
      const providerLog = join(tmp, 'provider.log');
      writeExecutable(tmp, join(bin, 'bunx'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${providerLog}"\nexit 1\n`);
      const marker = STAGED_SKILLS_HANDOFF_ENV;
      const expectMarker = !releasedParent && !optOut;
      const markerPresent = `[[ -n "\${${marker}+set}" ]]`;
      writeExecutable(tmp, bun, [
        '#!/bin/bash',
        'if [[ "${2:-}" == "__reconcile-installed-runtime" ]]; then',
        `  ${expectMarker ? '' : '! '}${markerPresent} || exit 89`,
        ...(mismatch ? [`  export ${marker}=wrong-transaction`] : []),
        `  exec "${process.execPath}" --no-env-file "$@"`,
        'fi',
        // The new candidate clears the marker before calling Bun for runtime setup.
        ...(releasedCandidate ? [] : [`if ${markerPresent}; then exit 90; fi`]),
        'if [[ "${1:-}" == "--version" ]]; then echo 1.4.4; exit 0; fi',
        `if [[ "\${1:-} \${2:-}" == 'pm view' ]]; then echo '"${version}"'; exit 0; fi`,
        `if [[ "\${1:-}" == *.ts || "\${1:-}" == '-' ]]; then exec "${process.execPath}" --no-env-file "$@"; fi`,
        'exit 0',
      ].join('\n') + '\n');

      const run = (cli: string, args: string[]) => spawnSync(process.execPath, ['--no-env-file', cli, ...args], { cwd: tmp, env, encoding: 'utf8' });
      const install = run(CLI, ['install', '--target', 'antigravity']);
      expect(install.status, install.stdout + install.stderr).toBe(0);
      const link = join(home, '.gemini', 'config', 'skills', 'mermaid');
      const staged = join(home, '.agents', 'skills', 'mermaid');
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();

      const parent = releasedParent ? join(released, 'src', 'cli', 'index.ts') : CLI;
      const update = run(parent, [
        'update', '--json',
        ...(releasedCandidate ? ['--version', version] : []),
        ...(optOut ? ['--no-external-skills'] : []),
        ...(noSyncSkill ? ['--no-sync-skill'] : []),
      ]);
      expect(update.status, update.stdout + update.stderr).toBe(0);
      const scope = noSyncSkill ? 'partial' : 'complete';
      expect(JSON.parse(update.stdout).steps).toContainEqual(expect.objectContaining({
        step: 'reconcile installed candidate runtime', status: 'ok', detail: expect.stringContaining(`candidate=${version}; scope=${scope}`),
      }));
      if (restores) expect(readlinkSync(link)).toBe(staged);
      else expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
      expect(existsSync(providerLog)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('CLI update --version installs the requested package version', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-cli-update-version-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      // update keeps the recorded selection, so it needs an install state.
      recordExplicitFullSelection(home);
      setupManagedRuntimeReadback(tmp, home, fakeBin);
      installCandidateRuntimeFixture(home, '9.9.9');
      writeExecutable(tmp, join(fakeBin, 'bun'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${bunLog}"\nif [[ "\${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi\nif [[ "\${1:-}" == */src/cli/index.ts ]]; then exec "${process.execPath}" "$@"; fi\nif [[ "\${3:-}" == archctx@* ]]; then mkdir -p "$HOME/.bun/bin"; ln -sf "$HOME/.bun/install/global/node_modules/archctx/bin/archctx.mjs" "$HOME/.bun/bin/archctx"; fi\nexit 0\n`);

      const res = spawnSync(
        process.execPath,
        [
          CLI,
          'update',
          '--version',
          '9.9.9',
          '--no-sync-skill',
          '--no-hooks',
          '--no-external-skills',
          '--json',
        ],
        {
          cwd: repo,
          encoding: 'utf-8',
          env: {
            ...sanitizedChildEnv(home),
            HOME: home,
            BUN_INSTALL: join(home, '.bun'),
            PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
            REPO_HARNESS_BUN_EXECUTABLE: join(fakeBin, 'bun'),
            REPO_HARNESS_CLAUDE_EXECUTABLE: join(fakeBin, 'claude'),
          },
        },
      );

      expect(res.status, `${res.stderr}\n${res.stdout}`).toBe(0);
      expect(JSON.parse(res.stdout).steps.find((step: { step: string }) => step.step === 'install repo-harness CLI')?.detail).toBe(
        'spec=repo-harness@9.9.9',
      );
      expect(readFileSync(bunLog, 'utf-8')).toContain('add -g repo-harness@9.9.9');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test('CLI update --dry-run lists the local host-config items of the selection and starts no installer', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-cli-update-dry-run-'));
    const home = join(tmp, 'home');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    try {
      const env = sanitizedChildEnv(home);
      seedGlobalPackageFixture(env);
      const settings = join(home, '.claude', 'settings.json');
      mkdirSync(dirname(settings), { recursive: true });
      writeFileSync(settings, '{"statusLine":{"type":"command","command":"user-line"}}\n');
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(join(fakeBin, 'bun'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${bunLog}"\nexit 0\n`);
      chmodSync(join(fakeBin, 'bun'), 0o755);
      const before = listTreeWithoutSymlinkDescent(home).sort();
      // The fixture link stays listed, so a missing global package cannot pass as an unchanged home.
      expect(before).toContain(join('.bun', 'install', 'global', 'node_modules', 'repo-harness'));
      const res = spawnSync(process.execPath, [CLI, 'update', '--dry-run', '--json', '--target', 'claude', '--override', `${settings}#statusLine`], {
        cwd: tmp, encoding: 'utf-8',
        env: { ...env, PATH: `${fakeBin}:${process.env.PATH ?? ''}`, REPO_HARNESS_BUN_EXECUTABLE: join(fakeBin, 'bun'), BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
      });
      expect(res.status, res.stderr).toBe(0);
      const output = JSON.parse(res.stdout);
      expect(output.candidate_changes).toBe('unavailable');
      expect(output.host_config.items).toContainEqual({ path: realpathSync(settings), selector: 'statusLine', action: 'override' });
      expect(existsSync(bunLog)).toBe(false);
      expect(listTreeWithoutSymlinkDescent(home).sort()).toEqual(before);
      // The working directory gets no repository write either.
      expect(readdirSync(tmp).sort()).toEqual(['bin', 'home']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test('CLI top-level --version still prints the CLI version', () => {
    const res = spawnSync(process.execPath, [CLI, '--version'], {
      cwd: ROOT,
      encoding: 'utf-8',
    });

    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  }, 30_000);

  test('CLI update rejects the retired --check and --no-runtime-refresh options', () => {
    for (const retired of ['--check', '--no-runtime-refresh', '--check-updates']) {
      const res = spawnSync(process.execPath, [CLI, 'update', retired], {
        cwd: ROOT,
        encoding: 'utf-8',
      });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain(`unknown option '${retired}'`);
      // The parser rejects the option before the action runs, so no step starts.
      expect(res.stdout).toBe('');
    }
  }, 30_000);

  test('CLI exposes update help for user-level refresh', () => {
    const res = spawnSync(process.execPath, [CLI, 'update', '--help'], {
      cwd: ROOT,
      encoding: 'utf-8',
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Usage: rh update');
    expect(res.stdout).toContain('--version <version>');
    expect(res.stdout).toContain('--channel <channel>');
    expect(res.stdout).not.toContain('--check');
    expect(res.stdout).not.toContain('--no-runtime-refresh');
    expect(res.stdout).toContain('--with-external-skills');
    expect(res.stdout).not.toContain('--with-reverse-skill');
    expect(res.stdout).toContain('--with-obsidian-skills');
    expect(res.stdout).not.toContain('--configure-codegraph');
    expect(res.stdout).not.toContain('--no-codegraph');
    expect(res.stdout).toContain('--no-cli');
    expect(res.stdout).not.toContain('--repo <path>');
    expect(res.stdout).toContain('--dry-run');
    expect(res.stdout).not.toContain('--interactive');
  }, 30_000);

  test('CLI install defaults non-interactively to every runnable plugin with its selected optional ecosystems', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-cli-install-non-tty-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const fakeBin = join(tmp, 'bin');
    const bunLog = join(tmp, 'bun.log');
    const bunxLog = join(tmp, 'bunx.log');
    const codegraphLog = join(tmp, 'codegraph.log');
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      writeFakeHc(fakeBin);
      writeReadyOfficialCodexPluginCli(tmp, fakeBin, home);
      writeFakeCodegraph(tmp, fakeBin, codegraphLog);
      const source = join(tmp, 'source');
      copyPackageRuntimeFixture(ROOT, source);
      const sourceModules = join(source, 'node_modules');
      mkdirSync(sourceModules);
      for (const name of readdirSync(join(ROOT, 'node_modules'))) {
        symlinkSync(join(ROOT, 'node_modules', name), join(sourceModules, name));
      }
      setupCheckoutFixture(home, source);
      const seedGlobalPackage = `import { seedGlobalPackageFixture } from ${JSON.stringify(new URL('../helpers/install-ownership.ts', import.meta.url).href)}; seedGlobalPackageFixture(process.env, { mutable: true });`;
      writeExecutable(tmp, join(fakeBin, 'bun'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${bunLog}"\nif [[ "\${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi\nif [[ "\${1:-}" == "-" || "\${1:-}" == "-e" || "\${1:-}" == *.ts ]]; then exec "${process.execPath}" "$@"; fi\nif [[ " $* " == *" add -g "* ]]; then mkdir -p "$HOME/.bun/bin"; printf '#!/bin/sh\\n' > "$HOME/.bun/bin/rh"; chmod +x "$HOME/.bun/bin/rh"; "${process.execPath}" -e '${seedGlobalPackage.replaceAll("'", "'\\''")}' || exit $?; fi\nexit 0\n`);
      writeFakeSkillsCli(tmp, fakeBin);
      writeExecutable(tmp, join(fakeBin, 'bunx'), `#!/bin/bash
printf '%s\\n' "$*" >> "${bunxLog}"
if [[ "\${1:-}" == "skills@1.9.0" && "\${2:-}" == "add" ]]; then
  if [[ " $* " == *" tw93/Waza "* ]]; then
    names='think hunt check health'
    mkdir -p "$HOME/.agents/rules"
    for rule in anti-patterns.md chinese.md durable-context.md english.md; do printf '# rule\\n' > "$HOME/.agents/rules/$rule"; done
  else
    names='mermaid'
  fi
  for skill in $names; do
    mkdir -p "$HOME/.agents/skills/$skill"
    printf '# %s\\n' "$skill" > "$HOME/.agents/skills/$skill/SKILL.md"
  done
fi
exit 0
`);

      // spawnSync's stdio pipes are never a TTY (isTTY is undefined), so this
      // exercises the non-interactive branch of runGlobalRuntimeBootstrap.
      // Passing input (even empty) closes stdin immediately, so a wrongly
      // interactive code path would fail fast on EOF instead of hanging.
      // Use process.execPath (not literal 'bun') since PATH below is
      // overridden with a fake bin dir; a literal 'bun' command would
      // resolve to the fake shim and never actually run the CLI script.
      const res = spawnSync(
        process.execPath,
        [join(source, 'src/cli/index.ts'), 'install', '--target', 'codex'],
        {
          cwd: repo,
          encoding: 'utf-8',
          input: '',
          timeout: 20000,
          env: {
            ...sanitizedChildEnv(home),
            HOME: home,
            BUN_INSTALL: join(home, '.bun'),
            PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
            REPO_HARNESS_BUN_EXECUTABLE: join(fakeBin, 'bun'),
            REPO_HARNESS_CLAUDE_EXECUTABLE: join(fakeBin, 'claude'),
            REPO_HARNESS_CODEGRAPH_ALLOW_REPO_LOCAL: '0',
          },
        },
      );

      expect(res.status).toBe(0);
      // peer-runtime commands are available on Codex; its portal skill stays Claude-only.
      const codexPlugins = FULL_PLUGINS;
      expect(res.stdout).toContain(`[plugins] ${codexPlugins.join(',')}`);
      expect(res.stdout).not.toContain('[plugins] skipped peer-runtime:');
      expect(existsSync(join(home, '.codex', 'skills', 'repo-harness-herdr-portal'))).toBe(false);
      expect(res.stdout).toContain('install repo-harness CLI');
      expect(readFileSync(bunxLog, 'utf-8')).toContain('skills@1.9.0 add BfdCampos/dotfiles');
      expect(readFileSync(bunxLog, 'utf-8')).not.toContain('tw93/Waza');
      expect(existsSync(join(home, '.codex', 'rules'))).toBe(false);
      expect(existsSync(codegraphLog)).toBe(false);
      expect(JSON.parse(readFileSync(join(home, '.repo-harness', 'install-state.json'), 'utf-8')).plugins.map(({ id }: { id: string }) => id)).toEqual(codexPlugins);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 25000);
});

describe('resolveOptionalRuntimeDeps (interactive optional-dep prompts)', () => {
  test('non-interactive defaults optional ecosystems off', async () => {
    const result = await resolveOptionalRuntimeDeps({ target: 'both' }, undefined, { interactive: false });
    expect(result).toEqual({ externalSkills: false });
  });

  test('non-interactive still honors explicit --no-* flags without prompting', async () => {
    const result = await resolveOptionalRuntimeDeps(
      { target: 'both', externalSkills: false },
      undefined,
      { interactive: false },
    );
    expect(result).toEqual({ externalSkills: false });
  });

  test('interactive mode prompts only for external skills and answering "n" skips it', async () => {
    const input = new PassThrough();
    setTimeout(() => input.write('n\n'), 5);
    setTimeout(() => input.end(), 20);
    const outputChunks: string[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        outputChunks.push(String(chunk));
        callback();
      },
    });

    const result = await resolveOptionalRuntimeDeps({ target: 'both' }, undefined, {
      interactive: true,
      input,
      output,
    });

    expect(result).toEqual({ externalSkills: false });
    expect(outputChunks.join('')).toContain('Install external skills');
    expect(outputChunks.join('')).not.toContain('Install CodeGraph CLI');
  });

  test('interactive mode keeps optional ecosystems off when the answer is blank', async () => {
    const input = new PassThrough();
    setTimeout(() => input.write('\n'), 5);
    setTimeout(() => input.end(), 20);
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });

    const result = await resolveOptionalRuntimeDeps({ target: 'both' }, undefined, {
      interactive: true,
      input,
      output,
    });

    expect(result).toEqual({ externalSkills: false });
  });

  test('interactive mode does not prompt for a flag explicitly passed on the CLI', async () => {
    const input = new PassThrough();
    const outputChunks: string[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        outputChunks.push(String(chunk));
        callback();
      },
    });
    const cmd = { getOptionValueSource: (key: string) => (key === 'externalSkills' ? 'cli' : 'default') };

    const result = await resolveOptionalRuntimeDeps({ target: 'both', externalSkills: false }, cmd, {
      interactive: true,
      input,
      output,
    });

    expect(result).toEqual({ externalSkills: false });
    expect(outputChunks.join('')).toBe('');
  });
});

test('a fleet failure after the CLI install restores the predecessor hoisted archctx packages', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-update-archctx-rollback-'));
  try {
    const home = join(tmp, 'home');
    const fakeBin = join(tmp, 'bin');
    const predecessor = join(tmp, 'predecessor');
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(predecessor);
    writeFileSync(join(predecessor, 'package.json'), JSON.stringify({ name: 'repo-harness', version: '1.0.0' }));
    setupManagedRuntimeReadback(tmp, home, fakeBin, '1.0.0');
    const globalModules = join(home, '.bun/install/global/node_modules');
    const env = { ...sanitizedChildEnv(home), HOME: home, BUN_INSTALL: join(home, '.bun'),
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`, REPO_HARNESS_BUN_EXECUTABLE: process.execPath };
    const result = runTransactionalRuntimeRefresh({ cwd: tmp, target: 'codex', plugins: ['architecture'], env }, () => {
      writeFileSync(join(globalModules, 'repo-harness/package.json'), JSON.stringify({
        name: 'repo-harness', version: '9.9.9', dependencies: { archctx: '9.9.9', 'archctx-contracts': '9.9.9' },
      }));
      for (const packageName of ['archctx', 'archctx-contracts']) {
        writeFileSync(join(globalModules, packageName, 'package.json'), JSON.stringify({ name: packageName, version: '9.9.9' }));
      }
      return {
        exitCode: 1,
        steps: [
          { step: 'install repo-harness CLI', status: 'ok', detail: 'spec=repo-harness@9.9.9' },
          { step: 'install agent fleet', status: 'failed', detail: 'user-edited fleet file' },
        ],
        lines: [], stdout: '', stderr: '',
      };
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(readFileSync(join(globalModules, 'archctx/package.json'), 'utf8')).version).toBe(ARCHCTX_PIN);
    expect(JSON.parse(readFileSync(join(globalModules, 'archctx-contracts/package.json'), 'utf8')).version).toBe(ARCHCTX_CONTRACTS_PIN);
    expect(verifyInstalledManagedRuntime({ sourceRoot: predecessor, cwd: tmp, plugins: ['architecture'], env }).status).toBe('ok');
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

describe('Codex Mermaid projection', () => {
  for (const mode of ['relative', 'absolute', 'missing', 'unknown-directory'] as const) {
    test(`Mermaid projection handles ${mode} paths without user-content deletion`, () => {
      const tmp = mkdtempSync('/tmp/rh-mermaid-projection-');
      const home = join(tmp, 'home');
      const bin = join(tmp, 'bin');
      try {
        mkdirSync(bin, { recursive: true });
        writeFakeHc(bin);
        const stage = join(home, '.agents/skills/mermaid');
        mkdirSync(stage, { recursive: true });
        writeFileSync(join(stage, 'SKILL.md'), '---\nname: mermaid\n---\n# mermaid\n');
        const dest = join(home, '.codex/skills/mermaid');
        mkdirSync(dirname(dest), { recursive: true });
        if (mode === 'relative') symlinkSync('../../.agents/skills/mermaid', dest);
        if (mode === 'absolute') symlinkSync(stage, dest);
        if (mode === 'unknown-directory') {
          mkdirSync(dest); writeFileSync(join(dest, 'SKILL.md'), 'user instructions\n');
        }
        // Only the runtime version probe is external. Mermaid bytes are staged.
        writeExecutable(tmp, join(bin, 'bun'), `#!/bin/bash\nif [[ "$1" == "--version" ]]; then echo 1.4.0; exit 0; fi\nif [[ "$1" == "-" ]]; then exec "${process.execPath}" "$@"; fi\nexit 9\n`);
        writeExecutable(tmp, join(bin, 'bunx'), '#!/bin/bash\nexit 9\n');
        const env = { ...sanitizedChildEnv(home), HOME: home, BUN_INSTALL: join(home, '.bun'), PATH: `${bin}:${process.env.PATH ?? ''}` };
        const result = runGlobalRuntimeSetup({ sourceRoot: ROOT, cwd: tmp, target: 'codex', plugins: [],
          installCli: false, syncSkill: false, hostAdapters: false, externalSkills: true, env });
        const mermaid = result.steps.find(step => step.step === 'configure Mermaid skill');
        expect(mermaid?.status).toBe(mode === 'missing' ? 'ok' : 'failed');
        if (mode !== 'missing') {
          expect(result.exitCode).toBe(1);
          expect(mermaid?.detail).toContain('refusing to refresh unowned host skill');
          expect(mermaid?.detail).toContain('then run: rh install --target codex');
          if (mode === 'unknown-directory') {
            expect(lstatSync(dest).isDirectory()).toBe(true);
            expect(readFileSync(join(dest, 'SKILL.md'), 'utf8')).toBe('user instructions\n');
          } else expect(readlinkSync(dest)).toBe(mode === 'relative' ? '../../.agents/skills/mermaid' : stage);
        } else {
          expect(result.exitCode, result.stderr).toBe(0);
          expect(lstatSync(dest).isSymbolicLink()).toBe(true);
          expect(readlinkSync(dest)).toBe(stage);
        }
      } finally { rmSync(tmp, { recursive: true, force: true }); }
    });
  }
});

describe('Global Working Rules refresh during install and update', () => {
  const userBefore = '## Model Routing\n\nUse the orchestrator model.\n\n';
  const userBetween = '## Herdr 跨 harness 协作\n\n- Talk to the peer pane.\n\n';
  const userAfter = '## Disk hygiene on the Mac mini\n\n- Keep the disk clean.\n';
  const releasedBlock = releasedRulesBlock();
  const releasedTemplate = readFileSync(join(ROOT, 'tests/fixtures/global-rules/released-v0.41.0-template.md'), 'utf8').replace(/\r\n/g, '\n');
  const released = new Map(legacySections(releasedTemplate.match(/```md\n([\s\S]*?)\n```/)![1]!));
  const mixedLegacy = [
    userBefore,
    `${released.get('# Global Working Rules')}\n\n`,
    `${released.get('## Sufficiency and Stop Boundaries')}\n\n`,
    userBetween,
    `${released.get('## Progressive Due Diligence')}\n\n`,
    userAfter,
  ].join('');

  function withRulesRuntime(body: (fixture: {
    home: string;
    path: string;
    run: (
      reportLanguage?: 'follow' | 'zh-CN' | 'en',
      updateMode?: boolean,
      target?: 'codex' | 'both',
      plugins?: readonly PluginId[],
    ) => ReturnType<typeof runGlobalRuntimeSetup>;
  }) => void): void {
    const tmp = mkdtempSync(join(tmpdir(), 'repo-harness-global-rules-refresh-'));
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const source = join(tmp, 'source');
    const fakeBin = join(tmp, 'bin');
    try {
      for (const dir of [home, repo, source, fakeBin, join(home, '.codex')]) mkdirSync(dir, { recursive: true });
      setupFakeSource(source);
      mkdirSync(join(source, 'assets', 'reference-configs'), { recursive: true });
      copyFileSync(
        join(ROOT, 'assets', 'reference-configs', 'global-working-rules.md'),
        join(source, 'assets', 'reference-configs', 'global-working-rules.md'),
      );
      writeExecutable(tmp, join(fakeBin, 'bun'), '#!/bin/bash\nif [[ "${1:-}" == "--version" ]]; then echo 1.4.0; fi\nexit 0\n');
      writeFakeHc(fakeBin);
      writeExecutable(tmp, join(fakeBin, 'pi'), `#!/bin/sh\n[ "$1" = list ] || exit 1\necho 'No packages installed.'\n`);
      const env = {
        ...sanitizedChildEnv(home),
        HOME: home,
        BUN_INSTALL: join(home, '.bun'),
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        REPO_HARNESS_BUN_EXECUTABLE: join(fakeBin, 'bun'),
      };
      const markerTx = join(tmp, 'tx-rules-markers');
      mkdirSync(markerTx, { recursive: true });
      withHostConfigFileTransaction(markerTx, () => {
        const gate = openHostConfigGate({ env });
        gate.recordCodegraphRetired('codex', '0.40.2', { at: '2026-12-07T10:20:00.000Z' });
        gate.recordCodegraphRetired('claude', '0.40.2', { at: '2026-12-07T10:20:01.000Z' });
      });
      body({
        home,
        path: join(home, '.codex', 'AGENTS.md'),
        run: (reportLanguage, updateMode = true, target = 'codex', plugins = []) => runGlobalRuntimeSetup({
          sourceRoot: source,
          cwd: repo,
          target,
          plugins,
          updateMode,
          installCli: false,
          syncSkill: false,
          hostAdapters: false,
          externalSkills: false,
          reportLanguage,
          env,
        }),
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  const rulesStep = (result: ReturnType<typeof runGlobalRuntimeSetup>) =>
    result.steps.find((step) => step.step === 'refresh global working rules');
  const backupDir = (home: string) => join(home, '.repo-harness', 'global-context-backups');
  const vaultDir = (home: string) => join(home, '.repo-harness', 'config', 'vault');

  test('install and update manage Pi rules only for an opted-in Pi selection', () => withRulesRuntime(({ home, run }) => {
    const path = join(home, '.pi', 'agent', 'AGENTS.md');
    expect(run('en', false, 'both').exitCode).toBe(0);
    expect(existsSync(join(home, '.pi'))).toBe(false);
    expect(run('en', false, 'codex', ['pi']).exitCode).toBe(0);
    expect(existsSync(path)).toBe(false);
    expect(setReportingLanguage(home, ROOT, ['claude'], 'zh-CN').status).toBe('ok');
    expect(run(undefined, true, 'both', ['pi']).exitCode).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8'));
    expect(readFileSync(path, 'utf8')).toContain(workflow);

    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, userBefore);
    expect(run('en', false, 'both', ['pi']).exitCode).toBe(0);
    const installed = readFileSync(path, 'utf8');
    expect(installed).toStartWith(userBefore);
    expect(inspectGlobalContext(installed, ROOT).state).toBe('managed-current');
    const inode = lstatSync(path).ino;
    expect(run(undefined, true, 'both', ['pi']).exitCode).toBe(0);
    expect(lstatSync(path).ino).toBe(inode);
    expect(readFileSync(path, 'utf8')).toBe(installed);

    const edited = installed.replace(GLOBAL_RULES_END, `Personal rule.\n${GLOBAL_RULES_END}`);
    writeFileSync(path, edited);
    const update = run('zh-CN', true, 'both', ['pi']);
    expect(update.exitCode).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(installed);
    const notice = rulesStep(update)!.detail!;
    expect(notice).toContain(`replaced-edited:${path}`);
    expect(readFileSync(notice.match(/copy: ([^;]+);/)![1]!, 'utf8')).toBe(edited);
  }), 60_000);

  test('a selected Pi update needs a recorded language and preserves a custom Codex instruction', () => withRulesRuntime(({ home, path, run }) => {
    const pi = join(home, '.pi', 'agent', 'AGENTS.md');
    const update = () => rulesStep(run(undefined, true, 'both', ['pi']));
    expect(update()?.detail).toContain(`skipped-not-opted-in:${pi}`);
    expect(existsSync(pi)).toBe(false);
    const language = { preset: 'custom', instruction: 'Report in French.' } as const;
    writeFileSync(path, renderGlobalRulesBlock(ROOT, language));
    expect(update()?.detail).toContain(`created:${pi}`);
    expect(inspectGlobalContext(readFileSync(pi, 'utf8'), ROOT)).toMatchObject({ state: 'managed-current', language });
  }), 60_000);

  test.each(['AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'])('Pi install preserves the existing %s context', (name) => withRulesRuntime(({ home, run }) => {
    const dir = join(home, '.pi', 'agent');
    const path = join(dir, 'AGENTS.md');
    const alternate = join(dir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(alternate, userBefore);
    const sameFile = existsSync(path); // AGENTS.MD is AGENTS.md on case-insensitive filesystems.
    const result = run('en', false, 'both', ['pi']);
    expect(result.exitCode).toBe(0);
    if (sameFile) {
      expect(readFileSync(path, 'utf8')).toStartWith(userBefore);
    } else {
      const piCandidate = name === 'CLAUDE.MD' && existsSync(join(dir, 'CLAUDE.md')) ? 'CLAUDE.md' : name;
      expect(rulesStep(result)).toMatchObject({ status: 'skipped', detail: expect.stringContaining(`would take precedence over ${join(realpathSync(dir), piCandidate)} in Pi`) });
      expect(existsSync(path)).toBe(false);
      expect(readFileSync(alternate, 'utf8')).toBe(userBefore);
    }
  }), 30_000);

  test('Pi update and a reporting-language save refuse a higher-priority context', () => withRulesRuntime(({ home, run }) => {
    const dir = join(home, '.pi', 'agent');
    expect(run('en', false, 'both', ['pi']).exitCode).toBe(0);
    const path = join(dir, 'AGENTS.md');
    const installed = readFileSync(path, 'utf8');
    const override = join(dir, 'AGENTS.override.md');
    writeFileSync(override, userBefore);
    const result = run(undefined, true, 'both', ['pi']);
    expect(result.exitCode).toBe(0);
    expect(rulesStep(result)).toMatchObject({ status: 'skipped', detail: expect.stringContaining('AGENTS.override.md') });
    expect(setReportingLanguage(home, ROOT, ['pi'], 'zh-CN')).toMatchObject({ status: 'skipped', changed_hosts: [] });
    expect(readFileSync(path, 'utf8')).toBe(installed);
    expect(readFileSync(override, 'utf8')).toBe(userBefore);
  }), 30_000);

  test.skipIf(process.platform === 'win32')('install refuses links at the Pi rules file and both path components', () => {
    for (const components of [['.pi'], ['.pi', 'agent'], ['.pi', 'agent', 'AGENTS.md']]) {
      withRulesRuntime(({ home, run }) => {
        const link = join(home, ...components);
        const outside = join(home, 'link-target');
        const target = join(outside, ...['.pi', 'agent', 'AGENTS.md'].slice(components.length));
        mkdirSync(dirname(target), { recursive: true });
        mkdirSync(dirname(link), { recursive: true });
        writeFileSync(target, userBefore);
        symlinkSync(outside, link, components.length === 3 ? 'file' : 'dir');
        expect(run('en', false, 'both', ['pi']).exitCode).toBe(0);
        expect(readFileSync(target, 'utf8')).toBe(userBefore);
        expect(lstatSync(link).isSymbolicLink()).toBe(true);
      });
    }
  }, 30_000);

  test.skipIf(process.platform === 'win32')('Pi rules rollback refuses a linked parent with the installed bytes', () => withRulesRuntime(({ home }) => {
    const env = { ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun') };
    const dir = join(home, '.pi', 'agent');
    const outside = join(home, 'linked-agent');
    const transaction = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(ROOT, home, ['pi'], 'en'), home).status).toBe('ok');
    const installed = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    renameSync(dir, outside);
    symlinkSync(outside, dir, 'dir');
    expect(() => rollbackInstallHostTransaction(transaction)).toThrow('without a symbolic link');
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, 'AGENTS.md'), 'utf8')).toBe(installed);
  }));

  test('a released block with a custom instruction and no ledger record syncs', () => withRulesRuntime(({ path, run }) => {
    const language = { preset: 'custom', instruction: 'Report in French.' } as const;
    const [old, current] = [releasedRulesBlock(language), renderGlobalRulesBlock(ROOT, language)];
    expect(old).not.toBe(current);
    writeFileSync(path, `${userBefore}${old}`);

    expect(run().exitCode).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(`${userBefore}${current}\n${workflow}`);
  }), 30_000);

  test('setting the language replaces both recorded presets, keeps user text and keeps no whole-file copy', () => withRulesRuntime(({ home, path }) => {
    const claudePath = join(home, '.claude', 'CLAUDE.md');
    mkdirSync(dirname(claudePath), { recursive: true });
    const codex = `${userBefore}${renderGlobalRulesBlock(ROOT, { preset: 'en', instruction: 'Use English to report to user.' })}`;
    const claude = `${userBefore}${renderGlobalRulesBlock(ROOT, { preset: 'custom', instruction: 'Report in French.' })}`;
    writeFileSync(path, codex);
    writeFileSync(claudePath, claude);
    const result = setReportingLanguage(home, ROOT, ['codex', 'claude'], 'zh-CN');
    expect([result.status, result.changed_hosts]).toEqual(['ok', ['codex', 'claude']]);
    for (const file of [path, claudePath]) {
      const saved = readFileSync(file, 'utf8');
      expect(saved).toStartWith(userBefore);
      expect(inspectGlobalContext(saved, ROOT).language?.preset).toBe('zh-CN');
    }
    expect(setReportingLanguage(home, ROOT, ['codex', 'claude'], 'zh-CN').changed_hosts).toEqual([]);
    expect(existsSync(backupDir(home))).toBe(false);
    expect(readdirSync(vaultDir(home))).toEqual([]);
  }));

  test('an unbalanced second host refuses the whole language change before writing; a linked one is the same file', () => withRulesRuntime(({ home, path }) => {
    const claudePath = join(home, '.claude', 'CLAUDE.md');
    mkdirSync(dirname(claudePath), { recursive: true });
    writeFileSync(path, userBefore);
    const broken = '<!-- BEGIN: repo-harness global-working-rules -->\n';
    writeFileSync(claudePath, broken);
    expect(setReportingLanguage(home, ROOT, ['codex', 'claude'], 'en').status).toBe('skipped');
    expect(readFileSync(claudePath, 'utf8')).toBe(broken);
    rmSync(claudePath);
    symlinkSync(path, claudePath);
    expect(setReportingLanguage(home, ROOT, ['codex', 'claude'], 'en')).toMatchObject({ status: 'ok', changed_hosts: ['codex', 'claude'] });
    const saved = readFileSync(path, 'utf8');
    expect(saved.split(GLOBAL_RULES_END)).toHaveLength(2);
    expect(saved).toStartWith(userBefore);
    expect(lstatSync(claudePath).isSymbolicLink()).toBe(true);
  }));

  test('setting the language installs missing, unmanaged and released rules through the existing merge', () => {
    for (const current of [null, userBefore, mixedLegacy, releasedBlock]) {
      withRulesRuntime(({ home, path }) => {
        if (current === null) rmSync(path, { force: true });
        else writeFileSync(path, current);
        expect(setReportingLanguage(home, ROOT, ['codex'], 'follow').status).toBe('ok');
        const saved = readFileSync(path, 'utf8');
        expect(inspectGlobalContext(saved, ROOT)).toMatchObject({ state: 'managed-current', language: { preset: 'follow' } });
        if (current?.includes(userBefore)) expect(saved).toStartWith(userBefore);
      });
    }
  });

  // An older parent CLI hands update to the candidate without a report language.
  test('update needs a flag only when neither the block nor the ledger has a language', () => withRulesRuntime(({ home, path, run }) => {
    const claudePath = join(home, '.claude', 'CLAUDE.md');
    const unrecorded = releasedBlock.replace(/^<!-- repo-harness reporting-language: .*\n/m, '');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(path, mixedLegacy);
    writeFileSync(claudePath, unrecorded);
    const result = run(undefined, true, 'both');
    expect(result.exitCode).toBe(0);
    const step = rulesStep(result);
    expect(step?.status).toBe('skipped');
    expect(step?.detail).toContain(`skipped-legacy:${path} (legacy repo-harness rules without markers; run \`rh update --report-language follow|zh-CN|en\``);
    expect(step?.detail).toContain(`skipped-language:${claudePath} (no readable reporting language in the block or ledger; run \`rh update --report-language`);
    expect(readFileSync(path, 'utf-8')).toBe(mixedLegacy);
    expect(readFileSync(claudePath, 'utf-8')).toBe(unrecorded);
    const repaired = run('zh-CN', true, 'both');
    expect(rulesStep(repaired)?.detail).toContain(`replaced-edited:${claudePath}`);
    const installed = readFileSync(claudePath, 'utf8');
    expect(inspectGlobalContext(installed, ROOT).language?.preset).toBe('zh-CN');
    const edited = ('before\n' + installed.replace(/^<!-- repo-harness reporting-language: .*\n/m, '') + 'after').replaceAll('\n', '\r\n');
    writeFileSync(claudePath, edited);
    const refresh = rulesStep(run(undefined, true, 'both'))!;
    expect(refresh.detail?.split('replaced-edited:')).toHaveLength(2);
    const copy = refresh.detail!.match(/copy: ([^;]+);/)![1]!;
    expect(readFileSync(copy, 'utf8')).toBe(edited);
    expect(readFileSync(claudePath, 'utf8')).toBe(('before\n' + installed + 'after').replaceAll('\n', '\r\n'));
    expect(rulesStep(run(undefined, true, 'both'))?.detail).toContain(`unchanged:${claudePath}`);
  }), 30_000);

  test('a symlinked instruction file is followed: the target gets the block and the link stays', () => withRulesRuntime(({ home, path, run }) => {
    const target = join(home, 'dotfiles-AGENTS.md');
    writeFileSync(target, userBefore);
    symlinkSync(target, path);
    const result = run('zh-CN');
    expect(result.exitCode).toBe(0);
    expect(rulesStep(result)).toMatchObject({ status: 'ok', detail: `appended:${path}` });
    expect(inspectGlobalContext(readFileSync(target, 'utf-8'), ROOT).state).toBe('managed-current');
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
  }), 30_000);

  test.skipIf(process.getuid?.() === 0)('an unreadable rules file stays out of the backup and is skipped inside the update transaction', () => withRulesRuntime(({ home, path }) => {
    writeFileSync(path, mixedLegacy);
    chmodSync(path, 0o000);
    try {
      const env = {
        ...sanitizedChildEnv(home),
        HOME: home,
        BUN_INSTALL: join(home, '.bun'),
        PATH: `${join(home, '..', 'bin')}:${process.env.PATH ?? ''}`,
        REPO_HARNESS_BUN_EXECUTABLE: join(home, '..', 'bin', 'bun'),
      };
      expect(installProfileHostMutationPaths(env)).not.toContain(path);
      expect(installProfileHostMutationPaths(env)).toContain(join(home, '.claude', 'CLAUDE.md'));
      const result = runTransactionalRuntimeRefresh({
        sourceRoot: join(home, '..', 'source'), cwd: join(home, '..', 'repo'), target: 'codex', plugins: [],
        updateMode: true, installCli: false, syncSkill: false, hostAdapters: false, externalSkills: false,
        reportLanguage: 'en', env,
      });
      expect(result.exitCode).toBe(0);
      expect(rulesStep(result)?.status).toBe('skipped');
      expect(rulesStep(result)?.detail).toContain(`skipped-unreadable:${path} (`);
      expect(rulesStep(result)?.detail).toContain('make it a readable regular file to enable managed sync');
    } finally {
      chmodSync(path, 0o644);
    }
    expect(readFileSync(path, 'utf-8')).toBe(mixedLegacy);
  }), 30_000);

  test('a CRLF file with a recorded header stays CRLF and a second update is a no-op', () => withRulesRuntime(({ home, path, run }) => {
    const crlf = (text: string) => text.replace(/\n/g, '\r\n');
    const expected = crlf(`${userBefore}${renderGlobalRulesBlock(ROOT, { preset: 'en', instruction: 'Use English to report to user.' })}\n${userAfter}\n${workflow}`);
    writeFileSync(path, expected);
    expect(inspectGlobalContext(expected, ROOT).state).toBe('managed-current');
    const unchanged = run();
    expect(rulesStep(unchanged)).toMatchObject({ status: 'ok', detail: `unchanged:${path}` });
    expect(readFileSync(path, 'utf-8')).toBe(expected);

    // A released block in CRLF is proved managed and refreshed in CRLF.
    const stale = crlf(`${userBefore}${releasedBlock}\n${userAfter}`);
    writeFileSync(path, stale);
    const refreshed = run('en');
    expect(rulesStep(refreshed)).toMatchObject({ status: 'ok', detail: `updated:${path}` });
    expect(readFileSync(path, 'utf-8')).toBe(expected);
    expect(rulesStep(run())).toMatchObject({ status: 'ok', detail: `unchanged:${path}` });
    expect(existsSync(backupDir(home))).toBe(false);
  }), 60_000);

  test('an edited rules file stays byte-identical if the vault refuses its recovery copy', () => withRulesRuntime(({ home, path }) => {
    const edited = releasedBlock.replace('Rule 0:', 'Private:');
    writeFileSync(path, edited);
    mkdirSync(vaultDir(home), { recursive: true });
    writeFileSync(join(vaultDir(home), '.gitignore'), 'foreign guard\n');
    const result = applyGlobalContextRefresh(preflightGlobalContextRefresh(ROOT, home, ['codex'], undefined), home);
    expect(result.status).toBe('failed');
    expect(readFileSync(path, 'utf8')).toBe(edited);
  }));

  test('a file that changes between preflight and apply fails with the re-run message', () => withRulesRuntime(({ home, path }) => {
    writeFileSync(path, mixedLegacy);
    const plan = preflightGlobalContextRefresh(ROOT, home, ['codex'], 'en');
    expect(plan.files[0]?.outcome).toBe('write');
    writeFileSync(path, `${mixedLegacy}\n## Added later\n`);
    expect(applyGlobalContextRefresh(plan, home)).toEqual({
      status: 'failed',
      detail: `failed:${path} (changed after preflight; re-run)`,
    });
    expect(readFileSync(path, 'utf-8')).toBe(`${mixedLegacy}\n## Added later\n`);
  }));

  test.skipIf(process.getuid?.() === 0)('a failed vault copy before a legacy migration leaves the rules file unwritten and stops update', () => withRulesRuntime(({ home, path, run }) => {
    writeFileSync(path, mixedLegacy);
    mkdirSync(vaultDir(home), { recursive: true });
    chmodSync(vaultDir(home), 0o500);
    try {
      const applied = applyGlobalContextRefresh(preflightGlobalContextRefresh(ROOT, home, ['codex'], 'en'), home);
      expect(applied.status).toBe('failed');
      expect(applied.detail).toStartWith(`failed:${path} (EACCES`);
      // In update mode the failed refresh is the last step: no later host write and no user-file notice run.
      const update = run('en');
      expect(update.exitCode).toBe(1);
      expect(update.steps.at(-1)).toMatchObject({ step: 'refresh global working rules', status: 'failed' });
    } finally {
      chmodSync(vaultDir(home), 0o700);
    }
    expect(readFileSync(path, 'utf-8')).toBe(mixedLegacy);
  }));

  test('a failed install transaction restores both rules files, also a linked target with an adopted block', () => withRulesRuntime(({ home, path }) => {
    const env = { ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun') };
    const claudePath = join(home, '.claude', 'CLAUDE.md');
    const target = join(home, 'dotfiles-CLAUDE.md');
    const claude = `${userBefore}${releasedBlock}`;
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(path, mixedLegacy);
    writeFileSync(target, claude);
    symlinkSync(target, claudePath);
    const transaction = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    const applied = applyGlobalContextRefresh(preflightGlobalContextRefresh(ROOT, home, ['codex', 'claude'], 'en'), home);
    expect(applied.status).toBe('ok');
    expect(readFileSync(path, 'utf-8')).not.toBe(mixedLegacy);
    expect(readFileSync(target, 'utf-8')).not.toBe(claude);
    rollbackInstallHostTransaction(transaction);
    expect(readFileSync(path, 'utf-8')).toBe(mixedLegacy);
    expect(readFileSync(target, 'utf-8')).toBe(claude);
    expect(lstatSync(claudePath).isSymbolicLink()).toBe(true);

    // A linked target with legacy sections only: the rollback puts back the vault copy that the migration took.
    const legacyTarget = join(home, 'dotfiles-AGENTS.md');
    rmSync(path);
    writeFileSync(legacyTarget, mixedLegacy);
    symlinkSync(legacyTarget, path);
    const linked = beginInstallHostTransaction(installProfileTransactionPaths(env), env);
    expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(ROOT, home, ['codex'], 'en'), home).status).toBe('ok');
    expect(readFileSync(legacyTarget, 'utf-8')).not.toBe(mixedLegacy);
    rollbackInstallHostTransaction(linked);
    expect(readFileSync(legacyTarget, 'utf-8')).toBe(mixedLegacy);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
  }));

  test('a valid block with a released section outside it: the whole file goes to the vault before the migration, and a revert gives it back', () => withRulesRuntime(({ home, path }) => {
    const block = renderGlobalRulesBlock(ROOT, { preset: 'en', instruction: 'Use English to report to user.' });
    const original = `${userBefore}${block}\n${released.get('## Progressive Due Diligence')}\n\n${userAfter}`;
    const claudePath = join(home, '.claude', 'CLAUDE.md');
    const target = join(home, 'dotfiles-CLAUDE.md');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(path, original);
    writeFileSync(target, original);
    symlinkSync(target, claudePath);
    expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(ROOT, home, ['codex', 'claude'], 'en'), home).status).toBe('ok');
    const ledger = JSON.parse(readFileSync(join(home, '.repo-harness', 'config', 'ledger.json'), 'utf8'));
    for (const file of [path, target]) {
      expect(readFileSync(file, 'utf8'), file).not.toBe(original);
      const backup = String(ledger.files[realpathSync(file)].backup).replace('sha256:', '');
      expect(readFileSync(join(vaultDir(home), backup), 'utf8'), file).toBe(original);
    }
    expect(openHostConfigGate({ env: { HOME: home } }).revert([path, claudePath]).map((entry) => entry.action)).toEqual(['text_removed', 'text_removed']);
    for (const file of [path, target]) expect(readFileSync(file, 'utf8'), file).toBe(original);
    expect(lstatSync(claudePath).isSymbolicLink()).toBe(true);
    if (process.getuid?.() === 0) return;
    // No vault copy, no migration.
    const other = `${original}## Later\n`;
    writeFileSync(path, other);
    chmodSync(vaultDir(home), 0o500);
    try { expect(applyGlobalContextRefresh(preflightGlobalContextRefresh(ROOT, home, ['codex'], 'en'), home).status).toBe('failed'); }
    finally { chmodSync(vaultDir(home), 0o700); }
    expect(readFileSync(path, 'utf8')).toBe(other);
  }));

  test('a flag migrates the legacy span, keeps every user section, and a second update is a no-op', () => withRulesRuntime(({ home, path, run }) => {
    writeFileSync(path, mixedLegacy);
    const migrated = run('zh-CN');
    expect(migrated.exitCode).toBe(0);
    expect(rulesStep(migrated)).toMatchObject({
      status: 'ok',
      detail: `migrated-legacy:${path} (replaced: Global Working Rules, Sufficiency and Stop Boundaries, Progressive Due Diligence; kept user sections: Model Routing, Herdr 跨 harness 协作, Disk hygiene on the Mac mini)`,
    });
    const block = renderGlobalRulesBlock(ROOT, { preset: 'zh-CN', instruction: 'Use Chinese to report to user.' });
    const expected = `${userBefore}${block}\n${userBetween}${userAfter}\n${workflow}`;
    const content = readFileSync(path, 'utf-8');
    expect(content).toBe(expected);
    for (const removed of ['Rule 0: old wording.', 'Old stop rule.', '### P1: Architecture Map', 'Old map rule.']) {
      expect(content).not.toContain(removed);
    }

    const again = run();
    expect(again.exitCode).toBe(0);
    expect(rulesStep(again)).toMatchObject({ status: 'ok', detail: `unchanged:${path}` });
    expect(readFileSync(path, 'utf-8')).toBe(expected);

    // The migration took out text with no ledger record, so the vault holds the file before it and a revert puts it back.
    expect(openHostConfigGate({ env: { ...process.env, HOME: home } }).revert([path])).toEqual([{ path, action: 'text_removed', baseline: 'proved' }]);
    expect(readFileSync(path, 'utf-8')).toBe(mixedLegacy);

    const edited = expected.replace('Rule 0:', 'Old rule 0:');
    writeFileSync(path, edited);
    const refresh = rulesStep(run('en'));
    expect(refresh).toMatchObject({ status: 'ok', detail: expect.stringContaining(`replaced-edited:${path}`) });
    expect(readFileSync(refresh!.detail!.match(/copy: ([^;]+);/)![1]!, 'utf8')).toBe(edited);
    expect(readFileSync(path, 'utf8')).toBe(expected);
  }), 60_000);

  test('install also refreshes a released block', () => withRulesRuntime(({ path, run }) => {
    writeFileSync(path, `${userBefore}${releasedBlock}`);
    const refreshed = run(undefined, false);
    expect(refreshed.exitCode).toBe(0);
    expect(rulesStep(refreshed)).toMatchObject({ status: 'ok', detail: `updated:${path}` });
    expect(readFileSync(path, 'utf-8'))
      .toBe(`${userBefore}${renderGlobalRulesBlock(ROOT, { preset: 'en', instruction: 'Use English to report to user.' })}\n${workflow}`);
  }), 60_000);

  test('a file without rules is skipped without a flag and never created', () => withRulesRuntime(({ path, run }) => {
    const skipped = run();
    expect(skipped.exitCode).toBe(0);
    expect(rulesStep(skipped)?.status).toBe('skipped');
    expect(rulesStep(skipped)?.detail).toContain('not opted in; run `rh update --report-language follow|zh-CN|en` to install the rules');
    expect(existsSync(path)).toBe(false);

    const created = run('follow');
    expect(rulesStep(created)).toMatchObject({ status: 'ok', detail: `created:${path}` });
    expect(inspectGlobalContext(readFileSync(path, 'utf-8'), ROOT).state).toBe('managed-current');
  }), 60_000);

  test('the candidate request carries only a valid report language and refuses retired protocol 1 and 2 requests', () => {
    const request = {
      protocol: 3, transaction_id: 't', transaction_backup_root: '/tmp/b', parent_token: 'p', cwd: '/tmp',
      candidate: { root: '/tmp/c', version: '9.9.9', package_digest: 'sha256:00' },
      target: 'codex', sync_skill: false, host_adapters: false, external_skills: false,
      obsidian_skills: false,
    } as const;
    expect(parseCandidateRequest(encodeCandidateRequest(request), '9.9.9').codegraph).toBeUndefined();
    expect(parseCandidateRequest(encodeCandidateRequest({ ...request, codegraph: true }), '9.9.9').codegraph).toBe(true);
    expect(parseCandidateRequest(encodeCandidateRequest({ ...request, codegraph: false }), '9.9.9').codegraph).toBe(false);
    expect(() => parseCandidateRequest(encodeCandidateRequest({ ...request, codegraph: 'yes' as unknown as boolean }), '9.9.9')).toThrow('invalid shape');
    expect(parseCandidateRequest(encodeCandidateRequest({ ...request, report_language: 'zh-CN' }), '9.9.9').report_language).toBe('zh-CN');
    expect(parseCandidateRequest(encodeCandidateRequest(request), '9.9.9').report_language).toBeUndefined();
    expect(() => parseCandidateRequest(encodeCandidateRequest({ ...request, report_language: 'custom' as 'en' }), '9.9.9')).toThrow('invalid shape');
    const overrides = [{ path: '/home/u/.claude/settings.json', selector: 'statusLine' }];
    expect(parseCandidateRequest(encodeCandidateRequest({ ...request, overrides }), '9.9.9').overrides).toEqual(overrides);
    // A released candidate ignores the field, so a receipt with no echo of the selection fails the parent's step.
    const receipt = { protocol: 3, transaction_id: 't', candidate_package_root: '/tmp/c', candidate_version: '0.35.0', candidate_package_digest: 'sha256:00',
      route_registry_digest: 'sha256:00', selected_target: 'codex', adapter_projection_digests: {}, ownership_manifest_digest: null, reconciliation_scope: 'partial', verified_at: 'now' } as const;
    expect(() => assertReceiptSelection(overrides, parseCandidateReceipt(JSON.stringify(receipt)))).toThrow('candidate 0.35.0 did not apply the --override selection');
    expect(() => assertReceiptSelection(overrides, parseCandidateReceipt(JSON.stringify({ ...receipt, overrides })))).not.toThrow();
    expect(() => assertReceiptSelection(undefined, parseCandidateReceipt(JSON.stringify(receipt)))).not.toThrow();
    // A selection this version cannot read, and a field it does not know, are refused, not dropped.
    for (const invalid of [{ overrides: [{ path: 'relative', selector: 'statusLine' }] }, { overrides: [{ path: '/a', selector: '' }] }, { future_field: true }]) {
      expect(() => parseCandidateRequest(encodeCandidateRequest({ ...request, ...invalid } as unknown as CandidateReconciliationRequest), '9.9.9')).toThrow('invalid shape');
    }
    // A released parent before request protocol 3 cannot drive this candidate; the candidate names the direct bootstrap.
    for (const protocol of [1, 2]) {
      expect(() => parseCandidateRequest(encodeCandidateRequest({ ...request, protocol, reverse_skill: false } as unknown as CandidateReconciliationRequest), '9.9.9'))
        .toThrow(new CandidateRequestProtocolRetiredError(protocol, '9.9.9'));
    }
    // A protocol 3 request that still carries a retired field is refused, not silently ignored.
    for (const retired of [{ profile: 'full' }, { reverse_skill: true }, { reverse_skill: false }]) {
      expect(() => parseCandidateRequest(encodeCandidateRequest({ ...request, ...retired } as unknown as CandidateReconciliationRequest), '9.9.9')).toThrow('invalid shape');
    }
  });
});
