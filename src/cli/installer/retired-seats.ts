import { closeSync, fsyncSync, lstatSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isRecord } from '../../core/evidence/is-record';
import { renderJsonObjectUpdate } from '../../core/evidence/json-object-update';
import { decodeSeatsConfig, CURRENT_ROLE_SEAT_IDS, DEFAULT_SEATS_CONFIG, ROUTING_CLASSES, isCurrentRoleSeatId } from '../../core/board/seats-settings';
import { decodeSeatOverrides } from '../../core/board/seats-dispatch/seat-overrides';
import { RETIRED_SECTION_KEYS, RETIRED_ROUTING_KEYS, isHistoricalControlSeat, isRetiredGeminiPiProvider } from '../../core/board/seats-dispatch/seats-settings-migration';
import { isRetiredSeatModel } from '../../core/board/seat-model-ids';
import { globalConfigurationPath, mutateGlobalConfiguration, readGlobalConfiguration } from '../../effects/configuration/global-configuration';
import type { RuntimeTransactionContext } from '../../effects/locking/runtime-transaction-lock';
import { syncDirectoryDurably } from '../../effects/atomic-append';
import { writeAllSync } from '../../effects/write-all-sync';

const strip = (value: Record<string, unknown>, remove: (key: string) => boolean) => Object.fromEntries(Object.entries(value).filter(([key]) => !remove(key)));
const retiredSection = (key: string) => isHistoricalControlSeat(key) || RETIRED_SECTION_KEYS.includes(key) || key === 'pi_sub_agent_models';
const retiredRoute = (seat: unknown): boolean => isRecord(seat) && typeof seat.model === 'string'
  && ((seat.runtime === 'codex' && isRetiredSeatModel(seat.model)) || (seat.runtime === 'pi' && (isRetiredSeatModel(seat.model) || isRetiredGeminiPiProvider(seat.model))));
const stripFleet = (value: unknown) => isRecord(value) ? strip(value, key => key === 'fleet') : value;

/** Identify only known obsolete RH-owned fields. No worker rename, model substitution, or conversion of arbitrary malformed data. */
function retiredConfiguration(config: Record<string, unknown>): Record<string, unknown> | null {
  const next = { ...config };
  const old = config.seats;
  if (isRecord(old)) {
    const keys = Object.keys(old);
    const flat = !Object.hasOwn(old, 'workers') && keys.some(key => RETIRED_SECTION_KEYS.includes(key))
      && keys.every(key => retiredSection(key) || (CURRENT_ROLE_SEAT_IDS as readonly string[]).includes(key) || key === 'routing');
    if (flat) delete next.seats;
    else {
      const cleaned = strip(old, retiredSection);
      // A retired route is removed/reset to the normal current defaults, never mapped to another model or worker ID.
      for (const key of CURRENT_ROLE_SEAT_IDS) if (Object.hasOwn(cleaned, key))
        cleaned[key] = retiredRoute(cleaned[key]) ? DEFAULT_SEATS_CONFIG[key] : stripFleet(cleaned[key]);
      const removed = new Set<string>();
      if (isRecord(cleaned.workers)) cleaned.workers = Object.fromEntries(Object.entries(cleaned.workers).flatMap(([id, seat]) => {
        if (retiredRoute(seat)) { removed.add(id); return []; }
        return [[id, stripFleet(seat)]];
      }));
      if (isRecord(cleaned.routing)) {
        const routing = strip(cleaned.routing, key => RETIRED_ROUTING_KEYS.includes(key));
        for (const key of ROUTING_CLASSES) if (Array.isArray(routing[key])) routing[key] = routing[key].filter(entry => !isRecord(entry) || typeof entry.seat !== 'string' || !removed.has(entry.seat));
        if (Array.isArray(routing.unavailable_pi_providers)) routing.unavailable_pi_providers = routing.unavailable_pi_providers.filter(value => !isRetiredGeminiPiProvider(value));
        cleaned.routing = routing;
      }
      if (JSON.stringify(cleaned) !== JSON.stringify(old)) {
        try { decodeSeatsConfig(cleaned, true); next.seats = cleaned; }
        catch { /* A current invalid or unknown configuration is not proof of a disposable old shape. */ }
      }
    }
  }
  if (isRecord(config.seat_overrides)) {
    const overrides = config.seat_overrides;
    const cleaned = strip(overrides, key => isHistoricalControlSeat(key) || key === 'advisor' || key === 'worker' || /^worker-[a-z0-9-]+$/u.test(key) || (isCurrentRoleSeatId(key) && retiredRoute(overrides[key])));
    for (const [key, value] of Object.entries(cleaned)) if (isCurrentRoleSeatId(key) && isRecord(value)) cleaned[key] = strip(value, field => field === 'instruction');
    if (JSON.stringify(cleaned) !== JSON.stringify(overrides)) {
      try { decodeSeatOverrides(cleaned); next.seat_overrides = cleaned; }
      catch { /* Unknown or invalid current override remains untouched. */ }
    }
  }
  return JSON.stringify(next) === JSON.stringify(config) ? null : next;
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
