import { parseJsonText } from '../../core/evidence/file-syntax';
import { HostConfigError, type CodegraphRetirementHost } from '../../core/host-config/types';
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
  /** Recorded configuration files absent on disk. */
  readonly absentRestorePaths?: readonly string[];
  /** Recorded configuration paths with dangling symlinks. */
  readonly danglingLinkPaths?: readonly string[];
}

/** Preserve the unsupported configuration. Do not run a historical bridge or alter user files. */
export function formatCodegraphRecoveryAction(
  hints: CodegraphRecoveryHints = {},
): string {
  const paths = [...new Set([...(hints.absentRestorePaths ?? []), ...(hints.danglingLinkPaths ?? [])])];
  const dangling = hints.danglingLinkPaths?.length ? 'dangling symlink recorded; ' : '';
  const review = paths.length ? `review the recorded configuration paths (${paths.join(', ')}); ` : '';
  return dangling + review + 'preserve existing host and project data; a fresh install in a clean host environment is required';
}

/** Fail-closed error when a host fails the per-host CodeGraph retirement gate. */
export function codegraphRetirementGateError(
  hosts: readonly CodegraphRetirementHost[],
  detail: string,
  storePath: string,
  hints: CodegraphRecoveryHints = {},
): HostConfigError {
  const hostList = hosts.length ? ` (${hosts.join(', ')})` : '';
  const action = formatCodegraphRecoveryAction(hints);
  return new HostConfigError(
    'host_config_invalid_state',
    `CodeGraph host-config retirement is incomplete for host${hosts.length === 1 ? '' : 's'}${hostList}: ${detail} (${storePath}); ${action}. No automatic migration is supported`,
  );
}
