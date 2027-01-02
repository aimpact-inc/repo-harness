import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ARCHCONTEXT_CODE_FACTS_VERSION,
  ARCHCONTEXT_NODE_RANGE,
  errorEnvelope,
  failureEnvelope,
  knownFailure,
  productVersionManifest,
  type DependencyConstraintEvaluationV1,
  type NativeContextExportV2,
  type ProjectionExpectedSnapshotV1,
} from 'archctx-contracts';
import {
  ARCHCTX_REQUIRED_VERSION,
  ArchctxClientError,
  decodeNativeContextExport,
  readArchitectureProjectionPolicy,
  type NativeContextSource,
} from '../src/core/architecture/projection';
import type { WorktreeConstraintRead } from '../src/core/architecture/worktree-constraints';
import type { ArchctxProcessResult, ArchitectureProjectionPolicy, RunArchctxProcess } from '../src/core/architecture/contracts';
import {
  ArchctxClient,
  archctxCapabilities,
  assertSafeArchctxRepoRoot,
  inspectArchitectureProjectionReadiness,
  readArchitectureProjectionSnapshot,
  resolveCompatibleNodeRuntime,
  resolvePackageLocalArchctx,
  resolveSafeArchctxLocalStoreOverride,
  readArchitectureDocsAnchors,
  runArchctxIndexSeed,
  sanitizeGitDiscoveryEnv,
  usesArchctxLocalStore,
  windowsArchitectureNodeCandidates,
} from '../src/effects/architecture/archctx-provider';
import { DEFAULT_GLOBAL_ARCHITECTURE } from '../src/effects/architecture/projection-config';
import { architectureModelReady, readArchitectureNativeContext, readArchitectureWorktreeConstraints } from '../src/effects/architecture/architecture-read';
import { trustedNodeCandidates } from '../src/effects/runtime/node-candidates';
import { selectCompatibleNode } from '../src/effects/runtime/node-runtime';
import { PROCESS_SUPERVISOR_TERMINATION_GRACE_MS } from '../src/effects/process-supervisor';
import { runProcess } from '../src/effects/process-runner';
import { buildArchitectureProjectionCommand } from '../src/cli/commands/architecture-projection';
import { ARCHITECTURE_SETUP_PROVIDER } from '../src/cli/commands/architecture-setup';
import { recordPluginSelection } from './helpers/install-ownership';
import { fixtureWrite, fixtureYaml } from './helpers/module-repository';
import { compileNativeTestExecutable } from './helpers/native-executable';

const PACKAGE_ROOT = join(import.meta.dir, '..');
const CLI_ENTRY = join(PACKAGE_ROOT, 'src', 'cli', 'index.ts');
const roots: string[] = [];
const digest = (value: string) => `sha256:${value.repeat(64).slice(0, 64)}` as const;
const policy: ArchitectureProjectionPolicy = { provider: 'archctx', requiredVersion: ARCHCTX_REQUIRED_VERSION, timeoutMs: 120_000 };
// archctx owns the snapshot identity; the fake provider returns this literal.
const expectedSnapshot: ProjectionExpectedSnapshotV1 = {
  repositoryId: 'repo.0123456789abcdef', workspaceId: 'workspace.0123456789abcdef', headSha: 'a'.repeat(40), worktreeDigest: digest('1'),
};

/**
 * Exit signal of a fixture script and of every process that inherited its stdio pipes.
 * `spawnSync` returns at the child exit, so on Windows it leaves a provider descendant that
 * still holds its working directory inside the fixture root; `close` on a spawned child fires
 * only after those pipes close, which requires the descendant to exit.
 */
const scriptExits: Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean }>[] = [];

function runFixtureScript(f: { repoRoot: string }, script: string, timeoutMs: number) {
  const child = spawn(process.execPath, [script], { cwd: f.repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
  const exit = new Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
    child.once('close', (status: number | null) => { clearTimeout(timer); resolve({ status, stdout, stderr, timedOut }); });
  });
  scriptExits.push(exit);
  return exit;
}

/**
 * Remove a fixture root that another process can still hold open on Windows. The retry is
 * explicit because Bun 1.4.4 accepts `maxRetries` and `retryDelay` in `rmSync` and `fs.promises.rm`
 * but ignores both: it throws the first EBUSY. The codes and the linear delay are those of
 * Node `fs.rm` with `maxRetries: 5, retryDelay: 100`; the last error still fails the test.
 * Remove this function when the pinned Bun passes the held-root test below with those options.
 */
async function removeFixtureRoot(root: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try { return rmSync(root, { recursive: true, force: true }); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt > 5 || !['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM'].includes(code)) throw error;
      await Bun.sleep(attempt * 100);
    }
  }
}

afterEach(async () => {
  // The fixture root is the working directory of the spawned tree: remove it only after
  // the tree released its stdio pipes, then let the bounded retry absorb the handle teardown.
  await Promise.all(scriptExits.splice(0));
  for (const root of roots.splice(0)) await removeFixtureRoot(root);
});

// Windows refuses to remove the working directory of a live process; POSIX removes it at once.
test('fixture cleanup waits for a process that still holds the root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'repo-harness-archctx-held-root-'));
  const holder = spawn(process.execPath, ['-e', "console.log('held'); setTimeout(() => {}, 400)"], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = new Promise<void>((resolve) => holder.once('close', () => resolve()));
  await new Promise<void>((resolve) => holder.stdout!.once('data', () => resolve()));
  await removeFixtureRoot(root);
  expect(existsSync(root)).toBe(false);
  await exited;
});

function fixture({ git = true, layers = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'repo-harness-archctx-provider-'));
  roots.push(root);
  const consumerRoot = join(root, 'consumer');
  const repoRoot = join(root, 'repo');
  const packageRoot = join(consumerRoot, 'node_modules', 'archctx');
  const binRoot = join(consumerRoot, 'node_modules', '.bin');
  mkdirSync(join(packageRoot, 'bin'), { recursive: true });
  mkdirSync(binRoot, { recursive: true });
  mkdirSync(join(repoRoot, '.ai', 'harness'), { recursive: true });
  mkdirSync(join(repoRoot, '.archcontext', 'model', 'nodes'), { recursive: true });
  mkdirSync(join(repoRoot, 'src', 'core'), { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), `${JSON.stringify({ name: 'archctx', version: ARCHCTX_REQUIRED_VERSION, engines: { node: ARCHCONTEXT_NODE_RANGE }, bin: { archctx: './bin/archctx' } })}\n`);
  const binary = join(packageRoot, 'bin', 'archctx');
  writeFileSync(binary, '#!/bin/sh\nexit 99\n');
  chmodSync(binary, 0o755);
  symlinkSync(join('..', 'archctx', 'bin', 'archctx'), join(binRoot, 'archctx'));
  writeFileSync(join(repoRoot, '.ai', 'harness', 'policy.json'), `${JSON.stringify({
    context: { capability_source: 'archcontext' },
    architecture: { projection_provider: 'archctx', projection_apply: 'manual', projection_version: ARCHCTX_REQUIRED_VERSION, projection_timeout_ms: 120000 },
  })}\n`);
  writeFileSync(join(repoRoot, '.archcontext', 'model', 'nodes', 'capability.test.core.yaml'), `schemaVersion: archcontext.node/v2
kind: capability
id: capability.test.core
name: Test Core
summary: Test projection identity.
responsibilities:
  - Own the test projection identity.
status: active
source:
  include:
    - src/core/**
extensions:
  lspProfile: ts
  verification: []
  contractFiles:
    agents: AGENTS.md
    claude: CLAUDE.md
`);
  writeFileSync(join(repoRoot, 'src', 'core', 'index.ts'), 'export const value = 1;\n');
  writeFileSync(join(repoRoot, 'AGENTS.md'), 'ignored projection output\n');
  writeFileSync(join(repoRoot, 'CLAUDE.md'), 'ignored projection output\n');
  if (layers) writeLayerModel(repoRoot);
  if (git) {
    execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.name', 'Repo Harness Test'], { cwd: repoRoot });
    execFileSync('git', ['add', '.'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'fixture'], { cwd: repoRoot, stdio: 'ignore' });
  }
  return { root, consumerRoot, repoRoot, binary };
}

const layerEdge = {
  constraintId: 'constraint.architecture.layer-direction',
  fromPath: 'src/core/operator/architecture-map.ts', toPath: 'src/effects/operator/architecture-map-worker.ts',
  fromNode: 'component.operator.view-projections', toNode: 'component.operator.console-collectors',
  fromLayer: 'core', toLayer: 'effects', severity: 'warning',
} as const;

function writeLayerModel(root: string): void {
  fixtureWrite(root, '.archcontext/manifest.yaml', fixtureYaml({
    schemaVersion: 'archcontext.manifest/v1', model: { layout: 'split', root: '.archcontext/model', layers: ['effects', 'core'] },
    runtime: { contextBudgetBytes: 12288 },
  }));
  fixtureWrite(root, '.archcontext/model/constraints/layers.yaml', fixtureYaml({
    schemaVersion: 'archcontext.constraint/v1', id: layerEdge.constraintId, name: 'Layer direction',
    severity: 'warning', scope: {}, rule: { type: 'layer-direction' }, rationale: 'Core cannot import effects.',
  }));
  for (const [id, layer, path] of [[layerEdge.fromNode, 'core', layerEdge.fromPath], [layerEdge.toNode, 'effects', layerEdge.toPath]]) {
    fixtureWrite(root, `.archcontext/model/nodes/${id}.yaml`, fixtureYaml({
      schemaVersion: 'archcontext.node/v2', kind: 'component', id, name: id, parent: 'capability.test.core',
      status: 'active', summary: 'Layer endpoint.', layer, source: { include: [path] },
    }));
    fixtureWrite(root, path, 'export {};\n');
  }
}

/** A regular file that reports a Node version but carries no execute bit, as `node.exe` appears to `statSync`. */
function unexecutableNodeFile(): string {
  const root = mkdtempSync(join(tmpdir(), 'repo-harness-node-runtime-mode-'));
  roots.push(root);
  const file = join(root, 'node.exe');
  writeFileSync(file, '');
  chmodSync(file, 0o644);
  return file;
}

/**
 * Windows cannot start a shebang script: CreateProcess runs a PE image only. The
 * Windows stub is one compiled Bun program that reads its version from a
 * sidecar file beside itself. It is hardlinked to the extensionless name the
 * product enumerates and to that name with the `.EXE` suffix, which is what
 * libuv starts for a name that has no extension. The returned path carries
 * `.EXE` because both the PATH tier and the explicit pin keep the case of the
 * name they received. POSIX keeps the shell stub. One stub form per platform.
 */
const NODE_STUB_SOURCE = [
  "const { readFileSync } = require('node:fs');",
  "const { basename, dirname, join } = require('node:path');",
  "const name = basename(process.execPath).replace(/\\.exe$/i, '');",
  "const spec = JSON.parse(readFileSync(join(dirname(process.execPath), `${name}.node-stub.json`), 'utf8'));",
  'if (spec.delayMs) Bun.sleepSync(spec.delayMs);',
  'console.log(`v${spec.version}`);',
  '',
].join('\n');

const stubRoots: string[] = [];
let compiledNodeStub: string | null = null;

afterAll(async () => { for (const root of stubRoots.splice(0)) await removeFixtureRoot(root); });

function windowsNodeStubBinary(): string {
  if (compiledNodeStub !== null) return compiledNodeStub;
  const root = mkdtempSync(join(tmpdir(), 'repo-harness-node-stub-'));
  stubRoots.push(root);
  const source = join(root, 'node-stub.ts');
  writeFileSync(source, NODE_STUB_SOURCE);
  compiledNodeStub = compileNativeTestExecutable(root, 'node-stub', source);
  return compiledNodeStub;
}

/** Write a `node` double at `path` that prints `v<version>`; return the path that runs. */
function writeNodeStub(path: string, spec: { version: string; delayMs?: number }): string {
  if (process.platform !== 'win32') {
    const wait = spec.delayMs === undefined ? '' : `/bin/sleep ${spec.delayMs / 1000}\n`;
    writeFileSync(path, `#!/bin/sh\n${wait}echo v${spec.version}\n`);
    chmodSync(path, 0o755);
    return path;
  }
  writeFileSync(`${path}.node-stub.json`, JSON.stringify(spec));
  const executable = `${path}.EXE`;
  for (const target of [path, executable]) {
    rmSync(target, { force: true });
    linkSync(windowsNodeStubBinary(), target);
  }
  return executable;
}

/** Escape one literal value for a `new RegExp` source, so a Windows path stays literal. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function vendorArchctx(root: string, version: string): string {
  const packageRoot = join(root, 'node_modules', 'archctx');
  mkdirSync(join(packageRoot, 'bin'), { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), `${JSON.stringify({ name: 'archctx', version, engines: { node: ARCHCONTEXT_NODE_RANGE }, bin: { archctx: './bin/archctx' } })}\n`);
  const binary = join(packageRoot, 'bin', 'archctx');
  writeFileSync(binary, '#!/bin/sh\nexit 99\n');
  chmodSync(binary, 0o755);
  return binary;
}

function capabilities(version = ARCHCTX_REQUIRED_VERSION) {
  return {
    schemaVersion: 'archcontext.capabilities/v1',
    package: { name: 'archctx', version },
    protocols: {
      projectionRequest: 'archcontext.projection-request/v1',
      projectionResult: 'archcontext.projection-result/v4',
      architectureRefreshSignal: 'archcontext.architecture-refresh-signal/v2',
    },
    renderers: { architectureDocs: 'archcontext.docs-renderer/v6', agentContext: 'archcontext.agent-context-renderer/v2' },
    features: ['architecture-docs-renderer-v2', 'architecture-refresh-signal-v1', 'index-seed-v1', 'projection-apply-receipt-v1', 'projection-prior-committed-applies-v1', 'projection-protocol-v2', 'projection-snapshot-v1'],
  };
}

function snapshotEnvelope(expected: ProjectionExpectedSnapshotV1 = expectedSnapshot) {
  return { schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'projection.snapshot', data: { expected } };
}

const doctorEnvelope = (state = 'index-missing', issues: Array<{ code: string; message: string }> = []) => ({
  schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'doctor',
  data: { codeFacts: { schemaVersion: 'archcontext.repository-code-facts/v2', provider: 'builtin', state, indexPresent: state !== 'index-missing', codeFactsVersion: ARCHCONTEXT_CODE_FACTS_VERSION, issues } },
});

/** Answers `projection snapshot` before the wrapped runner sees or records a call. */
function withSnapshot(run: RunArchctxProcess, snapshot: () => ProjectionExpectedSnapshotV1 = () => expectedSnapshot): RunArchctxProcess {
  return (binary, args, options) => args[0] === 'projection' && args[1] === 'snapshot'
    ? { status: 0, signal: null, stdout: JSON.stringify(snapshotEnvelope(snapshot())), stderr: '' }
    : run(binary, args, options);
}

function runner(calls: Array<{ binary: string; args: readonly string[] }>): RunArchctxProcess {
  return (binary, args): ArchctxProcessResult => {
    calls.push({ binary, args });
    return { status: 0, signal: null, stdout: JSON.stringify(args[0] === 'capabilities' ? capabilities() : args[0] === 'doctor' ? doctorEnvelope() : args[1] === 'snapshot' ? snapshotEnvelope() : { schemaVersion: 'archcontext.envelope/v1', ok: false, requestId: 'fixture' }), stderr: '' };
  };
}

describe('worktree constraint evidence', () => {
  test('two checkouts at the same commit have distinct identities even without an index or projection writes', () => {
    const f = fixture({ layers: true });
    const other = join(f.root, 'other');
    cpSync(f.repoRoot, other, { recursive: true });
    const read = (root: string) => readArchitectureWorktreeConstraints(root, {
      env: { ...process.env, ARCHCONTEXT_STATE_DIR: join(f.root, 'state') }, policy: { ...policy, provider: 'disabled' },
    });
    const first = read(f.repoRoot), second = read(other);
    for (const result of [first, second]) {
      expect(result).toMatchObject({ kind: 'observation', status: 'undetermined', coverage: 'unknown', reasonCodes: ['code-facts-unavailable'] });
    }
    if (first.kind !== 'observation' || second.kind !== 'observation') throw new Error('missing observation');
    expect(first.snapshot.headSha).toBe(second.snapshot.headSha);
    expect(first.snapshot.worktreeDigest).toBe(second.snapshot.worktreeDigest);
    expect(first.snapshot.workspaceId).not.toBe(second.snapshot.workspaceId);
  });

  test('the pinned provider measures the new file pair as a warning and an empty set after revert', () => {
    const f = fixture({ layers: true });
    const env = { ...process.env, ARCHCONTEXT_STATE_DIR: join(f.root, 'state') };
    const read = () => readArchitectureWorktreeConstraints(f.repoRoot, { env });
    const path = join(f.repoRoot, layerEdge.fromPath);
    const source = readFileSync(path, 'utf8');
    writeFileSync(path, `import "../../effects/operator/architecture-map-worker";\n${source}`);
    runArchctxIndexSeed(f.repoRoot, { policy, env });
    const dirty = read();
    expect(dirty).toMatchObject({
      kind: 'observation', providerVersion: ARCHCTX_REQUIRED_VERSION, status: 'violated', coverage: 'complete',
      reasonCodes: [], constraintIds: [layerEdge.constraintId], layerDirectionIds: [layerEdge.constraintId], violations: [layerEdge],
    });
    writeFileSync(path, source);
    runArchctxIndexSeed(f.repoRoot, { policy, env });
    const reverted = read();
    expect(reverted).toMatchObject({ kind: 'observation', status: 'pass', coverage: 'complete', violations: [] });
    if (dirty.kind !== 'observation' || reverted.kind !== 'observation') throw new Error('missing observation');
    expect(dirty.snapshot.headSha).toBe(reverted.snapshot.headSha);
    expect(dirty.snapshot.worktreeDigest).not.toBe(reverted.snapshot.worktreeDigest);
    expect(dirty.rulesDigest).toBe(reverted.rulesDigest);
    expect(JSON.stringify(dirty)).not.toContain(f.root);
  });

  function simulatedRead() {
    const f = fixture({ layers: true });
    const snapshot = readArchitectureProjectionSnapshot(f.repoRoot, { policy });
    const provider = new ArchctxClient(f.repoRoot, ARCHCTX_REQUIRED_VERSION);
    const report: DependencyConstraintEvaluationV1 & { warnings: string[] } = {
      schemaVersion: 'archcontext.dependency-constraint-evaluation/v1', status: 'violated', coverage: 'complete',
      reasonCodes: [], constraintIds: [layerEdge.constraintId], importEdgeCount: 1, unresolvedImports: [],
      violations: [layerEdge], warnings: ['private /tmp/provider'],
    };
    const read = (data: unknown, after = snapshot, before = snapshot): WorktreeConstraintRead => {
      let snapshots = 0;
      const run = withSnapshot((_binary, args) => {
        if (args[0] === 'export') return { status: 0, signal: null, stdout: JSON.stringify(provider.json(args)), stderr: '' };
        if (args.join(' ') !== 'constraints check --json') throw new Error('unexpected command');
        return { status: 0, signal: null, stdout: JSON.stringify({ schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'constraints.check', data }), stderr: '' };
      }, () => snapshots++ === 0 ? before : after);
      return readArchitectureWorktreeConstraints(f.repoRoot, { run, nowMs: () => Date.UTC(2026, 11, 27) });
    };
    return { ...f, read, snapshot, report };
  }

  test('a moved input drops the report, even at the same commit, and a dirty model has no comparison', () => {
    const { read, report, snapshot, repoRoot } = simulatedRead();
    const other = { ...snapshot, workspaceId: 'workspace.0123456789abcdef' };
    for (const change of [other, { repositoryId: 'repo.0123456789abcdef' }, { headSha: 'b'.repeat(40) }, { worktreeDigest: digest('9') }]) {
      expect(read(report, { ...snapshot, ...change })).toEqual({ kind: 'gap', reason: 'inputs_moved' });
    }
    expect(read(report, other, other)).toMatchObject({ kind: 'observation', snapshot: other });
    fixtureWrite(repoRoot, '.archcontext/model/constraints/layers.yaml', 'changed');
    expect(read(report)).toEqual({ kind: 'gap', reason: 'model_worktree_dirty' });
  });

  test('partial findings survive, stale facts stay unknown, and unsafe or inconsistent answers cannot pass', () => {
    const { read, report } = simulatedRead();
    const partial = {
      ...report, coverage: 'partial', reasonCodes: ['code-facts-truncated', 'layer-endpoint-unclassified', 'unresolved-import'],
      unresolvedImports: [{ from: 'src/a.ts', specifier: 'private source' }],
    } satisfies DependencyConstraintEvaluationV1;
    const finding = read(partial);
    expect(finding).toMatchObject({
      kind: 'observation', measuredAt: '2026-12-27T00:00:00.000Z', status: 'violated', coverage: 'partial',
      reasonCodes: partial.reasonCodes, violations: [layerEdge],
    });
    expect(JSON.stringify(finding)).not.toContain('private');
    const stale = { status: 'undetermined', coverage: 'unknown', reasonCodes: ['code-facts-stale'], violations: [] };
    expect(read({ ...report, ...stale })).toMatchObject({ kind: 'observation', ...stale });
    for (const change of [
      { ...stale, status: 'pass' }, { ...stale, status: 'pass', coverage: 'complete' }, { ...stale, coverage: 'complete', reasonCodes: [] },
      { constraintIds: [] }, { constraintIds: [layerEdge.constraintId, '/private/rule'] }, { status: 'pass' }, { violations: [] },
      ...[{ fromPath: '/private/file.ts' }, { toPath: 'C:/private/file.ts' }, { fromPath: '../file.ts' },
        { fromLayer: undefined }, { toNode: 'component.unknown' }, { severity: 'notice' }].map(fields => ({ violations: [{ ...layerEdge, ...fields }] })),
    ]) expect(read({ ...report, ...change })).toEqual({ kind: 'gap', reason: 'contract_invalid' });
  });

  test('transport, provider and contract failures stay distinct without diagnostics', () => {
    const f = fixture({ git: false });
    const read = (result: Partial<ArchctxProcessResult>) => readArchitectureWorktreeConstraints(f.repoRoot, {
      consumerRoot: f.consumerRoot, run: () => ({ status: 1, signal: null, stdout: '', stderr: '/private/path', ...result }),
    });
    expect(read({ timedOut: true })).toEqual({ kind: 'gap', reason: 'timeout' });
    expect(read({ launchFailed: true })).toEqual({ kind: 'gap', reason: 'launch_failed' });
    expect(read({ stdout: '{}' })).toEqual({ kind: 'gap', reason: 'contract_invalid' });
    expect(read({ stdout: JSON.stringify(failureEnvelope('projection.snapshot', knownFailure('AC_CODE_FACTS_UNAVAILABLE', 'index-missing'))) }))
      .toEqual({ kind: 'gap', reason: 'archctx_refused', code: 'AC_CODE_FACTS_UNAVAILABLE', reasonCode: 'index-missing' });
  });
});

describe('native architecture context', () => {
  let exported: NativeContextExportV2;
  const commit = 'a'.repeat(40);

  beforeAll(() => {
    exported = readArchitectureNativeContext(join(import.meta.dir, '..'), { kind: 'worktree' });
  }, 30_000);

  function context(source: NativeContextSource): NativeContextExportV2 {
    const value = structuredClone(exported);
    value.snapshot = source.kind === 'ref'
      ? { source: 'ref', commitSha: source.commit, treeOid: 'b'.repeat(40), validation: 'immutable-tree' }
      : { source: 'worktree', headSha: commit, headTreeOid: 'b'.repeat(40), validation: 'stable-read' };
    return value;
  }

  function envelope(value: NativeContextExportV2): ArchctxProcessResult {
    return { status: 0, signal: null, stdout: JSON.stringify({ schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'export.native', data: value }), stderr: '' };
  }

  test('decodes a schema-valid worktree and a matching immutable ref', () => {
    for (const source of [{ kind: 'worktree' }, { kind: 'ref', commit }] as const) {
      const value = context(source);
      expect(decodeNativeContextExport(value, source)).toBe(value);
    }
  });

  test.each(['schema', 'legacy schema', 'legacy documents', 'profile', 'node schema', 'ref SHA', 'ref source', 'worktree source'])('rejects a native export with a mismatched %s', (kind) => {
    const source: NativeContextSource = kind.startsWith('ref') ? { kind: 'ref', commit } : { kind: 'worktree' };
    const value: Record<string, unknown> = { ...context(source) };
    if (kind === 'schema') value.schemaVersion = 'archcontext.native-context-export/v0';
    if (kind === 'legacy schema') value.schemaVersion = 'archcontext.native-context-export/v1';
    if (kind === 'legacy documents') value.documents = [];
    if (kind === 'profile') value.profile = 'other/v1';
    if (kind === 'node schema') delete (value.model as NativeContextExportV2['model']).nodes[0]!.summary;
    if (kind === 'ref SHA') value.snapshot = { source: 'ref', commitSha: 'c'.repeat(40), treeOid: 'b'.repeat(40), validation: 'immutable-tree' };
    if (kind === 'ref source') value.snapshot = context({ kind: 'worktree' }).snapshot;
    if (kind === 'worktree source') value.snapshot = context({ kind: 'ref', commit }).snapshot;
    let error: unknown;
    try { decodeNativeContextExport(value, source); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(ArchctxClientError);
    expect(error).toMatchObject({ code: 'RH_ARCHCTX_NATIVE_CONTEXT_INVALID', action: 'update-repo-harness' });
  });

  test('preserves the registered strict native failure code and remedy', () => {
    const f = fixture();
    const failure = knownFailure('AC_MODEL_ADOPTION_REQUIRED', 'native-context-model-missing', { path: '.archcontext/manifest.yaml' });
    const run: RunArchctxProcess = () => ({ status: 1, signal: null, stdout: JSON.stringify(failureEnvelope('export.native', failure)), stderr: '' });
    let error: unknown;
    try { readArchitectureNativeContext(f.repoRoot, { kind: 'worktree' }, { consumerRoot: f.consumerRoot, run }); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(ArchctxClientError);
    expect(error).toMatchObject({ code: failure.code, action: failure.action, reasonCode: failure.reasonCode, details: failure.details });
  });

  test('refuses a strict native failure with unregistered field values', () => {
    const f = fixture();
    const failure = { ...knownFailure('AC_MODEL_ADOPTION_REQUIRED', 'native-context-model-missing'), message: 'unregistered message' };
    const run: RunArchctxProcess = () => ({ status: 1, signal: null, stdout: JSON.stringify({ schemaVersion: 'archcontext.envelope/v1', ok: false, requestId: 'export.native', error: failure }), stderr: '' });
    expect(() => readArchitectureNativeContext(f.repoRoot, { kind: 'worktree' }, { consumerRoot: f.consumerRoot, run })).toThrow('invalid error envelope');
  });

  test('reuses one ref object by real repository path without a handshake', () => {
    const f = fixture();
    const calls: Array<{ args: readonly string[]; timeoutMs: number }> = [];
    const source = { kind: 'ref', commit } as const;
    const run: RunArchctxProcess = (_binary, args, options) => {
      calls.push({ args, timeoutMs: options.timeoutMs });
      return envelope(context(source));
    };
    const options = { consumerRoot: f.consumerRoot, run };
    const first = readArchitectureNativeContext(f.repoRoot, source, options);
    const alias = join(f.root, 'repo-alias');
    symlinkSync(f.repoRoot, alias, 'junction');
    expect(readArchitectureNativeContext(alias, source, options)).toBe(first);
    const frozenTree = (value: unknown): boolean => value === null || typeof value !== 'object'
      || Object.isFrozen(value) && Object.values(value).every(frozenTree);
    expect(frozenTree(readArchitectureNativeContext(alias, source, options))).toBe(true);
    expect(calls).toEqual([{ args: ['export', 'native', '--ref', commit, '--profile', 'repo-harness/v1', '--json'], timeoutMs: 30_000 }]);
    const other = fixture();
    expect(readArchitectureNativeContext(other.repoRoot, source, options)).not.toBe(first);
    expect(calls).toHaveLength(2);
  });

  test('keeps four refs and evicts the least recently read ref', () => {
    const f = fixture();
    const calls: string[] = [];
    const run: RunArchctxProcess = (_binary, args) => {
      const requested = args[args.indexOf('--ref') + 1]!;
      calls.push(requested);
      return envelope(context({ kind: 'ref', commit: requested }));
    };
    const read = (id: string) => readArchitectureNativeContext(f.repoRoot, { kind: 'ref', commit: id.repeat(40) }, { consumerRoot: f.consumerRoot, run });
    const first = read('1');
    read('2'); read('3'); read('4');
    expect(read('1')).toBe(first);
    read('5');
    expect(read('1')).toBe(first);
    read('2');
    expect(calls).toEqual(['1', '2', '3', '4', '5', '2'].map((id) => id.repeat(40)));
  });

  test('does not memoize worktree reads and uses the caller deadline', () => {
    const f = fixture();
    const calls: Array<{ args: readonly string[]; timeoutMs: number }> = [];
    const run: RunArchctxProcess = (_binary, args, options) => {
      calls.push({ args, timeoutMs: options.timeoutMs });
      return envelope(context({ kind: 'worktree' }));
    };
    const options = { consumerRoot: f.consumerRoot, run, nowMs: () => 1_000, deadlineMs: 2_250 };
    const first = readArchitectureNativeContext(f.repoRoot, { kind: 'worktree' }, options);
    expect(readArchitectureNativeContext(f.repoRoot, { kind: 'worktree' }, options)).not.toBe(first);
    expect(calls).toEqual(Array.from({ length: 2 }, () => ({ args: ['export', 'native', '--worktree', '--profile', 'repo-harness/v1', '--json'], timeoutMs: 1_250 })));
  });

  test('does not cache a failed ref decode', () => {
    const f = fixture();
    const source = { kind: 'ref', commit } as const;
    let calls = 0;
    const run: RunArchctxProcess = () => envelope(context(++calls === 1 ? { kind: 'worktree' } : source));
    const options = { consumerRoot: f.consumerRoot, run };
    expect(() => readArchitectureNativeContext(f.repoRoot, source, options)).toThrow(ArchctxClientError);
    const recovered = readArchitectureNativeContext(f.repoRoot, source, options);
    expect(readArchitectureNativeContext(f.repoRoot, source, options)).toBe(recovered);
    expect(calls).toBe(2);
  });

  test('doctor controls machine readiness even with a complete model', () => {
    const f = fixture();
    copyFileSync(join(import.meta.dir, '..', '.archcontext', 'manifest.yaml'), join(f.repoRoot, '.archcontext', 'manifest.yaml'));
    writeFileSync(join(f.repoRoot, '.archcontext', 'product.yaml'), 'name: fixture\n');
    for (const state of ['ready', 'not-ready'] as const) {
      const baseRun = runner([]);
      const run: RunArchctxProcess = (binary, args, options) => {
        if (args[0] === 'export') return envelope(context({ kind: 'worktree' }));
        if (args[0] === 'doctor') return { status: 0, signal: null, stderr: '', stdout: JSON.stringify(doctorEnvelope(state, state === 'ready' ? [] : [{ code: 'version-mismatch', message: 'CodeGraph repository status version mismatch' }])) };
        return baseRun(binary, args, options);
      };
      const readiness = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { consumerRoot: f.consumerRoot, policy, run });
      expect(readiness.projectionProvider.state).toBe('ready');
      expect(readiness.codeFacts.state).toBe(state);
      expect(readiness.next).toBe(state === 'ready' ? null : 'rh arch index seed');
    }
  });

  test.each(['typed', 'precondition', 'unexpected'])('readiness handles a %s export failure', (kind) => {
    const f = fixture();
    copyFileSync(join(import.meta.dir, '..', '.archcontext', 'manifest.yaml'), join(f.repoRoot, '.archcontext', 'manifest.yaml'));
    writeFileSync(join(f.repoRoot, '.archcontext', 'product.yaml'), 'name: fixture\n');
    const run: RunArchctxProcess = () => {
      if (kind === 'unexpected') throw new Error('export process failed');
      const failure = kind === 'typed'
        ? knownFailure('AC_SCHEMA_INVALID', 'native-context-model-invalid')
        : knownFailure('AC_PRECONDITION_FAILED', 'native-context-input-missing');
      return { status: 1, signal: null, stdout: JSON.stringify(failureEnvelope('export.native', failure)), stderr: '' };
    };
    const readiness = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { consumerRoot: f.consumerRoot, policy: { ...policy, provider: 'disabled' }, run });
    if (kind === 'typed') {
      expect(readiness.projectionProvider.state).toBe('disabled');
      expect(readiness.next).toContain('Adopt ArchContext in a repository');
    } else {
      // A failure that is not a model fault keeps its own reason instead of the adoption step.
      expect(readiness.projectionProvider.state).toBe('error');
      expect(readiness.projectionProvider.reason).toContain(kind === 'unexpected' ? 'export process failed' : 'AC_PRECONDITION_FAILED');
      expect(readiness.next).not.toContain('Adopt ArchContext in a repository');
    }
  });
});

describe('package-local ArchContext projection provider', () => {
  test('readiness reports missing policy and package mismatch as typed states', () => {
    const f = fixture();
    const options = { consumerRoot: f.consumerRoot, policy, run: runner([]) };
    rmSync(join(f.repoRoot, '.ai/harness/policy.json'));
    const missing = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, options);
    expect(missing.modelAuthority.source).toBe('unadopted');
    expect(missing.projectionProvider.state).toBe('missing');
    expect(missing.projectionProvider.reason).toContain('run rh init');
    writeFileSync(join(f.repoRoot, '.ai/harness/policy.json'), JSON.stringify({ context: { capability_source: 'archcontext' } }));
    const run: RunArchctxProcess = () => ({ status: 0, signal: null, stderr: '', stdout: JSON.stringify({ ...capabilities(), package: { name: 'archctx', version: '0.6.3' } }) });
    const mismatch = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { ...options, run });
    expect(mismatch.projectionProvider.state).toBe('mismatch');
  });

  test('readiness maps doctor not-ready and issues to code facts and the fix', () => {
    const f = fixture();
    mkdirSync(join(f.repoRoot, '.codegraph'));
    const calls: Array<{ binary: string; args: readonly string[] }> = [];
    const baseRun = runner(calls);
    const issues = [{ code: 'version-mismatch', message: 'CodeGraph repository status version mismatch' }];
    const run: RunArchctxProcess = (binary, args, options) => {
      if (args[0] !== 'doctor') return baseRun(binary, args, options);
      calls.push({ binary, args });
      return { status: 0, signal: null, stdout: JSON.stringify(doctorEnvelope('not-ready', issues)), stderr: '' };
    };
    const readiness = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { consumerRoot: f.consumerRoot, policy, run });
    expect(readiness.projectionProvider.state).toBe('ready');
    expect(readiness.codeFacts).toEqual({ requirement: 'required', state: 'not-ready', issues });
    expect(readiness.next).toBe('rh arch index seed');
    expect(calls.map(({ args }) => args[0])).toEqual(['capabilities', 'doctor']);
  });

  test('readiness keeps doctor failures closed and preserves unavailable diagnostics', () => {
    const f = fixture();
    const baseRun = runner([]);
    let doctor = doctorEnvelope('unknown') as unknown;
    const run: RunArchctxProcess = (binary, args, options) => args[0] === 'doctor'
      ? { status: 0, signal: null, stderr: '', stdout: JSON.stringify(doctor) }
      : baseRun(binary, args, options);
    const options = { consumerRoot: f.consumerRoot, policy, run };
    const invalid = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, options);
    expect(invalid.projectionProvider.state).toBe('error');
    expect(invalid.projectionProvider.reason).toContain('RH_ARCHCTX_DOCTOR_INVALID');
    const facts = { schemaVersion: 'archcontext.repository-code-facts/v2', provider: 'builtin', state: 'unavailable' as const, codeFactsVersion: ARCHCONTEXT_CODE_FACTS_VERSION, reasonCode: 'index-open-failed', message: 'Code-facts SQLite store could not be opened and read read-only' };
    doctor = { ...doctorEnvelope(), data: { codeFacts: facts } };
    const unavailable = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, options);
    expect(unavailable.codeFacts).toEqual({ requirement: 'required', state: facts.state, issues: [], reasonCode: facts.reasonCode, message: facts.message });
    expect(unavailable.next).toBe('rh update');
  });

  test('a ready doctor keeps the adoption step for an incomplete model', () => {
    const f = fixture();
    const baseRun = runner([]);
    const run: RunArchctxProcess = (binary, args, options) => args[0] === 'doctor'
      ? { status: 0, signal: null, stderr: '', stdout: JSON.stringify(doctorEnvelope('ready')) }
      : baseRun(binary, args, options);
    const readiness = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { consumerRoot: f.consumerRoot, policy, run });
    expect(readiness.codeFacts.state).toBe('ready');
    // The notice names the file relative to the package, so the source tree and the bundle print the same valid reference.
    const reference = /\((assets\/\S+worker\.md) in the repo-harness package\)\.$/.exec(readiness.next!)?.[1];
    expect(reference).toBe('assets/skill-commands/repo-harness-architecture/references/worker.md');
    expect(readiness.next).not.toContain(PACKAGE_ROOT);
    expect(existsSync(join(PACKAGE_ROOT, reference!))).toBe(true);
  });

  test('legacy document manifest is not model readiness authority', () => {
    const f = fixture({ git: false });
    mkdirSync(join(f.repoRoot, 'docs', 'architecture'), { recursive: true });
    writeFileSync(join(f.repoRoot, 'docs', 'architecture', '.projection-manifest.json'), '{not json');
    const result = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, {
      consumerRoot: f.consumerRoot, policy, run: runner([]),
    });
    expect(result.projectionProvider.state).toBe('ready');
  });

  test('bounds a real provider process tree whose descendant keeps captured pipes open', async () => {
    const f = fixture();
    // Three separate budgets, one per phase. The fixture resolves the Node runtime as its start
    // signal, and the provider reuses that resolution: the product reuses a resolved runtime only
    // when the caller keeps more than 5 s of its deadline (archctx-provider.ts, callerLimitsProbe),
    // and it probes the runtime inside the caller deadline below that window. Both budgets stay
    // above the window, so the provider clock covers the process-tree phase only and a slow
    // Windows runtime probe cannot spend it (#3603). Selection has its own test.
    const runtimeReuseWindowMs = 5_000;
    const startupAllowanceMs = runtimeReuseWindowMs + 1_000;
    const providerBudgetMs = runtimeReuseWindowMs + 1_000;
    const exitProbeAllowanceMs = 2_000;
    const firstProbeMs = Math.floor(exitProbeAllowanceMs * 0.6);
    const fallbackProbeMs = Math.floor(exitProbeAllowanceMs * 0.9);
    // The supervisor reserves the termination grace from an absolute budget, so the provider runs
    // for the budget minus that reserve. A clock that starts before the start signal expires earlier.
    const providerExecutionFloorMs = providerBudgetMs - (2 * PROCESS_SUPERVISOR_TERMINATION_GRACE_MS);
    const descendantPidPath = join(f.root, 'descendant.pid');
    const node = resolveCompatibleNodeRuntime(process.env);
    writeFileSync(f.binary, [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const child = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"], { stdio: ['ignore', 'inherit', 'inherit'] });",
      "writeFileSync(process.env.ARCHCTX_DESCENDANT_PID_PATH, String(child.pid));",
      "setInterval(() => {}, 1000);",
      '',
    ].join('\n'));
    const providerModule = join(import.meta.dir, '..', 'src', 'effects', 'architecture', 'archctx-provider.ts');
    const terminationModule = join(import.meta.dir, '..', 'src', 'effects', 'process-group-termination.ts');
    const script = join(f.root, 'provider-timeout.ts');
    writeFileSync(script, [
      `import { existsSync, readFileSync } from 'node:fs';`,
      `import { archctxCapabilities, resolveCompatibleNodeRuntime } from ${JSON.stringify(providerModule)};`,
      `import { processExists } from ${JSON.stringify(terminationModule)};`,
      `const providerEnv = { ...process.env, REPO_HARNESS_NODE_BIN: ${JSON.stringify(node)}, ARCHCTX_DESCENDANT_PID_PATH: ${JSON.stringify(descendantPidPath)} };`,
      // Fixture startup: resolve the runtime under its own budget. This line is the start signal for
      // the provider clock, and the default candidate source lets the provider reuse the result.
      `resolveCompatibleNodeRuntime(providerEnv, undefined, { deadlineMs: Date.now() + ${startupAllowanceMs} });`,
      `console.log('runtime_ready');`,
      `const started = Date.now();`,
      `let failure = '';`,
      `try {`,
      `  archctxCapabilities(${JSON.stringify(f.repoRoot)}, { consumerRoot: ${JSON.stringify(f.consumerRoot)}, policy: { provider: 'archctx', requiredVersion: '${ARCHCTX_REQUIRED_VERSION}', timeoutMs: ${providerBudgetMs} }, env: providerEnv, deadlineMs: started + ${providerBudgetMs} });`,
      `} catch (error) { failure = String(error); }`,
      `const failedAt = Date.now();`,
      `const elapsed = failedAt - started;`,
      `const pidPath = ${JSON.stringify(descendantPidPath)};`,
      // The timeout must be the provider budget, and it must expire after the provider started and
      // spawned its descendant. An absent pid file means the clock covered startup, not the tree.
      `const problem = failure === '' ? 'provider call returned before its budget expired'`,
      `  : !failure.includes('RH_ARCHCTX_TIMEOUT: archctx capabilities timed out') ? 'unexpected provider failure: ' + failure`,
      `  : !existsSync(pidPath) ? 'provider clock expired before the descendant pid file existed; elapsed=' + elapsed`,
      `  : elapsed < ${providerExecutionFloorMs} ? 'provider clock started before the fixture start signal; elapsed=' + elapsed`,
      `  : '';`,
      `if (problem !== '') {`,
      `  console.error(problem);`,
      `  process.exitCode = 2;`,
      `} else {`,
      `  const pid = Number(readFileSync(pidPath, 'utf8'));`,
      // The absence probe is the exit signal; a fixed wait would report a live descendant as gone.
      // Both bounds count from the moment the provider clock expired, so a slow startup cannot cut
      // them off, and both stay inside the outer allowance for the fallback kill and the pipe release.
      `  const waitForAbsence = async (untilMs: number): Promise<boolean> => {`,
      `    while (processExists(pid) && Date.now() < untilMs) await new Promise((resolve) => setTimeout(resolve, 20));`,
      `    return !processExists(pid);`,
      `  };`,
      `  const descendantAlive = !(await waitForAbsence(failedAt + ${firstProbeMs}));`,
      // Release the captured pipes even when the process tree kill failed, so the fixture never hangs.
      `  if (descendantAlive) {`,
      `    try { process.kill(pid, 'SIGKILL'); } catch {}`,
      `    await waitForAbsence(failedAt + ${fallbackProbeMs});`,
      `  }`,
      `  console.log('failure=' + failure);`,
      `  console.log('elapsed=' + elapsed);`,
      `  console.log('descendant_alive=' + descendantAlive);`,
      `}`,
      '',
    ].join('\n'));
    // The outer bound only stops a hung fixture; it holds the inner maxima plus one provider budget
    // for the supervisor spawn and its termination confirmation, so slow spawns do not trip it.
    const result = await runFixtureScript(f, script, startupAllowanceMs + (2 * providerBudgetMs) + exitProbeAllowanceMs);
    expect(result.timedOut).toBe(false);
    if (result.status !== 0) throw new Error(`provider timeout fixture failed: ${result.stderr || result.stdout}`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('failure=ArchctxClientError: RH_ARCHCTX_TIMEOUT: archctx capabilities timed out');
    expect(result.stdout).toContain('descendant_alive=false');
  });

  test('charges Node runtime selection to the caller deadline', async () => {
    const f = fixture();
    const slowNode = writeNodeStub(join(f.root, 'slow-node'), { version: '24.18.0', delayMs: 6_000 });
    const providerModule = join(import.meta.dir, '..', 'src', 'effects', 'architecture', 'archctx-provider.ts');
    const script = join(f.root, 'node-deadline.ts');
    writeFileSync(script, [
      `import { resolveCompatibleNodeRuntime } from ${JSON.stringify(providerModule)};`,
      `try {`,
      `  resolveCompatibleNodeRuntime({ PATH: '', REPO_HARNESS_NODE_BIN: ${JSON.stringify(slowNode)} }, () => [], { deadlineMs: Date.now() + 100 });`,
      `  process.exitCode = 2;`,
      `} catch (error) { console.log(String(error)); }`,
      '',
    ].join('\n'));
    const result = await runFixtureScript(f, script, 4_000);
    expect(result.timedOut).toBe(false);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('RH_ARCHCTX_TIMEOUT: architecture projection timeout before Node runtime selection');
    // A per-candidate timeout must still permit the next trusted candidate when
    // the caller has time left. Only the shared deadline ends selection.
    const node = resolveCompatibleNodeRuntime(process.env);
    const started = Date.now();
    expect(resolveCompatibleNodeRuntime({ PATH: '' }, () => [slowNode, node], { deadlineMs: started + 10_000 })).toBe(node);
    expect(Date.now() - started).toBeLessThanOrEqual(10_000);
  });

  test('the RH projection surface exposes no human document generation commands', () => {
    const command = buildArchitectureProjectionCommand();
    expect(command.commands.map(entry => entry.name())).toEqual(['policy', 'status', 'anchors']);
  });

  test('docs anchors runs read-only archctx docs anchors after the handshake and decodes its report', () => {
    const f = fixture();
    const calls: Array<readonly string[]> = [];
    const report = {
      schemaVersion: 'archcontext.docs-anchors/v2', profile: 'repo-harness/v1', codeFacts: { availability: 'ready' },
      summary: { nodes: 1, documents: 1, citations: 1, findings: 1, unchecked: 0, byKind: { 'line-moved': 0, 'line-out-of-range': 0, 'missing-path': 0, 'missing-symbol': 1, 'unknown-selector': 0 } },
      nodes: [{ nodeId: 'capability.test.core', documentPath: 'docs/architecture/modules/test/core.md', citationCount: 1,
        findings: [{ kind: 'missing-symbol', origin: { kind: 'document', path: 'docs/architecture/modules/test/core.md', line: 3 }, citation: { text: 'index.ts#gone', path: 'index.ts', symbol: 'gone' } }], unchecked: [] }],
    };
    const run = (data: unknown): RunArchctxProcess => (_binary, args) => {
      calls.push(args);
      return { status: 0, signal: null, stdout: JSON.stringify(args[0] === 'capabilities' ? capabilities() : { schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'docs.anchors', data }), stderr: '' };
    };
    const worktreeState = () => execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: f.repoRoot, encoding: 'utf8' });
    const before = worktreeState();
    expect(readArchitectureDocsAnchors(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: run(report) })).toEqual(report as never);
    expect(calls).toEqual([['capabilities', '--json'], ['docs', 'anchors', '--json']]);
    expect(worktreeState()).toBe(before);
    expect(() => readArchitectureDocsAnchors(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: run({ ...report, summary: { ...report.summary, findings: 0 } }) }))
      .toThrow('docs anchors report invalid');
    expect(() => readArchitectureDocsAnchors(f.repoRoot, { consumerRoot: f.consumerRoot, policy: { ...policy, provider: 'disabled' }, run: run(report) }))
      .toThrow('architecture projection provider is disabled');
  });

  test('resolves only the package-local exact version and never PATH', () => {
    const f = fixture();
    const resolved = resolvePackageLocalArchctx(f.consumerRoot);
    expect(resolved.binaryPath).toBe(realpathSync(f.binary));
    writeFileSync(join(f.consumerRoot, 'node_modules', 'archctx', 'package.json'), '{"name":"archctx","version":"0.3.0"}\n');
    expect(() => resolvePackageLocalArchctx(f.consumerRoot)).toThrow(`expected archctx@${ARCHCTX_REQUIRED_VERSION}`);
    // A fresh consumer root: the Bun resolver caches directory entries that it has already read.
    const empty = fixture();
    rmSync(join(empty.consumerRoot, 'node_modules', 'archctx'), { recursive: true });
    const missing = (() => { try { resolvePackageLocalArchctx(empty.consumerRoot); } catch (error) { return error; } })();
    expect(missing).toBeInstanceOf(ArchctxClientError);
    expect(missing).toMatchObject({ code: 'RH_ARCHCTX_PACKAGE_MISSING', action: 'update-repo-harness' });
  });

  test('resolves a hoisted package from an installed repo-harness package root', () => {
    const f = fixture();
    const installedHarnessRoot = join(f.consumerRoot, 'node_modules', 'repo-harness');
    mkdirSync(installedHarnessRoot, { recursive: true });
    expect(resolvePackageLocalArchctx(installedHarnessRoot).binaryPath).toBe(realpathSync(f.binary));
  });

  test.each(['0.0.1', ARCHCTX_REQUIRED_VERSION])('runtime provider is not overridden by target archctx@%s', (version) => {
    const f = fixture();
    const repoBinary = vendorArchctx(f.repoRoot, version);
    const before = readFileSync(join(f.repoRoot, 'node_modules', 'archctx', 'package.json'), 'utf8');
    const calls: string[] = [];
    const handshake = archctxCapabilities(f.repoRoot, {
      policy,
      run: (binary) => {
        calls.push(binary);
        return { status: 0, signal: null, stdout: JSON.stringify(capabilities()), stderr: '' };
      },
    });
    expect(handshake.resolved.packageRoot).toBe(realpathSync(join(import.meta.dir, '..', 'node_modules', 'archctx')));
    expect(handshake.resolved.binaryPath).not.toBe(realpathSync(repoBinary));
    expect(calls).toEqual([handshake.resolved.binaryPath]);
    expect(handshake.resolved.version).toBe(ARCHCTX_REQUIRED_VERSION);
    expect(readFileSync(join(f.repoRoot, 'node_modules', 'archctx', 'package.json'), 'utf8')).toBe(before);
  });

  test('fails closed on a mismatching runtime provider even when the target has a valid copy', () => {
    const f = fixture();
    vendorArchctx(f.repoRoot, ARCHCTX_REQUIRED_VERSION);
    vendorArchctx(f.consumerRoot, '0.0.1');
    expect(() => archctxCapabilities(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: () => ({ status: 0, signal: null, stdout: JSON.stringify(capabilities()), stderr: '' }) }))
      .toThrow(`expected archctx@${ARCHCTX_REQUIRED_VERSION}, got archctx@0.0.1 (resolved from consumer root ${f.consumerRoot})`);
  });

  test('status CLI uses its runtime provider for a repository with stale local archctx', () => {
    const f = fixture();
    vendorArchctx(f.repoRoot, '0.0.1');
    const home = join(f.root, 'home');
    mkdirSync(join(home, '.repo-harness'), { recursive: true });
    writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({
      architecture: { projection_provider: 'archctx' },
    }));
    recordPluginSelection({ HOME: home });
    const output = execFileSync(process.execPath, [
      join(import.meta.dir, '..', 'src', 'cli', 'index.ts'), 'arch', 'projection', 'status', '--json',
    ], { cwd: f.repoRoot, env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 10_000 });
    const readiness = JSON.parse(output);
    expect(readiness.projectionProvider.state).toBe('ready');
    expect(readiness.codeFacts.state).toBe('index-missing');
    expect(readiness.projectionProvider.version).toBe(ARCHCTX_REQUIRED_VERSION);
    expect(readiness.projectionProvider.binaryPath).toBe(resolvePackageLocalArchctx(join(import.meta.dir, '..')).binaryPath);
    expect(JSON.parse(readFileSync(join(f.repoRoot, 'node_modules', 'archctx', 'package.json'), 'utf8')).version).toBe('0.0.1');
    // The status field is the managed invocation and must run as given.
    const [node, archctx] = readiness.projectionProvider.command;
    expect(readiness.projectionProvider.command).toEqual([readiness.projectionProvider.nodePath, readiness.projectionProvider.binaryPath]);
    const handshake = JSON.parse(execFileSync(node, [archctx, 'capabilities', '--json'], { cwd: f.repoRoot, encoding: 'utf8', timeout: 10_000 }));
    expect(handshake.package.version).toBe(ARCHCTX_REQUIRED_VERSION);
    // Code facts must be ready before the model adoption step becomes the next action.
    expect(readiness.next).toBe('rh arch index seed');
  });

  test('fails closed when the provider reports another package version', () => {
    const f = fixture();
    expect(() => archctxCapabilities(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: () => ({ status: 0, signal: null, stdout: JSON.stringify(capabilities('0.6.2')), stderr: '' }) }))
      .toThrow(`expected archctx@${ARCHCTX_REQUIRED_VERSION}, got archctx@0.6.2`);
  });

  test('resolves from the running CLI package root when the target repo vendors no archctx', () => {
    const f = fixture();
    const handshake = archctxCapabilities(f.repoRoot, { policy, run: () => ({ status: 0, signal: null, stdout: JSON.stringify(capabilities()), stderr: '' }) });
    expect(handshake.resolved.version).toBe(ARCHCTX_REQUIRED_VERSION);
    expect(handshake.resolved.packageRoot).toBe(realpathSync(join(import.meta.dir, '..', 'node_modules', 'archctx')));
  });

  test('disabled readiness performs zero subprocess calls', () => {
    const f = fixture();
    const calls: Array<{ binary: string; args: readonly string[] }> = [];
    const readiness = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { consumerRoot: f.consumerRoot, policy: { ...policy, provider: 'disabled' }, run: runner(calls) });
    expect(readiness.projectionProvider.state).toBe('disabled');
    expect(calls).toHaveLength(0);
  });

  test('reports a partial model that lacks manifest and product authority', () => {
    const f = fixture();
    const calls: Array<{ binary: string; args: readonly string[] }> = [];
    // Readiness now resolves the Node runtime for its command field. A fixed fake
    // runtime keeps the result independent of the Node on the test machine.
    const fakeBin = join(f.root, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    const node = writeNodeStub(join(fakeBin, 'node'), { version: '24.1.0' });
    const readiness = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, {
      consumerRoot: f.consumerRoot,
      policy,
      env: { PATH: fakeBin },
      trustedNodeCandidateSource: () => [],
      run: runner(calls),
    });
    expect(readiness.projectionProvider.state).toBe('ready');
    expect(readiness.codeFacts.state).toBe('index-missing');
    expect(readiness.projectionProvider.command).toEqual([realpathSync(node), resolvePackageLocalArchctx(f.consumerRoot).binaryPath]);
    expect(readiness.modelAuthority.ready).toBe(false);
    expect(readiness.next).toBe('rh arch index seed');
  });

  test('keeps the adoption step until the capability loader accepts the model', () => {
    const f = fixture();
    copyFileSync(join(import.meta.dir, '..', '.archcontext', 'manifest.yaml'), join(f.repoRoot, '.archcontext', 'manifest.yaml'));
    writeFileSync(join(f.repoRoot, '.archcontext', 'product.yaml'), 'name: fixture\n');
    const nodes = join(f.repoRoot, '.archcontext', 'model', 'nodes');
    const inspect = () => inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { policy: { ...policy, provider: 'disabled' } });
    // A valid manifest and capability export leave no adoption step.
    expect(inspect().next).toBeNull();
    // An uncommitted node deletion is a worktree precondition fault, not an unadopted model.
    rmSync(join(nodes, 'capability.test.core.yaml'));
    expect(inspect()).toMatchObject({ projectionProvider: { state: 'error' } });
    expect(inspect().projectionProvider.reason).toContain('AC_PRECONDITION_FAILED');
    // Empty nodes directory after the deletion is committed.
    execFileSync('git', ['add', '-A'], { cwd: f.repoRoot });
    execFileSync('git', ['commit', '-q', '-m', 'remove nodes'], { cwd: f.repoRoot });
    expect(inspect().next).toContain('Adopt ArchContext in a repository');
    // Only the sample node that `archctx init` writes; it has no responsibilities.
    writeFileSync(join(nodes, 'capability.architecture.context.yaml'), [
      'id: "capability.architecture.context"',
      'kind: "capability"',
      'name: "Architecture Context"',
      'schemaVersion: "archcontext.node/v2"',
      'status: "active"',
      'summary: "Keeps product and architecture intent available to coding agents."',
      '',
    ].join('\n'));
    expect(inspect().next).toContain('Adopt ArchContext in a repository');
  });

  test('fails closed when neither PATH nor the trusted candidates carry a compatible Node runtime', () => {
    const f = fixture();
    const fakeBin = join(f.root, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    writeNodeStub(join(fakeBin, 'node'), { version: '22.21.0' });
    const pathOnlyEnv: NodeJS.ProcessEnv = { ...process.env, PATH: fakeBin };
    // An exported runtime authority must not rescue this failure mode.
    delete pathOnlyEnv.REPO_HARNESS_NODE_BIN;
    const readiness = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, {
      consumerRoot: f.consumerRoot,
      policy,
      env: pathOnlyEnv,
      trustedNodeCandidateSource: () => [],
    });
    expect(readiness.projectionProvider.state).toBe('error');
    expect(readiness.projectionProvider.reason).toContain(`requires Node ${ARCHCONTEXT_NODE_RANGE}`);
    expect(readiness.projectionProvider.reason).toContain('trusted candidates ((none))');
  });

  test('a disabled provider still reports a missing Node runtime when it reads the model', () => {
    const f = fixture();
    copyFileSync(join(import.meta.dir, '..', '.archcontext', 'manifest.yaml'), join(f.repoRoot, '.archcontext', 'manifest.yaml'));
    writeFileSync(join(f.repoRoot, '.archcontext', 'product.yaml'), 'name: fixture\n');
    const fakeBin = join(f.root, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    writeNodeStub(join(fakeBin, 'node'), { version: '22.21.0' });
    const pathOnlyEnv: NodeJS.ProcessEnv = { ...process.env, PATH: fakeBin };
    delete pathOnlyEnv.REPO_HARNESS_NODE_BIN;
    const readiness = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, {
      consumerRoot: f.consumerRoot,
      policy: { ...policy, provider: 'disabled' },
      env: pathOnlyEnv,
      trustedNodeCandidateSource: () => [],
    });
    // Model reads need archctx even when projection is disabled; the runtime fault is not hidden as "not adopted".
    expect(readiness.projectionProvider).toMatchObject({ provider: 'disabled', state: 'error' });
    expect(readiness.projectionProvider.reason).toContain(`requires Node ${ARCHCONTEXT_NODE_RANGE}`);
  });

  test('enumerates fixed system paths then sorted nvm versions in the shared trusted-candidate scan', () => {
    const f = fixture();
    const home = join(f.root, 'home');
    const nvmRoot = join(home, '.nvm', 'versions', 'node');
    for (const version of ['v20.11.0', 'v24.18.0']) {
      mkdirSync(join(nvmRoot, version, 'bin'), { recursive: true });
      writeNodeStub(join(nvmRoot, version, 'bin', 'node'), { version: version.replace(/^v/, '') });
    }
    const candidates = trustedNodeCandidates(home);
    expect(candidates.slice(0, 3)).toEqual(['/usr/bin/node', '/usr/local/bin/node', '/opt/homebrew/bin/node']);
    expect(candidates.filter((candidate) => candidate.startsWith(home))).toEqual([
      join(home, '.local', 'bin', 'node'),
      join(nvmRoot, 'v20.11.0', 'bin', 'node'),
      join(nvmRoot, 'v24.18.0', 'bin', 'node'),
    ]);
  });

  test('enumerates versioned Homebrew keg symlinks after home-scoped candidates in numeric order', () => {
    if (process.platform === 'win32') return;
    const f = fixture();
    const home = join(f.root, 'home');
    const nvmNode = join(home, '.nvm', 'versions', 'node', 'v20.11.0', 'bin', 'node');
    mkdirSync(join(nvmNode, '..'), { recursive: true });
    const prefix = join(f.root, 'homebrew');
    mkdirSync(join(prefix, 'opt'), { recursive: true });
    for (const name of ['node@24', 'node@20', 'node', 'node@24-old', 'nodejs@24']) {
      const kegRoot = join(prefix, 'Cellar', name, 'test-version');
      mkdirSync(join(kegRoot, 'bin'), { recursive: true });
      writeNodeStub(join(kegRoot, 'bin', 'node'), { version: name === 'node@20' ? '20.11.0' : '24.21.0' });
      symlinkSync(kegRoot, join(prefix, 'opt', name));
    }
    const candidates = trustedNodeCandidates(home, [prefix]);
    expect(candidates.slice(3, 7)).toEqual([
      join(home, '.local', 'bin', 'node'),
      nvmNode,
      join(prefix, 'opt', 'node@20', 'bin', 'node'),
      join(prefix, 'opt', 'node@24', 'bin', 'node'),
    ]);
    expect(candidates.filter((candidate) => candidate.startsWith(`${prefix}${sep}`))).toEqual([
      join(prefix, 'opt', 'node@20', 'bin', 'node'),
      join(prefix, 'opt', 'node@24', 'bin', 'node'),
    ]);
  });

  test('resolves a scrubbed-env Node runtime through a Homebrew keg real path', () => {
    if (process.platform === 'win32') return;
    const f = fixture();
    const fakeBin = join(f.root, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    // Above the archctx Node range, so the incompatible PATH runtime must defer to a keg.
    writeNodeStub(join(fakeBin, 'node'), { version: '27.10.0' });
    const prefix = join(f.root, 'homebrew');
    mkdirSync(join(prefix, 'opt'), { recursive: true });
    for (const major of [20, 24]) {
      const kegRoot = join(prefix, 'Cellar', `node@${major}`, `${major}.21.0`);
      mkdirSync(join(kegRoot, 'bin'), { recursive: true });
      writeNodeStub(join(kegRoot, 'bin', 'node'), { version: `${major}.21.0` });
      symlinkSync(kegRoot, join(prefix, 'opt', `node@${major}`));
    }
    const home = join(f.root, 'home');
    const scrubbedEnv: NodeJS.ProcessEnv = { PATH: fakeBin, HOME: home };
    const scoped = () => trustedNodeCandidates(home, [prefix])
      .filter((candidate) => candidate.startsWith(`${f.root}${sep}`));
    expect(resolveCompatibleNodeRuntime(scrubbedEnv, scoped))
      .toBe(realpathSync(join(prefix, 'opt', 'node@24', 'bin', 'node')));
  });

  test('resolves a scrubbed-env Node runtime through the shared nvm scan when PATH has none', () => {
    const f = fixture();
    const fakeBin = join(f.root, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    writeNodeStub(join(fakeBin, 'node'), { version: '22.21.0' });
    const home = join(f.root, 'home');
    const nvmRoot = join(home, '.nvm', 'versions', 'node');
    for (const version of ['v20.11.0', 'v22.22.0', 'v24.18.0']) {
      mkdirSync(join(nvmRoot, version, 'bin'), { recursive: true });
      writeNodeStub(join(nvmRoot, version, 'bin', 'node'), { version: version.slice(1) });
    }
    // The scrubbed bounded-verifier shape: REPO_HARNESS_NODE_BIN stripped whole.
    const scrubbedEnv: NodeJS.ProcessEnv = { PATH: fakeBin, HOME: home };
    const scoped = () => trustedNodeCandidates(home).filter((candidate) => candidate.startsWith(`${home}${sep}`));
    expect(resolveCompatibleNodeRuntime(scrubbedEnv, scoped))
      .toBe(realpathSync(join(nvmRoot, 'v22.22.0', 'bin', 'node')));
  });

  test('applies the archctx Node range to trusted candidates and reports every scanned source', () => {
    const f = fixture();
    const fakeBin = join(f.root, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    writeNodeStub(join(fakeBin, 'node'), { version: '22.21.0' });
    const home = join(f.root, 'home');
    const nvmRoot = join(home, '.nvm', 'versions', 'node');
    mkdirSync(join(nvmRoot, 'v20.11.0', 'bin'), { recursive: true });
    const staleNode = join(nvmRoot, 'v20.11.0', 'bin', 'node');
    writeNodeStub(staleNode, { version: '20.11.0' });
    const scrubbedEnv: NodeJS.ProcessEnv = { PATH: fakeBin, HOME: home };
    const scoped = () => trustedNodeCandidates(home).filter((candidate) => candidate.startsWith(`${home}${sep}`));
    expect(() => resolveCompatibleNodeRuntime(scrubbedEnv, scoped)).toThrow(`requires Node ${ARCHCONTEXT_NODE_RANGE}`);
    expect(() => resolveCompatibleNodeRuntime(scrubbedEnv, scoped)).toThrow(/REPO_HARNESS_NODE_BIN \(unset\)/);
    expect(() => resolveCompatibleNodeRuntime(scrubbedEnv, scoped)).toThrow(new RegExp(`PATH \\(${escapeRegExp(fakeBin)}\\)`));
    expect(() => resolveCompatibleNodeRuntime(scrubbedEnv, scoped)).toThrow(new RegExp(`trusted candidates \\(${escapeRegExp(join(home, '.local', 'bin', 'node'))}, ${escapeRegExp(staleNode)}\\)`));
  });

  test('rejects Node 22.21 and uses the protected helper exact Node 22.22 authority without widening PATH', () => {
    const f = fixture();
    const fakeBin = join(f.root, 'protected-node');
    mkdirSync(fakeBin, { recursive: true });
    const staleNode = writeNodeStub(join(fakeBin, 'node-22.21'), { version: '22.21.0' });
    expect(() => resolveCompatibleNodeRuntime({ PATH: '/usr/bin:/bin', REPO_HARNESS_NODE_BIN: staleNode }))
      .toThrow(`must satisfy Node ${ARCHCONTEXT_NODE_RANGE}`);
    const node = writeNodeStub(join(fakeBin, 'node-22.22'), { version: '22.22.0' });
    expect(resolveCompatibleNodeRuntime({ PATH: '/usr/bin:/bin', REPO_HARNESS_NODE_BIN: node })).toBe(realpathSync(node));
    expect(() => resolveCompatibleNodeRuntime({ PATH: '/usr/bin:/bin', REPO_HARNESS_NODE_BIN: 'node' })).toThrow('must be an absolute path');
  });

  // Windows sets no execute bit on a regular file, so a POSIX bit test refuses a real node.exe.
  test('the explicit Node pin accepts a Windows runtime file without a POSIX execute bit', () => {
    const pin = unexecutableNodeFile();
    const input = { range: ARCHCONTEXT_NODE_RANGE, explicit: pin, candidates: [] as string[], versionOf: () => '24.1.0' };
    expect(selectCompatibleNode({ ...input, platform: 'win32' }))
      .toEqual({ status: 'selected', path: realpathSync(pin) });
    expect(selectCompatibleNode({ ...input, platform: 'darwin' }))
      .toEqual({ status: 'explicit-rejected', reason: 'not-executable' });
  });

  test('the trusted Node candidates accept a Windows runtime file without a POSIX execute bit', () => {
    const candidate = unexecutableNodeFile();
    const input = { range: ARCHCONTEXT_NODE_RANGE, candidates: [candidate], versionOf: () => '24.1.0' };
    expect(selectCompatibleNode({ ...input, platform: 'win32' }))
      .toEqual({ status: 'selected', path: realpathSync(candidate) });
    expect(selectCompatibleNode({ ...input, platform: 'darwin' })).toEqual({ status: 'not-found' });
  });

  test('resolves a Windows install.ps1 bootstrapped Node in newest-semver order without POSIX execute bits', () => {
    const f = fixture();
    const home = join(f.root, 'win-home');
    const bootstrapRoot = join(home, '.repo-harness', 'runtime', 'node');
    const writeFakeNodeExe = (path: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'fake-node-exe', { mode: 0o644 });
      return path;
    };
    const v9 = writeFakeNodeExe(join(bootstrapRoot, 'v24.9.0', 'node.exe'));
    const v18 = writeFakeNodeExe(join(bootstrapRoot, 'v24.18.0', 'node.exe'));
    const v23 = writeFakeNodeExe(join(bootstrapRoot, 'v24.23.0', 'node.exe'));
    writeFakeNodeExe(join(bootstrapRoot, '.staging-abc', 'node.exe'));
    if (process.platform !== 'win32') {
      const symlinkTarget = join(f.root, 'outside-node');
      writeFakeNodeExe(join(symlinkTarget, 'node.exe'));
      symlinkSync(symlinkTarget, join(bootstrapRoot, 'v25.0.0'));
    }

    expect(windowsArchitectureNodeCandidates(home, { ProgramFiles: '', LOCALAPPDATA: '' }, 'darwin')).toEqual([]);
    expect(windowsArchitectureNodeCandidates(home, { ProgramFiles: '', LOCALAPPDATA: '' }, 'win32')).toEqual([v23, v18, v9]);

    const versions = new Map<string, string>([
      [realpathSync(v23), '24.23.0'],
      [realpathSync(v18), '24.18.0'],
      [realpathSync(v9), '24.9.0'],
    ]);
    expect(resolveCompatibleNodeRuntime(
      { PATH: '', USERPROFILE: home, ProgramFiles: '', LOCALAPPDATA: '' },
      undefined,
      { platform: 'win32', versionOf: (candidate) => versions.get(candidate) ?? null },
    )).toBe(realpathSync(v23));

    // When the newest bootstrapped version is incompatible, selection falls through to the next compatible version.
    versions.set(realpathSync(v23), '27.0.0');
    expect(resolveCompatibleNodeRuntime(
      { PATH: '', USERPROFILE: home, ProgramFiles: '', LOCALAPPDATA: '' },
      undefined,
      { platform: 'win32', versionOf: (candidate) => versions.get(candidate) ?? null },
    )).toBe(realpathSync(v18));
  });

  test('honors REPO_HARNESS_HOME, standard Windows Node directories, and case-insensitive Windows Path precedence', () => {
    const f = fixture();
    const home = join(f.root, 'win-home');
    const customHarnessHome = join(f.root, 'custom-rh');
    const programFiles = join(f.root, 'ProgramFiles');
    const localAppData = join(f.root, 'LocalAppData');
    const pathBin = join(f.root, 'path-bin');
    const writeFakeNodeExe = (path: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'fake-node-exe', { mode: 0o644 });
      return path;
    };
    const customBootstrapped = writeFakeNodeExe(join(customHarnessHome, 'runtime', 'node', 'v24.23.0', 'node.exe'));
    const programFilesNode = writeFakeNodeExe(join(programFiles, 'nodejs', 'node.exe'));
    const localAppDataNode = writeFakeNodeExe(join(localAppData, 'Programs', 'nodejs', 'node.exe'));
    const pathNode = writeFakeNodeExe(join(pathBin, 'node.exe'));

    expect(resolveCompatibleNodeRuntime(
      { PATH: '', USERPROFILE: home, REPO_HARNESS_HOME: customHarnessHome, ProgramFiles: programFiles, LOCALAPPDATA: localAppData },
      undefined,
      { platform: 'win32', versionOf: () => '24.23.0' },
    )).toBe(realpathSync(customBootstrapped));

    expect(resolveCompatibleNodeRuntime(
      { PATH: '', USERPROFILE: home, ProgramFiles: programFiles, LOCALAPPDATA: localAppData },
      undefined,
      { platform: 'win32', versionOf: (candidate) => (candidate === realpathSync(programFilesNode) ? '20.11.0' : '24.23.0') },
    )).toBe(realpathSync(localAppDataNode));

    // Compatible Node on case-insensitive Windows Path outranks bootstrapped and standard locations.
    expect(resolveCompatibleNodeRuntime(
      { Path: `${join(f.root, 'missing')};${pathBin}`, PATHEXT: '.exe;.cmd', USERPROFILE: home, REPO_HARNESS_HOME: customHarnessHome, ProgramFiles: '', LOCALAPPDATA: '' },
      undefined,
      { platform: 'win32', versionOf: (candidate) => (realpathSync(candidate) === realpathSync(pathNode) ? '24.20.0' : '24.23.0') },
    )).toBe(realpathSync(pathNode));
  });

  test('reports an actionable Windows install fix when no compatible Node runtime is found', () => {
    const f = fixture();
    const home = join(f.root, 'empty-win-home');
    mkdirSync(home, { recursive: true });
    expect(() => resolveCompatibleNodeRuntime(
      { PATH: '', USERPROFILE: home, ProgramFiles: '', LOCALAPPDATA: '' },
      undefined,
      { platform: 'win32', versionOf: () => null },
    )).toThrow(/requires Node >=22\.22 <27[\s\S]*install\.ps1[\s\S]*winget install OpenJS\.NodeJS\.LTS[\s\S]*REPO_HARNESS_NODE_BIN/);
  });

  test('reads the expected snapshot from archctx projection snapshot without a handshake', () => {
    const f = fixture();
    const calls: Array<{ binary: string; args: readonly string[] }> = [];
    expect(readArchitectureProjectionSnapshot(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: runner(calls) })).toEqual(expectedSnapshot);
    expect(calls).toEqual([{ binary: realpathSync(f.binary), args: ['projection', 'snapshot', '--json'] }]);
  });

  test('a snapshot error envelope throws its typed code, action and reason', () => {
    const f = fixture();
    const failure = failureEnvelope('projection.snapshot', knownFailure('AC_REPO_NOT_FOUND', 'git-worktree-required'));
    const run: RunArchctxProcess = () => ({ status: 1, signal: null, stdout: JSON.stringify(failure), stderr: '' });
    let error: unknown;
    try { readArchitectureProjectionSnapshot(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run }); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(ArchctxClientError);
    expect(error).toMatchObject({ code: 'AC_REPO_NOT_FOUND', action: failure.error.action, reasonCode: 'git-worktree-required' });
  });

  test('a malformed snapshot fails closed with a typed error', () => {
    const f = fixture();
    const { worktreeDigest: _digest, ...missingDigest } = expectedSnapshot;
    const malformed: unknown[] = [
      { ...snapshotEnvelope(), requestId: 'projection.run' },
      { ...snapshotEnvelope(), data: {} },
      { ...snapshotEnvelope(), data: { expected: expectedSnapshot, extra: true } },
      snapshotEnvelope(missingDigest as ProjectionExpectedSnapshotV1),
      snapshotEnvelope({ ...expectedSnapshot, extra: 'x' } as ProjectionExpectedSnapshotV1),
      snapshotEnvelope({ ...expectedSnapshot, repositoryId: '' }),
      snapshotEnvelope({ ...expectedSnapshot, headSha: 'a'.repeat(39) }),
      snapshotEnvelope({ ...expectedSnapshot, headSha: 'A'.repeat(40) }),
      snapshotEnvelope({ ...expectedSnapshot, worktreeDigest: 'a'.repeat(64) as ProjectionExpectedSnapshotV1['worktreeDigest'] }),
    ];
    for (const envelope of malformed) {
      const run: RunArchctxProcess = () => ({ status: 0, signal: null, stdout: JSON.stringify(envelope), stderr: '' });
      let error: unknown;
      try { readArchitectureProjectionSnapshot(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run }); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(ArchctxClientError);
      expect(error).toMatchObject({ code: 'RH_ARCHCTX_SNAPSHOT_INVALID', action: 'update-repo-harness', reasonCode: 'projection-snapshot-invalid' });
    }
  });

  test('the installed contract and package-local provider share the pinned version; historical receipts are not current acceptance', () => {
    const manifest=JSON.parse(readFileSync(join(import.meta.dir,'..','package.json'),'utf8'));
    expect(manifest.devDependencies?.['archctx-contracts']).toBeUndefined();
    expect(manifest.dependencies?.['archctx-contracts']).toBe(ARCHCTX_REQUIRED_VERSION);
    expect(manifest.scripts?.['check:archctx-integration']).toBe('bun scripts/axr5-archctx-clean-room.ts');
    const installed=JSON.parse(readFileSync(join(import.meta.dir,'..','node_modules','archctx-contracts','package.json'),'utf8'));
    expect(installed.version).toBe(ARCHCTX_REQUIRED_VERSION);
    const actualSchema=JSON.parse(readFileSync(join(import.meta.dir,'..','node_modules','archctx-contracts','schemas','repo','architecture-node.schema.json'),'utf8'));
    expect(actualSchema.properties.schemaVersion.const).toBe('archcontext.node/v2');
  });

});

describe('ArchContext managed package checks and typed error envelopes', () => {
  test('managed package check finds a hoisted Bun global install and reports missing when removed', () => {
    const f = fixture();
    const bunRoot = join(f.root, '.bun');
    const globalRoot = join(bunRoot, 'install', 'global');
    const harnessRoot = join(globalRoot, 'node_modules', 'repo-harness');
    mkdirSync(harnessRoot, { recursive: true });
    writeFileSync(join(harnessRoot, 'package.json'), JSON.stringify({ dependencies: { archctx: ARCHCTX_REQUIRED_VERSION, 'archctx-contracts': '1.0.0' } }));
    const selectedRoot = join(globalRoot, 'node_modules', 'archctx');
    const nestedRoot = join(harnessRoot, 'node_modules', 'archctx');
    const sourceRoot = join(f.consumerRoot, 'node_modules', 'archctx');
    const { packageName: grammarPkg, version: grammarVersion } = productVersionManifest().runtime.codeFacts.grammars;
    const manifest = JSON.parse(readFileSync(join(sourceRoot, 'package.json'), 'utf8'));
    manifest.dependencies = { [grammarPkg]: grammarVersion };
    writeFileSync(join(sourceRoot, 'package.json'), JSON.stringify(manifest));
    writeFileSync(f.binary, `console.log(JSON.stringify(${JSON.stringify(capabilities())}));`);
    for (const [name, version] of [['archctx-contracts', '1.0.0'], [grammarPkg, grammarVersion]] as const) {
      const root = join(globalRoot, 'node_modules', name);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name, version }));
    }
    cpSync(sourceRoot, selectedRoot, { recursive: true });
    cpSync(selectedRoot, nestedRoot, { recursive: true });
    expect(createRequire(join(harnessRoot, 'package.json')).resolve('archctx/package.json')).toBe(join(nestedRoot, 'package.json'));
    rmSync(nestedRoot, { recursive: true });
    const env = { ...process.env, BUN_INSTALL: bunRoot };
    const ready = ARCHITECTURE_SETUP_PROVIDER.readManagedPackages(harnessRoot, f.repoRoot, env);
    expect(ready.status).toBe('ready');
    if (ready.status === 'ready') expect(ready.versions).toContain(`${grammarPkg}@${grammarVersion}`);
    writeFileSync(join(globalRoot, 'node_modules', grammarPkg, 'package.json'), JSON.stringify({ name: grammarPkg, version: '0.0.0' }));
    expect(ARCHITECTURE_SETUP_PROVIDER.readManagedPackages(harnessRoot, f.repoRoot, env)).toMatchObject({
      status: 'package-mismatch',
      detail: expect.stringContaining('archctx grammar package mismatch'),
    });
    writeFileSync(join(globalRoot, 'node_modules', grammarPkg, 'package.json'), JSON.stringify({ name: grammarPkg, version: grammarVersion }));
    rmSync(selectedRoot, { recursive: true });
    expect(ARCHITECTURE_SETUP_PROVIDER.readManagedPackages(harnessRoot, f.repoRoot, env).status).toBe('package-mismatch');
  });

  test('live provider failure preserves typed provider message beyond diagnostic truncation', () => {
    const f = fixture();
    const calls: string[][] = [];
    const run: RunArchctxProcess = (_binary, args) => {
      calls.push([...args]);
      return { status: args[0] === 'capabilities' ? 0 : 1, signal: null, stderr: 'short stderr', stdout: JSON.stringify(args[0] === 'capabilities' ? capabilities() : {
        schemaVersion: 'archcontext.envelope/v1', ok: false, requestId: 'projection',
        error: { ...errorEnvelope('projection', 'AC_RUNTIME_VERSION_UNSUPPORTED', 'x'.repeat(400) + ' runtime 0.2.3 requires replacement').error },
      }) };
    };
    let message = '';
    try { new ArchctxClient(f.repoRoot, ARCHCTX_REQUIRED_VERSION, { consumerRoot: f.consumerRoot, policy, run }).data(['validate', '--json'], 30_000); }
    catch (error) { message = (error as Error).message; }
    expect(message).toContain('runtime 0.2.3 requires replacement');
    expect(message).not.toContain('daemon upgrade');
    expect(calls.map((args) => args[0])).toEqual(['validate']);
  });

  test('untyped stderr and wrong envelope schemas never produce a reset recommendation', () => {
    const f = fixture();
    for (const schemaVersion of ['unknown', 'archcontext.envelope/v1']) {
      const run: RunArchctxProcess = (_binary, args) => ({ status: args[0] === 'capabilities' ? 0 : 1, signal: null,
        stdout: JSON.stringify(args[0] === 'capabilities' ? capabilities() : { schemaVersion, ok: false, error: { code: 'AC_RUNTIME_VERSION_UNSUPPORTED', action: 'unknown', message: 'not authority' } }),
        stderr: 'AC_RUNTIME_VERSION_UNSUPPORTED' });
      expect(() => new ArchctxClient(f.repoRoot, ARCHCTX_REQUIRED_VERSION, { consumerRoot: f.consumerRoot, policy, run }).data(['validate', '--json'], 30_000))
        .toThrow('invalid envelope');
    }
  });
});


describe('runArchctxIndexSeed and worktree/store I2 boundaries', () => {
  test('runArchctxIndexSeed validates git root, strips git discovery env, enforces requestId, and decodes index.seed', () => {
    const f = fixture({ git: true });
    const calls: Array<{ cwd: string; args: readonly string[]; gitDir: string | undefined }> = [];
    const runSeedOk: RunArchctxProcess = (_binary, args, opts) => {
      calls.push({ cwd: opts.cwd, args, gitDir: opts.env.GIT_DIR });
      return {
        status: 0,
        signal: null,
        stderr: '',
        stdout: JSON.stringify({
          schemaVersion: 'archcontext.envelope/v1',
          ok: true,
          requestId: 'index.seed',
          data: {
            schemaVersion: 'archcontext.index-seed/v1',
            mode: 'primary-refresh',
            worktreeRole: 'primary',
            seededFromBase: false,
            hardlinkedFiles: 0,
            copiedFiles: 0,
            elapsedMs: 12,
          },
        }),
      };
    };
    const result = runArchctxIndexSeed(f.repoRoot, {
      consumerRoot: f.consumerRoot,
      policy,
      timeoutMs: 15_000,
      env: { ...process.env, GIT_DIR: join(f.repoRoot, '.git'), GIT_WORK_TREE: f.repoRoot },
      run: runSeedOk,
    });
    expect(result).toMatchObject({ schemaVersion: 'archcontext.index-seed/v1', mode: 'primary-refresh', worktreeRole: 'primary' });
    expect(calls).toEqual([{ cwd: realpathSync(f.repoRoot), args: ['index', 'seed', '--timeout-ms', '15000', '--json'], gitDir: undefined }]);
    expect(existsSync(join(f.repoRoot, '.codegraph'))).toBe(false);

    const mustNotRun: RunArchctxProcess = () => { throw new Error('provider must not run on invalid root or disabled policy'); };
    expect(() => runArchctxIndexSeed(f.repoRoot, {
      consumerRoot: f.consumerRoot,
      policy: { ...policy, provider: 'disabled' },
      run: mustNotRun,
    })).toThrow('disabled');

    const spaced = join(f.root, 'project ');
    mkdirSync(spaced, { recursive: true });
    expect(() => runArchctxIndexSeed(spaced, { consumerRoot: f.consumerRoot, policy, run: mustNotRun })).toThrow('whitespace');

    const nonGit = join(f.root, 'plain');
    mkdirSync(nonGit, { recursive: true });
    expect(() => runArchctxIndexSeed(nonGit, { consumerRoot: f.consumerRoot, policy, run: mustNotRun })).toThrow('git rev-parse --show-toplevel failed');

    const wrongIdRun: RunArchctxProcess = () => ({
      status: 0,
      signal: null,
      stderr: '',
      stdout: JSON.stringify({
        schemaVersion: 'archcontext.envelope/v1',
        ok: true,
        requestId: 'sync',
        data: { schemaVersion: 'archcontext.index-seed/v1', mode: 'worktree-seed', worktreeRole: 'linked', seededFromBase: true, hardlinkedFiles: 0, copiedFiles: 0, elapsedMs: 5 },
      }),
    });
    expect(() => runArchctxIndexSeed(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: wrongIdRun })).toThrow('unexpected requestId');
  });

  test('assertSafeArchctxRepoRoot refuses conflicting inherited GIT_DIR/GIT_WORK_TREE across real checkouts and non-Git dirs', () => {
    const f = fixture({ git: false });
    const repoA = join(f.root, 'repo-a');
    const repoB = join(f.root, 'repo-b');
    const nonGit = join(f.root, 'non-git');
    for (const repo of [repoA, repoB]) {
      mkdirSync(join(repo, 'src'), { recursive: true });
      execFileSync('git', ['-C', repo, 'init', '-q']);
      writeFileSync(join(repo, 'README.md'), 'ok\n');
      execFileSync('git', ['-C', repo, 'add', 'README.md']);
      execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
    }
    mkdirSync(nonGit, { recursive: true });

    const crossEnv = {
      ...process.env,
      GIT_DIR: join(repoB, '.git'),
      GIT_WORK_TREE: repoB,
    };
    expect(() => assertSafeArchctxRepoRoot(repoA, crossEnv, 'refactor decide')).toThrow('ambiguous Git repository root');
    expect(() => assertSafeArchctxRepoRoot(nonGit, crossEnv, 'refactor decide')).toThrow('ambiguous Git repository root');
    expect(() => assertSafeArchctxRepoRoot(join(repoA, 'src'), { ...process.env, GIT_CEILING_DIRECTORIES: repoA }, 'refactor decide'))
      .toThrow('git rev-parse --show-toplevel failed');
    expect(assertSafeArchctxRepoRoot(repoA, { ...process.env, GIT_DIR: join(repoA, '.git'), GIT_WORK_TREE: repoA }, 'refactor decide'))
      .toBe(realpathSync(repoA));
    expect(sanitizeGitDiscoveryEnv({
      git_dir: '/other/.git',
      Git_Work_Tree: '/other',
      git_common_dir: '/other/.git',
      gIt_InDeX_fIlE: '/other/.git/index',
      git_object_directory: '/other/.git/objects',
      git_alternate_object_directories: '/other/obj',
      git_ceiling_directories: '/other',
      KEEP: '1',
    }, 'win32')).toEqual({ KEEP: '1' });
    expect(sanitizeGitDiscoveryEnv({ GIT_DIR: '/other/.git', git_dir: '/keep', KEEP: '1' }, 'linux')).toEqual({
      git_dir: '/keep',
      KEEP: '1',
    });
    if (process.platform === 'win32') {
      const mixedCaseCrossEnv = {
        ...process.env,
        git_dir: join(repoB, '.git'),
        Git_Work_Tree: repoB,
      };
      expect(() => assertSafeArchctxRepoRoot(repoA, mixedCaseCrossEnv, 'refactor decide')).toThrow('ambiguous Git repository root');
      expect(() => assertSafeArchctxRepoRoot(nonGit, mixedCaseCrossEnv, 'refactor decide')).toThrow('ambiguous Git repository root');
    }
  });

  test('usesArchctxLocalStore and resolveSafeArchctxLocalStoreOverride separate store-backed commands and canonicalize paths', () => {
    for (const independent of [
      [],
      ['--version'],
      ['capabilities', '--json'],
      ['prepare', '--help'],
      ['docs', 'anchors', '--json'],
      ['sync', '--check', '--json'],
      ['sync', '--check', '--no-instructions'],
      ['projection', 'snapshot', '--json'],
      ['projection', 'verify-pr', '--base', 'main', '--json'],
      ['resolve', '--path', 'src/a.ts'],
      ['verify', '--base', 'HEAD', '--json'],
      ['export', 'native', '--worktree', '--json'],
      ['model', 'export', 'native', '--worktree', '--json'],
      ['scan', '--json'],
      ['decide', 'list', '--json'],
      ['index', 'seed', '--json'],
      ['doctor', '--json'],
    ]) {
      expect(usesArchctxLocalStore(independent), independent.join(' ')).toBe(false);
    }
    for (const storeBacked of [
      ['prepare', '--task', 'x', '--json'],
      ['sync', '--json'],
      ['sync', '--changed', '--check'],
      ['sync', '--', '--check'],
      ['docs', 'sync'],
      ['validate', '--json'],
      ['status', '--json'],
      ['complete', '--json'],
      ['model', 'check'],
    ]) {
      expect(usesArchctxLocalStore(storeBacked), storeBacked.join(' ')).toBe(true);
    }

    const f = fixture({ git: false });
    const privateDir = join(f.root, 'priv');
    mkdirSync(privateDir, { recursive: true });
    if (process.platform !== 'win32') chmodSync(privateDir, 0o700);
    const canonicalPriv = realpathSync(privateDir);

    expect(resolveSafeArchctxLocalStoreOverride(f.root, {})).toBeUndefined();
    expect(resolveSafeArchctxLocalStoreOverride(f.root, { ARCHCONTEXT_LOCAL_STORE_PATH: ':memory:' })).toBeUndefined();
    expect(resolveSafeArchctxLocalStoreOverride(f.root, { ARCHCONTEXT_LOCAL_STORE_PATH: join(privateDir, 'cache.sqlite') }))
      .toBe(join(canonicalPriv, 'cache.sqlite'));
    expect(resolveSafeArchctxLocalStoreOverride(f.root, { ARCHCONTEXT_LOCAL_STORE_PATH: 'priv/cache.sqlite' }))
      .toBe(join(canonicalPriv, 'cache.sqlite'));
    if (process.platform === 'darwin' && lstatSync('/tmp').isSymbolicLink()) {
      const macTmpDir = mkdtempSync('/tmp/rh-canon-prefix-');
      try {
        chmodSync(macTmpDir, 0o700);
        expect(resolveSafeArchctxLocalStoreOverride(f.root, { ARCHCONTEXT_LOCAL_STORE_PATH: join(macTmpDir, 'cache.sqlite') }))
          .toBe(join(realpathSync(macTmpDir), 'cache.sqlite'));
        expect(resolveSafeArchctxLocalStoreOverride(f.root, { ARCHCONTEXT_LOCAL_STORE_PATH: join(macTmpDir, 'absent-sub', 'cache.sqlite') }))
          .toBe(join(realpathSync(macTmpDir), 'absent-sub', 'cache.sqlite'));
      } finally {
        rmSync(macTmpDir, { recursive: true, force: true });
      }
    }
    expect(() => resolveSafeArchctxLocalStoreOverride(f.root, { ARCHCONTEXT_LOCAL_STORE_PATH: '' }))
      .toThrow('Refusing unsafe ARCHCONTEXT_LOCAL_STORE_PATH');
    expect(() => resolveSafeArchctxLocalStoreOverride(f.root, { ARCHCONTEXT_LOCAL_STORE_PATH: './cache.sqlite' }))
      .toThrow("'.' or '..'");
    expect(() => resolveSafeArchctxLocalStoreOverride(f.root, { ARCHCONTEXT_LOCAL_STORE_PATH: `${privateDir}/../priv/cache.sqlite` }))
      .toThrow("'.' or '..'");

    if (process.platform !== 'win32') {
      const symParent = join(f.root, 'sym-parent');
      symlinkSync(privateDir, symParent);
      expect(() => resolveSafeArchctxLocalStoreOverride(f.root, { ARCHCONTEXT_LOCAL_STORE_PATH: join(symParent, 'cache.sqlite') }))
        .toThrow('not a symlink or file');
    }

    // A symlink or directory at the store path itself is refused; store contents and sidecars are archctx's to admit.
    if (process.platform !== 'win32') {
      const symStore = join(privateDir, 'sym-store.sqlite');
      symlinkSync(join(privateDir, 'cache.sqlite'), symStore);
      expect(() => resolveSafeArchctxLocalStoreOverride(f.root, { ARCHCONTEXT_LOCAL_STORE_PATH: symStore }))
        .toThrow('must be a regular file, not a symlink or directory');
    }
    mkdirSync(join(privateDir, 'dir-store.sqlite'));
    expect(() => resolveSafeArchctxLocalStoreOverride(f.root, { ARCHCONTEXT_LOCAL_STORE_PATH: join(privateDir, 'dir-store.sqlite') }))
      .toThrow('must be a regular file, not a symlink or directory');
  });

});

function modelFilesUnder(root: string): string[] {
  return readdirSync(root)
    .map((name) => join(root, name))
    .flatMap((path) => statSync(path).isDirectory() ? modelFilesUnder(path) : [path])
    .sort();
}

function modelYamlFiles(directory: string): Record<string, unknown>[] {
  return modelFilesUnder(directory)
    .filter((path) => path.endsWith('.yaml') || path.endsWith('.yml'))
    .map((path) => Bun.YAML.parse(readFileSync(path, 'utf8')) as Record<string, unknown>);
}

describe('repo-harness architecture model consumer', () => {
  test('has one reviewed component and at least one reviewed relation/required flow for every capability', () => {
    const modelRoot = join(PACKAGE_ROOT, '.archcontext', 'model');
    const nodes = modelYamlFiles(join(modelRoot, 'nodes'));
    const capabilities = nodes.filter((node) => node.kind === 'capability');
    const components = nodes.filter((node) => node.kind === 'component');
    const relations = modelYamlFiles(join(modelRoot, 'relations'));
    const flows = modelYamlFiles(join(modelRoot, 'flows'));

    expect(capabilities.length).toBeGreaterThan(0);
    expect(new Set(capabilities.map((node) => node.id)).size).toBe(capabilities.length);
    expect(new Set(components.map((node) => node.parent))).toEqual(new Set(capabilities.map((node) => node.id)));
    // Structure, not inventory: a model change needs no edit here.
    for (const entries of [nodes, relations, flows]) {
      expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
    }
    expect(relations.length).toBeGreaterThan(0);
    expect(flows.every((flow) => flow.schemaVersion === 'archcontext.flow/v1')).toBe(true);
    expect(flows.every((flow) => flow.applicability === 'required')).toBe(true);
    expect(new Set(flows.map((flow) => flow.capabilityId))).toEqual(new Set(capabilities.map((node) => node.id)));
  });

  test('authors no repository architecture policy or host projection preferences', () => {
    const policy = JSON.parse(readFileSync(join(PACKAGE_ROOT, '.ai', 'harness', 'policy.json'), 'utf8'));
    expect(policy.context.capability_source).toBe('archcontext');
    expect(policy.tooling).toBeUndefined();
    // Projection preferences live in ~/.repo-harness/config.json. The generated
    // repository architecture keys had no reader and adoption retires them.
    expect(policy.architecture).toBeUndefined();
  });
});
