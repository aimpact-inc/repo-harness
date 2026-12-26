import { sha256Prefixed } from '../../core/evidence/sha256';
import type { RecoveryCopy } from '../../core/host-config/types';
import { releasedIgnoreLines } from '../upgrade/released-values';
import { putVault, readLedger, vaultPath, writeLedger, type HostConfigPaths } from './store';

export interface BlockRecovery {
  readonly selectors: readonly string[];
  readonly copy: string;
  readonly lines: readonly string[];
}

export function removedIgnoreLines(block: string, project: boolean, replacement = ''): string[] {
  const known = new Set([...releasedIgnoreLines(project), ...replacement.split(/\r?\n/)]);
  return block.split(/\r?\n/).slice(1, -1).filter(line => line !== '' && !known.has(line));
}

/** Preview and apply name the same content-addressed copy. Only apply stores bytes. */
export function blockRecovery(paths: HostConfigPaths, bytes: Buffer, selectors: readonly string[], lines: readonly string[] = []): BlockRecovery {
  return { selectors, copy: vaultPath(paths, sha256Prefixed(bytes)), lines };
}

export function recoveryNotice(path: string, recovery: BlockRecovery): string {
  const removed = recovery.lines.length ? ` (removed ignore lines: ${recovery.lines.map(line => JSON.stringify(line)).join(', ')})` : '';
  return `replaced-edited:${path} (copy: ${recovery.copy}; put your own rules outside the markers)${removed}`;
}

/** Keep this copy independently of restore baselines and of later writes to the same file. */
export function recoveryCopy(paths: HostConfigPaths, file: string, bytes: Buffer): RecoveryCopy {
  return { file, sha256: putVault(paths, bytes), at: new Date().toISOString() };
}

/** For writers outside the fragment gate. The caller holds the runtime lock. */
export function recordBlockRecovery(paths: HostConfigPaths, file: string, bytes: Buffer): void {
  const ledger = readLedger(paths);
  const copy = recoveryCopy(paths, file, bytes);
  writeLedger(paths, { ...ledger, recovery: [...ledger.recovery, copy] });
}
