// Seat launch environment and WorkerMeter identity. Host-native context management owns resets.
import { isWorkerSeat, type WorkerSeatId } from '../seats-settings';

/** Historical coordinator label recognized for old GitHub seat-line formatting only. */
export type ResetSeat = 'orchestrator';

/** The seat launch environment. */
export const SEAT_ENV = 'REPO_HARNESS_SEAT';
/** Every seat launch sets this, also one without a label or a mailbox key. */
export const SEAT_CONTEXT_ENV = 'REPO_HARNESS_SEAT_CONTEXT';
export const SEAT_REPOSITORY_ENV = 'REPO_HARNESS_SEAT_REPOSITORY';
/** The mailbox binding key of this seat process, given only through the environment. */
export const SEAT_MAILBOX_KEY_ENV = 'REPO_HARNESS_SEAT_MAILBOX_KEY';

/** Effective launch model and effort for the native seat brief. */
export const SEAT_MODEL_ENV = 'REPO_HARNESS_SEAT_MODEL';
export const SEAT_EFFORT_ENV = 'REPO_HARNESS_SEAT_EFFORT';
/** The epoch-ms start timestamp of a live worker seat launch; Stop uses it for the non-blocking WorkerMeter advisory. */
export const SEAT_STARTED_AT_ENV = 'REPO_HARNESS_SEAT_STARTED_AT';

/** The route class of the dispatched task. `fast` work gets no sub-agent, also on a seat that serves other lists. */
export const SEAT_ROUTE_ENV = 'REPO_HARNESS_SEAT_ROUTE';

export interface SeatLaunchModel {
  readonly model: string | null;
  readonly effort: string | null;
}

/** The launch model of the session from its env; an unset or empty value is null. */
export function seatLaunchModel(env: NodeJS.ProcessEnv): SeatLaunchModel {
  return { model: env[SEAT_MODEL_ENV] || null, effort: env[SEAT_EFFORT_ENV] || null };
}

const SEATS_ROOT = '/tmp/repo-harness-seats';
const POSITIVE = /^[1-9][0-9]*$/u;

export interface WorkerMeterIdentity {
  readonly seat: WorkerSeatId;
  readonly repository: string | null;
  readonly startedAtMs: number | null;
}

export function isResetSeat(value: unknown): value is ResetSeat {
  return value === 'orchestrator';
}

/**
 * The worker identity from the env, or null when the session is not a worker seat.
 * Absent or malformed repository or start timestamp values degrade safely to null.
 */
export function workerMeterIdentity(env: NodeJS.ProcessEnv): WorkerMeterIdentity | null {
  const seat = env[SEAT_ENV];
  if (typeof seat !== 'string' || !isWorkerSeat(seat)) return null;
  const rawRepository = env[SEAT_REPOSITORY_ENV];
  const repository = rawRepository !== undefined && POSITIVE.test(rawRepository) ? rawRepository : null;
  const rawStartedAt = env[SEAT_STARTED_AT_ENV];
  let startedAtMs: number | null = null;
  if (rawStartedAt !== undefined && POSITIVE.test(rawStartedAt)) {
    const parsed = Number(rawStartedAt);
    if (Number.isSafeInteger(parsed) && parsed > 0) startedAtMs = parsed;
  }
  return { seat, repository, startedAtMs };
}

/** Symlink-safe marker directory under SEATS_ROOT for one worker seat. Fails closed on invalid seat or repository ids. */
export function workerMeterDirectory(seat: WorkerSeatId, repository: string | null): string {
  if (!isWorkerSeat(seat)) throw new Error(`Invalid worker seat for meter directory: ${String(seat)}`);
  if (repository !== null && !POSITIVE.test(repository)) {
    throw new Error(`Invalid repository id for meter directory: ${repository}`);
  }
  return `${SEATS_ROOT}/${repository ?? 'worker'}/${seat}`;
}
