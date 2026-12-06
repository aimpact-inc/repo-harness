import { spawnSync } from 'child_process';
import { isManagedWorktreePath, managedWorktreeRoot } from '../git/managed-worktree';
import type { WorktreeReason, WorktreeView } from '../../core/public-projections/worktrees';
import { readWindowsDirectoryAncestry, worktreeProcesses, type WindowsDirectoryAncestry, type WorktreeProcess } from '../git/worktree-processes';
import { readWorktreeRecord, readWorktreeRecordById, endWorktreeRecord } from '../git/worktree-record';
import { randomUUID } from 'crypto';
import { sha256Hex } from '../../core/evidence/sha256';
import { CHANGE_ASSESSMENT_EVIDENCE_PATH } from '../../core/review/check-records';
import { gitExecFileSync, gitSpawnSync, withoutRepositorySelectingGitEnv } from '../git/runner';
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, readlinkSync, realpathSync, readdirSync, rmSync, unlinkSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'path';
import { publishFileByRename, syncDirectoryDurably } from '../atomic-append';
import { readPrunedWorktreeIntents, writePrunedWorktreeIntents, prunedIntentKey, readPrunedWorktreeSweepState, advanceWorktreeSweepCursor, type PrunedWorktreeIntent } from './pruned-worktree-intents';
import { readWorkflowPolicyDocument } from './resolve-effective-state';
import { POLICY_ABSENT, isPolicyObject, policyValue } from '../../core/workflow/policy-schema';
import { configuredGitBinary, resolveGitCommonDirectory, resolveGitCommonDirectoryAsync } from '../git/common-directory';
import { acquireExclusiveDirectoryLock, ExclusiveLockContentionError, withExclusiveDirectoryLock } from '../locking/exclusive-directory-lock';
import { taskWorktreeRuntimeClosed } from '../terminal/task-session-record';
import { parseWorktreeTopology } from '../git/worktree-topology';
import { observeProviderBranchMergeCommit } from './coordination-provider-merge';
import { resolveTrustedGhExecutable } from '../runtime/trusted-executable';
import { assertWindowsCleanupTree, readWindowsCleanupFile, removeWindowsCleanupPath, validCleanupInode, windowsCleanupOwner, windowsCleanupStat,
  type CleanupStat } from '../git/windows-cleanup-path';
import { worktreeUid, assertOwnedTrashDirectory, discardWorktreeTrashApproval, deleteUnpublishedTrash, deleteWorktreeTrash, prepareWorktreeTrash, readWorktreeTrash, renameWorktreeToTrash, trashPayload, worktreeTrashNames, WorktreeTrashBudgetReached, type WorktreeRemovalOptions, type WorktreeTrashReceipt } from './worktree-trash';
import { authorizedWorktreeTrashCompleted, completeAuthorizedWorktreeTrash, prepareAuthorizedWorktreeTrash, readAuthorizedWorktreeTrash, recordAuthorizedWorktreeTrashRename,
  readOwnedTrashFile, type AuthorizedWorktreeCleanup, type AuthorizedWorktreeTrashReceipt } from './worktree-trash';

type Limits = { deadline?: number; gitBin?: string; bunBin?: string; closeout?: boolean; ghBin?: string;
  liveSweep?: Pick<SweepContext, 'cwd' | 'env' | 'processes'>;
  closeoutProcesses?: (deadline: number) => WorktreeProcess[] | null;
  /** Board closeout already verified the PR head and merge in the provider response. */
  closeoutMergeFromProvider?: true;
  /** Unattended automatic closeout (I2, #4039, #4044): allow only verified self-marker, `.ci-affected-tests.json`, fixed-name harness runtime files, and inventory-verified `node_modules/`; keep unproven `node_modules/`, opaque build trees, wildcard runtime outputs, symlinks, and unknown ignored files. */
  closeoutFailClosedOnIgnored?: boolean;
  previewObjects?: { directory: string; alternates: string };
};
function gitBinary(limits: Limits): string { return limits.gitBin ?? configuredGitBinary(); }
function bunBinary(limits: Limits): string { return limits.bunBin ?? (process.env.REPO_HARNESS_BUN_BIN || process.execPath); }
function timeout(limits: Limits): number | undefined {
  if (limits.deadline === undefined) return undefined;
  const remaining = limits.deadline - Date.now();
  if (remaining <= 0) throw new Error('time budget reached');
  return remaining;
}
function git(root: string, args: string[], limits: Limits = {}): string {
  return gitExecFileSync(args, { cwd: root, gitBin: gitBinary(limits), env: withoutRepositorySelectingGitEnv(), encoding: 'utf8', timeout: timeout(limits), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const REGENERABLE_TREES = new Set(['node_modules/', 'dist/', 'build/', 'coverage/', '.next/']);
export const NODE_MODULES_INSTALL_RECEIPT_FILE = '.rh-install-receipt.json';
const BUN_LOCKFILES = ['bun.lock', 'bun.lockb'] as const;
const INSTALL_LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare', 'preprepare', 'postprepare'] as const;
const INVENTORY_HASH_BUFFER_BYTES = 256 * 1024;
const BLOCKED_IGNORED_WORKTREE_PREFIX = 'cleanup blocked by ignored worktree data:';
const UNATTENDED_BLOCKED_IGNORED_WORKTREE_PREFIX = 'unattended closeout blocked by ignored worktree data:';
const OUTPUT_CONTAINERS = new Set(['.archcontext/', '.ai/', '.ai/harness/', '.ai/harness/evidence/',
  '.ai/harness/evidence/events/', '.ai/harness/evidence/blobs/', '.ai/harness/evidence/runs/',
  '.ai/harness/evidence/checkpoints/',
  // Publication leaves an empty staging directory. Any child still blocks closeout.
  '.ai/harness/evidence/checkpoints/.staging/',
  '.ai/harness/state/', '.ai/harness/failures/',
  '.ai/harness/checks/', '.ai/harness/runs/', '.ai/harness/runs/continuation/',
  // An empty lock directory left by the continuation ledger lock is allowed; any child still blocks closeout.
  '.ai/harness/runs/continuation/attempts.lock/',
  '.ai/harness/runs/junit/', '.ai/harness/runs/task-agent-outbox/',
  '.ai/harness/runs/hook-events.jsonl.archive/']);
const CLOSEOUT_RUN_CONTAINER = /^\.ai\/harness\/runs\/(?:junit\/\d{8}T\d{6}Z-\d+|task-agent-outbox\/[a-f0-9]{64})\/$/u;
const CLOSEOUT_CHECKPOINT_CONTAINER = /^\.ai\/harness\/evidence\/checkpoints\/chk-[0-9a-f]{64}\/$/u;
const ACTIVE_WORKTREE_MARKER = '.ai/harness/active-worktree';
const IGNORED_GIT_TIMEOUT_MS = 3_000;
const IGNORED_REVIEW = 'Inspect with git status --ignored before any explicit cleanup.';
/** Fixed-name runtime files that rh always writes inside a task worktree; allowed in unattended closeout (#4039). */
const UNATTENDED_RUNTIME_FILES = [
  /^runs\/hook-events\.jsonl$/u,
  /^runs\/hook-events\.jsonl\.archive\/\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/u,
  /^runs\/continuation\/attempts\.jsonl$/u,
  /^state\/(?:agent-notice(?:-status|-archimap)?|circuit-breaker\.json|protected-paths\.json)$/u,
  /^failures\/latest\.jsonl$/u,
];
const CLOSEOUT_RUNTIME_FILES = [
  ...UNATTENDED_RUNTIME_FILES,
  /^runs\/verification-[A-Za-z0-9][A-Za-z0-9._-]*\.(?:json|log)$/u,
  /^runs\/junit\/(?:\d{8}T\d{6}Z-\d+\/)?[^/]+\.xml$/u,
  /^runs\/task-agent-outbox\/(?:[a-f0-9]{64}\/)?(?:result-[1-9]\d*\.json|context-[1-9]\d*\.txt)$/u,
];

function isRealPath(worktree: string, rel: string, kind: 'dir' | 'file'): boolean {
  const components = rel.split('/');
  const leaf = components.pop()!;
  for (const component of components) {
    worktree = join(worktree, component);
    if (!lstatSync(worktree).isDirectory()) return false;
  }
  const stat = lstatSync(join(worktree, leaf));
  return kind === 'dir' ? stat.isDirectory() : stat.isFile();
}

function isSelfMarker(worktree: string): boolean {
  return isRealPath(worktree, ACTIVE_WORKTREE_MARKER, 'file') && readFileSync(join(worktree, ACTIVE_WORKTREE_MARKER), 'utf8').trim() === worktree;
}

function isRegenerableOutput(worktree: string, entry: string, unattended = false): boolean {
  if (entry === ACTIVE_WORKTREE_MARKER) return isSelfMarker(worktree);
  const runtime = entry.startsWith('.ai/harness/') ? entry.slice('.ai/harness/'.length) : '';
  // Wildcard output names never authorize hidden local files.
  if (runtime.split('/').some(component => component.startsWith('.'))) return false;
  const runtimeFiles = unattended ? UNATTENDED_RUNTIME_FILES : CLOSEOUT_RUNTIME_FILES;
  const allowedCheck = !unattended && entry === CHANGE_ASSESSMENT_EVIDENCE_PATH;
  return (entry === '.ci-affected-tests.json' || allowedCheck
    || runtimeFiles.some(pattern => pattern.test(runtime)))
    && isRealPath(worktree, entry, 'file');
}

export interface NodeModulesInstallReceiptV1 {
  readonly version: 1;
  readonly package_manager: 'bun';
  readonly lockfile: 'bun.lock' | 'bun.lockb';
  readonly lockfile_sha256: string;
  readonly entry_count: number;
  readonly inventory_sha256: string;
}

export interface NodeModulesInventory {
  readonly entry_count: number;
  readonly inventory_sha256: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTrackedRegularHeadFile(worktree: string, rel: string, limits: Limits): boolean {
  const tree = gitSpawnSync(['--no-optional-locks', 'ls-tree', '-z', 'HEAD', '--', rel], {
    cwd: worktree, gitBin: gitBinary(limits), env: withoutRepositorySelectingGitEnv(),
    encoding: 'utf8', timeout: Math.min(timeout(limits) ?? Infinity, IGNORED_GIT_TIMEOUT_MS),
  });
  if (tree.error || tree.status !== 0 || tree.stderr || !tree.stdout.endsWith('\0')) return false;
  const record = tree.stdout.slice(0, -1);
  if (record.includes('\0')) return false;
  const match = /^(100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t(.+)$/u.exec(record);
  return Boolean(match && match[3] === rel);
}

/** Return the worktree file bytes only when `rel` is tracked at HEAD and clean under Git's checkout filters. */
function readCleanTrackedRegularFile(worktree: string, rel: string, limits: Limits): Buffer | null {
  if (!isTrackedRegularHeadFile(worktree, rel, limits)) return null;
  if (!isRealPath(worktree, rel, 'file')) return null;
  const diff = gitSpawnSync(['--no-optional-locks', 'diff', '--quiet', 'HEAD', '--', rel], {
    cwd: worktree, gitBin: gitBinary(limits), env: withoutRepositorySelectingGitEnv(),
    encoding: 'utf8', timeout: Math.min(timeout(limits) ?? Infinity, IGNORED_GIT_TIMEOUT_MS),
  });
  if (diff.error || diff.status !== 0 || diff.stderr) return null;
  return readFileSync(join(worktree, rel));
}

function hasBindingGyp(packageDir: string): boolean {
  try {
    lstatSync(join(packageDir, 'binding.gyp'));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function manifestAllowsReceipt(raw: string, packageDir: string): { safe: boolean; hasWorkspaces: boolean } {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { safe: false, hasWorkspaces: false }; }
  if (!isPlainRecord(parsed)) return { safe: false, hasWorkspaces: false };
  if (parsed.scripts !== undefined) {
    if (!isPlainRecord(parsed.scripts)) return { safe: false, hasWorkspaces: false };
    for (const hook of INSTALL_LIFECYCLE_SCRIPTS) {
      if (Object.prototype.hasOwnProperty.call(parsed.scripts, hook) && parsed.scripts[hook] !== undefined) {
        return { safe: false, hasWorkspaces: false };
      }
    }
  }
  if (parsed.gypfile !== false && hasBindingGyp(packageDir)) {
    return { safe: false, hasWorkspaces: false };
  }
  if (parsed.trustedDependencies !== undefined) {
    if (!Array.isArray(parsed.trustedDependencies) || parsed.trustedDependencies.length > 0) {
      return { safe: false, hasWorkspaces: false };
    }
  }
  const workspaces = parsed.workspaces;
  let hasWorkspaces = false;
  if (workspaces !== undefined) {
    if (Array.isArray(workspaces)) hasWorkspaces = workspaces.length > 0;
    else if (isPlainRecord(workspaces) && Array.isArray(workspaces.packages)) hasWorkspaces = workspaces.packages.length > 0;
    else return { safe: false, hasWorkspaces: false };
  }
  return { safe: true, hasWorkspaces };
}

function hasNoTrustedBunDependencies(canonicalWorktree: string, limits: Limits): boolean {
  const result = spawnSync(bunBinary(limits), ['pm', 'ls', '--all', '--trusted'], {
    cwd: canonicalWorktree,
    env: withoutRepositorySelectingGitEnv(),
    encoding: 'utf8',
    timeout: Math.min(timeout(limits) ?? Infinity, IGNORED_GIT_TIMEOUT_MS),
  });
  if (result.error || result.status !== 0 || (result.stderr ?? '').trim() !== '') return false;
  const lines = (result.stdout ?? '')
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line.length > 0);
  if (lines.length === 0) return true;
  if (lines.length !== 1) return false;
  const headerSuffix = ' node_modules';
  const line = lines[0]!;
  if (!line.endsWith(headerSuffix)) return false;
  return comparablePath(line.slice(0, -headerSuffix.length)) === comparablePath(canonicalWorktree);
}

/**
 * Certify an install only when neither root/workspace manifests nor Bun's trusted dependency tree
 * (`bun pm ls --all --trusted`) could have executed an install lifecycle hook. Fails closed if uncertain.
 */
function canCertifyInstallWithoutLifecycleHooks(
  canonicalWorktree: string,
  lockfile: 'bun.lock' | 'bun.lockb',
  lockfileBytes: Buffer,
  limits: Limits,
): boolean {
  const rootManifestBytes = readCleanTrackedRegularFile(canonicalWorktree, 'package.json', limits);
  if (!rootManifestBytes) return false;
  const rootCheck = manifestAllowsReceipt(rootManifestBytes.toString('utf8'), canonicalWorktree);
  if (!rootCheck.safe) return false;
  if (rootCheck.hasWorkspaces) {
    if (lockfile !== 'bun.lock') return false;
    let parsedLock: unknown;
    try { parsedLock = Bun.JSONC.parse(lockfileBytes.toString('utf8')); } catch { return false; }
    if (!isPlainRecord(parsedLock) || !isPlainRecord(parsedLock.workspaces)) return false;
    for (const wsRel of Object.keys(parsedLock.workspaces)) {
      if (wsRel === '') continue;
      if (wsRel.startsWith('/') || wsRel.includes('\\') || wsRel.split('/').some(part => part === '' || part === '.' || part === '..')) {
        return false;
      }
      const wsManifestBytes = readCleanTrackedRegularFile(canonicalWorktree, `${wsRel}/package.json`, limits);
      if (!wsManifestBytes) return false;
      if (!manifestAllowsReceipt(wsManifestBytes.toString('utf8'), join(canonicalWorktree, wsRel)).safe) return false;
    }
  }
  return hasNoTrustedBunDependencies(canonicalWorktree, limits);
}

function hashRegularFileSha256(path: string, buffer: Buffer, hasher: Bun.CryptoHasher): string | null {
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isFile()) return null;
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hasher.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
    return hasher.digest('hex');
  } finally {
    closeSync(fd);
  }
}

function isSymlinkWithinWorktree(entryPath: string, canonicalWorktree: string): boolean {
  try {
    const resolvedTarget = realpathSync(entryPath);
    return protectsCwd(canonicalWorktree, resolvedTarget);
  } catch {
    return false;
  }
}

/**
 * Walk `node_modules/` with `lstatSync` without following symlinks and digest the sorted entry inventory
 * (including permission mode bits for files/dirs and content SHA-256 for regular files).
 * When `verifySymlinksInWorktree` is true, any link whose realpath fails or leaves the canonical checkout refuses.
 */
export function computeNodeModulesInventory(
  canonicalWorktree: string,
  nodeModulesRoot: string,
  limits: Limits = {},
  verifySymlinksInWorktree = false,
): NodeModulesInventory | null {
  const records: Array<{ rel: string; line: string }> = [];
  const stack: Array<{ dir: string; relDir: string }> = [{ dir: nodeModulesRoot, relDir: '' }];
  const ioBuffer = Buffer.allocUnsafe(INVENTORY_HASH_BUFFER_BYTES);
  const fileHasher = new Bun.CryptoHasher('sha256');
  while (stack.length > 0) {
    timeout(limits);
    const { dir, relDir } = stack.pop()!;
    for (const name of readdirSync(dir)) {
      if (relDir === '' && name === NODE_MODULES_INSTALL_RECEIPT_FILE) continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      const entryPath = join(dir, name);
      const stat = lstatSync(entryPath);
      if (stat.isSymbolicLink()) {
        if (verifySymlinksInWorktree && !isSymlinkWithinWorktree(entryPath, canonicalWorktree)) return null;
        records.push({ rel, line: JSON.stringify([rel, 'symlink', readlinkSync(entryPath)]) });
        continue;
      }
      if (stat.isDirectory()) {
        records.push({ rel, line: JSON.stringify([rel, 'dir', stat.mode & 0o7777]) });
        stack.push({ dir: entryPath, relDir: rel });
        continue;
      }
      if (stat.isFile()) {
        if (limits.deadline !== undefined) timeout(limits);
        if (!Number.isFinite(stat.size) || !Number.isFinite(stat.mtimeMs)) return null;
        const contentSha256 = hashRegularFileSha256(entryPath, ioBuffer, fileHasher);
        if (contentSha256 === null) return null;
        records.push({
          rel,
          line: JSON.stringify([rel, 'file', stat.size, stat.mtimeMs, stat.mode & 0o7777, contentSha256]),
        });
        continue;
      }
      return null;
    }
  }
  records.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const payload = records.map(record => `${record.line}\n`).join('');
  return { entry_count: records.length, inventory_sha256: sha256Hex(payload) };
}

function parseNodeModulesInstallReceipt(raw: string): NodeModulesInstallReceiptV1 | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!isPlainRecord(parsed)) return null;
  if (Object.keys(parsed).length !== 6) return null;
  if (parsed.version !== 1 || parsed.package_manager !== 'bun') return null;
  if (parsed.lockfile !== 'bun.lock' && parsed.lockfile !== 'bun.lockb') return null;
  if (typeof parsed.lockfile_sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(parsed.lockfile_sha256)) return null;
  if (typeof parsed.entry_count !== 'number' || !Number.isSafeInteger(parsed.entry_count) || parsed.entry_count < 0) return null;
  if (typeof parsed.inventory_sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(parsed.inventory_sha256)) return null;
  return {
    version: 1,
    package_manager: 'bun',
    lockfile: parsed.lockfile,
    lockfile_sha256: parsed.lockfile_sha256,
    entry_count: parsed.entry_count,
    inventory_sha256: parsed.inventory_sha256,
  };
}

/**
 * Record Bun install provenance and tree inventory inside `node_modules/` strictly after `bun install --frozen-lockfile` exits 0.
 * Creates the receipt exclusively (`wx`) so an existing install output is never overwritten; warns and returns null if present.
 */
export function writeNodeModulesInstallReceipt(worktree: string, limits: Limits = {}): NodeModulesInstallReceiptV1 | null {
  const canonical = checkoutPath(worktree);
  const nodeModulesRoot = join(canonical, 'node_modules');
  if (!existsSync(nodeModulesRoot) || !isRealPath(canonical, 'node_modules', 'dir')) return null;
  const receiptPath = join(nodeModulesRoot, NODE_MODULES_INSTALL_RECEIPT_FILE);
  try {
    lstatSync(receiptPath);
    process.stderr.write(`[ContractWorktree] warning: ${NODE_MODULES_INSTALL_RECEIPT_FILE} already exists; keeping existing file and skipping receipt\n`);
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let matchedLockfile: 'bun.lock' | 'bun.lockb' | null = null;
  let matchedBytes: Buffer | null = null;
  for (const candidate of BUN_LOCKFILES) {
    const bytes = readCleanTrackedRegularFile(canonical, candidate, limits);
    if (bytes) {
      matchedLockfile = candidate;
      matchedBytes = bytes;
      break;
    }
  }
  if (!matchedLockfile || !matchedBytes) return null;
  if (!canCertifyInstallWithoutLifecycleHooks(canonical, matchedLockfile, matchedBytes, limits)) return null;
  const inventory = computeNodeModulesInventory(canonical, nodeModulesRoot, limits, false);
  if (!inventory) return null;
  const receipt: NodeModulesInstallReceiptV1 = {
    version: 1,
    package_manager: 'bun',
    lockfile: matchedLockfile,
    lockfile_sha256: sha256Hex(matchedBytes),
    entry_count: inventory.entry_count,
    inventory_sha256: inventory.inventory_sha256,
  };
  try {
    writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      process.stderr.write(`[ContractWorktree] warning: ${NODE_MODULES_INSTALL_RECEIPT_FILE} already exists; keeping existing file and skipping receipt\n`);
      return null;
    }
    throw error;
  }
  return receipt;
}

export function verifyNodeModulesInstallReceipt(worktree: string, limits: Limits = {}): boolean {
  try {
    if (!isRealPath(worktree, 'node_modules', 'dir')) return false;
    const canonicalWorktree = checkoutPath(worktree);
    const nodeModulesRoot = join(canonicalWorktree, 'node_modules');
    const receiptPath = join(nodeModulesRoot, NODE_MODULES_INSTALL_RECEIPT_FILE);
    const receiptStat = lstatSync(receiptPath);
    if (!receiptStat.isFile() || receiptStat.isSymbolicLink()) return false;
    const receipt = parseNodeModulesInstallReceipt(readFileSync(receiptPath, 'utf8'));
    if (!receipt) return false;
    const lockfileBytes = readCleanTrackedRegularFile(canonicalWorktree, receipt.lockfile, limits);
    if (!lockfileBytes || sha256Hex(lockfileBytes) !== receipt.lockfile_sha256) return false;
    const inventory = computeNodeModulesInventory(canonicalWorktree, nodeModulesRoot, limits, true);
    if (!inventory) return false;
    return inventory.entry_count === receipt.entry_count && inventory.inventory_sha256 === receipt.inventory_sha256;
  } catch (error) {
    if (error instanceof Error && error.message === 'time budget reached') throw error;
    return false;
  }
}

function inspectIgnoredWorktreeEntries(worktree: string, limits: Limits = {}): { count: number; blockedPaths: string[] } {
  const result = gitSpawnSync(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], {
    cwd: worktree, gitBin: gitBinary(limits), env: withoutRepositorySelectingGitEnv(),
    encoding: 'utf8', timeout: Math.min(timeout(limits) ?? Infinity, IGNORED_GIT_TIMEOUT_MS),
  });
  const { stdout } = result;
  if (result.error || result.status !== 0 || result.stderr || (stdout && !stdout.endsWith('\0'))) {
    throw new Error(`ignored worktree inventory failed for ${worktree}. ${IGNORED_REVIEW}`);
  }
  const entries = stdout ? stdout.slice(0, -1).split('\0') : [];
  const unattended = limits.closeoutFailClosedOnIgnored === true;
  const blocked = new Set<string>();
  function inspect(entry: string): void {
    timeout(limits);
    if (!unattended && REGENERABLE_TREES.has(entry) && isRealPath(worktree, entry.slice(0, -1), 'dir')) return;
    if (unattended && entry === 'node_modules/' && verifyNodeModulesInstallReceipt(worktree, limits)) return;
    // Git can collapse these parents. Inspect their children against the same allowlist.
    const container = OUTPUT_CONTAINERS.has(entry) || CLOSEOUT_RUN_CONTAINER.test(entry) || CLOSEOUT_CHECKPOINT_CONTAINER.test(entry);
    if (container && isRealPath(worktree, entry.slice(0, -1), 'dir')) {
      for (const child of readdirSync(join(worktree, entry), { withFileTypes: true })) {
        inspect(entry + child.name + (child.isDirectory() ? '/' : ''));
      }
      return;
    }
    if (isRegenerableOutput(worktree, entry, unattended)) return;
    blocked.add(entry);
  }
  for (const entry of entries) inspect(entry);
  return { count: entries.length, blockedPaths: [...blocked] };
}

export function isBlockedByIgnoredWorktreeReason(reason: string | null): boolean {
  return reason !== null && reason.startsWith(UNATTENDED_BLOCKED_IGNORED_WORKTREE_PREFIX);
}

export function assertCloseoutWorktreeSafe(worktree: string, limits: Limits = {}): void {
  assertNoBlockedIgnoredEntries(inspectIgnoredWorktreeEntries(worktree, limits).blockedPaths, limits.closeoutFailClosedOnIgnored);
  const processes = limits.closeoutProcesses
    ? limits.closeoutProcesses(Math.min(limits.deadline ?? Infinity, Date.now() + 5_000))
    : undefined;
  const occupancy = inspectWorktreeOccupancy(checkoutPath(worktree), limits, processes);
  if (occupancy.reason) throw new WorktreeNotGreenError([occupancy.reason]);
}

function assertNoBlockedIgnoredEntries(blockedPaths: readonly string[], unattended = false): void {
  if (blockedPaths.length === 0) return;
  const names = blockedPaths.slice(0, 5).map(path => JSON.stringify(path)).join(', ');
  const overflow = blockedPaths.length > 5 ? ` (+${blockedPaths.length - 5} more)` : '';
  if (unattended) {
    throw new Error(`${UNATTENDED_BLOCKED_IGNORED_WORKTREE_PREFIX} ${names}${overflow}. Inspect with git status --ignored and run explicit rh board closeout.`);
  }
  throw new Error(`${BLOCKED_IGNORED_WORKTREE_PREFIX} ${names}${overflow}. ${IGNORED_REVIEW}`);
}

const WORKTREE_TOPOLOGY_LOCK = 'repo-harness/coordination/locks/worktree-topology.lock';
const topologyLockWait = (limits: Limits) => limits.deadline ? Math.max(1, Math.min(50, timeout(limits)!)) : undefined;

/** Bind and destructive cleanup serialize across every worktree of this clone. */
export function withWorktreeTopologyLock<T>(root: string, action: () => T, limits: Limits = {}): T {
  const common = resolveGitCommonDirectory(root, gitBinary(limits), timeout(limits), withoutRepositorySelectingGitEnv());
  return withExclusiveDirectoryLock(common, WORKTREE_TOPOLOGY_LOCK, () => {
    cleanIdentityTemporaryFiles(common, Date.now(), limits);
    return action();
  },
    { waitTimeoutMs: topologyLockWait(limits) });
}

/** The same lock held across an asynchronous action, so an event-loop caller does not block while it holds it. */
export async function withWorktreeTopologyLockAsync<T>(root: string, action: () => Promise<T>, limits: Limits = {}): Promise<T> {
  const common = await resolveGitCommonDirectoryAsync(root, gitBinary(limits), timeout(limits), withoutRepositorySelectingGitEnv());
  const handle = acquireExclusiveDirectoryLock(common, WORKTREE_TOPOLOGY_LOCK, { waitTimeoutMs: topologyLockWait(limits) });
  try {
    handle.assertOwned();
    cleanIdentityTemporaryFiles(common, Date.now(), limits);
    return await action();
  } finally {
    handle.release();
  }
}


/** Canonicalize a missing checkout through its nearest existing ancestor. Never follow its leaf. */
export function checkoutPath(path: string): string {
  let target = path;
  while (target.length > 1 && (target.endsWith('/') || (sep === '\\' && target.endsWith('\\'))) && dirname(target) !== target) {
    target = target.slice(0, -1);
  }
  try {
    const entry = lstatSync(target);
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('worktree path is not a real directory');
    return realpathSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const missing: string[] = [];
    let current = target;
    while (true) {
      const parent = dirname(current);
      const part = basename(current);
      if (parent === current || part === '.' || part === '..') throw error;
      missing.push(part);
      current = parent;
      try {
        lstatSync(current);
        break;
      } catch (ancestorError) {
        if ((ancestorError as NodeJS.ErrnoException).code !== 'ENOENT') throw ancestorError;
      }
    }
    const resolved = realpathSync(current);
    if (!lstatSync(resolved).isDirectory()) throw new Error('worktree path ancestor is not a directory');
    return join(resolved, ...missing.reverse());
  }
}
export function entries(root: string, limits: Limits = {}) {
  return parseWorktreeTopology(git(root, ['-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain'], limits)).worktrees;
}

export function assertWorktreeBinding(root: string, worktree: string, branch: string, limits: Limits = {}): void {
  const canonical = checkoutPath(worktree);
  if (canonical !== worktree) throw new Error('execution worktree path is not canonical');
  if (!entries(root, limits).some(entry => checkoutPath(entry.path) === canonical && entry.branch === `refs/heads/${branch}`)) throw new Error('execution worktree is not registered in this clone');
  if (resolveGitCommonDirectory(root, gitBinary(limits), timeout(limits)) !== resolveGitCommonDirectory(worktree, gitBinary(limits), timeout(limits))) throw new Error('execution worktree is not in this clone');
  if (git(worktree, ['symbolic-ref', '--quiet', 'HEAD'], limits) !== `refs/heads/${branch}`) throw new Error('execution branch changed before bind');
}

export interface ExactWorktreeCleanup {
  readonly worktree: string;
  readonly branch: string;
  readonly head_sha: string;
  readonly target_ref: string;
  readonly target_oid: string;
  readonly merge_commit_sha: string;
}

type MergeProof = { readonly provider: boolean; readonly merge_commit_sha: string };
type MergeTarget = { readonly targetRef: string; readonly target: string };
type WorktreeInspection = Pick<WorktreeView, 'judgment' | 'reasons' | 'process_count' | 'dirty_files' | 'ignored_entries' | 'unpushed_commits' | 'merge'>;
type LiveRemovalOptions = {
  readonly target?: MergeTarget;
  readonly allowProvider?: boolean;
  readonly verifiedMerge?: MergeProof;
  readonly processes?: WorktreeProcess[] | null;
  readonly requireOwnCommits?: boolean;
  readonly env?: NodeJS.ProcessEnv;
};

export type LocalMergeMode = 'ancestor' | 'absorbed' | 'unmerged';

/** Prove that the target contains the head by ancestry or by a conflict-free merge with the same tree. */
export function localMergeMode(root: string, head: string, target: string, limits: Limits): LocalMergeMode {
  if (!head) throw new Error('cleanup merge is unproven');
  const objects = limits.previewObjects;
  const env = { ...withoutRepositorySelectingGitEnv(), ...objects && {
    GIT_OBJECT_DIRECTORY: objects.directory, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects.alternates),
  } };
  const run = (args: string[]) => {
    const result = gitSpawnSync(args, {
      cwd: root, gitBin: gitBinary(limits), env, encoding: 'utf8', timeout: timeout(limits), stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error || result.signal) throw new Error('cleanup merge is unproven');
    return result;
  };
  const ancestry = run(['merge-base', '--is-ancestor', '--', head, target]);
  if (ancestry.status === 0) return 'ancestor';
  if (ancestry.status !== 1) throw new Error('cleanup merge is unproven');
  const tree = run(['rev-parse', '--verify', '--end-of-options', `${target}^{tree}`]);
  if (tree.status !== 0 || !tree.stdout.trimEnd()) throw new Error('cleanup merge is unproven');
  const merged = run(['merge-tree', '--write-tree', '--no-messages', '--', target, head]);
  if (merged.status === 1) return 'unmerged';
  if (merged.status !== 0 || !merged.stdout.trimEnd()) throw new Error('cleanup merge is unproven');
  return merged.stdout.trimEnd() === tree.stdout.trimEnd() ? 'absorbed' : 'unmerged';
}

function withPreviewMergeObjects<T>(root: string, limits: Limits, inspect: (previewLimits: Limits) => T): T {
  const alternates = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], limits);
  const directory = mkdtempSync(join(tmpdir(), 'rh-worktree-merge-'));
  try { return inspect({ ...limits, previewObjects: { directory, alternates } }); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

/** Report the checkout's local merge mode without writing merge objects into the repository. */
export function previewHeadMergeMode(root: string, targetRef: string): LocalMergeMode {
  const limits = { deadline: Date.now() + 10_000 };
  const head = git(root, ['rev-parse', '--verify', 'HEAD^{commit}'], limits);
  const target = git(root, ['rev-parse', '--verify', '--end-of-options', `${targetRef}^{commit}`], limits);
  return withPreviewMergeObjects(root, limits, previewLimits => localMergeMode(root, head, target, previewLimits));
}

/** A local proof binds the target OID. The provider proof runs only for an own-commit branch that the local proof cannot prove. */
export function mergeProof(root: string, branch: string, head: string, targetRef: string, target: string, limits: Limits, providerCapMs = 10_000): MergeProof {
  if (localMergeMode(root, head, target, limits) !== 'unmerged') return { provider: false, merge_commit_sha: target };
  // A fresh branch at the target head is also linked to the PR that made that head. It must never reach the provider.
  assertBranchHasCommits(root, branch, limits);
  return providerMergeProof(root, head, { targetRef, target }, limits, providerCapMs, false);
}

function providerMergeProof(root: string, head: string, { targetRef, target }: MergeTarget, limits: Limits, providerCapMs: number, requireExactHead: boolean): MergeProof {
  const base = /^refs\/(?:heads\/|remotes\/[^/]+\/)(.+)$/.exec(git(root, ['rev-parse', '--symbolic-full-name', targetRef], limits))?.[1];
  const ghBin = limits.ghBin ?? resolveTrustedGhExecutable();
  const merge = base && ghBin ? observeProviderBranchMergeCommit({
    repoRoot: checkoutPath(entries(root, limits)[0]!.path), ghBin, gitBin: gitBinary(limits),
    headSha: head, baseRef: base, targetOid: target, timeoutMs: Math.min(providerCapMs, timeout(limits) ?? providerCapMs), requireExactHead,
  }) : null;
  if (!merge) throw new Error('cleanup merge is unproven');
  return { provider: true, merge_commit_sha: merge };
}

export function branchRemovalProof(root: string, branch: string, head: string, target: MergeTarget, limits: Limits, allowProvider: boolean, verifiedMerge?: MergeProof): {
  merge: WorktreeInspection['merge']; unpushed: number; proof: MergeProof | null;
} {
  if (verifiedMerge) return { merge: 'provider', unpushed: 0, proof: verifiedMerge };
  const local = localMergeMode(root, head, target.target, limits);
  const unpushed = Number(git(root, ['rev-list', '--count', head, '--not', target.target, '--remotes'], limits));
  if (!Number.isSafeInteger(unpushed) || unpushed < 0) throw new Error('invalid unpushed count');
  if (local !== 'unmerged' && unpushed === 0) return { merge: local, unpushed, proof: { provider: false, merge_commit_sha: target.target } };
  if (allowProvider) {
    try {
      // The PR that made a branch's starting commit does not authorize deleting the branch.
      assertBranchHasCommits(root, branch, limits);
      return { merge: 'provider', unpushed: 0, proof: providerMergeProof(root, head, target, limits, 3_000, true) };
    } catch { /* only a positive exact-head observation establishes coverage */ }
  }
  return { merge: local, unpushed, proof: null };
}

/** The contract cleanup preview and the final barrier bind the same branch proof. */
export function proveCloseoutBranch(root: string, branch: string, head: string, target: MergeTarget, limits: Limits = {}) {
  const result = branchRemovalProof(root, branch, head, target, limits, true);
  if (!result.proof) {
    if (result.merge === 'unmerged') throw new Error(`branch ${branch} is not fully merged into ${target.targetRef}; refusing cleanup`);
    throw new Error(`branch ${branch} has unpushed commits; refusing cleanup`);
  }
  return { mode: result.merge, ...result.proof };
}

export function assertNoOwner(root: string, worktree: string, limits: Limits, allowSelfMarker = false): boolean {
  let selfMarker = false;
  for (const entry of entries(root, limits)) {
    const marker = join(entry.path, ACTIVE_WORKTREE_MARKER);
    timeout(limits);
    try { if (!isRealPath(entry.path, ACTIVE_WORKTREE_MARKER, 'file')) throw new Error('cleanup has unknown active-worktree marker'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    const owner = readFileSync(marker, 'utf8').trim();
    if (!owner) throw new Error('cleanup has unknown active-worktree marker');
    if (allowSelfMarker && owner === worktree && checkoutPath(entry.path) === worktree) { selfMarker = true; continue; }
    if (checkoutPath(resolve(entry.path, owner)) === worktree) throw new Error('cleanup has an active-worktree marker reference');
  }
  return selfMarker;
}

function identityStore(common: string): string | null {
  const uid = worktreeUid();
  if (uid === undefined) return null;
  let directory = common;
  for (const part of ['repo-harness', 'coordination', 'worktree-identities']) {
    directory = join(directory, part);
    let stat;
    try { stat = lstatSync(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o002)) throw new Error('recovery identity store is unsafe');
  }
  return directory;
}

/** Only a later topology lock holder can remove an unpublished identity file. */
function cleanIdentityTemporaryFiles(common: string, acquiredAt: number, limits: Limits): void {
  const store = identityStore(common);
  if (!store) return;
  for (const name of readdirSync(store)) {
    if (!/^[a-f0-9]{64}\.json\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(name)) continue;
    timeout(limits);
    const path = join(store, name); const stat = lstatSync(path);
    if (stat.isFile() && !stat.isSymbolicLink() && stat.uid === worktreeUid() && !(stat.mode & 0o002) && stat.mtimeMs < acquiredAt) unlinkSync(path);
  }
}

/** Call only after Git registration and branch deletion readback succeeds. */
function retireWorktreeIdentity(common: string, worktree: string, limits: Limits): void {
  const store = identityStore(common);
  if (!store || !worktree) return;
  for (const name of readdirSync(store)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    timeout(limits);
    const path = join(store, name); const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== worktreeUid() || (stat.mode & 0o002)) continue;
    let saved;
    try { saved = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) continue;
    if (saved.worktree !== worktree || saved.uid !== worktreeUid() || typeof saved.admin !== 'string' || dirname(saved.admin) !== join(common, 'worktrees')) continue;
    if (name !== sha256Hex(saved.admin) + '.json') continue;
    unlinkSync(path);
    syncDirectoryDurably(store);
  }
}

/** Recovery must bind the original directory, not only its reusable Git pointer. */
function recoveryIdentity(root: string, worktree: string) {
  const uid = worktreeUid();
  if (uid === undefined) throw new Error('recovery uid is unavailable: start can create a checkout, but this platform cannot verify recovery ownership');
  const directory = lstatSync(worktree);
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== uid || (directory.mode & 0o022)) throw new Error('recovery directory ownership is unsafe');
  const pointer = join(worktree, '.git');
  const file = lstatSync(pointer);
  if (!file.isFile() || file.isSymbolicLink() || file.uid !== uid || (file.mode & 0o002)) throw new Error('recovery Git pointer is unsafe');
  const text = readFileSync(pointer, 'utf8').trim();
  if (!text.startsWith('gitdir: ')) throw new Error('recovery Git pointer is invalid');
  const namedAdmin = resolve(worktree, text.slice(8));
  const admin = realpathSync(namedAdmin);
  const common = resolveGitCommonDirectory(root);
  if (dirname(admin) !== join(common, 'worktrees')) throw new Error('recovery Git admin entry is outside this clone');
  const adminStat = lstatSync(namedAdmin);
  const backpointer = lstatSync(join(admin, 'gitdir'));
  if (!adminStat.isDirectory() || adminStat.isSymbolicLink() || adminStat.uid !== uid || (adminStat.mode & 0o002) || !backpointer.isFile() || backpointer.isSymbolicLink() || backpointer.uid !== uid || (backpointer.mode & 0o002)) throw new Error('recovery Git admin ownership is unsafe');
  if (readFileSync(join(admin, 'gitdir'), 'utf8').trim() !== pointer) throw new Error('recovery Git backpointer changed');
  const record = join(common, 'repo-harness/coordination/worktree-identities', sha256Hex(admin) + '.json');
  return { record, value: JSON.stringify({ worktree, admin, uid, dev: directory.dev, ino: directory.ino, birthtime: directory.birthtimeMs }) };
}

/** Record identity only after this invocation creates the checkout under the lock. */
export function recordCreatedWorktree(root: string, worktree: string): void {
  if (worktreeUid() === undefined) return;
  const identity = recoveryIdentity(root, realpathSync(worktree));
  const common = resolveGitCommonDirectory(root);
  let directory = common;
  for (const part of ['repo-harness', 'coordination', 'worktree-identities']) {
    directory = join(directory, part);
    try { mkdirSync(directory, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== worktreeUid() || (stat.mode & 0o002)) throw new Error('recovery identity store is unsafe');
  }
  // Git can reuse an admin name after an explicit removal. Only the create route replaces this record.
  const temporary = identity.record + '.' + randomUUID();
  publishFileByRename(identity.record, Buffer.from(identity.value), temporary);
}

/** The caller holds the topology lock while it validates and re-marks recovery. */
export function assertReusableWorktree(root: string, worktree: string, branch: string): void {
  const identity = recoveryIdentity(root, worktree);
  let saved;
  try { saved = lstatSync(identity.record); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('no start identity record: this checkout was not created by contract-worktree start; finish or clean it up, or start with a new slug');
    throw error;
  }
  if (!saved.isFile() || saved.isSymbolicLink() || saved.uid !== worktreeUid() || (saved.mode & 0o002) || readFileSync(identity.record, 'utf8') !== identity.value) throw new Error('recovery directory identity changed');
  assertWorktreeBinding(root, worktree, branch);
  const entry = entries(root).find(item => checkoutPath(item.path) === worktree);
  if (entry?.locked) throw new Error('recovery worktree is locked');
  assertNoOwner(root, worktree, {}, true);
}

/** The actuator runs inside the same barrier as final bind, including readback. */
export function cleanupExactWorktree(root: string, expected: ExactWorktreeCleanup, actuator: () => unknown, limits?: Limits, renamedApproval?: WorktreeTrashReceipt): unknown;
export function cleanupExactWorktree(root: string, expected: AuthorizedWorktreeCleanup, options: AuthorizedCleanupOptions): Promise<void>;
export function cleanupExactWorktree(root: string, expected: ExactWorktreeCleanup | AuthorizedWorktreeCleanup, actuator: (() => unknown) | AuthorizedCleanupOptions, limits: Limits = {}, renamedApproval?: WorktreeTrashReceipt): unknown {
  if (typeof actuator !== 'function') {
    if (!('key' in expected)) throw new Error('authorized cleanup identity missing');
    return cleanupAuthorizedWorktree(root, expected, actuator);
  }
  if ('key' in expected) throw new Error('authorized cleanup requires authorized options');
  return withWorktreeTopologyLock(root, () => {
    const common = resolveGitCommonDirectory(root, gitBinary(limits), timeout(limits));
    let renamed: WorktreeTrashReceipt | null = null;
    if (renamedApproval) {
      const common = resolveGitCommonDirectory(root, gitBinary(limits), timeout(limits));
      renamed = readWorktreeTrash(common, dirname(renamedApproval.directory), renamedApproval.directory);
      if (!renamed || !existsSync(trashPayload(renamed)) || renamed.expected.branch !== expected.branch
        || renamed.expected.head_sha !== expected.head_sha || renamed.expected.target_ref !== expected.target_ref
        || renamed.expected.merge_commit_sha !== expected.merge_commit_sha
        || (expected.worktree !== '' && renamed.expected.worktree !== expected.worktree)) throw new Error('renamed cleanup approval does not match');
    }
    const lifecycle = renamed ? trashLifecycle(common, renamed)
      : expected.worktree && existsSync(expected.worktree) ? readWorktreeRecord(common, expected.worktree, 'cleanup') : null;
    // A renamed receipt binds the original inode. Its old name may now belong
    // to another user; registration cleanup must never traverse that new data.
    const path = expected.worktree ? (renamed ? expected.worktree : checkoutPath(expected.worktree)) : '';
    assertCleanupTarget(root, { targetRef: expected.target_ref, target: expected.target_oid }, limits);
    git(root, ['merge-base', '--is-ancestor', expected.merge_commit_sha, expected.target_oid], limits);
    if (git(root, ['rev-parse', `refs/heads/${expected.branch}`], limits) !== expected.head_sha) throw new Error('cleanup execution head moved');
    const topology = entries(root, limits);
    const binding = topology.find(entry => entry.branch === `refs/heads/${expected.branch}`);
    if (binding && checkoutPath(binding.path) !== path) throw new Error('cleanup worktree target moved');
    if (binding?.locked) throw new Error('cleanup worktree is locked');
    if (renamed && topology.some(entry => protectsCwd(renamed!.directory, checkoutPath(entry.path)))) throw new Error('cleanup trash is still registered');
    const live = !renamed && path && existsSync(path);
    const target = { targetRef: expected.target_ref, target: expected.target_oid };
    const sweep = limits.liveSweep;
    const verifiedMerge: MergeProof | undefined = limits.closeout && limits.closeoutMergeFromProvider
      ? { provider: true, merge_commit_sha: expected.merge_commit_sha } : undefined;
    let proof: MergeProof;
    if (live) {
      if (!binding) throw new Error('cleanup worktree is not registered in this clone');
      if (checkoutPath(root) === path) throw new Error('cleanup cannot remove its current worktree');
      assertWorktreeBinding(root, path, expected.branch, limits);
      if (git(path, ['rev-parse', 'HEAD'], limits) !== expected.head_sha) throw new Error('cleanup execution head moved');
    }
    if (live && (sweep || limits.closeout)) {
      const probe = sweep?.processes ?? limits.closeoutProcesses;
      const inspection = inspectRemoval(root, path, sweep?.cwd ?? realpathSync(process.cwd()), limits, {
        target, allowProvider: true, verifiedMerge, requireOwnCommits: !!sweep, env: sweep?.env,
        processes: probe?.(Math.min(limits.deadline ?? Infinity, Date.now() + 5_000)),
      });
      if (limits.closeout) {
        if (inspection.probeError) throw inspection.probeError;
        assertNoBlockedIgnoredEntries(inspection.blockedPaths, limits.closeoutFailClosedOnIgnored);
      }
      proof = requireGreenRemoval(inspection);
    } else {
      assertNoOwner(root, path, limits);
      if (live && git(path, ['status', '--porcelain', '--untracked-files=all'], limits)) throw new Error('cleanup_blocked_dirty_worktree');
      if (sweep || limits.closeout) {
        const checked = branchRemovalProof(root, expected.branch, expected.head_sha, target, limits, true, verifiedMerge);
        if (!checked.proof) throw new Error('cleanup merge is unproven');
        proof = checked.proof;
      } else {
        proof = mergeProof(root, expected.branch, expected.head_sha, target.targetRef, target.target, limits, 3_000);
      }
    }
    if (proof.provider && proof.merge_commit_sha !== expected.merge_commit_sha) throw new Error('cleanup merge commit changed');
    assertCleanupTarget(root, target, limits);
    const result = actuator();
    if (!renamed && path && existsSync(path)) throw new Error('cleanup worktree removal is unproven');
    if (entries(root, limits).some(entry => entry.branch === `refs/heads/${expected.branch}`)) throw new Error('cleanup registration removal is unproven');
    if (git(root, ['for-each-ref', '--format=%(refname)', `refs/heads/${expected.branch}`], limits).split('\n').includes(`refs/heads/${expected.branch}`)) throw new Error('cleanup branch deletion is unproven');
    retireWorktreeIdentity(resolveGitCommonDirectory(root, gitBinary(limits), timeout(limits)), path, limits);
    endWorktreeRecord(common, lifecycle, 'removed');
    return result;
  }, limits);
}

function assertCleanupTarget(root: string, { targetRef, target }: MergeTarget, limits: Limits): void {
  if (git(root, ['rev-parse', `${targetRef}^{commit}`], limits) !== target) throw new Error('cleanup target moved');
}

function deleteCheckedBranch(root: string, expected: ExactWorktreeCleanup, limits: Limits): void {
  const ref = git(root, ['rev-parse', '--symbolic-full-name', expected.target_ref], limits);
  if (!ref.startsWith('refs/')) throw new Error('cleanup target must be a local ref');
  if (process.platform === 'win32') assertWindowsBranchRemoval(root, expected.branch, limits);
  gitExecFileSync(['update-ref', '--stdin'], {
    cwd: root, gitBin: gitBinary(limits), encoding: 'utf8', timeout: timeout(limits), stdio: ['pipe', 'pipe', 'pipe'],
    input: `start\nverify ${ref} ${expected.target_oid}\n${process.platform === 'win32' ? 'option no-deref\n' : ''}delete refs/heads/${expected.branch} ${expected.head_sha}\nprepare\ncommit\n`,
  });
}

function assertWindowsBranchRemoval(root: string, branch: string, limits: Limits): void {
  const ref = `refs/heads/${branch}`;
  git(root, ['check-ref-format', ref], limits);
  if (git(root, ['rev-parse', '--show-ref-format'], limits) !== 'files') throw new Error('Windows cleanup Git ref storage unsupported');
  const common = resolveGitCommonDirectory(root, gitBinary(limits), timeout(limits));
  windowsCleanupOwner(common);
  for (const relative of [ref, `logs/${ref}`, 'packed-refs']) {
    let path = common;
    const parts = relative.split('/');
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      if (!pathExists(path)) break;
      const { stat } = windowsCleanupOwner(path);
      if (!(index === parts.length - 1 ? stat.isFile() : stat.isDirectory())) throw new Error('Windows cleanup Git ref path unsafe');
    }
  }
}

/**
 * Closeout removes visible data without a deadline. Missing entries share its ref transaction.
 * `precondition` runs inside the barrier before any removal; a throw keeps everything.
 */
export function removeExactWorktree(root: string, expected: ExactWorktreeCleanup, limits: Limits = {}, precondition?: () => void): void {
  cleanupExactWorktree(root, expected, () => {
    precondition?.();
    const binding = entries(root, limits).find(entry => entry.branch === `refs/heads/${expected.branch}`);
    if (process.platform === 'win32' && binding) {
      const common = resolveGitCommonDirectory(root, gitBinary(limits), timeout(limits));
      const path = checkoutPath(binding.path);
      const admin = resolve(git(root, ['-C', path, 'rev-parse', '--absolute-git-dir'], limits));
      if (dirname(admin) !== join(common, 'worktrees')) throw new Error('cleanup registration is outside the documented Git layout');
      windowsCleanupOwner(dirname(admin));
      assertWindowsCleanupTree(path, limits.deadline ?? Infinity);
      assertWindowsCleanupTree(admin, limits.deadline ?? Infinity);
      assertWindowsBranchRemoval(root, expected.branch, limits);
    }
    if (binding) git(root, ['worktree', 'remove', binding.path], limits);
    deleteCheckedBranch(root, expected, limits);
  }, limits);
}

interface SweepContext {
  readonly main: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly common: string;
  readonly managedRoot: string;
  readonly managed: (path: string) => boolean;
  readonly limits: Limits & { deadline: number };
  readonly trashDeadline: number;
  readonly options: WorktreeRemovalOptions;
  /** A fresh process inventory; null means occupancy is unknown. */
  readonly processes: (deadline: number) => WorktreeProcess[] | null;
}
function comparablePath(value: string, platform = process.platform): string {
  if (platform !== 'win32') return value;
  let normalized = value.replace(/\//gu, '\\');
  if (/^\\\\\?\\[A-Za-z]:\\/u.test(normalized)) normalized = normalized.slice(4);
  else if (/^\\\\\?\\UNC\\/iu.test(normalized)) normalized = `\\\\${normalized.slice(8)}`;
  while (normalized.length > 3 && normalized.endsWith('\\')) normalized = normalized.slice(0, -1);
  return normalized.toLowerCase();
}

export function protectsCwd(path: string, cwd: string, platform = process.platform): boolean {
  const target = comparablePath(path, platform);
  const current = comparablePath(cwd, platform);
  if (current === target) return true;
  const separator = platform === 'win32' ? '\\' : sep;
  const prefix = target.endsWith(separator) ? target : target + separator;
  return current.startsWith(prefix);
}

export interface WorktreeOccupancyMatchOptions {
  readonly platform?: NodeJS.Platform;
  readonly readTargetAncestry?: (path: string) => WindowsDirectoryAncestry | null;
}

/** Unique occupying PIDs, or null (process_unknown) when occupancy cannot be proved. */
export function worktreeOccupyingPids(
  path: string,
  processes: WorktreeProcess[] | null,
  options: WorktreeOccupancyMatchOptions = {},
): number[] | null {
  if (processes === null) return null;
  const platform = options.platform ?? process.platform;
  const occupying = new Set<number>();
  if (platform !== 'win32') {
    for (const { pid, cwd } of processes) if (protectsCwd(path, cwd, platform)) occupying.add(pid);
    return [...occupying];
  }

  const target = (options.readTargetAncestry ?? readWindowsDirectoryAncestry)(path);
  if (target === null) return null;
  for (const { pid, windowsDirectory: cwd } of processes) {
    if (cwd === undefined) return null;
    if (cwd.ids.includes(target.ids[0])) {
      occupying.add(pid);
      continue;
    }
    // Local volume roots bound the whole ancestry. A redirector can hide parents
    // or report different IDs. A shared identity is needed to compare namespaces,
    // and a share-limited CWD must reach a directory on the target's ancestry.
    if (cwd.volumeRoot && target.volumeRoot) continue;
    if (target.ids.includes(cwd.ids.at(-1)!)) continue;
    if (cwd.volumeRoot && cwd.ids.some(id => target.ids.includes(id))) continue;
    // A share can hide parents. A local volume root and distinct backing
    // serials prove disjointness even when the other ancestry stops at a share.
    if ((target.volumeRoot || cwd.volumeRoot) && target.volumeSerial && cwd.volumeSerial && target.volumeSerial !== cwd.volumeSerial) continue;
    return null;
  }
  return [...occupying];
}

function inspectWorktreeOccupancy(path: string, limits: Limits, processes = worktreeProcesses(Math.min(limits.deadline ?? Infinity, Date.now() + 5_000))): {
  count: number | null; reason: 'process_unknown' | 'process_in_use' | null;
} {
  const pids = worktreeOccupyingPids(path, processes);
  if (pids === null) return { count: null, reason: 'process_unknown' };
  return { count: pids.length, reason: pids.length > 0 ? 'process_in_use' : null };
}

/** Git documents these backpointers. They are read only to fence whole prune,
 * never as a second worktree inventory or to reconstruct a missing value. */
type PruneApproval = Pick<WorktreeTrashReceipt, 'git_directory' | 'git_directory_dev' | 'git_directory_ino'> & { readonly expected: { readonly worktree: string; readonly branch: string } };
function assertPruneMetadata(context: SweepContext, approval?: PruneApproval): Map<string, Omit<PrunedWorktreeIntent, 'worktree' | 'branch' | 'head'>> {
  const proofs = new Map<string, Omit<PrunedWorktreeIntent, 'worktree' | 'branch' | 'head'>>();
  const pending = readPrunedWorktreeIntents(context.common);
  const directory = join(context.common, 'worktrees');
  if (!existsSync(directory)) return proofs;
  assertOwnedTrashDirectory(directory);
  const observed = entries(context.main, context.limits).slice(1);
  const paths = observed.map(entry => checkoutPath(entry.path));
  if (new Set(paths).size !== paths.length) throw new Error('prune has ambiguous Git registrations');
  for (const name of readdirSync(directory)) {
    timeout(context.limits);
    const path = join(directory, name);
    const stat = assertOwnedTrashDirectory(path);
    if (approval?.git_directory === path && stat.dev === approval.git_directory_dev && stat.ino === approval.git_directory_ino) {
      if (process.platform === 'win32') assertWindowsCleanupTree(path, context.limits.deadline ?? Infinity);
      continue;
    }
    const known = pending.find(item => item.git_directory === path && item.git_directory_dev === stat.dev && item.git_directory_ino === stat.ino);
    if (known && !pathExists(known.worktree) && !pathExists(join(path, 'locked'))) {
      if (!context.managed(known.worktree) || protectsCwd(known.worktree, context.cwd)) throw new Error('prune would affect a protected path');
      for (const [name, allowed] of [['gitdir', [join(known.worktree, '.git')]], ['HEAD', [`ref: refs/heads/${known.branch}`, known.head]]] as const) {
        const field = join(path, name);
        if (!pathExists(field)) continue;
        const file = lstatSync(field);
        if (!file.isFile() || file.isSymbolicLink() || !(allowed as readonly string[]).includes(readFileSync(field, 'utf8').trim())) throw new Error('prune has changed Git registration metadata');
      }
      const commonFile = join(path, 'commondir');
      if (pathExists(commonFile)) {
        const file = lstatSync(commonFile);
        if (!file.isFile() || file.isSymbolicLink() || realpathSync(resolve(path, readFileSync(commonFile, 'utf8').trim())) !== context.common) throw new Error('prune has changed Git registration metadata');
      }
      assertNoOwner(context.main, known.worktree, context.limits);
      if (!taskWorktreeRuntimeClosed({ repository_id: context.common, primary_root: context.main, execution_root: known.worktree })) throw new Error('missing runtime is open');
      continue;
    }
    const backpointer = join(path, 'gitdir');
    let link;
    try { link = lstatSync(backpointer); }
    catch { throw new Error('prune has unknown Git registration metadata'); }
    if (!link.isFile() || link.isSymbolicLink()) throw new Error('prune has unsafe Git registration metadata');
    const value = readFileSync(backpointer, 'utf8').trim();
    if (!isAbsolute(value) || basename(value) !== '.git' || !paths.includes(checkoutPath(dirname(value)))) throw new Error('prune has unknown Git registration metadata');
    // Only POSIX records standalone prune intents. Windows requires an existing receipt.
    if (typeof stat.ino === 'number') proofs.set(checkoutPath(dirname(value)), { git_directory: path, git_directory_dev: stat.dev, git_directory_ino: stat.ino });
  }
  return proofs;
}

/** Git has no registration-only remove option. Prune cannot traverse an old path reoccupied by another user. */
function assertPruneScope(context: SweepContext, approval?: PruneApproval) {
  const { main, cwd, common, managed, limits } = context;
  const proofs = assertPruneMetadata(context, approval);
  const missing = entries(main, limits).filter(item => item.prunable && !item.locked);
  for (const item of missing) {
    const path = checkoutPath(item.path);
    if (process.platform === 'win32' && path !== approval?.expected.worktree) throw new Error('Windows cleanup cannot prune a worktree without an approval receipt');
    if (!managed(path) || protectsCwd(path, cwd)) throw new Error('prune would affect a protected path');
    const branch = item.branch?.replace(/^refs\/heads\//, '') ?? (approval?.expected.worktree === path ? approval.expected.branch : null);
    if (!branch) throw new Error('missing branch ownership');
    if (path !== approval?.expected.worktree) assertNoOwner(main, path, limits);
    if (!taskWorktreeRuntimeClosed({ repository_id: common, primary_root: main, execution_root: path })) throw new Error('missing runtime is open');
  }
  return { missing, proofs };
}
function pruneManagedWorktrees(context: SweepContext, approval?: PruneApproval): number {
  const { missing, proofs } = assertPruneScope(context, approval);
  const pending = readPrunedWorktreeIntents(context.common);
  for (const entry of missing) {
    const worktree = checkoutPath(entry.path);
    if (pathExists(worktree) || worktree === approval?.expected.worktree || !entry.branch?.startsWith('refs/heads/') || !entry.head) continue;
    const proof = proofs.get(worktree);
    if (!proof) { if (pending.some(item => item.worktree === worktree)) continue; throw new Error('missing registration identity is unavailable'); }
    const intent = { worktree, branch: entry.branch.slice('refs/heads/'.length), head: entry.head, ...proof };
    if (!pending.some(item => prunedIntentKey(item) === prunedIntentKey(intent))) pending.push(intent);
  }
  if (pending.length) {
    writePrunedWorktreeIntents(context.common, pending);
    context.options.afterRemovalStep?.('prune-intent', context.common);
  }
  git(context.main, ['worktree', 'prune', '--expire', 'now'], context.limits);
  context.options.afterRemovalStep?.('pruned-registrations', context.common);
  return missing.length;
}

/** The receipt covers one Git admin directory. Leave registrations without that approval in place. */
function removeWindowsSweepRegistration(context: SweepContext, receipt: WorktreeTrashReceipt): void {
  const directory = receipt.git_directory;
  if (!pathExists(directory)) return;
  windowsCleanupOwner(dirname(directory));
  const stat = assertOwnedTrashDirectory(directory);
  if (stat.dev !== receipt.git_directory_dev || stat.ino !== receipt.git_directory_ino
    || pathExists(join(directory, 'locked'))) throw new Error('cleanup registration changed');
  // Recovery can resume a partial deletion. Any metadata still present must
  // bind this checkout, branch and clone.
  const field = (name: string) => {
    const path = join(directory, name);
    return pathExists(path) ? readWindowsCleanupFile(path, false).trim() : null;
  };
  const backpointer = field('gitdir'), head = field('HEAD'), common = field('commondir');
  const gitfile = backpointer === null ? null : resolve(directory, backpointer);
  if ((gitfile !== null && (basename(gitfile) !== '.git' || checkoutPath(dirname(gitfile)) !== receipt.expected.worktree))
    || (common !== null && realpathSync(resolve(directory, common)) !== context.common)
    || (head !== null && git(context.main, ['symbolic-ref', '--quiet', `worktrees/${basename(directory)}/HEAD`], context.limits)
      !== `refs/heads/${receipt.expected.branch}`)) throw new Error('cleanup registration metadata changed');
  if (pathExists(join(receipt.expected.worktree, '.git'))) throw new Error('cleanup registration points to a live checkout');
  if (!taskWorktreeRuntimeClosed({ repository_id: context.common, primary_root: context.main, execution_root: receipt.expected.worktree })) throw new Error('missing runtime is open');
  removeWindowsCleanupPath(directory, stat, context.limits.deadline);
}
function assertTrashIsUnregistered(context: SweepContext, directory: string): void {
  if (protectsCwd(directory, context.cwd)) throw new Error('session cwd is in trash');
  if (entries(context.main, context.limits).some(entry => protectsCwd(directory, checkoutPath(entry.path)))) throw new Error('trash is still registered by this clone');
}
function branchExists(context: SweepContext, branch: string): boolean {
  const ref = `refs/heads/${branch}`;
  return git(context.main, ['for-each-ref', '--format=%(refname)', ref], context.limits).split('\n').includes(ref);
}

export function assertBranchHasCommits(root: string, branch: string, limits: Limits): void {
  const ref = `refs/heads/${branch}`;
  let history;
  try {
    git(root, ['reflog', 'exists', ref], limits);
    history = git(root, ['reflog', 'show', '--format=%gs', ref], limits);
  } catch { throw new Error('branch reflog is unavailable'); }
  if (!history.split('\n').some(message => /^(?:commit(?: \(amend\)| \(merge\)| \(initial\))?|cherry-pick|revert|rebase(?: -i)? \(pick\))(?::|$)/.test(message))) throw new Error('branch has no commits of its own');
}
function pathExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
export function assertNoSubmodules(context: { readonly main: string; readonly limits: Limits }, path: string): void {
  const directory = git(context.main, ['-C', path, 'rev-parse', '--absolute-git-dir'], context.limits);
  if (pathExists(join(path, '.gitmodules')) || pathExists(join(directory, 'modules'))
    || /(?:^|\0)160000 /u.test(git(path, ['ls-files', '--stage', '-z'], context.limits))) throw new Error('submodules present');
}

/**
 * Both the first attempt and recovery execute through the exact cleanup barrier.
 * A first attempt runs the full shared predicate with a fresh process inventory
 * inside the barrier, then the caller's `verify`, before any trash receipt
 * exists; a throw keeps everything.
 */
function commitSweepRemoval(context: SweepContext, expected: ExactWorktreeCleanup, pending?: WorktreeTrashReceipt, verify?: () => void): WorktreeTrashReceipt {
  let receipt = pending;
  const payloadExists = receipt && existsSync(trashPayload(receipt));
  const binding = entries(context.main, context.limits).find(entry => entry.branch === `refs/heads/${expected.branch}`);
  const snapshot = pending ? { ...expected, target_oid: git(context.main, ['rev-parse', `${expected.target_ref}^{commit}`], context.limits) } : expected;
  const identity = payloadExists && !binding ? { ...snapshot, worktree: '' } : snapshot;
  cleanupExactWorktree(context.main, identity, () => {
    if (!pending) verify?.();
    if (receipt) assertTrashIsUnregistered(context, receipt.directory);
    // Windows removes the receipt's exact registration. Git's whole prune
    // requires approval for every missing checkout it can affect.
    if (process.platform !== 'win32') assertPruneScope(context, receipt);
    if (pending && !payloadExists) {
      assertBranchHasCommits(context.main, expected.branch, context.limits);
      assertNoSubmodules(context, expected.worktree);
    }
    if (!receipt) {
      const gitDirectory = resolve(git(context.main, ['-C', expected.worktree, 'rev-parse', '--absolute-git-dir'], context.limits));
      if (process.platform === 'win32') {
        if (dirname(gitDirectory) !== join(context.common, 'worktrees')) throw new Error('cleanup registration is outside the documented Git layout');
        windowsCleanupOwner(dirname(gitDirectory));
        assertWindowsCleanupTree(gitDirectory, context.limits.deadline ?? Infinity);
        assertWindowsBranchRemoval(context.main, expected.branch, context.limits);
      }
      receipt = prepareWorktreeTrash(context.common, context.managedRoot, expected, gitDirectory);
      context.options.afterRemovalStep?.('intent', receipt.directory);
    }
    if (!existsSync(trashPayload(receipt))) {
      timeout(context.limits);
      renameWorktreeToTrash(receipt, context.limits.deadline);
      context.options.afterRemovalStep?.('renamed', receipt.directory);
    }
    if (process.platform === 'win32') removeWindowsSweepRegistration(context, receipt);
    else pruneManagedWorktrees(context, receipt);
    if (entries(context.main, context.limits).some(entry => checkoutPath(entry.path) === expected.worktree)) throw new Error('cleanup registration removal is unproven');
    context.options.afterRemovalStep?.('unregistered', receipt.directory);
    deleteCheckedBranch(context.main, snapshot, context.limits);
    context.options.afterRemovalStep?.('branch-deleted', receipt.directory);
  }, { ...context.limits, liveSweep: context }, payloadExists ? pending : undefined);
  return receipt!;
}
function trashLifecycle(common: string, receipt: WorktreeTrashReceipt) {
  if (!receipt.worktree_record_id) return null;
  const record = readWorktreeRecordById(common, receipt.worktree_record_id, 'cleanup');
  if (!record || record.path !== receipt.expected.worktree) throw new Error('trash lifecycle record changed');
  return record;
}

function resumeSweepTrashAttempt(context: SweepContext, directory: string): 'resumed' | 'unused approval discarded' {
  let unused = false;
  const approved = withWorktreeTopologyLock(context.main, () => {
    assertTrashIsUnregistered(context, directory);
    const receipt = readWorktreeTrash(context.common, context.managedRoot, directory);
    if (!receipt) deleteUnpublishedTrash(directory, context.limits.deadline);
    else if (!context.managed(receipt.expected.worktree)) throw new Error('trash source is outside the managed pattern');
    else if (!pathExists(trashPayload(receipt)) && pathExists(receipt.expected.worktree)) {
      // An approval that never renamed its source must not authorize a later
      // first rename: the live source re-enters fresh selection under the full green predicate.
      discardWorktreeTrashApproval(receipt, context.limits.deadline);
      unused = true;
    }
    return receipt;
  }, context.limits);
  if (unused) return 'unused approval discarded';
  if (!approved) return 'resumed';
  if (branchExists(context, approved.expected.branch)) commitSweepRemoval(context, approved.expected, approved);
  withWorktreeTopologyLock(context.main, () => {
    assertTrashIsUnregistered(context, directory);
    assertNoOwner(context.main, approved.expected.worktree, context.limits);
    if (branchExists(context, approved.expected.branch)) throw new Error('trash branch deletion is unproven');
    if (entries(context.main, context.limits).some(entry => checkoutPath(entry.path) === approved.expected.worktree)) throw new Error('trash source is still registered');
    retireWorktreeIdentity(context.common, approved.expected.worktree, context.limits);
    // Re-read immutable identity after the lock boundary. Partly deleted data needs no new Git status check.
    const current = readWorktreeTrash(context.common, context.managedRoot, directory);
    if (!current) throw new Error('trash approval disappeared');
    endWorktreeRecord(context.common, trashLifecycle(context.common, current), 'removed');
    deleteWorktreeTrash(current, context.trashDeadline, context.options);
  }, context.limits);
  return 'resumed';
}

function resumeSweepTrash(context: SweepContext, directory: string): 'resumed' | 'unused approval discarded' | 'approval discarded' {
  try { return resumeSweepTrashAttempt(context, directory); }
  catch (error) {
    if (pathExists(join(directory, 'worktree'))) throw error;
    let discarded = false;
    withWorktreeTopologyLock(context.main, () => {
      const receipt = readWorktreeTrash(context.common, context.managedRoot, directory);
      if (receipt && !pathExists(trashPayload(receipt))) {
        discardWorktreeTrashApproval(receipt, context.limits.deadline);
        discarded = true;
      }
    }, context.limits);
    if (discarded) return 'approval discarded';
    throw error;
  }
}

/** The policy merge-back target that every worktree merge proof binds. */
export function mergeBackTarget(main: string, limits: Limits = {}): MergeTarget {
  const policy = readWorkflowPolicyDocument(main);
  const strategy = policy.rootIsObject ? policyValue(policy, 'worktree_strategy') : POLICY_ABSENT;
  const mergeBack = isPolicyObject(strategy) ? policyValue(policy, 'worktree_strategy.merge_back') : POLICY_ABSENT;
  const target = isPolicyObject(mergeBack) ? policyValue(policy, 'worktree_strategy.merge_back.target') : POLICY_ABSENT;
  const configured = target === POLICY_ABSENT || target === null ? 'main' : target;
  if (typeof configured !== 'string' || !configured || configured.startsWith('-')) throw new Error('integration target is invalid');
  const targetRef = configured.startsWith('refs/') || configured.includes('/') ? configured : `refs/remotes/origin/${configured}`;
  try { return { targetRef, target: git(main, ['rev-parse', '--verify', `${targetRef}^{commit}`], limits) }; }
  catch { throw new Error(`local integration target is unavailable: ${targetRef}`); }
}

/** Shared, read-only selection predicate. The actuator still rechecks under the topology lock. */
export function inspectWorktree(root: string, path: string, callerCwd: string | null, options: {
  env?: NodeJS.ProcessEnv; deadline?: number; processes?: WorktreeProcess[] | null; ghBin?: string;
} = {}): WorktreeInspection {
  const limits: Limits = { deadline: options.deadline ?? Date.now() + 10_000, gitBin: configuredGitBinary(options.env), ghBin: options.ghBin };
  const { view, selfMarker } = inspectRemoval(root, path, callerCwd, limits, { ...options, requireOwnCommits: true, allowProvider: options.ghBin !== undefined });
  if (view.judgment !== 'green' && selfMarker) view.reasons.push('owner');
  return view;
}

function inspectRemoval(root: string, path: string, callerCwd: string | null, limits: Limits, options: LiveRemovalOptions): {
  view: WorktreeInspection; proof: MergeProof | null; blockedPaths: string[]; probeError?: Error; branchError?: Error; selfMarker: boolean;
} {
  const reasons: WorktreeReason[] = [];
  const result: WorktreeInspection = { judgment: 'yellow', reasons, process_count: null, dirty_files: null, ignored_entries: null, unpushed_commits: null, merge: 'unknown' };
  let proof: MergeProof | null = null;
  let blockedPaths: string[] = [];
  let probeError: Error | undefined;
  let branchError: Error | undefined;
  let inUse = false;
  let selfMarker = false;
  const reject = (reason: WorktreeReason, action: () => void): Error | undefined => {
    try { action(); } catch (error) {
      reasons.push(reason);
      return error instanceof Error ? error : new Error(String(error));
    }
  };
  try {
    const topology = entries(root, limits);
    const main = checkoutPath(topology[0]!.path);
    path = checkoutPath(path);
    const common = resolveGitCommonDirectory(main, gitBinary(limits), timeout(limits));
    const entry = topology.find(item => checkoutPath(item.path) === path);
    if (path === main) reasons.push('primary');
    if (callerCwd !== null && protectsCwd(path, callerCwd)) { reasons.push('session_cwd'); inUse = true; }
    const occupancy = inspectWorktreeOccupancy(path, limits, options.processes);
    result.process_count = occupancy.count;
    if (occupancy.reason) reasons.push(occupancy.reason);
    if (occupancy.reason === 'process_in_use') inUse = true;
    try {
      if (!taskWorktreeRuntimeClosed({ repository_id: common, primary_root: main, execution_root: path })) { reasons.push('runtime_open'); inUse = true; }
    } catch { reasons.push('runtime_unknown'); }
    if (options.requireOwnCommits && !isManagedWorktreePath(path, managedWorktreeRoot(options.env), basename(main))) reasons.push('outside_managed_root');
    if (!entry) reasons.push('unregistered');
    if (!existsSync(path)) reasons.push('missing');
    if (entry?.locked) reasons.push('locked');
    reject('owner', () => { selfMarker = assertNoOwner(main, path, limits, true); });
    if (entry && existsSync(path)) {
      probeError = reject('probe_failed', () => {
        // A read-only judgment: no index refresh, so no index.lock in the inspected worktree.
        const status = git(path, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignore-submodules=none'], limits);
        // Rename records have a second NUL field containing the old name.
        result.dirty_files = status.split('\0').filter(line => /^[12u?] /u.test(line)).length;
        if (result.dirty_files > 0) reasons.push('dirty');
        const ignored = inspectIgnoredWorktreeEntries(path, limits);
        result.ignored_entries = ignored.count;
        blockedPaths = ignored.blockedPaths;
        if (blockedPaths.length > 0) reasons.push('ignored_data');
      });
      reject('submodules', () => assertNoSubmodules({ main, limits }, path));
    }
    if (entry?.head && entry.branch?.startsWith('refs/heads/')) {
      const branch = entry.branch.slice('refs/heads/'.length);
      if (options.requireOwnCommits) branchError = reject('no_own_commits', () => assertBranchHasCommits(main, branch, limits));
      reject('merge_unproven', () => {
        const target = options.target ?? mergeBackTarget(main, limits);
        const checked = branchRemovalProof(main, branch, entry.head!, target, limits,
          options.allowProvider === true && reasons.length === 0, options.verifiedMerge);
        result.merge = checked.merge;
        result.unpushed_commits = checked.unpushed;
        proof = checked.proof;
        if (checked.unpushed > 0) reasons.push('unpushed');
        if (checked.merge === 'unmerged') reasons.push('merge_unproven');
      });
    } else if (entry?.head && entry.detached) {
      result.merge = 'unmerged';
      reject('merge_unproven', () => {
        const { target } = options.target ?? mergeBackTarget(main, limits);
        git(main, ['merge-base', '--is-ancestor', entry.head!, target], limits);
        result.merge = 'ancestor';
        result.unpushed_commits = 0;
        proof = { provider: false, merge_commit_sha: target };
      });
    } else reasons.push('no_branch');
  } catch { reasons.push('probe_failed'); }
  if (inUse) result.judgment = 'red';
  else if (proof && reasons.length === 0) result.judgment = 'green';
  return { view: result, proof, blockedPaths, probeError, branchError, selfMarker };
}

/** Release a closed workspace's own ignored marker under the same removal proof. */
export function releaseClosedWorktreeMarker(root: string, path: string, gitBin = configuredGitBinary(),
  processes: (deadline: number) => WorktreeProcess[] | null = worktreeProcesses, closeoutFailClosedOnIgnored = false): void {
  const limits: Limits = { gitBin, deadline: Date.now() + 5_000, ...(closeoutFailClosedOnIgnored ? { closeoutFailClosedOnIgnored: true } : {}) };
  try {
    if (checkoutPath(path) !== path || !isSelfMarker(path)) return;
    withWorktreeTopologyLock(root, () => {
      const { view } = inspectRemoval(root, path, realpathSync(process.cwd()), limits, { allowProvider: true, processes: processes(limits.deadline!) });
      if (view.judgment !== 'green') return;
      // A tracked marker is repository content, even when its bytes match the checkout path.
      git(path, ['check-ignore', '--quiet', '--', ACTIVE_WORKTREE_MARKER], limits);
      if (isSelfMarker(path)) unlinkSync(join(path, ACTIVE_WORKTREE_MARKER));
    }, limits);
  } catch { /* A marker with uncertain proof stays in place for a later cleanup. */ }
}

function createSweepContext(root: string, callerCwd: string, env: NodeJS.ProcessEnv, limits: SweepContext['limits'], trashDeadline: number, options: WorktreeRemovalOptions,
  processes: SweepContext['processes']): SweepContext | null {
  const primary = entries(root, limits)[0];
  if (!primary) return null;
  const main = checkoutPath(primary.path);
  const cwd = realpathSync(callerCwd);
  const managedRoot = managedWorktreeRoot(env);
  const managed = (path: string) => isManagedWorktreePath(path, managedRoot, basename(main));
  const common = resolveGitCommonDirectory(main, gitBinary(limits), timeout(limits));
  return { main, cwd, env, common, managedRoot, managed, limits, trashDeadline, options, processes };
}

/**
 * One planned sweep step. `path` is the checkout path, or the trash directory for
 * `resume` and `discard_approval`. `registration` is the Git admin directory and
 * its inode. `resume` finishes an earlier removal whose receipt is already on disk.
 * `prune` drops the registration of a missing checkout, and `cleanup_pruned`
 * finishes an earlier prune; both delete the branch only when its merge is proven.
 */
export interface WorktreeSweepPlanItem {
  readonly action: 'resume' | 'discard_approval' | 'cleanup_pruned' | 'prune' | 'remove' | 'keep';
  readonly path: string;
  readonly branch?: string;
  readonly head?: string;
  readonly registration?: string;
  readonly reason?: string;
}
export interface WorktreeSweepPlan {
  /** The merge-back target OID that the `remove`, `prune` and `cleanup_pruned` steps are judged against. */
  readonly target_oid: string | null;
  readonly items: readonly WorktreeSweepPlanItem[];
}

const isBoundSweepStep = (step: WorktreeSweepPlanItem): boolean => step.action !== 'keep'
  && (step.action !== 'remove' || !!step.registration);

/** The part of a plan that binds a run. A live removal requires a Git registration identity. */
export function boundSweepSteps(plan: WorktreeSweepPlan | null): { readonly target_oid: string | null; readonly steps: readonly WorktreeSweepPlanItem[] } {
  const steps = (plan?.items ?? []).filter(isBoundSweepStep)
    .map(({ action, path, branch, head, registration }) => ({ action, path, branch, head, registration }));
  return { target_oid: steps.length ? plan!.target_oid : null, steps };
}

const NOT_IN_PREVIEW = 'not in the preview';
type SweepApproval = { readonly target_oid: string | null; readonly allows: (step: WorktreeSweepPlanItem) => boolean };
const stepKey = (step: WorktreeSweepPlanItem) => JSON.stringify([step.action, step.path, step.branch ?? null, step.head ?? null, step.registration ?? null]);
function sweepApproval(plan: WorktreeSweepPlan): SweepApproval {
  const bound = boundSweepSteps(plan);
  const keys = new Set(bound.steps.map(stepKey));
  return { target_oid: bound.target_oid, allows: step => isBoundSweepStep(step) && keys.has(stepKey(step)) };
}

const registrationId = (directory: string, stat: Pick<CleanupStat, 'dev' | 'ino'>) => `${directory}@${stat.dev}:${stat.ino}`;
/** Git admin directories keyed by the checkout path that their `gitdir` backpointer names. Read only. */
function registrations(common: string): Map<string, string> {
  const directory = join(common, 'worktrees');
  const found = new Map<string, string>();
  if (!pathExists(directory)) return found;
  for (const name of readdirSync(directory)) {
    const admin = join(directory, name), pointer = join(admin, 'gitdir');
    const stat = process.platform === 'win32' ? windowsCleanupStat(admin) : lstatSync(admin);
    if (!stat.isDirectory() || !Number.isSafeInteger(stat.dev) || !validCleanupInode(stat.ino) || (typeof stat.ino === 'number' && stat.ino <= 0)
      || !pathExists(pointer) || !lstatSync(pointer).isFile()) continue;
    const value = readFileSync(pointer, 'utf8').trim();
    if (basename(value) !== '.git') continue;
    const path = dirname(resolve(admin, value));
    // Two registrations claiming one checkout cannot identify its incarnation.
    found.set(path, found.has(path) ? '' : registrationId(admin, stat));
  }
  return found;
}
function trashStep(context: SweepContext, directory: string): WorktreeSweepPlanItem {
  const receipt = readWorktreeTrash(context.common, context.managedRoot, directory);
  if (!receipt) return { action: 'resume', path: directory };
  const unused = !pathExists(trashPayload(receipt)) && pathExists(receipt.expected.worktree);
  return { action: unused ? 'discard_approval' : 'resume', path: directory, branch: receipt.expected.branch, head: receipt.expected.head_sha,
    registration: registrationId(receipt.git_directory, { dev: receipt.git_directory_dev, ino: receipt.git_directory_ino }) };
}
function intentStep(intent: PrunedWorktreeIntent): WorktreeSweepPlanItem {
  return { action: 'cleanup_pruned', path: intent.worktree, branch: intent.branch, head: intent.head,
    registration: registrationId(intent.git_directory, { dev: intent.git_directory_dev, ino: intent.git_directory_ino }) };
}
/** A `prune` step approves the cleanup of the intent that its prune records. */
const intentApproved = (approval: SweepApproval, intent: PrunedWorktreeIntent) => {
  const step = intentStep(intent);
  return approval.allows(step) || approval.allows({ ...step, action: 'prune' });
};
function liveStep(action: 'prune' | 'remove', entry: ReturnType<typeof entries>[number], registered: Map<string, string>): WorktreeSweepPlanItem {
  return { action, path: checkoutPath(entry.path), branch: entry.branch?.replace(/^refs\/heads\//, ''), head: entry.head ?? undefined,
    registration: registered.get(entry.path) || undefined };
}
/**
 * Git prune drops every missing registration of the clone. Returns the first
 * blocking registration path that `approval` does not cover, or null when the
 * whole prune scope is approved.
 */
function pruneScopeBlocker(
  context: SweepContext,
  approval: SweepApproval,
  observed?: {
    readonly topology: ReturnType<typeof entries>;
    readonly intents: readonly PrunedWorktreeIntent[];
    readonly registered: Map<string, string>;
  },
): string | null {
  const registered = observed?.registered ?? registrations(context.common);
  const topology = observed?.topology ?? entries(context.main, context.limits);
  for (const item of topology) {
    if (!item.prunable || item.locked) continue;
    const step = liveStep('prune', item, registered);
    if (!approval.allows(step)) return step.path;
  }
  const intents = observed?.intents ?? readPrunedWorktreeIntents(context.common);
  for (const intent of intents) {
    if (pathExists(intent.git_directory) && !intentApproved(approval, intent)) return intent.worktree;
  }
  return null;
}

/** Git prune drops every missing registration of the clone. An approved run prunes only when each one is a planned step. */
function pruneScopeApproved(context: SweepContext, approval: SweepApproval): boolean {
  return pruneScopeBlocker(context, approval) === null;
}

/** Recovery precedes live selection, so an interrupted registration is not mistaken for reboot loss. */
function recoverSweepTrash(context: SweepContext, notes: string[], approval?: SweepApproval): { readonly resumed: number; readonly blocked: boolean; readonly ignored: boolean; readonly deferred: number } {
  const trash = worktreeTrashNames(context.common, context.managedRoot);
  let blocked = false, ignored = false, resumed = 0;
  for (const directory of trash.slice(0, 8)) {
    try { assertOwnedTrashDirectory(directory); }
    catch (error) { ignored = true; notes.push(`${directory}: ignored; ${error instanceof Error ? error.message : String(error)}`); continue; }
    try {
      timeout(context.limits);
      if (approval && !approval.allows(trashStep(context, directory))) throw new Error(NOT_IN_PREVIEW);
      const outcome = resumeSweepTrash(context, directory);
      if (outcome === 'resumed') resumed++;
      notes.push(`${directory}: ${outcome === 'unused approval discarded' ? 'unused approval discarded; source kept for fresh selection' : outcome}`);
    }
    catch (error) {
      if (error instanceof WorktreeTrashBudgetReached) notes.push(`${directory}: pending; ${error.message}`);
      else { blocked = true; notes.push(`${directory}: kept; ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`); }
    }
  }
  return { resumed, blocked: blocked || trash.length > 8, ignored, deferred: Math.max(0, trash.length - 8) };
}

/** The shared green predicate refused a removal. The message keeps the sweep's report wording. */
export class WorktreeNotGreenError extends Error {
  constructor(readonly reasons: readonly WorktreeReason[], branchError?: Error) {
    const messages: Partial<Record<WorktreeReason, string>> = { dirty: 'cleanup_blocked_dirty_worktree', merge_unproven: 'cleanup merge is unproven',
      submodules: 'submodules present', owner: 'cleanup has an active-worktree marker reference', session_cwd: 'session cwd', runtime_open: 'runtime is open' };
    if (branchError) messages.no_own_commits = branchError.message;
    super(reasons.map(reason => messages[reason] ?? reason).join(', '));
    this.name = 'WorktreeNotGreenError';
  }
}

function requireGreenRemoval(inspection: ReturnType<typeof inspectRemoval>): MergeProof {
  if (inspection.view.judgment !== 'green' || !inspection.proof) throw new WorktreeNotGreenError(inspection.view.reasons, inspection.branchError);
  return inspection.proof;
}

/** Recheck the bound branch and the fresh removal proof under the topology lock before creating a receipt. */
function removeGreenWorktree(context: SweepContext, input: {
  readonly path: string; readonly branch: string; readonly head: string; readonly targetRef: string; readonly target: string;
  readonly processes: WorktreeProcess[] | null; readonly verify?: () => void;
}): WorktreeTrashReceipt {
  const { main, limits } = context;
  const target = { targetRef: input.targetRef, target: input.target };
  const proof = requireGreenRemoval(inspectRemoval(main, input.path, context.cwd, limits, {
    env: context.env, target, processes: input.processes, requireOwnCommits: true, allowProvider: true,
  }));
  return commitSweepRemoval(context, { worktree: input.path, branch: input.branch, head_sha: input.head, target_ref: input.targetRef, target_oid: input.target,
    merge_commit_sha: proof.merge_commit_sha }, undefined, input.verify);
}

export interface GreenWorktreeRemoval {
  /** Canonical checkout path of a registered linked worktree of this clone. */
  readonly path: string;
  /** Runs inside the topology barrier after the shared predicate and before the trash receipt. A throw keeps the worktree. */
  readonly verify: () => void;
}
export type GreenWorktreeRemovalResult =
  | { readonly removed: true }
  /** `started` is true once a removal step begins, including a Git checkout-only removal. */
  | { readonly removed: false; readonly started: boolean; readonly error: unknown };

/**
 * Remove selected green worktrees of one clone through the sweep's recovery,
 * predicate and barrier. Recovery that the sweep would stop on stops this too.
 * Remote branches are never touched.
 */
export function removeGreenWorktrees(root: string, callerCwd: string, env: NodeJS.ProcessEnv, targets: readonly GreenWorktreeRemoval[],
  options: { readonly deadline: number; readonly ghBin?: string; readonly processes: (deadline: number) => WorktreeProcess[] | null }): { readonly recovery_blocked: boolean; readonly results: readonly GreenWorktreeRemovalResult[] } {
  const limits = { deadline: options.deadline, gitBin: configuredGitBinary(env), ghBin: options.ghBin };
  let started = false;
  const context = createSweepContext(root, callerCwd, env, limits, Date.now() + Math.floor(Math.max(0, options.deadline - Date.now()) / 2),
    { afterRemovalStep: () => { started = true; } }, options.processes);
  if (!context) throw new Error('worktree topology is empty');
  if (recoverSweepTrash(context, []).blocked) return { recovery_blocked: true, results: [] };
  const { targetRef, target } = mergeBackTarget(context.main, limits);
  const results: GreenWorktreeRemovalResult[] = [];
  for (const item of targets) {
    started = false;
    try {
      timeout(limits);
      const entry = entries(context.main, limits).find(row => checkoutPath(row.path) === item.path);
      if (!entry?.head) throw new Error('worktree registration changed');
      if (entry.detached && !entry.branch) {
        removeDetachedWorktree(context, item.path, entry.head, { targetRef, target }, item.verify, () => { started = true; });
        results.push({ removed: true });
        continue;
      }
      if (!entry.branch?.startsWith('refs/heads/')) throw new Error('worktree registration changed');
      const receipt = removeGreenWorktree(context, { path: item.path, branch: entry.branch.slice('refs/heads/'.length), head: entry.head, targetRef, target,
        processes: options.processes(Math.min(options.deadline, Date.now() + 5_000)), verify: item.verify });
      results.push({ removed: true });
      // A payload left after the half budget is resumed by the next sweep.
      try { resumeSweepTrash(context, receipt.directory); } catch { /* pending trash is not an item failure */ }
    } catch (error) { results.push({ removed: false, started, error }); }
  }
  return { recovery_blocked: false, results };
}

function selectMissingWorktree(context: SweepContext, entry: ReturnType<typeof entries>[number], ignoredTrash: boolean): string {
  if (process.platform === 'win32') throw new Error('Windows cleanup cannot prune a worktree without an approval receipt');
  const { main, cwd, common, limits } = context;
  const path = checkoutPath(entry.path);
  if (path === main || protectsCwd(path, cwd)) throw new Error('session cwd');
  if (entry.locked) throw new Error('locked');
  if (!entry.branch?.startsWith('refs/heads/') || !entry.head) throw new Error('no local branch');
  const branch = entry.branch.slice('refs/heads/'.length);
  assertNoOwner(main, path, limits);
  assertBranchHasCommits(main, branch, limits);
  if (!taskWorktreeRuntimeClosed({ repository_id: common, primary_root: main, execution_root: path })) throw new Error('runtime is open');
  if (ignoredTrash) throw new Error('missing entry retained while trash ownership is unknown');
  return branch;
}

/** Detached removal has no ref transaction and Git removes only this registration. */
function removeDetachedWorktree(context: SweepContext, path: string, head: string, target: MergeTarget, verify?: () => void, onRemoval?: () => void): void {
  const { main, cwd, common, limits } = context;
  withWorktreeTopologyLock(main, () => {
    assertCleanupTarget(main, target, limits);
    const entry = entries(main, limits).find(item => checkoutPath(item.path) === path);
    if (!entry?.detached || entry.branch || entry.head !== head
      || resolveGitCommonDirectory(path, gitBinary(limits), timeout(limits)) !== common
      || git(path, ['rev-parse', 'HEAD'], limits) !== head) throw new Error('detached worktree binding changed');
    requireGreenRemoval(inspectRemoval(main, path, cwd, limits, {
      target, env: context.env, requireOwnCommits: true,
      processes: context.processes(Math.min(limits.deadline, Date.now() + 5_000)),
    }));
    verify?.();
    assertCleanupTarget(main, target, limits);
    const lifecycle = readWorktreeRecord(common, path, 'cleanup');
    onRemoval?.();
    git(main, ['worktree', 'remove', path], limits);
    if (existsSync(path) || entries(main, limits).some(item => checkoutPath(item.path) === path)) throw new Error('cleanup worktree removal is unproven');
    retireWorktreeIdentity(common, path, limits);
    endWorktreeRecord(common, lifecycle, 'removed');
  }, limits);
}

const reasonOf = (error: unknown) => error instanceof Error ? error.message.split('\n')[0]! : String(error);

/**
 * The read-only form of `sweepManagedWorktrees`: the same inputs, checks and
 * green predicate, without the topology lock, the provider merge query or any
 * repository writes. Git puts temporary merge objects in a private directory.
 * Provider-only live checkouts are kept and do not bind an approved apply.
 * Null means there is nothing to inspect. Apply can take a subset of the steps.
 */
export function planManagedWorktreeSweep(root: string, callerCwd: string, env: NodeJS.ProcessEnv = process.env, options: { readonly deadlineMs?: number } = {}): WorktreeSweepPlan | null {
  const limits = { deadline: Date.now() + (options.deadlineMs ?? 2_000), gitBin: configuredGitBinary(env) };
  const context = createSweepContext(root, callerCwd, env, limits, limits.deadline, {}, deadline => worktreeProcesses(deadline));
  if (!context) return null;
  const { main, common, managed } = context;
  const items: WorktreeSweepPlanItem[] = [];
  let ignoredTrash = false;
  for (const directory of worktreeTrashNames(common, context.managedRoot)) {
    try {
      assertOwnedTrashDirectory(directory);
    } catch (error) {
      ignoredTrash = true;
      items.push({ action: 'keep', path: directory, reason: reasonOf(error) });
      continue;
    }
    try { items.push(trashStep(context, directory)); }
    catch (error) { items.push({ action: 'keep', path: directory, reason: reasonOf(error) }); }
  }
  const topology = entries(main, limits);
  const live = topology.slice(1).filter(entry => managed(checkoutPath(entry.path)));
  const intents = readPrunedWorktreeIntents(common);
  if (!live.length && !intents.length) return items.length ? { target_oid: null, items } : null;
  const target = mergeBackTarget(main, limits);
  const pendingAdminIntents = new Set<string>();
  for (const intent of intents) {
    const step = intentStep(intent);
    if (ignoredTrash) items.push({ ...step, action: 'keep', reason: 'missing entry retained while trash ownership is unknown' });
    else if (!managed(intent.worktree) || protectsCwd(intent.worktree, context.cwd)) items.push({ ...step, action: 'keep', reason: 'pruned intent is outside the managed scope' });
    else if (pathExists(intent.worktree)) items.push({ ...step, action: 'keep', reason: 'pruned worktree path or registration reappeared' });
    else {
      if (pathExists(intent.git_directory)) pendingAdminIntents.add(stepKey(step));
      items.push(step);
    }
  }
  const registered = registrations(common);
  if (live.length) {
    const processes = worktreeProcesses(limits.deadline);
    withPreviewMergeObjects(main, limits, previewLimits => {
      for (const entry of live) {
        const path = checkoutPath(entry.path);
        try {
          if (!existsSync(path)) {
            selectMissingWorktree(context, entry, ignoredTrash);
            items.push(liveStep('prune', entry, registered));
            continue;
          }
          const step = liveStep('remove', entry, registered);
          if (!step.registration) throw new Error('cleanup registration identity is unavailable');
          const { view, branchError } = inspectRemoval(main, path, context.cwd, previewLimits, { env, target, processes, requireOwnCommits: true });
          items.push(view.judgment === 'green' ? step : { ...step, action: 'keep', reason: new WorktreeNotGreenError(view.reasons, branchError).message });
        } catch (error) {
          items.push({ ...liveStep('remove', entry, registered), action: 'keep', reason: reasonOf(error) });
        }
      }
    });
  }
  const plan: WorktreeSweepPlan = { target_oid: target.target, items };
  if (process.platform === 'win32') return plan;
  const blocker = pruneScopeBlocker(context, sweepApproval(plan), { topology, intents, registered });
  if (blocker === null) return plan;
  const reason = `prune blocked by unapproved registration: ${blocker}`;
  return {
    target_oid: target.target,
    items: items.map(item =>
      item.action === 'prune'
      || (item.action === 'remove' && item.branch !== undefined)
      || (item.action === 'cleanup_pruned' && pendingAdminIntents.has(stepKey(item)))
        ? { ...item, action: 'keep', reason }
        : item),
  };
}

function sweepBatch<T>(items: readonly T[], keyOf: (item: T) => string, after: string, size: number) {
  const ordered = items.map(item => ({ key: keyOf(item), item }));
  ordered.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const start = ordered.findIndex(({ key }) => key > after);
  // A removed cursor entry still marks a position in the ring.
  return (start > 0 ? [...ordered.slice(start), ...ordered.slice(0, start)] : ordered).slice(0, size);
}

/**
 * Local refs and this clone's Git inventory are the only live worktree inputs.
 * `contract-worktree start` runs this before it creates a checkout. Every
 * destructive step takes the same topology lock as start. `callerCwd` and
 * everything below it are never removed. With `approved`, the sweep takes only
 * the bound steps of that plan and reports every other step as kept.
 */
export function sweepManagedWorktrees(root: string, callerCwd: string, env: NodeJS.ProcessEnv = process.env,
  options: WorktreeRemovalOptions & { readonly ghBin?: string; readonly approved?: WorktreeSweepPlan } = {}): string | null {
  const started = Date.now();
  const budget = options.deadlineMs ?? 2_000;
  const limits = { deadline: started + budget, gitBin: configuredGitBinary(env), ghBin: options.ghBin };
  // Old and new payloads share this half. Live selection keeps the rest.
  const trashDeadline = started + Math.floor(budget / 2);
  const notes: string[] = [];
  let removed = 0, pruned = 0, resumed = 0, deferred = 0;
  try {
    const context = createSweepContext(root, callerCwd, env, limits, trashDeadline, options, deadline => worktreeProcesses(deadline));
    if (!context) return null;
    const { main, cwd, common, managed } = context;
    const approval = options.approved && sweepApproval(options.approved);
    const recovery = recoverSweepTrash(context, notes, approval);
    resumed += recovery.resumed;
    const ignoredTrash = recovery.ignored;
    deferred += recovery.deferred;
    if (recovery.blocked) return `[WorktreeSweep] removed=0 pruned=0 resumed=${resumed} deferred=${deferred}\n${notes.join('\n')}`;
    const candidates = entries(main, limits).slice(1).filter(entry => managed(checkoutPath(entry.path)));
    if (!candidates.length && !readPrunedWorktreeIntents(common).length) return notes.length ? `[WorktreeSweep] removed=${removed} pruned=${pruned} resumed=${resumed} deferred=${deferred}\n${notes.join('\n')}` : null;
    const { targetRef, target } = mergeBackTarget(main, limits);
    const targetApproved = !approval || approval.target_oid === target;
    if (approval && approval.target_oid !== null && !targetApproved) notes.push(`merge target moved since the preview (${approval.target_oid} -> ${target})`);
    // Save every missing registration before global prune, including deferred refs.
    const beforePrune = readPrunedWorktreeIntents(common);
    if (process.platform !== 'win32' && !ignoredTrash && (candidates.some(entry => !pathExists(checkoutPath(entry.path))) || beforePrune.some(entry => pathExists(entry.git_directory)))) {
      if (approval && !pruneScopeApproved(context, approval)) notes.push(`prune: kept; ${NOT_IN_PREVIEW}`);
      else withWorktreeTopologyLock(main, () => { pruned += pruneManagedWorktrees(context); }, limits);
    }
    const sweepIntent = (intent: PrunedWorktreeIntent) => {
      if (approval && !(targetApproved && intentApproved(approval, intent))) { notes.push(`${intent.worktree}: kept; ${NOT_IN_PREVIEW}`); return; }
      try {
        timeout(limits);
        if (ignoredTrash) throw new Error('missing entry retained while trash ownership is unknown');
        if (!managed(intent.worktree) || protectsCwd(intent.worktree, cwd)) throw new Error('pruned intent is outside the managed scope');
        if (pathExists(intent.worktree) || pathExists(intent.git_directory)) throw new Error('pruned worktree path or registration reappeared');
        if (branchExists(context, intent.branch)) {
          // Ownership precedes the merge proof, because that proof can query the provider.
          assertNoOwner(main, intent.worktree, limits);
          if (!taskWorktreeRuntimeClosed({ repository_id: common, primary_root: main, execution_root: intent.worktree })) throw new Error('runtime is open');
          const { proof } = branchRemovalProof(main, intent.branch, intent.head, { targetRef, target }, limits, true);
          if (!proof) {
            notes.push(`${intent.worktree}: pruned; unmerged branch kept (${intent.branch})`);
            return;
          }
          const expected = { worktree: '', branch: intent.branch, head_sha: intent.head, target_ref: targetRef, target_oid: target,
            merge_commit_sha: proof.merge_commit_sha };
          cleanupExactWorktree(main, expected, () => {
            if (pathExists(intent.worktree) || pathExists(intent.git_directory)) throw new Error('pruned worktree path or registration reappeared');
            assertNoOwner(main, intent.worktree, limits);
            assertBranchHasCommits(main, intent.branch, limits);
            if (!taskWorktreeRuntimeClosed({ repository_id: common, primary_root: main, execution_root: intent.worktree })) throw new Error('runtime is open');
            deleteCheckedBranch(main, expected, limits);
          }, { ...limits, liveSweep: context });
        }
        withWorktreeTopologyLock(main, () => {
          if (branchExists(context, intent.branch) || entries(main, limits).some(entry => checkoutPath(entry.path) === intent.worktree || entry.branch === `refs/heads/${intent.branch}`)) throw new Error('pruned removal readback failed');
          retireWorktreeIdentity(common, intent.worktree, limits);
          writePrunedWorktreeIntents(common, readPrunedWorktreeIntents(common).filter(item => prunedIntentKey(item) !== prunedIntentKey(intent)));
        }, limits);
        removed++; notes.push(`${intent.worktree}: removed`);
      } catch (error) { notes.push(`${intent.worktree}: kept; ${reasonOf(error)}`); }
    };
    let processes: WorktreeProcess[] | null | undefined;
    let registered: Map<string, string> | null = null;
    const sweepLive = (entry: ReturnType<typeof entries>[number]) => {
      if (processes === undefined) {
        processes = worktreeProcesses(limits.deadline);
        registered = approval ? registrations(common) : null;
      }
      const path = checkoutPath(entry.path);
      try {
        if (approval && protectsCwd(path, cwd)) throw new WorktreeNotGreenError(['session_cwd']);
        const missing = !existsSync(path);
        const detached = entry.detached && !entry.branch;
        const usesWholePrune = process.platform !== 'win32' && (missing || !detached);
        if (approval && (!approval.allows(liveStep(missing ? 'prune' : 'remove', entry, registered!)) || (!missing && !targetApproved)
          || (usesWholePrune && !pruneScopeApproved(context, approval)))) throw new Error(NOT_IN_PREVIEW);
        if (missing) {
          const branch = selectMissingWorktree(context, entry, ignoredTrash);
          withWorktreeTopologyLock(main, () => { pruned += pruneManagedWorktrees(context); }, limits);
          notes.push(`${path}: pruned; branch cleanup deferred (${branch})`);
          return;
        }
        if (!entry.head) throw new Error('cleanup head is unavailable');
        const verify = approval && (() => {
          const current = entries(main, limits).find(item => checkoutPath(item.path) === path);
          if (!current || !approval.allows(liveStep('remove', current, registrations(common)))
            || (usesWholePrune && !pruneScopeApproved(context, approval))) throw new Error(NOT_IN_PREVIEW);
        });
        if (detached) {
          removeDetachedWorktree(context, path, entry.head, { targetRef, target }, verify);
          removed++;
          notes.push(`${path}: removed`);
          return;
        }
        if (!entry.branch?.startsWith('refs/heads/')) throw new Error('no local branch');
        const receipt = removeGreenWorktree(context, { path, branch: entry.branch.slice('refs/heads/'.length), head: entry.head, targetRef, target, processes, verify });
        removed++;
        notes.push(`${path}: removed`);
        // No detached child: each unlink checks the shared trash deadline.
        try { resumeSweepTrash(context, receipt.directory); }
        catch (error) { notes.push(`${receipt.directory}: pending; ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`); }
      } catch (error) {
        notes.push(`${path}: kept; ${reasonOf(error)}`);
      }
    };

    const { intents: pending, cursor: savedCursor } = readPrunedWorktreeSweepState(common);
    const live = entries(main, limits).slice(1).filter(entry => managed(checkoutPath(entry.path)));
    const total = pending.length + live.length;
    // The intent store requires POSIX ownership proof.
    const persistProgress = total > 1 && worktreeUid() !== undefined;
    let cursor = savedCursor;
    const first = cursor.first;
    const second = first === 'pending' ? 'live' : 'pending';
    const pendingBatch = sweepBatch(pending, prunedIntentKey, cursor.pending, 8 - Math.min(4, live.length));
    const liveBatch = sweepBatch(live, entry => entry.path, cursor.live, 8 - pendingBatch.length);
    const batches = {
      pending: pendingBatch.map(({ key, item }) => ({ key, visit: () => sweepIntent(item) })),
      live: liveBatch.map(({ key, item }) => ({ key, visit: () => sweepLive(item) })),
    };
    let inspected = 0;
    queues: for (const queue of [first, second] as const) {
      for (const { key, visit } of batches[queue]) {
        if (Date.now() >= limits.deadline) break queues;
        // Record each visit before its proof can use the remaining time. Alternate
        // the first queue so a slow proof cannot monopolize successive runs.
        if (persistProgress) {
          const next: typeof cursor = { ...cursor, [queue]: key, first: second };
          try {
            const advanced = withExclusiveDirectoryLock(common, WORKTREE_TOPOLOGY_LOCK, () => advanceWorktreeSweepCursor(common, cursor, next),
              { waitTimeoutMs: topologyLockWait(limits) });
            if (!advanced) {
              notes.push('sweep cursor advanced by another run');
              break queues;
            }
          } catch (error) {
            if (!(error instanceof ExclusiveLockContentionError)) throw error;
            notes.push(reasonOf(error));
            break queues;
          }
          cursor = next;
        }
        inspected++;
        visit();
      }
    }
    deferred += total - inspected;
    return `[WorktreeSweep] removed=${removed} pruned=${pruned} kept=${inspected - removed} resumed=${resumed} deferred=${deferred}\n${notes.join('\n')}`;
  } catch (error) {
    return `${notes.length ? notes.join('\n') + '\n' : ''}worktree sweep skipped: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`;
  }
}

export interface AuthorizedCleanupOptions extends WorktreeRemovalOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly deadline: number;
  readonly caller_cwd: string;
  /** Fresh approval and loss check; only applicable while the original source exists. */
  readonly verify: () => Promise<void>;
  /** Read current archive/provider preservation without depending on the source checkout. Required on recovery too. */
  readonly verifyPreservation: () => Promise<void>;
  readonly processes?: (deadline: number) => WorktreeProcess[] | null;
}
function authorizedReadback(root: string, receipt: AuthorizedWorktreeTrashReceipt, limits: Limits): void {
  if (pathExists(receipt.expected.worktree) || entries(root, limits).some(row => checkoutPath(row.path) === receipt.expected.worktree
    || (receipt.expected.branch !== null && row.branch === `refs/heads/${receipt.expected.branch}`))) throw new Error('authorized cleanup registration removal is unproven');
  if (receipt.expected.branch !== null && git(root, ['for-each-ref', '--format=%(refname)', `refs/heads/${receipt.expected.branch}`], limits).split('\n').includes(`refs/heads/${receipt.expected.branch}`)) throw new Error('authorized cleanup branch remains');
}
/** Inode identity alone does not bind the Git registration's mutable contents. */
function assertAuthorizedRegistration(context: SweepContext, receipt: AuthorizedWorktreeTrashReceipt): void {
  const expected = receipt.expected;
  const topology = entries(context.main, context.limits);
  const binding = topology.find(row => checkoutPath(row.path) === expected.worktree);
  if (receipt.git_directory === null || !pathExists(receipt.git_directory)) {
    if (binding || (expected.branch !== null && topology.some(row => row.branch === `refs/heads/${expected.branch}`))) throw new Error('authorized registration changed');
    return;
  }
  const admin = assertOwnedTrashDirectory(receipt.git_directory);
  if (admin.dev !== receipt.git_directory_dev || admin.ino !== receipt.git_directory_ino || expected.branch === null
    || !binding || checkoutPath(binding.path) !== expected.worktree || binding.branch !== `refs/heads/${expected.branch}` || binding.head !== expected.head_sha) throw new Error('authorized registration changed');
  const field = (name: string) => readOwnedTrashFile(join(receipt.git_directory!, name), receipt).trim();
  const gitdir = field('gitdir');
  if (field('HEAD') !== `ref: refs/heads/${expected.branch}` || !isAbsolute(gitdir) || resolve(gitdir) !== join(expected.worktree, '.git')
    || realpathSync(resolve(receipt.git_directory, field('commondir'))) !== context.common) throw new Error('authorized registration metadata changed');
}
/** Read only. A tombstone is accepted only with exact receipt and current topology/ref readback. */
export function readAuthorizedCleanupState(root: string, expected: AuthorizedWorktreeCleanup, deadline: number): 'absent' | 'pending' | 'completed' {
  const limits = { deadline }, common = resolveGitCommonDirectory(root, configuredGitBinary(), timeout(limits));
  const receipt = readAuthorizedWorktreeTrash(common, expected);
  if (!receipt) return 'absent';
  if (!authorizedWorktreeTrashCompleted(receipt)) return 'pending';
  authorizedReadback(root, receipt, limits);
  return 'completed';
}
/** Authorized mode shares the topology barrier, registration fencing and trash deletion engine with sweep. */
async function cleanupAuthorizedWorktree(root: string, expected: AuthorizedWorktreeCleanup, options: AuthorizedCleanupOptions): Promise<void> {
  const limits = { deadline: options.deadline, gitBin: configuredGitBinary(options.env) };
  await withWorktreeTopologyLockAsync(root, async () => {
    const common = resolveGitCommonDirectory(root, limits.gitBin, timeout(limits));
    const main = checkoutPath(entries(root, limits)[0]!.path), cwd = realpathSync(options.caller_cwd);
    if (main === expected.worktree || protectsCwd(expected.worktree, cwd) || checkoutPath(expected.worktree) !== expected.worktree) throw new Error('authorized cleanup target protected');
    const managedRoot = dirname(expected.worktree);
    // The server inventory resolves known roots. Scope every prune to this exact target only.
    const context: SweepContext = { main, cwd, env: options.env, common, managedRoot,
      managed: path => path === expected.worktree, limits, trashDeadline: options.deadline, options,
      processes: options.processes ?? worktreeProcesses };
    const preservedReceipt = async () => {
      // This barrier applies even when the original checkout is gone. An earlier
      // archive check or immutable intent cannot prove that preservation still holds.
      await options.verifyPreservation();
      timeout(limits);
      const current = readAuthorizedWorktreeTrash(common, expected);
      if (!current) throw new Error('authorized cleanup receipt disappeared');
      assertTrashIsUnregistered(context, current.directory);
      assertAuthorizedRegistration(context, current);
      const active = context.processes(options.deadline);
      if (active === null || active.some(process => protectsCwd(expected.worktree, process.cwd) || protectsCwd(current.directory, process.cwd))
        || !taskWorktreeRuntimeClosed({ repository_id: common, primary_root: main, execution_root: expected.worktree })) throw new Error('authorized cleanup became in use');
      return current;
    };
    const finish = async () => {
      const current = await preservedReceipt();
      authorizedReadback(main, current, limits);
      completeAuthorizedWorktreeTrash(current, options.deadline, options);
    };
    let receipt = readAuthorizedWorktreeTrash(common, expected);
    if (receipt && authorizedWorktreeTrashCompleted(receipt)) { authorizedReadback(main, receipt, limits); return; }
    const payload = receipt !== null && pathExists(trashPayload(receipt));
    const processes = context.processes(options.deadline);
    if (processes === null || processes.some(process => protectsCwd(expected.worktree, process.cwd)
      || (receipt !== null && protectsCwd(receipt.directory, process.cwd)))) throw new Error('authorized cleanup in use or occupancy unknown');
    if (!taskWorktreeRuntimeClosed({ repository_id: common, primary_root: main, execution_root: expected.worktree })) throw new Error('authorized cleanup runtime open');
    if (!payload) {
      if (receipt) {
        // A partially deleted payload may already be gone. It may only finish registration/ref cleanup;
        // an intent that never moved the source requires the original fresh authorization again.
        if (!pathExists(expected.worktree)) {
          authorizedReadback(main, receipt, limits);
          await finish(); return;
        }
      }
      const inspection = inspectWorktree(main, expected.worktree, cwd, { env: options.env, deadline: options.deadline, processes });
      if (inspection.judgment === 'red' || inspection.process_count === null || inspection.reasons.some(reason => ['primary', 'probe_failed', 'runtime_unknown', 'process_unknown'].includes(reason))) throw new Error('authorized cleanup observation unavailable');
      const binding = entries(main, limits).find(row => checkoutPath(row.path) === expected.worktree);
      if (binding) {
        if (expected.branch === null || binding.branch !== `refs/heads/${expected.branch}` || binding.head !== expected.head_sha) throw new Error('authorized branch binding changed');
        assertWorktreeBinding(main, expected.worktree, expected.branch, limits);
        assertNoSubmodules({ main, limits }, expected.worktree);
      } else if (expected.branch !== null || expected.head_sha !== null) throw new Error('authorized orphan cannot delete a branch');
      // A whole prune is forbidden if any other registration would be affected.
      assertPruneScope(context);
      await options.verifyPreservation();
      await options.verify();
      timeout(limits);
      const finalProcesses = context.processes(options.deadline);
      if (finalProcesses === null || finalProcesses.some(process => protectsCwd(expected.worktree, process.cwd))
        || !taskWorktreeRuntimeClosed({ repository_id: common, primary_root: main, execution_root: expected.worktree })) throw new Error('authorized cleanup became in use');
      const finalBinding = entries(main, limits).find(row => checkoutPath(row.path) === expected.worktree);
      if (JSON.stringify(finalBinding) !== JSON.stringify(binding)) throw new Error('authorized registration changed');
      if (process.platform === 'win32' && expected.branch !== null) assertWindowsBranchRemoval(main, expected.branch, limits);
      if (!receipt) {
        const admin = binding ? resolve(git(main, ['-C', expected.worktree, 'rev-parse', '--absolute-git-dir'], limits)) : null;
        receipt = prepareAuthorizedWorktreeTrash(common, expected, admin, binding?.locked === true, limits.deadline);
        options.afterRemovalStep?.('intent', receipt.directory);
      }
      renameWorktreeToTrash(receipt, limits.deadline);
      options.afterRemovalStep?.('renamed', receipt.directory);
    } else if (pathExists(expected.worktree)) throw new Error('authorized source name was reused');
    if (!receipt) throw new Error('authorized cleanup receipt missing');
    // Prune also destroys index-only bytes. Preserve them before registration/ref
    // removal, then verify again immediately before deleting the remaining payload.
    receipt = await preservedReceipt();
    recordAuthorizedWorktreeTrashRename(receipt);
    if (receipt.git_directory !== null) {
      if (expected.branch === null || receipt.git_directory_dev === null || receipt.git_directory_ino === null) throw new Error('authorized registration identity missing');
      const admin = pathExists(receipt.git_directory) ? assertOwnedTrashDirectory(receipt.git_directory) : null;
      if (admin && (admin.dev !== receipt.git_directory_dev || admin.ino !== receipt.git_directory_ino)) throw new Error('authorized registration reused');
      const binding = entries(main, limits).find(row => checkoutPath(row.path) === expected.worktree);
      if (binding?.locked) {
        if (!receipt.registration_locked || !admin || binding.branch !== `refs/heads/${expected.branch}` || binding.head !== expected.head_sha) throw new Error('authorized registration lock changed');
        if (process.platform === 'win32') assertWindowsCleanupTree(receipt.git_directory, options.deadline);
        git(main, ['worktree', 'unlock', expected.worktree], limits);
      }
      const approval: PruneApproval = { git_directory: receipt.git_directory, git_directory_dev: receipt.git_directory_dev,
        git_directory_ino: receipt.git_directory_ino, expected: { worktree: expected.worktree, branch: expected.branch } };
      pruneManagedWorktrees(context, approval);
    }
    if (entries(main, limits).some(row => checkoutPath(row.path) === expected.worktree)) throw new Error('authorized registration remains');
    options.afterRemovalStep?.('unregistered', receipt.directory);
    if (expected.branch !== null) {
      if (entries(main, limits).some(row => row.branch === `refs/heads/${expected.branch}`)) throw new Error('authorized branch is now in use');
      const ref = `refs/heads/${expected.branch}`;
      if (git(main, ['for-each-ref', '--format=%(refname)', ref], limits).split('\n').includes(ref)) {
        if (expected.head_sha === null) throw new Error('authorized head missing');
        if (process.platform === 'win32') assertWindowsBranchRemoval(main, expected.branch, limits);
        git(main, ['update-ref', ...(process.platform === 'win32' ? ['--no-deref'] : []), '-d', ref, expected.head_sha], limits);
      }
    }
    options.afterRemovalStep?.('branch-deleted', receipt.directory);
    authorizedReadback(main, receipt, limits);
    if (receipt.worktree_record_id) {
      const record = readWorktreeRecordById(common, receipt.worktree_record_id, 'cleanup');
      if (!record || record.path !== expected.worktree) throw new Error('authorized lifecycle changed');
      endWorktreeRecord(common, record, 'removed');
    }
    retireWorktreeIdentity(common, expected.worktree, limits);
    await finish();
  }, limits);
}
