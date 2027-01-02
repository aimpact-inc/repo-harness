import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { version as PACKAGE_VERSION } from '../../../package.json';
import { isRecord } from '../../core/evidence/is-record';
import { HostConfigError } from '../../core/host-config/types';
import { upgradeFloorRefusal } from '../../core/host-config/upgrade-floor';
import { readRecordedInstallState } from '../../effects/host-config/install-state';
import { assertLedgerFloor, hostConfigPaths, readLedger, repositoryLedgers } from '../../effects/host-config/store';
import { globalRuntimeScope, withRuntimeTransactionLock, type RuntimeTransactionLock } from '../../effects/locking/runtime-transaction-lock';
import { configurationReceiptPath, hostConfigurationRoot, readRawConfigurationReceipt } from './configuration-ownership';
import { recoverRetiredAgentFleet, retireHistoricalCreatedRules } from './install-profile';

/** The ownership stores that releases before the host-config ledger wrote; an update to the bridge release moves and removes them. */
function retiredOwnershipRecords(env: NodeJS.ProcessEnv): string | null {
  const home = hostConfigurationRoot(env);
  const fleet = join(home, '.repo-harness', 'agent-fleet-user-managed.json');
  if (existsSync(fleet)) return `${fleet} holds ownership records that the host-config ledger replaced`;
  const receipt = readRawConfigurationReceipt(home);
  if (receipt === null) return null;
  const path = configurationReceiptPath(home);
  if (!isRecord(receipt) || receipt.protocol !== 1 || !Array.isArray(receipt.changes)) {
    throw new HostConfigError('host_config_invalid_state', `invalid configuration receipt: ${path}`);
  }
  // The bridge release keeps an empty `pending` block after the user restored each fragment and removed its entry.
  if (receipt.pending !== undefined && !(isRecord(receipt.pending) && Array.isArray(receipt.pending.before) && receipt.pending.before.length === 0)) {
    return `the "pending" block of ${path} holds an interrupted configuration change (restore each fragment from its value, then remove its entry from the block)`;
  }
  return receipt.changes.some((entry) => !isRecord(entry) || entry.active !== false) ? `${path} holds ownership records that the host-config ledger replaced` : null;
}

/**
 * Refuses an installation from before the direct-upgrade floor, before any
 * write. The install state and the host ledger refuse their older protocols
 * themselves. A repository ledger counts also when no command names that
 * repository: only the bridge release moves it. This also refuses a host that
 * has only an older store.
 */
export function assertDirectUpgrade(env: NodeJS.ProcessEnv): void {
  readRecordedInstallState(env);
  readLedger(hostConfigPaths(env));
  for (const ledger of repositoryLedgers(env)) assertLedgerFloor(ledger);
  const records = retiredOwnershipRecords(env);
  if (records === null) return;
  throw new HostConfigError('host_config_invalid_state',
    upgradeFloorRefusal(records, PACKAGE_VERSION));
}

/** Takes the global runtime lock after the floor check, because the lock creates a directory. `run` checks again under the lock. */
export function withHostStateLock<T>(env: NodeJS.ProcessEnv, run: (lock: RuntimeTransactionLock) => T): T {
  assertDirectUpgrade(env);
  return withRuntimeTransactionLock(globalRuntimeScope(env), run);
}

/** The first step of each lock-holding entry point: the floor check, then the end of a retirement that stopped before its last write. */
export function prepareHostState(env: NodeJS.ProcessEnv, parentTransaction?: string): void {
  assertDirectUpgrade(env);
  recoverRetiredAgentFleet(env, parentTransaction);
  // A parent owns an existing snapshot. Only the direct, lock-held lifecycle
  // may commit independent historical retirement before its new snapshot.
  if (parentTransaction === undefined) {
    const retired = retireHistoricalCreatedRules(env);
    if (retired.length) {
      const kept = retired.filter(entry => entry.action === 'kept_edited');
      console.error(`[setup] retired ${retired.length} former RH rule ownership record(s).` +
        (kept.length ? ` Preserved ${kept.length} customized or unproved file(s): no manual deletion needed.` : ''));
    }
  }
}
