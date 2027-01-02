#!/usr/bin/env bun
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pin from '../src/core/tools/huacnlee-cargo.json';

const windows = process.platform === 'win32';
const file = windows ? 'install.ps1' : 'install.sh';

/** The pinned bytes are written as a local file. RemoteSigned applies only to this PowerShell process;
 * MachinePolicy/UserPolicy still take precedence. Never persist or bypass execution policy. */
export function cargoInstallerCommand(windows: boolean, script: string, version: string): { command: string; args: string[] } {
  return windows
    ? { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', script, '-Version', version] }
    : { command: '/bin/sh', args: [script, '--version', version] };
}

export async function installCargo() {
  const url = `https://github.com/huacnlee/cargo/releases/download/v${pin.version}/${file}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Installer download failed: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== pin.installer_sha256[file]) {
    throw new Error('Cargo installer checksum mismatch. Nothing was installed.');
  }
  const directory = mkdtempSync(join(tmpdir(), 'rh-cargo-'));
  try {
    const script = join(directory, file);
    writeFileSync(script, bytes, { mode: 0o600 });
    const env: NodeJS.ProcessEnv = { ...process.env, CARGO_FORK_AUTO_UPDATE: '0' };
    delete env.CARGO_FORK_INSTALL_DIR;
    const { command, args } = cargoInstallerCommand(windows, script, pin.version);
    try {
      execFileSync(command, args, { cwd: directory, env, stdio: 'inherit' });
    } catch (error) {
      if (windows) console.error('Installer did not complete. If PowerShell script policy prevents execution, use an administrator-approved installation path; RH does not modify permanent or Group Policy settings.');
      throw error;
    }
    console.log('Run rh run check-agent-tooling to verify the active Cargo on PATH.');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length) {
    console.log(`Usage: rh run install-huacnlee-cargo\nInstalls v${pin.version} in the user Cargo bin directory. The upstream installer disables rustup automatic self-update; on Unix it also configures a guard. Windows supports x86_64 and respects Group Policy.`);
    process.exitCode = args.length === 1 && ['-h', '--help'].includes(args[0]!) ? 0 : 1;
  } else {
    await installCargo();
  }
}
