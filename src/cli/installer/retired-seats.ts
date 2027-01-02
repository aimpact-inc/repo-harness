import { closeSync, fsyncSync, lstatSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { renderJsonObjectUpdate } from '../../core/evidence/json-object-update';
import { decodeEffectiveSeats, retiredEffectiveSeatsReset } from '../../core/board/seats-dispatch/seat-overrides';
import { SeatsConfigMigrationRequiredError } from '../../core/board/seats-dispatch/seats-settings-migration';
import { globalConfigurationPath, mutateGlobalConfiguration, readGlobalConfiguration } from '../../effects/configuration/global-configuration';
import type { RuntimeTransactionContext } from '../../effects/locking/runtime-transaction-lock';
import { syncDirectoryDurably } from '../../effects/atomic-append';
import { writeAllSync } from '../../effects/write-all-sync';

/** A valid ignored historical key must not trigger a repair banner. Only offer a clean
 * reset when the actual runtime refuses recognized obsolete settings and the complete
 * proposed reset passes the same runtime resolver. */
function retiredConfiguration(config: Record<string, unknown>): Record<string, unknown> | null {
  try { decodeEffectiveSeats(config, false); return null; }
  catch(error) { if (!(error instanceof SeatsConfigMigrationRequiredError)) return null; }
  try { return retiredEffectiveSeatsReset(config); }
  catch { return null; }
}

export function planRetiredSeats(env: NodeJS.ProcessEnv): string | null {
  try {
    const path = globalConfigurationPath(env);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || !lstatSync(dirname(path), { throwIfNoEntry: false })?.isDirectory()) return null;
    const stored = readGlobalConfiguration(env);
    return retiredConfiguration(stored.config) === null ? null : `${stored.path}#retired-seats`;
  } catch { return null; }
}

/** Called only by explicit clean reinstall; preserve exact original bytes before changing the selected members. */
export function retireSeats(env: NodeJS.ProcessEnv, runtimeLock: RuntimeTransactionContext, archive: string): boolean {
  return mutateGlobalConfiguration(env, config => {
    const next = retiredConfiguration(config);
    return next === null ? { value: false } : { config: next, value: true };
  }, { runtimeLock, render: renderJsonObjectUpdate, beforeWrite: (_path, text) => {
    const target = join(archive, 'config-before-seat-retirement.json');
    const fd = openSync(target, 'wx', 0o600);
    try { writeAllSync(fd, Buffer.from(text, 'utf8')); fsyncSync(fd); }
    finally { closeSync(fd); }
    syncDirectoryDurably(dirname(target));
  } }).value;
}
