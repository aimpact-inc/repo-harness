/** Stop publishes the evidence checkpoint and reports notices; it never grants publication permission. */
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import { HOST_ADAPTERS } from './host-adapter';
import { readAntigravityTranscriptBytes } from '../../effects/board/antigravity-transcript';
import { collectProtectedPathNotice } from './protected-path-notice';
import { publishCheckpointFromLedger } from '../../effects/evidence/checkpoint-store';
import type { StateInputCollector } from '../../effects/loop/state-input-collector';
import { payloadString, payloadValue, type HookIdentity, type HookPayload } from './hook-input';
import {
  SEAT_RESET_TRANSCRIPT_BYTES, seatResetDirectory, seatResetIdentity, seatResetReason,
  type ResetSeat, type SeatResetIdentity,
} from '../../core/board/seat-reset';
import { readSeatSession, readTranscriptBytes, seatResetRequestState, writeSeatResetRequest } from '../../effects/board/seat-reset';

const MIB = 1024 * 1024;

/** Soft watermark (16 MiB) for emitting a single non-blocking context-meter advisory before the 32 MiB reset block. */
export const SEAT_RESET_SOFT_WARN_BYTES = Math.floor(SEAT_RESET_TRANSCRIPT_BYTES / 2);

export type StopCollector = Pick<StateInputCollector, 'getRepoRoot'>;

export interface StopHandlerDependencies {
  readonly now?: () => Date;
}

export interface StopHandlerInput {
  readonly collector: StopCollector;
  readonly payload: HookPayload;
  readonly identity: HookIdentity;
  readonly env?: NodeJS.ProcessEnv;
  readonly dependencies?: StopHandlerDependencies;
}

export interface StopHandlerResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly systemMessage?: string;
}

/**
 * Stop publishes the evidence checkpoint, then reports changes under _ops/ and
 * _ref/. A failed publish must not block
 * the turn: the next Stop publishes again from the same ledger.
 */
export function runStopHandler(opts: StopHandlerInput): StopHandlerResult {
  const env = opts.env ?? process.env;
  if (opts.identity.host === 'antigravity') {
    if (payloadValue(opts.payload, 'fully_idle') === false) {
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (payloadValue(opts.payload, 'termination_reason') === 'ERROR') {
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    const parentConversationId = payloadString(opts.payload, 'parent_conversation_id');
    const rootConversationId = payloadString(opts.payload, 'root_conversation_id');
    if (
      parentConversationId !== ''
      || (rootConversationId !== '' && rootConversationId !== payloadString(opts.payload, 'session_id'))
    ) {
      return { exitCode: 0, stdout: '', stderr: '' };
    }
  }
  const repoRoot = opts.collector.getRepoRoot();
  const dependencies = opts.dependencies ?? {};
  const now = dependencies.now?.() ?? new Date();
  const stopHookActive = payloadValue(opts.payload, 'stop_hook_active');
  if (stopHookActive === true || stopHookActive === 'true') {
    return { exitCode: 0, stdout: '', stderr: '' };
  }
  try { publishCheckpointFromLedger(repoRoot, () => now); } catch { /* a failed publish never blocks the turn */ }
  const { handoff } = HOST_ADAPTERS[opts.identity.host].capabilities;
  if (!handoff) return codexNotices(repoRoot, env);
  const relaunch = handoff === 'relaunch';
  const reset = seatReset(opts.payload, env, now, relaunch, opts.identity.host);
  if ('block' in reset) return reset.block;
  return claudeNotices(repoRoot, env, reset.notices);
}

interface StopNotice {
  readonly content?: string;
  readonly systemMessage?: string;
  readonly diagnostics?: string;
}

interface SoftWarnMarker {
  readonly transcript_path: string;
  readonly warned_at: string;
  readonly session_started_at: string | null;
  readonly session_id: string | null;
}

function softWarnMarkerPath(identity: SeatResetIdentity): string {
  return `${seatResetDirectory(identity)}/soft-warn.json`;
}

function isSafeSeatDirectory(directory: string): boolean {
  if (process.platform === 'win32') return true;
  try {
    return realpathSync(directory) === join(realpathSync('/tmp'), relative('/tmp', directory));
  } catch {
    return false;
  }
}

function readSoftWarnMarker(identity: SeatResetIdentity): SoftWarnMarker | null {
  const path = softWarnMarkerPath(identity);
  if (!isSafeSeatDirectory(seatResetDirectory(identity))) return null;
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return null;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const {
    transcript_path: transcriptPath,
    warned_at: warnedAt,
    session_started_at: sessionStartedAt = null,
    session_id: sessionId = null,
  } = value as Record<string, unknown>;
  if (
    typeof transcriptPath !== 'string' || transcriptPath === ''
    || typeof warnedAt !== 'string' || !Number.isFinite(Date.parse(warnedAt))
    || (sessionStartedAt !== null && (typeof sessionStartedAt !== 'string' || !Number.isFinite(Date.parse(sessionStartedAt))))
    || (sessionId !== null && typeof sessionId !== 'string')
  ) {
    return null;
  }
  return {
    transcript_path: transcriptPath,
    warned_at: warnedAt,
    session_started_at: sessionStartedAt,
    session_id: sessionId,
  };
}

/** True when the soft-watermark advisory was already emitted in the active session segment for this transcript. */
function softWarnEmittedForSegment(identity: SeatResetIdentity, transcript: string): boolean {
  const marker = readSoftWarnMarker(identity);
  if (marker === null || marker.transcript_path !== transcript) return false;
  const session = readSeatSession(identity);
  if (session !== null) {
    if (marker.session_started_at !== null && marker.session_id !== session.sessionId) return false;
    const reference = marker.session_started_at ?? marker.warned_at;
    if (Date.parse(session.startedAt) > Date.parse(reference)) return false;
  }
  return true;
}

function recordSoftWarnMarker(identity: SeatResetIdentity, transcript: string, now: Date): void {
  const directory = seatResetDirectory(identity);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!isSafeSeatDirectory(directory)) {
    throw new Error('The seat reset directory has a symbolic link.');
  }
  const path = softWarnMarkerPath(identity);
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() === false) {
    throw new Error('The seat soft-warn marker path is not a regular file.');
  }
  const session = readSeatSession(identity);
  const record: SoftWarnMarker = {
    transcript_path: transcript,
    warned_at: now.toISOString(),
    session_started_at: session?.startedAt ?? null,
    session_id: session?.sessionId ?? null,
  };
  const temporaryDirectory = mkdtempSync(join(directory, '.soft-warn-'));
  const temporary = join(temporaryDirectory, 'soft-warn.json');
  try {
    writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function formatContextMeterAdvisory(seat: ResetSeat, transcriptBytes: number): string {
  const hardResetMib = SEAT_RESET_TRANSCRIPT_BYTES / MIB;
  const roundedMib = Number((transcriptBytes / MIB).toFixed(1));
  const transcriptMib = (roundedMib >= hardResetMib ? hardResetMib - 0.1 : roundedMib).toFixed(1);
  return `[ContextMeter] seat=${seat} transcript_mib=${transcriptMib} hard_reset_mib=${hardResetMib.toFixed(1)} — consider a clean handoff reset at the next wave boundary before prefix cache expires.`;
}

/**
 * A reset seat whose transcript reaches the 32 MiB size bound records a request and asks for a handoff.
 * Between 16 MiB and 32 MiB, it emits one non-blocking ContextMeter advisory per session segment without
 * writing request.json. Claude and Pi ask once per session segment; Antigravity repeats an open hard-reset
 * request once per user turn until the peer releases it or the seat starts a new segment.
 */
function seatReset(payload: HookPayload, env: NodeJS.ProcessEnv, now: Date, relaunch: boolean, host: HookIdentity['host']): { readonly block: StopHandlerResult } | { readonly notices: readonly StopNotice[] } {
  const resetHost = host === 'codex' ? 'claude' : host;
  try {
    const identity = seatResetIdentity(env);
    const transcript = payloadString(payload, 'transcript_path');
    if (identity === null || transcript === '') return { notices: [] };
    const { state } = seatResetRequestState(identity, transcript);
    if (state === 'released' || (state === 'open' && !relaunch)) return { notices: [] };
    const bytes = relaunch
      ? readAntigravityTranscriptBytes(payloadString(payload, 'session_id'), transcript, env)
      : readTranscriptBytes(transcript);
    if (bytes === null) return { notices: [] };
    if (bytes >= SEAT_RESET_TRANSCRIPT_BYTES) {
      if (state === 'closed') writeSeatResetRequest(identity, now, { transcriptPath: transcript, transcriptBytes: bytes, action: 'reset', host: resetHost });
      const message = seatResetReason(identity, bytes, resetHost);
      return { block: { exitCode: 2, stdout: '', stderr: `${message}\n` } };
    }
    if (bytes >= SEAT_RESET_SOFT_WARN_BYTES && state === 'closed') {
      if (softWarnEmittedForSegment(identity, transcript)) return { notices: [] };
      recordSoftWarnMarker(identity, transcript, now);
      return { notices: [{ content: formatContextMeterAdvisory(identity.seat, bytes) }] };
    }
    return { notices: [] };
  } catch (error) {
    return { notices: relaunch ? [] : [{ systemMessage: `repo-harness: seat reset skipped: ${(error as Error).message}` }] };
  }
}

/** The protected path notice and the seat reset notices. The architecture notice runs once at SessionStart. */
function claudeNotices(repoRoot: string, env: NodeJS.ProcessEnv, extra: readonly StopNotice[]): StopHandlerResult {
  const notices: StopNotice[] = [collectProtectedPathNotice(repoRoot, env), ...extra];
  const joined = (field: 'content' | 'systemMessage') => notices.map(notice => notice[field]).filter(Boolean).join('\n');
  const systemMessage = joined('systemMessage');
  return {
    exitCode: 0,
    stdout: joined('content'),
    stderr: notices.map(notice => notice.diagnostics ?? '').join(''),
    ...(systemMessage ? { systemMessage } : {}),
  };
}

/** Codex Stop writes no stdout, so the protected path report is one operator line on stderr. */
function codexNotices(repoRoot: string, env: NodeJS.ProcessEnv): StopHandlerResult {
  const notice = collectProtectedPathNotice(repoRoot, env);
  const line = notice.systemMessage ? `repo-harness: ${notice.systemMessage}\n` : '';
  return { exitCode: 0, stdout: '', stderr: `${notice.diagnostics ?? ''}${line}` };
}
