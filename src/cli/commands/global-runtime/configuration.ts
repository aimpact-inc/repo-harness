import { closeSync, constants, fsyncSync, openSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrateDocsHostSettings } from '../../../core/board/seats-dispatch/agents-settings';
import type { RuntimeTransactionContext } from '../../../effects/locking/runtime-transaction-lock';
import { decodeEffectiveSeats, describeEffectiveSeatsFailure } from '../../../core/board/seats-dispatch/seat-overrides';
import { migrateAutopilotState } from '../../../effects/board/seats-dispatch/autopilot-store';
import { syncDirectoryDurably } from '../../../effects/atomic-append';
import { writeAllSync } from '../../../effects/write-all-sync';
import { mutateGlobalConfiguration, readGlobalConfiguration } from '../../../effects/configuration/global-configuration';
import { expectedOf, hostConfigPaths, observeFile, resolveHostPath } from '../../../effects/host-config/store';
import { snapshotHostConfigWrite } from '../../../effects/host-config/transaction-files';
import { renderJsonObjectUpdate } from "../../../core/evidence/json-object-update";
import { CLI_NAME } from "../../../core/skill-surface/cli-name";
import { readRepoHarnessRegistryStrictSnapshot } from '../../../effects/repo-registry';
import type { GlobalRuntimeStep } from './types';

export const VERIFY_SEATS_CONFIG_STEP = 'verify seats configuration';
export const MIGRATE_SEATS_STEP = 'migrate seats configuration';
export const MIGRATE_AUTOPILOT_STEP = 'migrate auto-pilot state';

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

/** Update removes the retired `brainRoot` key once. That key is the only member it edits; every other byte stays. */
export function removeBrainRootConfiguration(env: NodeJS.ProcessEnv, runtimeLock?: RuntimeTransactionContext, beforeWrite?: (path: string, text: string) => void): boolean {
  return mutateGlobalConfiguration(env, config => (Object.hasOwn(config, 'brainRoot')
    ? { config: Object.fromEntries(Object.entries(config).filter(([key]) => key !== 'brainRoot')), value: true }
    : { value: false }), { runtimeLock, beforeWrite, render: renderJsonObjectUpdate }).value;
}

export function removeDocsHostConfiguration(env: NodeJS.ProcessEnv, runtimeLock?: RuntimeTransactionContext, beforeWrite?: (path: string, text: string) => void): boolean {
  return mutateGlobalConfiguration(env, config => {
    if (!Object.hasOwn(config, 'agents')) return { value: false };
    const agents = migrateDocsHostSettings(config.agents);
    return agents === null ? { value: false } : { config: { ...config, agents }, value: true };
  }, { runtimeLock, beforeWrite, render: renderJsonObjectUpdate }).value;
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

/**
 * Migrate the auto-pilot state of each registered repository and of `cwd`. Returns the backup of each changed file.
 * Each write enters the active host transaction, because the CLI that a failed update restores refuses the new state.
 */
export function migrateAutopilotStates(env: NodeJS.ProcessEnv, cwd: string): readonly string[] {
  const roots = new Set([...readRepoHarnessRegistryStrictSnapshot({ env }).repos.map(repo => repo.path), cwd]);
  const backups: string[] = [];
  for (const root of roots) {
    try {
      migrateAutopilotState(root, (path, text, next) => {
        backups.push(writeUpdateBackup(path, text));
        const target = resolveHostPath(hostConfigPaths(env), path);
        const { observation, bytes } = observeFile(target);
        snapshotHostConfigWrite(target, expectedOf(observation, target), bytes, Buffer.from(next, 'utf8'));
      });
    } catch (error) {
      if (backups.length === 0) throw error;
      throw new Error(`${error instanceof Error ? error.message : String(error)}. Saved each old state: ${backups.join(', ')}.`, { cause: error });
    }
  }
  return backups;
}
