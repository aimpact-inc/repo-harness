import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { sha256Hex, sha256Prefixed } from '../../core/evidence/sha256';
import { HostConfigError, sameExpected, type ExpectedFile, type HostPath } from '../../core/host-config/types';
import { publishFileByRename } from '../atomic-append';
import { isObject, isSha } from './ledger-validation';
import { expectedOf, isRepositoryLedgerKey, legacyRepositoryExcludesPathAt, observeFile, putVault, removeTarget, replaceTarget, repositoryLedgerLayout, resolveHostPath, vaultPath, type HostConfigPaths } from './store';

interface FileSnapshot {
  readonly before: ExpectedFile;
  readonly from: ExpectedFile;
  readonly to: ExpectedFile;
  readonly mode: number | null;
}

const transactionFiles = new AsyncLocalStorage<string>();

export function withHostConfigFileTransaction<T>(root: string, run: () => T): T {
  return transactionFiles.run(root, run);
}

export function activeHostConfigFileTransaction(): string | undefined {
  return transactionFiles.getStore();
}

function snapshotsPath(root: string): string {
  return join(root, 'host-config-files.json');
}

function backupPath(root: string, path: string): string {
  return join(root, `host-config-file-${sha256Hex(path)}`);
}

function writeCopy(path: string, bytes: Buffer): void {
  publishFileByRename(path, bytes, `${path}.${randomUUID()}.tmp`);
}

function isExpected(value: unknown): value is ExpectedFile {
  return isObject(value) && (value.existed === false || (value.existed === true && isSha(value.sha256)));
}

function isSnapshot(value: unknown): value is FileSnapshot {
  return isObject(value) && isExpected(value.before) && isExpected(value.from) && isExpected(value.to)
    && (value.before.existed ? Number.isInteger(value.mode) && Number(value.mode) >= 0 && Number(value.mode) <= 0o777 : value.mode === null);
}

function readSnapshots(root: string): Record<string, FileSnapshot> {
  const path = snapshotsPath(root);
  const { observation, bytes } = observeFile(path);
  if (!observation.existed) return {};
  const value: unknown = JSON.parse(bytes?.toString('utf8') ?? 'null');
  if (!isObject(value) || !Object.values(value).every(isSnapshot)) {
    throw new HostConfigError('host_config_invalid_state', `invalid transaction file snapshots: ${path}`);
  }
  return value as Record<string, FileSnapshot>;
}

/** Keep the first observed bytes before this transaction changes a file or its fragment records. */
export function snapshotHostConfigWrite(path: string, from: ExpectedFile, before: Buffer | null, after: Buffer | null): void {
  const root = transactionFiles.getStore();
  if (root === undefined) return;
  const snapshots = readSnapshots(root);
  const previous = snapshots[path];
  if (previous && !sameExpected(from, previous.from) && !sameExpected(from, previous.to)) {
    throw new HostConfigError('host_config_target_changed', `the target changed during the transaction: ${path}`);
  }
  const mode = previous ? previous.mode : before === null ? null : lstatSync(path).mode & 0o777;
  if (!previous && before !== null) writeCopy(backupPath(root, path), before);
  const to: ExpectedFile = after === null ? { existed: false } : { existed: true, sha256: sha256Prefixed(after) };
  writeCopy(snapshotsPath(root), Buffer.from(JSON.stringify({ ...snapshots, [path]: { before: previous?.before ?? from, from, to, mode } })));
}

function readBackup(root: string, path: string, expected: ExpectedFile): Buffer {
  const copy = backupPath(root, path);
  const { observation, bytes } = observeFile(copy);
  if (bytes === null || !sameExpected(expectedOf(observation, copy), expected)) throw new Error('the pre-transaction copy is missing or changed');
  return bytes;
}

/** Allow the ignore migration's private state within the harness directory. */
function isIgnoreMigrationState(paths: HostConfigPaths, path: string): boolean {
  const key = basename(dirname(path));
  return path === legacyRepositoryExcludesPathAt(paths.harness)
    || (isRepositoryLedgerKey(key) && path === repositoryLedgerLayout(paths.harness, key).ledger);
}

function restoreFile(paths: HostConfigPaths, root: string, path: HostPath, snapshot: FileSnapshot): void {
  // A ledger-only refresh claimed no file write to undo, even if the user changed the file again.
  if (sameExpected(snapshot.before, snapshot.from) && sameExpected(snapshot.from, snapshot.to)) return;
  const resolved = isIgnoreMigrationState(paths, path)
    ? join(realpathSync.native(dirname(path)), basename(path)) : resolveHostPath(paths, path);
  if (resolved !== path) throw new Error('the path now resolves to a different entry');
  const current = expectedOf(observeFile(path).observation, path);
  if (sameExpected(current, snapshot.before)
    && (!current.existed || (lstatSync(path).mode & 0o777) === snapshot.mode)) return;
  if (current.existed && !sameExpected(current, snapshot.from) && !sameExpected(current, snapshot.to)) {
    throw new Error('the file changed after the transaction wrote it');
  }
  if (!snapshot.before.existed) {
    removeTarget(path, current);
    return;
  }
  const bytes = readBackup(root, path, snapshot.before);
  if (!current.existed) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  replaceTarget(path, bytes, current, undefined, (staged) => chmodSync(staged, snapshot.mode!));
}

export function restoreHostConfigFiles(paths: HostConfigPaths, root: string, unresolved: string[]): ReadonlySet<string> {
  // Undo later writes first, so the user-level ignore block comes back before repository excludes change.
  const snapshots = Object.entries(readSnapshots(root)).reverse();
  for (const [path, snapshot] of snapshots) {
    try { restoreFile(paths, root, path as HostPath, snapshot); }
    catch (error) {
      const message = `${path}: ${error instanceof Error ? error.message : String(error)}`;
      if (!snapshot.before.existed) { unresolved.push(message); continue; }
      try {
        // A released parent may remove its transaction directory after the candidate exits.
        const recovery = vaultPath(paths, putVault(paths, readBackup(root, path, snapshot.before)));
        unresolved.push(`${message}. Recovery copy: ${recovery}`);
      } catch (recoveryError) {
        unresolved.push(`${message}. Pre-transaction copy: ${backupPath(root, path)} (${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)})`);
      }
    }
  }
  return new Set(snapshots.map(([path]) => path));
}
