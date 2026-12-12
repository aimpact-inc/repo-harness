import {
  EMPTY_AGENTS_CONFIG,
  decodeAgentsConfig,
  type AgentsConfigV1,
  type AgentsSettingsRequestV1,
  type AgentsSettingsResultV1,
} from '../../core/board/seats-dispatch/agents-settings';
import {
  decodeEffectiveSeats,
  effectiveSeatsInvalidMessage,
} from '../../core/board/seats-dispatch/seat-overrides';
import {
  SEAT_RUNTIMES,
  allSeatIds,
  getSeatConfig,
  seatHostId,
  seatRequiresEnabledHost,
} from '../../core/board/seats-settings';
import { SeatsConfigMigrationRequiredError } from '../../core/board/seats-dispatch/seats-settings-migration';
import { isReviewRuntimeId, REVIEW_RUNTIME_IDS } from '../../core/review/review-runtimes';
import { GlobalConfigurationError, mutateGlobalConfiguration, readGlobalConfiguration } from './global-configuration';

/** The operator target lock precedes the shared global runtime transaction lock. */

export type AgentsConfigurationErrorCode =
  | 'busy'
  | 'config_invalid'
  | 'config_is_link'
  | 'revision_conflict'
  | 'runtime_unknown'
  | 'runtime_not_enabled'
  | 'runtime_in_use'
  | 'seats_config_invalid'
  | SeatsConfigMigrationRequiredError['code']
  | 'use_not_supported';

export class AgentsConfigurationError extends Error {
  constructor(readonly code: AgentsConfigurationErrorCode, message: string) {
    super(message);
    this.name = 'AgentsConfigurationError';
  }
}

export interface AgentsConfiguration {
  readonly revision: string;
  readonly agents: AgentsConfigV1;
}

export function readAgentsConfiguration(env: NodeJS.ProcessEnv = process.env): AgentsConfiguration {
  let document: ReturnType<typeof readGlobalConfiguration>;
  try {
    document = readGlobalConfiguration(env);
  } catch {
    throw new AgentsConfigurationError('config_invalid', 'The repo-harness configuration file is not a valid JSON object.');
  }
  return { revision: document.revision, agents: sectionOf(document.config) };
}

function sectionOf(config: Record<string, unknown>): AgentsConfigV1 {
  if (config.agents === undefined) return EMPTY_AGENTS_CONFIG;
  try {
    return decodeAgentsConfig(config.agents);
  } catch {
    throw new AgentsConfigurationError('config_invalid', 'The agents section is invalid. Run rh update to migrate retired docs settings.');
  }
}

const sorted = (ids: Iterable<string>): string[] => [...ids].sort();
const sameList = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index]);

function nextSection(current: AgentsConfigV1, request: AgentsSettingsRequestV1, knownRuntimes: ReadonlySet<string>): AgentsConfigV1 {
  const enabled = new Set(current.enabled);
  const review = new Set(current.uses.review);
  for (const change of request.changes) {
    // A runtime that left the registry, for example after an OAR upgrade, can still be turned off.
    const disables = !change.enabled && change.uses.length === 0;
    if (!disables && !knownRuntimes.has(change.runtime)) {
      throw new AgentsConfigurationError('runtime_unknown', `Runtime ${change.runtime} is not in the runtime registry.`);
    }
    if (!change.enabled && change.uses.length > 0) {
      throw new AgentsConfigurationError('runtime_not_enabled', `Runtime ${change.runtime} must be enabled to have a use.`);
    }
    if (change.uses.includes('review') && !isReviewRuntimeId(change.runtime)) {
      throw new AgentsConfigurationError('use_not_supported', `Runtime ${change.runtime} cannot review; supported review runtimes: ${REVIEW_RUNTIME_IDS.join(', ')}.`);
    }
    if (change.enabled) enabled.add(change.runtime);
    else enabled.delete(change.runtime);
    if (change.uses.includes('review')) review.add(change.runtime);
    else review.delete(change.runtime);
  }
  return { enabled: sorted(enabled), uses: { review: sorted(review) } };
}

function checkSeatRuntimes(config: Record<string, unknown>, before: readonly string[], after: readonly string[]): void {
  const disabled = SEAT_RUNTIMES.filter(runtime => {
    const host = seatHostId(runtime);
    return before.includes(host) && !after.includes(host);
  });
  if (disabled.length === 0) return;

  let resolved: ReturnType<typeof decodeEffectiveSeats>;
  try {
    resolved = decodeEffectiveSeats(config);
  } catch (error) {
    if (error instanceof SeatsConfigMigrationRequiredError) throw new AgentsConfigurationError(error.code, error.message);
    throw new AgentsConfigurationError('seats_config_invalid', effectiveSeatsInvalidMessage(error));
  }
  const affected = allSeatIds(resolved.base_seats).flatMap(id => {
    const runtimes = new Set([getSeatConfig(resolved.base_seats, id), getSeatConfig(resolved.seats, id)].flatMap(seat =>
      seat !== null && disabled.includes(seat.runtime) && (resolved.overrides[id] !== undefined || seatRequiresEnabledHost(id, seat))
        ? [seat.runtime] : []));
    return [...runtimes].map(runtime => `${id} (${runtime})`);
  });
  if (affected.length > 0) {
    throw new AgentsConfigurationError('runtime_in_use', `The runtime change would leave ${affected.join(', ')} without an enabled runtime.`);
  }
}

function changedKeys(current: AgentsConfigV1, next: AgentsConfigV1): string[] {
  return [
    ...(sameList(current.enabled, next.enabled) ? [] : ['agents.enabled']),
    ...(sameList(current.uses.review, next.uses.review) ? [] : ['agents.uses.review']),
  ];
}

export function applyAgentsSettings(
  request: AgentsSettingsRequestV1,
  knownRuntimes: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): AgentsSettingsResultV1 {
  try {
    const result = mutateGlobalConfiguration(env, (config) => {
      const current = sectionOf(config);
      const next = nextSection(current, request, new Set(knownRuntimes));
      checkSeatRuntimes(config, current.enabled, next.enabled);
      const changed = changedKeys(current, next);
      return { ...(changed.length ? { config: { ...config, agents: next } } : {}), value: changed };
    }, { expectedRevision: request.expected_revision });
    return { config_revision: result.revision, changed_keys: result.value };
  } catch (error) {
    if (error instanceof GlobalConfigurationError) throw new AgentsConfigurationError(error.code, error.message);
    throw error;
  }
}
