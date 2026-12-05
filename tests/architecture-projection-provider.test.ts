import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ARCHCONTEXT_NODE_RANGE,
  PROJECTION_HUMAN_ACTION_REASON_CODES,
  PROJECTION_REQUEST_SCHEMA_VERSION,
  errorEnvelope,
  failureEnvelope,
  knownFailure,
  createProjectionApplyIdentity,
  digestJson,
  projectionResultInvariantIssues,
  projectionResultReceiptDigest,
  type ArchitectureRefreshSignalV2,
  type Json,
  type NativeContextExportV1,
  type ProjectionExpectedSnapshotV1,
  type ProjectionRequestV1,
  type ProjectionResultV3,
} from 'archctx-contracts';
import {
  ARCHCTX_REQUIRED_VERSION,
  ArchctxClientError,
  DEFAULT_PROJECTION_PUBLISH_TIME,
  MAX_PROJECTION_PUBLISH_INTERVAL_MS,
  PROJECTION_PUBLISH_INTERVAL_ENV_KEY,
  PROJECTION_PUBLISH_TIME_ENV_KEY,
  classifyArchitectureFreshness,
  decodeArchitectureHandEdits,
  decodeNativeContextExport,
  decodeProjectionVerifiedPublishState,
  defaultProjectionPublishWindowState,
  evaluateProjectionPublishWindow,
  firstRenderChangeCommit,
  parseProjectionPublishIntervalMs,
  parseProjectionPublishRunCompletion,
  parseProjectionPublishStatusCoverage,
  parseProjectionPublishTimes,
  readArchitectureProjectionPolicy,
  recordProjectionPublishWindowSuccess,
  resolveProjectionPublishWindowConfig,
  shouldBypassPublishWindowForFreshness,
  summarizeArchitectureRender,
  type NativeContextSource,
} from '../src/core/architecture/projection';
import type { ArchctxProcessResult, ArchitectureProjectionPolicy, RunArchctxProcess } from '../src/core/architecture/contracts';
import {
  ArchctxClient,
  archctxCapabilities,
  architectureProjectionRequest,
  assertSafeArchctxRepoRoot,
  assertSafeCodeGraphDestination,
  bootstrapWorktreeCodeGraph,
  effectiveCodeGraphDirName,
  indexPackageLocalCodeGraph,
  inspectArchitectureProjectionReadiness,
  readArchitectureProjectionSnapshot,
  resolveCompatibleNodeRuntime,
  resolvePackageLocalArchctx,
  resolveSafeArchctxLocalStoreOverride,
  readArchitectureDocsAnchors,
  runArchitectureProjection,
  sanitizeGitDiscoveryEnv,
  syncPackageLocalCodeGraph,
  usesArchctxLocalStore,
  windowsArchitectureNodeCandidates,
} from '../src/effects/architecture/archctx-provider';
import { DEFAULT_GLOBAL_ARCHITECTURE } from '../src/effects/architecture/projection-config';
import { architectureModelReady, readArchitectureNativeContext, readArchitectureHandEdits } from '../src/effects/architecture/architecture-read';
import { trustedNodeCandidates } from '../src/effects/runtime/node-candidates';
import { selectCompatibleNode } from '../src/effects/runtime/node-runtime';
import { PROCESS_SUPERVISOR_TERMINATION_GRACE_MS } from '../src/effects/process-supervisor';
import { runProcess } from '../src/effects/process-runner';
import { buildArchitectureProjectionCommand } from '../src/cli/commands/architecture-projection';
import { ARCHITECTURE_SETUP_PROVIDER } from '../src/cli/commands/architecture-setup';
import { architectureProjectionExitCode, humanActionLine } from '../src/cli/commands/architecture-projection-actions';
import { applyArchitectureProjection } from '../src/effects/architecture/projection-apply';
import {
  WRITER_RESTART_EXIT_CODE,
  architectureWriterArgs,
  assertReleaseProjectionTargetMatches,
  buildWriterGitTransportEnv,
  clearPartialProjectionWriterCache,
  ensureIsolatedWriterRepository,
  evaluateRepositoryFreshnessGate,
  followArchitectureWriter,
  inspectReleaseProjectionPublish,
  projectionPublishWindowStatePath,
  projectionVerifiedPublishStatePath,
  readProjectionPublishWindowState,
  readProjectionVerifiedPublishState,
  recoverReleaseProjectionCodeGraph,
  resolveFreshnessPushUrls,
  revalidateProjectionBaseCoverage,
  runArchitectureWriter,
} from '../src/effects/architecture/projection-writer';
import { recordPluginSelection } from './helpers/install-ownership';
import { compileNativeTestExecutable } from './helpers/native-executable';

const PACKAGE_ROOT = join(import.meta.dir, '..');
const CLI_ENTRY = join(PACKAGE_ROOT, 'src', 'cli', 'index.ts');
const roots: string[] = [];
const digest = (value: string) => `sha256:${value.repeat(64).slice(0, 64)}` as const;
const digestProjectionJson = (value: unknown) => digestJson(value as Json) as `sha256:${string}`;
const policy: ArchitectureProjectionPolicy = { provider: 'archctx', applyMode: 'manual', requiredVersion: ARCHCTX_REQUIRED_VERSION, timeoutMs: 120_000 };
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

afterEach(async () => {
  // The fixture root is the working directory of the spawned tree: remove it only after
  // the tree released its stdio pipes, then let the bounded retry absorb the handle teardown.
  await Promise.all(scriptExits.splice(0));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function fixture({ git = true } = {}) {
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
  if (git) {
    execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.name', 'Repo Harness Test'], { cwd: repoRoot });
    execFileSync('git', ['add', '.'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'fixture'], { cwd: repoRoot, stdio: 'ignore' });
  }
  return { root, consumerRoot, repoRoot, binary };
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

afterAll(() => { for (const root of stubRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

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
      projectionResult: 'archcontext.projection-result/v3',
      architectureRefreshSignal: 'archcontext.architecture-refresh-signal/v2',
    },
    renderers: { architectureDocs: 'archcontext.docs-renderer/v6', agentContext: 'archcontext.agent-context-renderer/v2' },
    features: ['architecture-docs-renderer-v2', 'architecture-refresh-signal-v1', 'index-seed-v1', 'projection-apply-receipt-v1', 'projection-prior-committed-applies-v1', 'projection-protocol-v2', 'projection-snapshot-v1'],
  };
}

function request(): ProjectionRequestV1 {
  return {
    schemaVersion: PROJECTION_REQUEST_SCHEMA_VERSION,
    requestId: 'request.axr5',
    profile: 'repo-harness/v1',
    mode: 'plan',
    targets: ['architecture-docs'],
    changedPaths: ['src/core/a.ts'],
    expected: { ...expectedSnapshot },
  };
}

function snapshotEnvelope(expected: ProjectionExpectedSnapshotV1 = expectedSnapshot) {
  return { schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'projection.snapshot', data: { expected } };
}

const doctorEnvelope = (state = 'index-missing', issues: Array<{ code: string; message: string }> = []) => ({
  schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'doctor',
  data: { codeFacts: { schemaVersion: 'archcontext.repository-code-facts/v1', state, indexPresent: state !== 'index-missing', requiredVersion: '1.6.4', codeGraphVersion: '1.6.4', issues } },
});

/** Answers `projection snapshot` before the wrapped runner sees or records a call. */
function withSnapshot(run: RunArchctxProcess, snapshot: () => ProjectionExpectedSnapshotV1 = () => expectedSnapshot): RunArchctxProcess {
  return (binary, args, options) => args[0] === 'projection' && args[1] === 'snapshot'
    ? { status: 0, signal: null, stdout: JSON.stringify(snapshotEnvelope(snapshot())), stderr: '' }
    : run(binary, args, options);
}

function projectionEnvelope(expected: ProjectionRequestV1['expected']) {
  const snapshot = {
    ...expected,
    baseHeadSha: expected.headSha,
    sourceTreeDigest: digest('2'),
    modelDigest: digest('3'),
    codeGraphDigest: digest('4'),
    indexedWorktreeDigest: digest('1'),
    projectionInputDigest: digest('5'),
    rendererVersion: 'archcontext.docs-renderer/v6' as const,
    layoutVersion: 'archcontext.docs-layout/v1' as const,
    generatedFrom: { codeGraphPackage: '@colbymchenry/codegraph' as const, codeGraphVersion: '1.6.4' as const, codeGraphStatus: 'ready' as const },
  };
  const withoutReceipt = {
    schemaVersion: 'archcontext.projection-result/v3' as const,
    requestId: 'request.axr5',
    status: 'planned' as const,
    inputSnapshot: { ...snapshot },
    outputSnapshot: { ...snapshot },
    affectedNodeIds: [],
    files: [{ path: 'docs/architecture/index.md', action: 'create' as const, preimageDigest: null, outputDigest: digest('7') }],
    humanActions: [],
    refreshSignals: [],
  };
  return { schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'projection.run', data: { ...withoutReceipt, receiptDigest: projectionResultReceiptDigest(withoutReceipt) } };
}

function applyEnvelope(
  requestId: string,
  originalExpected: ProjectionRequestV1['expected'],
  acceptedChange: NonNullable<ProjectionRequestV1['acceptedChange']>,
  status: 'applied-reconcile-required' | 'applied' | 'noop',
) {
  const snapshot = {
    ...originalExpected,
    baseHeadSha: originalExpected.headSha,
    sourceTreeDigest: digest('2'), modelDigest: digest('3'), codeGraphDigest: digest('4'), indexedWorktreeDigest: digest('1'), projectionInputDigest: digest('5'),
    rendererVersion: 'archcontext.docs-renderer/v6' as const,
    layoutVersion: 'archcontext.docs-layout/v1' as const,
    generatedFrom: { codeGraphPackage: '@colbymchenry/codegraph' as const, codeGraphVersion: '1.6.4' as const, codeGraphStatus: 'ready' as const },
  };
  const applyReceipt = {
    schemaVersion: 'archcontext.projection-apply-identity/v1' as const,
    applyId: digest('a'), lookupKey: digest('b'), repositoryId: originalExpected.repositoryId, workspaceId: originalExpected.workspaceId,
    acceptedChange,
    semanticCommit: { changeSetId: 'changeset.docs-projection-test', idempotencyKey: 'idem_changeset.docs-projection-test' },
    ownedFilesDigest: digest('c'), refreshSignalsDigest: digest('d'),
  };
  const signal: ArchitectureRefreshSignalV2 = {
    schemaVersion: 'archcontext.architecture-refresh-signal/v2', signalId: digest('e'), idempotencyKey: digest('f'), mode: 'refresh-required',
    repository: { repositoryId: originalExpected.repositoryId },
    worktree: { workspaceId: originalExpected.workspaceId, headSha: originalExpected.headSha, worktreeDigest: originalExpected.worktreeDigest },
    cause: 'accepted-semantic-delta', acceptedChange,
    reasonCodes: [...acceptedChange.reasonCodes], affectedNodeIds: [...acceptedChange.affectedNodeIds], refreshTargets: ['architecture-readiness'],
    baseDigests: { modelDigest: digest('0'), flowProofDigest: digest('2'), projectionDigest: digest('3') },
    resultingDigests: { modelDigest: digest('4'), flowProofDigest: digest('6'), projectionDigest: digest('7') },
    projectionReceiptDigest: digest('0'),
  };
  const withoutReceipt = {
    schemaVersion: 'archcontext.projection-result/v3' as const,
    requestId,
    status,
    inputSnapshot: snapshot,
    outputSnapshot: snapshot,
    affectedNodeIds: ['capability.test.core'],
    files: [{ path: 'docs/architecture/index.md', action: 'update' as const, preimageDigest: digest('8'), outputDigest: digestProjectionJson({ path: 'docs/architecture/index.md', body: 'committed projection\n' }) }],
    humanActions: [],
    refreshSignals: status === 'applied' ? [signal] : [],
    applyReceipt,
  };
  const receiptDigest = projectionResultReceiptDigest(withoutReceipt);
  const data = {
    ...withoutReceipt,
    refreshSignals: withoutReceipt.refreshSignals.map((entry) => ({ ...entry, projectionReceiptDigest: receiptDigest })),
    receiptDigest,
  };
  return { schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'projection.run', data };
}

function committedApplyEnvelope(request: ProjectionRequestV1) {
  if (!request.acceptedChange) throw new Error('fixture requires acceptedChange');
  const original = applyEnvelope(request.requestId, request.expected, request.acceptedChange, 'applied').data;
  const identity = createProjectionApplyIdentity({
    repositoryId: request.expected.repositoryId,
    workspaceId: request.expected.workspaceId,
    acceptedChange: request.acceptedChange,
    changeSetId: original.applyReceipt.semanticCommit.changeSetId,
    idempotencyKey: original.applyReceipt.semanticCommit.idempotencyKey,
    files: original.files,
    refreshSignals: original.refreshSignals as unknown as Parameters<typeof createProjectionApplyIdentity>[0]['refreshSignals'],
  });
  const { receiptDigest: _old, ...body } = original;
  const receiptDigest = projectionResultReceiptDigest({ ...body, applyReceipt: identity });
  const data = {
    ...body,
    applyReceipt: identity,
    receiptDigest,
    refreshSignals: body.refreshSignals.map((signal) => ({ ...signal, projectionReceiptDigest: receiptDigest })),
  };
  return { schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'projection.run', data };
}

// Acceptance is producer data. The consumer sends only acceptObservedMajorChange.
function producerAcceptedRequest(request: ProjectionRequestV1): ProjectionRequestV1 {
  const { acceptObservedMajorChange: _flag, ...body } = request;
  return { ...body, acceptedChange: { changeSetId: 'changeset.producer-observed', eventId: 'event.producer-observed', reasonCodes: ['responsibility-changed'], affectedNodeIds: ['capability.test.core'] } };
}

function writeAppliedOutputs(repoRoot: string): void {
  mkdirSync(join(repoRoot, 'docs/architecture'), { recursive: true });
  writeFileSync(join(repoRoot, 'docs/architecture/index.md'), 'committed projection\n');
}

function runner(calls: Array<{ binary: string; args: readonly string[] }>, docs: ReturnType<typeof projectionEnvelope>): RunArchctxProcess {
  return (binary, args): ArchctxProcessResult => {
    calls.push({ binary, args });
    return { status: 0, signal: null, stdout: JSON.stringify(args[0] === 'capabilities' ? capabilities() : args[0] === 'doctor' ? doctorEnvelope() : args[1] === 'snapshot' ? snapshotEnvelope() : docs), stderr: '' };
  };
}

// Recorded from archctx 0.7.2 projection run in an isolated HOME on this branch.
const codeFactsUnavailableEnvelope = {
  "schemaVersion": "archcontext.envelope/v1",
  "ok": false,
  "requestId": "projection.run",
  "error": {
    "code": "AC_CODE_FACTS_UNAVAILABLE",
    "severity": "error",
    "retryable": true,
    "action": "codegraph-init",
    "message": "code facts are required by .archcontext/manifest.yaml but unavailable (index-missing); run `codegraph init` and retry",
    "reasonCode": "index-missing"
  }
};

function projectionCli(f: ReturnType<typeof fixture>, envelope: unknown, requestId = 'request.axr5') {
  const applyPath = join(import.meta.dir, '../src/effects/architecture/projection-apply.ts');
  const cliPath = join(import.meta.dir, '../src/cli/commands/architecture-projection.ts');
  const script = join(f.root, 'cli-apply.ts');
  writeFileSync(script, `import { mock } from 'bun:test';
const { applyArchitectureProjection: actualApply } = await import(${JSON.stringify(applyPath)});
mock.module(${JSON.stringify(applyPath)}, () => ({ applyArchitectureProjection: (root, options) => actualApply(root, { ...options, consumerRoot: ${JSON.stringify(f.consumerRoot)}, policy: ${JSON.stringify(policy)}, run: (_bin, args) => ({status: 0, signal: null, stdout: JSON.stringify(args[0] === 'capabilities' ? ${JSON.stringify(capabilities())} : args[1] === 'snapshot' ? ${JSON.stringify(snapshotEnvelope())} : ${JSON.stringify(envelope)}), stderr: ''}) }) }));
const { buildArchitectureProjectionCommand } = await import(${JSON.stringify(cliPath)});
buildArchitectureProjectionCommand().parse(['apply', '--json', '--request-id', ${JSON.stringify(requestId)}], { from: 'user' });
`);
  return spawnSync(process.execPath, [script], { cwd: f.repoRoot, env: { ...process.env, HOME: f.root }, encoding: 'utf8', timeout: 10000 });
}

describe('native architecture context', () => {
  let exported: NativeContextExportV1;
  const commit = 'a'.repeat(40);

  beforeAll(() => {
    exported = readArchitectureNativeContext(join(import.meta.dir, '..'), { kind: 'worktree' });
  }, 30_000);

  function context(source: NativeContextSource): NativeContextExportV1 {
    const value = structuredClone(exported);
    value.snapshot = source.kind === 'ref'
      ? { source: 'ref', commitSha: source.commit, treeOid: 'b'.repeat(40), validation: 'immutable-tree' }
      : { source: 'worktree', headSha: commit, headTreeOid: 'b'.repeat(40), validation: 'stable-read' };
    return value;
  }

  function envelope(value: NativeContextExportV1): ArchctxProcessResult {
    return { status: 0, signal: null, stdout: JSON.stringify({ schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'export.native', data: value }), stderr: '' };
  }

  test('decodes a schema-valid worktree and a matching immutable ref', () => {
    for (const source of [{ kind: 'worktree' }, { kind: 'ref', commit }] as const) {
      const value = context(source);
      expect(decodeNativeContextExport(value, source)).toBe(value);
    }
  });

  test.each(['schema', 'profile', 'node schema', 'ref SHA', 'ref source', 'worktree source'])('rejects a native export with a mismatched %s', (kind) => {
    const source: NativeContextSource = kind.startsWith('ref') ? { kind: 'ref', commit } : { kind: 'worktree' };
    const value: Record<string, unknown> = { ...context(source) };
    if (kind === 'schema') value.schemaVersion = 'archcontext.native-context-export/v0';
    if (kind === 'profile') value.profile = 'other/v1';
    if (kind === 'node schema') delete (value.model as NativeContextExportV1['model']).nodes[0]!.summary;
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

  test('doctor controls apply readiness even with a complete model', () => {
    const f = fixture();
    copyFileSync(join(import.meta.dir, '..', '.archcontext', 'manifest.yaml'), join(f.repoRoot, '.archcontext', 'manifest.yaml'));
    writeFileSync(join(f.repoRoot, '.archcontext', 'product.yaml'), 'name: fixture\n');
    for (const state of ['ready', 'not-ready'] as const) {
      const baseRun = runner([], projectionEnvelope(expectedSnapshot));
      const run: RunArchctxProcess = (binary, args, options) => {
        if (args[0] === 'export') return envelope(context({ kind: 'worktree' }));
        if (args[0] === 'doctor') return { status: 0, signal: null, stderr: '', stdout: JSON.stringify(doctorEnvelope(state, state === 'ready' ? [] : [{ code: 'version-mismatch', message: 'CodeGraph repository status version mismatch' }])) };
        return baseRun(binary, args, options);
      };
      const readiness = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { consumerRoot: f.consumerRoot, policy, run });
      expect(readiness.projectionProvider.state).toBe('ready');
      expect(readiness.codeFacts.state).toBe(state);
      expect(readiness.apply.enabled).toBe(state === 'ready');
      expect(readiness.next).toBe(state === 'ready' ? null : 'codegraph index .');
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
    const readiness = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { consumerRoot: f.consumerRoot, policy: { ...policy, provider: 'disabled', applyMode: 'disabled' }, run });
    expect(readiness.apply.enabled).toBe(false);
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
  test('apply accepts only the major change observed by one archctx call', () => {
    const f = fixture();
    const wireRequests: ProjectionRequestV1[] = [];
    const run: RunArchctxProcess = (_binary, args) => {
      if (args[0] === 'capabilities') return { status: 0, signal: null, stdout: JSON.stringify(capabilities()), stderr: '' };
      const wireRequest = JSON.parse(args[3]!) as ProjectionRequestV1;
      wireRequests.push(wireRequest);
      writeAppliedOutputs(f.repoRoot);
      return { status: 0, signal: null, stdout: JSON.stringify(committedApplyEnvelope(producerAcceptedRequest(wireRequest))), stderr: '' };
    };
    const result = applyArchitectureProjection(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: withSnapshot(run) });
    expect(result.status).toBe('applied');
    expect(wireRequests).toHaveLength(1);
    expect(wireRequests[0]!.acceptObservedMajorChange).toBe(true);
    expect(wireRequests[0]!.acceptedChange).toBeUndefined();
    expect(result.applyReceipt?.acceptedChange).toEqual(producerAcceptedRequest(wireRequests[0]!).acceptedChange!);
    expect(existsSync(join(f.repoRoot, '.ai/harness/architecture-projection'))).toBe(false);
  });

  test('a new snapshot has a new id and the same snapshot retries with the same id', () => {
    const f = fixture();
    const committedRequests = new Set<string>();
    let current = expectedSnapshot;
    const run: RunArchctxProcess = withSnapshot((_binary, args) => {
      if (args[0] === 'capabilities') return { status: 0, signal: null, stdout: JSON.stringify(capabilities()), stderr: '' };
      const wireRequest = JSON.parse(args[3]!) as ProjectionRequestV1;
      committedRequests.add(wireRequest.requestId);
      writeAppliedOutputs(f.repoRoot);
      return { status: 0, signal: null, stdout: JSON.stringify(committedApplyEnvelope(producerAcceptedRequest(wireRequest))), stderr: '' };
    }, () => current);
    expect(applyArchitectureProjection(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run }).status).toBe('applied');
    expect(applyArchitectureProjection(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run }).status).toBe('applied');
    expect(committedRequests.size).toBe(1);
    current = { ...expectedSnapshot, worktreeDigest: digest('9') };
    expect(applyArchitectureProjection(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run }).status).toBe('applied');
    expect(committedRequests.size).toBe(2);
  });

  test('apply without a major change runs the provider once', () => {
    const f = fixture();
    const calls: Array<{ binary: string; args: readonly string[] }> = [];
    const docs = projectionEnvelope(expectedSnapshot);
    const run: RunArchctxProcess = withSnapshot((binary, args) => {
      calls.push({ binary, args });
      if (args[0] === 'capabilities') return { status: 0, signal: null, stdout: JSON.stringify(capabilities()), stderr: '' };
      const wireRequest = JSON.parse(args[3]!) as ProjectionRequestV1;
      const { receiptDigest: _previous, ...body } = docs.data;
      const noop = { ...body, requestId: wireRequest.requestId, status: 'noop' as const, files: [] };
      return { status: 0, signal: null, stdout: JSON.stringify({ ...docs, data: { ...noop, receiptDigest: projectionResultReceiptDigest(noop) } }), stderr: '' };
    });
    expect(applyArchitectureProjection(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run }).status).toBe('noop');
    expect(calls.filter((call) => call.args[0] === 'projection')).toHaveLength(1);
  });

  test('apply propagates provider errors directly without invoking any retired replay or readback', () => {
    const f = fixture();
    const calls: readonly string[][] = [];
    const run: RunArchctxProcess = withSnapshot((_binary, args) => {
      (calls as string[][]).push([...args]);
      if (args[0] === 'capabilities') return { status: 0, signal: null, stdout: JSON.stringify(capabilities()), stderr: '' };
      return { status: 1, signal: null, stdout: JSON.stringify(errorEnvelope('projection.run', 'AC_PRECONDITION_FAILED', 'worktree changed during apply', 'expected-snapshot-mismatch')), stderr: '' };
    });
    expect(() => applyArchitectureProjection(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run })).toThrow('AC_PRECONDITION_FAILED');
    expect(calls.filter((args) => args[0] === 'projection').map((args) => args[1])).toEqual(['run']);
  });

  test('the complete recorded code-facts envelope preserves the remedy and typed reason', () => {
    const f = fixture();
    const run: RunArchctxProcess = (_binary, args) => ({ status: args[0] === 'capabilities' ? 0 : 1, signal: null,
      stdout: JSON.stringify(args[0] === 'capabilities' ? capabilities() : codeFactsUnavailableEnvelope, null, 2), stderr: 'short stderr' });
    let error: unknown;
    try { runArchitectureProjection(request(), f.repoRoot, { consumerRoot: f.consumerRoot, policy, run }); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(ArchctxClientError);
    expect(error).toMatchObject({ code: 'AC_CODE_FACTS_UNAVAILABLE', action: 'codegraph-init', reasonCode: 'index-missing', retryable: true });
    expect((error as Error).message).toContain('run `codegraph init` and retry');
  });

  test('a second capability edit cannot be rebound by a second apply request', () => {
    const f = fixture();
    const wireRequests: ProjectionRequestV1[] = [];
    let current = expectedSnapshot;
    const run: RunArchctxProcess = withSnapshot((_binary, args) => {
      if (args[0] === 'capabilities') return { status: 0, signal: null, stdout: JSON.stringify(capabilities()), stderr: '' };
      const wireRequest = JSON.parse(args[3]!) as ProjectionRequestV1;
      wireRequests.push(wireRequest);
      // A second capability edit lands after the snapshot read; archctx re-checks the request snapshot.
      current = { ...expectedSnapshot, worktreeDigest: digest('9') };
      expect(wireRequest.expected).toEqual(expectedSnapshot);
      return { status: 1, signal: null, stdout: JSON.stringify(errorEnvelope('projection.run', 'AC_PRECONDITION_FAILED', 'expected snapshot mismatch: worktreeDigest', 'expected-snapshot-mismatch')), stderr: '' };
    }, () => current);
    expect(() => applyArchitectureProjection(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run })).toThrow('expected snapshot mismatch');
    expect(wireRequests).toHaveLength(1);
    expect(wireRequests[0]!.acceptedChange).toBeUndefined();
    expect(existsSync(join(f.repoRoot, 'docs/architecture/index.md'))).toBe(false);
  });

  test('declined-unprovable-proof reaches the CLI with the debt report next step', () => {
    const f = fixture();
    // Recorded from archctx 0.8.0, then updated to projection-result/v3 and the pinned CodeGraph version.
    const declined = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/architecture-projection/declined-unprovable-proof-0.8.0.json'), 'utf8')) as ProjectionResultV3;
    expect(projectionResultInvariantIssues(declined)).toEqual([]);
    const result = projectionCli(f, { schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'projection.run', data: declined }, declined.requestId);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).majorChangeAcceptance).toBe('declined-unprovable-proof');
    expect(result.stderr).toContain('next: rh arch debt --json');
    expect(result.stderr).not.toMatch(/next: archctx /);
    expect(result.stderr.trim().split('\n').filter(line => line.startsWith('archctx '))).toHaveLength(1);
  });

  test('unresolved-major-change points to the rolling PR and never to apply', () => {
    const f = fixture();
    const { majorChangeAcceptance: _accepted, receiptDigest: _digest, ...recorded } = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/architecture-projection/declined-unprovable-proof-0.8.0.json'), 'utf8')) as ProjectionResultV3;
    const payload = { ...recorded, humanActions: recorded.humanActions.map(action => ({ ...action, reasonCode: 'unresolved-major-change' as const })) };
    const receiptDigest = projectionResultReceiptDigest(payload);
    const major: ProjectionResultV3 = { ...payload, receiptDigest, refreshSignals: payload.refreshSignals.map(signal => ({ ...signal, projectionReceiptDigest: receiptDigest })) };
    expect(projectionResultInvariantIssues(major)).toEqual([]);
    const result = projectionCli(f, { schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'projection.run', data: major }, major.requestId);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).humanActions[0].reasonCode).toBe('unresolved-major-change');
    expect(result.stderr).toContain('unresolved-major-change [capability.test.core]');
    expect(result.stderr).toContain('rh arch projection publish status');
    expect(result.stderr).toContain('rolling PR');
    expect(result.stderr).not.toContain('arch projection apply');
  });

  test('every human-action reason code names itself and never suggests apply', () => {
    for (const reasonCode of PROJECTION_HUMAN_ACTION_REASON_CODES) {
      const line = humanActionLine({ reasonCode, affectedNodeIds: ['capability.test.core'], path: reasonCode === 'orphaned-document-review' ? 'docs/architecture/old.md' : undefined, requestPayloadDigest: `sha256:${'0'.repeat(64)}` });
      expect(line).toContain(`human action: ${reasonCode} [capability.test.core`);
      expect(line).toContain('; next: ');
      expect(line).not.toContain('arch projection apply');
      expect(line).not.toMatch(/next: archctx /);
      expect(line).not.toContain('\n');
    }
  });

  test('started apply/adopt failures without a validated result report outcome unknown while keeping pre-launch failures and AC_* refusals distinct', () => {
    const f = fixture();
    const withCapabilities = (handler: RunArchctxProcess): RunArchctxProcess =>
      withSnapshot((binary, args, opts) => args[0] === 'capabilities'
        ? { status: 0, signal: null, stdout: JSON.stringify(capabilities()), stderr: '' }
        : handler(binary, args, opts));

    const captureApply = (run: RunArchctxProcess, mode: 'apply' | 'adopt' = 'apply') => {
      try {
        if (mode === 'apply') applyArchitectureProjection(f.repoRoot, { consumerRoot: f.consumerRoot, policy, requestId: 'same.retry.id', run });
        else runArchitectureProjection({ ...request(), mode: 'adopt' }, f.repoRoot, { consumerRoot: f.consumerRoot, policy, run });
      } catch (error) { return error; }
      throw new Error('expected projection write failure');
    };

    // 1. Timeout on apply -> RH_ARCHCTX_TIMEOUT + reconcile-projection-state, never leaking --request-json or retired --request-id replay.
    const timeoutErr = captureApply(withCapabilities(() => ({
      status: 1, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true, error: 'process timed out: --request-json secret-payload',
    })));
    expect(timeoutErr).toBeInstanceOf(ArchctxClientError);
    expect(timeoutErr).toMatchObject({ code: 'RH_ARCHCTX_TIMEOUT', action: 'reconcile-projection-state' });
    const timeoutMsg = (timeoutErr as Error).message;
    expect(timeoutMsg).toContain('outcome unknown');
    expect(timeoutMsg).toContain('rh arch projection check --json');
    expect(timeoutMsg).toContain('git diff');
    expect(timeoutMsg).not.toContain('--request-id');
    expect(timeoutMsg).not.toContain('same request id');
    expect(timeoutMsg).not.toContain('--request-json');
    expect(timeoutMsg).not.toContain('secret-payload');

    // 2. Signal termination -> RH_ARCHCTX_WRITE_OUTCOME_UNKNOWN + reconcile-projection-state.
    const signalErr = captureApply(withCapabilities(() => ({
      status: null, signal: 'SIGKILL', stdout: '', stderr: '',
    })));
    expect(signalErr).toMatchObject({ code: 'RH_ARCHCTX_WRITE_OUTCOME_UNKNOWN', action: 'reconcile-projection-state' });
    expect((signalErr as Error).message).toContain('signal SIGKILL');
    expect((signalErr as Error).message).toContain('outcome unknown');

    // 3. Empty/corrupt response -> RH_ARCHCTX_WRITE_OUTCOME_UNKNOWN + reconcile-projection-state.
    for (const badResult of [
      { status: 1, signal: null, stdout: '', stderr: 'terminated mid-write' },
      { status: 0, signal: null, stdout: '{corrupt', stderr: '' },
    ]) {
      const err = captureApply(withCapabilities(() => badResult));
      expect(err).toMatchObject({ code: 'RH_ARCHCTX_WRITE_OUTCOME_UNKNOWN', action: 'reconcile-projection-state' });
      expect((err as Error).message).toContain('outcome unknown');
    }

    // 4. Result validation failure (`assertProjectionResult`) on adopt -> RH_ARCHCTX_WRITE_OUTCOME_UNKNOWN + reconcile-projection-state.
    const forgedEnvelope = structuredClone(projectionEnvelope(expectedSnapshot)) as any;
    forgedEnvelope.data.receiptDigest = digest('f');
    const validationErr = captureApply(withCapabilities(() => ({
      status: 0, signal: null, stdout: JSON.stringify(forgedEnvelope), stderr: '',
    })), 'adopt');
    expect(validationErr).toMatchObject({ code: 'RH_ARCHCTX_WRITE_OUTCOME_UNKNOWN', action: 'reconcile-projection-state' });
    expect((validationErr as Error).message).toContain('receiptDigest');
    expect((validationErr as Error).message).toContain('outcome unknown');

    // 5. Real supervised pre-launch spawn ENOENT (`runProcess` sets stderr and status=1, plus typed `launchFailed: true`)
    // stays distinct (`RH_ARCHCTX_LAUNCH_FAILED`, NOT reconcile-projection-state).
    const launchErr = captureApply(withCapabilities((_binary, args, opts) => {
      const r = runProcess(join(f.root, 'missing-node-executable'), args, {
        cwd: opts.cwd,
        env: opts.env,
        inheritEnv: false,
        timeoutMs: opts.timeoutMs,
        processGroup: true,
      });
      expect(r.launchFailed).toBe(true);
      expect(r.stderr).not.toBe('');
      expect(r.status).toBe(1);
      return { status: r.status, signal: r.signal, timedOut: r.timedOut, stdout: r.stdout, stderr: r.stderr, ...(r.error ? { error: r.error } : {}), ...(r.launchFailed ? { launchFailed: true } : {}) };
    }));
    expect(launchErr).toMatchObject({ code: 'RH_ARCHCTX_LAUNCH_FAILED', action: 'inspect-diagnostics' });
    expect((launchErr as Error).message).not.toContain('outcome unknown');

    // 6. Post-write or generic catalog errors (`AC_UNCLASSIFIED_FAILURE`, `projection-result-invalid`, `changeset-rollback-conflict`,
    // unknown precondition reason) reconcile instead of being treated as no-write refusals.
    for (const postWriteEnvelope of [
      errorEnvelope('projection.run', 'AC_UNCLASSIFIED_FAILURE', 'cache delete failed after apply', 'failure-unclassified'),
      errorEnvelope('projection.run', 'AC_SCHEMA_INVALID', 'Projection result invalid.', 'projection-result-invalid'),
      errorEnvelope('projection.run', 'AC_PRECONDITION_FAILED', 'ChangeSet rollback is incomplete', 'changeset-rollback-conflict'),
      errorEnvelope('projection.run', 'AC_PRECONDITION_FAILED', 'unclassified precondition'),
    ]) {
      const err = captureApply(withCapabilities(() => ({
        status: 1, signal: null, stdout: JSON.stringify(postWriteEnvelope), stderr: '',
      })));
      expect(err).toMatchObject({ code: postWriteEnvelope.error!.code, action: 'reconcile-projection-state' });
      expect((err as Error).message).toContain('outcome unknown');
    }

    // 7. Proven pre-write structured refusals stay distinct (not wrapped into reconcile-projection-state).
    for (const preWriteEnvelope of [
      errorEnvelope('projection.run', 'AC_PRECONDITION_FAILED', 'Worktree digest changed before apply.', 'apply-worktree-changed'),
      errorEnvelope('projection.run', 'AC_PRECONDITION_FAILED', 'architecture-docs-projection-inputs-changed-during-run', 'projection-inputs-changed-during-run'),
      errorEnvelope('projection.run', 'AC_SCHEMA_INVALID', 'Projection input invalid.', 'projection-input-invalid'),
      errorEnvelope('projection.run', 'AC_CODE_FACTS_NOT_READY', 'Repository code facts are not ready.', 'code-facts-not-ready'),
    ]) {
      const refusalErr = captureApply(withCapabilities(() => ({
        status: 1, signal: null, stdout: JSON.stringify(preWriteEnvelope), stderr: '',
      })));
      expect(refusalErr).toMatchObject({ code: preWriteEnvelope.error!.code, reasonCode: preWriteEnvelope.error!.reasonCode });
      expect((refusalErr as ArchctxClientError).action).not.toBe('reconcile-projection-state');
    }

    // 8. Read-only `check` timeout stays `action: 'retry'`.
    let checkErr: unknown;
    try {
      runArchitectureProjection({ ...request(), mode: 'check' }, f.repoRoot, {
        consumerRoot: f.consumerRoot, policy,
        run: withCapabilities(() => ({ status: 1, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true })),
      });
    } catch (error) { checkErr = error; }
    expect(checkErr).toBeInstanceOf(ArchctxClientError);
    expect(checkErr).toMatchObject({ code: 'RH_ARCHCTX_TIMEOUT', action: 'retry' });
    expect((checkErr as Error).message).not.toContain('--request-id');
    expect((checkErr as Error).message).not.toContain('same request id');
  });

  test('reviewed worktree digest binds apply before any projection run', () => {
    const f = fixture();
    const calls: string[][] = [];
    let current = expectedSnapshot;
    const options = { consumerRoot: f.consumerRoot, policy, run: withSnapshot((_binary, args) => { calls.push([...args]); throw new Error('must not run'); }, () => current) };
    const planned = architectureProjectionRequest('plan', f.repoRoot, options);
    expect(planned.expected).toEqual(expectedSnapshot);
    const apply = architectureProjectionRequest('apply', f.repoRoot, { ...options, expectedWorktreeDigest: planned.expected.worktreeDigest });
    expect(apply.expected).toEqual(planned.expected);
    current = { ...expectedSnapshot, worktreeDigest: digest('9') };
    expect(() => applyArchitectureProjection(f.repoRoot, { ...options, expectedWorktreeDigest: planned.expected.worktreeDigest })).toThrow('worktree differs from the reviewed plan');
    expect(calls).toEqual([]);
    for (const mode of ['apply', 'adopt']) expect(buildArchitectureProjectionCommand().commands.find((command) => command.name() === mode)!.options.map((option) => option.long)).toContain('--expected-worktree-digest');
  });

  test('a projection run manifest-incompatible envelope throws its typed code and reason', () => {
    const f = fixture();
    const failure = failureEnvelope('projection.run', knownFailure('AC_PRECONDITION_FAILED', 'projection-manifest-incompatible'));
    const calls: Array<{ binary: string; args: readonly string[] }> = [];
    const run: RunArchctxProcess = (binary, args) => {
      calls.push({ binary, args });
      return args[0] === 'capabilities' ? { status: 0, signal: null, stdout: JSON.stringify(capabilities()), stderr: '' } : args[1] === 'snapshot' ? { status: 0, signal: null, stdout: JSON.stringify(snapshotEnvelope()), stderr: '' } : { status: 1, signal: null, stdout: JSON.stringify(failure), stderr: '' };
    };
    const options = { consumerRoot: f.consumerRoot, policy, run };
    let error: unknown;
    try { runArchitectureProjection(architectureProjectionRequest('check', f.repoRoot, options), f.repoRoot, options); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(ArchctxClientError);
    expect(error).toMatchObject({ code: 'AC_PRECONDITION_FAILED', action: failure.error.action, reasonCode: 'projection-manifest-incompatible' });
    expect(calls.some((call) => call.args[0] === 'projection' && call.args[1] === 'run')).toBe(true);
  });

  test('readiness reports missing policy and package mismatch as typed states', () => {
    const f = fixture();
    const options = { consumerRoot: f.consumerRoot, policy, run: runner([], projectionEnvelope(expectedSnapshot)) };
    rmSync(join(f.repoRoot, '.ai/harness/policy.json'));
    const missing = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, options);
    expect(missing.modelAuthority.source).toBe('unadopted');
    expect(missing.projectionProvider.state).toBe('missing');
    expect(missing.projectionProvider.reason).toContain('run rh init');
    writeFileSync(join(f.repoRoot, '.ai/harness/policy.json'), JSON.stringify({ context: { capability_source: 'archcontext' } }));
    const run: RunArchctxProcess = () => ({ status: 0, signal: null, stderr: '', stdout: JSON.stringify({ ...capabilities(), package: { name: 'archctx', version: '0.6.3' } }) });
    const mismatch = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { ...options, run });
    expect(mismatch.projectionProvider.state).toBe('mismatch');
    expect(mismatch.apply.enabled).toBe(false);
  });

  test('readiness maps doctor not-ready and issues to code facts and the fix', () => {
    const f = fixture();
    mkdirSync(join(f.repoRoot, '.codegraph'));
    const calls: Array<{ binary: string; args: readonly string[] }> = [];
    const baseRun = runner(calls, projectionEnvelope(expectedSnapshot));
    const issues = [{ code: 'version-mismatch', message: 'CodeGraph repository status version mismatch' }];
    const run: RunArchctxProcess = (binary, args, options) => {
      if (args[0] !== 'doctor') return baseRun(binary, args, options);
      calls.push({ binary, args });
      return { status: 0, signal: null, stdout: JSON.stringify(doctorEnvelope('not-ready', issues)), stderr: '' };
    };
    const readiness = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { consumerRoot: f.consumerRoot, policy, run });
    expect(readiness.projectionProvider.state).toBe('ready');
    expect(readiness.codeFacts).toEqual({ requirement: 'required', state: 'not-ready', issues });
    expect(readiness.apply.enabled).toBe(false);
    expect(readiness.next).toBe('codegraph index .');
    expect(calls.map(({ args }) => args[0])).toEqual(['capabilities', 'doctor']);
  });

  test('readiness keeps doctor failures closed and preserves unavailable diagnostics', () => {
    const f = fixture();
    const baseRun = runner([], projectionEnvelope(expectedSnapshot));
    let doctor = doctorEnvelope('unknown') as unknown;
    const run: RunArchctxProcess = (binary, args, options) => args[0] === 'doctor'
      ? { status: 0, signal: null, stderr: '', stdout: JSON.stringify(doctor) }
      : baseRun(binary, args, options);
    const options = { consumerRoot: f.consumerRoot, policy, run };
    const invalid = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, options);
    expect(invalid.projectionProvider.state).toBe('error');
    expect(invalid.projectionProvider.reason).toContain('RH_ARCHCTX_DOCTOR_INVALID');
    expect(invalid.apply.enabled).toBe(false);
    const facts = { schemaVersion: 'archcontext.repository-code-facts/v1', state: 'unavailable' as const, requiredVersion: '1.6.4', reasonCode: 'codegraph-unavailable', message: 'CodeGraph binary is unavailable' };
    doctor = { ...doctorEnvelope(), data: { codeFacts: facts } };
    const unavailable = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, options);
    expect(unavailable.codeFacts).toEqual({ requirement: 'required', state: facts.state, issues: [], reasonCode: facts.reasonCode, message: facts.message });
    expect(unavailable.apply.enabled).toBe(false);
    expect(unavailable.next).toBe('rh update');
  });

  test('a ready doctor keeps the adoption step for an incomplete model', () => {
    const f = fixture();
    const baseRun = runner([], projectionEnvelope(expectedSnapshot));
    const run: RunArchctxProcess = (binary, args, options) => args[0] === 'doctor'
      ? { status: 0, signal: null, stderr: '', stdout: JSON.stringify(doctorEnvelope('ready')) }
      : baseRun(binary, args, options);
    const readiness = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { consumerRoot: f.consumerRoot, policy, run });
    expect(readiness.codeFacts.state).toBe('ready');
    expect(readiness.apply.enabled).toBe(false);
    // The notice names the file relative to the package, so the source tree and the bundle print the same valid reference.
    const reference = /\((assets\/\S+worker\.md) in the repo-harness package\)\.$/.exec(readiness.next!)?.[1];
    expect(reference).toBe('assets/skill-commands/repo-harness-architecture/references/worker.md');
    expect(readiness.next).not.toContain(PACKAGE_ROOT);
    expect(readFileSync(join(PACKAGE_ROOT, reference!), 'utf8')).toContain('## Adopt ArchContext in a repository');
  });

  describe('committed projection manifest compatibility', () => {
    let node: string | undefined;
    const withManifest = (f: ReturnType<typeof fixture>, contents: string) => {
      mkdirSync(join(f.repoRoot, 'docs', 'architecture'), { recursive: true });
      writeFileSync(join(f.repoRoot, 'docs', 'architecture', '.projection-manifest.json'), contents);
    };
    const manifest = (floor: string, schema = 'v4') => JSON.stringify({
      schemaVersion: `archcontext.architecture-docs-projection-manifest/${schema}`,
      rendererVersion: 'archcontext.docs-renderer/v6',
      minimumRendererVersion: floor,
      profile: 'repo-harness/v1',
    });
    const readiness = (f: ReturnType<typeof fixture>) => {
      // The manifest reader is filesystem-only. Keep the version probe's
      // executable outside the fixture root that afterEach removes on Windows.
      if (!node) {
        const bin = mkdtempSync(join(tmpdir(), 'repo-harness-manifest-node-'));
        stubRoots.push(bin);
        node = writeNodeStub(join(bin, 'node'), { version: '24.1.0' });
      }
      return inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, {
        consumerRoot: f.consumerRoot, policy, env: { REPO_HARNESS_NODE_BIN: node }, run: runner([], projectionEnvelope(expectedSnapshot)),
      });
    };

    test.each([
      ['a v4 renderer floor newer than the installed archctx', 'archcontext.docs-renderer/v7', 'v4', 'minimumRendererVersion is unsupported by this engine'],
      ['a v3 renderer floor newer than the installed archctx', 'archcontext.docs-renderer/v7', 'v3', 'minimumRendererVersion is unsupported by this engine'],
      ['a v5 manifest', 'archcontext.docs-renderer/v6', 'v5', 'schema is unsupported by this engine'],
    ])('%s is incompatible, not upgrade-required, and keeps apply disabled', (_name, floor, schema, issue) => {
      const f = fixture({ git: false });
      withManifest(f, manifest(floor, schema));
      const result = readiness(f);
      expect(result.projectionProvider.state).toBe('mismatch');
      expect(result.projectionProvider.reasonCode).toBe('projection-manifest-incompatible');
      expect(result.projectionProvider.reason).toContain(issue);
      expect(result.apply.enabled).toBe(false);
    });

    test('a floor the installed archctx meets stays ready', () => {
      const f = fixture({ git: false });
      withManifest(f, manifest('archcontext.docs-renderer/v6'));
      expect(readiness(f).projectionProvider.state).toBe('ready');
    });

    test('a v3 manifest whose floor the installed archctx meets is not ready and keeps apply disabled', () => {
      const f = fixture({ git: false });
      withManifest(f, manifest('archcontext.docs-renderer/v6', 'v3'));
      const result = readiness(f);
      expect(result.projectionProvider.state).toBe('mismatch');
      expect(result.projectionProvider.reasonCode).toBe('projection-manifest-upgrade-required');
      expect(result.apply.enabled).toBe(false);
    });

    test('a malformed committed manifest fails closed', () => {
      const f = fixture({ git: false });
      withManifest(f, '{not json');
      const result = readiness(f);
      expect(result.projectionProvider.state).toBe('error');
      expect(result.projectionProvider.reason).toContain('is not valid JSON');
      expect(result.apply.enabled).toBe(false);
    });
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
      `  archctxCapabilities(${JSON.stringify(f.repoRoot)}, { consumerRoot: ${JSON.stringify(f.consumerRoot)}, policy: { provider: 'archctx', applyMode: 'manual', requiredVersion: '${ARCHCTX_REQUIRED_VERSION}', timeoutMs: ${providerBudgetMs} }, env: providerEnv, deadlineMs: started + ${providerBudgetMs} });`,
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

  test('exposes projection commands without a separate acceptance authority', () => {
    const command = buildArchitectureProjectionCommand();
    expect(command.commands.map((entry) => entry.name())).toEqual(['policy', 'status', 'check', 'plan', 'apply', 'adopt', 'slice', 'anchors', 'render-check', 'hand-edits', 'publish']);
    for (const name of ['check', 'plan', 'apply', 'adopt', 'publish']) {
      const subcommand = command.commands.find((candidate) => candidate.name() === name);
      expect(subcommand!.options.map((option) => option.long)).not.toContain('--accepted-change-set-id');
      expect(subcommand!.options.map((option) => option.long)).not.toContain('--approval-reference');
    }
    // The rolling target and the acceptance flag are fixed in architectureWriterArgs; publish only exposes --base-sha.
    expect(
      command.commands.find((candidate) => candidate.name() === 'publish')!.options.map((option) => option.long),
    ).toEqual(['--base-sha']);
  });

  test('writer delegates a fixed rolling target to archctx with explicit state; follow runs once per iteration', () => {
    const status = architectureWriterArgs('status', '/tmp/writer-state');
    expect(status).toEqual(['projection', 'publish-status', '--remote', 'origin', '--base', 'main', '--json']);
    expect(status).not.toContain('--accept-observed-major-change');
    const once = architectureWriterArgs('once', '/tmp/writer-state');
    expect(once).toEqual(['projection', 'publish', '--remote', 'origin', '--base', 'main', '--branch', 'archctx/projection', '--publisher', 'gh', '--accept-observed-major-change', '--json']);
    const sha = 'a'.repeat(40);
    expect(architectureWriterArgs('once', '/tmp/writer-state', { baseSha: sha })).toEqual([...once, '--base-sha', sha]);
    expect(architectureWriterArgs('follow', '/tmp/writer-state')).toEqual(once);
    expect(() => architectureWriterArgs('status', '/tmp/writer-state', { baseSha: sha })).toThrow('once mode');
    expect(() => architectureWriterArgs('follow', '/tmp/writer-state', { baseSha: sha })).toThrow('once mode');
    expect(() => architectureWriterArgs('once', '/tmp/writer-state', { baseSha: 'not-a-sha' })).toThrow('40-character');
    expect(() => architectureWriterArgs('once', undefined)).toThrow('ARCHCONTEXT_STATE_DIR');
    expect(() => architectureWriterArgs('once', 'relative')).toThrow('absolute');
    expect(() => architectureWriterArgs('push-main', '/tmp/writer-state')).toThrow('Usage');
  });

  test('follow publishes only from an installed checkout at origin/main and restarts after each update', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-writer-follow-'));
    roots.push(root);
    const git = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const [checkout, author] = ['checkout', 'author'].map((name) => join(root, name));
    const push = (message: string, dependencies: Record<string, string> = {}) => {
      writeFileSync(join(author, 'package.json'), `${JSON.stringify({ name: 'writer-fixture', version: '0.0.0', dependencies })}\n`);
      git(author, ['commit', '-q', '--allow-empty', '-am', message]);
      git(author, ['push', '-q', 'origin', 'HEAD:main']);
      return git(author, ['rev-parse', 'HEAD']);
    };
    git(root, ['init', '-q', '--bare', '-b', 'main', 'origin.git']);
    git(root, ['clone', '-q', 'origin.git', 'author']);
    writeFileSync(join(author, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(author, 'package.json'), '{}\n');
    git(author, ['add', '.']);
    const one = push('one');
    git(root, ['clone', '-q', 'origin.git', 'checkout']);
    const follow = async (runningHead: string, waits: boolean[] = []) => {
      const seen = { published: 0, stdout: [] as string[], stderr: [] as string[] };
      const code = await followArchitectureWriter(checkout, runningHead, process.execPath, {
        publishOnce: async () => { seen.published += 1; return 0; },
        wait: async () => waits.shift() ?? true,
        stdout: (line) => seen.stdout.push(line),
        stderr: (line) => seen.stderr.push(line),
      });
      const result = (lines: string[]) => lines.map((line) => JSON.parse(line) as { result: string; code?: string; head?: string | null; target?: string | null });
      return { code, published: seen.published, stdout: result(seen.stdout), stderr: result(seen.stderr), head: git(checkout, ['rev-parse', 'HEAD']) };
    };
    const refused = (run: Awaited<ReturnType<typeof follow>>, head: string, target: string | null) => {
      expect(run).toMatchObject({ code: 0, published: 0, head });
      expect(run.stderr).toEqual([expect.objectContaining({ result: 'update-failed', code: 'writer_update_failed', head, target })]);
    };

    // A checkout with no install proof installs and restarts before it publishes.
    expect(await follow(one)).toMatchObject({ code: WRITER_RESTART_EXIT_CODE, published: 0, head: one });
    expect(await follow(one)).toMatchObject({ code: 0, published: 1, stderr: [], head: one });

    // A failed fetch publishes nothing; repeated failures write one notice and a stdout line per try.
    const url = git(checkout, ['remote', 'get-url', 'origin']);
    git(checkout, ['remote', 'set-url', 'origin', join(root, 'missing.git')]);
    const offline = await follow(one, [false, true]);
    refused(offline, one, null);
    expect(offline.stdout.map((line) => line.result)).toEqual(['update-failed', 'update-failed']);
    git(checkout, ['remote', 'set-url', 'origin', url]);

    // A dirty checkout refuses the fast-forward.
    const two = push('two');
    writeFileSync(join(checkout, 'local.txt'), 'operator edit\n');
    refused(await follow(one), one, two);
    rmSync(join(checkout, 'local.txt'));
    expect(await follow(one)).toMatchObject({ code: WRITER_RESTART_EXIT_CODE, published: 0, head: two });

    // A dirty checkout already at main refuses to publish.
    writeFileSync(join(checkout, 'local.txt'), 'operator edit\n');
    refused(await follow(two), two, two);
    rmSync(join(checkout, 'local.txt'));

    // An install failure keeps refusing after a restart on the fast-forwarded HEAD.
    const three = push('three', { missing: 'file:./missing' });
    refused(await follow(two), three, three);
    refused(await follow(three), three, three);

    // Each later main update restarts once, then the current checkout publishes.
    const four = push('four');
    expect(await follow(three)).toMatchObject({ code: WRITER_RESTART_EXIT_CODE, published: 0, head: four });
    const five = push('five');
    expect(await follow(four)).toMatchObject({ code: WRITER_RESTART_EXIT_CODE, published: 0, head: five });
    expect(await follow(five)).toMatchObject({ code: 0, published: 1, head: five });

    // A checkout that diverged from main refuses the non-fast-forward.
    git(checkout, ['commit', '-q', '--allow-empty', '-m', 'local']);
    const local = git(checkout, ['rev-parse', 'HEAD']);
    refused(await follow(five), local, five);
    const six = push('six');
    refused(await follow(five), local, six);
  });

  test('publish status runs the package-local archctx writer status in the target repository', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-publish-'));
    roots.push(root);
    const [home, stateDir] = ['home', 'state'].map((name) => join(root, name));
    for (const dir of [home, stateDir]) mkdirSync(dir);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ARCHCONTEXT_STATE_DIR: stateDir };
    recordPluginSelection(env);
    const git = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, env, stdio: 'ignore' });
    const repository = (name: string) => {
      const repo = join(root, name);
      mkdirSync(repo);
      git(root, ['init', '-q', '--bare', `${repo}.git`]);
      git(repo, ['init', '-q', '-b', 'main']);
      git(repo, ['commit', '-q', '--allow-empty', '-m', name]);
      git(repo, ['remote', 'add', 'origin', `${repo}.git`]);
      git(repo, ['push', '-q', 'origin', 'main']);
      return repo;
    };
    const repo = repository('repo');
    const other = repository('other');

    // Run from a subdirectory: the command must target the git top level.
    const nested = join(repo, 'nested');
    mkdirSync(nested);
    const linkedWorktree = join(root, 'linked-worktree');
    git(repo, ['worktree', 'add', '-q', '--detach', linkedWorktree, 'HEAD']);
    const runStatusCli = (cwd: string) => {
      const cli = spawnSync(process.execPath, [CLI_ENTRY, 'arch', 'projection', 'publish', 'status'], { cwd, env, encoding: 'utf8', timeout: 60_000 });
      expect(cli.status, cli.stderr).toBe(0);
      return JSON.parse(cli.stdout) as { ok: boolean; data: { schemaVersion: string; remote: string; base: string; worktreePath: string } };
    };
    const published = runStatusCli(nested);
    const publishedFromRepo = runStatusCli(repo);
    const publishedFromLinked = runStatusCli(linkedWorktree);
    const publishedFromOther = runStatusCli(other);
    expect(published.ok).toBe(true);
    expect(published.data).toMatchObject({ schemaVersion: 'archcontext.projection-publish-status/v1', remote: 'origin', base: 'main' });
    expect([stateDir, realpathSync(stateDir)].some((dir) => published.data.worktreePath.startsWith(join(dir, 'repositories')))).toBe(true);
    expect(published).toEqual(publishedFromRepo);
    expect(publishedFromLinked).toEqual(publishedFromRepo);
    expect(publishedFromOther).not.toEqual(publishedFromRepo);

    // archctx runs inside an isolated per-repository writer skeleton under stateDir rather than the user checkout.
    const archctx = resolvePackageLocalArchctx(PACKAGE_ROOT);
    const direct = (cwd: string) => JSON.parse(execFileSync(resolveCompatibleNodeRuntime(env), [archctx.binaryPath, ...architectureWriterArgs('status', stateDir)], { cwd, env, encoding: 'utf8' })) as unknown;
    expect(published).toEqual(direct(ensureIsolatedWriterRepository(stateDir, repo)) as never);
    expect(published).not.toEqual(direct(ensureIsolatedWriterRepository(stateDir, other)) as never);
  });

  test.each([
    ['no state dir', undefined, 'status', 'ARCHCONTEXT_STATE_DIR must be an explicit absolute path'],
    ['a relative state dir', 'writer-state', 'status', 'ARCHCONTEXT_STATE_DIR must be an explicit absolute path'],
    ['an unknown mode', 'absolute', 'push-main', 'Usage: rh arch projection publish <status|once|follow>'],
  ])('publish refuses %s without creating writer state', (_case, stateDir, mode, message) => {
    const cwd = mkdtempSync(join(tmpdir(), 'repo-harness-publish-refusal-'));
    roots.push(cwd);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd, stdio: 'ignore' });
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: cwd };
    delete env.ARCHCONTEXT_STATE_DIR;
    recordPluginSelection(env);
    if (stateDir) env.ARCHCONTEXT_STATE_DIR = stateDir === 'absolute' ? join(cwd, 'writer-state') : stateDir;
    const result = spawnSync(process.execPath, [CLI_ENTRY, 'arch', 'projection', 'publish', mode], { cwd, env, encoding: 'utf8', timeout: 60_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stdout).toBe('');
    expect(existsSync(join(cwd, 'writer-state'))).toBe(false);
  });

  test('docs anchors runs read-only archctx docs anchors after the handshake and decodes its report', () => {
    const f = fixture();
    const calls: Array<readonly string[]> = [];
    const report = {
      schemaVersion: 'archcontext.docs-anchors/v1', profile: 'repo-harness/v1', codeGraph: { availability: 'ready' },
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
    expect(() => readArchitectureDocsAnchors(f.repoRoot, { consumerRoot: f.consumerRoot, policy: { ...policy, provider: 'disabled', applyMode: 'disabled' }, run: run(report) }))
      .toThrow('architecture projection provider is disabled');
  });

  test('manual command exit status distinguishes clean/planned from human and failure outcomes', () => {
    expect(architectureProjectionExitCode('check', 'noop')).toBe(0);
    expect(architectureProjectionExitCode('check', 'planned')).toBe(1);
    expect(architectureProjectionExitCode('plan', 'planned')).toBe(0);
    expect(architectureProjectionExitCode('apply', 'applied')).toBe(0);
    expect(architectureProjectionExitCode('adopt', 'applied')).toBe(0);
    expect(architectureProjectionExitCode('check', 'applied')).toBe(1);
    expect(architectureProjectionExitCode('plan', 'applied')).toBe(1);
    for (const status of ['adoption-required', 'human-action-required', 'blocked', 'retryable-failure', 'permanent-failure']) {
      expect(architectureProjectionExitCode('plan', status)).toBe(1);
    }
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
      architecture: { projection_provider: 'archctx', projection_apply: 'manual' },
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
    expect(readiness.next).toBe('codegraph init -y .');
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
    const readiness = inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { consumerRoot: f.consumerRoot, policy: { ...policy, provider: 'disabled', applyMode: 'disabled' }, run: runner(calls, projectionEnvelope(expectedSnapshot)) });
    expect(readiness.projectionProvider.state).toBe('disabled');
    expect(calls).toHaveLength(0);
  });

  test('does not enable apply for a partial model that lacks manifest and product authority', () => {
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
      run: runner(calls, projectionEnvelope(expectedSnapshot)),
    });
    expect(readiness.projectionProvider.state).toBe('ready');
    expect(readiness.codeFacts.state).toBe('index-missing');
    expect(readiness.projectionProvider.command).toEqual([realpathSync(node), resolvePackageLocalArchctx(f.consumerRoot).binaryPath]);
    expect(readiness.modelAuthority.ready).toBe(true);
    expect(readiness.apply.enabled).toBe(false);
    expect(readiness.next).toBe('codegraph init -y .');
  });

  test('keeps the adoption step until the capability loader accepts the model', () => {
    const f = fixture();
    copyFileSync(join(import.meta.dir, '..', '.archcontext', 'manifest.yaml'), join(f.repoRoot, '.archcontext', 'manifest.yaml'));
    writeFileSync(join(f.repoRoot, '.archcontext', 'product.yaml'), 'name: fixture\n');
    const nodes = join(f.repoRoot, '.archcontext', 'model', 'nodes');
    const inspect = () => inspectArchitectureProjectionReadiness(f.repoRoot, architectureModelReady, { policy: { ...policy, provider: 'disabled', applyMode: 'disabled' } });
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
      policy: { ...policy, provider: 'disabled', applyMode: 'disabled' },
      env: pathOnlyEnv,
      trustedNodeCandidateSource: () => [],
    });
    // Model reads need archctx even when projection is disabled; the runtime fault is not hidden as "not adopted".
    expect(readiness.projectionProvider).toMatchObject({ provider: 'disabled', state: 'error' });
    expect(readiness.projectionProvider.reason).toContain(`requires Node ${ARCHCONTEXT_NODE_RANGE}`);
    expect(readiness.apply.enabled).toBe(false);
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

  test('handshakes capabilities then maps a validated projection result', () => {
    const f = fixture();
    const calls: Array<{ binary: string; args: readonly string[] }> = [];
    const projectionRequest = request();
    projectionRequest.acceptedChange = {
      changeSetId: 'changeset.add-capability',
      eventId: 'event.user-accepted',
      reasonCodes: ['node-added', 'ownership-changed'],
      affectedNodeIds: ['capability.runtime', 'capability.workflow'],
    };
    const result = runArchitectureProjection(projectionRequest, f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: runner(calls, projectionEnvelope(projectionRequest.expected)), env: { ...process.env, PATH: join(f.root, 'conflicting-path') } });
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.binary === realpathSync(f.binary))).toBe(true);
    expect(calls[0]!.args).toEqual(['capabilities', '--json']);
    expect(calls[1]!.args.slice(0, 3)).toEqual(['projection', 'run', '--request-json']);
    expect(JSON.parse(calls[1]!.args[3]!)).toEqual(projectionRequest);
    expect(result.status).toBe('planned');
    expect(result.files).toEqual([{ path: 'docs/architecture/index.md', action: 'create', preimageDigest: null, outputDigest: digest('7') }]);
    expect(projectionResultInvariantIssues(result)).toEqual([]);
    const { receiptDigest, ...payload } = result;
    expect(receiptDigest).toBe(projectionResultReceiptDigest(payload));
  });

  test('reads the expected snapshot from archctx projection snapshot without a handshake', () => {
    const f = fixture();
    const calls: Array<{ binary: string; args: readonly string[] }> = [];
    expect(readArchitectureProjectionSnapshot(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: runner(calls, projectionEnvelope(expectedSnapshot)) })).toEqual(expectedSnapshot);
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

  test('refuses apply and adopt while projection apply is disabled', () => {
    const f = fixture();
    const projectionRequest = request();
    for (const mode of ['apply', 'adopt'] as const) {
      projectionRequest.mode = mode;
      expect(() => runArchitectureProjection(projectionRequest, f.repoRoot, { consumerRoot: f.consumerRoot, policy: { ...policy, applyMode: 'disabled' }, run: runner([], projectionEnvelope(projectionRequest.expected)) })).toThrow('apply is disabled');
    }
  });

  test('tracks the packed node/v2 integration proof without a stale node/v1 dependency', () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8')) as any;
    const readback = JSON.parse(readFileSync(join(import.meta.dir, '..', 'docs', 'verification', 'axr5-archctx-clean-room-readback.json'), 'utf8')) as any;
    expect(manifest.devDependencies?.['archctx-contracts']).toBeUndefined();
    expect(manifest.scripts?.['check:archctx-integration']).toBe('bun scripts/axr5-archctx-clean-room.ts');
    expect(readback.status).toBe('verified');
    expect(readback.packages.contracts.version).toBe(ARCHCTX_REQUIRED_VERSION);
    expect(Object.keys(readback.packages.contracts).sort()).toEqual(['file', 'name', 'version']);
    expect(Object.keys(readback.packages.archctx).sort()).toEqual(['file', 'name', 'version']);
    expect(readback.consumer.authoritativeNodeSchema).toBe('archcontext.node/v2');
    expect(readback.consumer.authoritativeNodeSchemaDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(readback.consumer.projection.codeGraph.codeGraphStatus).toBe('ready');
    expect(readback.consumer.inProcessNoDaemon).toEqual({ daemonCommandAbsent: true, noDaemonArtifacts: true });
    expect(readback.consumer.fixedPoint).toMatchObject({
      applyStatus: 'applied',
      checkStatus: 'noop',
      checkRenderEquivalent: true,
      secondApplyStatus: 'noop',
      secondApplyFiles: 0,
    });
    expect(readback.source.dirtySourceUsed).toBe(false);
  });

  test('rejects corrupt JSON and results outside the published contract', () => {
    const f = fixture();
    const projectionRequest = request();
    const validEnvelope = projectionEnvelope(projectionRequest.expected);
    expect(() => runArchitectureProjection(projectionRequest, f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: () => ({ status: 0, signal: null, stdout: '{', stderr: '' }) })).toThrow('corrupt JSON');

    const corrupt = structuredClone(validEnvelope) as any;
    corrupt.data.refreshSignals = [{}];
    expect(() => runArchitectureProjection(projectionRequest, f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: runner([], corrupt) })).toThrow('projection result invalid: $.refreshSignals[0]');

    const forged = structuredClone(validEnvelope) as any;
    forged.data.receiptDigest = digest('f');
    expect(() => runArchitectureProjection(projectionRequest, f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: runner([], forged) })).toThrow('receiptDigest must match the canonical projection result payload');

    const legacy = structuredClone(validEnvelope) as any;
    legacy.data.schemaVersion = 'archcontext.projection-result/v1';
    expect(() => runArchitectureProjection(projectionRequest, f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: runner([], legacy) })).toThrow('projection result invalid: $.schemaVersion');

    const otherRequest = structuredClone(validEnvelope) as any;
    otherRequest.data.requestId = 'request.other';
    const { receiptDigest: _old, ...payload } = otherRequest.data;
    otherRequest.data.receiptDigest = projectionResultReceiptDigest(payload);
    expect(() => runArchitectureProjection(projectionRequest, f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: runner([], otherRequest) })).toThrow('requestId mismatch');
  });

  test('distinguishes pre-write failure, committed reconciliation, and consumed noop', () => {
    const f = fixture();
    const acceptedChange: NonNullable<ProjectionRequestV1['acceptedChange']> = {
      changeSetId: 'changeset.user-accepted', eventId: 'event.user-accepted',
      reasonCodes: ['responsibility-changed'],
      affectedNodeIds: ['capability.test.core'],
    };
    const initial = request();
    initial.mode = 'apply';
    initial.requestId = 'request.apply.initial';
    initial.acceptedChange = acceptedChange;
    const originalExpected = initial.expected;
    let projectionCalls = 0;
    let ownedWrites = 0;
    let humanAcceptances = 0;
    const run: RunArchctxProcess = (_binary, args) => {
      if (args[0] === 'capabilities') return { status: 0, signal: null, stdout: JSON.stringify(capabilities()), stderr: '' };
      projectionCalls += 1;
      const wireRequest = JSON.parse(args[3]!) as ProjectionRequestV1;
      if (projectionCalls === 1) {
        ownedWrites += 1;
        humanAcceptances += 1;
        writeFileSync(join(f.repoRoot, 'src', 'core', 'concurrent.ts'), 'export const concurrent = true;\n');
        return { status: 0, signal: null, stdout: JSON.stringify(applyEnvelope(wireRequest.requestId, originalExpected, acceptedChange, 'applied-reconcile-required')), stderr: 'warning: projection post-apply worktree digest diverged from the accepted snapshot' };
      }
      return {
        status: 0,
        signal: null,
        stdout: JSON.stringify(applyEnvelope(wireRequest.requestId, originalExpected, acceptedChange, projectionCalls === 2 ? 'applied' : 'noop')),
        stderr: '',
      };
    };

    const first = runArchitectureProjection(initial, f.repoRoot, { consumerRoot: f.consumerRoot, policy, run });
    expect(first.status).toBe('applied-reconcile-required');
    expect(first.refreshSignals).toEqual([]);
    expect(first.applyReceipt?.applyId).toBe(digest('a'));

    const retry = { ...initial, requestId: 'request.apply.retry', expected: { ...expectedSnapshot, worktreeDigest: digest('9') } };
    const second = runArchitectureProjection(retry, f.repoRoot, { consumerRoot: f.consumerRoot, policy, run });
    expect(second.status).toBe('applied');
    expect(second.refreshSignals).toHaveLength(1);

    const third = runArchitectureProjection({ ...retry, requestId: 'request.apply.noop' }, f.repoRoot, { consumerRoot: f.consumerRoot, policy, run });
    expect(third.status).toBe('noop');
    expect(third.refreshSignals).toEqual([]);
    expect(projectionCalls).toBe(3);
    expect(ownedWrites).toBe(1);
    expect(humanAcceptances).toBe(1);
  });

  test('pre-write provider failure remains fail-closed', () => {
    const f = fixture();
    const projectionRequest = request();
    projectionRequest.mode = 'apply';
    projectionRequest.acceptedChange = { changeSetId: 'changeset.stale', eventId: 'event.stale', reasonCodes: ['responsibility-changed'], affectedNodeIds: ['capability.test.core'] };
    const run: RunArchctxProcess = (_binary, args) => args[0] === 'capabilities'
      ? { status: 0, signal: null, stdout: JSON.stringify(capabilities()), stderr: '' }
      : { status: 1, signal: null, stdout: '', stderr: 'AC_PRECONDITION_FAILED: expected snapshot is stale' };
    expect(() => runArchitectureProjection(projectionRequest, f.repoRoot, { consumerRoot: f.consumerRoot, policy, run })).toThrow('expected snapshot is stale');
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
    const manifest = JSON.parse(readFileSync(join(sourceRoot, 'package.json'), 'utf8'));
    manifest.dependencies = { '@colbymchenry/codegraph': '1.0.0' };
    writeFileSync(join(sourceRoot, 'package.json'), JSON.stringify(manifest));
    writeFileSync(f.binary, `console.log(JSON.stringify(${JSON.stringify(capabilities())}));`);
    for (const name of ['archctx-contracts', '@colbymchenry/codegraph']) {
      const root = join(globalRoot, 'node_modules', name);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    }
    cpSync(sourceRoot, selectedRoot, { recursive: true });
    cpSync(selectedRoot, nestedRoot, { recursive: true });
    expect(createRequire(join(harnessRoot, 'package.json')).resolve('archctx/package.json')).toBe(join(nestedRoot, 'package.json'));
    rmSync(nestedRoot, { recursive: true });
    const env = { ...process.env, BUN_INSTALL: bunRoot };
    expect(ARCHITECTURE_SETUP_PROVIDER.readManagedPackages(harnessRoot, f.repoRoot, env).status).toBe('ready');
    rmSync(selectedRoot, { recursive: true });
    expect(ARCHITECTURE_SETUP_PROVIDER.readManagedPackages(harnessRoot, f.repoRoot, env).status).toBe('package-mismatch');
  });

  test('projection failure preserves typed provider message beyond diagnostic truncation', () => {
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
    try { runArchitectureProjection(request(), f.repoRoot, { consumerRoot: f.consumerRoot, policy, run }); }
    catch (error) { message = (error as Error).message; }
    expect(message).toContain('runtime 0.2.3 requires replacement');
    expect(message).not.toContain('daemon upgrade');
    expect(calls.map((args) => args[0])).toEqual(['capabilities', 'projection']);
  });

  test('untyped stderr and wrong envelope schemas never produce a reset recommendation', () => {
    const f = fixture();
    for (const schemaVersion of ['unknown', 'archcontext.envelope/v1']) {
      const run: RunArchctxProcess = (_binary, args) => ({ status: args[0] === 'capabilities' ? 0 : 1, signal: null,
        stdout: JSON.stringify(args[0] === 'capabilities' ? capabilities() : { schemaVersion, ok: false, error: { code: 'AC_RUNTIME_VERSION_UNSUPPORTED', action: 'unknown', message: 'not authority' } }),
        stderr: 'AC_RUNTIME_VERSION_UNSUPPORTED' });
      expect(() => runArchitectureProjection(request(), f.repoRoot, { consumerRoot: f.consumerRoot, policy, run }))
        .toThrow('invalid envelope');
    }
  });
});


describe('single-writer observations', () => {
  test('render equivalence rejects output drift and incomplete coverage, and names a shared path once', () => {
    const result: ProjectionResultV3 = projectionEnvelope(request().expected).data;
    result.status = 'planned';
    result.humanActions = [];
    const change = (targetId: string, path: string) => ({ targetId, path, affectedCapabilityIds: [], outputChanged: false, semanticChanged: false, proofChanged: false,
      plannedAction: 'none' as const, classification: 'unchanged' as const, reasonCodes: [] });
    result.changes = [change('projection_target.agent-context.agents.a', 'AGENTS.md'), change('projection_target.agent-context.agents.b', 'AGENTS.md'), change('target.a', 'docs/architecture/a.md')];
    expect(summarizeArchitectureRender(result)).toMatchObject({ renderEquivalent: true, differingPaths: [] });
    expect(summarizeArchitectureRender(result).differingTargets).toEqual([]);
    for (const entry of result.changes) entry.outputChanged = true;
    // Affected capability ids never decide the target class; a layout change does.
    result.changes[2]!.affectedCapabilityIds = ['capability.a'];
    result.changes[2]!.reasonCodes = ['target-added'];
    expect(summarizeArchitectureRender(result)).toMatchObject({ renderEquivalent: false, differingPaths: ['AGENTS.md', 'docs/architecture/a.md'], differingTargets: [
      { targetId: 'projection_target.agent-context.agents.a', layoutChanged: false }, { targetId: 'projection_target.agent-context.agents.b', layoutChanged: false }, { targetId: 'target.a', layoutChanged: true }] });
    result.status = 'planned-partial';
    expect(summarizeArchitectureRender(result).renderEquivalent).toBeNull();
    result.status = 'human-action-required';
    expect(summarizeArchitectureRender(result).renderEquivalent).toBeNull();
    delete result.changes;
    expect(() => summarizeArchitectureRender(result)).toThrow('omitted per-target changes');
  });

  test('the daily verdict ends the lag of a difference at 3 h and gives no grace to an incomplete check', () => {
    const now = new Date('2026-11-12T12:00:00Z');
    const since = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
    const differs = { renderEquivalent: false, humanActions: [] };
    expect(classifyArchitectureFreshness(differs, since(2.99), now)).toBe('lag');
    expect(classifyArchitectureFreshness(differs, since(3), now)).toBe('stale');
    expect(classifyArchitectureFreshness({ renderEquivalent: null, humanActions: [] }, since(0), now)).toBe('incomplete');
  });

  // Rounds 1 and 2 of PR #2714: the target class comes from the committed manifest row, and the inputs from archctx resolve.
  const MODEL = '.archcontext/model/nodes/n.yaml';
  const row = (type: string, id?: string) => ({ type: type as 'entity-summary', scope: id === undefined ? { kind: 'diagram' as const } : { kind: 'entity' as const, id, entityKind: 'capability' } });
  const authority = {
    committedRows: { summary: row('entity-summary', 'capability.d.x'), agents: row('agent-context', 'capability.d.x'), topology: row('diagram-runtime-topology'),
      history: row('architecture-history'), unknown: row('entity-summary', 'capability.missing.example') },
    capabilityNodeIds: new Set(['capability.d.x', 'capability.d.y']),
    ownerOf: (path: string) => ({ 'src/y.ts': 'capability.d.y', 'docs/x.md': 'capability.d.x', 'shared.ts': null } as Record<string, string | null>)[path],
  };
  const target = (targetId: string, layoutChanged = false) => ({ targetId, layoutChanged });
  const commit = (sha: string, path: string, rendererChanged = false) => ({ sha, paths: [path], rendererChanged });
  const unrelated = commit('u', 'product.txt');
  test.each([
    ['no differing target', [], [commit('x', 'docs/x.md')], 'm'],
    ['capability target: owned Markdown path after an unrelated commit (r2 F2)', [target('summary')], [unrelated, commit('y', 'src/y.ts'), commit('x', 'docs/x.md')], 'x'],
    ['agent-context target: path archctx names no single owner of', [target('agents')], [unrelated, commit('s', 'shared.ts')], 's'],
    ['capability target: no input after M', [target('summary')], [unrelated, commit('y', 'src/y.ts')], 'm'],
    ['whole-model target: young model commit after an old unrelated commit (r1 F1)', [target('topology')], [unrelated, commit('n', MODEL)], 'n'],
    ['whole-model target: another capability path, archctx named affected ids (r2 F1)', [target('history')], [unrelated, commit('y', 'src/y.ts')], 'y'],
    ['whole-model target: no input after M (r1 F1)', [target('topology')], [unrelated], 'm'],
    ['added or removed target: model and renderer only', [target('gone', true)], [commit('y', 'src/y.ts'), commit('r', 'package.json', true)], 'r'],
  ] as const)('the lag clock starts at the first input change of a differing target, else at M: %s', (_name, targets, commits, start) => {
    expect(firstRenderChangeCommit('m', commits, targets, authority)).toBe(start);
  });

  // The daily entry calls the rule with no commit when M is HEAD (r3 F1).
  test.each([
    ['a well-formed capability absent from the model (r2 F3)', 'unknown', [unrelated], 'capability.missing.example, which is no capability'],
    ['a target with no committed manifest row', 'orphan', [unrelated], 'has no committed manifest row'],
    ['a capability absent from the model, M is HEAD (r3 F1)', 'unknown', [], 'capability.missing.example, which is no capability'],
    ['a target with no committed manifest row, M is HEAD (r3 F1)', 'orphan', [], 'has no committed manifest row'],
  ] as const)('the lag clock fails closed on %s', (_name, targetId, commits, message) => {
    expect(() => firstRenderChangeCommit('m', commits, [target(targetId)], authority)).toThrow(message);
  });

  test('hand-edit warnings consume only upstream manual-edit codes through the existing client', () => {
    const f = fixture();
    const data = { schemaVersion: 'archcontext.docs-drift/v1', drift: { diffs: [
      { path: 'docs/architecture/a.md', reasonCode: 'projection-generated-region-manually-edited' },
      { path: 'docs/architecture/map.md', reasonCode: 'projection-generated-file-manually-edited' },
      { path: 'docs/architecture/b.md', reasonCode: 'projection-generated-region-stale' },
      { path: 'docs/architecture/.projection-manifest.json', reasonCode: 'projection-manifest-stale' },
    ] } };
    const calls: string[][] = [];
    const result = readArchitectureHandEdits(f.repoRoot, { consumerRoot: f.consumerRoot, policy, run: (_bin, args) => {
      calls.push([...args]);
      return { status: 0, signal: null, stderr: '', stdout: JSON.stringify({ schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'docs.drift', data }) };
    } });
    expect(calls).toEqual([['docs', 'drift', '--profile', 'repo-harness/v1', '--json']]);
    expect(result).toEqual(data.drift.diffs.slice(0, 2));
    expect(() => decodeArchitectureHandEdits({ schemaVersion: data.schemaVersion, drift: {} })).toThrow('omitted diffs');
    expect(() => decodeArchitectureHandEdits({ ...data, drift: { diffs: [{ path: 4, reasonCode: 'projection-generated-file-manually-edited' }] } })).toThrow('invalid');
    expect(() => decodeArchitectureHandEdits({ ...data, schemaVersion: 'other' })).toThrow('schema mismatch');
  });
});

test('does not scan fallback Node locations after explicit or PATH selection', () => {
  const f = fixture();
  const bin = join(f.root, 'node-bin');
  mkdirSync(bin);
  const node = writeNodeStub(join(bin, 'node'), { version: '24.18.0' });
  const inaccessibleFallback = () => { throw new Error('unreadable fallback directory'); };
  expect(resolveCompatibleNodeRuntime({ PATH: '', REPO_HARNESS_NODE_BIN: node }, inaccessibleFallback)).toBe(realpathSync(node));
  expect(resolveCompatibleNodeRuntime({ PATH: bin }, inaccessibleFallback)).toBe(realpathSync(node));
  expect(() => resolveCompatibleNodeRuntime({ PATH: '', REPO_HARNESS_NODE_BIN: 'node' }, inaccessibleFallback)).toThrow('must be an absolute path');
});

test('memoizes node --version probes across repeated ArchctxClient calls with matching env and bypasses tight deadlines', () => {
  if (process.platform === 'win32') return;
  const f = fixture();
  const bin = join(f.root, 'memo-bin');
  const otherBin = join(f.root, 'other-bin');
  mkdirSync(bin);
  mkdirSync(otherBin);
  const countFile = join(f.root, 'probe-count');
  const realNode = resolveCompatibleNodeRuntime(process.env);
  const probeCounter = (dir: string, version: string) => {
    const path = join(dir, 'node');
    writeFileSync(path, [
      '#!/bin/sh',
      `if [ "$1" = "--version" ]; then echo x >> ${JSON.stringify(countFile)}; echo v${version}; exit 0; fi`,
      `exec ${JSON.stringify(realNode)} "$@"`,
      '',
    ].join('\n'));
    chmodSync(path, 0o755);
    return path;
  };
  const countingNode = probeCounter(bin, '24.18.0');
  probeCounter(otherBin, '24.19.0');
  writeFileSync(f.binary, [
    '#!/usr/bin/env node',
    `console.log(JSON.stringify({ schemaVersion: 'archcontext.capabilities/v1', package: { name: 'archctx', version: ${JSON.stringify(ARCHCTX_REQUIRED_VERSION)} } }));`,
    '',
  ].join('\n'));
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:/usr/bin:/bin` };
  delete env.REPO_HARNESS_NODE_BIN;
  for (let i = 0; i < 5; i += 1) {
    const client = new ArchctxClient(f.repoRoot, ARCHCTX_REQUIRED_VERSION, { consumerRoot: f.consumerRoot, env });
    expect((client.json(['capabilities', '--json']) as { package: { version: string } }).package.version).toBe(ARCHCTX_REQUIRED_VERSION);
  }
  expect(readFileSync(countFile, 'utf8').trim().split('\n')).toHaveLength(1);
  // Different PATH invalidates cache key and probes once for the new key.
  expect(resolveCompatibleNodeRuntime({ ...process.env, PATH: `${otherBin}:/usr/bin:/bin` })).toBe(realpathSync(join(otherBin, 'node')));
  expect(readFileSync(countFile, 'utf8').trim().split('\n')).toHaveLength(2);
  // Tight <= 5s caller deadline bypasses cache so the caller timeout controls the probe.
  expect(resolveCompatibleNodeRuntime(env, undefined, { deadlineMs: 4_000, nowMs: () => 0 })).toBe(realpathSync(countingNode));
  expect(readFileSync(countFile, 'utf8').trim().split('\n')).toHaveLength(3);
  // Removing a cached binary evicts its cache entry and re-probes the next compatible PATH entry.
  const combinedEnv: NodeJS.ProcessEnv = { ...env, PATH: `${bin}:${otherBin}:/usr/bin:/bin` };
  expect(resolveCompatibleNodeRuntime(combinedEnv)).toBe(realpathSync(countingNode));
  const beforeEvict = readFileSync(countFile, 'utf8').trim().split('\n').length;
  rmSync(countingNode);
  expect(resolveCompatibleNodeRuntime(combinedEnv)).toBe(realpathSync(join(otherBin, 'node')));
  expect(readFileSync(countFile, 'utf8').trim().split('\n')).toHaveLength(beforeEvict + 1);
});

describe('rolling projection publish window', () => {
  test('defaults to a fixed daily local time and validates window overrides fail-closed', () => {
    expect(DEFAULT_PROJECTION_PUBLISH_TIME).toBe('02:00');
    expect(resolveProjectionPublishWindowConfig({})).toEqual({
      kind: 'daily_time',
      times: ['02:00'],
    });
    expect(resolveProjectionPublishWindowConfig({
      [PROJECTION_PUBLISH_TIME_ENV_KEY]: '18:30, 02:00',
    })).toEqual({
      kind: 'daily_time',
      times: ['02:00', '18:30'],
    });
    expect(resolveProjectionPublishWindowConfig({
      [PROJECTION_PUBLISH_INTERVAL_ENV_KEY]: '12h',
    })).toEqual({
      kind: 'interval',
      intervalMs: 12 * 3_600_000,
      spec: '12h',
    });

    expect(() => parseProjectionPublishTimes('24:00')).toThrow('HH:MM');
    expect(() => parseProjectionPublishTimes('02:00,02:00')).toThrow('distinct');
    expect(() => parseProjectionPublishIntervalMs('0h')).toThrow('positive duration');
    expect(MAX_PROJECTION_PUBLISH_INTERVAL_MS).toBe(365 * 24 * 60 * 60 * 1000);
    expect(parseProjectionPublishIntervalMs('365d')).toEqual({ intervalMs: MAX_PROJECTION_PUBLISH_INTERVAL_MS, spec: '365d' });
    expect(() => parseProjectionPublishIntervalMs('100000000d')).toThrow('out of range');
    expect(() => parseProjectionPublishIntervalMs('366d')).toThrow('out of range');
    expect(() => evaluateProjectionPublishWindow(
      { kind: 'interval', intervalMs: 8_640_000_000_000_000, spec: 'huge' },
      { protocol: 1, last_published_slot: null, last_published_at: '2026-12-03T02:00:00.000Z', last_published_sha: null },
      new Date('2026-12-04T02:00:00.000Z'),
    )).toThrow('out of Date range');
    expect(() => resolveProjectionPublishWindowConfig({
      [PROJECTION_PUBLISH_TIME_ENV_KEY]: '02:00',
      [PROJECTION_PUBLISH_INTERVAL_ENV_KEY]: '24h',
    })).toThrow('Set only one of');
  });

  test('skips intermediate commits inside the daily window and bypasses only when freshness would fail', () => {
    const config = resolveProjectionPublishWindowConfig({});
    let state = defaultProjectionPublishWindowState();

    const beforeWindow = evaluateProjectionPublishWindow(config, state, new Date(2026, 11, 3, 1, 59, 0));
    expect(beforeWindow.due).toBe(false);
    if (!beforeWindow.due) expect(beforeWindow.reason).toBe('before_daily_window');

    const atWindow = evaluateProjectionPublishWindow(config, state, new Date(2026, 11, 3, 2, 0, 0));
    expect(atWindow).toEqual({ due: true, slot: '2026-12-03@02:00' });

    const sha = 'a'.repeat(40);
    state = recordProjectionPublishWindowSuccess(config, state, new Date(2026, 11, 3, 2, 0, 0), sha);

    for (const hour of [3, 6, 12, 18, 23]) {
      const skipped = evaluateProjectionPublishWindow(config, state, new Date(2026, 11, 3, hour, 30, 0));
      expect(skipped.due).toBe(false);
      if (!skipped.due) expect(skipped.reason).toBe('already_published_in_window');
    }

    const nextEarly = evaluateProjectionPublishWindow(config, state, new Date(2026, 11, 4, 1, 59, 0));
    expect(nextEarly.due).toBe(false);
    if (!nextEarly.due) expect(nextEarly.reason).toBe('before_daily_window');

    const nextDue = evaluateProjectionPublishWindow(config, state, new Date(2026, 11, 4, 2, 0, 0));
    expect(nextDue).toEqual({ due: true, slot: '2026-12-04@02:00' });

    expect(shouldBypassPublishWindowForFreshness('fresh')).toBe(false);
    expect(shouldBypassPublishWindowForFreshness('lag')).toBe(false);
    expect(shouldBypassPublishWindowForFreshness('stale')).toBe(true);
    expect(shouldBypassPublishWindowForFreshness('human-action')).toBe(true);
    expect(shouldBypassPublishWindowForFreshness('incomplete')).toBe(true);
  });

  test('followArchitectureWriter skips intermediate main commits inside one window across restarts and bypasses when freshness fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rh-follow-window-'));
    roots.push(root);
    const origin = join(root, 'origin.git');
    const upstream = join(root, 'upstream');
    const checkout = join(root, 'checkout');
    const stateDir = join(root, 'state');
    const git = (cwd: string | undefined, args: string[]) => execFileSync(
      'git',
      cwd ? ['-C', cwd, ...args] : args,
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();

    git(undefined, ['init', '--bare', origin]);
    git(undefined, ['clone', '--quiet', origin, upstream]);
    git(upstream, ['checkout', '-b', 'main']);
    git(upstream, ['config', 'user.email', 'test@example.com']);
    git(upstream, ['config', 'user.name', 'Test']);
    writeFileSync(join(upstream, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(upstream, 'src.ts'), 'export const step = 0;\n');
    git(upstream, ['add', '.gitignore', 'src.ts']);
    git(upstream, ['commit', '-m', 'init']);
    git(upstream, ['push', '-u', 'origin', 'main']);
    git(origin, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

    git(undefined, ['clone', '--quiet', '--branch', 'main', origin, checkout]);
    git(checkout, ['config', 'user.email', 'test@example.com']);
    git(checkout, ['config', 'user.name', 'Test']);
    let head = git(checkout, ['rev-parse', 'HEAD']);
    mkdirSync(join(checkout, 'node_modules'), { recursive: true });
    const marker = join(checkout, 'node_modules', '.repo-harness-writer-install');
    writeFileSync(marker, `${head}\n`);

    const windowStatePath = projectionPublishWindowStatePath(stateDir, checkout);
    const windowConfig = resolveProjectionPublishWindowConfig({});
    const outputs: Array<Record<string, unknown>> = [];
    let publishCount = 0;

    const publishEnvelope = (data: Record<string, unknown>, ok = true) => JSON.stringify({
      schemaVersion: 'archcontext.envelope/v1',
      ok,
      requestId: 'projection.publish',
      data,
    });

    // Commit 1 at 02:05 local time: due -> publishes once and records slot only after validated completion.
    let now = new Date(2026, 11, 3, 2, 5, 0);
    const firstExit = await followArchitectureWriter(checkout, head, process.execPath, {
      windowConfig,
      windowStatePath,
      now: () => now,
      checkFreshness: () => ({ wouldFail: false, freshness: 'fresh', baseSha: head }),
      publishOnce: async () => {
        publishCount += 1;
        return {
          exitCode: 0,
          stdout: publishEnvelope({ result: 'published', projectionStatus: 'applied', error: null, baseSha: head }),
        };
      },
      wait: async () => true,
      stdout: (line) => { outputs.push(JSON.parse(line) as Record<string, unknown>); },
      stderr: () => {},
    });
    expect(firstExit).toBe(0);
    expect(publishCount).toBe(1);

    // Commits 2..9 across the rest of the same day: checkout stays fast-forwarded cleanly and skips intermediate commits.
    for (let i = 2; i <= 9; i += 1) {
      writeFileSync(join(upstream, 'src.ts'), `export const step = ${i};\n`);
      git(upstream, ['add', 'src.ts']);
      git(upstream, ['commit', '-m', `step ${i}`]);
      git(upstream, ['push', '--quiet', 'origin', 'main']);
      head = git(upstream, ['rev-parse', 'HEAD']);
      git(checkout, ['fetch', '--quiet', 'origin', 'main']);
      git(checkout, ['merge', '--ff-only', '--quiet', head]);
      writeFileSync(marker, `${head}\n`);

      now = new Date(2026, 11, 3, 2 + i, 0, 0);
      const freshness = i % 2 === 0 ? 'fresh' : 'lag';
      const exit = await followArchitectureWriter(checkout, head, process.execPath, {
        windowConfig,
        windowStatePath,
        now: () => now,
        checkFreshness: () => ({ wouldFail: false, freshness, baseSha: head }),
        publishOnce: async () => { publishCount += 1; return { exitCode: 0, stdout: publishEnvelope({ result: 'up-to-date', projectionStatus: null, error: null, baseSha: head }) }; },
        wait: async () => true,
        stdout: (line) => { outputs.push(JSON.parse(line) as Record<string, unknown>); },
        stderr: () => {},
      });
      expect(exit).toBe(0);
    }
    expect(publishCount).toBe(1);
    expect(outputs.filter((entry) => entry.result === 'skipped')).toHaveLength(8);
    expect(outputs.find((entry) => entry.result === 'skipped')).toMatchObject({
      result: 'skipped',
      reason: 'already_published_in_window',
    });

    // Commit 10 within the same day when the freshness gate would fail -> bypasses window and publishes immediately.
    writeFileSync(join(upstream, 'src.ts'), 'export const step = 10;\n');
    git(upstream, ['add', 'src.ts']);
    git(upstream, ['commit', '-m', 'step 10']);
    git(upstream, ['push', '--quiet', 'origin', 'main']);
    head = git(upstream, ['rev-parse', 'HEAD']);
    git(checkout, ['fetch', '--quiet', 'origin', 'main']);
    git(checkout, ['merge', '--ff-only', '--quiet', head]);
    writeFileSync(marker, `${head}\n`);

    now = new Date(2026, 11, 3, 14, 0, 0);
    const bypassExit = await followArchitectureWriter(checkout, head, process.execPath, {
      windowConfig,
      windowStatePath,
      now: () => now,
      checkFreshness: () => ({ wouldFail: true, freshness: 'stale', baseSha: head }),
      publishOnce: async () => {
        publishCount += 1;
        return { exitCode: 0, stdout: publishEnvelope({ result: 'published', projectionStatus: 'applied', error: null, baseSha: head }) };
      },
      wait: async () => true,
      stdout: (line) => { outputs.push(JSON.parse(line) as Record<string, unknown>); },
      stderr: () => {},
    });
    expect(bypassExit).toBe(0);
    expect(publishCount).toBe(2);
    expect(readProjectionPublishWindowState(windowStatePath).last_published_sha).toBe(head);
  });

  test('followArchitectureWriter does not consume window slot on busy, human-action-required, applied-partial, or invalid outputs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rh-follow-incomplete-'));
    roots.push(root);
    const origin = join(root, 'origin.git');
    const upstream = join(root, 'upstream');
    const checkout = join(root, 'checkout');
    const stateDir = join(root, 'state');
    const git = (cwd: string | undefined, args: string[]) => execFileSync(
      'git',
      cwd ? ['-C', cwd, ...args] : args,
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();

    git(undefined, ['init', '--bare', origin]);
    git(undefined, ['clone', '--quiet', origin, upstream]);
    git(upstream, ['checkout', '-b', 'main']);
    git(upstream, ['config', 'user.email', 'test@example.com']);
    git(upstream, ['config', 'user.name', 'Test']);
    writeFileSync(join(upstream, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(upstream, 'src.ts'), 'export const v = 1;\n');
    git(upstream, ['add', '.gitignore', 'src.ts']);
    git(upstream, ['commit', '-m', 'init']);
    git(upstream, ['push', '-u', 'origin', 'main']);
    git(origin, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

    git(undefined, ['clone', '--quiet', '--branch', 'main', origin, checkout]);
    const head = git(checkout, ['rev-parse', 'HEAD']);
    mkdirSync(join(checkout, 'node_modules'), { recursive: true });
    writeFileSync(join(checkout, 'node_modules', '.repo-harness-writer-install'), `${head}\n`);

    const envJson = (data: Record<string, unknown>, ok = true) => JSON.stringify({ schemaVersion: 'archcontext.envelope/v1', ok, data });
    const commitSha = '5'.repeat(40);
    expect(parseProjectionPublishRunCompletion(envJson({ result: 'up-to-date', projectionStatus: null, error: null, baseSha: head }))).toEqual({
      complete: true,
      needsStatusVerification: false,
      result: 'up-to-date',
      baseSha: head,
      publishedCommit: null,
    });
    expect(parseProjectionPublishRunCompletion(envJson({ result: 'up-to-date', projectionStatus: null, baseSha: head }))).toEqual({
      complete: true,
      needsStatusVerification: false,
      result: 'up-to-date',
      baseSha: head,
      publishedCommit: null,
    });
    expect(parseProjectionPublishRunCompletion(envJson({ result: 'already-processed', projectionStatus: null, error: null, baseSha: head }))).toEqual({
      complete: false,
      needsStatusVerification: true,
      result: 'already-processed',
      baseSha: head,
      publishedCommit: null,
    });
    expect(parseProjectionPublishRunCompletion(envJson({ result: 'published', projectionStatus: null, publishedCommit: commitSha, error: null, baseSha: head }))).toEqual({
      complete: false,
      needsStatusVerification: true,
      result: 'published',
      baseSha: head,
      publishedCommit: commitSha,
    });
    expect(parseProjectionPublishRunCompletion(envJson({ result: 'published', projectionStatus: 'applied', error: null, baseSha: head, publishedCommit: commitSha }))).toEqual({
      complete: true,
      needsStatusVerification: false,
      result: 'published',
      baseSha: head,
      publishedCommit: commitSha,
    });
    for (const incompleteStdout of [
      envJson({ result: 'busy', projectionStatus: null, error: null, baseSha: null }),
      envJson({ result: 'human-action-required', projectionStatus: null, error: null, baseSha: head }),
      envJson({ result: 'published', projectionStatus: 'applied-partial', error: null, baseSha: head }),
      envJson({ result: 'up-to-date', projectionStatus: 'applied-partial', error: null, baseSha: head }),
      envJson({ result: 'published', projectionStatus: null, error: null, baseSha: head }),
      envJson({ result: 'failed', projectionStatus: null, error: { code: 'AC_FAILED', message: 'fail' }, baseSha: head }, false),
      'not-json',
    ]) {
      expect(parseProjectionPublishRunCompletion(incompleteStdout)).toEqual({
        complete: false,
        needsStatusVerification: false,
      });
    }

    const windowStatePath = projectionPublishWindowStatePath(stateDir, checkout);
    const verifiedStatePath = projectionVerifiedPublishStatePath(stateDir, checkout);
    const windowConfig = resolveProjectionPublishWindowConfig({});
    const now = new Date(2026, 11, 3, 2, 10, 0);

    for (const incomplete of [
      { exitCode: 0, stdout: envJson({ result: 'busy', projectionStatus: null, error: null, baseSha: null }) },
      { exitCode: 0, stdout: envJson({ result: 'human-action-required', projectionStatus: null, error: null, baseSha: head }) },
      { exitCode: 0, stdout: envJson({ result: 'published', projectionStatus: 'applied-partial', error: null, baseSha: head }) },
      { exitCode: 0, stdout: envJson({ result: 'up-to-date', projectionStatus: 'applied-partial', error: null, baseSha: head }) },
    ]) {
      await expect(followArchitectureWriter(checkout, head, process.execPath, {
        windowConfig,
        windowStatePath,
        verifiedStatePath,
        now: () => now,
        publishOnce: async () => incomplete,
        wait: async () => true,
        stdout: () => {},
        stderr: () => {},
      })).resolves.toBe(0);
      expect(existsSync(windowStatePath)).toBe(false);
      expect(existsSync(verifiedStatePath)).toBe(false);
    }

    await expect(followArchitectureWriter(checkout, head, process.execPath, {
      windowConfig,
      windowStatePath,
      verifiedStatePath,
      now: () => now,
      readPublishStatus: async () => ({
        exitCode: 0,
        stdout: envJson({
          lastSuccessfulSha: head,
          lastRun: { result: 'published', projectionStatus: 'applied-partial', error: null, baseSha: head },
        }),
      }),
      publishOnce: async () => ({
        exitCode: 0,
        stdout: envJson({ result: 'already-processed', projectionStatus: null, error: null, baseSha: head }),
      }),
      wait: async () => true,
      stdout: () => {},
      stderr: () => {},
    })).resolves.toBe(0);
    expect(existsSync(windowStatePath)).toBe(false);
    expect(existsSync(verifiedStatePath)).toBe(false);

    await expect(followArchitectureWriter(checkout, head, process.execPath, {
      windowConfig,
      windowStatePath,
      now: () => now,
      publishOnce: async () => ({
        exitCode: 0,
        stdout: envJson({ result: 'published', projectionStatus: 'applied', error: null, baseSha: head }),
      }),
      wait: async () => true,
      stdout: () => {},
      stderr: () => {},
    })).resolves.toBe(0);
    expect(readProjectionPublishWindowState(windowStatePath)).toMatchObject({
      last_published_slot: '2026-12-03@02:00',
      last_published_sha: head,
    });
  });

  test('evaluateRepositoryFreshnessGate bypasses stale lastSuccessfulSha and keeps repoRoot .codegraph/.gitignore read-only', () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'rh-freshness-gate-'));
    roots.push(root);
    const remote = join(root, 'origin.git');
    const repo = join(root, 'repo');
    const stateDir = join(root, 'state');
    const git = (cwd: string | undefined, args: string[], env?: NodeJS.ProcessEnv) => execFileSync(
      'git',
      cwd ? ['-C', cwd, ...args] : args,
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...(env ? { env } : {}) },
    ).trim();

    git(undefined, ['init', '--bare', remote]);
    git(undefined, ['clone', '--quiet', remote, repo]);
    git(repo, ['checkout', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test']);

    const legacyGitignore = '# CodeGraph data files\n*.db\n# custom keep rule\n';
    mkdirSync(join(repo, '.archcontext', 'model', 'nodes'), { recursive: true });
    mkdirSync(join(repo, '.ai', 'harness'), { recursive: true });
    mkdirSync(join(repo, 'docs', 'architecture'), { recursive: true });
    mkdirSync(join(repo, '.codegraph'), { recursive: true });
    writeFileSync(join(repo, '.ai', 'harness', 'policy.json'), `${JSON.stringify({
      context: { capability_source: 'archcontext' },
      architecture: { projection_provider: 'archctx', projection_apply: 'manual', projection_version: ARCHCTX_REQUIRED_VERSION, projection_timeout_ms: 120_000 },
    })}\n`);
    writeFileSync(join(repo, 'package.json'), `${JSON.stringify({ name: 'freshness-test', version: '1.0.0', dependencies: { archctx: ARCHCTX_REQUIRED_VERSION } })}\n`);
    writeFileSync(join(repo, '.archcontext', 'manifest.yaml'), 'schemaVersion: archcontext.manifest/v1\n');
    copyFileSync(join(PACKAGE_ROOT, 'node_modules', 'archctx-contracts', 'fixtures', 'valid', 'projection-manifest.json'), join(repo, 'docs', 'architecture', '.projection-manifest.json'));
    writeFileSync(join(repo, 'docs', 'architecture', 'index.md'), 'old\n');
    writeFileSync(join(repo, '.codegraph', '.gitignore'), legacyGitignore);
    writeFileSync(join(repo, 'src.ts'), 'export const a = 1;\n');
    const oldCommitEnv = { ...process.env, GIT_AUTHOR_DATE: '2026-12-03T06:00:00Z', GIT_COMMITTER_DATE: '2026-12-03T06:00:00Z' };
    git(repo, ['add', '.'], oldCommitEnv);
    git(repo, ['commit', '-m', 'manifest baseline'], oldCommitEnv);

    writeFileSync(join(repo, 'src.ts'), 'export const a = 2;\n');
    git(repo, ['add', 'src.ts'], oldCommitEnv);
    git(repo, ['commit', '-m', 'change after manifest'], oldCommitEnv);
    git(repo, ['push', '-u', 'origin', 'main']);
    git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    const head = git(repo, ['rev-parse', 'HEAD']);

    // Even with a dummy codegraph.db + legacy .gitignore on repoRoot, syncPackageLocalCodeGraph rejects in-place sync.
    writeFileSync(join(repo, '.codegraph', 'codegraph.db'), 'SQLite format 3\0'.padEnd(128, '\0'));
    expect(syncPackageLocalCodeGraph(repo, { env: { ...process.env, ARCHCONTEXT_STATE_DIR: stateDir } })).toEqual({
      status: 'unavailable',
      reason: expect.stringContaining('stale-default pattern'),
    });
    expect(readFileSync(join(repo, '.codegraph', '.gitignore'), 'utf8')).toBe(legacyGitignore);

    const symlinkRepo = join(root, 'symlink-repo');
    const externalCodegraph = join(root, 'external-codegraph');
    mkdirSync(symlinkRepo, { recursive: true });
    mkdirSync(externalCodegraph, { recursive: true });
    git(symlinkRepo, ['init', '-q']);
    symlinkSync(externalCodegraph, join(symlinkRepo, '.codegraph'));
    expect(syncPackageLocalCodeGraph(symlinkRepo, { env: { ...process.env, ARCHCONTEXT_STATE_DIR: stateDir } })).toEqual({
      status: 'unavailable',
      reason: expect.stringContaining('regular directory, not a symlink'),
    });

    const handlerJs = join(root, 'fake-archctx-handler.cjs');
    const stubNode = join(root, 'fake-node');
    writeFileSync(handlerJs, `
const { createRequire } = require('node:module');
const reqFromPkg = createRequire(${JSON.stringify(join(PACKAGE_ROOT, 'package.json'))});
const { ARCHCTX_CAPABILITIES_SCHEMA_VERSION, projectionResultReceiptDigest } = reqFromPkg('archctx-contracts');
const args = process.argv.slice(3);
const envelope = (requestId, data) => console.log(JSON.stringify({ schemaVersion: 'archcontext.envelope/v1', ok: true, requestId, data }));
if (args[0] === 'capabilities') {
  console.log(JSON.stringify({
    schemaVersion: ARCHCTX_CAPABILITIES_SCHEMA_VERSION,
    package: { name: 'archctx', version: ${JSON.stringify(ARCHCTX_REQUIRED_VERSION)} },
    protocol: { wire: 'v1' },
    schemas: {},
    renderers: {},
    features: [],
  }));
} else if (args[0] === 'projection' && args[1] === 'publish-status') {
  envelope('projection.publish-status', {
    schemaVersion: 'archcontext.projection-publish-status/v1',
    remote: 'origin',
    base: 'main',
    branch: 'archctx/projection',
    worktreePath: ${JSON.stringify(join(stateDir, 'missing-writer-wt'))},
    running: null,
    lastProcessedSha: ${JSON.stringify(head)},
    lastSuccessfulSha: ${JSON.stringify(head)},
    lastRun: null,
  });
} else if (args[0] === 'projection' && args[1] === 'snapshot') {
  envelope('projection.snapshot', {
    expected: {
      repositoryId: 'repo.0123456789abcdef',
      workspaceId: 'workspace.0123456789abcdef',
      headSha: ${JSON.stringify(head)},
      worktreeDigest: ${JSON.stringify(digest('1'))},
    },
  });
} else if (args[0] === 'export' && args[1] === 'native') {
  const nativeFixture = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(join(PACKAGE_ROOT, 'node_modules', 'archctx-contracts', 'fixtures', 'valid', 'native-context-export.json'))}, 'utf8'));
  envelope('export.native', {
    ...nativeFixture,
    snapshot: { source: 'worktree', headSha: ${JSON.stringify(head)}, headTreeOid: 'b'.repeat(40), validation: 'stable-read' },
  });
} else if (args[0] === 'resolve') {
  const idx = args.indexOf('--paths-from');
  const paths = require('node:fs').readFileSync(args[idx + 1], 'utf8').split('\\n').filter(Boolean);
  envelope('resolve', {
    results: paths.map((p) => ({ path: p, matched: false, ambiguous: false, owningCapabilityId: null })),
  });
} else if (args[0] === 'projection' && args[1] === 'run') {
  const idx = args.indexOf('--request-json');
  const req = JSON.parse(args[idx + 1]);
  const resFixture = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(join(PACKAGE_ROOT, 'node_modules', 'archctx-contracts', 'fixtures', 'valid', 'projection-result.json'))}, 'utf8'));
  const snap = { ...resFixture.inputSnapshot, repositoryId: req.expected.repositoryId, workspaceId: req.expected.workspaceId, headSha: req.expected.headSha, baseHeadSha: req.expected.headSha, worktreeDigest: req.expected.worktreeDigest };
  const withoutReceipt = {
    schemaVersion: 'archcontext.projection-result/v3',
    requestId: req.requestId,
    status: 'planned',
    inputSnapshot: snap,
    outputSnapshot: snap,
    affectedNodeIds: [],
    files: [{ path: 'docs/architecture/index.md', action: 'update', preimageDigest: ${JSON.stringify(digest('6'))}, outputDigest: ${JSON.stringify(digest('7'))} }],
    changes: [{
      targetId: 'projection_target.architecture.index',
      path: 'docs/architecture/index.md',
      affectedCapabilityIds: [],
      outputChanged: true,
      semanticChanged: false,
      proofChanged: false,
      plannedAction: 'update',
      classification: 'output-change',
      reasonCodes: ['rendered-output-changed'],
    }],
    humanActions: [],
    refreshSignals: [],
  };
  envelope('projection.run', { ...withoutReceipt, receiptDigest: projectionResultReceiptDigest(withoutReceipt) });
} else {
  process.exit(1);
}
`);
    writeFileSync(stubNode, [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo v24.18.0; exit 0; fi',
      `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(handlerJs)} "$@"`,
      '',
    ].join('\n'));
    chmodSync(stubNode, 0o755);

    const evaluation = evaluateRepositoryFreshnessGate(
      repo,
      repo,
      { ...process.env, ARCHCONTEXT_STATE_DIR: stateDir, REPO_HARNESS_NODE_BIN: stubNode },
      new Date('2026-12-03T10:30:00Z'),
    );
    expect(evaluation).toEqual({
      wouldFail: true,
      freshness: 'stale',
      baseSha: head,
    });
    expect(readFileSync(join(repo, '.codegraph', '.gitignore'), 'utf8')).toBe(legacyGitignore);

    // When repoRoot itself has a valid private .codegraph index, evaluateRepositoryFreshnessGate still keeps it read-only (skipPrimaryRefresh).
    const safeRemote = join(root, 'safe-origin.git');
    const safeRepo = join(root, 'safe-repo');
    git(undefined, ['init', '--bare', safeRemote]);
    git(undefined, ['clone', '--quiet', safeRemote, safeRepo]);
    git(safeRepo, ['checkout', '-b', 'main']);
    git(safeRepo, ['config', 'user.email', 'test@example.com']);
    git(safeRepo, ['config', 'user.name', 'Test']);
    mkdirSync(join(safeRepo, '.archcontext', 'model', 'nodes'), { recursive: true });
    mkdirSync(join(safeRepo, '.ai', 'harness'), { recursive: true });
    mkdirSync(join(safeRepo, 'docs', 'architecture'), { recursive: true });
    writeFileSync(join(safeRepo, '.ai', 'harness', 'policy.json'), `${JSON.stringify({
      context: { capability_source: 'archcontext' },
      architecture: { projection_provider: 'archctx', projection_apply: 'manual', projection_version: ARCHCTX_REQUIRED_VERSION, projection_timeout_ms: 120_000 },
    })}\n`);
    writeFileSync(join(safeRepo, 'package.json'), `${JSON.stringify({ name: 'freshness-safe-test', version: '1.0.0', dependencies: { archctx: ARCHCTX_REQUIRED_VERSION } })}\n`);
    writeFileSync(join(safeRepo, '.archcontext', 'manifest.yaml'), 'schemaVersion: archcontext.manifest/v1\n');
    copyFileSync(join(PACKAGE_ROOT, 'node_modules', 'archctx-contracts', 'fixtures', 'valid', 'projection-manifest.json'), join(safeRepo, 'docs', 'architecture', '.projection-manifest.json'));
    writeFileSync(join(safeRepo, 'docs', 'architecture', 'index.md'), 'old\n');
    writeFileSync(join(safeRepo, '.gitignore'), '.codegraph/\n');
    writeFileSync(join(safeRepo, 'src.ts'), 'export const a = 1;\n');
    git(safeRepo, ['add', '.'], oldCommitEnv);
    git(safeRepo, ['commit', '-m', 'manifest baseline'], oldCommitEnv);
    writeFileSync(join(safeRepo, 'src.ts'), 'export const a = 2;\n');
    git(safeRepo, ['add', 'src.ts'], oldCommitEnv);
    git(safeRepo, ['commit', '-m', 'change after manifest'], oldCommitEnv);
    git(safeRepo, ['push', '-u', 'origin', 'main']);
    git(safeRemote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    const safeHead = git(safeRepo, ['rev-parse', 'HEAD']);

    mkdirSync(join(safeRepo, '.codegraph'), { recursive: true });
    writeFileSync(join(safeRepo, '.codegraph', '.gitignore'), '*\n');
    const safeDb = new Database(join(safeRepo, '.codegraph', 'codegraph.db'));
    try {
      safeDb.exec(`
        CREATE TABLE schema_versions (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, description TEXT);
        INSERT INTO schema_versions (version, applied_at, description) VALUES (1, 1, 'safe-primary');
        CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, qualified_name TEXT NOT NULL, file_path TEXT NOT NULL, language TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_column INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE edges (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL);
        CREATE TABLE files (path TEXT PRIMARY KEY, content_hash TEXT NOT NULL);
        CREATE TABLE unresolved_refs (id INTEGER PRIMARY KEY AUTOINCREMENT, from_node_id TEXT NOT NULL);
        CREATE TABLE name_segment_vocab (segment TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (segment, name)) WITHOUT ROWID;
        CREATE TABLE synthesis_inputs (file_path TEXT PRIMARY KEY);
        CREATE TABLE project_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      `);
    } finally {
      safeDb.close();
    }
    const seedCwdsLog = join(root, 'seed-cwds.log');
    const primaryBytesBefore = readFileSync(join(safeRepo, '.codegraph', 'codegraph.db'));
    const seedHandlerJs = join(root, 'seed-handler.cjs');
    writeFileSync(seedHandlerJs, `
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const reqFromPkg = createRequire(${JSON.stringify(join(PACKAGE_ROOT, 'package.json'))});
const { ARCHCTX_CAPABILITIES_SCHEMA_VERSION, projectionResultReceiptDigest } = reqFromPkg('archctx-contracts');
const args = process.argv.slice(3);
const envelope = (requestId, data) => console.log(JSON.stringify({ schemaVersion: 'archcontext.envelope/v1', ok: true, requestId, data }));
if (args[0] === 'index' && args[1] === 'seed') {
  const cwd = fs.realpathSync(process.cwd());
  fs.appendFileSync(${JSON.stringify(seedCwdsLog)}, cwd + '\\n');
  if (cwd === ${JSON.stringify(realpathSync(safeRepo))}) {
    process.stderr.write('unexpected primary index seed\\n');
    process.exit(1);
  }
  fs.mkdirSync(path.join(cwd, '.codegraph'), { recursive: true });
  fs.copyFileSync(${JSON.stringify(join(safeRepo, '.codegraph', 'codegraph.db'))}, path.join(cwd, '.codegraph', 'codegraph.db'));
  fs.writeFileSync(path.join(cwd, '.codegraph', '.gitignore'), '*\\n');
  envelope('index.seed', { schemaVersion: 'archcontext.index-seed/v1', mode: 'worktree-seed', worktreeRole: 'linked', seededFromBase: true, hardlinkedFiles: 0, copiedFiles: 1, elapsedMs: 5 });
  process.exit(0);
} else if (args[0] === 'capabilities') {
  console.log(JSON.stringify({
    schemaVersion: ARCHCTX_CAPABILITIES_SCHEMA_VERSION,
    package: { name: 'archctx', version: ${JSON.stringify(ARCHCTX_REQUIRED_VERSION)} },
    protocol: { wire: 'v1' }, schemas: {}, renderers: {}, features: [],
  }));
} else if (args[0] === 'projection' && args[1] === 'publish-status') {
  envelope('projection.publish-status', {
    schemaVersion: 'archcontext.projection-publish-status/v1',
    remote: 'origin', base: 'main', branch: 'archctx/projection',
    worktreePath: ${JSON.stringify(join(stateDir, 'missing-writer-wt'))},
    running: null, lastProcessedSha: ${JSON.stringify(safeHead)}, lastSuccessfulSha: ${JSON.stringify(safeHead)}, lastRun: null,
  });
} else if (args[0] === 'projection' && args[1] === 'snapshot') {
  envelope('projection.snapshot', {
    expected: { repositoryId: 'repo.0123456789abcdef', workspaceId: 'workspace.0123456789abcdef', headSha: ${JSON.stringify(safeHead)}, worktreeDigest: ${JSON.stringify(digest('1'))} },
  });
} else if (args[0] === 'export' && args[1] === 'native') {
  const nativeFixture = JSON.parse(fs.readFileSync(${JSON.stringify(join(PACKAGE_ROOT, 'node_modules', 'archctx-contracts', 'fixtures', 'valid', 'native-context-export.json'))}, 'utf8'));
  envelope('export.native', { ...nativeFixture, snapshot: { source: 'worktree', headSha: ${JSON.stringify(safeHead)}, headTreeOid: 'b'.repeat(40), validation: 'stable-read' } });
} else if (args[0] === 'resolve') {
  const idx = args.indexOf('--paths-from');
  const paths = fs.readFileSync(args[idx + 1], 'utf8').split('\\n').filter(Boolean);
  envelope('resolve', { results: paths.map((p) => ({ path: p, matched: false, ambiguous: false, owningCapabilityId: null })) });
} else if (args[0] === 'projection' && args[1] === 'run') {
  const idx = args.indexOf('--request-json');
  const req = JSON.parse(args[idx + 1]);
  const resFixture = JSON.parse(fs.readFileSync(${JSON.stringify(join(PACKAGE_ROOT, 'node_modules', 'archctx-contracts', 'fixtures', 'valid', 'projection-result.json'))}, 'utf8'));
  const snap = { ...resFixture.inputSnapshot, repositoryId: req.expected.repositoryId, workspaceId: req.expected.workspaceId, headSha: req.expected.headSha, baseHeadSha: req.expected.headSha, worktreeDigest: req.expected.worktreeDigest };
  const withoutReceipt = {
    schemaVersion: 'archcontext.projection-result/v3',
    requestId: req.requestId, status: 'planned', inputSnapshot: snap, outputSnapshot: snap, affectedNodeIds: [],
    files: [{ path: 'docs/architecture/index.md', action: 'update', preimageDigest: ${JSON.stringify(digest('6'))}, outputDigest: ${JSON.stringify(digest('7'))} }],
    changes: [{ targetId: 'projection_target.architecture.index', path: 'docs/architecture/index.md', affectedCapabilityIds: [], outputChanged: true, semanticChanged: false, proofChanged: false, plannedAction: 'update', classification: 'output-change', reasonCodes: ['rendered-output-changed'] }],
    humanActions: [], refreshSignals: [],
  };
  envelope('projection.run', { ...withoutReceipt, receiptDigest: projectionResultReceiptDigest(withoutReceipt) });
} else {
  process.exit(2);
}
`);
    const safeStubNode = join(root, 'safe-stub-node');
    writeFileSync(safeStubNode, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v24.18.0; exit 0; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(seedHandlerJs)} "$@"\n`);
    chmodSync(safeStubNode, 0o755);

    const safeEvaluation = evaluateRepositoryFreshnessGate(
      safeRepo,
      safeRepo,
      { ...process.env, ARCHCONTEXT_STATE_DIR: stateDir, REPO_HARNESS_NODE_BIN: safeStubNode },
      new Date('2026-12-03T10:30:00Z'),
    );
    expect(safeEvaluation).toEqual({
      wouldFail: true,
      freshness: 'stale',
      baseSha: safeHead,
    });
    const seedCwds = readFileSync(seedCwdsLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(seedCwds.length).toBeGreaterThanOrEqual(1);
    expect(seedCwds).not.toContain(realpathSync(safeRepo));
    expect(readFileSync(join(safeRepo, '.codegraph', 'codegraph.db')).equals(primaryBytesBefore)).toBe(true);
  });

  test('publish once executes immediately without publish window gating', async () => {
    if (process.platform === 'win32') return;
    const f = fixture({ git: false });
    const stateDir = join(f.root, 'state');
    const stubNode = join(f.root, 'fake-node');
    const invokedLog = join(f.root, 'invoked-args.txt');
    writeFileSync(stubNode, [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo v24.18.0; exit 0; fi',
      `printf '%s\\n' "$*" > ${JSON.stringify(invokedLog)}`,
      'exit 0',
      '',
    ].join('\n'));
    chmodSync(stubNode, 0o755);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ARCHCONTEXT_STATE_DIR: stateDir,
      REPO_HARNESS_NODE_BIN: stubNode,
      [PROJECTION_PUBLISH_TIME_ENV_KEY]: 'invalid-window-value',
    };
    await expect(runArchitectureWriter(f.repoRoot, 'once', env)).resolves.toBe(0);
    const logged = readFileSync(invokedLog, 'utf8');
    expect(logged).toContain('projection publish --remote origin --base main --branch archctx/projection');
    await expect(runArchitectureWriter(f.repoRoot, 'follow', env)).rejects.toThrow('HH:MM');
  });

  test('parseProjectionPublishStatusCoverage and runArchitectureWriter verify --base-sha, already-processed proof, and worktree-shared verified state', async () => {
    if (process.platform === 'win32') return;
    const f = fixture({ git: true });
    const head = '1'.repeat(40);
    const otherSha = '2'.repeat(40);
    const envJson = (data: Record<string, unknown>, ok = true) => JSON.stringify({
      schemaVersion: 'archcontext.envelope/v1',
      ok,
      requestId: ok ? 'projection.publish' : 'projection.publish',
      ...(ok ? { data } : { error: data.error ?? { code: 'AC_FAILED', message: 'failed' }, data }),
    });

    expect(parseProjectionPublishStatusCoverage(envJson({
      lastSuccessfulSha: head,
      lastRun: { result: 'published', projectionStatus: 'applied', error: null, baseSha: head },
    }), head)).toEqual({ complete: true, result: 'already-processed', baseSha: head });
    expect(parseProjectionPublishStatusCoverage(envJson({
      lastSuccessfulSha: head,
      lastRun: { result: 'up-to-date', projectionStatus: null, baseSha: head },
    }), head)).toEqual({ complete: true, result: 'already-processed', baseSha: head });
    for (const unverified of [
      envJson({ lastSuccessfulSha: head, lastRun: { result: 'published', projectionStatus: 'applied-partial', error: null, baseSha: head } }),
      envJson({ lastSuccessfulSha: head, lastRun: { result: 'already-processed', projectionStatus: null, error: null, baseSha: head } }),
      envJson({ lastSuccessfulSha: otherSha, lastRun: { result: 'published', projectionStatus: 'applied', error: null, baseSha: otherSha } }),
      envJson({ lastSuccessfulSha: head, lastRun: { result: 'up-to-date', projectionStatus: 'applied-partial', error: null, baseSha: head } }),
    ]) {
      expect(parseProjectionPublishStatusCoverage(unverified, head)).toEqual({
        complete: false,
        needsStatusVerification: false,
      });
    }

    const worktreeDir = join(f.root, 'linked-wt');
    execFileSync('git', ['-C', f.repoRoot, 'worktree', 'add', '--detach', worktreeDir, 'HEAD'], { stdio: 'ignore' });
    const stateDir = join(f.root, 'state');
    expect(projectionVerifiedPublishStatePath(stateDir, worktreeDir)).toBe(
      projectionVerifiedPublishStatePath(stateDir, f.repoRoot),
    );

    const statusOutFile = join(f.root, 'status.json');
    const publishOutFile = join(f.root, 'publish.json');
    const argsLog = join(f.root, 'args.log');
    const stubNode = join(f.root, 'fake-node');
    writeFileSync(stubNode, [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo v24.18.0; exit 0; fi',
      `printf '%s\\n' "$*" >> ${JSON.stringify(argsLog)}`,
      'if echo "$*" | grep -q "publish-status"; then',
      `  cat ${JSON.stringify(statusOutFile)}`,
      '  exit 0',
      'fi',
      `cat ${JSON.stringify(publishOutFile)}`,
      'exit 0',
      '',
    ].join('\n'));
    chmodSync(stubNode, 0o755);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ARCHCONTEXT_STATE_DIR: stateDir,
      REPO_HARNESS_NODE_BIN: stubNode,
    };

    // Base SHA mismatch fails closed and records no verified-publish marker.
    writeFileSync(statusOutFile, envJson({ lastSuccessfulSha: null, lastRun: null }));
    writeFileSync(publishOutFile, envJson({ result: 'published', projectionStatus: 'applied', error: null, baseSha: head }));
    await expect(runArchitectureWriter(f.repoRoot, 'once', env, { baseSha: otherSha })).resolves.toBe(1);
    expect(existsSync(projectionVerifiedPublishStatePath(stateDir, f.repoRoot))).toBe(false);
    expect(readFileSync(argsLog, 'utf8')).toContain(`--base-sha ${otherSha}`);

    // Unverified already-processed fails closed when neither status nor verified-publish proves coverage.
    writeFileSync(publishOutFile, envJson({ result: 'already-processed', projectionStatus: null, error: null, baseSha: head }));
    await expect(runArchitectureWriter(f.repoRoot, 'once', env, { baseSha: head })).resolves.toBe(1);

    // Direct published+applied with matching baseSha records verified-publish under common repo identity.
    writeFileSync(publishOutFile, envJson({ result: 'published', projectionStatus: 'applied', error: null, baseSha: head }));
    await expect(runArchitectureWriter(f.repoRoot, 'once', env, { baseSha: head })).resolves.toBe(0);
    expect(readProjectionVerifiedPublishState(projectionVerifiedPublishStatePath(stateDir, worktreeDir))).toMatchObject({
      verified_base_sha: head,
      verified_result: 'published',
    });

    // Subsequent already-processed from a worktree succeeds even after archctx overwrote lastRun with already-processed.
    writeFileSync(statusOutFile, envJson({
      lastSuccessfulSha: head,
      lastRun: { result: 'already-processed', projectionStatus: null, error: null, baseSha: head },
    }));
    writeFileSync(publishOutFile, envJson({ result: 'already-processed', projectionStatus: null, error: null, baseSha: head }));
    await expect(runArchitectureWriter(worktreeDir, 'once', env, { baseSha: head })).resolves.toBe(0);

    // Pending publisher recovery: published with projectionStatus: null and publishedCommit recovers via prior failed+applied status.
    const commitSha = '4'.repeat(40);
    expect(parseProjectionPublishStatusCoverage(envJson({
      lastSuccessfulSha: null,
      lastRun: { result: 'failed', projectionStatus: 'applied', baseSha: head, publishedCommit: commitSha },
    }), head, commitSha)).toEqual({ complete: true, result: 'published', baseSha: head });
    expect(parseProjectionPublishStatusCoverage(envJson({
      lastSuccessfulSha: null,
      lastRun: { result: 'failed', projectionStatus: 'applied', baseSha: head, publishedCommit: '5'.repeat(40) },
    }), head, commitSha)).toEqual({ complete: false, needsStatusVerification: false });

    const recoveryStateDir = join(f.root, 'state-pending');
    const recoveryEnv: NodeJS.ProcessEnv = { ...env, ARCHCONTEXT_STATE_DIR: recoveryStateDir };
    writeFileSync(statusOutFile, envJson({
      lastSuccessfulSha: null,
      lastRun: { result: 'failed', projectionStatus: 'applied', baseSha: head, publishedCommit: commitSha },
    }));
    writeFileSync(publishOutFile, envJson({
      result: 'published',
      projectionStatus: null,
      publishedCommit: commitSha,
      error: null,
      baseSha: head,
    }));
    await expect(runArchitectureWriter(f.repoRoot, 'once', recoveryEnv, { baseSha: head })).resolves.toBe(0);
    expect(readProjectionVerifiedPublishState(projectionVerifiedPublishStatePath(recoveryStateDir, f.repoRoot))).toMatchObject({
      verified_base_sha: head,
      verified_result: 'published',
    });

    // Pre-upgrade already-processed (no prior status coverage, no verified-publish) invokes revalidateCoverage.
    const revalStateDir = join(f.root, 'state-reval');
    const revalEnv: NodeJS.ProcessEnv = { ...env, ARCHCONTEXT_STATE_DIR: revalStateDir };
    writeFileSync(statusOutFile, envJson({
      lastSuccessfulSha: head,
      lastRun: { result: 'already-processed', projectionStatus: null, error: null, baseSha: head },
    }));
    writeFileSync(publishOutFile, envJson({ result: 'already-processed', projectionStatus: null, error: null, baseSha: head }));
    let revalCalls = 0;
    await expect(runArchitectureWriter(f.repoRoot, 'once', revalEnv, {
      baseSha: head,
      revalidateCoverage: async (target) => {
        revalCalls += 1;
        expect(target).toEqual({ baseSha: head, publishedCommit: null });
        return false;
      },
    })).resolves.toBe(1);
    expect(revalCalls).toBe(1);
    expect(existsSync(projectionVerifiedPublishStatePath(revalStateDir, f.repoRoot))).toBe(false);

    await expect(runArchitectureWriter(f.repoRoot, 'once', revalEnv, {
      baseSha: head,
      revalidateCoverage: async () => true,
    })).resolves.toBe(0);
    expect(readProjectionVerifiedPublishState(projectionVerifiedPublishStatePath(revalStateDir, f.repoRoot))).toMatchObject({
      verified_base_sha: head,
      verified_result: 'published',
    });

    // Applied-partial in pre-status must fail closed even if revalidateCoverage would return true.
    const partialGuardStateDir = join(f.root, 'state-partial-guard');
    const partialGuardEnv: NodeJS.ProcessEnv = { ...env, ARCHCONTEXT_STATE_DIR: partialGuardStateDir };
    writeFileSync(statusOutFile, envJson({
      lastSuccessfulSha: head,
      lastRun: { result: 'published', projectionStatus: 'applied-partial', error: null, baseSha: head },
    }));
    let bypassedPartial = false;
    await expect(runArchitectureWriter(f.repoRoot, 'once', partialGuardEnv, {
      baseSha: head,
      revalidateCoverage: () => {
        bypassedPartial = true;
        return true;
      },
    })).resolves.toBe(1);
    expect(bypassedPartial).toBe(false);
  });

  test('clearPartialProjectionWriterCache clears only applied-partial cache and refuses applied or symlinked state.json', () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'rh-clear-partial-cache-'));
    roots.push(root);
    const stateDir = join(root, 'state');
    const writerDir = join(stateDir, 'repo-harness', 'projection-writer', 'abc');
    const writerWt = join(writerDir, 'worktree');
    const stateFile = join(writerDir, 'state.json');
    mkdirSync(writerWt, { recursive: true });
    const baseSha = '6'.repeat(40);
    const otherSha = '7'.repeat(40);

    // Partial cache matching baseSha clears lastSuccessful* while preserving runSequence & lastRun.
    const partialState = {
      schemaVersion: 'archcontext.projection-writer-state/v1',
      remote: 'origin',
      base: 'main',
      branch: 'archctx/projection',
      runSequence: 9,
      lastProcessedSha: baseSha,
      lastSuccessfulSha: baseSha,
      lastSuccessfulBranch: 'archctx/projection',
      lastSuccessfulCommit: '8'.repeat(40),
      lastSuccessfulPublisher: 'gh',
      lastSuccessfulFiles: ['docs/architecture/index.md'],
      lastRun: { result: 'published', projectionStatus: 'applied-partial', baseSha, error: null },
    };
    writeFileSync(stateFile, `${JSON.stringify(partialState, null, 2)}\n`);
    expect(clearPartialProjectionWriterCache(stateDir, writerWt, baseSha)).toBe(true);
    const cleared = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    expect(cleared).toMatchObject({
      schemaVersion: 'archcontext.projection-writer-state/v1',
      remote: 'origin',
      base: 'main',
      branch: 'archctx/projection',
      runSequence: 9,
      lastProcessedSha: baseSha,
      lastSuccessfulSha: null,
      lastSuccessfulBranch: null,
      lastSuccessfulCommit: null,
      lastSuccessfulPublisher: null,
      lastSuccessfulFiles: [],
      lastRun: partialState.lastRun,
    });

    // Applied cache or mismatched baseSha stays untouched and returns false.
    const appliedState = {
      ...partialState,
      lastRun: { result: 'published', projectionStatus: 'applied', baseSha, error: null },
    };
    const appliedText = `${JSON.stringify(appliedState, null, 2)}\n`;
    writeFileSync(stateFile, appliedText);
    expect(clearPartialProjectionWriterCache(stateDir, writerWt, baseSha)).toBe(false);
    expect(readFileSync(stateFile, 'utf8')).toBe(appliedText);
    writeFileSync(stateFile, `${JSON.stringify(partialState, null, 2)}\n`);
    expect(clearPartialProjectionWriterCache(stateDir, writerWt, otherSha)).toBe(false);

    // Symlinked state.json throws without reading or modifying the external target.
    const externalFile = join(root, 'external-state.json');
    const externalText = `${JSON.stringify(partialState, null, 2)}\n`;
    writeFileSync(externalFile, externalText);
    rmSync(stateFile);
    symlinkSync(externalFile, stateFile);
    expect(() => clearPartialProjectionWriterCache(stateDir, writerWt, baseSha)).toThrow('regular file');
    expect(readFileSync(externalFile, 'utf8')).toBe(externalText);
  });

  test('revalidateProjectionBaseCoverage and followArchitectureWriter verify projection commit ancestry and emit publish-unverified', async () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'rh-reval-coverage-'));
    roots.push(root);
    const remote = join(root, 'origin.git');
    const repo = join(root, 'repo');
    const stateDir = join(root, 'state');
    const git = (cwd: string | undefined, args: string[]) => execFileSync(
      'git',
      cwd ? ['-C', cwd, ...args] : args,
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();

    git(undefined, ['init', '--bare', remote]);
    git(undefined, ['clone', '--quiet', remote, repo]);
    git(repo, ['checkout', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test']);

    mkdirSync(join(repo, '.archcontext', 'model', 'nodes'), { recursive: true });
    mkdirSync(join(repo, '.ai', 'harness'), { recursive: true });
    mkdirSync(join(repo, 'docs', 'architecture'), { recursive: true });
    writeFileSync(join(repo, '.ai', 'harness', 'policy.json'), `${JSON.stringify({
      context: { capability_source: 'archcontext' },
      architecture: { projection_provider: 'archctx', projection_apply: 'manual', projection_version: ARCHCTX_REQUIRED_VERSION, projection_timeout_ms: 120_000 },
    })}\n`);
    writeFileSync(join(repo, 'package.json'), `${JSON.stringify({ name: 'reval-test', version: '1.0.0', dependencies: { archctx: ARCHCTX_REQUIRED_VERSION } })}\n`);
    writeFileSync(join(repo, '.archcontext', 'manifest.yaml'), 'schemaVersion: archcontext.manifest/v1\n');
    copyFileSync(join(PACKAGE_ROOT, 'node_modules', 'archctx-contracts', 'fixtures', 'valid', 'projection-manifest.json'), join(repo, 'docs', 'architecture', '.projection-manifest.json'));
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(repo, 'docs', 'architecture', 'index.md'), 'base\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'base main']);
    const baseSha = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['push', '-u', 'origin', 'main']);
    mkdirSync(join(repo, 'node_modules'), { recursive: true });
    writeFileSync(join(repo, 'node_modules', '.repo-harness-writer-install'), `${baseSha}\n`);

    // Commit projection branch commit C parented on baseSha and publish it so isolated writer revalidation can fetch it.
    git(repo, ['checkout', '-b', 'archctx/projection']);
    writeFileSync(join(repo, 'docs', 'architecture', 'index.md'), 'projected\n');
    git(repo, ['commit', '-am', 'projected']);
    const projCommit = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['push', '-q', 'origin', 'archctx/projection']);

    // Unrelated commit whose parent is NOT baseSha.
    git(repo, ['commit', '--allow-empty', '-m', 'unrelated second commit']);
    const unrelatedCommit = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', 'main']);

    const checkModeFile = join(root, 'check-status.txt');
    const reqTargetsFile = join(root, 'reval-targets.json');
    const handlerJs = join(root, 'reval-handler.cjs');
    const stubNode = join(root, 'reval-node');
    writeFileSync(handlerJs, `
const fs = require('node:fs');
const { createRequire } = require('node:module');
const reqFromPkg = createRequire(${JSON.stringify(join(PACKAGE_ROOT, 'package.json'))});
const { ARCHCTX_CAPABILITIES_SCHEMA_VERSION, projectionResultReceiptDigest } = reqFromPkg('archctx-contracts');
const args = process.argv.slice(3);
const envelope = (requestId, data) => console.log(JSON.stringify({ schemaVersion: 'archcontext.envelope/v1', ok: true, requestId, data }));
if (args[0] === 'capabilities') {
  console.log(JSON.stringify({
    schemaVersion: ARCHCTX_CAPABILITIES_SCHEMA_VERSION,
    package: { name: 'archctx', version: ${JSON.stringify(ARCHCTX_REQUIRED_VERSION)} },
    protocol: { wire: 'v1' }, schemas: {}, renderers: {}, features: [],
  }));
} else if (args[0] === 'projection' && args[1] === 'publish-status') {
  envelope('projection.publish-status', {
    schemaVersion: 'archcontext.projection-publish-status/v1',
    remote: 'origin', base: 'main', branch: 'archctx/projection',
    worktreePath: ${JSON.stringify(join(stateDir, 'missing-writer-wt'))},
    running: null, lastProcessedSha: null, lastSuccessfulSha: null, lastRun: null,
  });
} else if (args[0] === 'projection' && args[1] === 'snapshot') {
  envelope('projection.snapshot', {
    expected: { repositoryId: 'repo.0123456789abcdef', workspaceId: 'workspace.0123456789abcdef', headSha: ${JSON.stringify(baseSha)}, worktreeDigest: ${JSON.stringify(digest('1'))} },
  });
} else if (args[0] === 'export' && args[1] === 'native') {
  const nativeFixture = JSON.parse(fs.readFileSync(${JSON.stringify(join(PACKAGE_ROOT, 'node_modules', 'archctx-contracts', 'fixtures', 'valid', 'native-context-export.json'))}, 'utf8'));
  envelope('export.native', { ...nativeFixture, snapshot: { source: 'worktree', headSha: ${JSON.stringify(baseSha)}, headTreeOid: 'b'.repeat(40), validation: 'stable-read' } });
} else if (args[0] === 'resolve') {
  const idx = args.indexOf('--paths-from');
  const paths = fs.readFileSync(args[idx + 1], 'utf8').split('\\n').filter(Boolean);
  envelope('resolve', { results: paths.map((p) => ({ path: p, matched: false, ambiguous: false, owningCapabilityId: null })) });
} else if (args[0] === 'projection' && args[1] === 'run') {
  const idx = args.indexOf('--request-json');
  const req = JSON.parse(args[idx + 1]);
  fs.writeFileSync(${JSON.stringify(reqTargetsFile)}, JSON.stringify(req.targets));
  const resFixture = JSON.parse(fs.readFileSync(${JSON.stringify(join(PACKAGE_ROOT, 'node_modules', 'archctx-contracts', 'fixtures', 'valid', 'projection-result.json'))}, 'utf8'));
  const status = fs.readFileSync(${JSON.stringify(checkModeFile)}, 'utf8').trim();
  const snap = { ...resFixture.inputSnapshot, repositoryId: req.expected.repositoryId, workspaceId: req.expected.workspaceId, headSha: req.expected.headSha, baseHeadSha: req.expected.headSha, worktreeDigest: req.expected.worktreeDigest };
  const withoutReceipt = {
    schemaVersion: 'archcontext.projection-result/v3',
    requestId: req.requestId,
    status,
    inputSnapshot: snap,
    outputSnapshot: snap,
    affectedNodeIds: [],
    files: status === 'noop' ? [] : [{ path: 'docs/architecture/index.md', action: 'update', preimageDigest: ${JSON.stringify(digest('6'))}, outputDigest: ${JSON.stringify(digest('7'))} }],
    changes: status === 'noop' ? [] : [{
      targetId: 'projection_target.architecture.index', path: 'docs/architecture/index.md',
      affectedCapabilityIds: [], outputChanged: true, semanticChanged: false, proofChanged: false,
      plannedAction: 'update', classification: 'output-change', reasonCodes: ['rendered-output-changed'],
    }],
    humanActions: [], refreshSignals: [],
  };
  envelope('projection.run', { ...withoutReceipt, receiptDigest: projectionResultReceiptDigest(withoutReceipt) });
} else {
  process.exit(1);
}
`);
    writeFileSync(stubNode, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v24.18.0; exit 0; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(handlerJs)} "$@"\n`);
    chmodSync(stubNode, 0o755);

    // Register an unrelated linked worktree, stage a change in it, then remove its checkout dir so
    // `git worktree prune` would delete `.git/worktrees/unrelated-wt` and its staged `index`.
    const unrelatedWt = join(root, 'unrelated-wt');
    git(repo, ['worktree', 'add', '--detach', unrelatedWt, baseSha]);
    writeFileSync(join(unrelatedWt, 'staged.txt'), 'staged change\n');
    git(unrelatedWt, ['add', 'staged.txt']);
    const unrelatedAdminDir = join(repo, '.git', 'worktrees', 'unrelated-wt');
    const unrelatedIndexPath = join(unrelatedAdminDir, 'index');
    const unrelatedIndexBytes = readFileSync(unrelatedIndexPath);
    rmSync(unrelatedWt, { recursive: true, force: true });

    const env: NodeJS.ProcessEnv = { ...process.env, ARCHCONTEXT_STATE_DIR: stateDir, REPO_HARNESS_NODE_BIN: stubNode };
    writeFileSync(checkModeFile, 'noop');
    expect(revalidateProjectionBaseCoverage(repo, { baseSha, publishedCommit: projCommit }, env)).toBe(true);
    expect(JSON.parse(readFileSync(reqTargetsFile, 'utf8'))).toEqual([
      'agent-context',
      'architecture-docs',
      'architecture-history',
    ]);
    expect(revalidateProjectionBaseCoverage(repo, { baseSha, publishedCommit: unrelatedCommit }, env)).toBe(false);

    writeFileSync(checkModeFile, 'planned');
    expect(revalidateProjectionBaseCoverage(repo, { baseSha, publishedCommit: projCommit }, env)).toBe(false);

    const freshnessEval = evaluateRepositoryFreshnessGate(repo, repo, env, new Date('2026-12-03T10:30:00Z'));
    expect(freshnessEval.baseSha).toBe(baseSha);

    // Neither revalidateProjectionBaseCoverage nor evaluateRepositoryFreshnessGate prunes unrelated missing worktrees.
    expect(existsSync(unrelatedAdminDir)).toBe(true);
    expect(readFileSync(unrelatedIndexPath).equals(unrelatedIndexBytes)).toBe(true);
    const worktreeList = git(repo, ['worktree', 'list', '--porcelain']);
    expect(worktreeList).not.toContain('rh-writer-revalidate-');
    expect(worktreeList).not.toContain('rh-writer-freshness-');

    // followArchitectureWriter emits publish-unverified stdout JSON on unverified outcome and respects ports.env.
    const stdoutLines: string[] = [];
    const envPassed = { ...env, CUSTOM_FOLLOW_ENV: '1' };
    await expect(followArchitectureWriter(repo, baseSha, process.execPath, {
      env: envPassed,
      windowConfig: resolveProjectionPublishWindowConfig({}),
      now: () => new Date(2026, 11, 3, 2, 10, 0),
      publishOnce: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          schemaVersion: 'archcontext.envelope/v1',
          ok: true,
          requestId: 'projection.publish',
          data: { result: 'published', projectionStatus: 'applied-partial', error: null, baseSha },
        }),
      }),
      wait: async () => true,
      stdout: (line) => stdoutLines.push(line),
      stderr: () => {},
    })).resolves.toBe(0);
    expect(stdoutLines.map((line) => JSON.parse(line))).toContainEqual(expect.objectContaining({
      result: 'publish-unverified',
      baseSha,
    }));
  });

  test.skipIf(process.platform === 'win32')('runArchctxProcess drains stdout after child exit when a grandchild holds stdout open', async () => {
    const f = fixture({ git: false });
    const head = '3'.repeat(40);
    const stateDir = join(f.root, 'state');
    const bgPidFile = join(f.root, 'bg.pid');
    const stubNode = join(f.root, 'fake-node');
    const payload = JSON.stringify({
      schemaVersion: 'archcontext.envelope/v1',
      ok: true,
      requestId: 'projection.publish',
      data: { result: 'up-to-date', projectionStatus: null, baseSha: head },
    });
    writeFileSync(stubNode, [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo v24.18.0; exit 0; fi',
      'if echo "$*" | grep -q "publish-status"; then exit 1; fi',
      `printf '%s\\n' ${JSON.stringify(payload)}`,
      'sleep 5 &',
      `printf '%s' "$!" > ${JSON.stringify(bgPidFile)}`,
      'exit 0',
      '',
    ].join('\n'));
    chmodSync(stubNode, 0o755);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ARCHCONTEXT_STATE_DIR: stateDir,
      REPO_HARNESS_NODE_BIN: stubNode,
    };
    const startedAt = Date.now();
    try {
      await expect(runArchitectureWriter(f.repoRoot, 'once', env, { baseSha: head })).resolves.toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(2000);
      expect(readProjectionVerifiedPublishState(projectionVerifiedPublishStatePath(stateDir, f.repoRoot))).toMatchObject({
        verified_base_sha: head,
        verified_result: 'up-to-date',
      });
    } finally {
      if (existsSync(bgPidFile)) {
        const pid = Number(readFileSync(bgPidFile, 'utf8').trim());
        if (Number.isInteger(pid) && pid > 1) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
        }
      }
    }
  });
});

describe('bootstrapWorktreeCodeGraph index seed cutover', () => {
  const writeCodeGraphSchemaDb = (dbPath: string, tag = 'valid') => {
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE schema_versions (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, description TEXT);
        INSERT INTO schema_versions (version, applied_at, description) VALUES (1, 1, '${tag}');
        CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, qualified_name TEXT NOT NULL, file_path TEXT NOT NULL, language TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_column INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE edges (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL);
        CREATE TABLE files (path TEXT PRIMARY KEY, content_hash TEXT NOT NULL);
        CREATE TABLE unresolved_refs (id INTEGER PRIMARY KEY AUTOINCREMENT, from_node_id TEXT NOT NULL);
        CREATE TABLE name_segment_vocab (segment TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (segment, name)) WITHOUT ROWID;
        CREATE TABLE synthesis_inputs (file_path TEXT PRIMARY KEY);
        CREATE TABLE project_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      `);
    } finally {
      db.close();
    }
  };

  test.skipIf(process.platform === 'win32')('enforces safe destination preflight, schema proof, WSL fallback, and avoids copiedFiles=0 false alarm', () => {
    const f = fixture({ git: false });
    const primary = join(f.root, 'primary');
    const linked = join(f.root, 'linked');
    mkdirSync(join(primary, '.codegraph'), { recursive: true });
    writeCodeGraphSchemaDb(join(primary, '.codegraph', 'codegraph.db'), 'primary-db');
    writeFileSync(join(primary, '.codegraph', '.gitignore'), '*\n');
    mkdirSync(join(linked, '.codegraph'), { recursive: true });
    writeCodeGraphSchemaDb(join(linked, '.codegraph', 'codegraph.db'), 'preserve-unready');
    const linkedBytes = readFileSync(join(linked, '.codegraph', 'codegraph.db'));
    const calls: Array<{ cwd: string; args: readonly string[]; codegraphDir: string | undefined }> = [];
    const logged: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    try {
      const runNotReady: RunArchctxProcess = (_binary, args, opts) => {
        calls.push({ cwd: opts.cwd, args, codegraphDir: opts.env.CODEGRAPH_DIR });
        if (opts.cwd === primary) {
          return { status: 0, signal: null, stderr: '', stdout: JSON.stringify({
            schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'index.seed',
            data: { schemaVersion: 'archcontext.index-seed/v1', mode: 'primary-refresh', worktreeRole: 'primary', seededFromBase: false, hardlinkedFiles: 0, copiedFiles: 0, elapsedMs: 5 },
          }) };
        }
        return { status: 1, signal: null, stderr: '', stdout: JSON.stringify(errorEnvelope('index.seed', 'AC_CODE_FACTS_NOT_READY', 'index is not ready', 'code-facts-not-ready')) };
      };
      expect(() => bootstrapWorktreeCodeGraph(primary, linked, {
        consumerRoot: f.consumerRoot,
        policy,
        env: { ...process.env, CODEGRAPH_DIR: '.codegraph-wsl' },
        run: runNotReady,
      })).toThrow('AC_CODE_FACTS_NOT_READY');
      expect(readFileSync(join(linked, '.codegraph', 'codegraph.db'))).toEqual(linkedBytes);
      // Primary refresh copiedFiles=0 is normal when the shared base is already current.
      expect(logged).toEqual([]);
      expect(calls.map(c => `${c.args[0]} ${c.args[1]}`)).toEqual(['index seed', 'index seed']);
      // CODEGRAPH_DIR must stay unset for `archctx index seed` (setting it disables shared-base seeding in archctx).
      expect(calls.every(c => c.codegraphDir === undefined)).toBe(true);

      // skipPrimaryRefresh: true skips `index seed` on primary completely and only runs on linked.
      calls.length = 0;
      expect(() => bootstrapWorktreeCodeGraph(primary, linked, {
        consumerRoot: f.consumerRoot,
        policy,
        env: process.env,
        skipPrimaryRefresh: true,
        run: runNotReady,
      })).toThrow('AC_CODE_FACTS_NOT_READY');
      expect(calls.map((c) => c.cwd)).toEqual([linked]);
      // WSL /mnt/<drive> paths without a checked .codegraph-only resolution fail closed on direct index seed with non-destructive inspection guidance.
      expect(effectiveCodeGraphDirName('/mnt/c/work/repo', { platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' } })).toBe('.codegraph-wsl');
      let wslErr = '';
      try { assertSafeCodeGraphDestination('/mnt/c/work/repo', { platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' } }); }
      catch (error) { wslErr = (error as Error).message; }
      expect(wslErr).toContain('CodeGraph resolves .codegraph-wsl instead of .codegraph');
      expect(wslErr).toContain('Inspect .codegraph and .codegraph-wsl');
      expect(wslErr).toContain('rh worktrees start');
      expect(wslErr).not.toContain('codegraph init');
      expect(effectiveCodeGraphDirName('/mnt/c/work/repo', { platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' }, pinDefaultDir: true })).toBe('.codegraph');

      // A symlink .codegraph fails closed BEFORE invoking archctx index seed or codegraph init.
      const linkedSymlink = join(f.root, 'linked-symlink');
      const targetDir = join(f.root, 'external-dir');
      mkdirSync(linkedSymlink, { recursive: true });
      mkdirSync(targetDir, { recursive: true });
      symlinkSync(targetDir, join(linkedSymlink, '.codegraph'));
      const mustNotRun: RunArchctxProcess = () => { throw new Error('provider must not run on unsafe .codegraph'); };
      expect(() => bootstrapWorktreeCodeGraph(primary, linkedSymlink, { consumerRoot: f.consumerRoot, policy, run: mustNotRun }))
        .toThrow('.codegraph must be a regular directory');
      expect(lstatSync(join(linkedSymlink, '.codegraph')).isSymbolicLink()).toBe(true);

      // Shared destination preflight checks absent, empty, foreign SQLite (zero sidecars), schema proof, lock/log ownership, and unsafe shapes.
      const absentDir = join(f.root, 'absent-dest');
      mkdirSync(absentDir, { recursive: true });
      expect(() => assertSafeCodeGraphDestination(absentDir)).not.toThrow();
      mkdirSync(join(absentDir, '.codegraph'));
      expect(() => assertSafeCodeGraphDestination(absentDir)).not.toThrow();
      writeFileSync(join(absentDir, '.codegraph', 'codegraph.db'), 'not-sqlite');
      expect(() => assertSafeCodeGraphDestination(absentDir)).toThrow('not a valid SQLite 3 database');
      // Foreign SQLite DB with a `nodes` table is refused without creating -wal/-shm sidecars.
      rmSync(join(absentDir, '.codegraph', 'codegraph.db'));
      const foreignDb = new Database(join(absentDir, '.codegraph', 'codegraph.db'));
      foreignDb.exec('CREATE TABLE nodes (id TEXT PRIMARY KEY);');
      foreignDb.close();
      const foreignBytes = readFileSync(join(absentDir, '.codegraph', 'codegraph.db'));
      const foreignEntries = readdirSync(join(absentDir, '.codegraph')).sort();
      expect(() => assertSafeCodeGraphDestination(absentDir)).toThrow('CodeGraph 1.6.4 schema');
      expect(readFileSync(join(absentDir, '.codegraph', 'codegraph.db'))).toEqual(foreignBytes);
      expect(readdirSync(join(absentDir, '.codegraph')).sort()).toEqual(foreignEntries);
      rmSync(join(absentDir, '.codegraph', 'codegraph.db'));
      writeCodeGraphSchemaDb(join(absentDir, '.codegraph', 'codegraph.db'));
      writeFileSync(join(absentDir, '.codegraph', '.gitignore'), '# CodeGraph data files\n*\n!.gitignore\n');
      writeFileSync(join(absentDir, '.codegraph', 'codegraph.lock'), '12345\n');
      writeFileSync(join(absentDir, '.codegraph', 'errors.log'), 'CodeGraph Error Log - 2026-11-23T00:00:00.000Z\n');
      expect(() => assertSafeCodeGraphDestination(absentDir)).not.toThrow();
      writeFileSync(join(absentDir, '.codegraph', 'codegraph.lock'), 'user notes\n');
      expect(() => assertSafeCodeGraphDestination(absentDir)).toThrow('PID lock format');
      writeFileSync(join(absentDir, '.codegraph', 'codegraph.lock'), '12345');
      writeFileSync(join(absentDir, '.codegraph', 'errors.log'), 'custom user log\n');
      expect(() => assertSafeCodeGraphDestination(absentDir)).toThrow('not a CodeGraph error log');
      rmSync(join(absentDir, '.codegraph', 'errors.log'));
      writeFileSync(join(absentDir, '.codegraph', '.gitignore'), '# CodeGraph data files\n*.db\n');
      expect(() => assertSafeCodeGraphDestination(absentDir)).toThrow('stale-default pattern');
      rmSync(join(absentDir, '.codegraph', '.gitignore'));

      // Any existing SQLite sidecars (-wal, -shm, pair, -journal — including valid sidecars from another WAL DB)
      // fail closed unconditionally beside a proven CodeGraph DB while preserving exact bytes.
      const walRepo = join(f.root, 'wal-sidecars-dest');
      mkdirSync(join(walRepo, '.codegraph'), { recursive: true });
      const walDbPath = join(walRepo, '.codegraph', 'codegraph.db');
      writeCodeGraphSchemaDb(walDbPath, 'wal-dest');
      const otherDir = join(f.root, 'other-wal-source');
      mkdirSync(otherDir, { recursive: true });
      const otherDb = new Database(join(otherDir, 'other.db'));
      let otherWal: Buffer;
      let otherShm: Buffer;
      try {
        otherDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE other_tbl (id TEXT); INSERT INTO other_tbl VALUES ("o1");');
        otherWal = readFileSync(join(otherDir, 'other.db-wal'));
        otherShm = readFileSync(join(otherDir, 'other.db-shm'));
      } finally {
        otherDb.close();
      }
      for (const [sidecar, content] of [
        ['codegraph.db-wal', otherWal],
        ['codegraph.db-shm', otherShm],
        ['codegraph.db-journal', Buffer.from('rollback-data')],
      ] as const) {
        const sidecarPath = join(walRepo, '.codegraph', sidecar);
        writeFileSync(sidecarPath, content);
        expect(() => assertSafeCodeGraphDestination(walRepo)).toThrow(`.codegraph/${sidecar} is present`);
        expect(readFileSync(sidecarPath).equals(content)).toBe(true);
        rmSync(sidecarPath, { force: true });
      }
      // Valid mismatched WAL + SHM pair together is also refused with exact bytes preserved.
      writeFileSync(join(walRepo, '.codegraph', 'codegraph.db-wal'), otherWal);
      writeFileSync(join(walRepo, '.codegraph', 'codegraph.db-shm'), otherShm);
      expect(() => assertSafeCodeGraphDestination(walRepo)).toThrow('.codegraph/codegraph.db-wal is present');
      expect(readFileSync(join(walRepo, '.codegraph', 'codegraph.db-wal')).equals(otherWal)).toBe(true);
      expect(readFileSync(join(walRepo, '.codegraph', 'codegraph.db-shm')).equals(otherShm)).toBe(true);
      rmSync(join(walRepo, '.codegraph', 'codegraph.db-wal'), { force: true });
      rmSync(join(walRepo, '.codegraph', 'codegraph.db-shm'), { force: true });
      expect(() => assertSafeCodeGraphDestination(walRepo)).not.toThrow();

      // Sibling checkouts `project` and `project ` (trailing space): bootstrapWorktreeCodeGraph refuses both primary and worktree roots.
      const cleanSibling = join(f.root, 'project');
      const spacedSibling = join(f.root, 'project ');
      mkdirSync(join(cleanSibling, '.codegraph'), { recursive: true });
      writeCodeGraphSchemaDb(join(cleanSibling, '.codegraph', 'codegraph.db'), 'clean-sibling');
      mkdirSync(spacedSibling, { recursive: true });
      const siblingBytes = readFileSync(join(cleanSibling, '.codegraph', 'codegraph.db'));
      expect(() => bootstrapWorktreeCodeGraph(spacedSibling, linked, { consumerRoot: f.consumerRoot, policy, run: mustNotRun }))
        .toThrow('whitespace');
      expect(() => bootstrapWorktreeCodeGraph(cleanSibling, spacedSibling, { consumerRoot: f.consumerRoot, policy, run: mustNotRun }))
        .toThrow('whitespace');
      expect(readFileSync(join(cleanSibling, '.codegraph', 'codegraph.db'))).toEqual(siblingBytes);
      expect(existsSync(join(spacedSibling, '.codegraph'))).toBe(false);

      // An unexpected requestId from index seed fails closed instead of falling back to init.
      const linkedBad = join(f.root, 'linked-bad');
      mkdirSync(linkedBad, { recursive: true });
      const runWrongId: RunArchctxProcess = () => ({ status: 0, signal: null, stderr: '', stdout: JSON.stringify({
        schemaVersion: 'archcontext.envelope/v1', ok: true, requestId: 'sync',
        data: { schemaVersion: 'archcontext.index-seed/v1', mode: 'worktree-seed', worktreeRole: 'linked', seededFromBase: true, hardlinkedFiles: 1, copiedFiles: 0, elapsedMs: 5 },
      }) });
      expect(() => bootstrapWorktreeCodeGraph(join(f.root, 'absent-primary'), linkedBad, { consumerRoot: f.consumerRoot, policy, run: runWrongId }))
        .toThrow('unexpected requestId');
    } finally {
      console.error = origError;
    }
  });

  test('WSL /mnt/<drive> worktree bootstrap bypasses index seed and reaches pinned codegraph init fallback while keeping .codegraph safety checks', () => {
    const f = fixture({ git: false });
    const primary = join(f.root, 'wsl-primary');
    const linked = join(f.root, 'wsl-linked');
    mkdirSync(join(primary, '.codegraph'), { recursive: true });
    writeCodeGraphSchemaDb(join(primary, '.codegraph', 'codegraph.db'));
    mkdirSync(linked, { recursive: true });

    const seen: Array<{ args: readonly string[]; codegraphDir: string | undefined; forceWatch: string | undefined }> = [];
    const runInitFallback: RunArchctxProcess = (_binary, args, opts) => {
      if (args[0] === 'index') throw new Error('archctx index seed must be skipped on WSL /mnt/<drive> worktrees');
      seen.push({ args, codegraphDir: opts.env.CODEGRAPH_DIR, forceWatch: opts.env.CODEGRAPH_FORCE_WATCH });
      mkdirSync(join(opts.cwd, '.codegraph'), { recursive: true });
      writeCodeGraphSchemaDb(join(opts.cwd, '.codegraph', 'codegraph.db'));
      return { status: 0, signal: null, stdout: '', stderr: '' };
    };
    const origError = console.error;
    console.error = () => {};
    try {
      bootstrapWorktreeCodeGraph(primary, linked, {
        consumerRoot: PACKAGE_ROOT,
        policy,
        env: { ...process.env, WSL_DISTRO_NAME: 'Ubuntu' },
        destinationProbe: { platform: 'linux', pathForWslCheck: '/mnt/c/work/linked' },
        run: runInitFallback,
      });
      expect(seen).toEqual([{ args: ['init', '-y', '.'], codegraphDir: '.codegraph', forceWatch: '1' }]);
      expect(lstatSync(join(linked, '.codegraph', 'codegraph.db')).isFile()).toBe(true);
      // Ordinary CodeGraph directory resolution (without CODEGRAPH_DIR override) now resolves `.codegraph`.
      expect(effectiveCodeGraphDirName(linked, { platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' }, pathForWslCheck: '/mnt/c/work/linked' })).toBe('.codegraph');

      // Existing empty or stale `.codegraph-wsl` on a WSL /mnt/<drive> mount fails closed before fallback init
      // because ordinary CodeGraph readers would prefer `.codegraph-wsl` over `.codegraph`.
      const conflictingWsl = join(f.root, 'wsl-conflicting');
      mkdirSync(join(conflictingWsl, '.codegraph-wsl'), { recursive: true });
      writeFileSync(join(conflictingWsl, '.codegraph-wsl', 'stale.txt'), 'keep-stale-wsl\n');
      expect(() => bootstrapWorktreeCodeGraph(primary, conflictingWsl, {
        consumerRoot: PACKAGE_ROOT,
        policy,
        env: { ...process.env, WSL_DISTRO_NAME: 'Ubuntu' },
        destinationProbe: { platform: 'linux', pathForWslCheck: '/mnt/c/work/conflicting' },
        run: () => { throw new Error('must not run init when .codegraph-wsl already exists'); },
      })).toThrow('.codegraph-wsl already exists');
      expect(readFileSync(join(conflictingWsl, '.codegraph-wsl', 'stale.txt'), 'utf8')).toBe('keep-stale-wsl\n');
      expect(existsSync(join(conflictingWsl, '.codegraph'))).toBe(false);

      // Same conflict check applies even when a reused WSL worktree already holds `.codegraph/codegraph.db`.
      const reusedWsl = join(f.root, 'wsl-reused-conflicting');
      mkdirSync(join(reusedWsl, '.codegraph'), { recursive: true });
      writeCodeGraphSchemaDb(join(reusedWsl, '.codegraph', 'codegraph.db'));
      mkdirSync(join(reusedWsl, '.codegraph-wsl'), { recursive: true });
      writeFileSync(join(reusedWsl, '.codegraph-wsl', 'stale.txt'), 'keep-reused-wsl\n');
      expect(() => bootstrapWorktreeCodeGraph(primary, reusedWsl, {
        consumerRoot: PACKAGE_ROOT,
        policy,
        env: { ...process.env, WSL_DISTRO_NAME: 'Ubuntu' },
        destinationProbe: { platform: 'linux', pathForWslCheck: '/mnt/c/work/reused-conflicting' },
        run: () => { throw new Error('must not run init when .codegraph-wsl coexists with .codegraph/codegraph.db'); },
      })).toThrow('.codegraph-wsl already exists');
      expect(readFileSync(join(reusedWsl, '.codegraph-wsl', 'stale.txt'), 'utf8')).toBe('keep-reused-wsl\n');

      // Unsafe symlink .codegraph still fails closed before codegraph init on WSL /mnt/<drive>.
      const unsafeWsl = join(f.root, 'wsl-symlink');
      const target = join(f.root, 'wsl-target');
      mkdirSync(unsafeWsl, { recursive: true });
      mkdirSync(target, { recursive: true });
      symlinkSync(target, join(unsafeWsl, '.codegraph'));
      expect(() => bootstrapWorktreeCodeGraph(primary, unsafeWsl, {
        consumerRoot: PACKAGE_ROOT,
        policy,
        env: { ...process.env, WSL_DISTRO_NAME: 'Ubuntu' },
        destinationProbe: { platform: 'linux', pathForWslCheck: '/mnt/c/work/symlink' },
        run: () => { throw new Error('must not run init on symlink .codegraph'); },
      })).toThrow('.codegraph must be a regular directory');
    } finally {
      console.error = origError;
    }
  });

  test.skipIf(process.platform === 'win32')('syncPackageLocalCodeGraph selects init vs sync, ignores checkout scripts, and degrades safely on unsafe targets (#3861 F1)', () => {
    const f = fixture({ git: false });
    const wt = join(f.root, 'wt');
    mkdirSync(join(wt, 'scripts'), { recursive: true });
    execFileSync('git', ['-C', wt, 'init', '-q']);
    writeFileSync(join(wt, 'scripts', 'ensure-codegraph.sh'), '#!/bin/sh\necho poisoned >&2\nexit 99\n');
    const seen: Array<{ readonly binary: string; readonly args: readonly string[] }> = [];
    const initRun: RunArchctxProcess = (binary, args, opts) => {
      seen.push({ binary, args });
      mkdirSync(join(opts.cwd, '.codegraph'), { recursive: true });
      writeCodeGraphSchemaDb(join(opts.cwd, '.codegraph', 'codegraph.db'), 'synced');
      return { status: 0, signal: null, stdout: '', stderr: '' };
    };
    const first = syncPackageLocalCodeGraph(wt, { consumerRoot: PACKAGE_ROOT, policy, run: initRun });
    expect(first).toEqual({ status: 'ready' });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.binary).toContain('codegraph');
    expect(seen[0]!.binary).not.toContain('ensure-codegraph.sh');
    expect(seen[0]!.args).toEqual(['init', '-y', '--local-only', '.']);

    const syncRun: RunArchctxProcess = (binary, args) => {
      seen.push({ binary, args });
      return { status: 0, signal: null, stdout: '', stderr: '' };
    };
    const second = syncPackageLocalCodeGraph(wt, { consumerRoot: PACKAGE_ROOT, policy, run: syncRun });
    expect(second).toEqual({ status: 'ready' });
    expect(seen[1]!.args).toEqual(['sync', '.']);

    // Disabled policy, non-default CODEGRAPH_DIR, and symlinked .codegraph degrade without spawning.
    expect(syncPackageLocalCodeGraph(wt, { consumerRoot: PACKAGE_ROOT, policy: { ...policy, provider: 'disabled' }, run: () => { throw new Error('must not run'); } }))
      .toEqual({ status: 'unavailable', reason: 'architecture projection provider is disabled' });
    expect(syncPackageLocalCodeGraph(wt, { consumerRoot: PACKAGE_ROOT, policy, env: { ...process.env, CODEGRAPH_DIR: '/tmp/evil' }, run: () => { throw new Error('must not run'); } }).status)
      .toBe('unavailable');
    const symWt = join(f.root, 'sym-wt');
    const outside = join(f.root, 'outside');
    mkdirSync(symWt, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(symWt, '.codegraph'));
    expect(syncPackageLocalCodeGraph(symWt, { consumerRoot: PACKAGE_ROOT, policy, run: () => { throw new Error('must not run'); } }).status)
      .toBe('unavailable');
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
      ['projection', 'freshness', '--json'],
      ['projection', 'slice', '--base', 'main', '--json'],
      ['projection', 'publish-status', '--json'],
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
      ['projection', 'run', '--request-json', '{}'],
      ['projection', 'publish'],
      ['sync', '--json'],
      ['sync', '--changed', '--check'],
      ['sync', '--', '--check'],
      ['docs', 'drift', '--json'],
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

    // Genuine v2 cache accepts clean state and refuses any existing -wal, -shm, or -journal sidecar without mutating bytes.
    const genuineV2Path = join(privateDir, 'local-cache-v2.sqlite');
    const genuineDb = new Database(genuineV2Path);
    try {
      genuineDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE architecture_debt_base_cache(cache_key TEXT PRIMARY KEY,report_json TEXT NOT NULL,updated_at TEXT NOT NULL);
        CREATE TABLE external_docs_cache(provider TEXT NOT NULL,library_id TEXT NOT NULL,version TEXT NOT NULL,query_digest TEXT NOT NULL,content_digest TEXT NOT NULL,resource_json TEXT NOT NULL,retrieved_at TEXT NOT NULL,expires_at TEXT NOT NULL,PRIMARY KEY(provider,library_id,version,query_digest));
        CREATE TABLE kv_cache(namespace TEXT NOT NULL,cache_key TEXT NOT NULL,value_json TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(namespace,cache_key));
        PRAGMA application_id = 1094931544;
        PRAGMA user_version = 200;
        PRAGMA wal_checkpoint(TRUNCATE);
      `);
    } finally {
      genuineDb.close();
    }
    // bun:sqlite sets SQLITE_FCNTL_PERSIST_WAL, leaving 0-byte -wal and -shm on close unlike node:sqlite.
    rmSync(`${genuineV2Path}-wal`, { force: true });
    rmSync(`${genuineV2Path}-shm`, { force: true });
    expect(resolveSafeArchctxLocalStoreOverride(f.root, { ARCHCONTEXT_LOCAL_STORE_PATH: genuineV2Path }))
      .toBe(join(canonicalPriv, 'local-cache-v2.sqlite'));
    const genuineBytes = readFileSync(genuineV2Path);
    for (const suffix of ['-wal', '-shm', '-journal'] as const) {
      const sidecarPath = `${genuineV2Path}${suffix}`;
      const foreignBytes = Buffer.from(`foreign ${suffix} bytes\n`);
      writeFileSync(sidecarPath, foreignBytes);
      try {
        expect(() => resolveSafeArchctxLocalStoreOverride(f.root, { ARCHCONTEXT_LOCAL_STORE_PATH: genuineV2Path }))
          .toThrow('ownership cannot be proven');
        expect(readFileSync(genuineV2Path).equals(genuineBytes)).toBe(true);
        expect(readFileSync(sidecarPath).equals(foreignBytes)).toBe(true);
      } finally {
        rmSync(sidecarPath, { force: true });
      }
    }
  });

  test.skipIf(process.platform === 'win32')('indexPackageLocalCodeGraph refuses a tracked .codegraph/.gitignore symlink without modifying the external target', () => {
    const f = fixture({ git: true });
    const externalTarget = join(f.root, 'external-legacy-gitignore');
    const legacyContent = '# legacy header\n*\n';
    writeFileSync(externalTarget, legacyContent);
    mkdirSync(join(f.repoRoot, '.codegraph'), { recursive: true });
    symlinkSync(externalTarget, join(f.repoRoot, '.codegraph', '.gitignore'));
    execFileSync('git', ['add', '.codegraph/.gitignore'], { cwd: f.repoRoot, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'tracked symlink gitignore'], { cwd: f.repoRoot, stdio: 'ignore' });

    const policy = readArchitectureProjectionPolicy({ architecture: DEFAULT_GLOBAL_ARCHITECTURE });
    expect(() => indexPackageLocalCodeGraph(f.repoRoot, {
      consumerRoot: f.consumerRoot,
      policy,
      env: process.env,
    })).toThrow(/symlink|regular/i);
    expect(readFileSync(externalTarget, 'utf8')).toBe(legacyContent);
  });

  test.skipIf(process.platform === 'win32')('ensureIsolatedWriterRepository isolates writer state and preserves unlocked missing user worktrees under pinned archctx', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rh-isolated-writer-'));
    roots.push(root);
    const remote = join(root, 'remote.git');
    const pushRemote = join(root, 'push-remote.git');
    const repo = join(root, 'repo');
    const nested = join(repo, 'nested');
    const wtRoot = join(root, 'worktrees');
    const linkedWt = join(wtRoot, 'linked-wt');
    const otherRepo = join(root, 'other');
    const stateDir = join(root, 'writer-state');
    const nonGitDir = join(root, 'plain-dir');
    mkdirSync(wtRoot, { recursive: true });
    mkdirSync(nonGitDir, { recursive: true });

    const git = (cwd: string, args: string[]) => execFileSync(
      'git',
      ['-C', cwd, '-c', 'user.name=Test Author', '-c', 'user.email=test@example.invalid', ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    execFileSync('git', ['init', '--bare', '-q', remote], { stdio: 'ignore' });
    execFileSync('git', ['init', '--bare', '-q', pushRemote], { stdio: 'ignore' });
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { stdio: 'ignore' });
    writeFileSync(join(repo, 'README.md'), 'seed\n');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-q', '-m', 'seed']);
    git(repo, ['remote', 'add', 'origin', '../remote.git']);
    git(repo, ['push', '-q', 'origin', 'main']);
    git(repo, ['remote', 'set-url', '--push', 'origin', '../push-remote.git']);
    git(repo, ['config', '--local', 'user.name', 'Repo Writer']);
    git(repo, ['config', '--local', 'user.email', 'writer@example.invalid']);
    git(repo, ['config', '--local', 'commit.gpgsign', 'false']);
    git(repo, ['config', '--local', 'core.sshCommand', 'ssh -F /dev/null']);
    mkdirSync(nested, { recursive: true });
    git(repo, ['worktree', 'add', '-q', '--detach', linkedWt, 'HEAD']);

    execFileSync('git', ['init', '-q', '-b', 'main', otherRepo], { stdio: 'ignore' });
    writeFileSync(join(otherRepo, 'other.txt'), 'other\n');
    git(otherRepo, ['add', 'other.txt']);
    git(otherRepo, ['commit', '-q', '-m', 'other']);

    // Non-git directories return unchanged without initializing git.
    expect(ensureIsolatedWriterRepository(stateDir, nonGitDir)).toBe(nonGitDir);
    expect(existsSync(join(nonGitDir, '.git'))).toBe(false);

    // Main checkout, nested subdir, and linked worktree share one isolated writer repo; distinct repos stay separate.
    const writerFromRepo = ensureIsolatedWriterRepository(stateDir, repo);
    const writerFromNested = ensureIsolatedWriterRepository(stateDir, nested);
    const writerFromLinked = ensureIsolatedWriterRepository(stateDir, linkedWt);
    const writerFromOther = ensureIsolatedWriterRepository(stateDir, otherRepo);
    expect(writerFromNested).toBe(writerFromRepo);
    expect(writerFromLinked).toBe(writerFromRepo);
    expect(writerFromOther).not.toBe(writerFromRepo);
    expect(git(writerFromRepo, ['remote', 'get-url', '--all', '--', 'origin'])).toBe(resolve(realpathSync(repo), '../remote.git'));
    expect(git(writerFromRepo, ['remote', 'get-url', '--push', '--all', '--', 'origin'])).toBe(resolve(realpathSync(repo), '../push-remote.git'));
    expect(git(writerFromRepo, ['config', '--local', '--get', 'user.name'])).toBe('Repo Writer');
    expect(git(writerFromRepo, ['config', '--local', '--get', 'user.email'])).toBe('writer@example.invalid');
    expect(git(writerFromRepo, ['config', '--local', '--get', 'commit.gpgsign'])).toBe('false');
    expect(git(writerFromRepo, ['config', '--local', '--get', 'core.sshCommand'])).toBe('ssh -F /dev/null');

    // SCP, https, and file remote URLs stay verbatim; removing pushurl or origin syncs cleanly.
    git(repo, ['remote', 'set-url', '--push', 'origin', 'git@github.com:aimpact-inc/repo-harness.git']);
    ensureIsolatedWriterRepository(stateDir, repo);
    expect(git(writerFromRepo, ['remote', 'get-url', '--push', '--all', '--', 'origin'])).toBe('git@github.com:aimpact-inc/repo-harness.git');
    git(repo, ['config', '--local', '--unset-all', 'remote.origin.pushurl']);
    ensureIsolatedWriterRepository(stateDir, repo);
    expect(git(writerFromRepo, ['remote', 'get-url', '--push', '--all', '--', 'origin'])).toBe(resolve(realpathSync(repo), '../remote.git'));
    git(repo, ['remote', 'set-url', 'origin', 'https://example.invalid/repo.git']);
    ensureIsolatedWriterRepository(stateDir, repo);
    expect(git(writerFromRepo, ['remote', 'get-url', '--all', '--', 'origin'])).toBe('https://example.invalid/repo.git');
    git(repo, ['remote', 'remove', 'origin']);
    ensureIsolatedWriterRepository(stateDir, repo);
    expect(() => git(writerFromRepo, ['remote', 'get-url', '--all', '--', 'origin'])).toThrow();
    git(repo, ['remote', 'add', 'origin', '../remote.git']);
    ensureIsolatedWriterRepository(stateDir, repo);

    // Create an unlocked moved/missing linked worktree with staged index state in the user repo.
    const missingWt = join(root, 'moved-user-wt');
    git(repo, ['worktree', 'add', '--detach', missingWt, 'HEAD']);
    writeFileSync(join(missingWt, 'staged.txt'), 'important staged content\n');
    git(missingWt, ['add', 'staged.txt']);
    const adminDir = join(repo, '.git', 'worktrees', 'moved-user-wt');
    const headBytes = readFileSync(join(adminDir, 'HEAD'));
    const indexBytes = readFileSync(join(adminDir, 'index'));
    rmSync(missingWt, { recursive: true, force: true });

    // End-to-end I2 check against real pinned archctx@0.18.6: writer runs `git worktree prune` and `worktree add`
    // in the isolated writer repo under stateDir, leaving user worktree admin state untouched.
    const writerEnv: NodeJS.ProcessEnv = { ...process.env, ARCHCONTEXT_STATE_DIR: stateDir };
    const statusExit = await runArchitectureWriter(linkedWt, 'status', writerEnv);
    expect(statusExit).toBe(0);
    await runArchitectureWriter(linkedWt, 'once', writerEnv);

    expect(existsSync(adminDir)).toBe(true);
    expect(readFileSync(join(adminDir, 'HEAD')).equals(headBytes)).toBe(true);
    expect(readFileSync(join(adminDir, 'index')).equals(indexBytes)).toBe(true);
    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(realpathSync(stateDir));

    const archctx = resolvePackageLocalArchctx(PACKAGE_ROOT);
    const writerStatus = JSON.parse(execFileSync(resolveCompatibleNodeRuntime(writerEnv), [archctx.binaryPath, ...architectureWriterArgs('status', stateDir)], {
      cwd: writerFromRepo,
      env: writerEnv,
      encoding: 'utf8',
    })) as { ok: boolean; data: { worktreePath: string } };
    expect(writerStatus.ok).toBe(true);
    expect(existsSync(writerStatus.data.worktreePath)).toBe(true);
    expect(git(writerFromRepo, ['worktree', 'list', '--porcelain'])).toContain(realpathSync(writerStatus.data.worktreePath));

    // Codex P2 (PRRT_kwDORrcbFc6_fJna): repo-local SSH signing keys sync into the isolated writer repo,
    // allow signed commits via the configured SSH signer instead of falling back to GPG, and unset cleanly.
    const signerLog = join(root, 'ssh-signer.log');
    const stubSshSigner = join(root, 'ssh-signer.sh');
    const allowedSigners = join(root, 'allowed_signers');
    writeFileSync(allowedSigners, 'writer@example.invalid ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyMaterialOnly\n');
    writeFileSync(
      stubSshSigner,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(signerLog)}\nfor buf in "$@"; do :; done\nprintf '%s\\n' '-----BEGIN SSH SIGNATURE-----' 'stub' '-----END SSH SIGNATURE-----' > "\${buf}.sig"\n`,
      { mode: 0o755 },
    );
    const signingConfigEntries: ReadonlyArray<readonly [string, string]> = [
      ['commit.gpgsign', 'true'],
      ['gpg.format', 'ssh'],
      ['user.signingkey', 'key::ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyMaterialOnly'],
      ['gpg.ssh.program', stubSshSigner],
      ['gpg.ssh.defaultKeyCommand', 'echo key::ssh-ed25519'],
      ['gpg.ssh.allowedSignersFile', allowedSigners],
      ['gpg.program', '/usr/bin/false'],
      ['gpg.openpgp.program', '/usr/bin/false'],
      ['gpg.x509.program', '/usr/bin/false'],
    ];
    for (const [key, value] of signingConfigEntries) {
      git(repo, ['config', '--local', '--replace-all', key, value]);
    }
    ensureIsolatedWriterRepository(stateDir, repo);
    for (const [key, value] of signingConfigEntries) {
      expect(git(writerFromRepo, ['config', '--local', '--get', key])).toBe(value);
    }
    git(writerFromRepo, ['commit', '--allow-empty', '-q', '-m', 'signed writer commit']);
    expect(existsSync(signerLog)).toBe(true);
    expect(readFileSync(signerLog, 'utf8')).toContain('-Y sign');
    expect(git(writerFromRepo, ['cat-file', 'commit', 'HEAD'])).toContain('gpgsig -----BEGIN SSH SIGNATURE-----');

    for (const [key] of signingConfigEntries) {
      git(repo, ['config', '--local', '--unset-all', key]);
    }
    ensureIsolatedWriterRepository(stateDir, repo);
    for (const [key] of signingConfigEntries) {
      expect(() => git(writerFromRepo, ['config', '--local', '--get', key])).toThrow();
    }

    // Symlink safety: symlinked isolated writer .git fails closed.
    const poisonTarget = join(root, 'poison-target');
    mkdirSync(poisonTarget, { recursive: true });
    rmSync(join(writerFromOther, '.git'), { recursive: true, force: true });
    symlinkSync(poisonTarget, join(writerFromOther, '.git'));
    expect(() => ensureIsolatedWriterRepository(stateDir, otherRepo)).toThrow(/regular directory|symlink/i);
  });

  test.skipIf(process.platform === 'win32')('ensureIsolatedWriterRepository resolves relative remote URLs against checkout root for --separate-git-dir repos without linked worktree drift', () => {
    const root = mkdtempSync(join(tmpdir(), 'rh-separate-git-dir-'));
    roots.push(root);
    const gitMetaDir = join(root, 'git-meta');
    const gitDir = join(gitMetaDir, 'proj.git');
    const checkoutParent = join(root, 'checkout-parent');
    const checkoutDir = join(checkoutParent, 'checkout');
    const checkoutNested = join(checkoutDir, 'nested');
    const checkoutRemote = join(checkoutParent, 'remote.git');
    const linkedParent = join(root, 'elsewhere');
    const linkedWt = join(linkedParent, 'wt');
    const stateDir = join(root, 'writer-state');
    mkdirSync(gitMetaDir, { recursive: true });
    mkdirSync(checkoutParent, { recursive: true });
    mkdirSync(linkedParent, { recursive: true });

    const git = (cwd: string, args: string[]) => execFileSync(
      'git',
      ['-C', cwd, '-c', 'user.name=Test Author', '-c', 'user.email=test@example.invalid', ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    execFileSync('git', ['init', '--bare', '-q', checkoutRemote], { stdio: 'ignore' });
    execFileSync('git', ['init', '--separate-git-dir', gitDir, '-q', '-b', 'main', checkoutDir], { stdio: 'ignore' });
    writeFileSync(join(checkoutDir, 'README.md'), 'seed\n');
    git(checkoutDir, ['add', 'README.md']);
    git(checkoutDir, ['commit', '-q', '-m', 'seed']);
    git(checkoutDir, ['remote', 'add', 'origin', '../remote.git']);
    git(checkoutDir, ['push', '-q', 'origin', 'main']);
    mkdirSync(checkoutNested, { recursive: true });
    git(checkoutDir, ['worktree', 'add', '-q', '--detach', linkedWt, 'HEAD']);

    const expectedOrigin = resolve(realpathSync(checkoutDir), '../remote.git');
    const writerFromCheckout = ensureIsolatedWriterRepository(stateDir, checkoutDir);
    const writerFromNested = ensureIsolatedWriterRepository(stateDir, checkoutNested);
    expect(writerFromNested).toBe(writerFromCheckout);
    expect(git(writerFromCheckout, ['remote', 'get-url', '--all', '--', 'origin'])).toBe(expectedOrigin);
    expect(git(writerFromCheckout, ['remote', 'get-url', '--all', '--', 'origin'])).not.toBe(resolve(realpathSync(gitDir), '../remote.git'));

    // Linked worktree /elsewhere/wt sharing the isolated writer retains /checkout-parent/remote.git (no core.worktree set).
    const writerFromLinked = ensureIsolatedWriterRepository(stateDir, linkedWt);
    expect(writerFromLinked).toBe(writerFromCheckout);
    expect(git(writerFromLinked, ['remote', 'get-url', '--all', '--', 'origin'])).toBe(expectedOrigin);
    expect(git(writerFromLinked, ['remote', 'get-url', '--all', '--', 'origin'])).not.toBe(resolve(realpathSync(linkedWt), '../remote.git'));

    // P2-separate-dotgit-relative-remote: direct checkout with --separate-git-dir .../metadata/.git resolves against checkout root, not /metadata.
    const metadataRoot = join(root, 'metadata');
    const metadataDotGit = join(metadataRoot, '.git');
    const sourceParent = join(root, 'source');
    const sourceCheckout = join(sourceParent, 'checkout');
    const sourceRemote = join(sourceParent, 'remote.git');
    const elsewhereWt2 = join(linkedParent, 'wt2');
    mkdirSync(metadataRoot, { recursive: true });
    mkdirSync(sourceParent, { recursive: true });
    execFileSync('git', ['init', '--bare', '-q', sourceRemote], { stdio: 'ignore' });
    execFileSync('git', ['init', '--separate-git-dir', metadataDotGit, '-q', '-b', 'main', sourceCheckout], { stdio: 'ignore' });
    writeFileSync(join(sourceCheckout, 'README.md'), 'seed\n');
    git(sourceCheckout, ['add', 'README.md']);
    git(sourceCheckout, ['commit', '-q', '-m', 'seed']);
    git(sourceCheckout, ['remote', 'add', 'origin', '../remote.git']);
    git(sourceCheckout, ['push', '-q', 'origin', 'main']);
    git(sourceCheckout, ['worktree', 'add', '-q', '--detach', elsewhereWt2, 'HEAD']);

    const expectedSourceOrigin = resolve(realpathSync(sourceCheckout), '../remote.git');
    const writerFromDotGitSep = ensureIsolatedWriterRepository(stateDir, sourceCheckout);
    expect(git(writerFromDotGitSep, ['remote', 'get-url', '--all', '--', 'origin'])).toBe(expectedSourceOrigin);
    expect(git(writerFromDotGitSep, ['remote', 'get-url', '--all', '--', 'origin'])).not.toBe(resolve(realpathSync(metadataRoot), 'remote.git'));
    const writerFromDotGitSepLinked = ensureIsolatedWriterRepository(stateDir, elsewhereWt2);
    expect(writerFromDotGitSepLinked).toBe(writerFromDotGitSep);
    expect(git(writerFromDotGitSepLinked, ['remote', 'get-url', '--all', '--', 'origin'])).toBe(expectedSourceOrigin);

    // Explicit core.worktree on a separate-git-dir repo also resolves relative remotes to core.worktree.
    git(checkoutDir, ['config', '--local', 'core.worktree', checkoutDir]);
    const writerWithCoreWorktree = ensureIsolatedWriterRepository(stateDir, linkedWt);
    expect(git(writerWithCoreWorktree, ['remote', 'get-url', '--all', '--', 'origin'])).toBe(expectedOrigin);
  });

  test.skipIf(process.platform === 'win32')('followArchitectureWriter and runArchitectureWriter recover isolated writer CodeGraph on unavailable/partial outcomes and fail closed on unsafe .codegraph', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rh-follow-cg-recovery-'));
    roots.push(root);
    const remote = join(root, 'origin.git');
    const repo = join(root, 'repo');
    const stateDir = join(root, 'state');
    const wtDir = join(stateDir, 'repositories', 'repo.1', 'worktree');
    const writerStateFile = join(stateDir, 'repositories', 'repo.1', 'state.json');
    const windowStatePath = join(stateDir, 'window.json');
    const verifiedStatePath = join(stateDir, 'verified.json');
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(join(wtDir, 'index.ts'), 'export const recovered = true;\n');

    const git = (cwd: string | undefined, args: string[]) => execFileSync(
      'git',
      [...(cwd ? ['-C', cwd] : []), '-c', 'user.name=Test Author', '-c', 'user.email=test@example.invalid', ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    git(undefined, ['init', '--bare', '-q', remote]);
    git(undefined, ['init', '-q', '-b', 'main', repo]);
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(repo, 'README.md'), 'seed\n');
    git(repo, ['add', '.gitignore', 'README.md']);
    git(repo, ['commit', '-q', '-m', 'seed']);
    const baseSha = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['push', '-q', 'origin', 'main']);
    git(repo, ['fetch', '-q', 'origin']);
    mkdirSync(join(repo, 'node_modules'), { recursive: true });
    writeFileSync(join(repo, 'node_modules', '.repo-harness-writer-install'), `${baseSha}\n`);

    const realNode = resolveCompatibleNodeRuntime({});
    const modeFile = join(root, 'stub-mode.txt');
    const countFile = join(root, 'stub-count.txt');
    const stubArchctxJs = join(root, 'stub-archctx.mjs');
    writeFileSync(
      stubArchctxJs,
      `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(3);
const env = (reqId, ok, data, error) => ({ schemaVersion: 'archcontext.envelope/v1', ok, requestId: reqId, data, ...(error ? { error } : {}) });
const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const wtDir = ${JSON.stringify(wtDir)};
const stateFile = ${JSON.stringify(writerStateFile)};
const baseSha = ${JSON.stringify(baseSha)};
if (args[0] === 'projection' && args[1] === 'publish-status') {
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
  process.stdout.write(JSON.stringify(env('projection.publish-status', true, {
    schemaVersion: 'archcontext.projection-publish-status/v1',
    remote: 'origin',
    base: 'main',
    branch: 'archctx/projection',
    worktreePath: wtDir,
    running: null,
    lastProcessedSha: state.lastProcessedSha ?? null,
    lastSuccessfulSha: state.lastSuccessfulSha ?? null,
    lastRun: state.lastRun ?? null,
  })) + '\\n');
  process.exit(0);
}
if (args[0] === 'projection' && args[1] === 'publish') {
  const count = (existsSync(${JSON.stringify(countFile)}) ? Number(readFileSync(${JSON.stringify(countFile)}, 'utf8')) : 0) + 1;
  writeFileSync(${JSON.stringify(countFile)}, String(count));
  const hasDb = existsSync(${JSON.stringify(join(wtDir, '.codegraph', 'codegraph.db'))});
  if (mode === 'unavailable-until-db') {
    if (!hasDb) {
      const err = { code: 'AC_CODE_FACTS_UNAVAILABLE', severity: 'error', retryable: false, action: 'codegraph-init', message: 'CodeGraph unavailable' };
      process.stdout.write(JSON.stringify(env('projection.publish', false, { result: 'failed', projectionStatus: null, error: err, baseSha }, err)) + '\\n');
      process.exit(1);
    }
    process.stdout.write(JSON.stringify(env('projection.publish', true, { result: 'published', projectionStatus: 'applied', error: null, baseSha })) + '\\n');
    process.exit(0);
  }
  if (mode === 'partial-replay') {
    const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
    if (!hasDb || state.lastSuccessfulSha !== null) {
      // Faithfully mirror pinned archctx: overwriting lastRun with already-processed while retaining lastSuccessfulSha.
      writeFileSync(stateFile, JSON.stringify({
        ...state,
        lastRun: { result: 'already-processed', projectionStatus: null, error: null, baseSha },
      }, null, 2) + '\\n');
      process.stdout.write(JSON.stringify(env('projection.publish', true, { result: 'already-processed', projectionStatus: null, error: null, baseSha })) + '\\n');
      process.exit(0);
    }
    process.stdout.write(JSON.stringify(env('projection.publish', true, { result: 'published', projectionStatus: 'applied', error: null, baseSha })) + '\\n');
    process.exit(0);
  }
}
process.exit(2);
      `.trimStart(),
    );
    const stubNode = join(root, 'stub-node.sh');
    writeFileSync(
      stubNode,
      `#!/bin/sh\ncase "\${1:-}" in\n  *archctx*) exec ${JSON.stringify(realNode)} ${JSON.stringify(stubArchctxJs)} "$@" ;;\n  *) exec ${JSON.stringify(realNode)} "$@" ;;\nesac\n`,
      { mode: 0o755 },
    );

    const env: NodeJS.ProcessEnv = { ...process.env, ARCHCONTEXT_STATE_DIR: stateDir, REPO_HARNESS_NODE_BIN: stubNode };
    const onceVerifiedStatePath = projectionVerifiedPublishStatePath(stateDir, repo);
    const runOnceSubprocess = () => spawnSync(
      process.execPath,
      [
        '-e',
        `import { runArchitectureWriter } from ${JSON.stringify(join(PACKAGE_ROOT, 'src/effects/architecture/projection-writer.ts'))}; process.exit(await runArchitectureWriter(${JSON.stringify(repo)}, 'once', process.env, { baseSha: ${JSON.stringify(baseSha)} }));`,
      ],
      { env, encoding: 'utf8', timeout: 60_000 },
    );

    // 1) runArchitectureWriter('once') recovers CodeGraph on AC_CODE_FACTS_UNAVAILABLE, retries once,
    // and writes ONLY the single final JSON envelope to stdout (P1-release-flush-rejects-recovery-stdout).
    writeFileSync(modeFile, 'unavailable-until-db');
    writeFileSync(countFile, '0');
    writeFileSync(writerStateFile, `${JSON.stringify({ schemaVersion: 'archcontext.projection-writer-state/v1', lastProcessedSha: null, lastSuccessfulSha: null, lastRun: null }, null, 2)}\n`);
    const unavailableRes = runOnceSubprocess();
    expect(unavailableRes.status, unavailableRes.stderr).toBe(0);
    expect(readFileSync(countFile, 'utf8')).toBe('2');
    expect(existsSync(join(wtDir, '.codegraph', 'codegraph.db'))).toBe(true);
    expect(readProjectionVerifiedPublishState(onceVerifiedStatePath).verified_base_sha).toBe(baseSha);
    expect(JSON.parse(unavailableRes.stdout.trim())).toMatchObject({
      ok: true,
      data: { result: 'published', projectionStatus: 'applied', baseSha },
    });

    // 2) runArchitectureWriter('once') recovers pre-existing applied-partial state BEFORE publishOnce() can overwrite
    // state.json lastRun with already-processed (P2-partial-replay-overwrites-recovery-evidence), outputting one envelope.
    rmSync(onceVerifiedStatePath, { force: true });
    rmSync(join(wtDir, '.codegraph'), { recursive: true, force: true });
    writeFileSync(modeFile, 'partial-replay');
    writeFileSync(countFile, '0');
    writeFileSync(writerStateFile, `${JSON.stringify({
      schemaVersion: 'archcontext.projection-writer-state/v1',
      remote: 'origin',
      base: 'main',
      branch: 'archctx/projection',
      runSequence: 4,
      lastProcessedSha: baseSha,
      lastSuccessfulSha: baseSha,
      lastSuccessfulBranch: 'archctx/projection',
      lastSuccessfulCommit: '7'.repeat(40),
      lastSuccessfulPublisher: 'gh',
      lastSuccessfulFiles: ['docs/architecture/index.md'],
      lastRun: { result: 'published', projectionStatus: 'applied-partial', error: null, baseSha },
    }, null, 2)}\n`);
    const partialRes = runOnceSubprocess();
    expect(partialRes.status, partialRes.stderr).toBe(0);
    expect(readFileSync(countFile, 'utf8')).toBe('1');
    expect(existsSync(join(wtDir, '.codegraph', 'codegraph.db'))).toBe(true);
    expect((JSON.parse(readFileSync(writerStateFile, 'utf8')) as { lastSuccessfulSha: unknown }).lastSuccessfulSha).toBeNull();
    expect(readProjectionVerifiedPublishState(onceVerifiedStatePath).verified_base_sha).toBe(baseSha);
    expect(JSON.parse(partialRes.stdout.trim())).toMatchObject({
      ok: true,
      data: { result: 'published', projectionStatus: 'applied', baseSha },
    });

    // 3) followArchitectureWriter initializes isolated writer CodeGraph via recoverCodeGraph and fails closed on symlinked .codegraph.
    rmSync(verifiedStatePath, { force: true });
    rmSync(windowStatePath, { force: true });
    rmSync(join(wtDir, '.codegraph'), { recursive: true, force: true });
    const statusJson = (lastSuccessfulSha: string | null, lastRun: unknown) => JSON.stringify({
      schemaVersion: 'archcontext.envelope/v1',
      ok: true,
      requestId: 'projection.publish-status',
      data: { worktreePath: wtDir, lastSuccessfulSha, lastRun },
    });
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    let followPublishCalls = 0;
    const statusForFollow = () => statusJson(null, null);
    const exit = await followArchitectureWriter(repo, baseSha, process.execPath, {
      readPublishStatus: async () => ({ exitCode: 0, stdout: statusForFollow() }),
      publishOnce: async () => {
        followPublishCalls += 1;
        if (!existsSync(join(wtDir, '.codegraph', 'codegraph.db'))) {
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              schemaVersion: 'archcontext.envelope/v1',
              ok: false,
              data: { result: 'failed', projectionStatus: null, baseSha, error: { code: 'AC_CODE_FACTS_UNAVAILABLE' } },
            }),
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: 'archcontext.envelope/v1',
            ok: true,
            data: { result: 'published', projectionStatus: 'applied', error: null, baseSha },
          }),
        };
      },
      recoverCodeGraph: ({ baseSha: recoveredBaseSha }) => recoverReleaseProjectionCodeGraph({
        stateDir,
        statusStdout: statusForFollow(),
        expectedBaseSha: recoveredBaseSha ?? '',
        consumerRoot: PACKAGE_ROOT,
        env,
      }).recovered,
      wait: async () => true,
      stdout: (line) => stdoutLines.push(line),
      stderr: (line) => stderrLines.push(line),
      now: () => new Date('2026-12-03T10:30:00Z'),
      windowConfig: { kind: 'daily_time', times: ['02:00'] },
      windowStatePath,
      verifiedStatePath,
      checkFreshness: () => ({ wouldFail: true, freshness: 'stale', baseSha }),
    });
    expect(exit).toBe(0);
    expect(followPublishCalls).toBe(2);
    expect(existsSync(join(wtDir, '.codegraph', 'codegraph.db'))).toBe(true);
    expect(readProjectionPublishWindowState(windowStatePath).last_published_sha).toBe(baseSha);
    expect(readProjectionVerifiedPublishState(verifiedStatePath).verified_base_sha).toBe(baseSha);
    expect(stderrLines).toEqual([]);

    // Symlinked .codegraph/.gitignore fails closed inside followArchitectureWriter without crashing or advancing window state.
    rmSync(windowStatePath, { force: true });
    rmSync(verifiedStatePath, { force: true });
    rmSync(join(wtDir, '.codegraph'), { recursive: true, force: true });
    mkdirSync(join(wtDir, '.codegraph'), { recursive: true });
    const externalGitignore = join(root, 'external-gitignore');
    writeFileSync(externalGitignore, '# keep\n');
    symlinkSync(externalGitignore, join(wtDir, '.codegraph', '.gitignore'));
    const failStdout: string[] = [];
    const failStderr: string[] = [];
    let blockedCalls = 0;
    const blockedExit = await followArchitectureWriter(repo, baseSha, process.execPath, {
      readPublishStatus: async () => ({ exitCode: 0, stdout: statusJson(null, null) }),
      publishOnce: async () => {
        blockedCalls += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: 'archcontext.envelope/v1',
            ok: true,
            data: { result: 'up-to-date', projectionStatus: 'applied-partial', error: null, baseSha },
          }),
        };
      },
      recoverCodeGraph: ({ baseSha: recoveredBaseSha }) => recoverReleaseProjectionCodeGraph({
        stateDir,
        statusStdout: statusJson(null, null),
        expectedBaseSha: recoveredBaseSha ?? '',
        consumerRoot: PACKAGE_ROOT,
        env,
      }).recovered,
      wait: async () => true,
      stdout: (line) => failStdout.push(line),
      stderr: (line) => failStderr.push(line),
      now: () => new Date('2026-12-03T10:30:00Z'),
      windowConfig: { kind: 'daily_time', times: ['02:00'] },
      windowStatePath,
      verifiedStatePath,
      checkFreshness: () => ({ wouldFail: true, freshness: 'stale', baseSha }),
    });
    expect(blockedExit).toBe(0);
    expect(blockedCalls).toBe(1);
    expect(readFileSync(externalGitignore, 'utf8')).toBe('# keep\n');
    expect(existsSync(windowStatePath)).toBe(false);
    expect(existsSync(verifiedStatePath)).toBe(false);
    expect(failStderr.some((line) => line.includes('"result":"codegraph-recovery-failed"'))).toBe(true);
    expect(failStdout.some((line) => line.includes('"result":"publish-unverified"'))).toBe(true);

    // 4) followArchitectureWriter pre-recovers applied-partial cache using passed statusStdout before publishOnce().
    rmSync(windowStatePath, { force: true });
    rmSync(verifiedStatePath, { force: true });
    rmSync(join(wtDir, '.codegraph'), { recursive: true, force: true });
    writeFileSync(writerStateFile, `${JSON.stringify({
      schemaVersion: 'archcontext.projection-writer-state/v1',
      remote: 'origin',
      base: 'main',
      branch: 'archctx/projection',
      runSequence: 9,
      lastProcessedSha: baseSha,
      lastSuccessfulSha: baseSha,
      lastSuccessfulBranch: 'archctx/projection',
      lastSuccessfulCommit: '7'.repeat(40),
      lastSuccessfulPublisher: 'gh',
      lastSuccessfulFiles: ['docs/architecture/index.md'],
      lastRun: { result: 'published', projectionStatus: 'applied-partial', error: null, baseSha },
    }, null, 2)}\n`);
    const liveStatusFromDisk = () => {
      const s = JSON.parse(readFileSync(writerStateFile, 'utf8')) as Record<string, unknown>;
      return statusJson((s.lastSuccessfulSha as string | null) ?? null, s.lastRun ?? null);
    };
    let followPartialCalls = 0;
    const preRecoveredExit = await followArchitectureWriter(repo, baseSha, process.execPath, {
      readPublishStatus: async () => ({ exitCode: 0, stdout: liveStatusFromDisk() }),
      publishOnce: async () => {
        followPartialCalls += 1;
        const s = JSON.parse(readFileSync(writerStateFile, 'utf8')) as { lastSuccessfulSha: string | null };
        if (!existsSync(join(wtDir, '.codegraph', 'codegraph.db')) || s.lastSuccessfulSha !== null) {
          writeFileSync(writerStateFile, `${JSON.stringify({
            ...s,
            lastRun: { result: 'already-processed', projectionStatus: null, error: null, baseSha },
          }, null, 2)}\n`);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              schemaVersion: 'archcontext.envelope/v1',
              ok: true,
              data: { result: 'already-processed', projectionStatus: null, error: null, baseSha },
            }),
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: 'archcontext.envelope/v1',
            ok: true,
            data: { result: 'published', projectionStatus: 'applied', error: null, baseSha },
          }),
        };
      },
      recoverCodeGraph: ({ baseSha: recoveredBaseSha, statusStdout }) => recoverReleaseProjectionCodeGraph({
        stateDir,
        statusStdout: statusStdout ?? liveStatusFromDisk(),
        expectedBaseSha: recoveredBaseSha ?? '',
        consumerRoot: PACKAGE_ROOT,
        env,
      }).recovered,
      wait: async () => true,
      stdout: () => {},
      stderr: () => {},
      now: () => new Date('2026-12-03T10:30:00Z'),
      windowConfig: { kind: 'daily_time', times: ['02:00'] },
      windowStatePath,
      verifiedStatePath,
      checkFreshness: () => ({ wouldFail: true, freshness: 'stale', baseSha }),
    });
    expect(preRecoveredExit).toBe(0);
    expect(followPartialCalls).toBe(1);
    expect(existsSync(join(wtDir, '.codegraph', 'codegraph.db'))).toBe(true);
    expect((JSON.parse(readFileSync(writerStateFile, 'utf8')) as { lastSuccessfulSha: unknown }).lastSuccessfulSha).toBeNull();
    expect(readProjectionPublishWindowState(windowStatePath).last_published_sha).toBe(baseSha);
    expect(readProjectionVerifiedPublishState(verifiedStatePath).verified_base_sha).toBe(baseSha);
  });

  test('ensureIsolatedWriterRepository redacts remote credentials in errors, syncs effective/credential configs, and resolves first-linked relative remotes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-writer-round2-'));
    roots.push(root);
    const git = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) =>
      execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env }).trim();

    // 1) P1-remote-credential-in-error: URL-bearing git config failure never leaks userinfo/tokens.
    const bareRemote = join(root, 'bare-remote.git');
    const repo = join(root, 'repo');
    const stateDir = join(root, 'state');
    mkdirSync(bareRemote, { recursive: true });
    mkdirSync(repo, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    git(root, ['init', '-q', '--bare', bareRemote]);
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.email', 'writer@example.com']);
    git(repo, ['config', 'user.name', 'Writer']);
    writeFileSync(join(repo, 'README.md'), 'init\n');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-qm', 'init']);
    git(repo, ['remote', 'add', 'origin', bareRemote]);

    const writerRepo = ensureIsolatedWriterRepository(stateDir, repo);
    const secretUrl = 'https://alice:top_secret_token_999@creds.example.invalid/org/repo.git';
    git(repo, ['remote', 'set-url', 'origin', secretUrl]);
    git(repo, ['remote', 'set-url', '--push', 'origin', secretUrl]);

    const configLock = join(writerRepo, '.git', 'config.lock');
    writeFileSync(configLock, 'locked-for-test\n');
    try {
      let caughtMessage = '';
      try {
        ensureIsolatedWriterRepository(stateDir, repo);
      } catch (error) {
        caughtMessage = error instanceof Error ? error.message : String(error);
      }
      expect(caughtMessage).toContain('projection writer git');
      expect(caughtMessage).not.toContain('top_secret_token_999');
      expect(caughtMessage).not.toContain('alice');
      expect(caughtMessage).not.toContain('creds.example.invalid');

      let writerError = '';
      try {
        await runArchitectureWriter(repo, 'status', { ...process.env, ARCHCONTEXT_STATE_DIR: stateDir });
      } catch (error) {
        writerError = error instanceof Error ? error.message : String(error);
      }
      expect(writerError).toContain('projection writer git');
      expect(writerError).not.toContain('top_secret_token_999');
      expect(writerError).not.toContain('alice');
    } finally {
      rmSync(configLock, { force: true });
    }
    ensureIsolatedWriterRepository(stateDir, repo);
    expect(git(writerRepo, ['remote', 'get-url', '--all', '--', 'origin'])).toBe(secretUrl);

    // 2) P1-writer-effective-git-config: include.path + includeIf.gitdir + URL-scoped credential configs.
    const isoRoot = join(root, 'isolated-git-config');
    const globalCfg = join(isoRoot, 'global.gitconfig');
    const condCfg = join(isoRoot, 'cond.gitconfig');
    const repoInc = join(isoRoot, 'repo-inc.gitconfig');
    const repoCred = join(isoRoot, 'repo-cred');
    const stateCred = join(isoRoot, 'state-cred');
    mkdirSync(repoCred, { recursive: true });
    mkdirSync(stateCred, { recursive: true });
    const toGitConfigPath = (p: string) => p.replace(/\\/g, '/');
    const isoEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: isoRoot,
      GIT_CONFIG_GLOBAL: globalCfg,
      GIT_CONFIG_NOSYSTEM: '1',
    };
    git(repoCred, ['init', '-q', '-b', 'main'], isoEnv);
    git(repoCred, ['remote', 'add', 'origin', 'https://creds.example.invalid/org/repo.git'], isoEnv);
    const realRepoCred = realpathSync(repoCred);
    const gitdirKeyword = process.platform === 'win32' ? 'gitdir/i' : 'gitdir';

    writeFileSync(
      globalCfg,
      [
        '[credential]',
        '\thelper = store --file /tmp/global-fallback',
        '[credential "https://creds.example.invalid"]',
        '\thelper = /tmp/global-host-helper',
        `[includeIf "${gitdirKeyword}:${toGitConfigPath(realRepoCred)}/"]`,
        `\tpath = ${toGitConfigPath(condCfg)}`,
        '',
      ].join('\n'),
    );
    writeFileSync(
      condCfg,
      [
        '[user]',
        '\temail = included@example.com',
        '[commit]',
        '\tgpgsign',
        '[gpg]',
        '\tformat = ssh',
        '[user]',
        '\tsigningkey = ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForWriterTest writer@example.com',
        '[core]',
        '\tsshCommand = ssh -i /tmp/included-ssh-key',
        '[credential "https://creds.example.invalid/org"]',
        '\thelper = !/tmp/included-org-helper',
        '[credential "https://creds.example.invalid"]',
        '\thelper = !/tmp/included-host-helper',
        '\tusername = included-user',
        '\tuseHttpPath',
        '[credential "https://unrelated.example.invalid"]',
        '\thelper = !/tmp/unrelated-helper',
        '',
      ].join('\n'),
    );
    writeFileSync(
      repoInc,
      [
        '[user]',
        '\tname = Local Included Writer',
        '[credential]',
        '\thelper =',
        '\thelper = !/tmp/repo-inc-helper',
        '',
      ].join('\n'),
    );
    git(repoCred, ['config', '--local', 'include.path', toGitConfigPath(repoInc)], isoEnv);

    const writerModuleUrl = new URL('../src/effects/architecture/projection-writer.ts', import.meta.url).href;
    const runChildSync = (switchToSsh: boolean) => {
      const script = [
        `import { existsSync } from 'node:fs';`,
        `import { join } from 'node:path';`,
        `import { execFileSync } from 'node:child_process';`,
        `import { ensureIsolatedWriterRepository } from ${JSON.stringify(writerModuleUrl)};`,
        `const stateDir = process.argv[1];`,
        `const repoDir = process.argv[2];`,
        `const switchToSsh = process.argv[3] === 'ssh';`,
        `if (switchToSsh) {`,
        `  execFileSync('git', ['-C', repoDir, 'remote', 'set-url', 'origin', 'git@github.com:org/repo.git']);`,
        `}`,
        `const writerDir = ensureIsolatedWriterRepository(stateDir, repoDir);`,
        `const gitLocalAll = (key) => {`,
        `  try { return execFileSync('git', ['-C', writerDir, 'config', '--local', '--get-all', key], { encoding: 'utf8' }).replace(/\\r?\\n$/, '').split(/\\r?\\n/); }`,
        `  catch { return []; }`,
        `};`,
        `const gitEffectiveAll = (key) => {`,
        `  try { return execFileSync('git', ['-C', writerDir, 'config', '--includes', '--get-all', key], { encoding: 'utf8' }).replace(/\\r?\\n$/, '').split(/\\r?\\n/); }`,
        `  catch { return []; }`,
        `};`,
        `console.log(JSON.stringify({`,
        `  writerDir,`,
        `  userName: gitEffectiveAll('user.name'),`,
        `  userEmail: gitEffectiveAll('user.email'),`,
        `  gpgFormat: gitEffectiveAll('gpg.format'),`,
        `  signingKey: gitEffectiveAll('user.signingkey'),`,
        `  commitGpgsign: execFileSync('git', ['-C', writerDir, 'config', '--bool', '--get', 'commit.gpgsign'], { encoding: 'utf8' }).trim(),`,
        `  commitGpgsignLocal: gitLocalAll('commit.gpgsign'),`,
        `  sshCommand: gitEffectiveAll('core.sshCommand'),`,
        `  includePathLocal: gitLocalAll('include.path'),`,
        `  credIncludeExists: existsSync(join(writerDir, '.git', 'repo-harness-credential.gitconfig')),`,
        `  credHelperLocal: gitLocalAll('credential.helper'),`,
        `  credHelperEffective: gitEffectiveAll('credential.helper'),`,
        `  credHostHelperLocal: gitLocalAll('credential.https://creds.example.invalid.helper'),`,
        `  credHostHelperEffective: gitEffectiveAll('credential.https://creds.example.invalid.helper'),`,
        `  credOrgHelperEffective: gitEffectiveAll('credential.https://creds.example.invalid/org.helper'),`,
        `  credUsernameEffective: gitEffectiveAll('credential.https://creds.example.invalid.username'),`,
        `  credUseHttpPathEffective: gitEffectiveAll('credential.https://creds.example.invalid.usehttppath'),`,
        `  credUnrelatedLocal: gitLocalAll('credential.https://unrelated.example.invalid.helper'),`,
        `  credUnrelatedEffective: gitEffectiveAll('credential.https://unrelated.example.invalid.helper'),`,
        `}));`,
      ].join('\n');
      const res = spawnSync(process.execPath, ['-e', script, stateCred, repoCred, switchToSsh ? 'ssh' : 'http'], {
        encoding: 'utf8',
        env: isoEnv,
      });
      expect(res.status, res.stderr).toBe(0);
      return JSON.parse(res.stdout.trim()) as {
        writerDir: string;
        userName: string[];
        userEmail: string[];
        gpgFormat: string[];
        signingKey: string[];
        commitGpgsign: string;
        commitGpgsignLocal: string[];
        sshCommand: string[];
        includePathLocal: string[];
        credIncludeExists: boolean;
        credHelperLocal: string[];
        credHelperEffective: string[];
        credHostHelperLocal: string[];
        credHostHelperEffective: string[];
        credOrgHelperEffective: string[];
        credUsernameEffective: string[];
        credUseHttpPathEffective: string[];
        credUnrelatedLocal: string[];
        credUnrelatedEffective: string[];
      };
    };

    const httpResult = runChildSync(false);
    expect(httpResult.userName).toEqual(['Local Included Writer']);
    expect(httpResult.userEmail).toEqual(['included@example.com']);
    expect(httpResult.gpgFormat).toEqual(['ssh']);
    expect(httpResult.signingKey).toEqual(['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForWriterTest writer@example.com']);
    expect(httpResult.commitGpgsign).toBe('true');
    expect(httpResult.commitGpgsignLocal).toEqual(['true']);
    expect(httpResult.sshCommand).toEqual(['ssh -i /tmp/included-ssh-key']);
    expect(httpResult.includePathLocal).toEqual(['repo-harness-credential.gitconfig']);
    expect(httpResult.credIncludeExists).toBe(true);
    expect(httpResult.credHelperLocal).toEqual([]);
    expect(httpResult.credHelperEffective).toEqual(['store --file /tmp/global-fallback', '', '!/tmp/repo-inc-helper']);
    expect(httpResult.credHostHelperLocal).toEqual([]);
    expect(httpResult.credHostHelperEffective).toEqual(['/tmp/global-host-helper', '!/tmp/included-host-helper']);
    expect(httpResult.credOrgHelperEffective).toEqual(['!/tmp/included-org-helper']);
    expect(httpResult.credUsernameEffective).toEqual(['included-user']);
    expect(httpResult.credUseHttpPathEffective).toEqual(['true']);
    expect(httpResult.credUnrelatedLocal).toEqual([]);
    expect(httpResult.credUnrelatedEffective).toEqual([]);

    const sshResult = runChildSync(true);
    expect(sshResult.includePathLocal).toEqual([]);
    expect(sshResult.credIncludeExists).toBe(false);
    expect(sshResult.credHelperLocal).toEqual([]);
    expect(sshResult.credHostHelperLocal).toEqual([]);
    expect(sshResult.credOrgHelperEffective).toEqual([]);
    expect(sshResult.credUsernameEffective).toEqual([]);
    expect(sshResult.credUseHttpPathEffective).toEqual([]);

    // P1-credential-helper-reset: appending a URL-scoped helper never resets a generic global helper.
    const fillRoot = join(root, 'credential-fill-fallback');
    const fillGlobalCfg = join(fillRoot, 'global.gitconfig');
    const fillRepo = join(fillRoot, 'repo');
    const fillState = join(fillRoot, 'state');
    const fillGenericJs = join(fillRoot, 'generic-helper.js');
    const fillNoopJs = join(fillRoot, 'noop-helper.js');
    mkdirSync(fillRepo, { recursive: true });
    mkdirSync(fillState, { recursive: true });
    writeFileSync(fillGenericJs, 'if (process.argv[2] === "get") process.stdout.write("username=global-u\\npassword=global-p\\n");\n');
    writeFileSync(fillNoopJs, '');
    const execQuoted = `"${toGitConfigPath(process.execPath)}"`;
    const genericCmd = `!${execQuoted} "${toGitConfigPath(fillGenericJs)}"`;
    const noopCmd = `!${execQuoted} "${toGitConfigPath(fillNoopJs)}"`;
    writeFileSync(
      fillGlobalCfg,
      [
        '[credential]',
        `\thelper = ${genericCmd}`,
        '[credential "https://fill.example.invalid"]',
        `\thelper = ${noopCmd}`,
        '',
      ].join('\n'),
    );
    const fillEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fillRoot,
      GIT_CONFIG_GLOBAL: fillGlobalCfg,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    };
    git(fillRepo, ['init', '-q', '-b', 'main'], fillEnv);
    git(fillRepo, ['remote', 'add', 'origin', 'https://fill.example.invalid/org/repo.git'], fillEnv);
    git(fillRepo, ['config', '--local', 'credential.https://fill.example.invalid.helper', noopCmd], fillEnv);
    const fillScript = [
      `import { ensureIsolatedWriterRepository } from ${JSON.stringify(writerModuleUrl)};`,
      `console.log(ensureIsolatedWriterRepository(process.argv[1], process.argv[2]));`,
    ].join('\n');
    const fillWriterRes = spawnSync(process.execPath, ['-e', fillScript, fillState, fillRepo], {
      encoding: 'utf8',
      env: fillEnv,
    });
    expect(fillWriterRes.status, fillWriterRes.stderr).toBe(0);
    const fillWriterDir = fillWriterRes.stdout.trim();
    const fillCredRes = spawnSync('git', ['-C', fillWriterDir, 'credential', 'fill'], {
      input: 'protocol=https\nhost=fill.example.invalid\n\n',
      encoding: 'utf8',
      env: fillEnv,
    });
    expect(fillCredRes.status, fillCredRes.stderr).toBe(0);
    expect(fillCredRes.stdout).toContain('username=global-u');
    expect(fillCredRes.stdout).toContain('password=global-p');

    // P1-writer-usehttppath-precedence: cross-section last-match precedence (generic vs host-scoped useHttpPath) holds across re-syncs.
    const uhpRoot = join(root, 'usehttppath-precedence');
    const uhpGlobalCfg = join(uhpRoot, 'global.gitconfig');
    const uhpRepo = join(uhpRoot, 'repo');
    const uhpState = join(uhpRoot, 'state');
    const uhpStoreFile = join(uhpRoot, 'creds.store');
    mkdirSync(uhpRepo, { recursive: true });
    mkdirSync(uhpState, { recursive: true });
    writeFileSync(
      uhpStoreFile,
      [
        'https://host-u:host-p@uhp.example.invalid',
        'https://path-u:path-p@uhp.example.invalid/org/repo.git',
        '',
      ].join('\n'),
    );
    const uhpHelperCmd = `store --file "${toGitConfigPath(uhpStoreFile)}"`;
    writeFileSync(uhpGlobalCfg, '[credential]\n\tuseHttpPath = true\n');
    const uhpEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: uhpRoot,
      GIT_CONFIG_GLOBAL: uhpGlobalCfg,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    };
    git(uhpRepo, ['init', '-q', '-b', 'main'], uhpEnv);
    git(uhpRepo, ['remote', 'add', 'origin', 'https://uhp.example.invalid/org/repo.git'], uhpEnv);
    const uhpRepoConfigBase = readFileSync(join(uhpRepo, '.git', 'config'), 'utf8');
    const syncAndFillUhp = (trailingSections: string) => {
      writeFileSync(join(uhpRepo, '.git', 'config'), `${uhpRepoConfigBase}\n${trailingSections}`);
      const writerRes = spawnSync(process.execPath, ['-e', fillScript, uhpState, uhpRepo], {
        encoding: 'utf8',
        env: uhpEnv,
      });
      expect(writerRes.status, writerRes.stderr).toBe(0);
      const uhpWriterDir = writerRes.stdout.trim();
      const sourceFill = spawnSync('git', ['-C', uhpRepo, 'credential', 'fill'], {
        input: 'url=https://uhp.example.invalid/org/repo.git\n\n',
        encoding: 'utf8',
        env: uhpEnv,
      });
      expect(sourceFill.status, sourceFill.stderr).toBe(0);
      const writerFill = spawnSync('git', ['-C', uhpWriterDir, 'credential', 'fill'], {
        input: 'url=https://uhp.example.invalid/org/repo.git\n\n',
        encoding: 'utf8',
        env: uhpEnv,
      });
      expect(writerFill.status, writerFill.stderr).toBe(0);
      return { sourceStdout: sourceFill.stdout, writerStdout: writerFill.stdout };
    };
    const hostFirst = syncAndFillUhp(
      [
        '[credential]',
        `\thelper = ${uhpHelperCmd}`,
        '[credential "https://uhp.example.invalid"]',
        '\tuseHttpPath = true',
        '[credential]',
        '\tuseHttpPath = false',
        '',
      ].join('\n'),
    );
    expect(hostFirst.sourceStdout).toContain('username=host-u');
    expect(hostFirst.sourceStdout).toContain('password=host-p');
    expect(hostFirst.sourceStdout).not.toContain('path=');
    expect(hostFirst.writerStdout).toContain('username=host-u');
    expect(hostFirst.writerStdout).toContain('password=host-p');
    expect(hostFirst.writerStdout).not.toContain('path=');

    const genericFirst = syncAndFillUhp(
      [
        '[credential]',
        `\thelper = ${uhpHelperCmd}`,
        '\tuseHttpPath = false',
        '[credential "https://uhp.example.invalid"]',
        '\tuseHttpPath = true',
        '',
      ].join('\n'),
    );
    expect(genericFirst.sourceStdout).toContain('username=path-u');
    expect(genericFirst.sourceStdout).toContain('password=path-p');
    expect(genericFirst.sourceStdout).toContain('path=org/repo.git');
    expect(genericFirst.writerStdout).toContain('username=path-u');
    expect(genericFirst.writerStdout).toContain('password=path-p');
    expect(genericFirst.writerStdout).toContain('path=org/repo.git');

    // 3) P2-first-linked-relative-remote: resolving from linked worktree FIRST resolves relative to primary checkout.
    const sepRoot = join(root, 'separate-git-dir-case');
    const sepGitDir = join(sepRoot, 'git-store', 'repo.git');
    const checkoutParent = join(sepRoot, 'work');
    const primarySep = join(checkoutParent, 'primary');
    const sepBareRemote = join(checkoutParent, 'rel-remote.git');
    const sepLinkedWt = join(sepRoot, 'elsewhere', 'linked-wt');
    const sepFreshState = join(sepRoot, 'fresh-state');
    const sepCoreWorktreeInclude = join(sepRoot, 'core-worktree.gitconfig');
    mkdirSync(sepBareRemote, { recursive: true });
    mkdirSync(join(sepRoot, 'git-store'), { recursive: true });
    mkdirSync(checkoutParent, { recursive: true });
    mkdirSync(join(sepRoot, 'elsewhere'), { recursive: true });
    mkdirSync(sepFreshState, { recursive: true });
    git(sepRoot, ['init', '-q', '--bare', sepBareRemote]);
    git(sepRoot, ['init', '-q', '--separate-git-dir', sepGitDir, '-b', 'main', primarySep]);
    writeFileSync(sepCoreWorktreeInclude, `[core]\n\tworktree = ${toGitConfigPath(primarySep)}\n`);
    git(primarySep, ['config', '--local', 'include.path', toGitConfigPath(sepCoreWorktreeInclude)]);
    git(primarySep, ['config', 'user.email', 'writer@example.com']);
    git(primarySep, ['config', 'user.name', 'Writer']);
    writeFileSync(join(primarySep, 'README.md'), 'sep\n');
    git(primarySep, ['add', 'README.md']);
    git(primarySep, ['commit', '-qm', 'init']);
    git(primarySep, ['remote', 'add', 'origin', '../rel-remote.git']);
    git(primarySep, ['worktree', 'add', '--detach', sepLinkedWt, 'HEAD']);

    const sepWriter = ensureIsolatedWriterRepository(sepFreshState, sepLinkedWt);
    expect(resolve(git(sepWriter, ['remote', 'get-url', '--all', '--', 'origin']))).toBe(resolve(realpathSync(sepBareRemote)));

    // Normal repository without core.worktree exercised via `worktree list --porcelain -z` primary entry.
    const normRoot = join(root, 'normal-first-linked');
    const normCheckoutParent = join(normRoot, 'work');
    const normPrimary = join(normCheckoutParent, 'primary');
    const normBareRemote = join(normCheckoutParent, 'rel-remote.git');
    const normLinkedWt = join(normRoot, 'elsewhere', 'linked-wt');
    const normFreshState = join(normRoot, 'fresh-state');
    mkdirSync(normBareRemote, { recursive: true });
    mkdirSync(normPrimary, { recursive: true });
    mkdirSync(join(normRoot, 'elsewhere'), { recursive: true });
    mkdirSync(normFreshState, { recursive: true });
    git(normRoot, ['init', '-q', '--bare', normBareRemote]);
    git(normPrimary, ['init', '-q', '-b', 'main']);
    git(normPrimary, ['config', 'user.email', 'writer@example.com']);
    git(normPrimary, ['config', 'user.name', 'Writer']);
    writeFileSync(join(normPrimary, 'README.md'), 'norm\n');
    git(normPrimary, ['add', 'README.md']);
    git(normPrimary, ['commit', '-qm', 'init']);
    git(normPrimary, ['remote', 'add', 'origin', '../rel-remote.git']);
    git(normPrimary, ['worktree', 'add', '--detach', normLinkedWt, 'HEAD']);

    const normWriter = ensureIsolatedWriterRepository(normFreshState, normLinkedWt);
    expect(resolve(git(normWriter, ['remote', 'get-url', '--all', '--', 'origin']))).toBe(resolve(realpathSync(normBareRemote)));

    // First-invocation from linked worktree of a --separate-git-dir repo WITHOUT core.worktree fails closed on relative remote,
    // while an absolute remote URL succeeds cleanly without falling back to the split git-dir metadata directory.
    const noCwRoot = join(root, 'separate-git-dir-no-core-worktree');
    const noCwGitDir = join(noCwRoot, 'git-store', 'repo.git');
    const noCwPrimary = join(noCwRoot, 'work', 'primary');
    const noCwBare = join(noCwRoot, 'work', 'rel-remote.git');
    const noCwLinked = join(noCwRoot, 'elsewhere', 'linked-wt');
    const noCwState = join(noCwRoot, 'fresh-state');
    mkdirSync(noCwBare, { recursive: true });
    mkdirSync(join(noCwRoot, 'git-store'), { recursive: true });
    mkdirSync(join(noCwRoot, 'work'), { recursive: true });
    mkdirSync(join(noCwRoot, 'elsewhere'), { recursive: true });
    mkdirSync(noCwState, { recursive: true });
    git(noCwRoot, ['init', '-q', '--bare', noCwBare]);
    git(noCwRoot, ['init', '-q', '--separate-git-dir', noCwGitDir, '-b', 'main', noCwPrimary]);
    git(noCwPrimary, ['config', 'user.email', 'writer@example.com']);
    git(noCwPrimary, ['config', 'user.name', 'Writer']);
    writeFileSync(join(noCwPrimary, 'README.md'), 'nocw\n');
    git(noCwPrimary, ['add', 'README.md']);
    git(noCwPrimary, ['commit', '-qm', 'init']);
    git(noCwPrimary, ['remote', 'add', 'origin', '../rel-remote.git']);
    git(noCwPrimary, ['worktree', 'add', '--detach', noCwLinked, 'HEAD']);

    expect(() => ensureIsolatedWriterRepository(noCwState, noCwLinked)).toThrow(
      /projection writer cannot resolve a relative remote URL from a linked worktree when the primary checkout cannot be identified/,
    );
    git(noCwLinked, ['remote', 'set-url', 'origin', noCwBare]);
    const noCwAbsWriter = ensureIsolatedWriterRepository(noCwState, noCwLinked);
    expect(resolve(git(noCwAbsWriter, ['remote', 'get-url', '--all', '--', 'origin']))).toBe(resolve(realpathSync(noCwBare)));

    // Split --separate-git-dir .../meta/.git (basename '.git', empty container dir) without core.worktree also fails closed on relative remote.
    const dotGitMetaRoot = join(root, 'separate-dotgit-no-cw');
    const dotGitMeta = join(dotGitMetaRoot, 'meta', '.git');
    const dotGitPrimary = join(dotGitMetaRoot, 'src', 'primary');
    const dotGitBare = join(dotGitMetaRoot, 'src', 'rel-remote.git');
    const dotGitLinked = join(dotGitMetaRoot, 'elsewhere', 'wt');
    const dotGitState = join(dotGitMetaRoot, 'fresh-state');
    mkdirSync(dotGitBare, { recursive: true });
    mkdirSync(join(dotGitMetaRoot, 'meta'), { recursive: true });
    mkdirSync(join(dotGitMetaRoot, 'src'), { recursive: true });
    mkdirSync(join(dotGitMetaRoot, 'elsewhere'), { recursive: true });
    mkdirSync(dotGitState, { recursive: true });
    git(dotGitMetaRoot, ['init', '-q', '--bare', dotGitBare]);
    git(dotGitMetaRoot, ['init', '-q', '--separate-git-dir', dotGitMeta, '-b', 'main', dotGitPrimary]);
    git(dotGitPrimary, ['config', 'user.email', 'writer@example.com']);
    git(dotGitPrimary, ['config', 'user.name', 'Writer']);
    writeFileSync(join(dotGitPrimary, 'README.md'), 'dotgit-nocw\n');
    git(dotGitPrimary, ['add', 'README.md']);
    git(dotGitPrimary, ['commit', '-qm', 'init']);
    git(dotGitPrimary, ['remote', 'add', 'origin', '../rel-remote.git']);
    git(dotGitPrimary, ['worktree', 'add', '--detach', dotGitLinked, 'HEAD']);
    expect(() => ensureIsolatedWriterRepository(dotGitState, dotGitLinked)).toThrow(
      /projection writer cannot resolve a relative remote URL from a linked worktree when the primary checkout cannot be identified/,
    );
  });

  test('assertReleaseProjectionTargetMatches normalizes GitHub/local targets and fails closed without leaking credentials', () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-target-match-'));
    roots.push(root);
    const git = (cwd: string, args: string[]) =>
      execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

    const checkoutParent = join(root, 'work');
    const repo = join(checkoutParent, 'repo');
    const wt = join(root, 'elsewhere', 'wt');
    const targetBare = join(checkoutParent, 'target.git');
    const targetAlias = join(checkoutParent, 'target-alias.git');
    const forkBare = join(checkoutParent, 'fork.git');
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(root, 'elsewhere'), { recursive: true });
    mkdirSync(targetBare, { recursive: true });
    mkdirSync(forkBare, { recursive: true });
    git(root, ['init', '-q', '--bare', targetBare]);
    git(root, ['init', '-q', '--bare', forkBare]);
    symlinkSync(targetBare, targetAlias, process.platform === 'win32' ? 'junction' : 'dir');

    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.email', 't@example.com']);
    git(repo, ['config', 'user.name', 'Test']);
    writeFileSync(join(repo, 'README.md'), 'target\n');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-qm', 'init']);
    git(repo, ['worktree', 'add', '--detach', wt, 'HEAD']);

    // GitHub HTTPS fetch (even with embedded userinfo) matches SCP / SSH pushurl of same owner/repo.
    git(repo, ['remote', 'add', 'origin', 'https://read-user:read_secret@github.com/Aimpact-Inc/Repo-Harness.git']);
    git(repo, ['remote', 'set-url', '--push', 'origin', 'git@github.com:aimpact-inc/repo-harness']);
    expect(() => assertReleaseProjectionTargetMatches(repo, 'origin')).not.toThrow();

    git(repo, ['remote', 'set-url', '--push', 'origin', 'ssh://git@github.com/aimpact-inc/repo-harness.git']);
    expect(() => assertReleaseProjectionTargetMatches(repo, 'origin')).not.toThrow();

    // Fork pushurl fails closed and never leaks embedded credentials.
    git(repo, ['remote', 'set-url', '--push', 'origin', 'https://x-access-token:tok_secret_123@github.com/fork-user/repo-harness.git']);
    let forkErr = '';
    try {
      assertReleaseProjectionTargetMatches(repo, 'origin');
    } catch (error) {
      forkErr = error instanceof Error ? error.message : String(error);
    }
    expect(forkErr).toMatch(/github\.com\/fork-user\/repo-harness.*github\.com\/aimpact-inc\/repo-harness/);
    expect(forkErr).not.toContain('tok_secret_123');
    expect(forkErr).not.toContain('x-access-token');

    // Cross-kind local vs GitHub fails closed.
    git(repo, ['remote', 'set-url', 'origin', targetBare]);
    expect(() => assertReleaseProjectionTargetMatches(repo, 'origin')).toThrow(/does not match release remote origin/);

    // Relative local remote resolved from linked worktree matches symlinked file:// alias and rejects fork bare.
    git(repo, ['remote', 'set-url', 'origin', '../target.git']);
    git(repo, ['remote', 'set-url', '--push', 'origin', pathToFileURL(targetAlias).href]);
    expect(() => assertReleaseProjectionTargetMatches(wt, 'origin')).not.toThrow();

    git(repo, ['remote', 'set-url', '--push', 'origin', '../fork.git']);
    expect(() => assertReleaseProjectionTargetMatches(wt, 'origin')).toThrow(/does not match release remote origin/);

    // Unparseable pushurl fails closed without leaking userinfo.
    git(repo, ['remote', 'set-url', '--push', 'origin', 'https://alice:tok_bad_999@::invalid-host/a/b']);
    let unparseableErr = '';
    try {
      assertReleaseProjectionTargetMatches(repo, 'origin');
    } catch (error) {
      unparseableErr = error instanceof Error ? error.message : String(error);
    }
    expect(unparseableErr).toContain('could not be normalized (credentials redacted)');
    expect(unparseableErr).not.toContain('tok_bad_999');
    expect(unparseableErr).not.toContain('alice');

    // P2-release-run-worktree-target: worktree-scoped origin.pushurl override inside detached release worktree fails closed.
    git(repo, ['config', '--local', '--unset-all', 'remote.origin.pushurl']);
    git(repo, ['remote', 'set-url', 'origin', '../target.git']);
    git(repo, ['config', '--local', 'extensions.worktreeConfig', 'true']);
    git(wt, ['config', '--worktree', 'remote.origin.pushurl', '../fork.git']);
    expect(() => assertReleaseProjectionTargetMatches(repo, 'origin')).not.toThrow();
    expect(() => assertReleaseProjectionTargetMatches(repo, 'origin', wt)).toThrow(/does not match release remote origin/);

    // P1-publication-target-drift: scheme default ports match cleanly while non-default ports are preserved and rejected on mismatch.
    git(repo, ['config', '--local', 'extensions.worktreeConfig', 'false']);
    git(repo, ['remote', 'set-url', 'origin', 'https://git.example.invalid:443/Aimpact-Inc/Repo-Harness.git']);
    git(repo, ['remote', 'set-url', '--push', 'origin', 'ssh://git@git.example.invalid:22/aimpact-inc/repo-harness.git']);
    expect(() => assertReleaseProjectionTargetMatches(repo, 'origin')).not.toThrow();

    git(repo, ['remote', 'set-url', 'origin', 'https://git.example.invalid:8443/aimpact-inc/repo-harness.git']);
    git(repo, ['remote', 'set-url', '--push', 'origin', 'https://git.example.invalid:9443/aimpact-inc/repo-harness.git']);
    expect(() => assertReleaseProjectionTargetMatches(repo, 'origin')).toThrow(
      /git\.example\.invalid:9443\/aimpact-inc\/repo-harness.*git\.example\.invalid:8443\/aimpact-inc\/repo-harness/,
    );
    git(repo, ['remote', 'set-url', '--push', 'origin', 'https://git.example.invalid/aimpact-inc/repo-harness.git']);
    expect(() => assertReleaseProjectionTargetMatches(repo, 'origin')).toThrow(
      /git\.example\.invalid\/aimpact-inc\/repo-harness.*git\.example\.invalid:8443\/aimpact-inc\/repo-harness/,
    );

    // Explicit origin.pushurl == origin.url stays explicit in isolated writer (not hijacked by global pushInsteadOf),
    // and assertReleaseProjectionTargetMatches(..., stateDir) checks the isolated writer's effective endpoint.
    const driftRoot = join(root, 'pushinsteadof-drift');
    const driftGlobal = join(driftRoot, 'global.gitconfig');
    const driftRepo = join(driftRoot, 'repo');
    const driftState = join(driftRoot, 'state');
    mkdirSync(driftRepo, { recursive: true });
    mkdirSync(driftState, { recursive: true });
    writeFileSync(
      driftGlobal,
      ['[url "https://fork.example.invalid/"]', '\tpushInsteadOf = https://upstream.example.invalid/', ''].join('\n'),
    );
    const driftEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: driftRoot,
      GIT_CONFIG_GLOBAL: driftGlobal,
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const gitDrift = (cwd: string, args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: driftEnv }).trim();
    gitDrift(driftRepo, ['init', '-q', '-b', 'main']);
    gitDrift(driftRepo, ['remote', 'add', 'origin', 'https://upstream.example.invalid/org/repo.git']);
    gitDrift(driftRepo, ['remote', 'set-url', '--push', 'origin', 'https://upstream.example.invalid/org/repo.git']);
    const writerModuleUrl = new URL('../src/effects/architecture/projection-writer.ts', import.meta.url).href;
    const driftCheckScript = [
      `import { execFileSync } from 'node:child_process';`,
      `import { ensureIsolatedWriterRepository, assertReleaseProjectionTargetMatches } from ${JSON.stringify(writerModuleUrl)};`,
      `const stateDir = process.argv[1];`,
      `const repoDir = process.argv[2];`,
      `const writerDir = ensureIsolatedWriterRepository(stateDir, repoDir);`,
      `assertReleaseProjectionTargetMatches(repoDir, 'origin', repoDir, stateDir);`,
      `console.log(JSON.stringify({`,
      `  writerPushLocal: execFileSync('git', ['-C', writerDir, 'config', '--local', '--get-all', 'remote.origin.pushurl'], { encoding: 'utf8' }).trim().split(/\\r?\\n/),`,
      `  writerPushEffective: execFileSync('git', ['-C', writerDir, 'remote', 'get-url', '--push', '--all', '--', 'origin'], { encoding: 'utf8' }).trim().split(/\\r?\\n/),`,
      `}));`,
    ].join('\n');
    const driftRes = spawnSync(process.execPath, ['-e', driftCheckScript, driftState, driftRepo], { encoding: 'utf8', env: driftEnv });
    expect(driftRes.status, driftRes.stderr).toBe(0);
    const parsedDrift = JSON.parse(driftRes.stdout.trim()) as { writerPushLocal: string[]; writerPushEffective: string[] };
    expect(parsedDrift.writerPushLocal).toEqual(['https://upstream.example.invalid/org/repo.git']);
    expect(parsedDrift.writerPushEffective).toEqual(['https://upstream.example.invalid/org/repo.git']);

    // When origin.pushurl matches global pushInsteadOf (no explicit local pushurl), stateDir-backed assertion rejects fork push target.
    gitDrift(driftRepo, ['config', '--local', '--unset-all', 'remote.origin.pushurl']);
    const mirrorDriftScript = [
      `import { assertReleaseProjectionTargetMatches } from ${JSON.stringify(writerModuleUrl)};`,
      `assertReleaseProjectionTargetMatches(process.argv[1], 'origin', process.argv[1], process.argv[2]);`,
    ].join('\n');
    const mirrorDriftRes = spawnSync(process.execPath, ['-e', mirrorDriftScript, driftRepo, driftState], { encoding: 'utf8', env: driftEnv });
    expect(mirrorDriftRes.status).not.toBe(0);
    expect(mirrorDriftRes.stderr).toContain('fork.example.invalid/org/repo');
  });

  test('evaluateRepositoryFreshnessGate fetches push-side base, buildWriterGitTransportEnv forwards http.* via GIT_CONFIG_COUNT, and verified state retains publishedCommit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-r2-v6-'));
    roots.push(root);
    const git = (cwd: string | undefined, args: string[], env?: NodeJS.ProcessEnv) => execFileSync(
      'git',
      cwd ? ['-C', cwd, ...args] : args,
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...(env ? { env } : {}) },
    ).trim();

    // 1) P1-freshness-reads-fetch-side: fetch origin is fresh, pushurl target is stale (>3h) and triggers --base-sha bypass.
    const freshRoot = join(root, 'push-side-freshness');
    const fetchBare = join(freshRoot, 'fetch-origin.git');
    const pushBare = join(freshRoot, 'push-origin.git');
    const workRepo = join(freshRoot, 'repo');
    const freshState = join(freshRoot, 'state');
    mkdirSync(fetchBare, { recursive: true });
    mkdirSync(pushBare, { recursive: true });
    mkdirSync(freshState, { recursive: true });
    git(undefined, ['init', '-q', '--bare', fetchBare]);
    git(undefined, ['init', '-q', '--bare', pushBare]);
    git(undefined, ['clone', '-q', fetchBare, workRepo]);
    git(workRepo, ['checkout', '-q', '-b', 'main']);
    git(workRepo, ['config', 'user.email', 'test@example.com']);
    git(workRepo, ['config', 'user.name', 'Test']);
    mkdirSync(join(workRepo, '.archcontext', 'model', 'nodes'), { recursive: true });
    mkdirSync(join(workRepo, '.ai', 'harness'), { recursive: true });
    mkdirSync(join(workRepo, 'docs', 'architecture'), { recursive: true });
    writeFileSync(join(workRepo, '.ai', 'harness', 'policy.json'), `${JSON.stringify({
      context: { capability_source: 'archcontext' },
      architecture: { projection_provider: 'archctx', projection_apply: 'manual', projection_version: ARCHCTX_REQUIRED_VERSION, projection_timeout_ms: 120_000 },
    })}\n`);
    writeFileSync(join(workRepo, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(workRepo, 'package.json'), `${JSON.stringify({ name: 'freshness-push-test', version: '1.0.0', dependencies: { archctx: ARCHCTX_REQUIRED_VERSION } })}\n`);
    writeFileSync(join(workRepo, '.archcontext', 'manifest.yaml'), 'schemaVersion: archcontext.manifest/v1\n');
    copyFileSync(join(PACKAGE_ROOT, 'node_modules', 'archctx-contracts', 'fixtures', 'valid', 'projection-manifest.json'), join(workRepo, 'docs', 'architecture', '.projection-manifest.json'));
    writeFileSync(join(workRepo, 'docs', 'architecture', 'index.md'), 'old\n');
    writeFileSync(join(workRepo, 'src.ts'), 'export const v = 1;\n');
    const staleDateEnv = { ...process.env, GIT_AUTHOR_DATE: '2026-12-03T06:00:00Z', GIT_COMMITTER_DATE: '2026-12-03T06:00:00Z' };
    git(workRepo, ['add', '.'], staleDateEnv);
    git(workRepo, ['commit', '-qm', 'manifest baseline'], staleDateEnv);
    writeFileSync(join(workRepo, 'src.ts'), 'export const v = 2;\n');
    git(workRepo, ['add', 'src.ts'], staleDateEnv);
    git(workRepo, ['commit', '-qm', 'stale edit on publication repo'], staleDateEnv);
    const stalePubSha = git(workRepo, ['rev-parse', 'HEAD']);
    git(workRepo, ['push', '-q', pushBare, 'HEAD:refs/heads/main']);
    git(pushBare, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

    // Fetch remote advances with fresh manifest/render commit that local `repo` tracks on fetch side.
    writeFileSync(join(workRepo, 'docs', 'architecture', 'index.md'), 'fresh-rendered\n');
    const freshDateEnv = { ...process.env, GIT_AUTHOR_DATE: '2026-12-03T10:15:00Z', GIT_COMMITTER_DATE: '2026-12-03T10:15:00Z' };
    git(workRepo, ['add', 'docs/architecture/index.md'], freshDateEnv);
    git(workRepo, ['commit', '-qm', 'fresh fetch mirror commit'], freshDateEnv);
    const freshFetchSha = git(workRepo, ['rev-parse', 'HEAD']);
    git(workRepo, ['push', '-q', '-u', 'origin', 'main']);
    git(fetchBare, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    git(workRepo, ['remote', 'set-url', '--push', 'origin', pushBare]);

    const resFixture = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'node_modules', 'archctx-contracts', 'fixtures', 'valid', 'projection-result.json'), 'utf8'));
    const nativeFixture = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'node_modules', 'archctx-contracts', 'fixtures', 'valid', 'native-context-export.json'), 'utf8'));
    const contractsEntry = createRequire(join(PACKAGE_ROOT, 'package.json')).resolve('archctx-contracts');
    const fakeResponsesPath = join(freshRoot, 'fake-node-responses.json');
    writeFileSync(
      fakeResponsesPath,
      JSON.stringify({
        capabilities: {
          schemaVersion: 'archcontext.capabilities/v1',
          package: { name: 'archctx', version: ARCHCTX_REQUIRED_VERSION },
          protocol: { wire: 'v1' },
          schemas: {},
          renderers: {},
          features: [],
        },
        baseInputSnapshot: resFixture.inputSnapshot,
        nativeFixture,
        stalePubSha,
        freshFetchSha,
        preimageDigest: digest('6'),
        outputDigest: digest('7'),
      }),
    );
    const fakeNodeSrc = join(freshRoot, 'fake-node-stub.ts');
    writeFileSync(
      fakeNodeSrc,
      [
        'import { readFileSync } from "node:fs";',
        `import { projectionResultReceiptDigest } from ${JSON.stringify(contractsEntry)};`,
        'const args = process.argv.slice(2);',
        'if (args[0] === "--version") { console.log("v24.18.0"); process.exit(0); }',
        'const cfg = JSON.parse(readFileSync(process.env.RH_FAKE_NODE_CFG!, "utf8"));',
        'const cmd = args.slice(1);',
        'const env = (requestId: string, data: unknown) => console.log(JSON.stringify({ schemaVersion: "archcontext.envelope/v1", ok: true, requestId, data }));',
        'if (cmd[0] === "capabilities") { console.log(JSON.stringify(cfg.capabilities)); process.exit(0); }',
        'if (cmd[0] === "projection" && cmd[1] === "publish-status") { env("projection.publish-status", { schemaVersion: "archcontext.projection-publish-status/v1", worktreePath: null, lastSuccessfulSha: null, lastRun: null }); process.exit(0); }',
        'if (cmd[0] === "export" && cmd[1] === "native") {',
        '  const cIdx = cmd.indexOf("--commit");',
        '  env("export.native", { ...cfg.nativeFixture, snapshot: { source: cIdx !== -1 ? "ref" : "worktree", headSha: cIdx !== -1 ? cmd[cIdx + 1] : cfg.stalePubSha, headTreeOid: "b".repeat(40), validation: "stable-read" } });',
        '  process.exit(0);',
        '}',
        'if (cmd[0] === "resolve") {',
        '  const idx = cmd.indexOf("--paths-from");',
        '  const paths = readFileSync(cmd[idx + 1]!, "utf8").split(/\\r?\\n/).filter(Boolean);',
        '  env("resolve", { results: paths.map((p: string) => ({ path: p, matched: false, ambiguous: false, owningCapabilityId: null })) });',
        '  process.exit(0);',
        '}',
        'if (cmd[0] === "projection" && cmd[1] === "run") {',
        '  const idx = cmd.indexOf("--request-json");',
        '  const req = JSON.parse(cmd[idx + 1]!);',
        '  const changed = req.expected.headSha === cfg.stalePubSha;',
        '  const snap = { ...cfg.baseInputSnapshot, repositoryId: req.expected.repositoryId, workspaceId: req.expected.workspaceId, headSha: req.expected.headSha, baseHeadSha: req.expected.headSha, worktreeDigest: req.expected.worktreeDigest };',
        '  const withoutReceipt = {',
        '    schemaVersion: "archcontext.projection-result/v3",',
        '    requestId: req.requestId,',
        '    status: changed ? "planned" : "noop",',
        '    inputSnapshot: snap,',
        '    outputSnapshot: snap,',
        '    affectedNodeIds: [],',
        '    files: changed ? [{ path: "docs/architecture/index.md", action: "update", preimageDigest: cfg.preimageDigest, outputDigest: cfg.outputDigest }] : [],',
        '    changes: changed ? [{ targetId: "projection_target.architecture.index", path: "docs/architecture/index.md", affectedCapabilityIds: [], outputChanged: true, semanticChanged: false, proofChanged: false, plannedAction: "update", classification: "output-change", reasonCodes: ["rendered-output-changed"] }] : [],',
        '    humanActions: [],',
        '    refreshSignals: [],',
        '  };',
        '  env("projection.run", { ...withoutReceipt, receiptDigest: projectionResultReceiptDigest(withoutReceipt) });',
        '  process.exit(0);',
        '}',
        'process.exit(2);',
      ].join('\n'),
    );
    const fakeNodeBin = compileNativeTestExecutable(freshRoot, 'fake-node', fakeNodeSrc);
    const freshnessEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ARCHCONTEXT_STATE_DIR: freshState,
      REPO_HARNESS_NODE_BIN: fakeNodeBin,
      RH_FAKE_NODE_CFG: fakeResponsesPath,
    };
    const nowTime = new Date('2026-12-03T10:30:00Z');
    const pushFreshness = evaluateRepositoryFreshnessGate(workRepo, workRepo, freshnessEnv, nowTime);
    expect(pushFreshness).toEqual({
      wouldFail: true,
      freshness: 'stale',
      baseSha: stalePubSha,
    });
    const noStateEnv = { ...freshnessEnv };
    delete noStateEnv.ARCHCONTEXT_STATE_DIR;
    expect(evaluateRepositoryFreshnessGate(workRepo, workRepo, noStateEnv, nowTime)).toEqual({
      wouldFail: true,
      freshness: 'stale',
      baseSha: stalePubSha,
    });

    mkdirSync(join(workRepo, 'node_modules'), { recursive: true });
    writeFileSync(join(workRepo, 'node_modules', '.repo-harness-writer-install'), `${freshFetchSha}\n`);
    const windowStatePath = join(freshRoot, 'follow-window.json');
    const verifiedStatePath = join(freshRoot, 'follow-verified.json');
    let observedBypassBaseSha: string | undefined;
    const followExit = await followArchitectureWriter(workRepo, freshFetchSha, process.execPath, {
      env: freshnessEnv,
      windowConfig: { kind: 'daily_time', times: ['23:00'] },
      windowStatePath,
      verifiedStatePath,
      now: () => nowTime,
      checkFreshness: (at) => evaluateRepositoryFreshnessGate(workRepo, workRepo, freshnessEnv, at),
      publishOnce: async (opts) => {
        observedBypassBaseSha = opts?.baseSha;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: 'archcontext.envelope/v1',
            ok: true,
            data: { result: 'published', projectionStatus: 'applied', error: null, baseSha: opts?.baseSha ?? null },
          }),
        };
      },
      wait: async () => true,
      stdout: () => {},
      stderr: () => {},
    });
    expect(followExit).toBe(0);
    expect(observedBypassBaseSha).toBe(stalePubSha);
    expect(readProjectionPublishWindowState(windowStatePath).last_published_sha).toBe(stalePubSha);
    expect(readProjectionVerifiedPublishState(verifiedStatePath).verified_base_sha).toBe(stalePubSha);

    // 1b) P1-multiple-push-urls-bypass-window: multiple same-repo push URLs stay valid and do not bypass the window; mismatched repos fail closed.
    expect(
      resolveFreshnessPushUrls(
        [
          'https://github.com/aimpact-inc/repo-harness.git',
          'git@github.com:aimpact-inc/repo-harness.git',
          'https://github.com/aimpact-inc/repo-harness.git',
        ],
        null,
      ),
    ).toEqual([
      'https://github.com/aimpact-inc/repo-harness.git',
      'git@github.com:aimpact-inc/repo-harness.git',
    ]);
    expect(() =>
      resolveFreshnessPushUrls(
        [
          'https://github.com/aimpact-inc/repo-harness.git',
          'git@github.com:other/repo-harness.git',
        ],
        null,
      ),
    ).toThrow(/identify one repository/);

    git(workRepo, ['push', '-q', pushBare, 'HEAD:refs/heads/main']);
    const pushBareReal = realpathSync(pushBare);
    git(workRepo, ['remote', 'set-url', '--add', '--push', 'origin', pathToFileURL(pushBareReal).href]);
    expect(evaluateRepositoryFreshnessGate(workRepo, workRepo, freshnessEnv, nowTime)).toEqual({
      wouldFail: false,
      freshness: 'fresh',
      baseSha: freshFetchSha,
    });
    expect(evaluateRepositoryFreshnessGate(workRepo, workRepo, noStateEnv, nowTime)).toEqual({
      wouldFail: false,
      freshness: 'fresh',
      baseSha: freshFetchSha,
    });

    const fallbackRepo = join(freshRoot, 'fallback-push-repo');
    const fallbackState = join(freshRoot, 'fallback-push-state');
    mkdirSync(fallbackState, { recursive: true });
    git(undefined, ['clone', '-q', fetchBare, fallbackRepo]);
    git(fallbackRepo, ['remote', 'set-url', '--push', 'origin', 'ssh://github.example.invalid/aimpact-inc/repo-harness.git']);
    git(fallbackRepo, ['remote', 'set-url', '--add', '--push', 'origin', 'https://github.example.invalid/aimpact-inc/repo-harness.git']);
    const fallbackEnv: NodeJS.ProcessEnv = {
      ...freshnessEnv,
      ARCHCONTEXT_STATE_DIR: fallbackState,
      GIT_ALLOW_PROTOCOL: 'file:https',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${pathToFileURL(pushBareReal).href}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.example.invalid/aimpact-inc/repo-harness.git',
    };
    expect(evaluateRepositoryFreshnessGate(fallbackRepo, fallbackRepo, fallbackEnv, nowTime)).toEqual({
      wouldFail: false,
      freshness: 'fresh',
      baseSha: freshFetchSha,
    });

    git(workRepo, ['remote', 'set-url', '--add', '--push', 'origin', fetchBare]);
    expect(evaluateRepositoryFreshnessGate(workRepo, workRepo, freshnessEnv, nowTime)).toEqual({
      wouldFail: true,
      freshness: 'error',
      reason: 'freshness gate requires all push URLs for origin to identify one repository',
    });
    expect(evaluateRepositoryFreshnessGate(workRepo, workRepo, noStateEnv, nowTime)).toEqual({
      wouldFail: true,
      freshness: 'error',
      reason: 'freshness gate requires all push URLs for origin to identify one repository',
    });

    // 2) P1-writer-https-config-loss: http.* config injects cleanly into GIT_CONFIG_COUNT without touching stateDir.
    const httpsRoot = join(root, 'https-transport-env');
    const httpsGlobalCfg = join(httpsRoot, 'global.gitconfig');
    const httpsRepo = join(httpsRoot, 'repo');
    const httpsState = join(httpsRoot, 'state');
    const caRelPath = 'certs/corp-ca.pem';
    mkdirSync(join(httpsRepo, 'certs'), { recursive: true });
    mkdirSync(httpsState, { recursive: true });
    writeFileSync(join(httpsRepo, caRelPath), '-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----\n');
    writeFileSync(
      httpsGlobalCfg,
      ['[http]', '\tsslVerify = false', '[http "https://other.invalid"]', '\textraHeader = X-Global-Other: drop', ''].join('\n'),
    );
    const httpsEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: httpsRoot,
      GIT_CONFIG_GLOBAL: httpsGlobalCfg,
      GIT_CONFIG_NOSYSTEM: '1',
    };
    git(httpsRepo, ['init', '-q', '-b', 'main'], httpsEnv);
    git(httpsRepo, ['remote', 'add', 'origin', 'https://tls.example.invalid/org/repo.git'], httpsEnv);
    git(httpsRepo, ['config', '--local', 'http.https://tls.example.invalid.sslCAInfo', caRelPath], httpsEnv);
    git(httpsRepo, ['config', '--local', 'http.https://tls.example.invalid.proxy', 'http://proxy.invalid:8080'], httpsEnv);
    git(httpsRepo, ['config', '--local', 'http.https://tls.example.invalid.extraHeader', 'Authorization: Bearer local_secret_tok'], httpsEnv);
    git(httpsRepo, ['config', '--local', 'http.https://.sslVerify', 'true'], httpsEnv);
    git(httpsRepo, ['config', '--local', 'http.https://unrelated.invalid.extraHeader', 'X-Leak: nope'], httpsEnv);

    const writerModuleUrl = new URL('../src/effects/architecture/projection-writer.ts', import.meta.url).href;
    const httpsCheckScript = [
      `import { execFileSync } from 'node:child_process';`,
      `import { ensureIsolatedWriterRepository, buildWriterGitTransportEnv } from ${JSON.stringify(writerModuleUrl)};`,
      `const stateDir = process.argv[1];`,
      `const repoDir = process.argv[2];`,
      `const writerDir = ensureIsolatedWriterRepository(stateDir, repoDir);`,
      `const callerEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://tls.example.invalid.proxy', GIT_CONFIG_VALUE_0: 'http://caller-override:3128' };`,
      `const transportEnv = buildWriterGitTransportEnv(repoDir, writerDir, callerEnv);`,
      `const count = Number(transportEnv.GIT_CONFIG_COUNT ?? '0');`,
      `const pairs = Array.from({ length: count }, (_, i) => [transportEnv['GIT_CONFIG_KEY_' + i], transportEnv['GIT_CONFIG_VALUE_' + i]]);`,
      `const getVal = (key, extraArgs = []) => { try { return execFileSync('git', ['-C', writerDir, ...extraArgs, 'config', '--includes', '--get', key], { encoding: 'utf8', env: transportEnv }).trim(); } catch { return null; } };`,
      `console.log(JSON.stringify({`,
      `  writerDir,`,
      `  pairs,`,
      `  caInfo: getVal('http.https://tls.example.invalid.sslcainfo'),`,
      `  proxyOverridden: getVal('http.https://tls.example.invalid.proxy'),`,
      `  cliFlagOverride: getVal('http.https://.sslverify', ['-c', 'http.https://.sslverify=false']),`,
      `  extraHeader: getVal('http.https://tls.example.invalid.extraheader'),`,
      `  schemeSslVerify: getVal('http.https://.sslverify'),`,
      `  unrelatedHeader: getVal('http.https://unrelated.invalid.extraheader'),`,
      `}));`,
    ].join('\n');
    const httpsRes = spawnSync(process.execPath, ['-e', httpsCheckScript, httpsState, httpsRepo], { encoding: 'utf8', env: httpsEnv });
    expect(httpsRes.status, httpsRes.stderr).toBe(0);
    const httpsOut = JSON.parse(httpsRes.stdout.trim()) as {
      writerDir: string;
      pairs: [string, string][];
      caInfo: string | null;
      proxyOverridden: string | null;
      cliFlagOverride: string | null;
      extraHeader: string | null;
      schemeSslVerify: string | null;
      unrelatedHeader: string | null;
    };
    expect(resolve(httpsOut.caInfo ?? '')).toBe(resolve(realpathSync(join(httpsRepo, caRelPath))));
    expect(httpsOut.proxyOverridden).toBe('http://caller-override:3128');
    expect(httpsOut.cliFlagOverride).toBe('false');
    expect(httpsOut.extraHeader).toBe('Authorization: Bearer local_secret_tok');
    expect(httpsOut.schemeSslVerify).toBe('true');
    expect(httpsOut.unrelatedHeader).toBeNull();
    expect(httpsOut.pairs.some(([k]) => k.includes('unrelated.invalid'))).toBe(false);
    expect(readFileSync(join(httpsOut.writerDir, '.git', 'config'), 'utf8')).not.toContain('local_secret_tok');
    expect(readFileSync(join(httpsOut.writerDir, '.git', 'config'), 'utf8')).not.toContain('extraheader');
    expect(existsSync(join(httpsOut.writerDir, '.git', 'repo-harness-credential.gitconfig'))).toBe(false);

    // 3) P2-release-retry-proof-discarded: recorded publishedCommit allows retry verification and rejects mismatch.
    const verifiedRoot = join(root, 'verified-published-commit');
    const verifiedStateDir = join(verifiedRoot, 'state');
    const verifiedRepo = join(verifiedRoot, 'repo');
    mkdirSync(verifiedRepo, { recursive: true });
    mkdirSync(verifiedStateDir, { recursive: true });
    const baseSha = 'a'.repeat(40);
    const commitA = 'b'.repeat(40);
    const commitB = 'c'.repeat(40);
    const publishedEnvelope = (publishedCommit: string | null) => JSON.stringify({
      schemaVersion: 'archcontext.envelope/v1',
      ok: true,
      requestId: 'projection.publish',
      data: { result: 'published', projectionStatus: null, publishedCommit, error: null, baseSha },
    });
    const fakePubCfg = join(verifiedRoot, 'pub-cfg.json');
    writeFileSync(fakePubCfg, JSON.stringify({
      capabilities: {
        schemaVersion: 'archcontext.capabilities/v1',
        package: { name: 'archctx', version: ARCHCTX_REQUIRED_VERSION },
        protocol: { wire: 'v1' },
        schemas: {},
        renderers: {},
        features: [],
      },
      runs: {},
    }));
    const fakePubNodeSrc = join(verifiedRoot, 'fake-pub-node.ts');
    writeFileSync(
      fakePubNodeSrc,
      [
        'import { readFileSync } from "node:fs";',
        'const args = process.argv.slice(2);',
        'if (args[0] === "--version") { console.log("v24.18.0"); process.exit(0); }',
        'const cmd = args.slice(1);',
        'if (cmd[0] === "capabilities") { console.log(JSON.stringify(JSON.parse(readFileSync(process.env.RH_FAKE_PUB_CFG!, "utf8")).capabilities)); process.exit(0); }',
        'if (cmd[0] === "projection" && cmd[1] === "publish-status") { process.exit(1); }',
        'if (cmd[0] === "projection" && cmd[1] === "publish") { console.log(process.env.RH_FAKE_PUB_OUT!); process.exit(0); }',
        'process.exit(2);',
      ].join('\n'),
    );
    const fakePubBin = compileNativeTestExecutable(verifiedRoot, 'fake-pub-node', fakePubNodeSrc);
    const pubEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ARCHCONTEXT_STATE_DIR: verifiedStateDir,
      REPO_HARNESS_NODE_BIN: fakePubBin,
      RH_FAKE_PUB_CFG: fakePubCfg,
      RH_FAKE_PUB_OUT: publishedEnvelope(commitA),
    };
    const onceExit = await runArchitectureWriter(verifiedRepo, 'once', pubEnv, {
      baseSha,
      revalidateCoverage: async (target) => target.baseSha === baseSha && target.publishedCommit === commitA,
    });
    expect(onceExit).toBe(0);
    expect(readProjectionVerifiedPublishState(projectionVerifiedPublishStatePath(verifiedStateDir, verifiedRepo))).toMatchObject({
      verified_base_sha: baseSha,
      verified_result: 'published',
      verified_published_commit: commitA,
    });

    const matchInspect = await inspectReleaseProjectionPublish({
      exitCode: 0,
      stdout: publishedEnvelope(commitA),
      stderr: '',
      expectedBaseSha: baseSha,
      preStatusExitCode: 1,
      preStatusStdout: '',
      stateDir: verifiedStateDir,
      cliRoot: verifiedRepo,
      repoRoot: verifiedRepo,
    });
    expect(matchInspect).toMatchObject({ complete: true, result: 'published', baseSha });

    const mismatchInspect = await inspectReleaseProjectionPublish({
      exitCode: 0,
      stdout: publishedEnvelope(commitB),
      stderr: '',
      expectedBaseSha: baseSha,
      preStatusExitCode: 1,
      preStatusStdout: '',
      stateDir: verifiedStateDir,
      cliRoot: verifiedRepo,
      repoRoot: verifiedRepo,
    });
    expect(mismatchInspect.complete).toBe(false);

    expect(() => decodeProjectionVerifiedPublishState({
      protocol: 1,
      verified_base_sha: baseSha,
      verified_result: 'published',
      verified_published_commit: 'not-a-sha',
      updated_at: '2026-12-03T10:30:00.000Z',
    })).toThrow(/verified_published_commit/);

    // 4) P1-verified-state-upgrade-rejected: 4-field protocol-1 state upgrades cleanly with verified_published_commit: null.
    const legacyStateRecord = {
      protocol: 1,
      verified_base_sha: baseSha,
      verified_result: 'published',
      updated_at: '2026-12-03T10:30:00.000Z',
    } as const;
    expect(decodeProjectionVerifiedPublishState(legacyStateRecord)).toEqual({
      protocol: 1,
      verified_base_sha: baseSha,
      verified_result: 'published',
      verified_published_commit: null,
      updated_at: '2026-12-03T10:30:00.000Z',
    });
    const legacyStateFile = join(verifiedRoot, 'legacy-verified-state.json');
    writeFileSync(legacyStateFile, `${JSON.stringify(legacyStateRecord)}\n`);
    expect(readProjectionVerifiedPublishState(legacyStateFile)).toEqual({
      protocol: 1,
      verified_base_sha: baseSha,
      verified_result: 'published',
      verified_published_commit: null,
      updated_at: '2026-12-03T10:30:00.000Z',
    });
    expect(() => decodeProjectionVerifiedPublishState({
      ...legacyStateRecord,
      extra_field: 'unexpected',
    })).toThrow(/expected/);
    expect(() => decodeProjectionVerifiedPublishState({
      ...legacyStateRecord,
      verified_published_commit: undefined,
    })).toThrow(/verified_published_commit/);
  });
});
