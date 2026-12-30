// Background Bot access collector (PRD G29). It runs only in the `operator
// serve` process on a timer, never on a request path; a GET reads `read()`.
//
// Sources: the hc core (`hc server status` against the policy pin, and one
// `hc events` snapshot of the task-session terminals) and the notify
// collector's cache (that collector owns the notify probes). Every source
// passes through a projection in `core/operator/bot-access`, so the cache
// holds no secret, absolute path, stderr or environment value.

import { projectHcTerminal, type BotAccessSnapshotV1 } from '../../core/operator/bot-access';
import { HerdrCoreError } from '../terminal/herdr-core';
import { observeHcCore, readHcSnapshot, TASK_SESSION_LABELS } from './herdr-runtime-transport';
import { keepObservation, startObservationLoop } from '../observation-loop';
import type { NotifyCacheV1 } from './notify-collector';

export const BOT_ACCESS_INTERVAL_MS = 5 * 60_000;
const HC_TIMEOUT_MS = 5_000;

export interface BotAccessReadInput {
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
  /** The notify collector cache. That collector owns the notify probes; this one runs none. */
  readonly read_notify: () => NotifyCacheV1;
}

/**
 * The hc core that the server's environment selects. A core below the pin is shown with both versions, and its
 * terminals are not read, so a mismatch never looks like a missing core.
 */
async function hcSection(env: NodeJS.ProcessEnv): Promise<BotAccessSnapshotV1['hc']> {
  const herdr_app = { state: 'not_pinned' } as const;
  let observed;
  try { observed = await observeHcCore(env, HC_TIMEOUT_MS); }
  catch (error) {
    return { state: 'unavailable', reason: error instanceof HerdrCoreError && error.reason === 'missing' ? 'hc_missing' : 'hc_unreachable' };
  }
  const version = { state: 'ok', value: observed.check } as const;
  if (observed.check.state !== 'aligned') return { state: 'ok', version, herdr_app, terminals: { state: 'unavailable', reason: 'hc_version_mismatch' } };
  try {
    const { terminals } = await readHcSnapshot(TASK_SESSION_LABELS, env, AbortSignal.timeout(HC_TIMEOUT_MS));
    const value = terminals.map(projectHcTerminal).sort((a, b) => a.address.localeCompare(b.address));
    return { state: 'ok', version, herdr_app, terminals: { state: 'ok', value } };
  } catch {
    return { state: 'ok', version, herdr_app, terminals: { state: 'unavailable', reason: 'hc_terminals_failed' } };
  }
}

function notifySection(cache: NotifyCacheV1): BotAccessSnapshotV1['notify'] {
  if (cache.state === 'pending') return { state: 'unavailable', reason: 'notify_status_pending' };
  if (cache.state === 'unavailable') return { state: 'unavailable', reason: cache.reason };
  const { status, channels, deliveries } = cache.value;
  return { state: 'ok', status, channels, deliveries };
}

/** One collection cycle. Each section fails on its own. */
export async function collectBotAccess(input: BotAccessReadInput): Promise<BotAccessSnapshotV1> {
  const env = { ...process.env, ...input.env };
  const now = (input.now ?? (() => new Date()))();
  const hc = await hcSection(env);
  const notify = notifySection(input.read_notify());
  return { protocol: 2, kind: 'operator_bot_access', observed_at: now.toISOString(), hc, notify };
}

/**
 * The collector cache. `bot_access_failed` means a cycle threw before any
 * snapshot existed; the next good cycle replaces it.
 */
export type BotAccessCacheV1 =
  | { readonly state: 'pending' }
  | { readonly state: 'failed'; readonly reason: 'bot_access_failed' }
  | { readonly state: 'ok'; readonly snapshot: BotAccessSnapshotV1 };

export interface BotAccessCollectorHandle {
  /** Cache read only; never starts work. */
  readonly read: () => BotAccessCacheV1;
  /** Resolves when the cycle in flight, if any, has settled. */
  readonly settled: () => Promise<void>;
  readonly close: () => Promise<void>;
}

/** Collect at startup, then every interval after the previous cycle settles. Cycles never overlap. */
export interface BotAccessCollectorOptions extends BotAccessReadInput {
  readonly interval_ms?: number;
  /**
   * The first cycle starts after this settles. The server passes the notify
   * collector's first cycle, so the first snapshot does not read its cache while it is still pending.
   */
  readonly first_cycle_after?: Promise<void>;
}

export function startBotAccessCollector(options: BotAccessCollectorOptions): BotAccessCollectorHandle {
  // Keep rule: an unexpected failure keeps the last snapshot at its observation time; it is no reason to show nothing.
  const loop = startObservationLoop<BotAccessSnapshotV1, 'bot_access_failed'>({
    cycle: async () => ({ state: 'observed', value: await collectBotAccess(options) }),
    keep: keepObservation,
    failure: 'bot_access_failed',
    interval_ms: options.interval_ms ?? BOT_ACCESS_INTERVAL_MS,
    first_cycle_after: options.first_cycle_after,
  });
  return Object.freeze({
    read: (): BotAccessCacheV1 => {
      const state = loop.read();
      if (state.state === 'pending') return { state: 'pending' };
      if (state.state === 'unavailable') return { state: 'failed', reason: state.reason };
      return { state: 'ok', snapshot: state.value };
    },
    settled: loop.settled,
    close: loop.close,
  });
}
