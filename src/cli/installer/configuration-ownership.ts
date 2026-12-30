import { parseJsonText } from '../../core/evidence/file-syntax';
import { HostConfigError, type CodegraphRetirementHost } from '../../core/host-config/types';
import { upgradeBridgeCommand } from '../../core/host-config/upgrade-floor';
import { CLI_NAME } from '../../core/skill-surface/cli-name';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { retryWindowsSharingRace } from '../../effects/atomic-append';
import { requireHome } from '../../effects/repo-harness-home';
import { dirname, join, relative, resolve, sep } from 'path';
import { randomUUID } from 'crypto';

/**
 * The scope root owns the configuration files and their receipt: the account
 * home for host installs, or one repository root for project setup.
 */
export const hostConfigurationRoot = (env: NodeJS.ProcessEnv = process.env): string => requireHome(env);

export const configurationReceiptPath = (root: string): string =>
  join(root, '.repo-harness', 'configuration-restore.json');

export function assertConfigurationPath(path: string, root: string): void {
  const base = resolve(root);
  const rel = relative(base, resolve(path));
  if (!rel) return;
  if (rel === '..' || rel.startsWith(`..${sep}`) || resolve(path) !== path) throw new Error(`unsafe configuration path: ${path}`);
  let current = base;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) throw new Error(`refusing symlink configuration path: ${current}`);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

export function writePrivateConfiguration(path: string, content: string, root: string): void {
  assertConfigurationPath(path, root);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
    retryWindowsSharingRace(() => renameSync(temp, path));
    chmodSync(path, 0o600);
  } finally { if (existsSync(temp)) unlinkSync(temp); }
}

/** The receipt that releases before the host-config ledger wrote, unvalidated; null when it does not exist. */
export function readRawConfigurationReceipt(root: string): unknown {
  const path = configurationReceiptPath(root);
  assertConfigurationPath(path, root);
  return existsSync(path) ? parseJsonText(readFileSync(path, 'utf8'), path) : null;
}

export interface CodegraphRecoveryHints {
  /** Recorded host config files that are absent on disk and need `rh config restore <path>` on 0.40.2 before the bridge update can record the marker. */
  readonly absentRestorePaths?: readonly string[];
  /** Recorded host config paths that are dangling symlinks and must be repaired or removed before retrying the bridge. */
  readonly danglingLinkPaths?: readonly string[];
}

function formatShellPath(path: string): string {
  return /^[A-Za-z0-9_./~:-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
}

/** Recovery guidance that installs repo-harness 0.40.2 and completes CodeGraph retirement for the failing hosts. */
export function codegraphRetirementRecoveryCommand(
  hosts: readonly CodegraphRetirementHost[],
  hasInstallState: boolean,
  hints: CodegraphRecoveryHints = {},
): string {
  const restorePaths = [...new Set([...(hints.absentRestorePaths ?? []), ...(hints.danglingLinkPaths ?? [])])];
  const restoreSteps = restorePaths.map((path) => `${CLI_NAME} config restore ${formatShellPath(path)}`);
  if (hasInstallState) return upgradeBridgeCommand(restoreSteps);
  return hosts.length === 1 && hosts[0] === 'antigravity'
    ? upgradeBridgeCommand(restoreSteps, `${CLI_NAME} update --target antigravity`)
    : upgradeBridgeCommand([...restoreSteps, `${CLI_NAME} install --no-cli`]);
}

/** Actionable recovery phrase, including dangling-link repair instructions when applicable. */
export function formatCodegraphRecoveryAction(
  hosts: readonly CodegraphRetirementHost[],
  hasInstallState: boolean,
  hints: CodegraphRecoveryHints = {},
): string {
  const command = codegraphRetirementRecoveryCommand(hosts, hasInstallState, hints);
  const dangling = [...new Set(hints.danglingLinkPaths ?? [])];
  if (dangling.length > 0) {
    return `repair or remove the dangling symlink (${dangling.join(', ')}), then run: ${command}`;
  }
  return `run: ${command}`;
}

/** Fail-closed error when a host fails the per-host CodeGraph retirement gate. */
export function codegraphRetirementGateError(
  hosts: readonly CodegraphRetirementHost[],
  detail: string,
  storePath: string,
  hasInstallState: boolean,
  hints: CodegraphRecoveryHints = {},
): HostConfigError {
  const hostList = hosts.length ? ` (${hosts.join(', ')})` : '';
  const action = formatCodegraphRecoveryAction(hosts, hasInstallState, hints);
  return new HostConfigError(
    'host_config_invalid_state',
    `CodeGraph host-config retirement is incomplete for host${hosts.length === 1 ? '' : 's'}${hostList}: ${detail} (${storePath}); ${action}, then update to this release`,
  );
}
