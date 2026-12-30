import { closeSync, constants, fsyncSync, openSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { decodeEffectiveSeats, describeEffectiveSeatsFailure } from '../../../core/board/seats-dispatch/seat-overrides';
import { syncDirectoryDurably } from '../../../effects/atomic-append';
import { writeAllSync } from '../../../effects/write-all-sync';
import { readGlobalConfiguration } from '../../../effects/configuration/global-configuration';
import { CLI_NAME } from "../../../core/skill-surface/cli-name";
import type { GlobalRuntimeStep } from './types';

export const VERIFY_SEATS_CONFIG_STEP = 'verify seats configuration';
export const MIGRATE_SEATS_STEP = 'migrate seats configuration';

/**
 * Decode the stored seats section with this release's strict schema after migrations run.
 * Never rewrites `~/.repo-harness/config.json`; refuses to commit an update whose seats
 * section this release will reject at launch, naming the refused key and repair command.
 */
export function verifySeatsConfiguration(env: NodeJS.ProcessEnv): GlobalRuntimeStep {
  const step = VERIFY_SEATS_CONFIG_STEP;
  let config: Record<string, unknown>;
  try {
    ({ config } = readGlobalConfiguration(env));
  } catch (error) {
    return { step, status: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
  if (config.seats === undefined && config.seat_overrides === undefined) {
    return { step, status: 'skipped', detail: 'No stored seats configuration.' };
  }
  try {
    decodeEffectiveSeats(config);
    return { step, status: 'ok', detail: 'Stored seats configuration is valid for this release.' };
  } catch (error) {
    const failure = describeEffectiveSeatsFailure(error, config);
    if (failure === null) {
      return { step, status: 'failed', detail: error instanceof Error ? error.message : String(error) };
    }
    const repair = failure.code === 'seats_config_migration_required'
      ? ''
      : ` Repair: ${failure.repair_command}, then rerun ${CLI_NAME} update.`;
    return {
      step,
      status: 'failed',
      detail: `${failure.code}: ${failure.message}${repair}`,
    };
  }
}

/** Save the text that an update migration replaces, beside its file. */
export function writeUpdateBackup(path: string, text: string): string {
  const backup = `${path}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}-update`;
  let fd: number;
  try {
    fd = openSync(backup, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Cannot create backup ${backup}: path already exists. Move or remove it and retry the update.`);
    }
    throw error;
  }
  try {
    try {
      writeAllSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    try { unlinkSync(backup); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `Cannot remove incomplete backup ${backup}: ${String(cleanupError)}`);
    }
    throw error;
  }
  syncDirectoryDurably(dirname(backup));
  return backup;
}
