import { randomUUID } from 'crypto';
import { sha256Hex } from '../../core/evidence/sha256';
import { lstatSync, mkdirSync, opendirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, type Stats } from 'fs';
import { basename, dirname, join } from 'path';
import { createFileExclusiveDurably, syncDirectoryDurably } from '../atomic-append';
import type { ExactWorktreeCleanup } from './coordination-worktree-topology';
import { worktreeTrashPrefix } from '../git/repository-identity';
import { readWorktreeRecord } from '../git/worktree-record';
import { assertWindowsCleanupTree, createWindowsCleanupDirectory, moveWindowsCleanupPath, readWindowsCleanupFile,
  removeWindowsCleanupPath, validCleanupInode, windowsCleanupOwner, writeWindowsCleanupFile, type CleanupStat } from '../git/windows-cleanup-path';

/** Windows has no POSIX uid proof, even if a runtime exposes a compatibility method. */
export function worktreeUid(platform: NodeJS.Platform = process.platform, probe: () => number | undefined = () => process.getuid?.()): number | undefined {
  return platform === 'win32' ? undefined : probe();
}

export type WorktreeRemovalStep = 'prune-intent' | 'pruned-registrations' | 'intent' | 'renamed' | 'unregistered' | 'branch-deleted' | 'trash-entry-deleted';
export interface WorktreeRemovalOptions {
  readonly deadlineMs?: number;
  readonly afterRemovalStep?: (step: WorktreeRemovalStep, path: string) => void;
}
type TrashOwner = { readonly uid: number; readonly owner_sid?: never } | { readonly uid?: never; readonly owner_sid: string };
export type WorktreeTrashReceipt = TrashOwner & {
  readonly protocol: 1;
  readonly kind: 'repo-harness-worktree-trash';
  readonly common: string;
  readonly directory: string;
  readonly expected: ExactWorktreeCleanup;
  readonly container_dev: number;
  readonly container_ino: CleanupStat['ino'];
  readonly worktree_dev: number;
  readonly worktree_ino: CleanupStat['ino'];
  readonly git_directory: string;
  readonly git_directory_dev: number;
  readonly git_directory_ino: CleanupStat['ino'];
  readonly worktree_record_id?: string;
};
const RECEIPT = 'receipt.json';
const TEMP = 'receipt.tmp';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

function trashNamePattern(common: string): RegExp {
  return new RegExp(`^${worktreeTrashPrefix(common).replace(/\./g, '\\.')}(${UUID})$`);
}
export function worktreeTrashNames(common: string, managedRoot: string): string[] {
  const pattern = trashNamePattern(common);
  return readdirSync(managedRoot).filter(name => pattern.test(name)).sort().map(name => join(managedRoot, name));
}

function ownedDirectory(path: string, privatePath = false): { stat: CleanupStat; owner: TrashOwner } {
  const windows = process.platform === 'win32' ? windowsCleanupOwner(path, privatePath) : null;
  const stat = windows?.stat ?? lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('trash is not a real directory');
  if (windows !== null) return { stat, owner: { owner_sid: windows.sid } };
  const uid = worktreeUid();
  if (uid === undefined) throw new Error('trash ownership is unavailable on this host');
  if (stat.uid !== uid) throw new Error('trash is foreign-owned');
  return { stat, owner: { uid } };
}
export function assertOwnedTrashDirectory(path: string): CleanupStat { return ownedDirectory(path).stat; }

function sameOwner(receipt: TrashOwner, owner: TrashOwner): boolean {
  return receipt.uid === owner.uid && receipt.owner_sid === owner.owner_sid;
}

export function readOwnedTrashFile(path: string, owner: TrashOwner, privatePath = false): string {
  if (process.platform === 'win32') return readWindowsCleanupFile(path, privatePath);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== owner.uid || (privatePath && (stat.mode & 0o777) !== 0o600)) throw new Error('trash file is unsafe');
  return readFileSync(path, 'utf8');
}

function createTrashDirectory(path: string): void {
  if (process.platform === 'win32') createWindowsCleanupDirectory(path);
  else mkdirSync(path, { mode: 0o700 });
}
function writeTrashFile(path: string, content: string): void {
  const bytes = Buffer.from(content);
  if (process.platform === 'win32') writeWindowsCleanupFile(path, bytes);
  else createFileExclusiveDurably(path, bytes);
}
function publishTrashReceipt(directory: string, receipt: WorktreeTrashReceipt | AuthorizedWorktreeTrashReceipt): void {
  const temporary = join(directory, TEMP), target = join(directory, RECEIPT);
  const bytes = Buffer.from(JSON.stringify(receipt) + '\n');
  if (process.platform === 'win32') {
    const stat = writeWindowsCleanupFile(temporary, bytes);
    moveWindowsCleanupPath(temporary, target, stat);
  } else {
    createFileExclusiveDurably(temporary, bytes);
    renameSync(temporary, target);
  }
}
function payloadDirectory(path: string, owner: TrashOwner): CleanupStat | null {
  if (!present(path)) return null;
  const payload = ownedDirectory(path);
  if (!sameOwner(owner, payload.owner)) throw new Error('trash payload owner changed');
  return payload.stat;
}
function present(path: string): Stats | null {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
export function trashPayload(receipt: { readonly directory: string }): string {
  return join(receipt.directory, 'worktree');
}

/** Publish the immutable approval before the first visible mutation. */
export function prepareWorktreeTrash(common: string, managedRoot: string, expected: ExactWorktreeCleanup, gitDirectory: string): WorktreeTrashReceipt {
  const lifecycle = readWorktreeRecord(common, expected.worktree, 'cleanup');
  const { stat: original, owner } = ownedDirectory(expected.worktree);
  const registration = assertOwnedTrashDirectory(gitDirectory);
  if (dirname(gitDirectory) !== join(common, 'worktrees')) throw new Error('worktree registration is outside the documented Git layout');
  const directory = join(managedRoot, worktreeTrashPrefix(common) + randomUUID());
  createTrashDirectory(directory);
  const { stat: container } = ownedDirectory(directory, true);
  if (container.dev !== original.dev) throw new Error('trash is on another filesystem');
  if (![container.dev, original.dev, registration.dev].every(Number.isSafeInteger)
    || ![container.ino, original.ino, registration.ino].every(validCleanupInode)) throw new Error('trash filesystem identity is unavailable');
  const receipt: WorktreeTrashReceipt = {
    protocol: 1, kind: 'repo-harness-worktree-trash', common, directory, expected,
    ...owner, container_dev: container.dev, container_ino: container.ino,
    worktree_dev: original.dev, worktree_ino: original.ino,
    git_directory: gitDirectory, git_directory_dev: registration.dev, git_directory_ino: registration.ino,
    ...(lifecycle ? { worktree_record_id: lifecycle.id } : {}),
  };
  publishTrashReceipt(directory, receipt);
  syncDirectoryDurably(directory);
  syncDirectoryDurably(managedRoot);
  return receipt;
}

/** An interrupted publisher has not moved the checkout yet. Only empty metadata can be removed. */
export function readWorktreeTrash(common: string, managedRoot: string, directory: string): WorktreeTrashReceipt | null {
  const { stat: container, owner } = ownedDirectory(directory, true);
  if (dirname(directory) !== managedRoot || !trashNamePattern(common).test(basename(directory))) throw new Error('trash name is not owned by this clone');
  const path = join(directory, RECEIPT);
  const stat = present(path);
  if (!stat) {
    const names = readdirSync(directory);
    if (names.length === 0) return null;
    const temp = present(join(directory, TEMP));
    if (names.length === 1 && names[0] === TEMP && temp?.isFile() && !temp.isSymbolicLink()) {
      if (process.platform === 'win32') windowsCleanupOwner(join(directory, TEMP), true);
      else if (temp.uid !== container.uid) throw new Error('trash has no complete approval receipt');
      return null;
    }
    throw new Error('trash has no complete approval receipt');
  }
  const record = JSON.parse(readOwnedTrashFile(path, owner, process.platform === 'win32')) as WorktreeTrashReceipt;
  if (record.protocol !== 1 || record.kind !== 'repo-harness-worktree-trash' || record.common !== common || record.directory !== directory
    || !sameOwner(record, owner) || record.container_dev !== container.dev || record.container_ino !== container.ino
    || !Number.isSafeInteger(record.worktree_dev) || !validCleanupInode(record.worktree_ino)
    || typeof record.git_directory !== 'string' || dirname(record.git_directory) !== join(common, 'worktrees')
    || !Number.isSafeInteger(record.git_directory_dev) || !validCleanupInode(record.git_directory_ino)) throw new Error('trash receipt identity changed');
  const expected = record.expected;
  if (record.worktree_record_id !== undefined && !/^wt_[a-f0-9]{64}$/u.test(record.worktree_record_id)) throw new Error('trash lifecycle identity invalid');
  if (!expected || typeof expected.worktree !== 'string' || dirname(expected.worktree) !== managedRoot
    || typeof expected.branch !== 'string' || !expected.branch || typeof expected.target_ref !== 'string'
    || ![expected.head_sha, expected.target_oid, expected.merge_commit_sha].every(value => typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value))) throw new Error('trash receipt has an invalid cleanup identity');
  const payload = payloadDirectory(trashPayload(record), record);
  if (payload && (payload.dev !== record.worktree_dev || payload.ino !== record.worktree_ino)) throw new Error('trash worktree identity changed');
  return record;
}

export function renameWorktreeToTrash(receipt: Pick<WorktreeTrashReceipt, 'directory' | 'container_dev' | 'container_ino' | 'worktree_dev' | 'worktree_ino'>
  & { readonly expected: { readonly worktree: string } }, deadline = Infinity): void {
  const stat = assertOwnedTrashDirectory(receipt.expected.worktree);
  if (stat.dev !== receipt.worktree_dev || stat.ino !== receipt.worktree_ino) throw new Error('worktree identity changed before rename');
  if (present(trashPayload(receipt))) throw new Error('trash payload already exists');
  // The destination is inside an exclusively claimed 0700 container.
  if (process.platform === 'win32') moveWindowsCleanupPath(receipt.expected.worktree, trashPayload(receipt), stat,
    { treeDeadline: deadline, parentIdentity: { dev: receipt.container_dev, ino: receipt.container_ino } });
  else renameSync(receipt.expected.worktree, trashPayload(receipt));
  syncDirectoryDurably(dirname(receipt.expected.worktree));
  syncDirectoryDurably(receipt.directory);
}

function checkDeadline(deadline: number): void {
  if (Date.now() >= deadline) throw new Error('time budget reached; trash deletion will resume');
}

/** Only payload deletion, after recovery readback, may yield to live cleanup. */
export class WorktreeTrashBudgetReached extends Error {
  constructor() { super('time budget reached; trash deletion will resume'); }
}
function checkDeletionDeadline(deadline: number): void {
  if (Date.now() >= deadline) throw new WorktreeTrashBudgetReached();
}

function removeTrashEntry(path: string, directory = false): void {
  if (process.platform === 'win32') {
    const { stat } = windowsCleanupOwner(path);
    if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error('trash deletion type changed');
    removeWindowsCleanupPath(path, stat);
  } else if (directory) rmdirSync(path);
  else unlinkSync(path);
}
function deletePayload(path: string, deadline: number, options: WorktreeRemovalOptions): void {
  const pending = [path];
  while (pending.length > 0) {
    checkDeletionDeadline(deadline);
    const current = pending[pending.length - 1]!;
    const stat = present(current);
    if (!stat) { pending.pop(); continue; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      removeTrashEntry(current);
      pending.pop();
      options.afterRemovalStep?.('trash-entry-deleted', current);
      continue;
    }
    // Read one child and close before descending. Memory and open descriptors
    // do not grow with directory width, and a deep tree cannot exhaust fds.
    if (process.platform === 'win32') windowsCleanupOwner(current);
    const directory = opendirSync(current);
    let entry;
    try { entry = directory.readSync(); } finally { directory.closeSync(); }
    checkDeletionDeadline(deadline);
    if (entry) pending.push(join(current, entry.name));
    else {
      removeTrashEntry(current, true);
      pending.pop();
      options.afterRemovalStep?.('trash-entry-deleted', current);
    }
  }
}

/** Partial deletion stays private, unregistered, approved and safe to repeat. */
export function deleteWorktreeTrash(receipt: WorktreeTrashReceipt, deadline: number, options: WorktreeRemovalOptions): void {
  deletePayload(trashPayload(receipt), deadline, options);
  checkDeletionDeadline(deadline);
  removeTrashEntry(join(receipt.directory, RECEIPT));
  checkDeletionDeadline(deadline);
  removeTrashEntry(receipt.directory, true);
}
export function deleteUnpublishedTrash(directory: string, deadline: number): void {
  checkDeadline(deadline);
  const temp = present(join(directory, TEMP));
  if (temp) removeTrashEntry(join(directory, TEMP));
  checkDeadline(deadline);
  removeTrashEntry(directory, true);
}

/**
 * A failed preflight or an interrupted publisher has not moved data. Its unused
 * approval must not block other work or authorize a later rename. An empty
 * container left by an interruption is unpublished trash.
 */
export function discardWorktreeTrashApproval(receipt: WorktreeTrashReceipt, deadline: number): void {
  if (present(trashPayload(receipt))) throw new Error('renamed approval cannot be discarded');
  if (readdirSync(receipt.directory).some(name => name !== RECEIPT)) throw new Error('approval container has unknown contents');
  checkDeadline(deadline);
  removeTrashEntry(join(receipt.directory, RECEIPT));
  syncDirectoryDurably(receipt.directory);
  checkDeadline(deadline);
  removeTrashEntry(receipt.directory, true);
  syncDirectoryDurably(dirname(receipt.directory));
}

/** Explicit authorization has its own receipt kind and namespace. Green sweep cannot consume it. */
export interface AuthorizedWorktreeCleanup {
  readonly key: string;
  readonly id: string;
  readonly plan_sha256: string;
  readonly loss_sha256: string;
  readonly worktree: string;
  readonly source_dev: number;
  readonly source_ino: CleanupStat['ino'];
  readonly source_birthtime_ms: number;
  readonly branch: string | null;
  readonly head_sha: string | null;
  readonly archive_pr: string | null;
  readonly archive_manifest_sha256: string | null;
}
export type AuthorizedWorktreeTrashReceipt = TrashOwner & {
  readonly protocol: 1;
  readonly kind: 'repo-harness-authorized-worktree-trash';
  readonly common: string;
  readonly directory: string;
  readonly expected: AuthorizedWorktreeCleanup;
  readonly container_dev: number;
  readonly container_ino: CleanupStat['ino'];
  readonly worktree_dev: number;
  readonly worktree_ino: CleanupStat['ino'];
  readonly git_directory: string | null;
  readonly git_directory_dev: number | null;
  readonly git_directory_ino: CleanupStat['ino'] | null;
  readonly registration_locked: boolean;
  readonly worktree_record_id: string | null;
};
function authorizedTrashDirectory(common: string, parent: string, key: string): string {
  return join(parent, worktreeTrashPrefix(common) + 'authorized-' + sha256Hex(key));
}
function assertAuthorizedTrashParent(parent: string): void {
  if (process.platform === 'win32') { ownedDirectory(parent); return; }
  const stat = lstatSync(parent), uid = worktreeUid();
  // A shared sticky temp root is valid; the operation container itself must be owned and 0700.
  if (uid === undefined || !stat.isDirectory() || stat.isSymbolicLink()
    || !((stat.uid === uid && (stat.mode & 0o022) === 0) || (stat.mode & 0o1000) !== 0)) throw new Error('unsafe authorized trash parent');
}
function validAuthorization(expected: AuthorizedWorktreeCleanup, parent: string): boolean {
  const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
  return !!expected && Object.keys(expected).sort().join(',') === 'archive_manifest_sha256,archive_pr,branch,head_sha,id,key,loss_sha256,plan_sha256,source_birthtime_ms,source_dev,source_ino,worktree'
    && typeof expected.key === 'string' && /^[a-f0-9]{32}:wt_[a-f0-9]{64}:[a-f0-9]{64}$/u.test(expected.key)
    && typeof expected.id === 'string' && /^wt_[a-f0-9]{64}$/u.test(expected.id)
    && expected.key.split(':')[1] === expected.id && expected.key.split(':')[2] === expected.plan_sha256
    && digest(expected.plan_sha256) && digest(expected.loss_sha256)
    && typeof expected.worktree === 'string' && dirname(expected.worktree) === parent
    && Number.isSafeInteger(expected.source_dev) && validCleanupInode(expected.source_ino) && Number.isFinite(expected.source_birthtime_ms)
    && (expected.head_sha === null || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(expected.head_sha))
    && (expected.branch === null || (typeof expected.branch === 'string' && expected.branch.length > 0 && !/[\n\r\0]/u.test(expected.branch)))
    && (expected.archive_manifest_sha256 === null || digest(expected.archive_manifest_sha256))
    && (expected.archive_pr === null || /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/u.test(expected.archive_pr));
}
/** The caller holds the topology lock and has verified authorization, fresh content and archive readback. */
export function prepareAuthorizedWorktreeTrash(common: string, expected: AuthorizedWorktreeCleanup, gitDirectory: string | null, locked = false, deadline = Infinity): AuthorizedWorktreeTrashReceipt {
  const parent = dirname(expected.worktree);
  if (!validAuthorization(expected, parent)) throw new Error('invalid authorized cleanup identity');
  assertAuthorizedTrashParent(parent);
  const { stat: source, owner } = ownedDirectory(expected.worktree);
  if (source.dev !== expected.source_dev || source.ino !== expected.source_ino || source.birthtimeMs !== expected.source_birthtime_ms) throw new Error('authorized source incarnation changed');
  const registration = gitDirectory === null ? null : assertOwnedTrashDirectory(gitDirectory);
  if (gitDirectory !== null && dirname(gitDirectory) !== join(common, 'worktrees')) throw new Error('invalid authorized registration');
  const directory = authorizedTrashDirectory(common, parent, expected.key);
  if (process.platform === 'win32' && gitDirectory !== null) assertWindowsCleanupTree(gitDirectory, deadline);
  const lifecycle = readWorktreeRecord(common, expected.worktree, 'cleanup');
  createTrashDirectory(directory); // Exclusive operation key; an existing intent must reconcile.
  const { stat: container } = ownedDirectory(directory, true);
  if (container.dev !== source.dev || (process.platform !== 'win32' && (container.mode & 0o777) !== 0o700)) throw new Error('unsafe authorized trash');
  const receipt: AuthorizedWorktreeTrashReceipt = { protocol: 1, kind: 'repo-harness-authorized-worktree-trash', common, directory, expected,
    ...owner, container_dev: container.dev, container_ino: container.ino, worktree_dev: source.dev, worktree_ino: source.ino,
    git_directory: gitDirectory, git_directory_dev: registration?.dev ?? null, git_directory_ino: registration?.ino ?? null,
    registration_locked: locked,
    worktree_record_id: lifecycle?.id ?? null };
  publishTrashReceipt(directory, receipt);
  syncDirectoryDurably(directory); syncDirectoryDurably(parent);
  return receipt;
}
/** Read only. Missing source is never proof of completion. An incomplete intent throws, not absent. */
export function readAuthorizedWorktreeTrash(common: string, expected: AuthorizedWorktreeCleanup): AuthorizedWorktreeTrashReceipt | null {
  const parent = dirname(expected.worktree);
  if (!validAuthorization(expected, parent)) throw new Error('invalid authorized cleanup identity');
  assertAuthorizedTrashParent(parent);
  const directory = authorizedTrashDirectory(common, parent, expected.key);
  if (!present(directory)) return null;
  const { stat: container, owner } = ownedDirectory(directory, true);
  if (process.platform !== 'win32' && (container.mode & 0o777) !== 0o700) throw new Error('unsafe authorized trash permissions');
  const receipt = JSON.parse(readOwnedTrashFile(join(directory, RECEIPT), owner, true)) as AuthorizedWorktreeTrashReceipt;
  if (receipt.protocol !== 1 || receipt.kind !== 'repo-harness-authorized-worktree-trash' || receipt.common !== common || receipt.directory !== directory
    || !sameOwner(receipt, owner) || receipt.container_dev !== container.dev || receipt.container_ino !== container.ino
    || !Number.isSafeInteger(receipt.worktree_dev) || !validCleanupInode(receipt.worktree_ino)
    || receipt.worktree_dev !== expected.source_dev || receipt.worktree_ino !== expected.source_ino || typeof receipt.registration_locked !== 'boolean'
    || !validAuthorization(receipt.expected, parent) || JSON.stringify(receipt.expected) !== JSON.stringify(expected)
    || (receipt.git_directory === null ? receipt.git_directory_dev !== null || receipt.git_directory_ino !== null
      : typeof receipt.git_directory !== 'string' || dirname(receipt.git_directory) !== join(common, 'worktrees')
        || !Number.isSafeInteger(receipt.git_directory_dev) || !validCleanupInode(receipt.git_directory_ino))
    || (receipt.worktree_record_id !== null && !/^wt_[a-f0-9]{64}$/u.test(receipt.worktree_record_id))) throw new Error('authorized receipt identity changed');
  const payload = payloadDirectory(trashPayload(receipt), receipt);
  if (payload && (payload.dev !== receipt.worktree_dev || payload.ino !== receipt.worktree_ino)) throw new Error('authorized payload identity changed');
  if (readdirSync(directory).some(name => ![RECEIPT, 'worktree', 'renamed.json', 'completed.json'].includes(name))) throw new Error('unknown authorized trash content');
  return receipt;
}
function completion(receipt: AuthorizedWorktreeTrashReceipt): string {
  return JSON.stringify({ protocol: 1, kind: 'authorized_cleanup_completed', key: receipt.expected.key,
    receipt_sha256: sha256Hex(JSON.stringify(receipt)) }) + '\n';
}
export function authorizedWorktreeTrashWasRenamed(receipt: AuthorizedWorktreeTrashReceipt): boolean {
  const path = join(receipt.directory, 'renamed.json'), file = present(path);
  if (!file) return false;
  if (readOwnedTrashFile(path, receipt, true) !== completion(receipt)) throw new Error('authorized rename evidence invalid');
  return true;
}
export function recordAuthorizedWorktreeTrashRename(receipt: AuthorizedWorktreeTrashReceipt): void {
  if (authorizedWorktreeTrashWasRenamed(receipt)) return;
  const payload = assertOwnedTrashDirectory(trashPayload(receipt));
  if (payload.dev !== receipt.worktree_dev || payload.ino !== receipt.worktree_ino) throw new Error('authorized payload changed before rename record');
  writeTrashFile(join(receipt.directory, 'renamed.json'), completion(receipt));
  syncDirectoryDurably(receipt.directory);
}
export function authorizedWorktreeTrashCompleted(receipt: AuthorizedWorktreeTrashReceipt): boolean {
  const path = join(receipt.directory, 'completed.json'), file = present(path);
  if (!file) return false;
  if (readOwnedTrashFile(path, receipt, true) !== completion(receipt) || present(trashPayload(receipt)) || !authorizedWorktreeTrashWasRenamed(receipt)) throw new Error('authorized completion invalid');
  return true;
}
/** Keep the immutable receipt and completion tombstone for stable-key result recovery. */
export function completeAuthorizedWorktreeTrash(receipt: AuthorizedWorktreeTrashReceipt, deadline: number, options: WorktreeRemovalOptions): void {
  if (authorizedWorktreeTrashCompleted(receipt)) return;
  if (!authorizedWorktreeTrashWasRenamed(receipt)) throw new Error('authorized source rename is unproven');
  deletePayload(trashPayload(receipt), deadline, options);
  syncDirectoryDurably(receipt.directory);
  writeTrashFile(join(receipt.directory, 'completed.json'), completion(receipt));
  syncDirectoryDurably(receipt.directory);
}
