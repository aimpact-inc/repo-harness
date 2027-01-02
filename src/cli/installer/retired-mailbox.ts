import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { repoHarnessHome } from '../../effects/repo-harness-home';
import { acquireExclusiveDirectoryLock } from '../../effects/locking/exclusive-directory-lock';

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
// Exact released 0.46 mailbox-v1.sql schema fingerprint, with SQL whitespace
// normalized. This is retirement evidence, not a schema migration.
const RELEASED_V1_SCHEMA = '7979d159344a27a59b829235bd11a35ef82d107df59acd5e96c5aa74c686a583';
interface SchemaRow { type: string; name: string; tbl_name: string; sql: string | null }

export interface RetiredMailbox { readonly root: string; readonly path: string }

/** Inspect only the configured RH-private mailbox. Unknown schema, links,
 * sidecars or unrecognized data are never declared safe to retire. */
export function planRetiredMailbox(env: NodeJS.ProcessEnv): RetiredMailbox | null {
  try { return inspectRetiredMailbox(env); } catch { return null; }
}

function inspectRetiredMailbox(env: NodeJS.ProcessEnv): RetiredMailbox | null {
  const configuredRoot = repoHarnessHome(env);
  const rootEntry = stat(configuredRoot);
  if (!rootEntry?.isDirectory() || rootEntry.isSymbolicLink()) return null;
  const root = realpathSync(configuredRoot);
  const directory = join(root, 'mailbox');
  if (!stat(directory)?.isDirectory() || stat(directory)?.isSymbolicLink()) return null;
  const path = join(directory, 'mailbox.sqlite');
  const before = stat(path);
  if (!before?.isFile() || before.isSymbolicLink()) return null;
  // The released daemon used DELETE journal mode; a live or hot sidecar is
  // not an archive of coherent bytes. Do not checkpoint or unlink it here.
  if (['-journal', '-wal', '-shm'].some(suffix => stat(path + suffix))) return null;
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true, create: false });
    if (db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version !== 1) return null;
    const rows = db.query<SchemaRow, []>("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all()
      .map(row => ({ ...row, sql: row.sql?.replace(/IF NOT EXISTS /gu, '').replace(/;\s*$/u, '').replace(/\s+/gu, ' ').trim() ?? null }));
    if (createHash('sha256').update(JSON.stringify(rows)).digest('hex') !== RELEASED_V1_SCHEMA) return null;
  } catch { return null; }
  finally { db?.close(); }
  const after = stat(path);
  if (!after?.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
    || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
    || ['-journal', '-wal', '-shm'].some(suffix => stat(path + suffix))) return null;
  return { root, path };
}

/** Take the exact daemon ownership lock, then re-observe the retirement
 * candidate. A live daemon is an actual concurrent writer, not a new gate. */
export function withRetiredMailboxLock<T>(mailbox: RetiredMailbox, run: () => T): T {
  const lock = acquireExclusiveDirectoryLock(mailbox.root, 'mailbox/daemon.lock', {
    reclaimStaleEmptyDirectory: true, waitTimeoutMs: 1,
  });
  try { lock.assertOwned(); return run(); } finally { lock.release(); }
}
