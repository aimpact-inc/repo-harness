// The handoff reset of the orchestrator seat (#1972, #2625, #3757, #3762). Each host compacts its own context; repo-harness
// asks for a handoff reset only when the transcript reaches the size bound, and only the Supervisor carries it out.
import { isWorkerSeat, type WorkerSeatId } from '../seats-settings';

/** The seat that resets through a handoff. The `rh seats argv` env names it. */
export type ResetSeat = 'orchestrator';

/** The env of a reset seat, set only by `rh seats argv` with `--repository-id`. */
export const SEAT_ENV = 'REPO_HARNESS_SEAT';
/** Every seat launch sets this, also one without a label or a mailbox key. */
export const SEAT_CONTEXT_ENV = 'REPO_HARNESS_SEAT_CONTEXT';
export const SEAT_REPOSITORY_ENV = 'REPO_HARNESS_SEAT_REPOSITORY';
/** The mailbox binding key of this seat process, given only through the environment. */
export const SEAT_MAILBOX_KEY_ENV = 'REPO_HARNESS_SEAT_MAILBOX_KEY';

/** The effective model and effort of the reset seat launch (#2633); the SessionStart hook records them in `session.json`. */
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

/** The interactive hosts that support an automated reset command. */
export type InteractiveResetHost = 'claude' | 'pi' | 'antigravity';
/** Hosts whose SessionStart writes the seat session record; Codex records a session but has no in-pane reset. */
export type SeatSessionHost = InteractiveResetHost | 'codex';

const MIB = 1024 * 1024;

/**
 * Transcript size bound that triggers a handoff reset (#2625, #3757, #3762): 32 MiB for Claude and Pi.
 * Antigravity compacts by itself at about 512K tokens into one lossy fixed-template summary. It clears no old tool
 * output before that and reads no active file back after it. At about 4 bytes per token, 4 MiB is about two such
 * windows, so the handoff comes before lossy compactions pile up. The soft advisory comes at half the bound.
 */
const SEAT_RESET_TRANSCRIPT_BYTES: Readonly<Record<InteractiveResetHost, number>> = { claude: 32 * MIB, pi: 32 * MIB, antigravity: 4 * MIB };
export const seatResetTranscriptBytes = (host: InteractiveResetHost): number => SEAT_RESET_TRANSCRIPT_BYTES[host];
/** The historical reset request action retained for explicit reconciliation. */
export type SeatResetAction = 'reset';

export function isSeatResetAction(value: unknown): value is SeatResetAction {
  return value === 'reset';
}

/** The issue fixes this path; a resumed seat reads it after `/clear`, `/new` or relaunch. */
const SEATS_ROOT = '/tmp/repo-harness-seats';
const POSITIVE = /^[1-9][0-9]*$/u;

export interface SeatResetIdentity {
  readonly seat: ResetSeat;
  readonly repository: string;
}

export interface WorkerMeterIdentity {
  readonly seat: WorkerSeatId;
  readonly repository: string | null;
  readonly startedAtMs: number | null;
}

export function isResetSeat(value: unknown): value is ResetSeat {
  return value === 'orchestrator';
}

/** The seat identity from the env, or null when the session is not a reset seat. */
export function seatResetIdentity(env: NodeJS.ProcessEnv): SeatResetIdentity | null {
  const seat = env[SEAT_ENV];
  const repository = env[SEAT_REPOSITORY_ENV];
  return isResetSeat(seat) && repository !== undefined && POSITIVE.test(repository) ? { seat, repository } : null;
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

export const seatResetDirectory = (identity: SeatResetIdentity): string => `${SEATS_ROOT}/${identity.repository}/${identity.seat}`;

/** Symlink-safe marker directory under SEATS_ROOT for one worker seat. Fails closed on invalid seat or repository ids. */
export function workerMeterDirectory(seat: WorkerSeatId, repository: string | null): string {
  if (!isWorkerSeat(seat)) throw new Error(`Invalid worker seat for meter directory: ${String(seat)}`);
  if (repository !== null && !POSITIVE.test(repository)) {
    throw new Error(`Invalid repository id for meter directory: ${repository}`);
  }
  return `${SEATS_ROOT}/${repository ?? 'worker'}/${seat}`;
}
export const seatHandoffPath = (identity: SeatResetIdentity): string => `${seatResetDirectory(identity)}/handoff.md`;
/** The hook writes this file when it blocks the stop; a handoff older than it is stale. */
export const seatResetRequestPath = (identity: SeatResetIdentity): string => `${seatResetDirectory(identity)}/request.json`;

/** The SessionStart sources that record a new session segment of the seat. */
export const SEAT_SESSION_SOURCES = ['startup', 'clear'] as const;
export type SeatSessionSource = typeof SEAT_SESSION_SOURCES[number];

export function isSeatSessionSource(value: unknown): value is SeatSessionSource {
  return SEAT_SESSION_SOURCES.includes(value as SeatSessionSource);
}

/** The SessionStart hook writes this file for a new session of the seat: the new-session signal of the reset. */
export const seatSessionPath = (identity: SeatResetIdentity): string => `${seatResetDirectory(identity)}/session.json`;
/** One JSON line per reset failure. It is the only record of the rewrite and resend counts. */
export const seatResetLogPath = (identity: SeatResetIdentity): string => `${seatResetDirectory(identity)}/reset-log.jsonl`;
const requestTimestamp = (requestedAt: string): string => requestedAt.replace(/\D/gu, '');

/** The SessionStart record written for an open reset request in the new session segment. */
export const seatResetSessionStartedPath = (identity: SeatResetIdentity, requestedAt: string): string => `${seatResetDirectory(identity)}/started-${requestTimestamp(requestedAt)}.json`;
/** The durable reset acknowledgement written by `rh seats ack-reset` in the new session segment. */
export const seatResetAckPath = (identity: SeatResetIdentity, requestedAt: string): string => `${seatResetDirectory(identity)}/ack-${requestTimestamp(requestedAt)}.json`;

/** Maximum age of an open reset request before the reset, `ack-reset`, and ack confirmation reject it as expired. */
export const SEAT_RESET_REQUEST_TTL_MS = 30 * 60_000;

/** True when a reset request timestamp is invalid, in the future, or older than the TTL. */
export function isSeatResetRequestExpired(requestedAtMs: number, nowMs: number): boolean {
  return !Number.isFinite(requestedAtMs) || nowMs < requestedAtMs || nowMs - requestedAtMs > SEAT_RESET_REQUEST_TTL_MS;
}
