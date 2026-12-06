// The notify file writers: `herdr notify install` writes the config and, as its last step, the
// install record; the relay writes the delivery record. The paths and readers are in notify-read.ts.

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import { retryWindowsSharingRace } from '../atomic-append.ts';
import { RH_NOTIFY_RELAY } from './herdr-labels.ts';
import { NOTIFY_INSTALL_RECORD_KIND, notifyInstallRecordPath } from './notify-read.ts';

interface PrivateFileOptions {
  readonly platform?: NodeJS.Platform;
  readonly stageWindowsFile?: (path: string) => void;
}

function stagePrivateWindowsFile(path: string): void {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) throw new Error('Could not create a private Windows notify file.');
  const script = `
$ErrorActionPreference = 'Stop'
$path = $env:RH_PRIVATE_FILE
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$fullControl = [System.Security.AccessControl.FileSystemRights]::FullControl
$acl = [System.Security.AccessControl.FileSecurity]::new()
$acl.SetOwner($user)
$acl.SetAccessRuleProtection($true, $false)
$acl.SetAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($user, $fullControl, 'Allow'))
$stream = [System.IO.FileStream]::new($path, 'CreateNew', 'WriteData', 'None', 4096, 'None', $acl)
$stream.Dispose()

$actual = [System.IO.File]::GetAccessControl($path)
$descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($actual.GetSecurityDescriptorBinaryForm(), 0)
$dacl = $descriptor.DiscretionaryAcl
if (!$actual.AreAccessRulesProtected -or $descriptor.Owner.Value -ne $user.Value -or $dacl.Count -ne 1) { exit 1 }
$rule = $dacl[0]
if ($rule.AceType -ne 'AccessAllowed' -or $rule.AceFlags -ne 'None' -or $rule.SecurityIdentifier.Value -ne $user.Value -or $rule.AccessMask -ne $fullControl) { exit 1 }
`;
  const result = spawnSync(win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { env: { SystemRoot: systemRoot, RH_PRIVATE_FILE: path }, stdio: 'ignore', timeout: 10_000, windowsHide: true });
  if (result.status !== 0) throw new Error('Could not create a private Windows notify file.');
}

/** Atomic private write. A symlink at the directory or the target is refused. */
export function writePrivateFile(target: string, text: string, options: PrivateFileOptions = {}): void {
  const windows = (options.platform ?? process.platform) === 'win32';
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
  } finally {
    try { unlinkSync(temporary); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

export function writeNotifyInstallRecord(env: NodeJS.ProcessEnv = process.env): void {
  writePrivateFile(notifyInstallRecordPath(env), `${JSON.stringify({ protocol: 2, kind: NOTIFY_INSTALL_RECORD_KIND, name: RH_NOTIFY_RELAY.name, labels: RH_NOTIFY_RELAY.labels })}\n`);
}
