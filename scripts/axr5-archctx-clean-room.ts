#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { PROJECTION_REQUEST_SCHEMA_VERSION, type ProjectionRequestV1 } from 'archctx-contracts';
import { cleanRoomEnvironment, finishCleanRoom, readSingletonHost, singletonHostShutDownCleanly, singletonHostStateScoped, stopSingletonHost } from './lib/axr5-clean-room-runtime';
import { ARCHCTX_REQUIRED_VERSION, summarizeArchitectureRender } from '../src/core/architecture/projection';
import { archctxCapabilities, architectureProjectionRequest, readArchitectureProjectionSnapshot, resolveCompatibleNodeRuntime, runArchctxIndexSeed, runArchitectureProjection } from '../src/effects/architecture/archctx-provider';
import { applyArchitectureProjection } from '../src/effects/architecture/projection-apply';

const VERSION = ARCHCTX_REQUIRED_VERSION;
const repoRoot = resolve(import.meta.dir, '..');
const archContextRoot = resolve(flag('--arch-context-root') ?? join(repoRoot, '..', 'arch-context'));
const requestedRevision = flag('--revision');
const outputPath = resolve(repoRoot, flag('--out') ?? 'docs/verification/axr5-archctx-clean-room-readback.json');
const stagedOutputPath = `${outputPath}.tmp-${process.pid}`;
const keep = process.argv.includes('--keep-temp');
mkdirSync(dirname(outputPath), { recursive: true });
const workspace = mkdtempSync(join(tmpdir(), 'repo-harness-axr5-clean-room-'));
const offlineEnv = cleanRoomEnvironment(workspace, process.env);
let failure: { error: unknown } | undefined;
let readbackBody: string | undefined;

try {
  const revision = git(archContextRoot, ['rev-parse', '--verify', `${requestedRevision ?? 'HEAD'}^{commit}`]);
  const checkout = join(workspace, 'arch-context');
  const artifacts = join(workspace, 'artifacts');
  const consumer = join(workspace, 'consumer');
  const fixtureRepo = join(workspace, 'fixture-repo');
  mkdirSync(checkout, { recursive: true });
  mkdirSync(artifacts, { recursive: true });
  extractRevision(checkout, revision);
  prepareReleaseVersion(checkout);
  linkBuildDependencies(checkout);
  const contracts = packContracts(checkout, artifacts);
  const archctxEvidencePath = join(checkout, 'axr5-archctx-pack.json');
  const release = JSON.parse(run('bun', [
    'scripts/fg6-npm-release-dry-run.ts', 'run',
    '--artifact-dir', artifacts,
    '--out', archctxEvidencePath,
    '--json',
  ], checkout).stdout) as Record<string, any>;
  if (release.ok !== true || release.package?.version !== VERSION) throw new Error(`archctx pack failed: ${JSON.stringify(release.failures ?? release)}`);
  const archctxTarball = join(artifacts, String(release.artifact.tarball));
  const jiebaPlatform = installedPlatformPackage('@node-rs', 'jieba');
  const koffiPlatform = installedPlatformPackage('@koromix', 'koffi');

  mkdirSync(consumer, { recursive: true });
  writeFileSync(join(consumer, 'package.json'), `${JSON.stringify({
    private: true,
    dependencies: {
      archctx: `file:${archctxTarball}`,
      'archctx-contracts': `file:${contracts.tarball}`,
      '@sinclair/typebox': `file:${installedPackagePath('@sinclair', 'typebox')}`,
      '@vscode/tree-sitter-wasm': `file:${installedPackagePath('@vscode', 'tree-sitter-wasm')}`,
      '@node-rs/jieba': `file:${installedPackagePath('@node-rs', 'jieba')}`,
      [jiebaPlatform.name]: `file:${jiebaPlatform.path}`,
      koffi: `file:${realpathSync(join(repoRoot, 'node_modules', 'koffi'))}`,
      [koffiPlatform.name]: `file:${koffiPlatform.path}`,
    },
  }, null, 2)}\n`);
  const hostHome = offlineEnv.HOME!;
  mkdirSync(join(hostHome, '.repo-harness'), { recursive: true });
  writeFileSync(join(hostHome, '.repo-harness/config.json'), JSON.stringify({ architecture: { projection_provider: 'archctx', projection_apply: 'manual' } }));
  run('npm', ['install', '--offline', '--ignore-scripts', '--omit=dev', '--omit=optional'], consumer, offlineEnv);
  const installedNodeSchemaPath = join(consumer, 'node_modules', 'archctx-contracts', 'schemas', 'repo', 'architecture-node.schema.json');
  const installedNodeSchemaBody = readFileSync(installedNodeSchemaPath);
  const installedNodeSchema = JSON.parse(installedNodeSchemaBody.toString('utf8')) as any;
  if (installedNodeSchema.properties?.schemaVersion?.const !== 'archcontext.node/v2') throw new Error('packed archctx-contracts does not expose authoritative node/v2 schema');

  mkdirSync(join(fixtureRepo, '.ai', 'harness'), { recursive: true });
  mkdirSync(join(fixtureRepo, '.archcontext', 'model', 'nodes'), { recursive: true });
  mkdirSync(join(fixtureRepo, '.archcontext', 'model', 'relations'), { recursive: true });
  mkdirSync(join(fixtureRepo, '.archcontext', 'model', 'flows'), { recursive: true });
  run('git', ['init'], fixtureRepo);
  writeFileSync(join(fixtureRepo, '.ai', 'harness', 'policy.json'), `${JSON.stringify({
    context: { capability_source: 'archcontext' },
  }, null, 2)}\n`);
  mkdirSync(join(fixtureRepo, 'src', 'projection-fixture'), { recursive: true });
  // An import of a workspace package with condition-object `exports` crashed the debt read of an
  // indexed projection before archctx 0.11.1 (Ancienttwo/arch-context#445).
  writeFileSync(join(fixtureRepo, 'src', 'projection-fixture', 'index.ts'), "import { conditionExports } from '@fixture/condition-exports';\nimport { projectFixture } from './core';\nexport function runProjectionFixture() { return conditionExports && projectFixture(); }\n");
  writeFileSync(join(fixtureRepo, 'src', 'projection-fixture', 'core.ts'), 'export function projectFixture() { return true; }\n');
  mkdirSync(join(fixtureRepo, 'packages', 'condition-exports', 'src'), { recursive: true });
  writeFileSync(join(fixtureRepo, 'package.json'), `${JSON.stringify({ private: true, workspaces: ['packages/*'] }, null, 2)}\n`);
  writeFileSync(join(fixtureRepo, 'packages', 'condition-exports', 'package.json'), `${JSON.stringify({
    name: '@fixture/condition-exports',
    exports: { '.': { types: './src/index.ts', default: './src/index.ts' } },
  }, null, 2)}\n`);
  writeFileSync(join(fixtureRepo, 'packages', 'condition-exports', 'src', 'index.ts'), 'export const conditionExports = true;\n');
  const yaml = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(join(fixtureRepo, '.archcontext', 'manifest.yaml'), yaml({
    schemaVersion: 'archcontext.manifest/v1',
    model: { layout: 'split', root: '.archcontext/model' },
    runtime: { contextBudgetBytes: 12288 },
  }));
  writeFileSync(join(fixtureRepo, '.archcontext', 'product.yaml'), yaml({
    schemaVersion: 'archcontext.product/v1',
    id: 'product.fixture',
    name: 'Projection Fixture',
    purpose: 'Prove the packed archctx clean-room projection contract.',
    capabilities: ['capability.fixture.projection'],
    users: [{ id: 'developer', description: 'Maintainer verifying clean-room projection.' }],
    successCriteria: ['Clean-room apply reaches a fixed point with zero drift.'],
    nonGoals: [],
    riskDomains: [],
  }));
  writeFileSync(join(fixtureRepo, '.archcontext', 'model', 'nodes', 'capability.fixture.projection.yaml'), yaml({
    schemaVersion: 'archcontext.node/v2',
    id: 'capability.fixture.projection',
    kind: 'capability',
    name: 'Projection Fixture',
    status: 'active',
    summary: 'Proves the packed provider projection contract.',
    responsibilities: ['Provide one deterministic clean-room projection scope.'],
    source: {
      include: ['src/projection-fixture/**'],
      entrypoints: [{
        id: 'entrypoint.fixture.run',
        path: 'src/projection-fixture/index.ts',
        symbols: [{
          name: 'runProjectionFixture',
          sinks: [{ id: 'sink.fixture.core', path: 'src/projection-fixture/core.ts', symbol: 'projectFixture' }],
        }],
      }],
    },
    extensions: {
      contractFiles: { agents: 'AGENTS.md', claude: 'CLAUDE.md' },
      lspProfile: 'typescript-lsp',
      verification: [],
    },
  }));
  writeFileSync(join(fixtureRepo, '.archcontext', 'model', 'nodes', 'component.fixture.core.yaml'), yaml({
    schemaVersion: 'archcontext.node/v2',
    id: 'component.fixture.core',
    kind: 'component',
    name: 'Fixture Core',
    status: 'active',
    summary: 'Executes the fixture projection sink.',
    parent: 'capability.fixture.projection',
  }));
  writeFileSync(join(fixtureRepo, '.archcontext', 'model', 'relations', 'relation.fixture.core.yaml'), yaml({
    schemaVersion: 'archcontext.relation/v1',
    id: 'relation.fixture.core',
    kind: 'calls',
    source: 'capability.fixture.projection',
    target: 'component.fixture.core',
    intent: 'Run the fixture sink.',
  }));
  const flowStep = {
    id: 'run',
    from: 'fixture',
    to: 'core',
    label: 'Run projection fixture',
    evidence: { entrypointId: 'entrypoint.fixture.run', sourceSymbol: 'runProjectionFixture', sinkId: 'sink.fixture.core' },
  };
  writeFileSync(join(fixtureRepo, '.archcontext', 'model', 'flows', 'flow.fixture.primary.yaml'), yaml({
    schemaVersion: 'archcontext.flow/v1',
    id: 'flow.fixture.primary',
    capabilityId: 'capability.fixture.projection',
    name: 'Run fixture projection',
    applicability: 'required',
    participants: [
      { id: 'fixture', nodeId: 'capability.fixture.projection' },
      { id: 'core', nodeId: 'component.fixture.core' },
    ],
    steps: [flowStep],
    outcomes: (['success', 'error'] as const).map((kind) => ({
      id: kind,
      kind,
      label: kind,
      steps: [flowStep],
      terminal: { participant: 'fixture', label: kind },
    })),
  }));
  run('git', ['config', 'user.email', 'axr5@example.invalid'], fixtureRepo);
  run('git', ['config', 'user.name', 'AXR5 Clean Room'], fixtureRepo);
  run('git', ['add', '.'], fixtureRepo);
  run('git', ['commit', '-m', 'clean-room fixture'], fixtureRepo);
  const conflictDir = join(workspace, 'conflicting-path');
  mkdirSync(conflictDir, { recursive: true });
  const conflictBin = join(conflictDir, 'archctx');
  writeFileSync(conflictBin, '#!/bin/sh\nprintf \'{"package":{"version":"999.0.0"}}\\n\'\n');
  Bun.spawnSync(['chmod', '+x', conflictBin]);
  const handshake = archctxCapabilities(fixtureRepo, {
    consumerRoot: consumer,
    env: { ...offlineEnv, PATH: `${conflictDir}:${process.env.PATH ?? ''}` },
  });
  const installedBinary = handshake.resolved.binaryPath;
  if (handshake.capabilities.package.version !== VERSION) throw new Error('package-local feature handshake version mismatch');
  const packageLocalBinary = handshake.resolved.binaryPath === realpathSync(join(consumer, 'node_modules', 'archctx', 'bin', 'archctx.mjs'));
  const conflictingPathIgnored = packageLocalBinary && handshake.capabilities.package.version === VERSION && !realpathSync(handshake.resolved.binaryPath).startsWith(`${conflictDir}/`);
  if (!packageLocalBinary || !conflictingPathIgnored) throw new Error('package-local provider authority was not proven');
  const runtimeEnv = { ...offlineEnv, PATH: `${conflictDir}:${process.env.PATH ?? ''}` };
  const nodeBin = resolveCompatibleNodeRuntime(runtimeEnv);
  const helpProbe = JSON.parse(run(nodeBin, [installedBinary, 'help', '--json'], fixtureRepo, runtimeEnv).stdout) as { requestId?: unknown; data?: { commands?: unknown } };
  const daemonCommandAbsent = helpProbe.requestId === 'help'
    && Array.isArray(helpProbe.data?.commands)
    && !helpProbe.data.commands.includes('daemon');
  if (!daemonCommandAbsent) throw new Error('clean-room archctx still advertises retired daemon command');

  runArchctxIndexSeed(fixtureRepo, { consumerRoot: consumer, env: runtimeEnv });
  const validateProbe = JSON.parse(run(nodeBin, [installedBinary, 'validate', '--json'], fixtureRepo, runtimeEnv).stdout) as { ok?: boolean; data?: { valid?: boolean; diagnostics?: unknown[] } };
  if (validateProbe.ok !== true || validateProbe.data?.valid !== true) {
    throw new Error(`clean-room fixture model invalid: ${JSON.stringify(validateProbe.data?.diagnostics ?? validateProbe)}`);
  }
  const providerOpts = { consumerRoot: consumer, env: runtimeEnv };
  const expected = readArchitectureProjectionSnapshot(fixtureRepo, providerOpts);
  const request: ProjectionRequestV1 = {
    schemaVersion: PROJECTION_REQUEST_SCHEMA_VERSION,
    requestId: 'repo-harness.axr5-clean-room',
    profile: 'repo-harness/v1',
    mode: 'plan',
    targets: ['architecture-docs'],
    changedPaths: ['src/projection-fixture/index.ts'],
    expected,
  };
  const projection = runArchitectureProjection(request, fixtureRepo, providerOpts);
  // Without a ready index archctx reads no import edge, and the condition-object exports case does not run.
  if (projection.outputSnapshot.generatedFrom.codeFactsStatus !== 'ready') throw new Error('clean-room projection did not read a ready code-facts index');

  const firstApply = applyArchitectureProjection(fixtureRepo, { ...providerOpts, changedPaths: ['src/projection-fixture/index.ts'] });
  if (firstApply.status !== 'applied') throw new Error(`clean-room projection apply returned unexpected status: ${firstApply.status} (${JSON.stringify(firstApply.humanActions)})`);
  const checkAfterApply = runArchitectureProjection(architectureProjectionRequest('check', fixtureRepo, providerOpts), fixtureRepo, providerOpts);
  const checkRender = summarizeArchitectureRender(checkAfterApply);
  if (checkAfterApply.status !== 'noop' || checkRender.renderEquivalent !== true) {
    throw new Error(`clean-room projection check after apply did not prove fixed point: status=${checkAfterApply.status}, renderEquivalent=${String(checkRender.renderEquivalent)}`);
  }
  const secondApply = applyArchitectureProjection(fixtureRepo, providerOpts);
  if (secondApply.status !== 'noop' || secondApply.files.length !== 0) {
    throw new Error(`clean-room second projection apply was not a noop: status=${secondApply.status}, files=${secondApply.files.length}`);
  }
  // archctx 0.21.0 serves each CLI call through one singleton archctxd per state directory.
  const stateDir = runtimeEnv.ARCHCONTEXT_STATE_DIR;
  run(nodeBin, [installedBinary, 'prepare', '--task', 'axr5-clean-room-reuse-1', '--json'], fixtureRepo, runtimeEnv);
  const firstHost = readSingletonHost(stateDir);
  run(nodeBin, [installedBinary, 'prepare', '--task', 'axr5-clean-room-reuse-2', '--json'], fixtureRepo, runtimeEnv);
  const secondHost = readSingletonHost(stateDir);
  if (firstHost === null || secondHost === null) throw new Error('clean-room archctx published no singleton host');
  const singletonHost = {
    capabilityAdvertised: handshake.capabilities.features.includes('singleton-host-v1'),
    daemonCommandAbsent,
    stateScoped: singletonHostStateScoped(stateDir, firstHost, [runtimeEnv.HOME, fixtureRepo]),
    singleDaemonReused: firstHost.pid === secondHost.pid && firstHost.startIdentity === secondHost.startIdentity,
    cleanShutdown: false,
  };
  stopSingletonHost(stateDir);
  singletonHost.cleanShutdown = singletonHostShutDownCleanly(stateDir, firstHost);
  if (!Object.values(singletonHost).every(Boolean)) throw new Error(`clean-room singleton host proof failed: ${JSON.stringify(singletonHost)}`);

  const readback = {
    schemaVersion: 'repo-harness.axr5-clean-room/v1',
    status: 'verified',
    source: { repository: 'Ancienttwo/arch-context', revision, archiveMode: 'git-archive', dirtySourceUsed: false },
    packages: {
      contracts: { name: 'archctx-contracts', version: VERSION, file: basename(contracts.tarball) },
      archctx: { name: 'archctx', version: VERSION, file: basename(archctxTarball) },
    },
    consumer: {
      registry: 'disabled-loopback',
      installMode: 'temporary-file-tarballs',
      committedFileDependency: false,
      packageLocalBinary,
      conflictingPathIgnored,
      singletonHost,
      authoritativeNodeSchema: installedNodeSchema.properties.schemaVersion.const,
      authoritativeNodeSchemaDigest: `sha256:${createHash('sha256').update(installedNodeSchemaBody).digest('hex')}`,
      capabilities: handshake.capabilities,
      projection: {
        requestId: projection.requestId,
        status: projection.status,
        worktreeDigestMatched: projection.inputSnapshot.worktreeDigest === expected.worktreeDigest,
        rendererVersion: projection.outputSnapshot.rendererVersion,
        layoutVersion: projection.outputSnapshot.layoutVersion,
        codeFacts: projection.outputSnapshot.generatedFrom,
      },
      fixedPoint: {
        applyStatus: firstApply.status,
        applyFiles: firstApply.files.length,
        checkStatus: checkAfterApply.status,
        checkRenderEquivalent: checkRender.renderEquivalent,
        secondApplyStatus: secondApply.status,
        secondApplyFiles: secondApply.files.length,
      },
    },
  };
  readbackBody = `${JSON.stringify(readback, null, 2)}\n`;
} catch (error) {
  failure = { error };
  throw error;
} finally {
  finishCleanRoom({ failure, cleanup: () => {
    stopSingletonHost(offlineEnv.ARCHCONTEXT_STATE_DIR);
    rmSync(stagedOutputPath, { force: true });
    if (!keep) rmSync(workspace, { recursive: true, force: true });
  } });
}
if (readbackBody !== undefined) {
  writeFileSync(stagedOutputPath, readbackBody);
  renameSync(stagedOutputPath, outputPath);
  process.stdout.write(readbackBody);
}

function extractRevision(target: string, revision: string): void {
  const archive = spawnSync('git', ['archive', '--format=tar', revision], { cwd: archContextRoot, encoding: null, maxBuffer: 100 * 1024 * 1024 });
  if (archive.status !== 0 || !archive.stdout) throw new Error(`git archive failed: ${String(archive.stderr)}`);
  const extract = spawnSync('tar', ['-xf', '-', '-C', target], { input: archive.stdout, encoding: null, maxBuffer: 100 * 1024 * 1024 });
  if (extract.status !== 0) throw new Error(`tar extract failed: ${String(extract.stderr)}`);
}

function linkBuildDependencies(checkout: string): void {
  const sourceModules = join(archContextRoot, 'node_modules');
  const targetModules = join(checkout, 'node_modules');
  mkdirSync(targetModules, { recursive: true });
  for (const name of readdirSync(sourceModules)) {
    if (name === '@archcontext') continue;
    symlinkSync(join(sourceModules, name), join(targetModules, name), 'dir');
  }
  // 0.5.2 added koffi to the published runtime manifest. The source checkout used as the
  // archive authority may not have refreshed its untracked node_modules after that release;
  // bind the exact dependency installed by this consumer instead of letting the build borrow
  // an undeclared global package.
  const koffiTarget = join(targetModules, 'koffi');
  if (!existsSync(koffiTarget)) symlinkSync(join(repoRoot, 'node_modules', 'koffi'), koffiTarget, 'dir');
  const yamlTarget = join(targetModules, 'yaml');
  if (!existsSync(yamlTarget)) symlinkSync(realpathSync(join(archContextRoot, 'packages', 'core', 'node_modules', 'yaml')), yamlTarget, 'dir');
  const sinclairScope = join(targetModules, '@sinclair');
  if (!existsSync(join(sinclairScope, 'typebox'))) {
    mkdirSync(sinclairScope, { recursive: true });
    symlinkSync(installedPackagePath('@sinclair', 'typebox'), join(sinclairScope, 'typebox'), 'dir');
  }
  const targetScope = join(targetModules, '@archcontext');
  mkdirSync(targetScope, { recursive: true });
  const workspaces = (JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')) as { workspaces?: unknown }).workspaces;
  if (!Array.isArray(workspaces) || workspaces.length === 0) throw new Error('checkout package.json declares no workspaces');
  const checkoutRealPath = realpathSync(checkout);
  for (const workspaceDir of workspaces) {
    if (typeof workspaceDir !== 'string') throw new Error(`workspace entry is not a string: ${String(workspaceDir)}`);
    const packageDir = realpathSync(join(checkout, workspaceDir));
    if (!packageDir.startsWith(`${checkoutRealPath}/`)) throw new Error(`workspace package escapes checkout: ${workspaceDir}`);
    const packageName = (JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { name?: unknown }).name;
    if (typeof packageName !== 'string' || !packageName.startsWith('@archcontext/')) throw new Error(`unexpected workspace package name: ${String(packageName)}`);
    symlinkSync(packageDir, join(targetScope, packageName.slice('@archcontext/'.length)), 'dir');
  }
}

function packContracts(checkout: string, artifacts: string): { tarball: string; integrity: string } {
  const stage = join(workspace, 'contracts-stage');
  mkdirSync(stage, { recursive: true });
  cpSync(join(checkout, 'packages', 'contracts', 'src'), join(stage, 'src'), { recursive: true });
  cpSync(join(checkout, 'packages', 'contracts', 'fixtures'), join(stage, 'fixtures'), { recursive: true });
  cpSync(join(checkout, 'schemas'), join(stage, 'schemas'), { recursive: true });
  const sourceManifest = JSON.parse(readFileSync(join(checkout, 'packages', 'contracts', 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
  writeFileSync(join(stage, 'package.json'), `${JSON.stringify({
    name: 'archctx-contracts', version: VERSION, private: false, type: 'module', license: 'Apache-2.0',
    files: ['src', 'fixtures', 'schemas'],
    exports: { '.': './src/index.ts', './schemas/*': './schemas/*' },
    ...(sourceManifest.dependencies ? { dependencies: sourceManifest.dependencies } : {}),
  }, null, 2)}\n`);
  const packed = npmPackEntry(JSON.parse(run('npm', ['pack', '--json', '--pack-destination', artifacts], stage).stdout), 'archctx-contracts');
  return { tarball: join(artifacts, packed.filename), integrity: packed.integrity };
}

/** `npm pack --json` prints an array up to npm 11 and an object keyed by package name from npm 12. */
function npmPackEntry(output: unknown, name: string): { filename: string; integrity: string } {
  const entries = Array.isArray(output) ? output
    : output !== null && typeof output === 'object' && Object.keys(output).length === 1 && name in output ? [(output as Record<string, unknown>)[name]]
    : [];
  const entry = entries.length === 1 ? entries[0] as { filename?: unknown; integrity?: unknown } | null : null;
  if (typeof entry?.filename !== 'string' || typeof entry.integrity !== 'string' || entry.filename === '' || entry.integrity === '') {
    throw new Error(`npm pack --json for ${name} did not return one entry with filename and integrity`);
  }
  return { filename: entry.filename, integrity: entry.integrity };
}

function setPackageVersion(path: string, version: string): void {
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  writeFileSync(path, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
}

function prepareReleaseVersion(checkout: string): void {
  setPackageVersion(join(checkout, 'package.json'), VERSION);
  for (const packageName of readdirSync(join(checkout, 'packages'))) {
    const manifestPath = join(checkout, 'packages', packageName, 'package.json');
    if (existsSync(manifestPath)) setPackageVersion(manifestPath, VERSION);
  }
  const productVersionPath = join(checkout, 'packages', 'contracts', 'src', 'product-version.ts');
  const source = readFileSync(productVersionPath, 'utf8');
  const pattern = /(export const ARCHCONTEXT_PRODUCT_VERSION = )"[^"]+"( as const)?;/;
  if (!pattern.test(source)) {
    throw new Error('product version declaration is missing');
  }
  const updated = source.replace(pattern, (_match, prefix: string, suffix?: string) => `${prefix}"${VERSION}"${suffix ?? ''};`);
  writeFileSync(productVersionPath, updated);
}

function installedPackagePath(scope: string, name: string): string {
  const roots = [
    join(archContextRoot, 'node_modules', scope),
    join(archContextRoot, 'node_modules', '.bun', 'node_modules', scope),
    join(repoRoot, 'node_modules', scope),
    join(repoRoot, 'node_modules', '.bun', 'node_modules', scope),
  ];
  for (const root of roots) {
    const candidate = join(root, name);
    if (existsSync(candidate)) return realpathSync(candidate);
  }
  throw new Error(`installed package is missing: ${scope}/${name}`);
}

/** On Linux a scope can install both `-gnu` and `-musl` builds; npm refuses the one that does not match the host libc. */
function foreignLibcSuffix(): string {
  if (process.platform !== 'linux') return '\0';
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
  return header?.glibcVersionRuntime ? '-musl' : '-gnu';
}

function installedPlatformPackage(scope: string, baseName: string): { name: string; path: string } {
  const expectedPrefix = `${baseName}-${process.platform}-${process.arch}`;
  const roots = [
    join(archContextRoot, 'node_modules', scope),
    join(archContextRoot, 'node_modules', '.bun', 'node_modules', scope),
    join(repoRoot, 'node_modules', scope),
    join(repoRoot, 'node_modules', '.bun', 'node_modules', scope),
  ];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const name = readdirSync(root).find((entry) => (entry === expectedPrefix || entry.startsWith(`${expectedPrefix}-`)) && !entry.endsWith(foreignLibcSuffix()));
    if (name) return { name: `${scope}/${name}`, path: realpathSync(join(root, name)) };
  }
  throw new Error(`installed platform package is missing: ${scope}/${expectedPrefix}*`);
}

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = offlineEnv): { stdout: string; stderr: string } {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 100 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim().slice(0, 2000)}`);
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}
function git(cwd: string, args: string[]): string { return run('git', args, cwd).stdout.trim(); }
function flag(name: string): string | undefined { const index = process.argv.indexOf(name); return index >= 0 ? process.argv[index + 1] : undefined; }
