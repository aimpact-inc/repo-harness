// The notify file writers: `herdr notify install` writes the config and, as its last step, the
// install record; the relay writes the delivery record. The paths and readers are in notify-read.ts.

import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { retryWindowsSharingRace } from '../atomic-append.ts';
import { stagePrivateWindowsFile, WindowsPrivateAclTimeoutError } from '../git/windows-private-acl.ts';
import { RH_NOTIFY_RELAY } from './herdr-labels.ts';
import { NOTIFY_INSTALL_RECORD_KIND, notifyInstallRecordPath } from './notify-read.ts';

interface PrivateFileOptions {
  readonly platform?: NodeJS.Platform;
  readonly stageWindowsFile?: (path: string) => void;
}

const MAX_PENDING_STAGED_TEMP_CLEANUP = 32;
const pendingStagedTempCleanup = new Set<string>();

function drainPendingStagedTempCleanup(): void {
  for (const stale of [...pendingStagedTempCleanup]) {
    try {
      unlinkSync(stale);
      pendingStagedTempCleanup.delete(stale);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        pendingStagedTempCleanup.delete(stale);
      }
    }
  }
}

/** Atomic private write. A symlink at the directory or the target is refused. */
export function writePrivateFile(target: string, text: string, options: PrivateFileOptions = {}): void {
  const windows = (options.platform ?? process.platform) === 'win32';
  if (windows) drainPendingStagedTempCleanup();
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('The notify directory must be a directory.');
  if (!windows) chmodSync(dir, 0o700);
  try {
    const existing = lstatSync(target);
    if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('A notify file must be a regular file.');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const temporary = join(dir, `.notify-${randomUUID()}`);
  let failed = false;
  let stagingTimedOut = false;
  try {
    // Set the DACL at creation so a broader inherited ACL can never grant an early read handle.
    if (windows) (options.stageWindowsFile ?? stagePrivateWindowsFile)(temporary);
    const fd = openSync(temporary, windows ? 'r+' : 'wx', 0o600);
    try {
      if (!windows) fchmodSync(fd, 0o600);
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    retryWindowsSharingRace(() => renameSync(temporary, target));
  } catch (error) {
    failed = true;
    stagingTimedOut = error instanceof WindowsPrivateAclTimeoutError;
    throw error;
  } finally {
    try { retryWindowsSharingRace(() => unlinkSync(temporary)); }
    catch (error) {
      if (stagingTimedOut) {
        // A killed Windows ACL child can create this call's unique .notify-<uuid> after unlinkSync sees ENOENT.
        // Remember only this call's own temp path so a later writePrivateFile call in this process can remove it.
        if (pendingStagedTempCleanup.size >= MAX_PENDING_STAGED_TEMP_CLEANUP) {
          const oldest = pendingStagedTempCleanup.values().next().value;
          if (oldest !== undefined) pendingStagedTempCleanup.delete(oldest);
        }
        pendingStagedTempCleanup.add(temporary);
      }
      if (!failed && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

export function writeNotifyInstallRecord(env: NodeJS.ProcessEnv = process.env): void {
  writePrivateFile(notifyInstallRecordPath(env), `${JSON.stringify({ protocol: 2, kind: NOTIFY_INSTALL_RECORD_KIND, name: RH_NOTIFY_RELAY.name, labels: RH_NOTIFY_RELAY.labels })}\n`);
}
