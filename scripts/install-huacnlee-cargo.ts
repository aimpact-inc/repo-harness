#!/usr/bin/env bun
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pin from '../src/core/tools/huacnlee-cargo.json';

const windows = process.platform === 'win32';
const file = windows ? 'install.ps1' : 'install.sh';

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
    execFileSync(windows ? 'powershell.exe' : '/bin/sh', windows
      ? ['-NoProfile', '-File', script, '-Version', pin.version]
      : [script, '--version', pin.version], { cwd: directory, env, stdio: 'inherit' });
    console.log('Run rh run check-agent-tooling to verify the active Cargo on PATH.');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length) {
    console.log(`Usage: rh run install-huacnlee-cargo\nInstalls v${pin.version} in the user Cargo bin directory. On Unix the installer configures a guard and disables rustup automatic self-update.`);
    process.exitCode = args.length === 1 && ['-h', '--help'].includes(args[0]!) ? 0 : 1;
  } else {
    await installCargo();
  }
}
