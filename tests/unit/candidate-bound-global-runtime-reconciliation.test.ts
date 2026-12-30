import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join, resolve } from 'path';
import { spawnSync } from 'child_process';
import { createHash, randomUUID } from 'crypto';

import { copyPackageRuntimeFixture, writeShellExecutableFixture } from '../helpers/repo-fixture';
import { startFakeHcRelease, writeFakeHc } from '../helpers/fake-hc';
import { HC_MIN_VERSION } from '../../src/core/terminal/herdr-pin';
import { DEFAULT_SEATS_CONFIG } from '../../src/core/board/seats-settings';
import { FLOOR_COMMANDS, installStateFixturePath, PRE_FLOOR_HOSTS, recordPluginSelection, seedGlobalPackageFixture } from '../helpers/install-ownership';
import { buildManagedHooks } from '../../src/cli/installer/managed-entries';
import { beginInstallHostTransaction, commitInstallHostTransaction, readInstallState, versions, rollbackInstallHostTransaction } from '../../src/cli/installer/install-profile';
import { runUserUninstall } from '../../src/cli/installer/uninstall';
import {
  assertCandidateReconciliationReceipt,
  assertInstalledAdapterProjection,
  CLOUD_MAINTENANCE_HANDOFF_ENV,
  candidatePackageIdentity,
  encodeCandidateRequest,
  installedAdapterProjectionDigest,
  managedProjectionDigest,
  parseCandidateReceipt,
  publishCandidateReconciliationCapability,
  routeRegistryDigest,
  type CandidatePackageIdentity,
  type CandidateReconciliationRequest,
  type CandidateReconciliationReceipt,
} from '../../src/cli/commands/candidate-reconciliation';
import { sha256Hex, sha256Prefixed } from '../../src/core/evidence/sha256';
import { EMPTY_LEDGER, HostConfigError } from '../../src/core/host-config/types';
import { globalRuntimeScope, runtimeTransactionRoot } from '../../src/effects/locking/runtime-transaction-lock';
import { antigravityMcpConfigPath, openHostConfigGate, planPathRevertEntry } from '../../src/effects/host-config/gate';
import { withHostConfigFileTransaction } from '../../src/effects/host-config/transaction-files';
import { jsonFragment } from '../../src/core/host-config/json-fragment';
import { tomlFragment } from '../../src/core/host-config/toml-fragment';
import { RETIRED_PLUGIN_SKILLS_STEP, runGlobalRuntimeSetup } from '../../src/cli/commands/global-runtime';
import { antigravitySkillRoot, hostSkillRoot, providerSkillLock, stagedSkillRoot } from '../../src/effects/host-skill-roots';
import { pathRecordKey, readPathRecords } from '../../src/effects/host-config/path-records';
import { hostConfigPaths, readLedger, vaultPath, writeLedger } from '../../src/effects/host-config/store';
import { observeEntryIdentity } from '../../src/effects/host-config/whole-path';
import { acquireExclusiveDirectoryLock } from '../../src/effects/locking/exclusive-directory-lock';

const ROOT = join(import.meta.dir, '..', '..');
const CLI = join(ROOT, 'src', 'cli', 'index.ts');

// The update runs the Herdr skill step, which spawns `hc` from PATH, and `bindBunRuntimeEnv` prepends `dirname(bun)` to PATH.
// Keep the fake `hc` and a standalone `bun` shim in separate temp directories, and strip host `hc` dirs (including `~/.local/bin`) from PATH.
const fakeHcBin = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-candidate-runtime-hc-')));
const fakeBunBin = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-candidate-runtime-bun-')));
const pathBeforeFakeHc = process.env.PATH;
const previousBunInstall = process.env.BUN_INSTALL;
const previousBunExecutable = process.env.REPO_HARNESS_BUN_EXECUTABLE;
const previousHome = process.env.HOME;

function pathWithoutHostHc(rawPath: string | undefined, hostHome: string | undefined): string {
  const hostLocalBin = hostHome ? resolve(join(hostHome, '.local', 'bin')) : null;
  const hcName = process.platform === 'win32' ? 'hc.exe' : 'hc';
  return (rawPath ?? '')
    .split(delimiter)
    .filter((entry) => {
      if (!entry) return false;
      const resolved = resolve(entry);
      if (hostLocalBin !== null && resolved === hostLocalBin) return false;
      if (resolved !== '/usr/bin' && resolved !== '/bin' && existsSync(join(resolved, hcName))) return false;
      return true;
    })
    .join(delimiter);
}

beforeAll(() => {
  process.env.HOME = fakeHcBin;
  writeFakeHc(fakeHcBin);
  const bunShim = join(fakeBunBin, process.platform === 'win32' ? 'bun.exe' : 'bun');
  if (process.platform === 'win32') copyFileSync(process.execPath, bunShim);
  else symlinkSync(process.execPath, bunShim);
  const isolatedHostPath = pathWithoutHostHc(pathBeforeFakeHc, previousHome);
  process.env.PATH = [fakeHcBin, fakeBunBin, isolatedHostPath].filter(Boolean).join(delimiter);
  process.env.REPO_HARNESS_BUN_EXECUTABLE = bunShim;
  process.env.BUN_INSTALL = join(fakeHcBin, '.bun');
  seedGlobalPackageFixture();
});
afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  process.env.PATH = pathBeforeFakeHc;
  if (previousBunInstall === undefined) delete process.env.BUN_INSTALL;
  else process.env.BUN_INSTALL = previousBunInstall;
  if (previousBunExecutable === undefined) delete process.env.REPO_HARNESS_BUN_EXECUTABLE;
  else process.env.REPO_HARNESS_BUN_EXECUTABLE = previousBunExecutable;
  rmSync(fakeHcBin, { recursive: true, force: true });
  rmSync(fakeBunBin, { recursive: true, force: true });
});

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function copyRuntimeFixture(
  destination: string,
  version: string,
  stopTimeout: 30 | 150,
  legacyParent = false,
): string {
  copyPackageRuntimeFixture(ROOT, destination);
  const manifestPath = join(destination, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { version?: string };
  manifest.version = version;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const managedEntriesPath = join(destination, 'src', 'cli', 'installer', 'managed-entries.ts');
  const managedEntries = readFileSync(managedEntriesPath, 'utf-8');
  const authority = "timeout: 30";
  if (!managedEntries.includes(authority)) throw new Error('fixture requires the managed Stop timeout authority');
  if (stopTimeout === 150) {
    writeFileSync(managedEntriesPath, managedEntries.replace(
      authority,
      "timeout: route.event === 'Stop' ? 150 : 30",
    ));
  }
  if (legacyParent) {
    const globalRuntimePath = join(destination, 'src', 'cli', 'commands', 'global-runtime.ts');
    const globalRuntime = readFileSync(globalRuntimePath, 'utf-8');
    const frozenLegacy = globalRuntime.replace(
      "if (updateMode && install.status === 'ok' && opts.installSpec && opts.candidateHandoff) {",
      'if (false) {',
    );
    if (frozenLegacy === globalRuntime) throw new Error('fixture requires the candidate handoff branch');
    writeFileSync(globalRuntimePath, frozenLegacy);
  }
  symlinkSync(join(ROOT, 'node_modules'), join(destination, 'node_modules'), 'dir');
  return destination;
}

function writeCandidateSwitchingBun(
  temporaryRoot: string,
  path: string,
  logPath: string,
  globalPackagePath: string,
  candidateRoot: string,
  replacedPredecessorAsset?: string,
  runFleet = false,
): void {
  const canonicalCandidateRoot = realpathSync(candidateRoot);
  const candidateVersion = JSON.parse(readFileSync(join(candidateRoot, 'package.json'), 'utf-8')).version;
  // Bun replaces package files in place; the predecessor then sees assets it cannot parse.
  const replaceAsset = replacedPredecessorAsset ? `printf '{}' > "${replacedPredecessorAsset}"; ` : '';
  writeShellExecutableFixture(temporaryRoot, path, [
    '#!/bin/bash',
    `printf '%s\\n' "$*" >> "${logPath}"`,
    'if [[ "${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi',
    `if [[ "\${1:-}" == "pm" && "\${2:-}" == "view" ]]; then printf '%s\\n' '${JSON.stringify(candidateVersion)}'; exit 0; fi`,
    `if [[ "\${1:-}" == add && "\${2:-}" == -g && "\${3:-}" == archctx@* ]]; then mkdir -p "$BUN_INSTALL/bin" "$BUN_INSTALL/install/global/node_modules"; ln -sfn "${candidateRoot}/node_modules/archctx" "$BUN_INSTALL/install/global/node_modules/archctx"; ln -s "$BUN_INSTALL/install/global/node_modules/archctx/bin/archctx.mjs" "$BUN_INSTALL/bin/archctx"; exit 0; fi`,
    `if [[ "$1" == "add" && "$2" == "-g" ]]; then ${replaceAsset}rm -rf "${globalPackagePath}"; ln -s "${candidateRoot}" "${globalPackagePath}"; exit 0; fi`,
    `if [[ "$1" == "${canonicalCandidateRoot}/src/cli/index.ts" || "$1" == "${globalPackagePath}/src/cli/index.ts" ]]; then exec "${process.execPath}" "$@"; fi`,
    ...(runFleet ? [`if [[ "$1" == - ]]; then exec "${process.execPath}" "$@"; fi`] : []),
    'exit 0',
    '',
  ].join('\n'));
}

// Restore the renderer check from v0.21.2 in one CLI copy. The provider is real.
function requireLegacyRenderer(packageRoot: string): void {
  const path = join(packageRoot, 'src', 'core', 'architecture', 'projection.ts');
  const source = readFileSync(path, 'utf-8');
  const anchor = "  const pkg = record(input.package, 'archctx capabilities.package');";
  if (!source.includes(anchor)) throw new Error('fixture requires assertArchctxVersion');
  writeFileSync(path, source.replace(anchor, `${anchor}
  const renderers = record(input.renderers, 'archctx capabilities.renderers');
  if (renderers.architectureDocs !== 'archcontext.docs-renderer/v4') throw new Error('archctx architecture docs renderer mismatch');`));
}

function writeCoreOnlyInstallState(home: string, profile: 'local' | 'cloud' = 'local'): void {
  mkdirSync(join(home, '.repo-harness'), { recursive: true });
  writeFileSync(installStateFixturePath({ HOME: home }), `${JSON.stringify({
    protocol: 5,
    profile,
    selection: [],
    ...versions([]),
    transaction_id: 'fixture-install',
    applied_at: '2026-09-04T00:00:00.000Z',
    previous: null,
  }, null, 2)}\n`);
}

let floorCandidateIdentity: CandidatePackageIdentity | undefined;
/** One candidate copy for the tests that only read it. */
const floorCandidate = () => floorCandidateIdentity ??= fixtureCandidate();
const candidateRoots: string[] = [];
afterAll(() => { for (const root of candidateRoots) rmSync(root, { recursive: true, force: true }); });

// Agent trace writes change the live checkout. Each test owns immutable candidate code.
function fixtureCandidate(ownerRoot?: string): CandidatePackageIdentity {
  const root = ownerRoot ?? mkdtempSync(join(tmpdir(), 'repo-harness-candidate-identity-'));
  if (!ownerRoot) candidateRoots.push(root);
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version;
  return candidatePackageIdentity(copyRuntimeFixture(join(root, 'candidate'), version, 30));
}

function candidateReceipt(identity: CandidatePackageIdentity, adapterDigest: string): CandidateReconciliationReceipt {
  return {
    protocol: 3,
    transaction_id: 'transaction-fixture',
    candidate_package_root: identity.root,
    candidate_version: identity.version,
    candidate_package_digest: identity.package_digest,
    route_registry_digest: routeRegistryDigest(),
    selected_target: 'codex',
    adapter_projection_digests: { codex: adapterDigest },
    ownership_manifest_digest: 'sha256:ledger-fixture',
    reconciliation_scope: 'complete',
    verified_at: '2026-09-04T00:00:00.000Z',
  };
}

function invokeCandidateChild(
  request: CandidateReconciliationRequest,
  env: NodeJS.ProcessEnv,
): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [
    join(request.candidate.root, 'src', 'cli', 'index.ts'),
    '__reconcile-installed-runtime',
    '--request',
    encodeCandidateRequest(request),
  ], {
    cwd: request.cwd,
    encoding: 'utf-8',
    env: {
      ...env,
      REPO_HARNESS_RUNTIME_RECONCILIATION_PARENT: '1',
      REPO_HARNESS_RUNTIME_RECONCILIATION_TOKEN: request.parent_token,
    },
  });
}

const GLOBAL_RUNTIME_LOCK = '.repo-harness/transactions/global-runtime.lock';

interface ParentLock {
  readonly lockPath: string;
  readonly ownerToken: string;
  release(): void;
}

// A 0.24.1 parent publishes { pid, created_at, token } with no start_time (#973).
function holdLegacyParentLock(home: string, pid: number): ParentLock {
  const lockPath = join(realpathSync(home), GLOBAL_RUNTIME_LOCK);
  const ownerToken = `${pid}-${Date.now()}-${randomUUID()}`;
  mkdirSync(lockPath, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(lockPath, `${ownerToken}.json`),
    `${JSON.stringify({ pid, created_at: Date.now(), token: ownerToken })}\n`,
    { mode: 0o600 },
  );
  return { lockPath, ownerToken, release: () => rmSync(lockPath, { recursive: true, force: true }) };
}

function runCandidateChild(
  request: CandidateReconciliationRequest,
  env: NodeJS.ProcessEnv,
  holdParentLock: (home: string) => ParentLock = home => acquireExclusiveDirectoryLock(home, GLOBAL_RUNTIME_LOCK),
): ReturnType<typeof spawnSync> {
  const home = realpathSync(env.HOME!);
  seedGlobalPackageFixture(env, { sourceRoot: request.candidate.root });
  const lock = holdParentLock(home);
  try {
    publishCandidateReconciliationCapability({
      transactionId: request.transaction_id,
      transactionBackupRoot: request.transaction_backup_root,
      parentToken: request.parent_token,
      parentPid: process.pid,
      lockPath: lock.lockPath,
      lockOwnerToken: lock.ownerToken,
    });
    return invokeCandidateChild(request, env);
  } finally {
    lock.release();
  }
}

describe('candidate-bound global runtime reconciliation', () => {
  test.each(['BUN_INSTALL', 'HOME'] as const)('accepts adapter projections from an explicit %s environment', (source) => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-env-'));
    const env = { ...process.env, HOME: join(root, 'home'), BUN_INSTALL: source === 'BUN_INSTALL' ? join(root, 'bun') : undefined };
    try {
      seedGlobalPackageFixture(env, { mutable: true });
      if (source === 'HOME') delete env.BUN_INSTALL;
      const identity = fixtureCandidate(root);
      const digests = {} as Record<'claude' | 'codex', string>;
      for (const host of ['claude', 'codex'] as const) {
        const hooks = buildManagedHooks(host, env);
        const directory = join(env.HOME, `.${host}`);
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, host === 'codex' ? 'hooks.json' : 'settings.json'), JSON.stringify({ hooks }));
        digests[host] = managedProjectionDigest(hooks);
      }
      expect(assertInstalledAdapterProjection('both', env)).toEqual(digests);
      expect(() => assertCandidateReconciliationReceipt({
        ...candidateReceipt(identity, digests.codex),
        selected_target: 'both',
        adapter_projection_digests: digests,
      }, {
        transaction_id: 'transaction-fixture',
        candidate: identity,
        target: 'both',
        require_complete: true,
      }, env)).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('rejects a predecessor Stop timeout projection even when the route count is unchanged', () => {
    const identity = fixtureCandidate();
    const candidate = buildManagedHooks('codex');
    const predecessor = structuredClone(candidate);
    const stop = predecessor.Stop?.find((entry) => entry.hooks[0]?.command.includes(' Stop --route default'));
    if (!stop) throw new Error('fixture requires Stop.default');
    stop.hooks[0]!.timeout = 150;

    expect(candidate.Stop?.[0]?.hooks[0]?.timeout).toBe(30);
    expect(managedProjectionDigest(predecessor)).not.toBe(managedProjectionDigest(candidate));
    expect(() => assertCandidateReconciliationReceipt(candidateReceipt(identity, managedProjectionDigest(predecessor)), {
      transaction_id: 'transaction-fixture',
      candidate: identity,
      target: 'codex',
      require_complete: true,
    })).toThrow('adapter projection mismatch for codex');
  });

  test('accepts the candidate projection and binds its package identity to the transaction receipt', () => {
    const identity = fixtureCandidate();
    const candidate = buildManagedHooks('codex');
    expect(() => assertCandidateReconciliationReceipt(candidateReceipt(identity, managedProjectionDigest(candidate)), {
      transaction_id: 'transaction-fixture',
      candidate: identity,
      target: 'codex',
      require_complete: true,
    })).not.toThrow();
  });

  test('candidate authority replaces a predecessor Stop timeout and preserves an unmanaged hook', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-runtime-'));
    const home = join(root, 'home');
    const cwd = join(root, 'repo');
    const candidate = fixtureCandidate(root);
    const token = 'a'.repeat(64);
    const env = {
      ...process.env,
      HOME: home,
      BUN_INSTALL: join(home, '.bun'),
      REPO_HARNESS_RUNTIME_RECONCILIATION_PARENT: '1',
      REPO_HARNESS_RUNTIME_RECONCILIATION_TOKEN: token,
    };
    try {
      mkdirSync(cwd, { recursive: true });
      // The candidate reads the recorded selection; a partial reconciliation commits no new install transaction.
      writeCoreOnlyInstallState(home);
      const transaction = beginInstallHostTransaction([], env);
      expect(existsSync(transaction.backup_root)).toBe(true);
      const predecessor = structuredClone(buildManagedHooks('codex'));
      const stop = predecessor.Stop?.find((entry) => entry.hooks[0]?.command.includes(' Stop --route default'));
      if (!stop) throw new Error('fixture requires Stop.default');
      stop.hooks[0]!.timeout = 150;
      const hookPath = join(home, '.codex', 'hooks.json');
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(hookPath, JSON.stringify({
        hooks: predecessor,
        custom: { untouched: true },
      }, null, 2));

      const request: CandidateReconciliationRequest = {
        protocol: 3,
        transaction_id: sha256Prefixed(transaction.backup_root),
        transaction_backup_root: transaction.backup_root,
        parent_token: token,
        candidate,
        cwd,
        target: 'codex',
        sync_skill: false,
        host_adapters: true,
        external_skills: false,
        codegraph: false,
      };
      const result = runCandidateChild(request, env);
      expect(result.status).toBe(0);
      const receipt = JSON.parse((result.stdout ?? '').toString()) as CandidateReconciliationReceipt;

      const installed = JSON.parse(readFileSync(hookPath, 'utf-8')) as { hooks: Record<string, Array<{ hooks: Array<{ timeout: number; command: string }> }>>; custom: unknown };
      const installedStop = installed.hooks.Stop?.[0]?.hooks[0]?.timeout;
      expect(installedStop).toBe(30);
      expect(installed.custom).toEqual({ untouched: true });
      expect(receipt.reconciliation_scope).toBe('partial');
      expect<string | null | undefined>(receipt.adapter_projection_digests.codex).toBe(installedAdapterProjectionDigest(hookPath));
      expect(installed.hooks.Stop[0].hooks[0].command).toContain(`'${join(candidate.root, 'dist/hook-entry.js')}' Stop --route default`);
      expect(readInstallState(env)).toMatchObject({ transaction_id: 'fixture-install', selection: [], plugins: [] });
      rollbackInstallHostTransaction(transaction);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('candidate mutation rejects a forged transaction directory and consumes its parent capability once', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-capability-'));
    const home = join(root, 'home');
    const cwd = join(root, 'repo');
    const candidate = fixtureCandidate(root);
    const token = 'c'.repeat(64);
    const env = { ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun') };
    try {
      mkdirSync(cwd, { recursive: true });
      writeCoreOnlyInstallState(home);
      const transaction = beginInstallHostTransaction([], env);
      const predecessor = structuredClone(buildManagedHooks('codex'));
      const stop = predecessor.Stop?.find((entry) => entry.hooks[0]?.command.includes(' Stop --route default'));
      if (!stop) throw new Error('fixture requires Stop.default');
      stop.hooks[0]!.timeout = 150;
      const hookPath = join(home, '.codex', 'hooks.json');
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(hookPath, JSON.stringify({ hooks: predecessor }, null, 2));
      const requestBase = {
        protocol: 3 as const,
        parent_token: token,
        candidate,
        cwd,
        target: 'codex' as const,
        sync_skill: false,
        host_adapters: true,
        external_skills: false,
        codegraph: false,
      };
      const forgedBackup = join(home, '.repo-harness', 'transactions', 'install-forged');
      mkdirSync(forgedBackup);
      const forged: CandidateReconciliationRequest = {
        ...requestBase,
        transaction_id: sha256Prefixed(forgedBackup),
        transaction_backup_root: forgedBackup,
      };
      expect(invokeCandidateChild(forged, env).status).toBe(1);
      expect(JSON.parse(readFileSync(hookPath, 'utf-8')).hooks.Stop[0].hooks[0].timeout).toBe(150);

      const invalidLockRequest: CandidateReconciliationRequest = {
        ...requestBase,
        transaction_id: sha256Prefixed(transaction.backup_root),
        transaction_backup_root: transaction.backup_root,
      };
      const lock = acquireExclusiveDirectoryLock(realpathSync(home), '.repo-harness/transactions/global-runtime.lock');
      try {
        publishCandidateReconciliationCapability({
          transactionId: invalidLockRequest.transaction_id,
          transactionBackupRoot: invalidLockRequest.transaction_backup_root,
          parentToken: token,
          parentPid: process.pid,
          lockPath: lock.lockPath,
          lockOwnerToken: lock.ownerToken.replace(/^[1-9]\d*/, String(process.pid + 1)),
        });
        expect(invokeCandidateChild(invalidLockRequest, env).status).toBe(1);
      } finally {
        lock.release();
      }
      expect(JSON.parse(readFileSync(hookPath, 'utf-8')).hooks.Stop[0].hooks[0].timeout).toBe(150);
      rollbackInstallHostTransaction(transaction);

      const activeTransaction = beginInstallHostTransaction([], env);
      const request: CandidateReconciliationRequest = {
        ...requestBase,
        transaction_id: sha256Prefixed(activeTransaction.backup_root),
        transaction_backup_root: activeTransaction.backup_root,
      };
      expect(runCandidateChild(request, env).status).toBe(0);
      expect(JSON.parse(readFileSync(hookPath, 'utf-8')).hooks.Stop[0].hooks[0].timeout).toBe(30);
      expect(invokeCandidateChild(request, env).status).toBe(1);
      rollbackInstallHostTransaction(activeTransaction);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the candidate refuses a selection that its own requests do not carry before any write, and applies a carried one', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-override-'));
    const home = join(root, 'home');
    const cwd = join(root, 'repo');
    const candidate = fixtureCandidate(root);
    const env = { ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun') };
    try {
      mkdirSync(cwd, { recursive: true });
      writeCoreOnlyInstallState(home);
      const settings = join(home, '.claude', 'settings.json');
      const original = '{"statusLine":{"type":"command","command":"user-line"}}\n';
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(settings, original);
      const run = (selector: string) => {
        const transaction = beginInstallHostTransaction([], env);
        const result = runCandidateChild({
          protocol: 3, parent_token: 'd'.repeat(64), candidate, cwd, target: 'claude', sync_skill: false, host_adapters: true,
          external_skills: false, codegraph: false,
          transaction_id: sha256Prefixed(transaction.backup_root), transaction_backup_root: transaction.backup_root,
          overrides: [{ path: realpathSync(settings), selector }],
        }, env);
        rollbackInstallHostTransaction(transaction);
        return result;
      };
      const refused = run('nope');
      expect(refused.status).toBe(1);
      expect(String(refused.stderr)).toContain('--override');
      expect(readFileSync(settings, 'utf-8')).toBe(original);
      expect(existsSync(join(home, '.repo-harness', 'config', 'ledger.json'))).toBe(false);
      const carried = run('statusLine');
      expect(carried.status, String(carried.stderr)).toBe(0);
      expect(parseCandidateReceipt(String(carried.stdout)).overrides).toEqual([{ path: realpathSync(settings), selector: 'statusLine' }]);
      expect(JSON.parse(readFileSync(settings, 'utf-8')).statusLine.command).toEndWith(' statusline');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('#973: a 0.24.1 parent lock record without start_time authorizes the candidate; a pid or token mismatch does not', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-legacy-lock-'));
    const home = join(root, 'home');
    const cwd = join(root, 'repo');
    const candidate = fixtureCandidate(root);
    const token = 'd'.repeat(64);
    const env = { ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun') };
    try {
      mkdirSync(cwd, { recursive: true });
      writeCoreOnlyInstallState(home);
      const predecessor = structuredClone(buildManagedHooks('codex'));
      const stop = predecessor.Stop?.find((entry) => entry.hooks[0]?.command.includes(' Stop --route default'));
      if (!stop) throw new Error('fixture requires Stop.default');
      stop.hooks[0]!.timeout = 150;
      const hookPath = join(home, '.codex', 'hooks.json');
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(hookPath, JSON.stringify({ hooks: predecessor }, null, 2));
      const requestFor = (backupRoot: string): CandidateReconciliationRequest => ({
        protocol: 3,
        parent_token: token,
        transaction_id: sha256Prefixed(backupRoot),
        transaction_backup_root: backupRoot,
        candidate,
        cwd,
        target: 'codex',
        sync_skill: false,
        host_adapters: true,
        external_skills: false,
        codegraph: false,
      });
      const publish = (request: CandidateReconciliationRequest, lock: ParentLock, lockOwnerToken: string): void => {
        publishCandidateReconciliationCapability({
          transactionId: request.transaction_id,
          transactionBackupRoot: request.transaction_backup_root,
          parentToken: token,
          parentPid: process.pid,
          lockPath: lock.lockPath,
          lockOwnerToken,
        });
      };

      const refusals = [
        { lockPid: process.pid + 1, capabilityToken: (lock: ParentLock) => lock.ownerToken },
        { lockPid: process.pid, capabilityToken: () => `${process.pid}-${Date.now()}-${randomUUID()}` },
      ];
      for (const refusal of refusals) {
        const transaction = beginInstallHostTransaction([], env);
        const request = requestFor(transaction.backup_root);
        const lock = holdLegacyParentLock(home, refusal.lockPid);
        try {
          publish(request, lock, refusal.capabilityToken(lock));
          const result = invokeCandidateChild(request, env);
          expect(result.status).toBe(1);
          expect(String(result.stderr)).toContain('parent does not own the active global runtime lock');
        } finally {
          lock.release();
        }
        rollbackInstallHostTransaction(transaction);
      }
      expect(JSON.parse(readFileSync(hookPath, 'utf-8')).hooks.Stop[0].hooks[0].timeout).toBe(150);

      const transaction = beginInstallHostTransaction([], env);
      const request = requestFor(transaction.backup_root);
      const result = runCandidateChild(request, env, canonicalHome => holdLegacyParentLock(canonicalHome, process.pid));
      expect(String(result.stderr)).not.toContain('parent does not own the active global runtime lock');
      expect(result.status).toBe(0);
      expect(JSON.parse(readFileSync(hookPath, 'utf-8')).hooks.Stop[0].hooks[0].timeout).toBe(30);
      rollbackInstallHostTransaction(transaction);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(['local', 'cloud'] as const)('candidate reconciliation refreshes a complete %s ownership ledger', (profile) => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-ledger-'));
    const home = join(root, 'home');
    const cwd = join(root, 'repo');
    const candidate = fixtureCandidate(root);
    const token = 'b'.repeat(64);
    const env = {
      ...process.env,
      HOME: home,
      BUN_INSTALL: join(home, '.bun'),
      REPO_HARNESS_RUNTIME_RECONCILIATION_PARENT: '1',
      REPO_HARNESS_RUNTIME_RECONCILIATION_TOKEN: token,
    };
    try {
      mkdirSync(cwd, { recursive: true });
      mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
      writeExecutable(join(home, '.bun', 'bin', 'rh'), '#!/bin/sh\nexit 0\n');
      writeCoreOnlyInstallState(home, profile);
      const transaction = beginInstallHostTransaction([], env);
      const request: CandidateReconciliationRequest = {
        protocol: 3,
        transaction_id: sha256Prefixed(transaction.backup_root),
        transaction_backup_root: transaction.backup_root,
        parent_token: token,
        candidate,
        cwd,
        target: profile === 'cloud' ? 'claude' : 'codex',
        sync_skill: true,
        host_adapters: profile === 'local',
        external_skills: false,
        codegraph: false,
      };
      const result = runCandidateChild(request, {
        ...env,
        [CLOUD_MAINTENANCE_HANDOFF_ENV]: profile === 'cloud' ? request.transaction_id : undefined,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const receipt = JSON.parse((result.stdout ?? '').toString()) as CandidateReconciliationReceipt;

      const installed = readInstallState(env);
      expect(receipt.reconciliation_scope).toBe('complete');
      // The receipt binds the ledger's path records, in key order.
      const records = Object.entries(readPathRecords(env)).sort(([left], [right]) => (left < right ? -1 : 1));
      expect(receipt.ownership_manifest_digest).toBe(`sha256:${createHash('sha256').update(JSON.stringify(records)).digest('hex')}`);
      expect(installed?.plugins).toEqual([]);
      // The hook file is in the host-config ledger, not in the manifest.
      if (profile === 'local') {
        expect(openHostConfigGate({ env }).recorded(join(home, '.codex', 'hooks.json')).length).toBeGreaterThan(0);
      } else {
        expect(receipt.adapter_projection_digests).toEqual({});
        expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
      }
      rollbackInstallHostTransaction(transaction);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('a complete update from a state with both retired plugins removes their unchanged skills on every host, also under a linked root after a reboot, keeps edited copies, and settles', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-candidate-retired-plugins-')));
    const home = join(root, 'home');
    const cwd = join(root, 'repo');
    const candidate = fixtureCandidate(root);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun'), PATH: `${fakeHcBin}:${process.env.PATH ?? ''}` };
    try {
      mkdirSync(cwd, { recursive: true });
      mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
      writeExecutable(join(home, '.bun', 'bin', 'rh'), '#!/bin/sh\nexit 0\n');
      writeCoreOnlyInstallState(home);
      const statePath = installStateFixturePath(env);
      const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
      writeFileSync(statePath, JSON.stringify({
        ...JSON.parse(readFileSync(statePath, 'utf8')), selection: ['colab', 'strategy-memory'],
        plugins: [{ id: 'colab', version }, { id: 'strategy-memory', version }],
      }));
      const source = join(root, 'skill-source');
      mkdirSync(source);
      writeFileSync(join(source, 'SKILL.md'), '# skill\n');
      const dotfiles = join(home, 'dotfiles');
      mkdirSync(dotfiles);
      mkdirSync(join(home, '.codex'), { recursive: true });
      symlinkSync(dotfiles, join(home, '.codex', 'skills'), 'dir');
      const at = (host: 'claude' | 'codex' | 'pi', name: string) => join(hostSkillRoot(home, host, env), name);
      const staged = join(stagedSkillRoot(home), 'obsidian-markdown');
      const unchanged = [
        [at('claude', 'obsidian-memory'), 'strategy-memory', 'link'], [at('codex', 'colab-gpu-runner'), 'colab', 'link'],
        [at('pi', 'obsidian-memory'), 'pi', 'link'], [join(antigravitySkillRoot(home), 'obsidian-memory'), 'strategy-memory', 'link'],
        [staged, 'strategy-memory', 'copy'],
      ] as const;
      const edited = at('claude', 'obsidian-cli');
      const ship = at('codex', 'repo-harness-ship');
      const gate = openHostConfigGate({ env });
      for (const [path, , kind] of [...unchanged, [edited, 'strategy-memory', 'copy'], [ship, 'core', 'copy']] as const) {
        gate.writePaths([{ path, owner: 'core', entry: kind === 'link' ? { type: 'symlink', target: source } : { type: 'directory', source } }]);
      }
      const markers = join(root, 'tx-markers');
      mkdirSync(markers);
      withHostConfigFileTransaction(markers, () => {
        for (const host of ['codex', 'claude', 'antigravity'] as const) gate.recordCodegraphRetired(host, '0.40.2', { at: '2026-12-07T10:20:00.000Z' });
      });
      const owners = new Map([...unchanged, [edited, 'strategy-memory'] as const].map(([path, owner]) => [pathRecordKey(env, path), owner]));
      const seeded = readLedger(hostConfigPaths(env));
      writeLedger(hostConfigPaths(env), { ...seeded, paths: Object.fromEntries(Object.entries(seeded.paths).map(([key, record]) => [key, {
        ...record, owner: owners.get(key) ?? record.owner,
        // macOS can give the volume a new device number at a reboot.
        ...(process.platform === 'darwin' && record.identity ? { identity: record.identity.replace(/^\d+/, (device) => String(BigInt(device) + 1n)) } : {}),
      }])) });
      for (const path of [edited, ship]) writeFileSync(join(path, 'SKILL.md'), '# my edit\n');

      const update = () => {
        const tx = beginInstallHostTransaction([hostConfigPaths(env).ledger, statePath], env);
        const run = runCandidateChild({
          protocol: 3, transaction_id: sha256Prefixed(tx.backup_root), transaction_backup_root: tx.backup_root, parent_token: 'b'.repeat(64),
          candidate, cwd, target: 'both', sync_skill: true, host_adapters: true, external_skills: false,
        }, env);
        if (run.status === 0) commitInstallHostTransaction(tx); else rollbackInstallHostTransaction(tx);
        expect(run.status, String(run.stderr)).toBe(0);
        return String(run.stderr);
      };
      expect(update()).toContain(`${pathRecordKey(env, edited)}: kept`);
      const paths = readLedger(hostConfigPaths(env)).paths;
      for (const [path] of unchanged) {
        expect(lstatSync(path, { throwIfNoEntry: false }), path).toBeUndefined();
        expect(paths[pathRecordKey(env, path)], path).toBeUndefined();
      }
      for (const path of [edited, ship]) expect(readFileSync(join(path, 'SKILL.md'), 'utf8')).toBe('# my edit\n');
      expect(paths[pathRecordKey(env, edited)]?.owner).toBe('strategy-memory');
      expect(readInstallState(env)?.plugins).toEqual([]);

      update();
      expect(readLedger(hostConfigPaths(env)).paths).toEqual(paths);
      expect(readFileSync(join(edited, 'SKILL.md'), 'utf8')).toBe('# my edit\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('B parent builder=30 hands one update to distinct C candidate builder=150', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-version-bound-'));
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    const bin = join(root, 'bin');
    const parentRoot = join(root, 'parent-b');
    const candidateRoot = join(root, 'candidate-c');
    const bunLog = join(root, 'bun.log');
    try {
      mkdirSync(repo, { recursive: true });
      mkdirSync(bin, { recursive: true });
      copyRuntimeFixture(parentRoot, '1.17.0', 30);
      copyRuntimeFixture(candidateRoot, '1.18.0', 150);
      const globalPackagePath = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness');
      mkdirSync(join(home, '.bun', 'install', 'global', 'node_modules'), { recursive: true });
      symlinkSync(parentRoot, globalPackagePath, 'dir');
      writeCoreOnlyInstallState(home);
      const predecessor = structuredClone(buildManagedHooks('codex'));
      const stop = predecessor.Stop?.find((entry) => entry.hooks[0]?.command.includes(' Stop --route default'));
      if (!stop) throw new Error('fixture requires Stop.default');
      stop.hooks[0]!.timeout = 30;
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(join(home, '.codex', 'hooks.json'), `${JSON.stringify({
        hooks: predecessor,
        custom: { preserved: true },
      }, null, 2)}\n`);
      writeCandidateSwitchingBun(root, join(bin, 'bun'), bunLog, globalPackagePath, candidateRoot);

      const result = spawnSync(process.execPath, [
        join(parentRoot, 'src', 'cli', 'index.ts'),
        'update',
        '--target', 'codex',
        '--no-sync-skill',
        '--no-external-skills',
        '--json',
      ], {
        cwd: repo,
        encoding: 'utf-8',
        env: {
          ...process.env,
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun'),
        },
      });

      expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
      const runtime = JSON.parse(result.stdout) as { steps: Array<{ step: string; status: string; detail?: string }> };
      expect(runtime.steps.find((step) => step.step === 'reconcile installed candidate runtime')).toMatchObject({
        status: 'ok',
        detail: expect.stringContaining('candidate=1.18.0'),
      });
      const installed = JSON.parse(readFileSync(join(home, '.codex', 'hooks.json'), 'utf-8')) as {
        hooks: Record<string, Array<{ hooks: Array<{ timeout: number }> }>>;
        custom: unknown;
      };
      expect(installed.hooks.Stop?.[0]?.hooks[0]?.timeout).toBe(150);
      expect(installed.custom).toEqual({ preserved: true });
      expect(realpathSync(globalPackagePath)).toBe(realpathSync(candidateRoot));
      expect(readFileSync(bunLog, 'utf-8')).toContain(`${candidateRoot}/src/cli/index.ts __reconcile-installed-runtime --request`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  for (const scenario of ['parent-renderer', 'candidate-renderer', 'wrong-version'] as const) {
    test(`#699 ${scenario}: update binds verification to the installed candidate`, () => {
      const root = mkdtempSync(join(tmpdir(), 'repo-harness-update-699-'));
      const home = join(root, 'home');
      const repo = join(root, 'repo');
      const bin = join(root, 'bin');
      const parentRoot = join(root, 'parent');
      const candidateRoot = join(root, 'candidate');
      const bunLog = join(root, 'bun.log');
      try {
        mkdirSync(repo, { recursive: true });
        mkdirSync(bin, { recursive: true });
        copyRuntimeFixture(parentRoot, '1.21.2', 30);
        copyRuntimeFixture(candidateRoot, '1.22.1', 150);
        if (scenario === 'parent-renderer') requireLegacyRenderer(parentRoot);
        if (scenario === 'candidate-renderer') requireLegacyRenderer(candidateRoot);
        const globalRoot = join(home, '.bun', 'install', 'global');
        const globalPackage = join(globalRoot, 'node_modules', 'repo-harness');
        mkdirSync(join(globalRoot, 'node_modules'), { recursive: true });
        symlinkSync(parentRoot, globalPackage, 'dir');
        // The renderer check belongs to the architecture plugin.
        recordPluginSelection({ HOME: home });
        const globalManifest = join(globalRoot, 'package.json');
        const oldManifest = JSON.stringify({ dependencies: { 'repo-harness': '^1.21.2' } });
        writeFileSync(globalManifest, oldManifest);
        const cliBin = join(home, '.bun', 'bin', 'rh');
        mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
        const oldBin = '#!/bin/sh\necho 1.21.2\n';
        writeExecutable(cliBin, oldBin);
        const hookPath = join(home, '.codex', 'hooks.json');
        mkdirSync(join(home, '.codex'), { recursive: true });
        const oldHooks = JSON.stringify({ hooks: {}, custom: 'preserve' });
        writeFileSync(hookPath, oldHooks);
        const statePath = join(home, '.repo-harness', 'install-state.json');
        const oldState = readFileSync(statePath, 'utf-8');
        writeCandidateSwitchingBun(root, join(bin, 'bun'), bunLog, globalPackage, candidateRoot);
        // Model the package manager's manifest and bin writes as well as its package link.
        const bunSource = readFileSync(join(bin, 'bun.fixture-body'), 'utf-8');
        writeShellExecutableFixture(root, join(bin, 'bun'), bunSource.replace(
          'if [[ "$1" == "add" && "$2" == "-g" ]]; then ',
          `if [[ "$1" == "add" && "$2" == "-g" ]]; then printf '%s' '{"dependencies":{"repo-harness":"^1.22.1"}}' > "${globalManifest}"; printf '#!/bin/sh\\necho 1.22.1\\n' > "${cliBin}"; `,
        ));
        const env = {
          ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun'),
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun'),
        };
        const args = ['update', '--target', 'codex', '--no-sync-skill', '--no-external-skills', '--json'];
        const result = spawnSync(process.execPath, [join(parentRoot, 'src', 'cli', 'index.ts'), ...args,
          '--version', scenario === 'wrong-version' ? '1.22.2' : '1.22.1'], { cwd: repo, encoding: 'utf-8', env });
        const runtime = JSON.parse(result.stdout);
        const handoff = runtime.steps.find((step: { step: string }) => step.step === 'reconcile installed candidate runtime');
        const log = readFileSync(bunLog, 'utf-8');
        if (scenario === 'parent-renderer') {
          expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
          expect(handoff.status).toBe('ok');
          expect(handoff.detail).toContain('candidate=1.22.1');
          expect(runtime.steps.some((step: { step: string }) => step.step === 'verify managed runtime dependencies')).toBe(false);
          expect(realpathSync(globalPackage)).toBe(realpathSync(candidateRoot));
          expect(JSON.parse(readFileSync(globalManifest, 'utf-8')).dependencies['repo-harness']).toBe('^1.22.1');
          expect(readFileSync(cliBin, 'utf-8')).toContain('1.22.1');
          expect(JSON.parse(readFileSync(hookPath, 'utf-8')).hooks.Stop[0].hooks[0].timeout).toBe(150);
          // The same parent verifier must still reject v5 without a handoff.
          const noCli = spawnSync(process.execPath, [join(parentRoot, 'src', 'cli', 'index.ts'), ...args,
            '--version', '1.22.1', '--no-cli'], { cwd: repo, encoding: 'utf-8', env });
          expect(noCli.status).toBe(1);
          expect(noCli.stdout).toContain('archctx architecture docs renderer mismatch');
        } else {
          expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(1);
          expect(handoff).toMatchObject({ status: 'failed' });
          if (scenario === 'candidate-renderer') {
            expect(handoff.stderr).toContain('archctx architecture docs renderer mismatch');
          } else {
            expect(handoff.detail).toContain('expected 1.22.2, got 1.22.1');
          }
          expect(realpathSync(globalPackage)).toBe(realpathSync(parentRoot));
          expect(readFileSync(globalManifest, 'utf-8')).toBe(oldManifest);
          expect(readFileSync(cliBin, 'utf-8')).toBe(oldBin);
          expect(readFileSync(hookPath, 'utf-8')).toBe(oldHooks);
          expect(readFileSync(statePath, 'utf-8')).toBe(oldState);
        }
        expect(log.includes('__reconcile-installed-runtime')).toBe(scenario !== 'wrong-version');
        expect(log).toContain(`add -g repo-harness@${scenario === 'wrong-version' ? '1.22.2' : '1.22.1'} --no-cache`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);
  }

  test('the leftover summary comes from candidate C after B assets change in place', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-leftovers-'));
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    const bin = join(root, 'bin');
    const parentRoot = join(root, 'parent-b');
    const candidateRoot = join(root, 'candidate-c');
    const bunLog = join(root, 'bun.log');
    try {
      mkdirSync(repo, { recursive: true });
      mkdirSync(bin, { recursive: true });
      copyRuntimeFixture(parentRoot, '1.17.0', 150);
      copyRuntimeFixture(candidateRoot, '1.18.0', 150);
      const globalPackagePath = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness');
      mkdirSync(join(home, '.bun', 'install', 'global', 'node_modules'), { recursive: true });
      symlinkSync(parentRoot, globalPackagePath, 'dir');
      writeCoreOnlyInstallState(home);
      writeCandidateSwitchingBun(
        root,
        join(bin, 'bun'),
        bunLog,
        globalPackagePath,
        candidateRoot,
        join(parentRoot, 'assets', 'skill-commands', 'manifest.json'),
      );

      const result = spawnSync(process.execPath, [
        join(parentRoot, 'src', 'cli', 'index.ts'),
        'update',
        '--target', 'codex',
        '--no-sync-skill',
        '--no-external-skills',
        '--json',
      ], {
        cwd: repo,
        encoding: 'utf-8',
        env: {
          ...process.env,
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun'),
        },
      });

      expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
      const runtime = JSON.parse(result.stdout) as { lines: string[] };
      expect(runtime.lines.filter((line) => /^\d+ leftovers \(\d+ removable\)\. Run: rh upgrade$/.test(line))).toHaveLength(1);
      // The registered-repo line follows the leftover summary.
      expect(runtime.lines.at(-1)).toMatch(/^Registered repos: \d+ of \d+ have pending project upgrade work.* Preview: rh upgrade --registered(\. Apply: rh upgrade --registered --apply --expected-revision sha256:[0-9a-f]{64})?$/);
      expect(readFileSync(bunLog, 'utf-8')).toContain(`${candidateRoot}/src/cli/index.ts upgrade --summary-line`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('frozen legacy B can only bootstrap C; an explicit second C update reconciles its predecessor projection', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-legacy-migration-'));
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    const bin = join(root, 'bin');
    const legacyParentRoot = join(root, 'legacy-b');
    const candidateRoot = join(root, 'candidate-c');
    const bunLog = join(root, 'bun.log');
    try {
      mkdirSync(repo, { recursive: true });
      mkdirSync(bin, { recursive: true });
      copyRuntimeFixture(legacyParentRoot, '1.17.0', 30, true);
      copyRuntimeFixture(candidateRoot, '1.18.0', 150);
      const globalPackagePath = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness');
      mkdirSync(join(home, '.bun', 'install', 'global', 'node_modules'), { recursive: true });
      symlinkSync(legacyParentRoot, globalPackagePath, 'dir');
      writeCoreOnlyInstallState(home);
      writeCandidateSwitchingBun(root, join(bin, 'bun'), bunLog, globalPackagePath, candidateRoot);
      const sharedEnv = {
        ...process.env,
        HOME: home,
        BUN_INSTALL: join(home, '.bun'),
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun'),
      };
      const updateArgs = ['update', '--target', 'codex', '--no-sync-skill', '--no-external-skills', '--json'];

      const bootstrap = spawnSync(process.execPath, [join(legacyParentRoot, 'src', 'cli', 'index.ts'), ...updateArgs], {
        cwd: repo,
        encoding: 'utf-8',
        env: sharedEnv,
      });
      expect(bootstrap.status, `${bootstrap.stderr}\n${bootstrap.stdout}`).toBe(0);
      expect(realpathSync(globalPackagePath)).toBe(realpathSync(candidateRoot));
      const bootstrappedHooks = JSON.parse(readFileSync(join(home, '.codex', 'hooks.json'), 'utf-8')) as {
        hooks: Record<string, Array<{ hooks: Array<{ timeout: number }> }>>;
      };
      expect(bootstrappedHooks.hooks.Stop?.[0]?.hooks[0]?.timeout).toBe(30);

      const reconciled = spawnSync(process.execPath, [join(candidateRoot, 'src', 'cli', 'index.ts'), ...updateArgs], {
        cwd: repo,
        encoding: 'utf-8',
        env: sharedEnv,
      });
      expect(reconciled.status, `${reconciled.stderr}\n${reconciled.stdout}`).toBe(0);
      const reconciledHooks = JSON.parse(readFileSync(join(home, '.codex', 'hooks.json'), 'utf-8')) as {
        hooks: Record<string, Array<{ hooks: Array<{ timeout: number }> }>>;
      };
      expect(reconciledHooks.hooks.Stop?.[0]?.hooks[0]?.timeout).toBe(150);
      expect(JSON.parse(reconciled.stdout).steps.find((step: { step: string }) => step.step === 'reconcile installed candidate runtime')).toMatchObject({
        status: 'ok',
        detail: expect.stringMatching(/candidate=1\.18\.0[^]*install host adapters - [^]*enter \/hooks/),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  // This test copies two runtimes and runs two complete updates.
  // The full-suite run reached 32.5 seconds; one update is not the full budget.
  }, 60_000);

  // The candidate's hc step result reaches the parent for each branch: the
  // PATH hint of a fresh install (the review finding), the update and the no-change line.
  test.each([
    { label: 'missing hc, ~/.local/bin off PATH', hcBefore: null, requests: 1,
      lines: (dir: string) => [`[runtime] ok: ensure herdr-core (hc) - installed hc ${HC_MIN_VERSION} (sha256 verified) into ${dir}`, `add ${dir} to PATH to use hc; this run uses it for its later steps`] },
    { label: 'hc below the floor', hcBefore: '0.1.15', requests: 0,
      lines: (_dir: string, hc: string) => [`[runtime] ok: ensure herdr-core (hc) - hc client 0.1.15 was below the repo-harness floor ${HC_MIN_VERSION}; hc update --version ${HC_MIN_VERSION} updated it to ${HC_MIN_VERSION} at ${hc}`] },
    { label: 'hc at the floor, and the changes of a retired seat', hcBefore: HC_MIN_VERSION, requests: 0, retiredSeat: true,
      lines: (_dir: string, hc: string) => ['[runtime] ok: migrate seats configuration - Wrote the migrated seat configuration. seats.gatekeeper.model: gpt-6.2-sol is now gpt-6.3-astra.', `[runtime] ok: ensure herdr-core (hc) - hc ${HC_MIN_VERSION} at ${hc} is at or above ${HC_MIN_VERSION}; no change`] },
    // A cloud container blocks the release host; the recorded cloud profile never downloads hc.
    { label: 'cloud profile, missing hc', hcBefore: null, requests: 0, profile: 'cloud' as const,
      lines: () => ['[runtime] skipped: ensure herdr-core (hc) - remote-only: the cloud profile does not install Herdr'] },
  ])('the default update shows the hc step result of candidate C: $label', async ({ hcBefore, requests, lines, ...row }) => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-hc-'));
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    const bin = join(root, 'bin');
    const hcBin = join(root, 'hc-bin');
    const pkg = join(root, 'pkg');
    const release = join(root, 'release');
    const parentRoot = join(root, 'parent-b');
    const candidateRoot = join(root, 'candidate-c');
    const bunLog = join(root, 'bun.log');
    const server = startFakeHcRelease(root, release);
    // An hc that answers --version and --skill; `update --version X` sets its version to X.
    const fakeHc = (versionFile: string) => `#!/bin/sh\nif [ "\${1:-}" = --skill ]; then printf '%s\\n' '# hc manual (herdr-core)' '' '\`$HC_TERMINAL_ID\` is your address.'; `
      + `elif [ "\${1:-}" = update ]; then printf '%s' "$3" > "${versionFile}"; else printf 'hc %s\\n' "$(cat "${versionFile}")"; fi\n`;
    try {
      for (const dir of [repo, bin, hcBin, pkg, release]) mkdirSync(dir, { recursive: true });
      copyRuntimeFixture(parentRoot, '1.17.0', 30);
      copyRuntimeFixture(candidateRoot, '1.18.0', 30);
      writeFileSync(join(root, 'release-version'), HC_MIN_VERSION);
      writeExecutable(join(pkg, 'herdr-core'), fakeHc(join(root, 'release-version')));
      if (hcBefore !== null) {
        writeFileSync(join(root, 'hc-version'), hcBefore);
        writeExecutable(join(hcBin, 'hc'), fakeHc(join(root, 'hc-version')));
      }
      expect(spawnSync('tar', ['-czf', join(release, 'herdr-core.tar.gz'), '-C', pkg, 'herdr-core']).status).toBe(0);
      const sha256 = createHash('sha256').update(readFileSync(join(release, 'herdr-core.tar.gz'))).digest('hex');
      const url = `http://127.0.0.1:${await server.port}/herdr-core.tar.gz`;
      // Candidate C reads its own package pin; it points at the fake release.
      const assets = Object.fromEntries(['linux-aarch64', 'linux-x86_64', 'macos-aarch64', 'macos-x86_64', 'windows-x86_64'].map(name => [name, { url, sha256 }]));
      writeFileSync(join(candidateRoot, 'src', 'core', 'terminal', 'herdr-core-pin.json'), `${JSON.stringify({ min_version: HC_MIN_VERSION, release_assets: assets }, null, 2)}\n`);
      const globalPackagePath = join(home, '.bun', 'install', 'global', 'node_modules', 'repo-harness');
      mkdirSync(join(home, '.bun', 'install', 'global', 'node_modules'), { recursive: true });
      symlinkSync(parentRoot, globalPackagePath, 'dir');
      writeCoreOnlyInstallState(home, 'profile' in row ? row.profile : 'local');
      if ('retiredSeat' in row) {
        writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({ seats: { ...DEFAULT_SEATS_CONFIG, gatekeeper: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex', model: 'gpt-6.2-sol' } } }));
        // The older parent B still knows the model, so only candidate C moves the seat.
        const ids = join(parentRoot, 'src', 'core', 'board', 'seat-model-ids.ts');
        writeFileSync(ids, readFileSync(ids, 'utf8').replaceAll("'gpt-6.2-sol'", "'gpt-0-sol'"));
      }
      writeCandidateSwitchingBun(root, join(bin, 'bun'), bunLog, globalPackagePath, candidateRoot);

      const result = spawnSync(process.execPath, [
        join(parentRoot, 'src', 'cli', 'index.ts'),
        'update', '--target', 'codex', '--no-sync-skill', '--no-external-skills', '--json',
      ], {
        cwd: repo,
        encoding: 'utf-8',
        // An explicit PATH: the fake hc dir or no hc, and never ~/.local/bin.
        env: { ...process.env, HOME: home, BUN_INSTALL: join(home, '.bun'), PATH: `${bin}:${hcBin}:/usr/bin:/bin`, REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun') },
      });

      expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
      const runtime = JSON.parse(result.stdout) as { steps: Array<{ step: string; status: string; detail?: string }> };
      const reconcile = runtime.steps.find((step) => step.step === 'reconcile installed candidate runtime');
      expect(reconcile?.status).toBe('ok');
      for (const line of lines(join(home, '.local', 'bin'), join(hcBin, 'hc'))) expect(reconcile?.detail).toContain(line);
      expect(reconcile?.detail?.includes('migrate seats configuration')).toBe('retiredSeat' in row);
      expect(server.requests()).toHaveLength(requests);
      if ('profile' in row) expect(existsSync(join(home, '.codex', 'hooks.json'))).toBe(false);
    } finally {
      server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('a real 0.35.2 parent rolls back after the candidate refuses its host, and shows both upgrade commands (#4505)', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-candidate-protocol4-')));
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    const bin = join(root, 'bin');
    const parent = join(root, 'parent');
    const candidate = join(root, 'candidate');
    const bun = join(bin, 'bun');
    const bunInstall = join(root, 'bun-install');
    const globalPackage = join(bunInstall, 'install', 'global', 'node_modules', 'repo-harness');
    const env = { HOME: home, BUN_INSTALL: bunInstall, PATH: `${bin}:${fakeHcBin}:/usr/bin:/bin`, REPO_HARNESS_BUN_EXECUTABLE: bun };
    try {
      for (const dir of [home, repo, bin, parent, join(globalPackage, '..')]) mkdirSync(dir, { recursive: true });
      // The unmodified 0.35.2 runtime reads protocol 4 and runs the parent rollback.
      const archive = spawnSync('git', ['archive', 'c1339a0edde952ea4294df9b307bef4d9d65240c', 'package.json', 'src', 'assets', 'scripts', 'agents', 'interfaces', 'packages'], { cwd: ROOT, env, maxBuffer: 32 * 1024 * 1024 });
      expect(archive.status, archive.stderr.toString()).toBe(0);
      const extract = spawnSync('tar', ['-xf', '-', '-C', parent], { input: archive.stdout, env });
      expect(extract.status, extract.stderr.toString()).toBe(0);
      symlinkSync(join(ROOT, 'node_modules'), join(parent, 'node_modules'), 'dir');
      symlinkSync(parent, globalPackage, 'dir');
      copyRuntimeFixture(candidate, '1.36.0', 30);
      writeCoreOnlyInstallState(home);
      writeCandidateSwitchingBun(root, bun, join(root, 'bun.log'), globalPackage, candidate, undefined, true);

      const config = join(home, '.repo-harness', 'config');
      const agent = join(home, '.claude', 'agents', 'explorer.md');
      for (const dir of [config, join(agent, '..')]) mkdirSync(dir, { recursive: true });
      const bytes = readFileSync(join(candidate, 'agents', 'fleet', 'explorer.md'), 'utf8');
      writeFileSync(agent, bytes);
      const inode = lstatSync(agent).ino;
      const ledger = join(config, 'ledger.json');
      const protocol4 = { ...EMPTY_LEDGER, protocol: 4, paths: { [agent]: { owner: 'core', host: 'claude', kind: 'created', baseline: { state: 'unknown' }, committed: { type: 'file', sha256: sha256Prefixed(bytes) } } } };
      const snapshot = Buffer.from(JSON.stringify(protocol4));
      writeFileSync(ledger, snapshot);
      const result = spawnSync(process.execPath, [join(parent, 'src', 'cli', 'index.ts'), 'update', '--target', 'claude', '--no-sync-skill', '--no-external-skills', '--no-codegraph', '--json'], {
        cwd: repo, encoding: 'utf8', env,
      });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      const [bridge] = FLOOR_COMMANDS;
      const output = JSON.stringify(JSON.parse(result.stdout));
      for (const command of [bridge, 'bun add -g repo-harness@1.36.0 --no-cache && rh update']) expect(output).toContain(command);
      expect(readFileSync(ledger)).toEqual(snapshot);
      expect(realpathSync(globalPackage)).toBe(parent);
      expect(readdirSync(runtimeTransactionRoot(globalRuntimeScope(env))).filter((name) => name.startsWith('install-'))).toEqual([]);
      expect([readFileSync(agent, 'utf8'), lstatSync(agent).ino]).toEqual([bytes, inode]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('a candidate failure after projection restores the predecessor adapter through the parent transaction', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-rollback-'));
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    const bin = join(root, 'bin');
    try {
      mkdirSync(repo, { recursive: true });
      mkdirSync(bin, { recursive: true });
      const globalModules = join(home, '.bun', 'install', 'global', 'node_modules');
      seedGlobalPackageFixture({ HOME: home, BUN_INSTALL: join(home, '.bun') });
      mkdirSync(join(home, '.repo-harness'), { recursive: true });
      writeFileSync(installStateFixturePath({ HOME: home }), `${JSON.stringify({
        protocol: 5,
        selection: [],
        ...versions([]),
        transaction_id: 'predecessor-install',
        applied_at: '2026-09-04T00:00:00.000Z',
        previous: null,
      }, null, 2)}\n`);
      const predecessor = structuredClone(buildManagedHooks('codex'));
      const stop = predecessor.Stop?.find((entry) => entry.hooks[0]?.command.includes(' Stop --route default'));
      if (!stop) throw new Error('fixture requires Stop.default');
      stop.hooks[0]!.timeout = 30;
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(join(home, '.codex', 'hooks.json'), `${JSON.stringify({ hooks: predecessor }, null, 2)}\n`);
      writeShellExecutableFixture(root, join(bin, 'bun'), [
        '#!/bin/bash',
        'if [[ "${1:-}" == "--version" ]]; then echo 1.4.0; exit 0; fi',
        `if [[ "\${1:-}" == "pm" && "\${2:-}" == "view" ]]; then printf '%s\\n' '${JSON.stringify(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version)}'; exit 0; fi`,
        `if [[ "\${1:-}" == "${ROOT}/src/cli/index.ts" || "\${1:-}" == "${join(globalModules, 'repo-harness', 'src', 'cli', 'index.ts')}" || "\${1:-}" == "${ROOT}/scripts/"* ]]; then exec "${process.execPath}" "$@"; fi`,
        'exit 0',
        '',
      ].join('\n'));

      const result = spawnSync(process.execPath, [
        CLI,
        'update',
        '--no-external-skills',
        '--json',
      ], {
        cwd: repo,
        encoding: 'utf-8',
        env: {
          ...process.env,
          HOME: home,
          BUN_INSTALL: join(home, '.bun'),
          PATH: `${bin}:/usr/bin:/bin`,
          REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun'),
        },
      });

      expect(result.status).toBe(1);
      const installed = JSON.parse(readFileSync(join(home, '.codex', 'hooks.json'), 'utf-8')) as {
        hooks: Record<string, Array<{ hooks: Array<{ timeout: number }> }>>;
      };
      expect(installed.hooks.Stop?.[0]?.hooks[0]?.timeout).toBe(30);
      expect(existsSync(join(home, '.codex', 'skills', 'repo-harness'))).toBe(false);
      expect(JSON.parse(readFileSync(join(home, '.repo-harness', 'install-state.json'), 'utf-8')).transaction_id).toBe('predecessor-install');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test.each(['local', 'cloud'] as const)('pinned %s update accepts a released protocol 3 candidate', (profile) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-pinned-rollback-')));
    const home = join(root, 'home');
    const cwd = join(root, 'repo');
    const bin = join(root, 'bin');
    const bunInstall = join(home, '.bun');
    const pkgRoot = join(bunInstall, 'install', 'global', 'node_modules', 'repo-harness');
    const capturedPath = join(root, 'captured-request.json');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      BUN_INSTALL: bunInstall,
      PATH: `${bin}:${fakeHcBin}:/usr/bin:/bin`,
      REPO_HARNESS_BUN_EXECUTABLE: join(bin, 'bun'),
    };
    try {
      mkdirSync(cwd, { recursive: true });
      mkdirSync(bin, { recursive: true });
      mkdirSync(join(pkgRoot, 'src', 'cli'), { recursive: true });
      writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: 'repo-harness', version: '0.39.2' }));
      writeCoreOnlyInstallState(home, profile);
      const stubEntry = [
        'import { writeFileSync } from "fs";',
        'const reqIndex = process.argv.indexOf("--request");',
        'const encoded = process.argv[reqIndex + 1];',
        'const request = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));',
        `writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ request, cloudMaintenance: process.env[${JSON.stringify(CLOUD_MAINTENANCE_HANDOFF_ENV)}] }));`,
        'if (typeof request.codegraph !== "boolean") {',
        '  console.error("candidate reconciliation request has invalid shape");',
        '  process.exit(1);',
        '}',
        'console.log(JSON.stringify({',
        '  protocol: 3,',
        '  transaction_id: request.transaction_id,',
        '  candidate_package_root: request.candidate.root,',
        '  candidate_version: request.candidate.version,',
        '  candidate_package_digest: request.candidate.package_digest,',
        '  route_registry_digest: "sha256:" + "1".repeat(64),',
        '  selected_target: request.target,',
        '  adapter_projection_digests: request.host_adapters ? { codex: "sha256:" + "3".repeat(64) } : {},',
        '  ownership_manifest_digest: request.host_adapters ? "sha256:" + "2".repeat(64) : null,',
        '  reconciliation_scope: request.host_adapters ? "complete" : "partial",',
        '  verified_at: new Date().toISOString(),',
        '}));',
      ].join('\n');
      writeFileSync(join(pkgRoot, 'src', 'cli', 'index.ts'), stubEntry);
      writeShellExecutableFixture(root, join(bin, 'bun'), [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo 1.4.4; exit 0; fi',
        'if [ "$2" = "__reconcile-installed-runtime" ]; then',
        `  exec "${process.execPath}" --no-env-file "$@"`,
        'fi',
        'exit 0',
      ].join('\n') + '\n');

      const tx = beginInstallHostTransaction([hostConfigPaths(env).ledger, installStateFixturePath(env)], env);
      const parentToken = createHash('sha256').update(randomUUID()).digest('hex');
      const result = runGlobalRuntimeSetup({
        cwd,
        env,
        target: profile === 'cloud' ? 'claude' : 'both',
        installCli: true,
        installSpec: 'repo-harness@0.39.2',
        updateMode: true,
        syncSkill: true,
        hostAdapters: true,
        externalSkills: false,
        plugins: [],
        transaction: tx.backup_root,
        candidateHandoff: {
          transactionId: sha256Prefixed(tx.backup_root),
          transactionBackupRoot: tx.backup_root,
          parentToken,
        },
      });
      rollbackInstallHostTransaction(tx);
      expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.steps).toContainEqual(expect.objectContaining({
        step: 'reconcile installed candidate runtime',
        status: 'ok',
        detail: expect.stringContaining('candidate=0.39.2'),
      }));
      const captured = JSON.parse(readFileSync(capturedPath, 'utf8'));
      expect(captured.request.codegraph).toBe(false);
      expect(captured.request.host_adapters).toBe(profile === 'local');
      expect(captured.cloudMaintenance).toBe(profile === 'cloud' ? captured.request.transaction_id : undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('candidate-bound rh update retires removed plugin skills, forwards kept notices, and rolls back cleanly on later failure', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-candidate-plugin-retire-')));
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    const candidate = fixtureCandidate(root);
    const bunInstall = join(home, '.bun');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      BUN_INSTALL: bunInstall,
      PATH: `${fakeHcBin}:${process.env.PATH ?? ''}`,
    };
    try {
      mkdirSync(repo, { recursive: true });
      writeCoreOnlyInstallState(home);

      const thinkSrc = join(root, 'think-src');
      mkdirSync(thinkSrc, { recursive: true });
      writeFileSync(join(thinkSrc, 'SKILL.md'), '# think\n');
      const gate = openHostConfigGate({ env });
      // Links of a retired plugin (#4643): update removes the unchanged one and keeps the one that the user moved.
      const claudeObsidian = join(hostSkillRoot(home, 'claude', env), 'obsidian-memory');
      const codexObsidian = join(hostSkillRoot(home, 'codex', env), 'obsidian-memory');
      for (const path of [claudeObsidian, codexObsidian]) {
        gate.writePaths([{ path, owner: 'core', entry: { type: 'symlink', target: thinkSrc } }]);
      }
      const seeded = readLedger(hostConfigPaths(env));
      writeLedger(hostConfigPaths(env), { ...seeded, paths: Object.fromEntries(Object.entries(seeded.paths).map(([key, record]) => (
        key.endsWith('/obsidian-memory') ? [key, { ...record, owner: 'strategy-memory' }] : [key, record]
      ))) });
      rmSync(codexObsidian);
      symlinkSync(repo, codexObsidian, 'dir');

      const runReconcile = (extra: { pathPrefix?: string } = {}) => {
        const tx = beginInstallHostTransaction([hostConfigPaths(env).ledger, installStateFixturePath(env)], env);
        const parentToken = createHash('sha256').update(randomUUID()).digest('hex');
        const request: CandidateReconciliationRequest = {
          protocol: 3,
          transaction_id: sha256Prefixed(tx.backup_root),
          transaction_backup_root: tx.backup_root,
          parent_token: parentToken,
          candidate,
          cwd: repo,
          target: 'both',
          sync_skill: false,
          host_adapters: true,
          external_skills: false,
        };
        const run = runCandidateChild(request, {
          ...env,
          ...(extra.pathPrefix ? { PATH: `${extra.pathPrefix}:${env.PATH}` } : {}),
        });
        if (run.status === 0) commitInstallHostTransaction(tx);
        else rollbackInstallHostTransaction(tx);
        return run;
      };

      // Failure AFTER RETIRED_PLUGIN_SKILLS_STEP rolls back deleted links and ledger claims.
      const failBin = join(root, 'fail-hc');
      mkdirSync(failBin, { recursive: true });
      writeShellExecutableFixture(root, join(failBin, 'hc'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "hc ${HC_MIN_VERSION}"; exit 0; fi\necho "injected post-retirement failure" >&2\nexit 1\n`);
      const failed = runReconcile({ pathPrefix: failBin });
      expect(failed.status).not.toBe(0);
      expect(readlinkSync(claudeObsidian)).toBe(thinkSrc);
      expect(readLedger(hostConfigPaths(env)).paths[pathRecordKey(env, claudeObsidian)]?.owner).toBe('strategy-memory');

      // Successful candidate reconciliation removes the unchanged link and keeps the user-moved link.
      const first = runReconcile();
      expect(first.status, `${first.stderr}\n${first.stdout}`).toBe(0);
      expect(first.stderr).toContain(`[runtime] ok: ${RETIRED_PLUGIN_SKILLS_STEP}`);
      expect(first.stderr).toContain(`${pathRecordKey(env, codexObsidian)}: kept`);
      expect(lstatSync(claudeObsidian, { throwIfNoEntry: false })).toBeUndefined();
      expect(readlinkSync(codexObsidian)).toBe(repo);
      expect(readLedger(hostConfigPaths(env)).paths[pathRecordKey(env, claudeObsidian)]).toBeUndefined();
      expect(readLedger(hostConfigPaths(env)).paths[pathRecordKey(env, codexObsidian)]?.owner).toBe('strategy-memory');

      // Second reconciliation keeps the user-moved link and reports no removal of the already-removed link.
      const second = runReconcile();
      expect(second.status, `${second.stderr}\n${second.stdout}`).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('candidate reconciliation refuses a seats config with a Claude-through-Magpie route, names the key and repair command, and leaves config.json untouched (#4112)', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-seats-4112-'));
    const home = join(root, 'home');
    const cwd = join(root, 'repo');
    const candidate = fixtureCandidate(root);
    const token = 'e'.repeat(64);
    const env = {
      ...process.env,
      HOME: home,
      BUN_INSTALL: join(home, '.bun'),
      REPO_HARNESS_RUNTIME_RECONCILIATION_PARENT: '1',
      REPO_HARNESS_RUNTIME_RECONCILIATION_TOKEN: token,
    };
    try {
      mkdirSync(cwd, { recursive: true });
      writeCoreOnlyInstallState(home);
      const configPath = join(home, '.repo-harness', 'config.json');
      const originalConfig = `${JSON.stringify({
        seats: {
          ...DEFAULT_SEATS_CONFIG,
          orchestrator: {
            ...DEFAULT_SEATS_CONFIG.orchestrator,
            runtime: 'pi',
            model: 'magpie/auto/claude-opus-5-5',
          },
        },
      }, null, 2)}\n`;
      writeFileSync(configPath, originalConfig);

      const predecessor = structuredClone(buildManagedHooks('codex'));
      const stop = predecessor.Stop?.find((entry) => entry.hooks[0]?.command.includes(' Stop --route default'));
      if (!stop) throw new Error('fixture requires Stop.default');
      stop.hooks[0]!.timeout = 150;
      const hookPath = join(home, '.codex', 'hooks.json');
      mkdirSync(join(home, '.codex'), { recursive: true });
      writeFileSync(hookPath, JSON.stringify({ hooks: predecessor }, null, 2));

      const transaction = beginInstallHostTransaction([], env);
      const request: CandidateReconciliationRequest = {
        protocol: 3,
        transaction_id: sha256Prefixed(transaction.backup_root),
        transaction_backup_root: transaction.backup_root,
        parent_token: token,
        candidate,
        cwd,
        target: 'codex',
        sync_skill: false,
        host_adapters: true,
        external_skills: false,
        codegraph: false,
      };
      const result = runCandidateChild(request, env);
      rollbackInstallHostTransaction(transaction);

      expect(result.status).toBe(1);
      const stderr = String(result.stderr);
      expect(stderr).toContain('seats_config_invalid');
      expect(stderr).toContain('seats.orchestrator.model');
      expect(stderr).toContain('rh seats set orchestrator --runtime <runtime> --model <model>');
      expect(readFileSync(configPath, 'utf-8')).toBe(originalConfig);
      expect(JSON.parse(readFileSync(hookPath, 'utf-8')).hooks.Stop[0].hooks[0].timeout).toBe(150);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('candidate reconciliation on the cloud profile skips seats validation for an invalid retained override (#4112)', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-candidate-cloud-seats-4112-'));
    const home = join(root, 'home');
    const cwd = join(root, 'repo');
    const candidate = fixtureCandidate(root);
    const token = 'f'.repeat(64);
    const env = {
      ...process.env,
      HOME: home,
      BUN_INSTALL: join(home, '.bun'),
      REPO_HARNESS_RUNTIME_RECONCILIATION_PARENT: '1',
      REPO_HARNESS_RUNTIME_RECONCILIATION_TOKEN: token,
    };
    try {
      mkdirSync(cwd, { recursive: true });
      mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
      writeExecutable(join(home, '.bun', 'bin', 'rh'), '#!/bin/sh\nexit 0\n');
      writeCoreOnlyInstallState(home, 'cloud');
      const configPath = join(home, '.repo-harness', 'config.json');
      const originalConfig = `${JSON.stringify({
        seat_overrides: {
          orchestrator: {
            runtime: 'pi',
            model: 'magpie/auto/claude-opus-5-5',
            effort: 'high',
            authorized_at: '2026-12-07T00:00:00.000Z',
          },
        },
      }, null, 2)}\n`;
      writeFileSync(configPath, originalConfig);

      const transaction = beginInstallHostTransaction([], env);
      const request: CandidateReconciliationRequest = {
        protocol: 3,
        transaction_id: sha256Prefixed(transaction.backup_root),
        transaction_backup_root: transaction.backup_root,
        parent_token: token,
        candidate,
        cwd,
        target: 'claude',
        sync_skill: true,
        host_adapters: false,
        external_skills: false,
        codegraph: false,
      };
      const result = runCandidateChild(request, {
        ...env,
        [CLOUD_MAINTENANCE_HANDOFF_ENV]: request.transaction_id,
      });
      rollbackInstallHostTransaction(transaction);

      expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
      expect(readFileSync(configPath, 'utf-8')).toBe(originalConfig);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
