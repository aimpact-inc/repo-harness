import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import {
  isSeatSessionSource,
  seatSessionPath,
  type SeatLaunchModel, type SeatResetIdentity, type SeatSessionHost, type SeatSessionSource,
} from '../../../core/board/seats-dispatch/seat-reset';
import { publishFileByRename } from '../../atomic-append';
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

const SESSION_HOSTS: ReadonlySet<unknown> = new Set<SeatSessionHost>(['claude', 'pi', 'antigravity', 'codex']);
const isSessionHost = (host: unknown): host is SeatSessionHost => SESSION_HOSTS.has(host);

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
