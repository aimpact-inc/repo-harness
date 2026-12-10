// The typed architecture reads for consumers outside ArchContext Closure. Each
// read runs the package-local archctx through the closure client; no write
// command passes through this module.

import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { REF_IMPACT_BATCH_REQUEST_SCHEMA_VERSION, NATIVE_CONTEXT_PROFILE, type RefImpactBatchRequestV1, type RuntimeVerifyV1, architectureDocsProjectionManifestIssues, decodeArchitectureHistory, type ArchContextError, type ArchitectureDocsProjectionManifestV5, type ArchitectureHistory, type NativeContextExportV1 } from 'archctx-contracts';
import { isRecord } from '../../core/evidence/is-record';
import { capabilityRegistryFromNativeContext, type ArchcontextPathOwner } from '../../core/capabilities/registry';
import { ARCHCTX_REQUIRED_VERSION, ARCHCONTEXT_MANIFEST, ArchctxClientError, decodeArchitectureHandEdits, decodeNativeContextExport, decodeRefImpactBatch, decodeRuntimeVerify, firstRenderChangeCommit, type DifferingRenderTarget, type NativeContextSource } from '../../core/architecture/projection';
import type { ArchctxProviderOptions } from '../../core/architecture/contracts';
import { ARCH_VERIFY_CONTRACT_CODE, type ArchVerifyCheckErrorV1 } from '../../core/architecture/arch-verify';
import {
  HARNESS_CONTRACTS,
  HARNESS_TIERS,
  stateBoundaryViolation,
  type NodeTier,
  type StateBoundaryViolation,
  type TierCheckAuthority,
  type TierOwner,
} from '../../core/ci/state-boundaries';
import { gitExecFileSync } from '../git/runner';
import { ArchctxClient, resolveCompatibleNodeRuntime, resolvePackageLocalArchctx } from './archctx-provider';
import { loadArchitectureProjectionPolicy } from './projection-config';

/** A cold `archctx history` derives every model revision (10.9 s for 50 milestones), so it has its own limit. */
export const ARCHITECTURE_HISTORY_TIMEOUT_MS = 120_000;

/** The limit of one operator view read and of one resolve batch of the architecture map. */
export const ARCHITECTURE_VIEW_TIMEOUT_MS = 60_000;

const nativeContextRefs = new Map<string, NativeContextExportV1>();
const NATIVE_CONTEXT_REF_LIMIT = 4;

function freezeNativeContext(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const child of Object.values(value)) freezeNativeContext(child);
  Object.freeze(value);
}

/** Worktree reads stay fresh. Immutable commit reads share a four-entry LRU. */
export function readArchitectureNativeContext(
  repoRoot: string,
  source: NativeContextSource,
  options: ArchctxProviderOptions = {},
): NativeContextExportV1 {
  if (source.kind === 'ref' && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(source.commit)) {
    throw new ArchctxClientError({ code: 'RH_ARCHCTX_NATIVE_CONTEXT_INVALID', action: 'update-repo-harness', message: 'native context ref must be a full commit SHA' });
  }
  const key = source.kind === 'ref' ? `${realpathSync(repoRoot)}\0${source.commit}` : null;
  if (key !== null) {
    const cached = nativeContextRefs.get(key);
    if (cached) {
      nativeContextRefs.delete(key);
      nativeContextRefs.set(key, cached);
      return cached;
    }
  }
  const args = ['export', 'native', ...(source.kind === 'worktree' ? ['--worktree'] : ['--ref', source.commit]), '--profile', NATIVE_CONTEXT_PROFILE, '--json'];
  const context = decodeNativeContextExport(new ArchctxClient(repoRoot, ARCHCTX_REQUIRED_VERSION, options).data(args, 30_000), source);
  if (key !== null) {
    freezeNativeContext(context);
    nativeContextRefs.set(key, context);
    if (nativeContextRefs.size > NATIVE_CONTEXT_REF_LIMIT) nativeContextRefs.delete(nativeContextRefs.keys().next().value!);
  }
  return context;
}

// Only these export failures say the model itself is absent or invalid.
const MODEL_NOT_READY_CODES: ReadonlySet<string> = new Set(['AC_MODEL_ADOPTION_REQUIRED', 'AC_SCHEMA_INVALID']);

/**
 * A complete native model with an active capability is ready for projection.
 * Any other export failure (timeout, package, contract drift) is not a model
 * fault, so it reaches the readiness error state with its own reason.
 */
export function architectureModelReady(repoRoot: string, options: ArchctxProviderOptions): boolean {
  if (!existsSync(join(repoRoot, ARCHCONTEXT_MANIFEST)) || !existsSync(join(repoRoot, '.archcontext', 'product.yaml'))) return false;
  try {
    const context = readArchitectureNativeContext(repoRoot, { kind: 'worktree' }, options);
    const authority = capabilityRegistryFromNativeContext(context, { repoRoot });
    return authority.status === 'valid' && authority.registry.capabilities.length > 0;
  } catch (error) {
    if (error instanceof ArchctxClientError && MODEL_NOT_READY_CODES.has(error.code)) return false;
    throw error;
  }
}

export function readArchitectureHandEdits(repoRoot: string, options: ArchctxProviderOptions = {}) {
  const policy = options.policy ?? loadArchitectureProjectionPolicy(options.env);
  if (policy.provider === 'disabled') throw new Error('architecture projection provider is disabled');
  const client = new ArchctxClient(repoRoot, policy.requiredVersion, options);
  return decodeArchitectureHandEdits(client.data(['docs', 'drift', '--profile', 'repo-harness/v1', '--json'], policy.timeoutMs));
}

export interface ArchitectureHistoryPage { readonly offset: number; readonly limit: number; readonly ref: string | null }

/** archctx owns the milestone and delta rules; this checks only that the page answers the request. */
export function decodeArchitectureHistoryPage(value: unknown, page: ArchitectureHistoryPage): ArchitectureHistory {
  const history = decodeArchitectureHistory(value);
  if (history === undefined || history.offset !== page.offset || history.limit !== page.limit
    || (page.ref !== null && history.head !== page.ref)) throw new Error('architecture_history_invalid');
  return history;
}

/**
 * Runs the read-only `archctx history` for one page. Like the map collector, it does not
 * read the projection policy: that policy controls projection writes, not reads.
 */
export function readArchitectureHistory(repoRoot: string, page: ArchitectureHistoryPage, options: ArchctxProviderOptions = {}): ArchitectureHistory {
  const client = new ArchctxClient(repoRoot, ARCHCTX_REQUIRED_VERSION, options);
  const args = ['history', ...(page.ref === null ? [] : ['--ref', page.ref]), '--offset', String(page.offset), '--limit', String(page.limit), '--json'];
  return decodeArchitectureHistoryPage(client.data(args, ARCHITECTURE_HISTORY_TIMEOUT_MS), page);
}

/** The result of one path in `archctx resolve`; `stableId` is the deepest owning node of an unambiguous match. */
export type ArchitecturePathOwner = Omit<ArchcontextPathOwner, 'path'> & { readonly stableId: string | null };

function decodeArchitecturePathOwners(value: unknown, queries: readonly string[]): ArchitecturePathOwner[] {
  if (!isRecord(value) || value.schemaVersion !== 'archcontext.envelope/v1' || value.ok !== true) throw new Error('archctx resolve returned an invalid envelope');
  const results = isRecord(value.data) ? value.data.results : undefined;
  if (!Array.isArray(results) || results.length !== queries.length) throw new Error('archctx resolve returned a result count that does not match the request');
  return results.map((result, index) => {
    if (!isRecord(result) || result.path !== queries[index] || typeof result.matched !== 'boolean' || typeof result.ambiguous !== 'boolean'
      || (result.owningCapabilityId !== null && typeof result.owningCapabilityId !== 'string')
      || (result.candidates !== undefined && (!Array.isArray(result.candidates) || result.candidates.some((entry) => typeof entry !== 'string')))
      || (result.matched && !result.ambiguous && typeof result.stableId !== 'string')) {
      throw new Error(`archctx resolve returned an invalid result for ${queries[index]}`);
    }
    return {
      matched: result.matched,
      ambiguous: result.ambiguous,
      owningCapabilityId: result.owningCapabilityId as string | null,
      candidates: (result.candidates ?? []) as string[],
      stableId: result.matched && !result.ambiguous ? result.stableId as string : null,
    };
  });
}

/**
 * Resolves one batch of query lines through `archctx resolve --paths-from`, one
 * result per query in request order. The list goes through a private temp file
 * outside the repository. An archctx error envelope (the model is rejected) is
 * `ok: false`; a process, version or contract failure throws.
 */
export function resolveArchitecturePaths(
  repoRoot: string,
  queries: readonly string[],
  options: ArchctxProviderOptions,
  maximumMs: number,
): { readonly ok: true; readonly owners: ArchitecturePathOwner[] } | { readonly ok: false; readonly error: ArchContextError } {
  const dir = mkdtempSync(join(tmpdir(), 'repo-harness-archctx-resolve-'));
  try {
    const listPath = join(dir, 'paths.txt');
    writeFileSync(listPath, `${queries.join('\n')}\n`, { mode: 0o600 });
    // Exit 2 means at least one ambiguous path; the envelope still carries every result.
    const value = new ArchctxClient(repoRoot, ARCHCTX_REQUIRED_VERSION, options).json(['resolve', '--paths-from', listPath, '--json'], maximumMs, true);
    if (isRecord(value) && value.ok === false) return { ok: false, error: value.error as ArchContextError };
    return { ok: true, owners: decodeArchitecturePathOwners(value, queries) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const COMMITTED_PROJECTION_MANIFEST = 'docs/architecture/.projection-manifest.json';

/**
 * The commit that starts the daily lag clock (`firstRenderChangeCommit`) for the differing targets of
 * `render-check`. The input authority is archctx at HEAD: the committed manifest rows, the model's
 * capability nodes and `archctx resolve` for the changed paths. Any read or contract failure throws.
 */
export function readRenderClockStart(
  repoRoot: string,
  targets: readonly DifferingRenderTarget[],
  manifestCommit: string,
  shas: readonly string[],
  options: ArchctxProviderOptions = {},
): string {
  if (targets.length === 0) return manifestCommit;
  const git = (args: string[]) => gitExecFileSync(['-C', repoRoot, ...args], { encoding: 'utf8' });
  const archctxAt = (rev: string) => JSON.parse(git(['show', `${rev}:package.json`])).dependencies?.archctx;
  const commits = shas.map(sha => {
    const paths = git(['diff', '--name-only', '--no-renames', '-z', `${sha}^`, sha, '--']).split('\0').filter(Boolean);
    return { sha, paths, rendererChanged: paths.includes('package.json') && archctxAt(`${sha}^`) !== archctxAt(sha) };
  });
  const manifest: unknown = JSON.parse(readFileSync(join(repoRoot, COMMITTED_PROJECTION_MANIFEST), 'utf8'));
  const issues = architectureDocsProjectionManifestIssues(manifest);
  if (issues.length > 0) throw new Error(`${COMMITTED_PROJECTION_MANIFEST} is invalid: ${issues.join('; ')}`);
  const capabilityNodeIds = new Set(readArchitectureNativeContext(repoRoot, { kind: 'worktree' }, options).model.nodes
    .filter(node => node.kind === 'capability').map(node => node.id as string));
  const paths = [...new Set(commits.flatMap(commit => commit.paths))].filter(path => !path.startsWith('.archcontext/'));
  const owners = new Map<string, ArchitecturePathOwner>();
  if (paths.length > 0) {
    const read = resolveArchitecturePaths(repoRoot, paths, options, ARCHITECTURE_VIEW_TIMEOUT_MS);
    if (!read.ok) throw new Error(`archctx resolve rejected the model: ${read.error.code}: ${read.error.message}`);
    read.owners.forEach((owner, index) => owners.set(paths[index]!, owner));
  }
  return firstRenderChangeCommit(manifestCommit, commits, targets, {
    committedRows: (manifest as ArchitectureDocsProjectionManifestV5).targets,
    capabilityNodeIds,
    ownerOf: path => {
      const owner = owners.get(path);
      return owner && (owner.matched || owner.ambiguous) ? owner.owningCapabilityId : undefined;
    },
  });
}

/** The read commands of the operator architecture views. No write command is in this union. */
export type ArchitectureViewArgs =
  | readonly ['debt', '--json']
  | readonly ['flows', 'check', '--no-sync', '--json']
  | readonly ['docs', 'anchors', '--json']
  | readonly ['deps', '--json']
  | readonly ['constraints', 'check', '--json']
  | readonly ['impact', '--base', string, '--head', string, '--json'];

/** One view read, with the producer's error fields when it refused the request. */
export function readArchitectureView(
  repoRoot: string,
  args: ArchitectureViewArgs,
  options: ArchctxProviderOptions = {},
): { readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly error: Record<string, unknown> | null } {
  try {
    const client = new ArchctxClient(repoRoot, ARCHCTX_REQUIRED_VERSION, options);
    const value = client.json(args, ARCHITECTURE_VIEW_TIMEOUT_MS, true);
    if (isRecord(value) && value.ok === true && isRecord(value.data)) return { ok: true, data: value.data };
    if (isRecord(value) && value.ok === false && isRecord(value.error)) return { ok: false, error: value.error };
  } catch { return { ok: false, error: null }; }
  return { ok: false, error: null };
}

export function readArchitectureImpactBatch(
  repoRoot: string,
  items: RefImpactBatchRequestV1['items'],
  head: string,
  options: ArchctxProviderOptions,
) {
  const dir = mkdtempSync(join(tmpdir(), 'repo-harness-architecture-map-'));
  try {
    const path = join(dir, 'pr-impact.json');
    const request: RefImpactBatchRequestV1 = { schemaVersion: REF_IMPACT_BATCH_REQUEST_SCHEMA_VERSION, items };
    writeFileSync(path, JSON.stringify(request), { mode: 0o600 });
    const client = new ArchctxClient(repoRoot, ARCHCTX_REQUIRED_VERSION, options);
    return decodeRefImpactBatch(client.data(['impact', '--batch-file', path, '--json'], ARCHITECTURE_VIEW_TIMEOUT_MS), items.map(item => item.id), head);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One read-only composite verify. ArchContext's typed refusal keeps its code and message. */
export function readArchVerification(
  repoRoot: string,
  base: string,
  head: string,
  options: ArchctxProviderOptions = {},
): { readonly ok: true; readonly checks: RuntimeVerifyV1['checks'] } | { readonly ok: false; readonly error: ArchVerifyCheckErrorV1 } {
  let value: unknown;
  try {
    const policy = options.policy ?? loadArchitectureProjectionPolicy(options.env);
    const client = new ArchctxClient(repoRoot, ARCHCTX_REQUIRED_VERSION, options);
    value = client.data(['verify', '--base', base, '--json'], policy.timeoutMs);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof ArchctxClientError
        ? { code: error.code, message: error.providerMessage }
        : { code: 'RH_ARCH_VERIFY_READ_FAILED', message: error instanceof Error ? error.message : String(error) },
    };
  }
  try { return { ok: true, checks: decodeRuntimeVerify(value, base, head).checks }; }
  catch (error) {
    return { ok: false, error: { code: ARCH_VERIFY_CONTRACT_CODE, message: error instanceof Error ? error.message : String(error) } };
  }
}

const TIER_RESOLVE_TIMEOUT_MS = 30_000;

function readModelNodeTiersFromDisk(repoRoot: string): {
  readonly tiers: Map<string, NodeTier>;
  readonly modelViolations: StateBoundaryViolation[];
} {
  const nodesRoot = join(repoRoot, '.archcontext', 'model', 'nodes');
  if (!existsSync(nodesRoot) || lstatSync(nodesRoot).isSymbolicLink() || !lstatSync(nodesRoot).isDirectory()) {
    throw new Error('.archcontext/model/nodes directory is missing or invalid');
  }
  const files: string[] = [];
  const stack = [nodesRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`archctx model contains symlink: ${relative(repoRoot, abs).replaceAll('\\', '/')}`);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) files.push(abs);
    }
  }
  files.sort();
  const tiers = new Map<string, NodeTier>();
  const modelViolations: StateBoundaryViolation[] = [];
  for (const abs of files) {
    const file = relative(repoRoot, abs).replaceAll('\\', '/');
    const node = Bun.YAML.parse(readFileSync(abs, 'utf8'));
    if (!isRecord(node) || typeof node.id !== 'string' || typeof node.kind !== 'string') {
      throw new Error(`invalid model node YAML in ${file}`);
    }
    const id = node.id;
    const extensions = isRecord(node.extensions) ? node.extensions : {};
    const tier = extensions.harnessTier;
    if (tier === undefined) {
      if (node.kind === 'capability') {
        modelViolations.push(stateBoundaryViolation('HARNESS_TIER_MISSING', file, `${id} has no extensions.harnessTier (core, plugin or composition)`));
      }
      continue;
    }
    if (typeof tier !== 'string' || !HARNESS_TIERS.has(tier)) {
      modelViolations.push(stateBoundaryViolation('HARNESS_TIER_INVALID', file, `${id} has an unknown extensions.harnessTier: ${JSON.stringify(tier)}`));
      continue;
    }
    const contract = extensions.harnessContract;
    if (tier === 'plugin' && (typeof contract !== 'string' || !HARNESS_CONTRACTS.has(contract))) {
      modelViolations.push(stateBoundaryViolation('HARNESS_CONTRACT_INVALID', file, `plugin ${id} needs extensions.harnessContract (Host, Event, Review, Surface or Check); found ${JSON.stringify(contract ?? null)}`));
      continue;
    }
    tiers.set(id, { tier, contract: tier === 'plugin' ? contract as string : null });
  }
  return { tiers, modelViolations };
}

/**
 * Resolves harness tiers and file owners in one async package-local `archctx resolve`
 * batch plus direct YAML tier inspection (avoiding slow full `export native`).
 */
export const resolveTierCheckAuthority: TierCheckAuthority = async (repoRoot, endpoints) => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-harness-tier-resolve-'));
  try {
    const listPath = join(dir, 'paths.txt');
    writeFileSync(listPath, endpoints.length > 0 ? `${endpoints.join('\n')}\n` : '', { mode: 0o600 });
    const resolved = resolvePackageLocalArchctx(undefined, ARCHCTX_REQUIRED_VERSION);
    const runtimeExecutable = process.env.REPO_HARNESS_NODE_BIN
      ? resolveCompatibleNodeRuntime(process.env)
      : process.execPath;
    const proc = Bun.spawn([runtimeExecutable, resolved.binaryPath, 'resolve', '--paths-from', listPath, '--json'], {
      cwd: repoRoot,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill(); }, TIER_RESOLVE_TIMEOUT_MS);
    const [stdoutText, stderrText, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]).finally(() => clearTimeout(timer));
    if (timedOut) throw new Error('archctx resolve timed out');
    if (stdoutText.trim() === '') throw new Error(`archctx resolve failed: exit ${exitCode}: ${stderrText.trim()}`);
    const value: unknown = JSON.parse(stdoutText);
    if (!isRecord(value) || value.ok !== true) {
      const error = isRecord(value) && isRecord(value.error) ? `${String(value.error.code)}: ${String(value.error.message)}` : 'invalid envelope';
      throw new Error(`archctx resolve rejected the model: ${error}`);
    }
    const decoded = decodeArchitecturePathOwners(value, endpoints);
    const owners = new Map<string, TierOwner>();
    decoded.forEach((result, index) => {
      const path = endpoints[index]!;
      const capabilityId = result.owningCapabilityId;
      if (capabilityId === null || capabilityId === undefined) {
        owners.set(path, result.ambiguous ? { kind: 'ambiguous', candidates: result.candidates } : { kind: 'unowned' });
        return;
      }
      const nodeId = result.ambiguous ? capabilityId : result.stableId;
      if (typeof nodeId !== 'string') throw new Error(`archctx resolve returned an invalid owner for ${path}`);
      owners.set(path, { kind: 'owned', nodeId, capabilityId, candidates: result.candidates });
    });
    const { tiers, modelViolations } = readModelNodeTiersFromDisk(repoRoot);
    return { tiers, owners, modelViolations };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

