import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { dirname, join, relative } from 'path';
import {
  SEAT_RESET_REQUEST_TTL_MS, isSeatResetAction, isSeatResetRequestExpired, isSeatSessionSource,
  seatResetAckPath, seatResetIdentity, seatResetLogPath, seatResetRequestPath,
  seatResetSessionStartedPath, seatSessionPath,
  type InteractiveResetHost, type ResetSeat, type SeatLaunchModel, type SeatResetAction, type SeatResetIdentity, type SeatSessionHost, type SeatSessionSource,
} from '../../../core/board/seats-dispatch/seat-reset';
import { createFileExclusiveDurably, publishFileByRename, syncDirectoryDurably } from '../../atomic-append';
import { ensureSessionDirectory } from '../../terminal/task-session-io';

/** Byte size of a readable regular transcript file. */
export function readTranscriptBytes(path: string): number {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
    return stat.size;
  } finally {
    closeSync(fd);
  }
}

const RESET_HOSTS: ReadonlySet<unknown> = new Set<InteractiveResetHost>(['claude', 'pi', 'antigravity']);
const isResetHost = (host: unknown): host is InteractiveResetHost => RESET_HOSTS.has(host);
const SESSION_HOSTS: ReadonlySet<unknown> = new Set<SeatSessionHost>(['claude', 'pi', 'antigravity', 'codex']);
const isSessionHost = (host: unknown): host is SeatSessionHost => SESSION_HOSTS.has(host);

function isSafeSeatResetDirectory(directory: string): boolean {
  try {
    return realpathSync(directory) === join(realpathSync('/tmp'), relative('/tmp', directory));
  } catch {
    return false;
  }
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const entry: unknown = JSON.parse(text);
    return typeof entry === 'object' && entry !== null && !Array.isArray(entry) ? entry as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function seatResetEvents(identity: SeatResetIdentity, requestedAt: string): Record<string, unknown>[] {
  let lines: string[];
  try { lines = readFileSync(seatResetLogPath(identity), 'utf8').split('\n'); } catch { return []; }
  return lines.map(parseJsonObject).filter((entry): entry is Record<string, unknown> => entry?.requested_at === requestedAt);
}

export function recordSeatSession(identity: SeatResetIdentity, session: SeatLaunchModel & { readonly sessionId: string | null; readonly transcriptPath: string; readonly source: SeatSessionSource; readonly host?: SeatSessionHost }, now: Date): void {
  const path = seatSessionPath(identity);
  const record = `${JSON.stringify({ session_id: session.sessionId, transcript_path: session.transcriptPath, source: session.source, started_at: now.toISOString(),
    model: session.model, effort: session.effort, host: session.host ?? 'claude' })}\n`;
  if (session.host === 'codex') {
    ensureSessionDirectory('/tmp', dirname(path));
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error('Unsafe seat session path.');
    publishFileByRename(path, Buffer.from(record), `${path}.${randomUUID()}.tmp`);
    return;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, record);
}

export interface SeatSessionRecord extends SeatLaunchModel {
  readonly host: SeatSessionHost;
  readonly sessionId: string | null;
  readonly transcriptPath: string;
  readonly source: SeatSessionSource;
  readonly startedAt: string;
}

/**
 * The seat session that the SessionStart hook recorded, or null when the record is missing or any field differs from what
 * `recordSeatSession` writes. A record without the launch model (the old hook) has a null model and effort.
 */
export function readSeatSession(identity: SeatResetIdentity): SeatSessionRecord | null {
  let value: unknown;
  try { value = JSON.parse(readFileSync(seatSessionPath(identity), 'utf8')); } catch { return null; }
  if (typeof value !== 'object' || value === null) return null;
  const { session_id: sessionId, transcript_path: transcriptPath, source, started_at: startedAt, model = null, effort = null, host = 'claude' } = value as Record<string, unknown>;
  const valid = isSessionHost(host) && (sessionId === null || typeof sessionId === 'string') && typeof transcriptPath === 'string' && transcriptPath !== ''
    && isSeatSessionSource(source) && typeof startedAt === 'string' && isoInstant(startedAt)
    && (model === null || typeof model === 'string') && (effort === null || typeof effort === 'string');
  return valid ? { sessionId, transcriptPath, source, startedAt, model, effort, host } : null;
}

/** True for the exact `Date.toISOString()` form that `recordSeatSession` writes. */
function isoInstant(text: string): boolean {
  const time = Date.parse(text);
  return Number.isFinite(time) && new Date(time).toISOString() === text;
}

export interface SeatRequest {
  readonly host: InteractiveResetHost;
  readonly requestedAt: string;
  readonly transcriptPath: string | null;
  readonly transcriptBytes: number | null;
  readonly action: SeatResetAction;
}

/**
 * The one boundary validator of request.json for the Stop hook and the Supervisor. It returns a typed request only for
 * an object with a valid time and `action: "reset"`; for any other content (including an older `action: "compact"`) it
 * returns null and never throws, so both readers take their invalid-request path.
 */
export function readRequest(identity: SeatResetIdentity): SeatRequest | null {
  let value: unknown;
  try { value = JSON.parse(readFileSync(seatResetRequestPath(identity), 'utf8')); } catch { return null; }
  // Any JSON value that is not a plain object (null, an array, a number, a string, a boolean) is not a request.
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const {
    requested_at: requestedAt,
    transcript_path: transcriptPath,
    transcript_bytes: transcriptBytes,
    action,
    host = 'claude',
  } = value as Record<string, unknown>;
  if (!isResetHost(host) || typeof requestedAt !== 'string' || /[\s`'\\"$;&|<>()]/u.test(requestedAt)
    || !Number.isFinite(Date.parse(requestedAt)) || requestedAt.replace(/\D/gu, '') === '' || !isSeatResetAction(action)) return null;
  return {
    requestedAt,
    transcriptPath: typeof transcriptPath === 'string' && transcriptPath !== '' ? transcriptPath : null,
    transcriptBytes: typeof transcriptBytes === 'number' && Number.isFinite(transcriptBytes) && transcriptBytes >= 0 ? transcriptBytes : null,
    action,
    host,
  };
}

export const SEAT_RESET_PROTOCOL = 1 as const;

export interface SeatResetSessionStartedRecord {
  readonly protocol: typeof SEAT_RESET_PROTOCOL;
  readonly request_id: string;
  readonly seat: ResetSeat;
  readonly repository: string;
  readonly host: InteractiveResetHost;
  readonly source: SeatSessionSource;
  readonly session_id: string | null;
  readonly transcript_path: string | null;
  readonly started_at: string;
}

/**
 * Record the destination seat's SessionStart signal for an open, unexpired reset request so `seats ack-reset` can verify the new session segment without reading or polling any transcript file.
 */
export function recordSeatResetSessionStarted(
  identity: SeatResetIdentity,
  session: {
    readonly sessionId: string | null;
    readonly transcriptPath: string | null;
    readonly source: SeatSessionSource;
    readonly host: InteractiveResetHost;
  },
  now: Date,
): boolean {
  const request = readRequest(identity);
  if (request === null) return false;
  const requestAtMs = Date.parse(request.requestedAt);
  if (isSeatResetRequestExpired(requestAtMs, now.getTime())) return false;
  const events = seatResetEvents(identity, request.requestedAt);
  if (events.some(entry => entry.kind === 'reset')) return false;
  if (existsSync(seatResetAckPath(identity, request.requestedAt))) return false;
  const startedPath = seatResetSessionStartedPath(identity, request.requestedAt);
  const directory = dirname(startedPath);
  if (!isSafeSeatResetDirectory(directory)) {
    throw new Error('The seat reset directory has a symbolic link.');
  }
  if (lstatSync(startedPath, { throwIfNoEntry: false })?.isFile() === false) {
    throw new Error('The seat session-started path is not a regular file.');
  }
  const record: SeatResetSessionStartedRecord = {
    protocol: SEAT_RESET_PROTOCOL,
    request_id: request.requestedAt,
    seat: identity.seat,
    repository: identity.repository,
    host: session.host,
    source: session.source,
    session_id: session.sessionId,
    transcript_path: session.transcriptPath,
    started_at: now.toISOString(),
  };
  const temporaryDirectory = mkdtempSync(join(directory, '.started-'));
  const temporary = join(temporaryDirectory, 'started.json');
  try {
    publishFileByRename(startedPath, Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'), temporary);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
  return true;
}

/** Read and validate the SessionStart reset record for `(identity, requestId)`, or return null when missing or malformed. */
export function readSeatResetSessionStarted(identity: SeatResetIdentity, requestId: string): SeatResetSessionStartedRecord | null {
  const path = seatResetSessionStartedPath(identity, requestId);
  if (!isSafeSeatResetDirectory(dirname(path))) return null;
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return null;
  const value = (() => {
    try { return parseJsonObject(readFileSync(path, 'utf8')); } catch { return null; }
  })();
  if (value === null) return null;
  const {
    protocol,
    request_id: recordRequestId,
    seat,
    repository,
    host,
    source,
    session_id: sessionId,
    transcript_path: transcriptPath,
    started_at: startedAt,
  } = value;
  if (
    protocol !== SEAT_RESET_PROTOCOL
    || recordRequestId !== requestId
    || seat !== identity.seat
    || repository !== identity.repository
    || !isResetHost(host)
    || !isSeatSessionSource(source)
    || (sessionId !== null && typeof sessionId !== 'string')
    || (transcriptPath !== null && (typeof transcriptPath !== 'string' || transcriptPath === ''))
    || typeof startedAt !== 'string' || !isoInstant(startedAt)
  ) {
    return null;
  }
  return {
    protocol: SEAT_RESET_PROTOCOL,
    request_id: requestId,
    seat: identity.seat,
    repository: identity.repository,
    host,
    source,
    session_id: sessionId,
    transcript_path: transcriptPath,
    started_at: startedAt,
  };
}

export type SeatResetAckCode =
  | 'seat_identity_missing'
  | 'request_missing'
  | 'request_invalid'
  | 'request_unknown'
  | 'request_expired'
  | 'request_closed'
  | 'request_already_acked'
  | 'seat_session_unknown'
  | 'seat_session_mismatch'
  | 'seat_ack_write_failed';

export class SeatResetAckError extends Error {
  constructor(readonly code: SeatResetAckCode, message: string) {
    super(message);
  }
}

export interface SeatResetAckRecord {
  readonly protocol: typeof SEAT_RESET_PROTOCOL;
  readonly request_id: string;
  readonly requested_at: string;
  readonly seat: ResetSeat;
  readonly repository: string;
  readonly host: InteractiveResetHost;
  readonly session_id: string | null;
  readonly transcript_path: string | null;
  readonly acked_at: string;
}

export interface AckSeatResetResult {
  readonly ack: SeatResetAckRecord;
  readonly path: string;
}

/** Verify identity, open/unexpired/unacked request matching `requestId`, and SessionStart reset record, then write `ack-<ts>.json` once (mode `0600`). */
export function ackSeatReset(
  requestId: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): AckSeatResetResult {
  const identity = seatResetIdentity(env);
  if (identity === null) {
    throw new SeatResetAckError(
      'seat_identity_missing',
      'REPO_HARNESS_SEAT and REPO_HARNESS_SEAT_REPOSITORY name no orchestrator seat: start the seat with rh seats argv <seat> --repository-id <id>.',
    );
  }
  const requestPath = seatResetRequestPath(identity);
  const request = readRequest(identity);
  if (request === null) {
    if (!existsSync(requestPath)) {
      throw new SeatResetAckError('request_missing', `${requestPath} is missing: no open reset request exists.`);
    }
    throw new SeatResetAckError('request_invalid', `${requestPath} has no valid time or action.`);
  }
  if (requestId !== request.requestedAt) {
    throw new SeatResetAckError('request_unknown', `Reset request ${requestId} does not match the open request for ${identity.seat}.`);
  }
  const requestAtMs = Date.parse(request.requestedAt);
  if (isSeatResetRequestExpired(requestAtMs, now.getTime())) {
    throw new SeatResetAckError('request_expired', `The reset request of ${request.requestedAt} has expired.`);
  }
  const events = seatResetEvents(identity, request.requestedAt);
  if (events.some(entry => entry.kind === 'reset')) {
    throw new SeatResetAckError('request_closed', `The reset request of ${request.requestedAt} is already closed.`);
  }
  const ackPath = seatResetAckPath(identity, request.requestedAt);
  const directory = dirname(ackPath);
  if (!isSafeSeatResetDirectory(directory)) {
    throw new SeatResetAckError('seat_ack_write_failed', 'The seat reset directory has a symbolic link.');
  }
  const existingAck = lstatSync(ackPath, { throwIfNoEntry: false });
  if (existingAck !== undefined) {
    if (!existingAck.isFile()) {
      throw new SeatResetAckError('seat_ack_write_failed', 'The seat reset ack path is not a regular file.');
    }
    throw new SeatResetAckError('request_already_acked', `The reset request of ${request.requestedAt} is already acknowledged.`);
  }
  const started = readSeatResetSessionStarted(identity, request.requestedAt);
  if (started === null) {
    throw new SeatResetAckError('seat_session_unknown', `No SessionStart reset record exists for request ${request.requestedAt}.`);
  }
  if (Date.parse(started.started_at) < requestAtMs) {
    throw new SeatResetAckError(
      'seat_session_mismatch',
      `The recorded SessionStart (${started.started_at}) is older than the reset request of ${request.requestedAt}.`,
    );
  }
  const ack: SeatResetAckRecord = {
    protocol: SEAT_RESET_PROTOCOL,
    request_id: request.requestedAt,
    requested_at: request.requestedAt,
    seat: identity.seat,
    repository: identity.repository,
    host: started.host,
    session_id: started.session_id,
    transcript_path: started.transcript_path,
    acked_at: now.toISOString(),
  };
  let temporaryDirectory: string;
  try {
    temporaryDirectory = mkdtempSync(join(directory, '.ack-'));
  } catch (error) {
    throw new SeatResetAckError('seat_ack_write_failed', (error as Error).message);
  }
  const temporary = join(temporaryDirectory, 'ack.json');
  try {
    createFileExclusiveDurably(temporary, Buffer.from(`${JSON.stringify(ack)}\n`, 'utf8'), 0o600);
    linkSync(temporary, ackPath);
    syncDirectoryDurably(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new SeatResetAckError('request_already_acked', `The reset request of ${request.requestedAt} is already acknowledged.`);
    }
    throw new SeatResetAckError('seat_ack_write_failed', (error as Error).message);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
  return { ack, path: ackPath };
}

/** Read and validate the durable ack file for `(identity, requestId)`, or return null when missing or malformed. */
export function readSeatResetAck(identity: SeatResetIdentity, requestId: string): SeatResetAckRecord | null {
  const path = seatResetAckPath(identity, requestId);
  if (!isSafeSeatResetDirectory(dirname(path))) return null;
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return null;
  let value: Record<string, unknown> | null;
  try {
    value = parseJsonObject(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (value === null) return null;
  const {
    protocol,
    request_id: ackRequestId,
    requested_at: ackRequestedAt,
    seat,
    repository,
    host,
    session_id: sessionId,
    transcript_path: transcriptPath,
    acked_at: ackedAt,
  } = value;
  if (
    protocol !== SEAT_RESET_PROTOCOL
    || ackRequestId !== requestId
    || ackRequestedAt !== requestId
    || seat !== identity.seat
    || repository !== identity.repository
    || !isResetHost(host)
    || (sessionId !== null && typeof sessionId !== 'string')
    || (transcriptPath !== null && (typeof transcriptPath !== 'string' || transcriptPath === ''))
    || typeof ackedAt !== 'string' || !isoInstant(ackedAt)
  ) {
    return null;
  }
  return {
    protocol: SEAT_RESET_PROTOCOL,
    request_id: requestId,
    requested_at: requestId,
    seat: identity.seat,
    repository: identity.repository,
    host,
    session_id: sessionId,
    transcript_path: transcriptPath,
    acked_at: ackedAt,
  };
}
